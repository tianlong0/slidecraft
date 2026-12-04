import type { DesignSystem, FreeformElement, GradientStop, SlideSpec } from '@/lib/schema/slide-spec';
import { analyzeBackdropZonesViaPython, type BackdropZoneScanResult, calibrateBackdropScrimViaPython, type CalibratedBackdropScrimSpec } from '@/lib/python/bridge';
import type { PhotoEdgeFade, PlannedScrimZone, VisualSlidePlan } from '@/lib/ai/visual-planner';
import { clamp, getElementEffectiveTextColorHex, getElementPlainText, hexLuma, hexRgbDist, hexRgbTriplet, isRasterDataUrl, isScrimShape, rectsIou2d, rectsOverlap, resolveElementBleedMode, resolveImageLayoutRole } from './layout-contract';

export function evalScrimAlphaAt(scrim: FreeformElement, px: number, py: number): number {
  if (px < scrim.x || px > scrim.x + scrim.w || py < scrim.y || py > scrim.y + scrim.h) {
    return 0;
  }
  const elOp = clamp(scrim.opacity ?? 1, 0, 1);
  if (elOp <= 0.001) return 0;
  const stops =
    scrim.fill?.type === 'linear' || scrim.fill?.type === 'radial'
      ? scrim.fill.stops
      : scrim.gradientStops;
  if (!stops || stops.length < 2) {
    return clamp((scrim.fillAlpha ?? 1) * elOp, 0, 1);
  }
  let u = 0.5;
  if (scrim.fill?.type === 'radial') {
    const cx = scrim.x + scrim.w * clamp(scrim.fill.centerX ?? 0.5, 0, 1);
    const cy = scrim.y + scrim.h * clamp(scrim.fill.centerY ?? 0.5, 0, 1);
    u = clamp(
      Math.hypot((px - cx) / Math.max(1, scrim.w * 0.5), (py - cy) / Math.max(1, scrim.h * 0.5)),
      0,
      1,
    );
  } else {
    const rawAng = (scrim.fill?.type === 'linear' ? scrim.fill.angleDeg : scrim.gradientAngle) ?? 180;
    const ang = ((rawAng % 360) + 360) % 360;
    if (ang === 90) u = clamp((px - scrim.x) / Math.max(1, scrim.w), 0, 1);
    else if (ang === 270) u = clamp(1 - (px - scrim.x) / Math.max(1, scrim.w), 0, 1);
    else if (ang === 180) u = clamp((py - scrim.y) / Math.max(1, scrim.h), 0, 1);
    else if (ang === 0) u = clamp(1 - (py - scrim.y) / Math.max(1, scrim.h), 0, 1);
    else {
      const rad = (ang * Math.PI) / 180;
      const nx = (px - scrim.x) / Math.max(1, scrim.w);
      const ny = (py - scrim.y) / Math.max(1, scrim.h);
      u = clamp(0.5 + (nx - 0.5) * Math.sin(rad) - (ny - 0.5) * Math.cos(rad), 0, 1);
    }
  }
  const maxPos = Math.max(...stops.map((st) => st.pos ?? 0));
  const scale = maxPos <= 1.01 ? 1 : 100;
  const sorted = stops
    .map((st) => ({ t: clamp((st.pos ?? 0) / scale, 0, 1), a: clamp(st.alpha ?? 1, 0, 1) }))
    .sort((a, b) => a.t - b.t);
  let rawA = sorted[sorted.length - 1].a;
  if (u <= sorted[0].t) {
    rawA = sorted[0].a;
  } else {
    for (let i = 0; i < sorted.length - 1; i++) {
      const lo = sorted[i];
      const hi = sorted[i + 1];
      if (u >= lo.t && u <= hi.t) {
        const frac = hi.t - lo.t > 1e-6 ? (u - lo.t) / (hi.t - lo.t) : 0;
        rawA = lo.a + (hi.a - lo.a) * frac;
        break;
      }
    }
  }
  return clamp(rawA * elOp, 0, 1);
}

function srgbLuma255ToRelLum(lum255: number): number {
  const s = clamp(lum255, 0, 255) / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function wcagContrastBetweenRelLums(l1: number, l2: number): number {
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function computeRequiredScrimAlphaForContrast(
  textHex: string,
  scrimHex: string,
  bgLum255: number,
  isDarkScrim: boolean,
  targetContrast = 4.5,
): number {
  const tLumRaw = hexLuma(textHex);
  const tRel = srgbLuma255ToRelLum(tLumRaw >= 0 ? tLumRaw : isDarkScrim ? 240 : 20);
  const sLumRaw = hexLuma(scrimHex);
  const sLum255 = sLumRaw >= 0 ? sLumRaw : isDarkScrim ? 10 : 246;
  if (wcagContrastBetweenRelLums(tRel, srgbLuma255ToRelLum(bgLum255)) >= targetContrast) {
    return 0;
  }
  let lo = 0;
  let hi = 0.85;
  for (let i = 0; i < 12; i++) {
    const mid = (lo + hi) * 0.5;
    const blended = mid * sLum255 + (1 - mid) * bgLum255;
    if (wcagContrastBetweenRelLums(tRel, srgbLuma255ToRelLum(blended)) >= targetContrast) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return hi;
}

export function isTextCoveredByBackingCard(
  textEl: FreeformElement,
  allElements: FreeformElement[],
): boolean {
  const tz = textEl.zIndex ?? 10;
  const textIdx = allElements.indexOf(textEl);
  const tArea = Math.max(1, textEl.w * textEl.h);
  for (let i = 0; i < allElements.length; i++) {
    const sh = allElements[i];
    if (sh.kind !== 'shape' || sh === textEl) continue;
    const sz = sh.zIndex ?? 1;
    if (sz > tz) continue;
    if (sz === tz && i > textIdx) continue;
    if (sh.fill?.type === 'none') continue;
    const stops =
      sh.fill?.type === 'linear' || sh.fill?.type === 'radial'
        ? sh.fill.stops
        : sh.gradientStops;
    const isVisibleSurface =
      sh.surfacePreset === 'glass-specular' ||
      sh.surfacePreset === 'elevated-card' ||
      (sh.fillAlpha ?? 1) * (sh.opacity ?? 1) >= 0.32 ||
      Boolean(stops && stops.some((st) => (st.alpha ?? 1) >= 0.3));
    if (!isVisibleSurface) continue;
    let shX1 = sh.x;
    let shY1 = sh.y;
    let shX2 = sh.x + sh.w;
    let shY2 = sh.y + sh.h;
    // For directional fading scrims (tail alpha <= 0.15), only count their readable core (first 78%)
    // so wide standalone text protruding past a partial scrim (e.g. T5 extending past x=720) is NEVER
    // misclassified as covered by an opaque backing card!
    if (isScrimShape(sh) && stops && stops.length >= 2 && (stops[stops.length - 1].alpha ?? 1) <= 0.15) {
      const ang = sh.fill?.type === 'linear' ? sh.fill.angleDeg : sh.gradientAngle;
      if (ang === 90) shX2 = sh.x + sh.w * 0.78;
      else if (ang === 270) shX1 = sh.x + sh.w * 0.22;
      else if (ang === 180) shY2 = sh.y + sh.h * 0.78;
      else if (ang === 0) shY1 = sh.y + sh.h * 0.22;
    }
    const ix1 = Math.max(textEl.x, shX1);
    const iy1 = Math.max(textEl.y, shY1);
    const ix2 = Math.min(textEl.x + textEl.w, shX2);
    const iy2 = Math.min(textEl.y + textEl.h, shY2);
    if (ix2 <= ix1 || iy2 <= iy1) continue;
    if (((ix2 - ix1) * (iy2 - iy1)) / tArea >= 0.62) {
      return true;
    }
  }
  return false;
}

export function buildCalibratedScrimElement(
  scrim: CalibratedBackdropScrimSpec,
  tag = 'cal',
): FreeformElement {
  const stops: GradientStop[] = scrim.stops.map((st) => ({
    pos: st.pos,
    colorHex: st.colorHex,
    alpha: st.alpha,
  }));
  const suffix = scrim.isDarkScrim ? 'dark' : 'light';
  if (scrim.fillType === 'radial' || scrim.direction === 'radial') {
    const cx = clamp(scrim.centerX ?? 0.5, 0, 1);
    const cy = clamp(scrim.centerY ?? 0.5, 0, 1);
    return {
      id: `scrim_shield_${suffix}_${tag}_${Date.now().toString(36).slice(-4)}`,
      name: '参考校准径向护盾',
      kind: 'shape',
      shapeKind: 'rect',
      x: Math.round(scrim.x),
      y: Math.round(scrim.y),
      w: Math.round(scrim.w),
      h: Math.round(scrim.h),
      zIndex: 1,
      opacity: 1,
      radiusPx: 0,
      fillHex: scrim.colorHex,
      gradientStops: stops,
      fill: { type: 'radial', centerX: cx, centerY: cy, stops },
    };
  }
  return {
    id: `scrim_shield_${suffix}_${tag}_${Date.now().toString(36).slice(-4)}`,
    name: '参考校准柔光护盾',
    kind: 'shape',
    shapeKind: 'rect',
    x: Math.round(scrim.x),
    y: Math.round(scrim.y),
    w: Math.round(scrim.w),
    h: Math.round(scrim.h),
    zIndex: 1,
    opacity: 1,
    radiusPx: 0,
    fillHex: scrim.colorHex,
    gradientAngle: scrim.angleDeg,
    gradientStops: stops,
    fill: { type: 'linear', angleDeg: scrim.angleDeg, stops },
  };
}

function resolveScrimPolarityIsDark(sc: FreeformElement): boolean | null {
  const stops =
    sc.fill?.type === 'linear' || sc.fill?.type === 'radial'
      ? sc.fill.stops
      : sc.gradientStops;
  const primaryHex = stops?.[0]?.colorHex || sc.fillHex;
  if (primaryHex) {
    const lum = hexLuma(primaryHex);
    if (lum >= 0) return lum < 128;
  }
  if (sc.id.includes('_dark_')) return true;
  if (sc.id.includes('_light_')) return false;
  return null;
}

/**
 * Removes existing ungrouped `scrim_plan_*` layers of the same polarity that are spatially eclipsed
 * (`>= 75%` of their area covered) at the same/adjacent z-band (`|dz| <= 2`) by newly injected `scrim_shield_*`
 * layers, preventing sharp double-stacked scrim vertical step-lines (e.g. Deck A S1 x=380).
 */
export function pruneEclipsedPlanScrims(
  elements: FreeformElement[],
  incomingShields: ReadonlyArray<FreeformElement>,
): { elements: FreeformElement[]; prunedCount: number } {
  if (incomingShields.length === 0) return { elements, prunedCount: 0 };
  const shieldPols = incomingShields.map((ns) => ({
    el: ns,
    isDark: resolveScrimPolarityIsDark(ns),
  }));
  let prunedCount = 0;
  const filtered = elements.filter((el) => {
    if (el.kind !== 'shape' || !el.id.startsWith('scrim_plan_') || Boolean(el.groupId)) return true;
    const elDark = resolveScrimPolarityIsDark(el);
    if (elDark === null) return true;
    const elArea = Math.max(1, el.w * el.h);
    const elZ = el.zIndex ?? 1;
    const eclipsed = shieldPols.some(({ el: ns, isDark }) => {
      if (isDark === null || isDark !== elDark) return false;
      if (Math.abs(elZ - (ns.zIndex ?? 1)) > 2) return false;
      const ix = Math.max(0, Math.min(el.x + el.w, ns.x + ns.w) - Math.max(el.x, ns.x));
      const iy = Math.max(0, Math.min(el.y + el.h, ns.y + ns.h) - Math.max(el.y, ns.y));
      return (ix * iy) / elArea >= 0.75;
    });
    if (eclipsed) {
      prunedCount++;
      return false;
    }
    return true;
  });
  return { elements: filtered, prunedCount };
}

function isBackdropPhotoBeneathShield(el: FreeformElement): boolean {
  return (
    el.kind === 'image' &&
    !el.transparentAsset &&
    !el.svgMarkup &&
    (el.id === 'bp_located_web_photo' ||
      el.id.startsWith('bp_located_web_photo_') ||
      el.id === 'bp_hero_web_scene' ||
      (el.zIndex ?? 1) <= 1 ||
      (el.w >= 1100 && el.h >= 560 && (el.zIndex ?? 1) <= 2))
  );
}

function insertContrastShieldsAboveBackdropPhotos(
  baseElements: FreeformElement[],
  shields: FreeformElement[],
): FreeformElement[] {
  if (shields.length === 0) return baseElements;
  let maxPhotoZ = -1;
  for (const el of baseElements) {
    if (isBackdropPhotoBeneathShield(el)) {
      maxPhotoZ = Math.max(maxPhotoZ, el.zIndex ?? 0);
    }
  }
  const shieldZ = maxPhotoZ >= 0 ? Math.max(1, maxPhotoZ + 1) : 1;
  let minForegroundZ = Infinity;
  for (const el of baseElements) {
    if (isScrimShape(el) || isBackdropPhotoBeneathShield(el)) continue;
    const z = el.zIndex ?? 1;
    if (z < minForegroundZ) minForegroundZ = z;
  }
  const liftDelta = minForegroundZ <= shieldZ ? shieldZ + 1 - minForegroundZ : 0;
  const out: FreeformElement[] = baseElements.map((el) =>
    liftDelta > 0 && !isScrimShape(el) && !isBackdropPhotoBeneathShield(el)
      ? { ...el, zIndex: (el.zIndex ?? 1) + liftDelta }
      : { ...el },
  );
  const positionedShields = shields.map((sc) => ({ ...sc, zIndex: shieldZ }));
  let insertAfterIdx = -1;
  for (let i = 0; i < out.length; i++) {
    if (isBackdropPhotoBeneathShield(out[i])) insertAfterIdx = i;
  }
  out.splice(insertAfterIdx + 1, 0, ...positionedShields);
  return out;
}

function estimateTextGlyphHorizontalSpan(t: FreeformElement): { left: number; right: number } {
  const plain = getElementPlainText(t);
  if (!plain.trim()) return { left: t.x, right: t.x };
  const fs = t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
  const ls = t.letterSpacingPx ?? t.paragraphs?.[0]?.runs?.[0]?.letterSpacingPx ?? 0;
  const padLeft = typeof t.paddingPx === 'number' ? t.paddingPx : (t.paddingPx?.left ?? 0);
  const padRight = typeof t.paddingPx === 'number' ? t.paddingPx : (t.paddingPx?.right ?? 0);
  let maxLineW = 0;
  for (const ln of plain.split(/\r?\n/)) {
    let lw = 0;
    for (const ch of ln) {
      if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef—–]/.test(ch)) lw += fs * 1.03;
      else if (/\s/.test(ch)) lw += fs * 0.28;
      else if (/[A-ZMW@#%&]/.test(ch)) lw += fs * 0.66;
      else if (/[ilIjtfr1.,;:'"!|()]/.test(ch)) lw += fs * 0.32;
      else lw += fs * 0.52;
    }
    if (ln.length > 1) lw += Math.max(0, ls) * (ln.length - 1);
    if (lw > maxLineW) maxLineW = lw;
  }
  const glyphW = Math.min(Math.max(0, t.w - padLeft - padRight), Math.ceil(maxLineW + 8));
  const align = t.align || t.paragraphs?.[0]?.align || 'left';
  if (align === 'right') {
    const right = t.x + t.w - padRight;
    return { left: Math.max(t.x, right - glyphW), right };
  }
  if (align === 'center') {
    const cx = t.x + t.w * 0.5;
    return {
      left: Math.max(t.x, Math.floor(cx - glyphW * 0.5)),
      right: Math.min(t.x + t.w, Math.ceil(cx + glyphW * 0.5)),
    };
  }
  const left = t.x + padLeft;
  return { left, right: Math.min(t.x + t.w, left + glyphW) };
}

function getDirectionalScrimReadableCoreRect(sc: FreeformElement): {
  effX1: number;
  effX2: number;
  effY1: number;
  effY2: number;
} {
  const stops = sc.fill?.type === 'linear' ? sc.fill.stops : sc.gradientStops;
  const fadesToClear = Boolean(
    stops && stops.length >= 2 && (stops[stops.length - 1].alpha ?? 1) <= 0.15,
  );
  const ang = sc.fill?.type === 'linear' ? sc.fill.angleDeg : sc.gradientAngle;
  let effX1 = sc.x;
  let effX2 = sc.x + sc.w;
  let effY1 = sc.y;
  let effY2 = sc.y + sc.h;
  if (fadesToClear) {
    if (ang === 90) effX2 = sc.x + sc.w * 0.78;
    else if (ang === 270) effX1 = sc.x + sc.w * 0.22;
    else if (ang === 180) effY2 = sc.y + sc.h * 0.78;
    else if (ang === 0) effY1 = sc.y + sc.h * 0.22;
  }
  return { effX1, effX2, effY1, effY2 };
}

function hasOpaqueNonScrimBackingFill(e: FreeformElement): boolean {
  if (e.kind !== 'shape' || isScrimShape(e) || e.fill?.type === 'none') return false;
  if ((e.opacity ?? 1) < 0.72 || e.w < 28 || e.h < 24) return false;
  if (typeof e.fillAlpha === 'number' && e.fillAlpha < 0.72) return false;
  if (e.fill?.type === 'solid' && typeof e.fill.alpha === 'number' && e.fill.alpha < 0.72) return false;
  const stops =
    e.gradientStops && e.gradientStops.length >= 2
      ? e.gradientStops
      : e.fill?.type === 'linear' || e.fill?.type === 'radial'
        ? e.fill.stops
        : undefined;
  if (stops && stops.length >= 2) {
    return stops.every((st) => (st.alpha ?? 1) >= 0.72);
  }
  return Boolean(e.fillHex || (e.fill?.type === 'solid' && e.fill.colorHex) || e.gradientFrom);
}

/**
 * Resolves the local solid background hex behind a photo's feathered edge strip:
 * when a distinct non-scrim solid split-panel shape (`zIndex <= img.zIndex`) covers >= 55%
 * of the feathered edge strip (or immediate 12px outer neighbor strip), returns that panel's
 * `fillHex` instead of global `backgroundColor` (eliminating pale-white stripes over two-tone panels).
 */
function resolveLocalFeatherBgHex(
  elements: FreeformElement[],
  imgEl: FreeformElement,
  side: FeatherSide,
  featherBox: { x: number; y: number; w: number; h: number },
  fallbackBg: string,
): string {
  const normFallback = fallbackBg.trim().toUpperCase();
  const imgZ = imgEl.zIndex ?? 0;
  const featherArea = Math.max(1, featherBox.w * featherBox.h);
  const outerStrip =
    side === 'top' && imgEl.y >= 8
      ? { x: Math.round(imgEl.x), y: Math.max(0, Math.round(imgEl.y) - 12), w: Math.round(imgEl.w), h: Math.min(12, Math.round(imgEl.y)) }
      : side === 'bottom' && imgEl.y + imgEl.h <= 712
        ? { x: Math.round(imgEl.x), y: Math.round(imgEl.y + imgEl.h), w: Math.round(imgEl.w), h: Math.min(12, 720 - Math.round(imgEl.y + imgEl.h)) }
        : side === 'left' && imgEl.x >= 8
          ? { x: Math.max(0, Math.round(imgEl.x) - 12), y: Math.round(imgEl.y), w: Math.min(12, Math.round(imgEl.x)), h: Math.round(imgEl.h) }
          : side === 'right' && imgEl.x + imgEl.w <= 1272
            ? { x: Math.round(imgEl.x + imgEl.w), y: Math.round(imgEl.y), w: Math.min(12, 1280 - Math.round(imgEl.x + imgEl.w)), h: Math.round(imgEl.h) }
            : null;
  const outerArea = outerStrip ? Math.max(1, outerStrip.w * outerStrip.h) : 0;

  let bestHex: string | null = null;
  let bestZ = -Infinity;
  let bestCov = 0;
  let bestArea = Infinity;
  for (const sh of elements) {
    if (sh.kind !== 'shape' || isScrimShape(sh)) continue;
    const shZ = sh.zIndex ?? 0;
    if (shZ > imgZ) continue;
    if (sh.w < 120 || sh.h < 80) continue;
    if (sh.fill?.type === 'none' || sh.fill?.type === 'linear' || sh.fill?.type === 'radial') continue;
    if (sh.gradientStops && sh.gradientStops.length >= 2) continue;
    if ((sh.opacity ?? 1) < 0.72) continue;
    if (typeof sh.fillAlpha === 'number' && sh.fillAlpha < 0.72) continue;
    if (sh.fill?.type === 'solid' && typeof sh.fill.alpha === 'number' && sh.fill.alpha < 0.72) continue;
    const rawHex = (sh.fill?.type === 'solid' ? sh.fill.colorHex : sh.fillHex)?.trim().toUpperCase();
    if (!rawHex || !/^#[0-9A-F]{6}$/.test(rawHex) || rawHex === normFallback) continue;

    const ixF = Math.max(0, Math.min(sh.x + sh.w, featherBox.x + featherBox.w) - Math.max(sh.x, featherBox.x));
    const iyF = Math.max(0, Math.min(sh.y + sh.h, featherBox.y + featherBox.h) - Math.max(sh.y, featherBox.y));
    const covFeather = (ixF * iyF) / featherArea;
    let covOuter = 0;
    if (outerStrip && outerArea > 0) {
      const ixO = Math.max(0, Math.min(sh.x + sh.w, outerStrip.x + outerStrip.w) - Math.max(sh.x, outerStrip.x));
      const iyO = Math.max(0, Math.min(sh.y + sh.h, outerStrip.y + outerStrip.h) - Math.max(sh.y, outerStrip.y));
      covOuter = (ixO * iyO) / outerArea;
    }
    const cov = Math.max(covFeather, covOuter);
    if (cov < 0.55) continue;
    const shArea = sh.w * sh.h;
    if (shZ > bestZ || (shZ === bestZ && (cov > bestCov + 0.02 || (Math.abs(cov - bestCov) <= 0.02 && shArea < bestArea)))) {
      bestHex = rawHex;
      bestZ = shZ;
      bestCov = cov;
      bestArea = shArea;
    }
  }
  return bestHex || normFallback;
}

export async function applyBackdropContrastShield(
  elements: FreeformElement[],
  backdropDataUrl: string | undefined,
  ds: DesignSystem,
  options?: {
    referenceDataUrl?: string;
    spec?: SlideSpec;
    deckTitle?: string;
    preserveVlmAuthored?: boolean;
    visualSlidePlan?: VisualSlidePlan | null;
  },
): Promise<{ elements: FreeformElement[]; scrimCount: number; scan?: BackdropZoneScanResult }> {
  if (!backdropDataUrl || !isRasterDataUrl(backdropDataUrl)) {
    return { elements, scrimCount: 0 };
  }

  // Respect explicit VLM scrimZones: if VLM already materialized `scrim_plan_*` zones covering the slide,
  // treat those scrims as authoritative and skip overwriting them unless exposed unshielded text remains.
  let workingElements = elements;
  let exposedTexts = workingElements.filter(
    (el) =>
      el.kind === 'text' &&
      Boolean(getElementPlainText(el)) &&
      !isTextCoveredByBackingCard(el, workingElements),
  );
  if (exposedTexts.length === 0) {
    return { elements: workingElements, scrimCount: 0 };
  }

  // Reference-calibrated scrim pass (aligns direction, width, color & falloff curve against reference cell + real base photo)
  let envelopeScrim: CalibratedBackdropScrimSpec | undefined;
  if (options?.referenceDataUrl && isRasterDataUrl(options.referenceDataUrl)) {
    try {
      const cal = await calibrateBackdropScrimViaPython({
        referenceBase64: options.referenceDataUrl,
        backdropBase64: backdropDataUrl,
        textBoxes: exposedTexts.map((t) => ({
          id: t.id,
          x: t.x,
          y: t.y,
          w: t.w,
          h: t.h,
          textColorHex: getElementEffectiveTextColorHex(t, ds),
        })),
        isDarkTheme: ds.isDark,
        fallbackColorHex: ds.palette.bg,
      });

      if (cal.mode === 'reference-exact') {
        const cleaned = workingElements.filter((el) => !el.id.startsWith('scrim_shield_'));
        const exactScrims =
          cal.scrims && cal.scrims.length > 0
            ? cal.scrims
            : cal.hasScrim && cal.scrim
              ? [cal.scrim]
              : [];
        if (cal.hasScrim && exactScrims.length > 0) {
          const builtScrims = exactScrims.map((sc, idx) =>
            buildCalibratedScrimElement(sc, exactScrims.length > 1 ? `exact_${idx + 1}` : 'exact'),
          );
          const deduped = pruneEclipsedPlanScrims(cleaned, builtScrims).elements;
          const out = insertContrastShieldsAboveBackdropPhotos(deduped, builtScrims);
          return { elements: out, scrimCount: builtScrims.length };
        }
        return { elements: cleaned, scrimCount: 0 };
      }

      if (cal.mode === 'reference-envelope' && cal.hasScrim && cal.scrim) {
        envelopeScrim = cal.scrim;
      }
    } catch {
      // Non-fatal: fall through to local backdrop contrast scan
    }
  }

  if (exposedTexts.length === 0) {
    return { elements: workingElements, scrimCount: 0 };
  }

  let scan: BackdropZoneScanResult;
  try {
    const scanBoxes: Array<{ id: string; x: number; y: number; w: number; h: number; textColorHex?: string }> = [];
    for (const t of exposedTexts) {
      const textColorHex = getElementEffectiveTextColorHex(t, ds);
      scanBoxes.push({ id: t.id, x: t.x, y: t.y, w: t.w, h: t.h, textColorHex });
      // For wide exposed headings/subtitles (>= 560px), also probe left & right 35% tails so a localized
      // bright spacecraft/sun flare on one edge is NEVER masked by a calm box-wide 90th percentile!
      if (t.w >= 560) {
        const segW = Math.max(48, Math.round(t.w * 0.35));
        scanBoxes.push({ id: `${t.id}__seg_l`, x: t.x, y: t.y, w: segW, h: t.h, textColorHex });
        scanBoxes.push({
          id: `${t.id}__seg_r`,
          x: Math.max(t.x, Math.round(t.x + t.w - segW)),
          y: t.y,
          w: segW,
          h: t.h,
          textColorHex,
        });
      }
    }
    scan = await analyzeBackdropZonesViaPython({
      imageBase64: backdropDataUrl,
      isDarkTheme: ds.isDark,
      boxes: scanBoxes,
    });
  } catch {
    return { elements: workingElements, scrimCount: 0 };
  }

  const flaggedDark: FreeformElement[] = [];
  const flaggedLight: FreeformElement[] = [];
  const flaggedDarkIds = new Set<string>();
  const flaggedLightIds = new Set<string>();
  const byId = new Map(exposedTexts.map((t) => [t.id, t]));
  const hexLumaLocal = (hex: string): number => {
    const rgb = hexRgbTriplet(hex);
    if (!rgb) return 200;
    return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
  };

  for (const ba of scan.boxAnalyses || []) {
    const baseId = ba.id.replace(/__seg_[lr]$/, '');
    const t = byId.get(baseId);
    if (!t) continue;
    const effColor = getElementEffectiveTextColorHex(t, ds);
    if (ds.isDark) {
      // STRICT POLARITY: never emit a white fog scrim on dark themes unless envelope explicitly requires light scrim for dark text,
      // and NEVER bleach chromatic VLM text (gold, amber, coral, teal, crimson) toward beige #ECE2CE!
      if (envelopeScrim && !envelopeScrim.isDarkScrim && hexLumaLocal(effColor) <= 115) {
        if ((ba.needsLightScrim || ba.needsDarkScrim) && !flaggedLightIds.has(t.id)) {
          flaggedLightIds.add(t.id);
          flaggedLight.push(t);
        }
      } else if ((ba.needsDarkScrim || ba.needsLightScrim) && !flaggedDarkIds.has(t.id)) {
        flaggedDarkIds.add(t.id);
        flaggedDark.push(t);
      }
    } else {
      const isBrightCoverText = hexLumaLocal(effColor) >= 168;
      if ((isBrightCoverText && (ba.needsDarkScrim || envelopeScrim?.isDarkScrim)) || (envelopeScrim?.isDarkScrim && ba.needsDarkScrim)) {
        // Light-theme decks frequently use dark cinematic covers with white typography: NEVER put a white scrim behind white text!
        if (!flaggedDarkIds.has(t.id)) {
          flaggedDarkIds.add(t.id);
          flaggedDark.push(t);
        }
      } else if (ba.needsLightScrim) {
        if (!flaggedLightIds.has(t.id)) {
          flaggedLightIds.add(t.id);
          flaggedLight.push(t);
        }
      } else if (ba.needsDarkScrim && flaggedDark.length === 0) {
        if (!flaggedLightIds.has(t.id)) {
          flaggedLightIds.add(t.id);
          flaggedLight.push(t);
        }
      }
    }
  }

  if (flaggedDark.length === 0 && flaggedLight.length === 0) {
    return { elements: workingElements, scrimCount: 0, scan };
  }

  // Place directional contrast scrim strictly ABOVE backdrop/located photos and strictly BELOW cards/text!
  if (envelopeScrim) {
    const envEl = buildCalibratedScrimElement(envelopeScrim, 'env');
    const envScrims: FreeformElement[] = [envEl];
    const flaggedAll = [...flaggedDark, ...flaggedLight];
    const analysisById = new Map((scan.boxAnalyses || []).map((ba) => [ba.id, ba]));
    const existingPlanScrims = workingElements.filter(
      (e) => e.kind === 'shape' && isScrimShape(e) && !e.id.startsWith('scrim_shield_'),
    );
    const scanZones = scan.zones || [];

    // Verify full horizontal contrast coverage across every flagged upper/wide exposed text band:
    // if a wide subtitle/heading (e.g. T5 at x=54..1222) crosses into a bright sunlit spacecraft/sky flare
    // where existing scrim_plan_* stopped early or envEl faded out prematurely (contrast < 4.5:1),
    // smoothly extend/strengthen full-width top atmospheric shielding to guarantee >= 4.5:1 end-to-end!
    const underShieldedUpper: FreeformElement[] = [];
    let maxNeededUpperAlpha = 0;
    const polarityFlagged = envelopeScrim.isDarkScrim ? flaggedDark : flaggedLight;
    for (const t of polarityFlagged) {
      if (t.y + t.h > 440) continue;
      const baFull = analysisById.get(t.id);
      const baLeft = analysisById.get(`${t.id}__seg_l`);
      const baRight = analysisById.get(`${t.id}__seg_r`);
      const segs = [baFull, baLeft, baRight].filter(
        (x): x is NonNullable<typeof baFull> => Boolean(x),
      );
      if (segs.length === 0) continue;
      const genuinelyLowContrast = segs.some((seg) =>
        envelopeScrim.isDarkScrim
          ? seg.needsDarkScrim || seg.contrastRatio < 4.5
          : seg.needsLightScrim || seg.contrastRatio < 4.5,
      );
      if (!genuinelyLowContrast) continue;
      const tHex = getElementEffectiveTextColorHex(t, ds);
      const tLumRaw = hexLuma(tHex);
      const tRelLum = srgbLuma255ToRelLum(tLumRaw >= 0 ? tLumRaw : envelopeScrim.isDarkScrim ? 240 : 20);
      const scrimLumRaw = hexLuma(envelopeScrim.colorHex);
      const scrimLum255 = scrimLumRaw >= 0 ? scrimLumRaw : envelopeScrim.isDarkScrim ? 10 : 246;
      const probeY = clamp(t.y + t.h - Math.min(6, t.h * 0.2), 0, 719);
      let worstNeededForText = 0;
      for (const frac of [0.05, 0.25, 0.5, 0.75, 0.95]) {
        const probeX = clamp(t.x + t.w * frac, 0, 1279);
        const segForFrac = frac <= 0.35 ? (baLeft || baFull) : frac >= 0.65 ? (baRight || baFull) : baFull;
        const zone = scanZones.find(
          (z) => probeX >= z.x && probeX <= z.x + z.w && probeY >= z.y && probeY <= z.y + z.h,
        );
        const segLum = segForFrac
          ? envelopeScrim.isDarkScrim
            ? segForFrac.p90Lum
            : segForFrac.p10Lum
          : envelopeScrim.isDarkScrim
            ? 0
            : 255;
        const localBgLum = envelopeScrim.isDarkScrim
          ? Math.max(segLum, zone ? zone.p90Lum : 0)
          : Math.min(segLum, zone ? zone.p10Lum : 255);
        let transmittance = 1 - evalScrimAlphaAt(envEl, probeX, probeY);
        for (const ps of existingPlanScrims) {
          transmittance *= 1 - evalScrimAlphaAt(ps, probeX, probeY);
        }
        const curCombinedAlpha = clamp(1 - transmittance, 0, 1);
        const curBlended = curCombinedAlpha * scrimLum255 + (1 - curCombinedAlpha) * localBgLum;
        const curContrast = wcagContrastBetweenRelLums(tRelLum, srgbLuma255ToRelLum(curBlended));
        if (curContrast < 4.5) {
          const reqA = computeRequiredScrimAlphaForContrast(
            tHex,
            envelopeScrim.colorHex,
            localBgLum,
            envelopeScrim.isDarkScrim,
            4.5,
          );
          if (reqA > worstNeededForText) worstNeededForText = reqA;
        }
      }
      if (worstNeededForText > 0.05) {
        underShieldedUpper.push(t);
        if (worstNeededForText > maxNeededUpperAlpha) maxNeededUpperAlpha = worstNeededForText;
      }
    }

    if (underShieldedUpper.length > 0) {
      const maxUpperBottom = Math.max(...underShieldedUpper.map((t) => t.y + t.h));
      const targetH = Math.round(clamp((maxUpperBottom + 24) / 0.62, 220, 480));
      const targetAlpha = clamp(maxNeededUpperAlpha + 0.06, 0.52, 0.72);
      const topA0 = Number(clamp(targetAlpha + 0.14, 0.64, 0.84).toFixed(2));
      const topA48 = Number(clamp(targetAlpha + 0.06, 0.56, 0.76).toFixed(2));
      const topA74 = Number(clamp(targetAlpha * 0.52, 0.24, 0.42).toFixed(2));
      const upgradedStops: GradientStop[] = [
        { pos: 0, colorHex: envelopeScrim.colorHex, alpha: topA0 },
        { pos: 48, colorHex: envelopeScrim.colorHex, alpha: topA48 },
        { pos: 74, colorHex: envelopeScrim.colorHex, alpha: topA74 },
        { pos: 100, colorHex: envelopeScrim.colorHex, alpha: 0 },
      ];
      const isFullWidthTopEnv =
        envEl.fill?.type === 'linear' &&
        envEl.x <= 8 &&
        envEl.w >= 1260 &&
        envEl.y <= 8 &&
        (envEl.gradientAngle === 180 || envEl.fill.angleDeg === 180);
      if (isFullWidthTopEnv) {
        envEl.x = 0;
        envEl.y = 0;
        envEl.w = 1280;
        envEl.h = Math.max(envEl.h, targetH);
        envEl.gradientAngle = 180;
        envEl.gradientStops = upgradedStops;
        envEl.fill = { type: 'linear', angleDeg: 180, stops: upgradedStops };
      } else {
        envScrims.push({
          id: `scrim_shield_${envelopeScrim.isDarkScrim ? 'dark' : 'light'}_env_top_${Date.now().toString(36).slice(-4)}`,
          name: '顶部全宽柔光护盾',
          kind: 'shape',
          shapeKind: 'rect',
          x: 0,
          y: 0,
          w: 1280,
          h: targetH,
          zIndex: 1,
          opacity: 1,
          radiusPx: 0,
          fillHex: envelopeScrim.colorHex,
          gradientAngle: 180,
          gradientStops: upgradedStops,
          fill: { type: 'linear', angleDeg: 180, stops: upgradedStops },
        });
      }
    }

    const hasSolidBottomBand = workingElements.some(
      (e) => e.kind === 'shape' && e.w >= 1200 && e.y >= 520 && (e.opacity ?? 1) >= 0.85,
    );
    const outerBottomCaps = hasSolidBottomBand
      ? []
      : flaggedAll.filter(
          (t) =>
            t.y >= 548 &&
            t.h <= 145 &&
            (t.x < envEl.x + 20 || t.x + t.w > envEl.x + envEl.w - 40),
        );
    if (outerBottomCaps.length > 0 && envEl.w < 1150) {
      const botStops: GradientStop[] = [
        { pos: 0, colorHex: envelopeScrim.colorHex, alpha: 0 },
        { pos: 55, colorHex: envelopeScrim.colorHex, alpha: envelopeScrim.isDarkScrim ? 0.55 : 0.48 },
        { pos: 100, colorHex: envelopeScrim.colorHex, alpha: envelopeScrim.isDarkScrim ? 0.78 : 0.72 },
      ];
      envScrims.push({
        id: `scrim_shield_${envelopeScrim.isDarkScrim ? 'dark' : 'light'}_env_bot_${Date.now().toString(36).slice(-4)}`,
        name: '底部注释柔光护盾',
        kind: 'shape',
        shapeKind: 'rect',
        x: 0,
        y: 540,
        w: 1280,
        h: 180,
        zIndex: 1,
        opacity: 1,
        radiusPx: 0,
        fillHex: envelopeScrim.colorHex,
        gradientAngle: 180,
        gradientStops: botStops,
        fill: { type: 'linear', angleDeg: 180, stops: botStops },
      });
    }
    const out = insertContrastShieldsAboveBackdropPhotos(workingElements, envScrims);
    return { elements: out, scrimCount: envScrims.length, scan };
  }

  const buildDirectionalScrim = (
    group: FreeformElement[],
    scrimColorHex: string,
    suffix: string,
  ): FreeformElement[] => {
    // Exclude wide thin bottom captions (e.g. cover metadata strip at y>=560, w>=820) from dragging
    // a left-aligned hero scrim across the entire right-side hero subject!
    const primaryTexts = group.filter((t) => !(t.w >= 820 && t.h <= 56 && t.y >= 560));
    const anchorGroup = primaryTexts.length > 0 ? primaryTexts : group;
    const minX = Math.min(...anchorGroup.map((t) => t.x));
    const maxX = Math.max(...anchorGroup.map((t) => t.x + t.w));
    const maxY = Math.max(...anchorGroup.map((t) => t.y + t.h));
    const centerX = (minX + maxX) / 2;

    // Anchor soft editorial vignette scrim smoothly to the closest edge so it feels like cinematic lighting, not a box!
    const isLeftHeavy = centerX < 580;
    const isRightHeavy = centerX > 700;
    const isDarkScrim = suffix === 'dark';

    let sx: number;
    let sy = 0;
    let sw: number;
    let sh = 720;
    let angleDeg: number;
    let stops: GradientStop[];

    if (isLeftHeavy) {
      sx = 0;
      sw = clamp(Math.round(maxX + 120), 420, 680);
      angleDeg = 90;
      stops = isDarkScrim
        ? [
            { pos: 0, colorHex: scrimColorHex, alpha: 0.94 },
            { pos: 45, colorHex: scrimColorHex, alpha: 0.78 },
            { pos: 78, colorHex: scrimColorHex, alpha: 0.28 },
            { pos: 100, colorHex: scrimColorHex, alpha: 0 },
          ]
        : [
            { pos: 0, colorHex: scrimColorHex, alpha: 0.84 },
            { pos: 60, colorHex: scrimColorHex, alpha: 0.54 },
            { pos: 100, colorHex: scrimColorHex, alpha: 0 },
          ];
    } else if (isRightHeavy) {
      sx = clamp(Math.round(minX - 120), 600, 860);
      sw = 1280 - sx;
      angleDeg = 270;
      stops = isDarkScrim
        ? [
            { pos: 0, colorHex: scrimColorHex, alpha: 0.94 },
            { pos: 45, colorHex: scrimColorHex, alpha: 0.78 },
            { pos: 78, colorHex: scrimColorHex, alpha: 0.28 },
            { pos: 100, colorHex: scrimColorHex, alpha: 0 },
          ]
        : [
            { pos: 0, colorHex: scrimColorHex, alpha: 0.84 },
            { pos: 60, colorHex: scrimColorHex, alpha: 0.54 },
            { pos: 100, colorHex: scrimColorHex, alpha: 0 },
          ];
    } else {
      // Wide/full-width text over full-bleed backdrop -> ALWAYS edge-to-edge smooth cinematic veil (ZERO floating box seams!)
      sx = 0;
      sw = 1280;
      const spansFullWidth = minX <= 300 && maxX >= 900;
      const anchorLeft = !spansFullWidth && minX <= 220;
      if (spansFullWidth && maxY <= 420) {
        sh = Math.round(clamp((maxY + 24) / 0.62, 220, 480));
        angleDeg = 180;
        stops = isDarkScrim
          ? [
              { pos: 0, colorHex: scrimColorHex, alpha: 0.80 },
              { pos: 48, colorHex: scrimColorHex, alpha: 0.70 },
              { pos: 74, colorHex: scrimColorHex, alpha: 0.34 },
              { pos: 100, colorHex: scrimColorHex, alpha: 0 },
            ]
          : [
              { pos: 0, colorHex: scrimColorHex, alpha: 0.76 },
              { pos: 52, colorHex: scrimColorHex, alpha: 0.62 },
              { pos: 78, colorHex: scrimColorHex, alpha: 0.28 },
              { pos: 100, colorHex: scrimColorHex, alpha: 0 },
            ];
      } else {
        angleDeg = anchorLeft ? 90 : 180;
        stops = anchorLeft
          ? [
              { pos: 0, colorHex: scrimColorHex, alpha: isDarkScrim ? 0.92 : 0.82 },
              { pos: 52, colorHex: scrimColorHex, alpha: isDarkScrim ? 0.68 : 0.54 },
              { pos: 84, colorHex: scrimColorHex, alpha: isDarkScrim ? 0.22 : 0.14 },
              { pos: 100, colorHex: scrimColorHex, alpha: 0 },
            ]
          : [
              { pos: 0, colorHex: scrimColorHex, alpha: 0.56 },
              { pos: 55, colorHex: scrimColorHex, alpha: 0.62 },
              { pos: 100, colorHex: scrimColorHex, alpha: 0.72 },
            ];
      }
    }

    const scrims: FreeformElement[] = [
      {
        id: `scrim_shield_${suffix}_${Date.now().toString(36).slice(-4)}`,
        name: '智能对比度柔光护盾',
        kind: 'shape',
        shapeKind: 'rect',
        x: sx,
        y: sy,
        w: sw,
        h: sh,
        zIndex: 1,
        opacity: 1,
        radiusPx: 0,
        fillHex: scrimColorHex,
        gradientAngle: angleDeg,
        gradientStops: stops,
        fill: { type: 'linear', angleDeg, stops },
      },
    ];

    // If a wide upper-half standalone heading/subtitle extends beyond a side directional scrim into a bright flare,
    // add a smooth full-width top-down atmospheric veil covering the full horizontal text band!
    const wideUpperExposed = group.filter(
      (t) => t.y + t.h <= 420 && (t.x + t.w > sx + sw - 40 || t.x < sx + 40),
    );
    if (wideUpperExposed.length > 0 && sw < 1280) {
      const maxTopBottom = Math.max(...wideUpperExposed.map((t) => t.y + t.h));
      const topH = Math.round(clamp((maxTopBottom + 24) / 0.62, 220, 480));
      const topStops: GradientStop[] = [
        { pos: 0, colorHex: scrimColorHex, alpha: isDarkScrim ? 0.78 : 0.72 },
        { pos: 48, colorHex: scrimColorHex, alpha: isDarkScrim ? 0.68 : 0.60 },
        { pos: 74, colorHex: scrimColorHex, alpha: isDarkScrim ? 0.32 : 0.26 },
        { pos: 100, colorHex: scrimColorHex, alpha: 0 },
      ];
      scrims.push({
        id: `scrim_shield_${suffix}_top_${Date.now().toString(36).slice(-4)}`,
        name: '顶部全宽柔光护盾',
        kind: 'shape',
        shapeKind: 'rect',
        x: 0,
        y: 0,
        w: 1280,
        h: topH,
        zIndex: 1,
        opacity: 1,
        radiusPx: 0,
        fillHex: scrimColorHex,
        gradientAngle: 180,
        gradientStops: topStops,
        fill: { type: 'linear', angleDeg: 180, stops: topStops },
      });
    }

    // If a wide bottom metadata line extends outside the directional side scrim, add a delicate bottom-edge feather veil
    const wideBottomCaps = group.filter(
      (t) => t.w >= 820 && t.h <= 56 && t.y >= 560 && t.x + t.w > sx + sw - 40,
    );
    if (wideBottomCaps.length > 0 && sw < 1280) {
      const botStops: GradientStop[] = [
        { pos: 0, colorHex: scrimColorHex, alpha: 0 },
        { pos: 55, colorHex: scrimColorHex, alpha: isDarkScrim ? 0.55 : 0.48 },
        { pos: 100, colorHex: scrimColorHex, alpha: isDarkScrim ? 0.78 : 0.72 },
      ];
      scrims.push({
        id: `scrim_shield_${suffix}_bot_${Date.now().toString(36).slice(-4)}`,
        name: '底部注释柔光护盾',
        kind: 'shape',
        shapeKind: 'rect',
        x: 0,
        y: 540,
        w: 1280,
        h: 180,
        zIndex: 1,
        opacity: 1,
        radiusPx: 0,
        fillHex: scrimColorHex,
        gradientAngle: 180,
        gradientStops: botStops,
        fill: { type: 'linear', angleDeg: 180, stops: botStops },
      });
    }

    return scrims;
  };

  const newScrims: FreeformElement[] = [];
  if (flaggedDark.length > 0) {
    const darkHex = ds.isDark ? ds.palette.bg : '#0B0E16';
    newScrims.push(...buildDirectionalScrim(flaggedDark, darkHex, 'dark'));
  }

  if (flaggedLight.length > 0) {
    const lightHex = !ds.isDark ? ds.palette.bg : '#F8F7F4';
    newScrims.push(...buildDirectionalScrim(flaggedLight, lightHex, 'light'));
  }

  const out = insertContrastShieldsAboveBackdropPhotos(workingElements, newScrims);
  return { elements: out, scrimCount: newScrims.length, scan };
}

export interface SyncFeatherScrimsTarget {
  elements: FreeformElement[];
  backgroundColor?: string;
  backgroundDataUrl?: string;
}

export interface SyncFeatherScrimsOptions {
  /** Optional target image element ID; if omitted, syncs ALL images with attached feather/readability scrims. */
  imageId?: string;
  /** Optional explicit slide background color (defaults to slide.freeform.backgroundColor when a SlideSpec is passed). */
  backgroundColor?: string;
  /** Optional full-canvas raster backdrop URL; skips opaque solid-color located-photo feathers over non-solid photo/clean-plate backdrops. */
  backgroundDataUrl?: string;
  /** Optional per-side edgeFade directive to add/update/remove feather scrims on the target image(s). */
  edgeFade?: PhotoEdgeFade;
  /** When true, always lock attached feather origin color to backgroundColor even if RGB distance > 42. */
  forceLockBgColor?: boolean;
  /** Optional slide visualStyle so stylized illustrations keep narrower explicit/moderate edge fades. */
  visualStyle?: VisualSlidePlan['visualStyle'];
}

type FeatherSide = 'left' | 'top' | 'right' | 'bottom';

function featherAngleForSide(side: FeatherSide): number {
  return side === 'left' ? 90 : side === 'right' ? 270 : side === 'top' ? 180 : 0;
}

function buildStandardFeatherStops(colorHex: string): GradientStop[] {
  return [
    { pos: 0, colorHex, alpha: 1 },
    { pos: 28, colorHex, alpha: 0.84 },
    { pos: 64, colorHex, alpha: 0.30 },
    { pos: 100, colorHex, alpha: 0 },
  ];
}

function buildLockedGradientStops(
  existingStops: GradientStop[] | undefined,
  colorHex: string,
  forceOpaqueOrigin: boolean,
): GradientStop[] {
  if (!existingStops || existingStops.length < 2) {
    return buildStandardFeatherStops(colorHex);
  }
  return existingStops.map((st, idx) => ({
    ...st,
    colorHex,
    ...(idx === 0 && forceOpaqueOrigin ? { alpha: 1 } : {}),
  }));
}

export function computeFeatherScrimBox(
  img: Pick<FreeformElement, 'x' | 'y' | 'w' | 'h'>,
  side: FeatherSide,
  cov: number,
): { x: number; y: number; w: number; h: number } {
  const imgX = Math.round(img.x);
  const imgY = Math.round(img.y);
  const imgR = Math.round(img.x + img.w);
  const imgB = Math.round(img.y + img.h);
  const safeCov = Math.max(1, Math.round(cov));

  // Extend 2px past the feathered edge (+ 1px bleed on perpendicular edges, bounded by [0..1280, 0..720])
  // so fractional CSS `transform: scale()` and PPTX EMU rounding NEVER leak a 1px subpixel photo hairline!
  if (side === 'left') {
    const x = Math.max(0, imgX - 2);
    const overhang = imgX - x;
    const w = Math.min(1280 - x, safeCov + overhang);
    const y = Math.max(0, imgY - 1);
    const yEnd = Math.min(720, imgB + 1);
    return { x, y, w: Math.max(1, w), h: Math.max(1, yEnd - y) };
  }
  if (side === 'right') {
    const x = clamp(imgR - safeCov, 0, 1279);
    const desiredEnd = Math.min(1280, imgR + 2);
    const w = Math.max(1, desiredEnd - x);
    const y = Math.max(0, imgY - 1);
    const yEnd = Math.min(720, imgB + 1);
    return { x, y, w, h: Math.max(1, yEnd - y) };
  }
  if (side === 'top') {
    const y = Math.max(0, imgY - 2);
    const overhang = imgY - y;
    const h = Math.min(720 - y, safeCov + overhang);
    const x = Math.max(0, imgX - 1);
    const xEnd = Math.min(1280, imgR + 1);
    return { x, y, w: Math.max(1, xEnd - x), h: Math.max(1, h) };
  }
  const y = clamp(imgB - safeCov, 0, 719);
  const desiredEnd = Math.min(720, imgB + 2);
  const h = Math.max(1, desiredEnd - y);
  const x = Math.max(0, imgX - 1);
  const xEnd = Math.min(1280, imgR + 1);
  return { x, y, w: Math.max(1, xEnd - x), h };
}

function extractInteriorFeatherCoverage(
  img: Pick<FreeformElement, 'x' | 'y' | 'w' | 'h'>,
  side: FeatherSide,
  scrim: Pick<FreeformElement, 'x' | 'y' | 'w' | 'h'>,
): number {
  const imgX = Math.round(img.x);
  const imgY = Math.round(img.y);
  const imgR = Math.round(img.x + img.w);
  const imgB = Math.round(img.y + img.h);
  if (side === 'left') {
    const overhang = imgX >= scrim.x && imgX - scrim.x <= 2 ? imgX - scrim.x : 0;
    return Math.max(1, Math.round(scrim.w) - overhang);
  }
  if (side === 'right') {
    const scrimR = Math.round(scrim.x + scrim.w);
    const overhang = scrimR >= imgR && scrimR - imgR <= 2 ? scrimR - imgR : 0;
    return Math.max(1, Math.round(scrim.w) - overhang);
  }
  if (side === 'top') {
    const overhang = imgY >= scrim.y && imgY - scrim.y <= 2 ? imgY - scrim.y : 0;
    return Math.max(1, Math.round(scrim.h) - overhang);
  }
  const scrimB = Math.round(scrim.y + scrim.h);
  const overhang = scrimB >= imgB && scrimB - imgB <= 2 ? scrimB - imgB : 0;
  return Math.max(1, Math.round(scrim.h) - overhang);
}

function resolveFeatherCoverageForImage(
  imgEl: Pick<FreeformElement, 'id' | 'w' | 'h'>,
  side: FeatherSide,
  requestedCoveragePx?: number,
  existingCoveragePx?: number,
  visualStyle?: VisualSlidePlan['visualStyle'],
): number {
  const horiz = side === 'left' || side === 'right';
  const isStylizedIllustration = visualStyle === 'stylized-illustration';
  const isIllustrationAsset = isStylizedIllustration || imgEl.id.startsWith('bp_i2i_asset_');
  const maxCov = horiz
    ? Math.min(Math.round(imgEl.w * 0.42), imgEl.w >= 1100 ? 460 : 340)
    : Math.min(Math.round(imgEl.h * 0.42), 260);
  const minSmoothCov =
    horiz && imgEl.w >= 460 && imgEl.h >= 460 && !isStylizedIllustration
      ? Math.min(Math.round(imgEl.w * 0.28), 220)
      : 24;
  if (requestedCoveragePx !== undefined) {
    const effectiveMin = isIllustrationAsset ? 24 : minSmoothCov;
    return Math.round(clamp(Math.max(requestedCoveragePx, effectiveMin), 24, Math.max(effectiveMin, maxCov)));
  }
  if (existingCoveragePx !== undefined && existingCoveragePx > 0) {
    const upperCap = horiz
      ? Math.min(Math.round(imgEl.w * 0.48), imgEl.w >= 1100 ? 520 : 400)
      : Math.min(Math.round(imgEl.h * 0.48), 320);
    return Math.round(clamp(existingCoveragePx, 24, Math.max(24, upperCap)));
  }
  const defaultCov = isStylizedIllustration
    ? horiz
      ? Math.min(Math.round(imgEl.w * 0.16), 120)
      : Math.min(Math.round(imgEl.h * 0.16), 96)
    : horiz
      ? imgEl.w * 0.28
      : imgEl.h * 0.26;
  return Math.round(
    clamp(
      Math.max(defaultCov, minSmoothCov),
      24,
      Math.max(minSmoothCov, maxCov),
    ),
  );
}

/**
 * Checks whether a text element is directly contained inside a shape container
 * (center within `card` ±4px and >= 50% of the text's area overlapping `card`).
 */
function isTextDirectlyInsideCard(t: FreeformElement, card: FreeformElement): boolean {
  if (t.kind !== 'text') return false;
  const cx = t.x + t.w * 0.5;
  const cy = t.y + t.h * 0.5;
  if (cx < card.x - 4 || cx > card.x + card.w + 4 || cy < card.y - 4 || cy > card.y + card.h + 4) {
    return false;
  }
  const ix = Math.max(0, Math.min(t.x + t.w, card.x + card.w) - Math.max(t.x, card.x));
  const iy = Math.max(0, Math.min(t.y + t.h, card.y + card.h) - Math.max(t.y, card.y));
  const tArea = Math.max(1, t.w * t.h);
  return (ix * iy) / tArea >= 0.5 && tArea <= card.w * card.h * 1.15;
}

/**
 * Computes the max zIndex across `imgEl`, optional `featherEl`, and any attached
 * `scrim_feather_*` / `scrim_readability_*` elements paired with `imgEl`.
 */
function resolvePhotoAndFeatherMaxZ(
  allElements: FreeformElement[],
  imgEl: FreeformElement,
  featherEl?: FreeformElement,
): number {
  let maxZ = Math.max(imgEl.zIndex ?? 0, featherEl?.zIndex ?? (imgEl.zIndex ?? 0));
  const featherPrefix = `scrim_feather_${imgEl.id}_`;
  const readPrefix = `scrim_readability_${imgEl.id}_`;
  const isLegacyLocated = imgEl.id === 'bp_located_web_photo';
  for (const el of allElements) {
    if (el.kind !== 'shape') continue;
    if (
      el.id.startsWith(featherPrefix) ||
      el.id.startsWith(readPrefix) ||
      (isLegacyLocated &&
        (el.id.startsWith('scrim_feather_located_photo_') ||
          el.id.startsWith('scrim_readability_located_photo_')))
    ) {
      maxZ = Math.max(maxZ, el.zIndex ?? 0);
    }
  }
  return maxZ;
}

/**
 * Ensures any non-scrim foreground elements sitting strictly above `imgEl` (pills, badges, back-cap accents,
 * icons, cards, lines), any non-backdrop foreground content card/panel/banner overlapping `imgEl`/`featherEl`
 * that owns grouped child texts or directly contains foreground texts (`zIndex > imgZ`), AND any slide text
 * overlapping `featherEl` sit strictly ABOVE `imgEl` and its feather scrims while preserving exact relative
 * `zIndex` ordering among overlapping/grouped foreground siblings!
 * Strictly idempotent: once all colliding elements have `zIndex > barrierZ`, returns `false` with zero mutations.
 */
function elevateForegroundOverPhotoFeather(
  allElements: FreeformElement[],
  imgEl: FreeformElement,
  featherEl?: FreeformElement,
): boolean {
  const imgZ = imgEl.zIndex ?? 0;
  const featherMaxZ = resolvePhotoAndFeatherMaxZ(allElements, imgEl, featherEl);
  const featherZ = featherEl ? Math.max(featherEl.zIndex ?? imgZ + 1, featherMaxZ) : featherMaxZ;
  let lifted = false;

  // 1) Lift non-text foreground elements that already sat above `imgEl` but collided with `featherEl`
  if (featherEl) {
    const collidingNonText = allElements.filter(
      (el) =>
        el !== imgEl &&
        el !== featherEl &&
        !isScrimShape(el) &&
        el.kind !== 'text' &&
        (el.zIndex ?? 0) > imgZ &&
        (el.zIndex ?? 0) <= featherZ &&
        rectsOverlap(el, featherEl),
    );

    if (collidingNonText.length > 0) {
      const minCollidingZ = Math.min(...collidingNonText.map((el) => el.zIndex ?? 0));
      const liftDelta = featherZ + 1 - minCollidingZ;
      const affectedGroups = new Set<string>();
      for (const el of collidingNonText) {
        if (el.groupId) affectedGroups.add(el.groupId);
      }
      for (const el of allElements) {
        if (el === imgEl || el === featherEl || isScrimShape(el)) continue;
        const elZ = el.zIndex ?? 0;
        if (elZ <= imgZ) continue;
        const inAffectedGroup = Boolean(el.groupId && affectedGroups.has(el.groupId));
        const overlapsFeatherOrColliding =
          rectsOverlap(el, featherEl) || collidingNonText.some((c) => rectsOverlap(el, c));
        if (inAffectedGroup || overlapsFeatherOrColliding) {
          el.zIndex = elZ + liftDelta;
          lifted = true;
        }
      }
    }
  }

  // 2) Elevate non-backdrop foreground content cards/panels/banners (`area < 0.55 * 1280 * 720`)
  //    that sit at or below `featherMaxZ` (e.g. `c_points_card` at z=4 under a z=7 photo!)
  //    ONLY when they are genuine foreground content cards (NEVER `z=0` decorative backdrops,
  //    `*_bg_*` / `*_backdrop*` panels, `z<=1` edge-bleed blocks, or chrome-only top/bottom headers)
  //    AND either were already above `imgEl` (`elZ > imgZ`) OR own genuine non-chrome content text
  //    overlapping `imgEl` or an attached feather scrim of `imgEl`.
  //    NEVER lift a card that encloses `imgEl` (e.g. a bento card or photo frame wrapping its own inset photo!).
  const MAX_FG_CARD_AREA = 0.55 * 1280 * 720;
  const imgArea = Math.max(1, imgEl.w * imgEl.h);
  const isBackdropShapeId = (id: string): boolean =>
    id.startsWith('bp_frame_') ||
    id.startsWith('bp_offline_') ||
    /(?:^|_)bg(?:_|$)/i.test(id) ||
    /(?:^|_)backdrop/i.test(id);
  const countCanvasEdgeTouches = (r: Pick<FreeformElement, 'x' | 'y' | 'w' | 'h'>): number => {
    let touches = 0;
    if (r.x <= 8) touches++;
    if (r.y <= 8) touches++;
    if (r.x + r.w >= 1272) touches++;
    if (r.y + r.h >= 712) touches++;
    return touches;
  };
  const isRunningChromeText = (t: FreeformElement): boolean =>
    t.layoutRole === 'chrome-header' ||
    t.layoutRole === 'chrome-footer' ||
    t.y <= 72 ||
    t.y >= 648;
  const attachedScrims: FreeformElement[] = [];
  if (featherEl) attachedScrims.push(featherEl);
  const imgFeatherPrefix = `scrim_feather_${imgEl.id}_`;
  const imgReadPrefix = `scrim_readability_${imgEl.id}_`;
  const isLegacyLocatedImg = imgEl.id === 'bp_located_web_photo';
  for (const s of allElements) {
    if (s.kind !== 'shape' || s === featherEl) continue;
    if (
      s.id.startsWith(imgFeatherPrefix) ||
      s.id.startsWith(imgReadPrefix) ||
      (isLegacyLocatedImg &&
        (s.id.startsWith('scrim_feather_located_photo_') ||
          s.id.startsWith('scrim_readability_located_photo_')))
    ) {
      attachedScrims.push(s);
    }
  }
  const overlapsPhotoOrAttachedScrim = (r: Pick<FreeformElement, 'x' | 'y' | 'w' | 'h'>): boolean =>
    rectsOverlap(r, imgEl) || attachedScrims.some((sc) => rectsOverlap(r, sc));

  const isGenuineContentCard = (el: FreeformElement): boolean =>
    (el.layoutRole === 'card-container' || /^vlm_cont_card_/i.test(el.id)) &&
    !(Boolean(el.bleedMode) && el.bleedMode !== 'none') &&
    countCanvasEdgeTouches(el) < 2;
  const getCardGroupBoundingBox = (card: FreeformElement): { x: number; y: number; w: number; h: number } => {
    if (!card.groupId) return card;
    let minX = card.x;
    let minY = card.y;
    let maxX = card.x + card.w;
    let maxY = card.y + card.h;
    for (const m of allElements) {
      if (
        m === imgEl ||
        m === featherEl ||
        m.groupId !== card.groupId ||
        isScrimShape(m) ||
        isBackdropShapeId(m.id)
      ) {
        continue;
      }
      if (m.kind === 'text' && isRunningChromeText(m)) continue;
      if (m.kind === 'shape' && m.w * m.h >= MAX_FG_CARD_AREA) continue;
      minX = Math.min(minX, m.x);
      minY = Math.min(minY, m.y);
      maxX = Math.max(maxX, m.x + m.w);
      maxY = Math.max(maxY, m.y + m.h);
    }
    return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
  };

  const foregroundCardsUnderPhoto = allElements.filter((el) => {
    if (el === imgEl || el === featherEl || el.kind !== 'shape' || isScrimShape(el)) return false;
    if (isBackdropShapeId(el.id)) return false;
    const elZ = el.zIndex ?? 0;
    if (elZ <= 1 && ((Boolean(el.bleedMode) && el.bleedMode !== 'none') || countCanvasEdgeTouches(el) >= 2)) {
      return false;
    }
    if (el.w * el.h >= MAX_FG_CARD_AREA) return false;
    if (elZ > featherMaxZ) return false;
    const genuineCard = isGenuineContentCard(el);
    const cardOrGroupBox = genuineCard ? getCardGroupBoundingBox(el) : el;
    if (!overlapsPhotoOrAttachedScrim(el) && !overlapsPhotoOrAttachedScrim(cardOrGroupBox)) return false;

    // Exclude photo-enclosing frames / bento cards that own `imgEl` as an inset child
    if (el.groupId && imgEl.groupId && el.groupId === imgEl.groupId) return false;
    const imgIx = Math.max(0, Math.min(el.x + el.w, imgEl.x + imgEl.w) - Math.max(el.x, imgEl.x));
    const imgIy = Math.max(0, Math.min(el.y + el.h, imgEl.y + imgEl.h) - Math.max(el.y, imgEl.y));
    if ((imgIx * imgIy) / imgArea >= 0.7) return false;

    const ownedTexts = allElements.filter(
      (t) =>
        t.kind === 'text' &&
        (t.zIndex ?? 1) > imgZ &&
        ((Boolean(el.groupId) && t.groupId === el.groupId) || isTextDirectlyInsideCard(t, el)),
    );
    const hasNonChromeOwnedText = ownedTexts.some((t) => !isRunningChromeText(t));
    const hasNonChromeTextOverPhotoOrFeather = ownedTexts.some(
      (t) => !isRunningChromeText(t) && overlapsPhotoOrAttachedScrim(t),
    );
    // Exclude shapes whose ONLY grouped/contained text elements are top/bottom running chrome that do not overlap photo/feather
    if (ownedTexts.length > 0 && ownedTexts.every((t) => isRunningChromeText(t) && !overlapsPhotoOrAttachedScrim(t))) {
      return false;
    }
    // Already sat above `imgEl` (just colliding with a newly added `featherEl` at `imgZ + 1`) -> preserve foreground above feather
    if (elZ > imgZ) {
      return ownedTexts.length > 0;
    }
    // NEVER yank a `z <= 0` decorative backdrop from behind a photo to in front of it!
    if (elZ <= 0) return false;
    // Otherwise (`1 <= elZ <= imgZ`), elevate if either:
    //  (a) `el` owns genuine non-chrome content text overlapping `imgEl` or its attached scrim, OR
    //  (b) `el` is a genuine foreground content card (`card-container` / `vlm_cont_card_*`, non-edge-bleed,
    //      owning non-chrome content text) whose card/group bounding box physically overlaps `imgEl` or an attached scrim!
    return hasNonChromeTextOverPhotoOrFeather || (genuineCard && hasNonChromeOwnedText);
  });

  if (foregroundCardsUnderPhoto.length > 0) {
    const handledGroupIds = new Set<string>();
    for (const card of foregroundCardsUnderPhoto) {
      if (card.groupId) {
        if (handledGroupIds.has(card.groupId)) continue;
        handledGroupIds.add(card.groupId);
        const groupNonTexts = allElements.filter(
          (el) =>
            el !== imgEl &&
            el !== featherEl &&
            el.groupId === card.groupId &&
            el.kind !== 'text' &&
            !isScrimShape(el) &&
            !isBackdropShapeId(el.id) &&
            !((el.zIndex ?? 0) <= 0 && el !== card) &&
            el.w * el.h < MAX_FG_CARD_AREA,
        );
        if (groupNonTexts.length === 0) continue;
        const minGroupZ = Math.min(...groupNonTexts.map((el) => el.zIndex ?? 0));
        const liftDelta = Math.max(0, featherMaxZ + 1 - minGroupZ);
        if (liftDelta > 0) {
          for (const el of groupNonTexts) {
            el.zIndex = (el.zIndex ?? 0) + liftDelta;
          }
          lifted = true;
        }
        const maxGroupNonTextZ = Math.max(...groupNonTexts.map((el) => el.zIndex ?? 0));
        for (const t of allElements) {
          if (t.kind !== 'text') continue;
          if (t.groupId === card.groupId || isTextDirectlyInsideCard(t, card)) {
            if ((t.zIndex ?? 1) <= maxGroupNonTextZ) {
              t.zIndex = maxGroupNonTextZ + 1;
              lifted = true;
            }
          }
        }
      } else {
        const nextCardZ = Math.max(card.zIndex ?? 0, featherMaxZ + 1);
        if ((card.zIndex ?? 0) < nextCardZ) {
          card.zIndex = nextCardZ;
          lifted = true;
        }
        for (const t of allElements) {
          if (t.kind === 'text' && isTextDirectlyInsideCard(t, card)) {
            if ((t.zIndex ?? 1) <= nextCardZ) {
              t.zIndex = nextCardZ + 1;
              lifted = true;
            }
          }
        }
      }
    }
  }

  // 2b) Lift overlapping foreground/chrome `line` dividers (header/footer chrome rules or lines at z >= imgZ)
  //     strictly above `featherZ` (`featherZ + 1`) so top/bottom rules NEVER disappear under a feather scrim!
  for (const el of allElements) {
    if (el.kind !== 'line') continue;
    const elZ = el.zIndex ?? 0;
    if (elZ > featherZ) continue;
    const isHorizRule = el.h <= 10 && el.w >= Math.max(24, el.h * 3);
    const isTopBottomChromeLine =
      el.layoutRole === 'chrome-header' ||
      el.layoutRole === 'chrome-footer' ||
      (isHorizRule && (el.y <= 100 || el.y >= 620));
    if (elZ < imgZ && !isTopBottomChromeLine) continue;
    const lineBox = { x: el.x, y: el.y, w: Math.max(1, el.w), h: Math.max(1, el.h) };
    const hitsBarrier = featherEl
      ? rectsOverlap(lineBox, featherEl) || rectsOverlap(lineBox, imgEl)
      : overlapsPhotoOrAttachedScrim(lineBox);
    if (hitsBarrier) {
      el.zIndex = featherZ + 1;
      lifted = true;
    }
  }

  // 3) Ensure any text overlapping `featherEl` sits strictly above `featherZ`
  if (featherEl) {
    for (const el of allElements) {
      if (el.kind === 'text' && (el.zIndex ?? 1) <= featherZ && rectsOverlap(el, featherEl)) {
        el.zIndex = featherZ + 1;
        lifted = true;
      }
    }
  }

  return lifted;
}

export function syncAttachedPhotoFeatherScrims(
  slideOrTarget: SlideSpec | SyncFeatherScrimsTarget | FreeformElement[],
  imageIdOrOptions?: string | SyncFeatherScrimsOptions,
): { syncedCount: number; elements: FreeformElement[] } {
  const opts: SyncFeatherScrimsOptions =
    typeof imageIdOrOptions === 'string' ? { imageId: imageIdOrOptions } : imageIdOrOptions || {};

  let elements: FreeformElement[];
  let rawBg: string | undefined;
  let bgDataUrl: string | undefined = opts.backgroundDataUrl;
  if (Array.isArray(slideOrTarget)) {
    elements = slideOrTarget;
    rawBg = opts.backgroundColor;
  } else if ('elements' in slideOrTarget) {
    elements = slideOrTarget.elements;
    rawBg = opts.backgroundColor ?? slideOrTarget.backgroundColor;
    bgDataUrl = bgDataUrl ?? slideOrTarget.backgroundDataUrl;
  } else {
    elements = slideOrTarget.freeform?.elements || [];
    rawBg = opts.backgroundColor ?? slideOrTarget.freeform?.backgroundColor;
    bgDataUrl = bgDataUrl ?? slideOrTarget.freeform?.backgroundDataUrl;
  }

  if (elements.length === 0) {
    return { syncedCount: 0, elements };
  }

  const hasNonSolidFullCanvasBackdrop = Boolean(bgDataUrl && isRasterDataUrl(bgDataUrl));

  const validBgHex =
    rawBg && /^#[0-9A-Fa-f]{6}$/.test(rawBg.trim()) ? rawBg.trim().toUpperCase() : undefined;
  const targetPhotos = elements.filter(
    (e) =>
      e.kind === 'image' &&
      !e.transparentAsset &&
      !e.svgMarkup &&
      (!opts.imageId || e.id === opts.imageId),
  );

  let syncedCount = 0;

  // 0) Deduplicate any pre-existing duplicate `scrim_feather_*` IDs (keep the widest/latest instance so
  //    duplicate React keys & double-darkened stacked feathers never survive across passes!)
  const bestFeatherIdxById = new Map<string, number>();
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (el.kind !== 'shape' || !el.id.startsWith('scrim_feather_')) continue;
    const prevIdx = bestFeatherIdxById.get(el.id);
    if (prevIdx === undefined) {
      bestFeatherIdxById.set(el.id, i);
    } else {
      const prevEl = elements[prevIdx];
      const horiz = /_(?:left|right)$/i.test(el.id);
      const curSpan = horiz ? el.w : el.h;
      const prevSpan = horiz ? prevEl.w : prevEl.h;
      if (curSpan >= prevSpan) {
        bestFeatherIdxById.set(el.id, i);
      }
    }
  }
  for (let i = elements.length - 1; i >= 0; i--) {
    const el = elements[i];
    if (el.kind !== 'shape' || !el.id.startsWith('scrim_feather_')) continue;
    if (bestFeatherIdxById.get(el.id) !== i) {
      elements.splice(i, 1);
      syncedCount++;
    }
  }

  for (const imgEl of targetPhotos) {
    const sides: FeatherSide[] = ['left', 'top', 'right', 'bottom'];
    const isLocatedPhotoOverRasterBackdrop =
      hasNonSolidFullCanvasBackdrop &&
      (imgEl.id === 'bp_located_web_photo' || imgEl.id.startsWith('bp_located_web_photo_'));
    if (isLocatedPhotoOverRasterBackdrop) {
      // Never paint an opaque solid-bg `scrim_feather_located_photo_*` wall over a non-solid full-canvas backgroundDataUrl photo/clean-plate.
      for (let i = elements.length - 1; i >= 0; i--) {
        const id = elements[i].id;
        if (
          id.startsWith(`scrim_feather_${imgEl.id}_`) ||
          (imgEl.id === 'bp_located_web_photo' && id.startsWith('scrim_feather_located_photo_'))
        ) {
          elements.splice(i, 1);
          syncedCount++;
        }
      }
      continue;
    }

    // 1) If an explicit edgeFade directive was supplied, materialize / update / strip sides on this photo
    if (opts.edgeFade) {
      for (const side of sides) {
        const sideSpec = opts.edgeFade[side];
        if (!sideSpec) continue;
        const featherIds = new Set([
          `scrim_feather_${imgEl.id}_${side}`,
          ...(imgEl.id === 'bp_located_web_photo' ? [`scrim_feather_located_photo_${side}`] : []),
        ]);
        if (sideSpec.mode === 'hard') {
          for (let i = elements.length - 1; i >= 0; i--) {
            if (featherIds.has(elements[i].id)) {
              elements.splice(i, 1);
              syncedCount++;
            }
          }
        } else if (sideSpec.mode === 'fade') {
          const angleDeg = featherAngleForSide(side);
          const existing = elements.find((e) => featherIds.has(e.id));
          const cov = resolveFeatherCoverageForImage(
            imgEl,
            side,
            sideSpec.coveragePx,
            existing ? extractInteriorFeatherCoverage(imgEl, side, existing) : undefined,
            opts.visualStyle,
          );
          const { x: nextX, y: nextY, w: nextW, h: nextH } = computeFeatherScrimBox(imgEl, side, cov);
          const rawSpecHex =
            sideSpec.colorHex && /^#[0-9A-Fa-f]{6}$/.test(sideSpec.colorHex.trim())
              ? sideSpec.colorHex.trim().toUpperCase()
              : undefined;
          const localEdgeBg = validBgHex
            ? resolveLocalFeatherBgHex(elements, imgEl, side, { x: nextX, y: nextY, w: nextW, h: nextH }, validBgHex)
            : undefined;
          const fc = localEdgeBg
            ? localEdgeBg !== validBgHex
              ? localEdgeBg
              : !rawSpecHex || opts.forceLockBgColor || hexRgbDist(rawSpecHex, localEdgeBg) <= 42
                ? localEdgeBg
                : rawSpecHex
            : rawSpecHex || existing?.fillHex || '#FFFFFF';
          const stops = buildStandardFeatherStops(fc);
          const featherZ = (imgEl.zIndex ?? 0) + 1;
          if (!existing) {
            const fid =
              imgEl.id === 'bp_located_web_photo'
                ? `scrim_feather_located_photo_${side}`
                : `scrim_feather_${imgEl.id}_${side}`;
            const featherEl: FreeformElement = {
              id: fid,
              name: '规划实景图柔化渐变',
              kind: 'shape',
              shapeKind: 'rect',
              x: nextX,
              y: nextY,
              w: nextW,
              h: nextH,
              zIndex: featherZ,
              opacity: 1,
              radiusPx: 0,
              fillHex: fc,
              gradientAngle: angleDeg,
              gradientStops: stops,
              fill: { type: 'linear', angleDeg, stops },
            };
            elements.push(featherEl);
            for (const t of elements) {
              if (t.kind === 'text' && (t.zIndex ?? 1) <= featherZ && rectsOverlap(t, featherEl)) {
                t.zIndex = featherZ + 1;
              }
            }
            syncedCount++;
          } else {
            existing.x = nextX;
            existing.y = nextY;
            existing.w = nextW;
            existing.h = nextH;
            existing.zIndex = featherZ;
            existing.fillHex = fc;
            existing.gradientAngle = angleDeg;
            existing.gradientStops = stops;
            existing.fill = { type: 'linear', angleDeg, stops };
            for (const t of elements) {
              if (t.kind === 'text' && (t.zIndex ?? 1) <= featherZ && rectsOverlap(t, existing)) {
                t.zIndex = featherZ + 1;
              }
            }
            syncedCount++;
          }
        }
      }
    }

    // 2) Re-sync ALL existing attached feather & readability scrims to parent image geometry & locked canvas color
    let hasActiveFeather = false;
    for (const side of sides) {
      const horiz = side === 'left' || side === 'right';
      const angleDeg = featherAngleForSide(side);
      const featherIds = new Set([
        `scrim_feather_${imgEl.id}_${side}`,
        ...(imgEl.id === 'bp_located_web_photo' ? [`scrim_feather_located_photo_${side}`] : []),
      ]);
      const readabilityIds = new Set([
        `scrim_readability_${imgEl.id}_${side}`,
        ...(imgEl.id === 'bp_located_web_photo' ? [`scrim_readability_located_photo_${side}`] : []),
      ]);

      for (const scrim of elements) {
        if (scrim.kind !== 'shape') continue;
        const isFeather = featherIds.has(scrim.id);
        const isReadability = !isFeather && readabilityIds.has(scrim.id);
        if (!isFeather && !isReadability) continue;
        if (isFeather) hasActiveFeather = true;

        let changed = false;
        const existingCov = isFeather
          ? extractInteriorFeatherCoverage(imgEl, side, scrim)
          : horiz
            ? scrim.w
            : scrim.h;
        const cov = resolveFeatherCoverageForImage(imgEl, side, undefined, existingCov, opts.visualStyle);
        const { x: nextX, y: nextY, w: nextW, h: nextH } = isFeather
          ? computeFeatherScrimBox(imgEl, side, cov)
          : {
              x: side === 'right' ? Math.round(imgEl.x + imgEl.w - cov) : Math.round(imgEl.x),
              y: side === 'bottom' ? Math.round(imgEl.y + imgEl.h - cov) : Math.round(imgEl.y),
              w: horiz ? cov : Math.round(imgEl.w),
              h: horiz ? Math.round(imgEl.h) : cov,
            };
        const nextZ = (imgEl.zIndex ?? 0) + 1;

        if (scrim.x !== nextX || scrim.y !== nextY || scrim.w !== nextW || scrim.h !== nextH) {
          scrim.x = nextX;
          scrim.y = nextY;
          scrim.w = nextW;
          scrim.h = nextH;
          changed = true;
        }
        if ((scrim.zIndex ?? 1) !== nextZ) {
          scrim.zIndex = nextZ;
          changed = true;
        }
        if (scrim.gradientAngle !== angleDeg) {
          scrim.gradientAngle = angleDeg;
          changed = true;
        }

        if (validBgHex) {
          const localEdgeBg = isFeather
            ? resolveLocalFeatherBgHex(elements, imgEl, side, { x: nextX, y: nextY, w: nextW, h: nextH }, validBgHex)
            : validBgHex;
          const curStops = scrim.fill?.type === 'linear' ? scrim.fill.stops : scrim.gradientStops;
          const curHex = (scrim.fillHex || curStops?.[0]?.colorHex || '').trim().toUpperCase();
          const shouldLockColor =
            localEdgeBg !== validBgHex ||
            opts.forceLockBgColor ||
            !curHex ||
            hexRgbDist(curHex, localEdgeBg) <= 42;
          if (shouldLockColor) {
            const originAlphaDrift = isFeather && (curStops?.[0]?.alpha ?? 1) < 0.99;
            const colorDrift =
              curHex !== localEdgeBg ||
              !curStops ||
              curStops.some((st) => (st.colorHex || '').trim().toUpperCase() !== localEdgeBg);
            if (colorDrift || originAlphaDrift || scrim.fill?.type !== 'linear') {
              const nextStops = buildLockedGradientStops(curStops, localEdgeBg, isFeather);
              scrim.fillHex = localEdgeBg;
              scrim.gradientStops = nextStops;
              scrim.fill = { type: 'linear', angleDeg, stops: nextStops };
              changed = true;
            }
          }
        }

        if (elevateForegroundOverPhotoFeather(elements, imgEl, scrim)) {
          changed = true;
        }

        if (changed) syncedCount++;
      }
    }

    // Even when a photo has no active feather scrims (e.g. hard-edged photo), elevate any overlapping
    // grouped/text-owning foreground content card cleanly above the photo so it is never sliced in half!
    if (elevateForegroundOverPhotoFeather(elements, imgEl)) {
      syncedCount++;
    }

    // 3) Preserve edge-bleed role on feathered split-hero photos (unless VLM explicitly locked bleedMode='none')
    if (hasActiveFeather && imgEl.bleedMode !== 'none') {
      const inferredBleed = resolveElementBleedMode({ ...imgEl, bleedMode: undefined }, elements);
      if (inferredBleed !== 'none') {
        if (!imgEl.bleedMode) {
          imgEl.bleedMode = inferredBleed;
          syncedCount++;
        }
        if (!imgEl.layoutRole || imgEl.layoutRole === 'framed-photo') {
          imgEl.layoutRole = resolveImageLayoutRole(
            { ...imgEl, layoutRole: undefined, bleedMode: imgEl.bleedMode },
            elements,
          );
          syncedCount++;
        }
      }
    }
  }

  return { syncedCount, elements };
}

/**
 * Item 4A: Honors VLM first-class per-photo 4-side `edgeFade` ("hard" strips fake feathers; "fade" emits
 * smooth native gradient feathers, and re-locks any pre-existing feather scrim color/geometry) AND
 * materializes explicit `scrimZones` strictly behind slide text.
 */
export function applyEdgeFadeAndScrimZones(
  elements: FreeformElement[],
  visualSlidePlan: VisualSlidePlan | null | undefined,
  backgroundColor: string,
  ds: DesignSystem,
  edgeFadeByPanelId?: Map<string, PhotoEdgeFade>,
  options?: { hasFullBleedBackdrop?: boolean },
): { elements: FreeformElement[]; appliedCount: number } {
  const fallbackBg = /^#[0-9A-Fa-f]{6}$/.test(backgroundColor) ? backgroundColor.toUpperCase() : ds.palette.bg.toUpperCase();
  const hasExistingPlanScrim = elements.some(
    (e) => e.kind === 'shape' && e.id.startsWith('scrim_plan_'),
  );
  if (
    !visualSlidePlan &&
    !(edgeFadeByPanelId && edgeFadeByPanelId.size > 0) &&
    !hasExistingPlanScrim
  ) {
    const synced = syncAttachedPhotoFeatherScrims({ elements: [...elements], backgroundColor: fallbackBg });
    return { elements: synced.elements, appliedCount: synced.syncedCount };
  }
  let next = [...elements];
  let appliedCount = 0;

  // 1) Explicit VLM-authored edgeFade enforcement (`edgeFadeMap`, `foregroundAssets[].edgeFade`, `backdropPlan.edgeFadeSides`)
  const photoEls = next.filter(
    (e) => e.kind === 'image' && !e.transparentAsset && !e.svgMarkup && e.w >= 120 && e.h >= 90,
  );
  const fadeLookup = new Map<string, PhotoEdgeFade>(edgeFadeByPanelId ? edgeFadeByPanelId.entries() : []);
  for (const fa of visualSlidePlan?.foregroundAssets || []) {
    if (!fa.edgeFade) continue;
    if (fa.panelId) fadeLookup.set(fa.panelId, fa.edgeFade);
    fadeLookup.set(`bp_vlm_panel_${fa.id}`, fa.edgeFade);
  }
  const rawBackdropFadeSides = visualSlidePlan?.backdropPlan?.edgeFadeSides;
  const backdropFadeSides: FeatherSide[] = Array.isArray(rawBackdropFadeSides)
    ? rawBackdropFadeSides.filter(
        (s): s is FeatherSide => s === 'top' || s === 'bottom' || s === 'left' || s === 'right',
      )
    : [];
  const backdropFadeTargetIds = new Set<string>();
  if (backdropFadeSides.length > 0 && photoEls.length > 0) {
    const heroRolePhotos = photoEls.filter(
      (p) =>
        p.layoutRole === 'fullbleed-banner' ||
        p.layoutRole === 'split-panel' ||
        (Boolean(p.bleedMode) && p.bleedMode !== 'none'),
    );
    if (heroRolePhotos.length > 0) {
      for (const p of heroRolePhotos) backdropFadeTargetIds.add(p.id);
    } else {
      const largest = [...photoEls].sort((a, b) => b.w * b.h - a.w * a.h)[0];
      if (largest) backdropFadeTargetIds.add(largest.id);
    }
  }

  const isCleanPlateBackdropPlan = visualSlidePlan?.backdropPlan?.mode === 'fullbleed-clean-plate';
  for (const imgEl of photoEls) {
    if (
      isCleanPlateBackdropPlan &&
      (imgEl.id === 'bp_located_web_photo' || imgEl.id.startsWith('bp_located_web_photo_'))
    ) {
      continue;
    }
    let ef = fadeLookup.get(imgEl.id);
    if (!ef) {
      const matchedFa = (visualSlidePlan?.foregroundAssets || []).find(
        (fa) => fa.edgeFade && rectsIou2d(imgEl, fa.approxBox) >= 0.35,
      );
      ef = matchedFa?.edgeFade;
    }
    if (backdropFadeSides.length > 0 && backdropFadeTargetIds.has(imgEl.id)) {
      const merged: PhotoEdgeFade = { ...(ef || {}) };
      for (const side of backdropFadeSides) {
        if (!merged[side]) {
          merged[side] = { mode: 'fade', colorHex: fallbackBg };
        }
      }
      ef = merged;
    }
    if (!ef) continue;
    for (const side of ['left', 'top', 'right', 'bottom'] as const) {
      const sideSpec = ef[side];
      if (!sideSpec) continue;
      const featherIds = new Set([
        `scrim_feather_${imgEl.id}_${side}`,
        ...(imgEl.id === 'bp_located_web_photo' ? [`scrim_feather_located_photo_${side}`] : []),
      ]);
      if (sideSpec.mode === 'hard') {
        const beforeLen = next.length;
        next = next.filter((e) => !featherIds.has(e.id));
        if (next.length < beforeLen) appliedCount++;
      } else if (sideSpec.mode === 'fade') {
        const existingFeather = next.find((e) => featherIds.has(e.id));
        // Cap photo edge-fade width so a single-side white fog scrim NEVER washes out >42% of the hero photograph,
        // while ensuring large split-hero side photos (w>=460, h>=460) have a smooth wide blend (eliminating hard 88px cliffs).
        const cov = resolveFeatherCoverageForImage(
          imgEl,
          side,
          sideSpec.coveragePx,
          existingFeather ? extractInteriorFeatherCoverage(imgEl, side, existingFeather) : undefined,
          visualSlidePlan?.visualStyle,
        );
        const angleDeg = featherAngleForSide(side);
        const { x: fx, y: fy, w: fw, h: fh } = computeFeatherScrimBox(imgEl, side, cov);
        // Resolve local split-panel fill when photo feathers over a distinct solid background panel (e.g. #D4DEDE vs #EDF1EF),
        // otherwise lock fade origin color to exact canvas fallbackBg when VLM omitted colorHex or drifted within <=42 RGB.
        const localEdgeBg = resolveLocalFeatherBgHex(next, imgEl, side, { x: fx, y: fy, w: fw, h: fh }, fallbackBg);
        const fc =
          localEdgeBg !== fallbackBg
            ? localEdgeBg
            : !sideSpec.colorHex || hexRgbDist(sideSpec.colorHex, localEdgeBg) <= 42
              ? localEdgeBg
              : sideSpec.colorHex.toUpperCase();
        const stops = buildStandardFeatherStops(fc);
        const featherZ = (imgEl.zIndex ?? 0) + 1;

        if (!existingFeather) {
          const fid =
            imgEl.id === 'bp_located_web_photo'
              ? `scrim_feather_located_photo_${side}`
              : `scrim_feather_${imgEl.id}_${side}`;
          const featherEl: FreeformElement = {
            id: fid,
            name: '规划实景图柔化渐变',
            kind: 'shape',
            shapeKind: 'rect',
            x: fx,
            y: fy,
            w: fw,
            h: fh,
            zIndex: featherZ,
            opacity: 1,
            radiusPx: 0,
            fillHex: fc,
            gradientAngle: angleDeg,
            gradientStops: stops,
            fill: { type: 'linear', angleDeg, stops },
          };
          next.push(featherEl);
          // Guarantee overlapping foreground pills/badges/accents & text ALWAYS sit strictly above the photo feather scrim
          elevateForegroundOverPhotoFeather(next, imgEl, featherEl);
          appliedCount++;
        } else {
          // Re-lock pre-existing feather scrim color (e.g. #F3F7FA vs bg #F2F6F9) AND geometry if photo shifted!
          const curHex = (existingFeather.fillHex || '').trim().toUpperCase();
          const curStops =
            existingFeather.fill?.type === 'linear'
              ? existingFeather.fill.stops
              : existingFeather.gradientStops;
          const needsColorLock =
            curHex !== fc ||
            !curStops ||
            (curStops[0]?.alpha ?? 1) < 0.99 ||
            curStops.some((st) => (st.colorHex || '').trim().toUpperCase() !== fc);
          const needsGeomSync =
            existingFeather.x !== fx ||
            existingFeather.y !== fy ||
            existingFeather.w !== fw ||
            existingFeather.h !== fh ||
            (existingFeather.zIndex ?? 1) !== featherZ;
          if (needsColorLock || needsGeomSync) {
            existingFeather.x = fx;
            existingFeather.y = fy;
            existingFeather.w = fw;
            existingFeather.h = fh;
            existingFeather.zIndex = featherZ;
            existingFeather.fillHex = fc;
            existingFeather.gradientAngle = angleDeg;
            existingFeather.gradientStops = stops;
            existingFeather.fill = { type: 'linear', angleDeg, stops };
            elevateForegroundOverPhotoFeather(next, imgEl, existingFeather);
            appliedCount++;
          } else if (elevateForegroundOverPhotoFeather(next, imgEl, existingFeather)) {
            appliedCount++;
          }
        }
      }
    }
  }

  // Re-sync all existing VLM-authored attached photo feathers with canvas color/geometry
  // and upgrade bleedMode/layoutRole on feathered split-hero photos!
  const syncedRest = syncAttachedPhotoFeatherScrims(
    { elements: next, backgroundColor: fallbackBg },
    { visualStyle: visualSlidePlan?.visualStyle },
  );
  appliedCount += syncedRest.syncedCount;

  // 2) Materialize explicit VLM readability scrimZones strictly behind slide text
  const resolveAnchorValidatedScrimAngle = (
    box: { x: number; y: number; w: number; h: number },
    dir: PlannedScrimZone['direction'] | undefined,
  ): number => {
    const d = dir || 'bottom';
    if (d === 'full') return 180;
    let angle = d === 'left' ? 90 : d === 'right' ? 270 : d === 'top' ? 180 : 0;
    const bx = box.x;
    const by = box.y;
    const bRight = box.x + box.w;
    const bBottom = box.y + box.h;
    const isLeftAnchored = bx <= 16 && bRight < 1200;
    const isRightAnchored = bRight >= 1264 && bx > 80;
    const isTopAnchored = by <= 16 && bBottom < 680;
    const isBottomAnchored = bBottom >= 704 && by > 40;
    const isHorizDir = d === 'left' || d === 'right';
    const isVertDir = d === 'top' || d === 'bottom';
    if (isHorizDir) {
      if (isLeftAnchored && !isRightAnchored) angle = 90;
      else if (isRightAnchored && !isLeftAnchored) angle = 270;
      else if (!isLeftAnchored && !isRightAnchored) {
        if (isTopAnchored && !isBottomAnchored) angle = 180;
        else if (isBottomAnchored && !isTopAnchored) angle = 0;
      }
    } else if (isVertDir) {
      if (isTopAnchored && !isBottomAnchored) angle = 180;
      else if (isBottomAnchored && !isTopAnchored) angle = 0;
      else if (!isTopAnchored && !isBottomAnchored) {
        if (isLeftAnchored && !isRightAnchored) angle = 90;
        else if (isRightAnchored && !isLeftAnchored) angle = 270;
      }
    }
    return angle;
  };

  const hasFullBleedCanvasBackdrop =
    options?.hasFullBleedBackdrop ??
    (visualSlidePlan
      ? visualSlidePlan.backdropPlan?.mode === 'fullbleed-clean-plate' ||
        visualSlidePlan.backdropPlan?.mode === 'fullbleed-photo'
      : photoEls.length === 0 &&
        !next.some((e) => e.id.startsWith('bp_frame_') || e.id.startsWith('bp_offline_')));

  const findContainingCardShape = (
    rect: { x: number; y: number; w: number; h: number },
    maxZ?: number,
    requireGroupId = false,
  ): FreeformElement | undefined => {
    const area = Math.max(1, rect.w * rect.h);
    let best: FreeformElement | undefined;
    let bestArea = Infinity;
    for (const cand of next) {
      if (
        cand.kind !== 'shape' ||
        isScrimShape(cand) ||
        cand.id.startsWith('bp_frame_') ||
        cand.id.startsWith('bp_offline_') ||
        (requireGroupId && !cand.groupId) ||
        (maxZ !== undefined && (cand.zIndex ?? 0) > maxZ) ||
        cand.w * cand.h >= 1280 * 720 * 0.55
      ) {
        continue;
      }
      const ix = Math.max(0, Math.min(rect.x + rect.w, cand.x + cand.w) - Math.max(rect.x, cand.x));
      const iy = Math.max(0, Math.min(rect.y + rect.h, cand.y + cand.h) - Math.max(rect.y, cand.y));
      if ((ix * iy) / area >= 0.7 && cand.w * cand.h < bestArea) {
        bestArea = cand.w * cand.h;
        best = cand;
      }
    }
    return best;
  };
  const isContainedInForegroundCard = (rect: { x: number; y: number; w: number; h: number }): boolean =>
    Boolean(findContainingCardShape(rect));
  const findHostGroupedCardForScrim = (rect: { x: number; y: number; w: number; h: number }, scrimZ: number) =>
    findContainingCardShape(rect, scrimZ, true);

  const clampSplitPhotoScrimBox = (
    box: { x: number; y: number; w: number; h: number },
    edgeSide: FeatherSide | 'full',
    scrimColorHex?: string,
  ): boolean => {
    if (!scrimColorHex || hexRgbDist(scrimColorHex, fallbackBg) <= 42) return false;
    if (
      (hasFullBleedCanvasBackdrop && photoEls.length === 0) ||
      photoEls.some((ph) => ph.w >= 1080 && ph.h >= 600)
    ) {
      return false;
    }
    const ovPhotos = photoEls.filter(
      (ph) => (ph.w < 1080 || ph.h < 600) && rectsOverlap(box, ph),
    );
    if (ovPhotos.length === 0) return false;
    let uLeft = Infinity;
    let uTop = Infinity;
    let uRight = -Infinity;
    let uBottom = -Infinity;
    let ovArea = 0;
    for (const ph of ovPhotos) {
      uLeft = Math.min(uLeft, ph.x);
      uTop = Math.min(uTop, ph.y);
      uRight = Math.max(uRight, ph.x + ph.w);
      uBottom = Math.max(uBottom, ph.y + ph.h);
      const ix = Math.max(0, Math.min(box.x + box.w, ph.x + ph.w) - Math.max(box.x, ph.x));
      const iy = Math.max(0, Math.min(box.y + box.h, ph.y + ph.h) - Math.max(box.y, ph.y));
      ovArea += ix * iy;
    }
    const boxArea = Math.max(1, box.w * box.h);
    if (ovArea < boxArea * 0.25) return false;
    const minLeft = Math.max(0, Math.round(uLeft) - (edgeSide === 'left' ? 2 : 0));
    const maxRight = Math.min(1280, Math.round(uRight) + (edgeSide === 'right' ? 2 : 0));
    const minTop = Math.max(0, Math.round(uTop) - (edgeSide === 'top' ? 2 : 0));
    const maxBottom = Math.min(720, Math.round(uBottom) + (edgeSide === 'bottom' ? 2 : 0));
    const nx = Math.max(box.x, minLeft);
    const nr = Math.min(box.x + box.w, maxRight);
    const ny = Math.max(box.y, minTop);
    const nb = Math.min(box.y + box.h, maxBottom);
    const nw = nr - nx;
    const nh = nb - ny;
    if (nw < 48 || nh < 32) return false;
    if (nx === box.x && ny === box.y && nw === box.w && nh === box.h) return false;
    box.x = nx;
    box.y = ny;
    box.w = nw;
    box.h = nh;
    return true;
  };

  // Extend a flush (|delta| <= 2px) opaque start edge of a directional `scrim_plan_*` 2px outward
  // past its non-cutout photo boundary (clamped to [0..1280]/[0..720]), matching computeFeatherScrimBox's
  // -2px anti-subpixel-bleed overhang so PPTX/WPS EMU rasterization never leaks a 1px hairline seam.
  const extendFlushPhotoScrimOverhang = (
    box: { x: number; y: number; w: number; h: number },
    edgeSide: FeatherSide | 'full',
    originAlpha: number,
  ): boolean => {
    if (edgeSide === 'full' || originAlpha < 0.7) return false;
    for (const ph of photoEls) {
      if ((ph.borderWidthPx ?? 0) > 0) continue;
      const phX = Math.round(ph.x);
      const phY = Math.round(ph.y);
      const phR = Math.round(ph.x + ph.w);
      const phB = Math.round(ph.y + ph.h);
      if (edgeSide === 'left' || edgeSide === 'right') {
        const iy = Math.min(box.y + box.h, phB) - Math.max(box.y, phY);
        if (iy < Math.min(box.h, ph.h) * 0.5) continue;
        if (edgeSide === 'left' && box.x + box.w > phX + 8 && phX > 0 && Math.abs(box.x - phX) <= 2) {
          const targetX = Math.max(0, phX - 2);
          if (targetX < box.x) {
            const origR = box.x + box.w;
            box.x = targetX;
            box.w = Math.max(1, origR - targetX);
            return true;
          }
          return false;
        }
        if (edgeSide === 'right' && box.x < phR - 8 && phR < 1280 && Math.abs(box.x + box.w - phR) <= 2) {
          const targetR = Math.min(1280, phR + 2);
          if (targetR > box.x + box.w) {
            box.w = Math.max(1, targetR - box.x);
            return true;
          }
          return false;
        }
      } else {
        const ix = Math.min(box.x + box.w, phR) - Math.max(box.x, phX);
        if (ix < Math.min(box.w, ph.w) * 0.5) continue;
        if (edgeSide === 'top' && box.y + box.h > phY + 8 && phY > 0 && Math.abs(box.y - phY) <= 2) {
          const targetY = Math.max(0, phY - 2);
          if (targetY < box.y) {
            const origB = box.y + box.h;
            box.y = targetY;
            box.h = Math.max(1, origB - targetY);
            return true;
          }
          return false;
        }
        if (edgeSide === 'bottom' && box.y < phB - 8 && phB < 720 && Math.abs(box.y + box.h - phB) <= 2) {
          const targetB = Math.min(720, phB + 2);
          if (targetB > box.y + box.h) {
            box.h = Math.max(1, targetB - box.y);
            return true;
          }
          return false;
        }
      }
    }
    return false;
  };

  type FloatingMidPhotoHealResult =
    | { mode: 'unchanged' }
    | { mode: 'expanded' }
    | { mode: 'radial'; centerX: number; centerY: number; stops: GradientStop[] };

  const healFloatingMidPhotoLinearScrim = (
    box: { x: number; y: number; w: number; h: number },
    edgeSide: FeatherSide | 'full',
    originAlpha: number,
    scrimColorHex: string,
  ): FloatingMidPhotoHealResult => {
    if (edgeSide === 'full' || originAlpha < 0.2) return { mode: 'unchanged' };
    const boxArea = Math.max(1, box.w * box.h);
    let hostPhoto: { x: number; y: number; w: number; h: number } | null = null;
    let bestInterArea = 0;
    for (const ph of photoEls) {
      if (!rectsOverlap(box, ph)) continue;
      const ix = Math.max(0, Math.min(box.x + box.w, ph.x + ph.w) - Math.max(box.x, ph.x));
      const iy = Math.max(0, Math.min(box.y + box.h, ph.y + ph.h) - Math.max(box.y, ph.y));
      const inter = ix * iy;
      if (inter / boxArea >= 0.45 && inter > bestInterArea) {
        bestInterArea = inter;
        hostPhoto = ph;
      }
    }
    if (!hostPhoto && hasFullBleedCanvasBackdrop && !isContainedInForegroundCard(box)) {
      hostPhoto = { x: 0, y: 0, w: 1280, h: 720 };
    }
    if (!hostPhoto) return { mode: 'unchanged' };

    let grewForText = false;
    const hostX = Math.round(hostPhoto.x);
    const hostY = Math.round(hostPhoto.y);
    const hostR = Math.round(hostPhoto.x + hostPhoto.w);
    const hostB = Math.round(hostPhoto.y + hostPhoto.h);
    for (const t of next) {
      if (t.kind !== 'text' || t.hidden || !rectsOverlap(box, t) || !rectsOverlap(hostPhoto, t)) continue;
      if (isContainedInForegroundCard(t)) continue;
      if (edgeSide === 'left' || edgeSide === 'right') {
        const ix = Math.min(box.x + box.w, t.x + t.w) - Math.max(box.x, t.x);
        if (ix < Math.min(box.w, t.w) * 0.35) continue;
        const nextTop = Math.max(hostY, Math.min(box.y, Math.round(t.y - 12)));
        const nextBot = Math.min(hostB, Math.max(box.y + box.h, Math.round(t.y + t.h + 12)));
        if (nextTop < box.y || nextBot > box.y + box.h) {
          box.y = nextTop;
          box.h = Math.max(32, nextBot - nextTop);
          grewForText = true;
        }
      } else {
        const iy = Math.min(box.y + box.h, t.y + t.h) - Math.max(box.y, t.y);
        if (iy < Math.min(box.h, t.h) * 0.5) continue;
        const nextLeft = Math.max(hostX, Math.min(box.x, Math.round(t.x - 16)));
        const nextRight = Math.min(hostR, Math.max(box.x + box.w, Math.round(t.x + t.w + 16)));
        if (nextLeft < box.x || nextRight > box.x + box.w) {
          box.x = nextLeft;
          box.w = Math.max(48, nextRight - nextLeft);
          grewForText = true;
        }
      }
    }

    const buildSoftCornerRadialStops = (): GradientStop[] => [
      { pos: 0, colorHex: scrimColorHex, alpha: originAlpha },
      { pos: 38, colorHex: scrimColorHex, alpha: Number((originAlpha * 0.76).toFixed(2)) },
      { pos: 68, colorHex: scrimColorHex, alpha: Number((originAlpha * 0.24).toFixed(2)) },
      { pos: 92, colorHex: scrimColorHex, alpha: 0 },
      { pos: 100, colorHex: scrimColorHex, alpha: 0 },
    ];

    if (edgeSide === 'left' || edgeSide === 'right') {
      const topCutInside = box.y > hostPhoto.y + 16;
      const botCutInside = box.y + box.h < hostPhoto.y + hostPhoto.h - 16;
      if (!topCutInside && !botCutInside) return grewForText ? { mode: 'expanded' } : { mode: 'unchanged' };
      const vertFrac = box.h / Math.max(1, hostPhoto.h);
      if (vertFrac >= 0.45) {
        const newTop = topCutInside ? hostY : box.y;
        const newBot = botCutInside ? hostB : box.y + box.h;
        box.y = newTop;
        box.h = Math.max(32, newBot - newTop);
        return { mode: 'expanded' };
      }
      const origCenterY = box.y + box.h * 0.5;
      const padY = Math.round(Math.max(48, box.h * 0.45));
      const newTop = topCutInside ? Math.max(hostY, box.y - padY) : box.y;
      const newBot = botCutInside ? Math.min(hostB, box.y + box.h + padY) : box.y + box.h;
      box.y = newTop;
      box.h = Math.max(32, newBot - newTop);
      const centerX = edgeSide === 'left' ? 0 : 1;
      const touchesBot = !botCutInside || newBot >= hostB - 4;
      const touchesTop = !topCutInside || newTop <= hostY + 4;
      const centerY =
        touchesBot && !touchesTop
          ? Number(clamp((origCenterY - box.y) / Math.max(1, box.h), 0.55, 1).toFixed(2))
          : touchesTop && !touchesBot
            ? Number(clamp((origCenterY - box.y) / Math.max(1, box.h), 0, 0.45).toFixed(2))
            : 0.5;
      return { mode: 'radial', centerX, centerY, stops: buildSoftCornerRadialStops() };
    }

    const leftCutInside = box.x > hostPhoto.x + 16;
    const rightCutInside = box.x + box.w < hostPhoto.x + hostPhoto.w - 16;
    if (!leftCutInside && !rightCutInside) return grewForText ? { mode: 'expanded' } : { mode: 'unchanged' };
    const horizFrac = box.w / Math.max(1, hostPhoto.w);
    if (horizFrac >= 0.45) {
      const newLeft = leftCutInside ? hostX : box.x;
      const newRight = rightCutInside ? hostR : box.x + box.w;
      box.x = newLeft;
      box.w = Math.max(48, newRight - newLeft);
      return { mode: 'expanded' };
    }
    const origCenterX = box.x + box.w * 0.5;
    const padX = Math.round(Math.max(64, box.w * 0.45));
    const newLeft = leftCutInside ? Math.max(hostX, box.x - padX) : box.x;
    const newRight = rightCutInside ? Math.min(hostR, box.x + box.w + padX) : box.x + box.w;
    box.x = newLeft;
    box.w = Math.max(48, newRight - newLeft);
    const centerY = edgeSide === 'top' ? 0 : 1;
    const touchesLeft = !leftCutInside || newLeft <= hostX + 4;
    const touchesRight = !rightCutInside || newRight >= hostR - 4;
    const centerX =
      touchesLeft && !touchesRight
        ? Number(clamp((origCenterX - box.x) / Math.max(1, box.w), 0, 0.45).toFixed(2))
        : touchesRight && !touchesLeft
          ? Number(clamp((origCenterX - box.x) / Math.max(1, box.w), 0.55, 1).toFixed(2))
          : 0.5;
    return { mode: 'radial', centerX, centerY, stops: buildSoftCornerRadialStops() };
  };

  const isEnclosingHostCardOfScrim = (
    shape: FreeformElement,
    scrimRect: { x: number; y: number; w: number; h: number },
    scrimGroupId: string | undefined,
  ): boolean => {
    if (!scrimGroupId || shape.kind !== 'shape' || shape.groupId !== scrimGroupId) return false;
    const scrimArea = Math.max(1, scrimRect.w * scrimRect.h);
    const ix = Math.max(0, Math.min(scrimRect.x + scrimRect.w, shape.x + shape.w) - Math.max(scrimRect.x, shape.x));
    const iy = Math.max(0, Math.min(scrimRect.y + scrimRect.h, shape.y + shape.h) - Math.max(scrimRect.y, shape.y));
    return (ix * iy) / scrimArea >= 0.7;
  };

  const zones: PlannedScrimZone[] = visualSlidePlan?.scrimZones || [];
  for (let zi = 0; zi < zones.length; zi++) {
    const zone = zones[zi];
    if (!zone?.box || zone.box.w < 48 || zone.box.h < 32) continue;
    let fc = (zone.colorHex || fallbackBg).toUpperCase();
    const maxA = clamp(zone.maxAlpha ?? 0.88, 0.12, 0.96);
    const dir = zone.direction || 'bottom';
    const angleDeg = resolveAnchorValidatedScrimAngle(zone.box, dir);

    // Deduplicate same-edge scrim stacking & enforce <= 52% split-photo width cap:
    // When a directional VLM `scrim_plan_*` targets the exact same photo edge as an auto/planned
    // `scrim_feather_*`, keep the single VLM-authored `scrim_plan_*` (seamlessly snapped & clamped
    // <= 52% of split photo span) instead of stacking 2 redundant scrims on the same edge!
    const scrimBox = {
      x: Math.round(zone.box.x),
      y: Math.round(zone.box.y),
      w: Math.round(zone.box.w),
      h: Math.round(zone.box.h),
    };
    const resolvedEdgeSide: FeatherSide | 'full' =
      dir === 'full'
        ? 'full'
        : angleDeg === 90
          ? 'left'
          : angleDeg === 270
            ? 'right'
            : angleDeg === 180
              ? 'top'
              : 'bottom';
    // Clamp contrasting readability scrims targeting split-panel photos strictly to the photo's bounds
    // (allowing at most -2px overhang on the feather edge so dark scrims NEVER bleed onto adjacent solid columns!)
    clampSplitPhotoScrimBox(scrimBox, resolvedEdgeSide, fc);
    // Eliminate hard mid-photo 1D cut seams when a floating directional linear scrim stops strictly inside a host photo
    const midPhotoHeal = healFloatingMidPhotoLinearScrim(scrimBox, resolvedEdgeSide, maxA, fc);
    const isRadialHealed = midPhotoHeal.mode === 'radial';

    let replacedSameEdgeFeather = false;
    if (dir !== 'full' && !isRadialHealed) {
      const edgeSide: FeatherSide = resolvedEdgeSide as FeatherSide;
      const targetPhoto = photoEls.find((ph) => {
        if (!rectsOverlap(scrimBox, ph)) return false;
        if (edgeSide === 'left') {
          return (
            Math.abs(scrimBox.h - ph.h) <= 24 &&
            scrimBox.x <= ph.x + 24 &&
            scrimBox.x + scrimBox.w > ph.x + 24 &&
            scrimBox.x >= ph.x - 160
          );
        }
        if (edgeSide === 'right') {
          const phR = ph.x + ph.w;
          const scR = scrimBox.x + scrimBox.w;
          return (
            Math.abs(scrimBox.h - ph.h) <= 24 &&
            scR >= phR - 24 &&
            scrimBox.x < phR - 24 &&
            scR <= phR + 160
          );
        }
        if (edgeSide === 'top') {
          return (
            Math.abs(scrimBox.w - ph.w) <= 24 &&
            scrimBox.y <= ph.y + 24 &&
            scrimBox.y + scrimBox.h > ph.y + 24 &&
            scrimBox.y >= ph.y - 120
          );
        }
        const phB = ph.y + ph.h;
        const scB = scrimBox.y + scrimBox.h;
        return (
          Math.abs(scrimBox.w - ph.w) <= 24 &&
          scB >= phB - 24 &&
          scrimBox.y < phB - 24 &&
          scB <= phB + 120
        );
      });

      if (targetPhoto) {
        const dupFeatherIds = new Set([
          `scrim_feather_${targetPhoto.id}_${edgeSide}`,
          ...(targetPhoto.id === 'bp_located_web_photo' ? [`scrim_feather_located_photo_${edgeSide}`] : []),
        ]);
        const beforeLen = next.length;
        next = next.filter((e) => !dupFeatherIds.has(e.id));
        if (next.length < beforeLen) {
          replacedSameEdgeFeather = true;
          appliedCount++;
        }

        const matchesCanvasBg = hexRgbDist(fc, fallbackBg) <= 42;
        if (replacedSameEdgeFeather && matchesCanvasBg) {
          fc = fallbackBg;
          if (edgeSide === 'left' && scrimBox.x < targetPhoto.x - 2) {
            const origRight = scrimBox.x + scrimBox.w;
            scrimBox.x = Math.max(0, targetPhoto.x - 2);
            scrimBox.w = Math.max(48, origRight - scrimBox.x);
          } else if (edgeSide === 'right' && scrimBox.x + scrimBox.w > targetPhoto.x + targetPhoto.w + 2) {
            const newRight = Math.min(1280, targetPhoto.x + targetPhoto.w + 2);
            scrimBox.w = Math.max(48, newRight - scrimBox.x);
          } else if (edgeSide === 'top' && scrimBox.y < targetPhoto.y - 2) {
            const origBot = scrimBox.y + scrimBox.h;
            scrimBox.y = Math.max(0, targetPhoto.y - 2);
            scrimBox.h = Math.max(32, origBot - scrimBox.y);
          } else if (edgeSide === 'bottom' && scrimBox.y + scrimBox.h > targetPhoto.y + targetPhoto.h + 2) {
            const newBot = Math.min(720, targetPhoto.y + targetPhoto.h + 2);
            scrimBox.h = Math.max(32, newBot - scrimBox.y);
          }
        }

        // Cap same-edge split-photo scrims strictly <= 52% of photo span (prevents overWideScrims=1!)
        if ((edgeSide === 'left' || edgeSide === 'right') && targetPhoto.w < 1160) {
          const maxW = Math.max(48, Math.floor(targetPhoto.w * 0.52));
          if (scrimBox.w > maxW) {
            if (edgeSide === 'right') scrimBox.x += scrimBox.w - maxW;
            scrimBox.w = maxW;
          }
        } else if ((edgeSide === 'top' || edgeSide === 'bottom') && targetPhoto.h < 680) {
          const maxH = Math.max(32, Math.floor(targetPhoto.h * 0.52));
          if (scrimBox.h > maxH) {
            if (edgeSide === 'bottom') scrimBox.y += scrimBox.h - maxH;
            scrimBox.h = maxH;
          }
        }
      }
    }

    const originAlpha = replacedSameEdgeFeather && fc === fallbackBg ? 1 : maxA;
    if (!isRadialHealed) {
      extendFlushPhotoScrimOverhang(scrimBox, resolvedEdgeSide, originAlpha);
    }
    const stops: GradientStop[] = isRadialHealed
      ? midPhotoHeal.stops
      : dir === 'full'
        ? [
            { pos: 0, colorHex: fc, alpha: maxA },
            { pos: 100, colorHex: fc, alpha: Number((maxA * 0.85).toFixed(2)) },
          ]
        : [
            { pos: 0, colorHex: fc, alpha: originAlpha },
            { pos: 45, colorHex: fc, alpha: Number((originAlpha * 0.82).toFixed(2)) },
            { pos: 78, colorHex: fc, alpha: Number((originAlpha * 0.30).toFixed(2)) },
            { pos: 100, colorHex: fc, alpha: 0 },
          ];
    const resolvedFill: FreeformElement['fill'] = isRadialHealed
      ? {
          type: 'radial',
          centerX: midPhotoHeal.centerX,
          centerY: midPhotoHeal.centerY,
          stops,
        }
      : { type: 'linear', angleDeg, stops };
    const zId = zone.id ? `scrim_plan_${zone.id.replace(/[^a-zA-Z0-9_-]/g, '_')}` : `scrim_plan_zone_${zi + 1}`;
    const existingZone = next.find((e) => e.id === zId);
    if (existingZone) {
      let zoneUpdated = false;
      if (isRadialHealed) {
        if (existingZone.fill?.type !== 'radial') {
          existingZone.fillHex = fc;
          existingZone.gradientStops = stops;
          existingZone.fill = resolvedFill;
          delete existingZone.gradientAngle;
          zoneUpdated = true;
        }
      } else if (dir !== 'full' && existingZone.gradientAngle !== angleDeg) {
        existingZone.gradientAngle = angleDeg;
        if (existingZone.fill?.type === 'linear') {
          existingZone.fill = { ...existingZone.fill, angleDeg };
        }
        zoneUpdated = true;
      }
      if (
        existingZone.x !== scrimBox.x ||
        existingZone.y !== scrimBox.y ||
        existingZone.w !== scrimBox.w ||
        existingZone.h !== scrimBox.h
      ) {
        existingZone.x = scrimBox.x;
        existingZone.y = scrimBox.y;
        existingZone.w = scrimBox.w;
        existingZone.h = scrimBox.h;
        zoneUpdated = true;
      }
      if (!isRadialHealed && replacedSameEdgeFeather && fc === fallbackBg) {
        existingZone.fillHex = fc;
        existingZone.gradientStops = stops;
        existingZone.fill = { type: 'linear', angleDeg, stops };
        zoneUpdated = true;
      }
      if (!existingZone.groupId) {
        const hostCard = findHostGroupedCardForScrim(existingZone, existingZone.zIndex ?? 1);
        if (hostCard?.groupId) {
          existingZone.groupId = hostCard.groupId;
          zoneUpdated = true;
        }
      }
      if (zoneUpdated) appliedCount++;
      continue;
    }
    const maxOverlappingPhotoOrFeatherZ = next
      .filter(
        (e) =>
          (e.kind === 'image' || (e.kind === 'shape' && e.id.startsWith('scrim_feather_'))) &&
          rectsOverlap(e, scrimBox),
      )
      .reduce((acc, el) => Math.max(acc, el.zIndex ?? 0), 0);
    const requestedZoneZ = (zone as PlannedScrimZone & { zLayer?: number }).zLayer;
    const scrimZ =
      typeof requestedZoneZ === 'number' && Number.isFinite(requestedZoneZ)
        ? Math.max(maxOverlappingPhotoOrFeatherZ + 1, Math.round(requestedZoneZ))
        : Math.max(1, maxOverlappingPhotoOrFeatherZ + 1);
    const hostCard = findHostGroupedCardForScrim(scrimBox, scrimZ);
    const scrimGroupId = hostCard?.groupId;
    next.push({
      id: zId,
      name: '文本可读性柔光蒙版',
      kind: 'shape',
      shapeKind: 'rect',
      x: scrimBox.x,
      y: scrimBox.y,
      w: scrimBox.w,
      h: scrimBox.h,
      zIndex: scrimZ,
      opacity: 1,
      radiusPx: 0,
      fillHex: fc,
      ...(!isRadialHealed ? { gradientAngle: angleDeg } : {}),
      gradientStops: stops,
      fill: resolvedFill,
      ...(scrimGroupId ? { groupId: scrimGroupId } : {}),
    });
    // Ensure ALL overlapping foreground pills/cards/accents & text strictly sit above this scrim
    // (never elevate the scrim's own enclosing host card above its interior photo + scrim!)
    for (const el of next) {
      if (el.id === zId || el.id.startsWith('scrim_')) continue;
      if (el === hostCard || isEnclosingHostCardOfScrim(el, scrimBox, scrimGroupId)) continue;
      if (
        (el.kind === 'text' ||
          (el.kind === 'shape' &&
            (el.id.startsWith('vlm_cont_') || Boolean(el.groupId)) &&
            el.w * el.h < 1280 * 720 * 0.55)) &&
        (el.zIndex ?? 1) <= scrimZ &&
        rectsOverlap(el, scrimBox)
      ) {
        el.zIndex = scrimZ + 1;
      }
    }
    appliedCount++;
  }

  // 2b) Universal self-heal for any existing `scrim_plan_*` linear-fade scrims (even when visualSlidePlan is omitted):
  //     - Clamp split-panel photo scrims strictly to their target photo bounds (max -2px overhang on feather edge)
  //     - Align gradient angle with physical anchor edge (preventing inverted dark cliffs)
  //     - Heal floating mid-photo 1D linear scrims cutting strictly inside a host photo (expand to photo edge or corner radial)
  //     - Ensure `scrim_plan_*` sits strictly ABOVE overlapping `scrim_feather_*` (preventing bright feather steps)
  //     - Ensure overlapping foreground cards/pills/texts stay strictly ABOVE `scrim_plan_*`
  for (const el of next) {
    if (el.kind !== 'shape' || !el.id.startsWith('scrim_plan_')) continue;
    const isAlreadyRadial = el.fill?.type === 'radial';
    const stops = el.fill?.type === 'linear' ? el.fill.stops : !isAlreadyRadial ? el.gradientStops : undefined;
    const isDirectionalFade =
      !isAlreadyRadial &&
      Array.isArray(stops) &&
      stops.length >= 2 &&
      (stops[0]?.alpha ?? 1) > (stops[stops.length - 1]?.alpha ?? 0) + 0.1 &&
      (stops[stops.length - 1]?.alpha ?? 1) <= 0.08;
    const curAngle = el.fill?.type === 'linear' ? el.fill.angleDeg : el.gradientAngle;
    const inferredDir: PlannedScrimZone['direction'] = !isDirectionalFade
      ? 'full'
      : curAngle === 90
        ? 'left'
        : curAngle === 270
          ? 'right'
          : curAngle === 180
            ? 'top'
            : 'bottom';
    const preClampAngle = isDirectionalFade ? resolveAnchorValidatedScrimAngle(el, inferredDir) : curAngle;
    const clampedEdgeSide: FeatherSide | 'full' = !isDirectionalFade
      ? 'full'
      : preClampAngle === 90
        ? 'left'
        : preClampAngle === 270
          ? 'right'
          : preClampAngle === 180
            ? 'top'
            : 'bottom';
    const existingScrimHex =
      (el.fill?.type === 'linear' ? el.fill.stops?.[0]?.colorHex : el.gradientStops?.[0]?.colorHex) ||
      el.fillHex;
    if (clampSplitPhotoScrimBox(el, clampedEdgeSide, existingScrimHex)) {
      appliedCount++;
    }
    if (isDirectionalFade) {
      const fixedAngle = resolveAnchorValidatedScrimAngle(el, inferredDir);
      if (curAngle !== fixedAngle) {
        el.gradientAngle = fixedAngle;
        if (el.fill?.type === 'linear') {
          el.fill = { ...el.fill, angleDeg: fixedAngle };
        }
        appliedCount++;
      }
      const finalEdgeSide: FeatherSide =
        fixedAngle === 90 ? 'left' : fixedAngle === 270 ? 'right' : fixedAngle === 180 ? 'top' : 'bottom';
      const peakAlpha = Math.max(...(stops || []).map((st) => st.alpha ?? 0));
      const existingHeal = healFloatingMidPhotoLinearScrim(
        el,
        finalEdgeSide,
        peakAlpha,
        (existingScrimHex || fallbackBg).toUpperCase(),
      );
      if (existingHeal.mode === 'expanded') {
        appliedCount++;
      } else if (existingHeal.mode === 'radial') {
        el.gradientStops = existingHeal.stops;
        delete el.gradientAngle;
        el.fill = {
          type: 'radial',
          centerX: existingHeal.centerX,
          centerY: existingHeal.centerY,
          stops: existingHeal.stops,
        };
        appliedCount++;
      }
      if (
        el.fill?.type !== 'radial' &&
        extendFlushPhotoScrimOverhang(el, finalEdgeSide, stops?.[0]?.alpha ?? peakAlpha)
      ) {
        appliedCount++;
      }
    }
    const maxPhotoOrFeatherZ = next
      .filter(
        (other) =>
          other !== el &&
          (other.kind === 'image' || (other.kind === 'shape' && other.id.startsWith('scrim_feather_'))) &&
          rectsOverlap(other, el),
      )
      .reduce((acc, other) => Math.max(acc, other.zIndex ?? 0), 0);
    const minScrimZ = Math.max(1, maxPhotoOrFeatherZ + 1);
    if ((el.zIndex ?? 0) < minScrimZ) {
      el.zIndex = minScrimZ;
      appliedCount++;
    }
    const curZ = el.zIndex ?? minScrimZ;
    if (!el.groupId) {
      const hostCard = findHostGroupedCardForScrim(el, curZ);
      if (hostCard?.groupId) {
        el.groupId = hostCard.groupId;
        appliedCount++;
      }
    }
    for (const fg of next) {
      if (fg === el || fg.id.startsWith('scrim_')) continue;
      if (isEnclosingHostCardOfScrim(fg, el, el.groupId)) continue;
      if (
        (fg.kind === 'text' ||
          (fg.kind === 'shape' &&
            (fg.id.startsWith('vlm_cont_') || Boolean(fg.groupId)) &&
            fg.w * fg.h < 1280 * 720 * 0.55)) &&
        (fg.zIndex ?? 1) <= curZ &&
        rectsOverlap(fg, el)
      ) {
        fg.zIndex = curZ + 1;
        appliedCount++;
      }
    }
  }

  return { elements: next, appliedCount };
}

/**
 * Item 4B: Deterministic readability scrim upgrade for exposed text sitting directly over placed photos.
 * Respects explicit VLM `scrimZones` (including empty `[]` on clean-plate/solid/feathered areas) as authoritative;
 * uses 3-point horizontal contrast probing (`< 3.0`) and only synthesizes emergency scrims when genuinely
 * unshielded text sits directly over a complex photo!
 */
export function applyDeterministicPhotoTextReadabilityScrims(
  elements: FreeformElement[],
  backgroundColor: string,
  ds: DesignSystem,
  options?: {
    visualSlidePlan?: VisualSlidePlan | null;
    edgeFadeByPanelId?: Map<string, PhotoEdgeFade>;
  },
): { elements: FreeformElement[]; scrimCount: number } {
  const next = [...elements];
  let scrimCount = 0;
  const bgHex = /^#[0-9A-Fa-f]{6}$/.test(backgroundColor) ? backgroundColor : ds.palette.bg;
  const bgLum = hexLuma(bgHex);
  const isLightCanvas = bgLum >= 160;
  const isDarkCanvas = bgLum >= 0 && bgLum <= 105;

  const relLumHex = (hex?: string): number | null => {
    const rgb = hex ? hexRgbTriplet(hex) : null;
    if (!rgb) return null;
    const [r, g, b] = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrastRatioHex = (a?: string, b?: string): number => {
    const la = relLumHex(a);
    const lb = relLumHex(b);
    if (la === null || lb === null) return 21;
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  const isOpaqueBackingSurface = hasOpaqueNonScrimBackingFill;
  const resolveOpaqueShapeHexAtY = (c: FreeformElement, atY: number): string | undefined => {
    const stops =
      c.gradientStops && c.gradientStops.length >= 2
        ? c.gradientStops
        : c.fill?.type === 'linear' || c.fill?.type === 'radial'
          ? c.fill.stops
          : c.gradientFrom && c.gradientTo
            ? [
                { pos: 0, colorHex: c.gradientFrom, alpha: 1 },
                { pos: 100, colorHex: c.gradientTo, alpha: 1 },
              ]
            : undefined;
    if (stops && stops.length >= 2) {
      const maxPos = Math.max(...stops.map((st) => st.pos ?? 0));
      const scale = maxPos <= 1.01 ? 1 : 100;
      const sorted = stops
        .map((st) => ({ t: clamp((st.pos ?? 0) / scale, 0, 1), rgb: hexRgbTriplet(st.colorHex), hex: st.colorHex }))
        .filter((st): st is { t: number; rgb: [number, number, number]; hex: string } => Boolean(st.rgb))
        .sort((a, b) => a.t - b.t);
      if (sorted.length >= 2) {
        const rawFrac = clamp((atY - c.y) / Math.max(1, c.h), 0, 1);
        const ang = c.gradientAngle ?? (c.fill?.type === 'linear' ? c.fill.angleDeg : undefined);
        const frac = ang === 0 ? 1 - rawFrac : rawFrac;
        if (frac <= sorted[0].t) return sorted[0].hex;
        if (frac >= sorted[sorted.length - 1].t) return sorted[sorted.length - 1].hex;
        for (let i = 0; i < sorted.length - 1; i++) {
          const lo = sorted[i];
          const hi = sorted[i + 1];
          if (frac >= lo.t && frac <= hi.t) {
            const u = hi.t - lo.t > 1e-6 ? (frac - lo.t) / (hi.t - lo.t) : 0;
            const ch = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
            return `#${ch(lo.rgb[0] + (hi.rgb[0] - lo.rgb[0]) * u)}${ch(lo.rgb[1] + (hi.rgb[1] - lo.rgb[1]) * u)}${ch(lo.rgb[2] + (hi.rgb[2] - lo.rgb[2]) * u)}`.toUpperCase();
          }
        }
      }
    }
    return c.fillHex || (c.fill?.type === 'solid' ? c.fill.colorHex : undefined) || c.gradientFrom;
  };

  const backdropMode = options?.visualSlidePlan?.backdropPlan?.mode;
  const isCleanPlateBackdrop =
    backdropMode === 'fullbleed-clean-plate' || backdropMode === 'textured-frame-plate';
  const hasExplicitVlmScrimArray = Array.isArray(options?.visualSlidePlan?.scrimZones);
  const explicitVlmScrimCount = hasExplicitVlmScrimArray
    ? options!.visualSlidePlan!.scrimZones!.length
    : 0;

  const opaqueCards = next.filter(isOpaqueBackingSurface);
  const existingScrims = next.filter((e) => isScrimShape(e));
  const placedPhotos = next.filter(
    (e) =>
      e.kind === 'image' &&
      !e.transparentAsset &&
      !e.svgMarkup &&
      e.layoutRole !== 'ornament' &&
      e.layoutRole !== 'cutout-asset' &&
      e.w >= 260 &&
      e.h >= 220 &&
      (e.id.startsWith('bp_located_web_photo') ||
        e.id.startsWith('bp_panel_') ||
        e.id.startsWith('bp_vlm_panel_') ||
        e.id.startsWith('bp_i2i_asset_') ||
        e.id.startsWith('bp_vlm_ai_') ||
        e.id === 'bp_hero_web_scene'),
  );
  if (placedPhotos.length === 0) return { elements: next, scrimCount: 0 };

  const textEls = next.filter((e) => e.kind === 'text' && getElementPlainText(e).trim().length > 0);
  if (textEls.length === 0) return { elements: next, scrimCount: 0 };

  const fadeLookup = new Map<string, PhotoEdgeFade>(
    options?.edgeFadeByPanelId ? options.edgeFadeByPanelId.entries() : [],
  );
  for (const fa of options?.visualSlidePlan?.foregroundAssets || []) {
    if (!fa.edgeFade) continue;
    if (fa.panelId && !fadeLookup.has(fa.panelId)) fadeLookup.set(fa.panelId, fa.edgeFade);
    const vlmId = `bp_vlm_panel_${fa.id}`;
    if (!fadeLookup.has(vlmId)) fadeLookup.set(vlmId, fa.edgeFade);
  }

  const getScrimReadableCoreRect = getDirectionalScrimReadableCoreRect;

  for (const photo of placedPhotos) {
    // Clean-plate full-canvas plates are calm & VLM-authored — never stamp auto-fog over them!
    if (isCleanPlateBackdrop && photo.w >= 1180 && photo.h >= 660) continue;

    let ef = fadeLookup.get(photo.id);
    if (!ef && options?.visualSlidePlan?.foregroundAssets?.length) {
      const matchedFa = options.visualSlidePlan.foregroundAssets.find(
        (fa) => fa.edgeFade && rectsIou2d(photo, fa.approxBox) >= 0.35,
      );
      ef = matchedFa?.edgeFade;
    }
    const hasExplicitPlanScrimOnPhoto = existingScrims.some(
      (sc) =>
        sc.id.startsWith('scrim_plan_') &&
        (sc.zIndex ?? 0) > (photo.zIndex ?? 0) &&
        rectsOverlap(sc, photo),
    );
    const hasPairedFeatherForPhoto = existingScrims.some(
      (sc) =>
        (sc.zIndex ?? 0) > (photo.zIndex ?? 0) &&
        (sc.id.startsWith(`scrim_feather_${photo.id}_`) ||
          (photo.id === 'bp_located_web_photo' && sc.id.startsWith('scrim_feather_located_photo_'))),
    );
    const hasBottomFeatherForPhoto = existingScrims.some(
      (sc) =>
        (sc.zIndex ?? 0) > (photo.zIndex ?? 0) &&
        (sc.id === `scrim_feather_${photo.id}_bottom` ||
          (photo.id === 'bp_located_web_photo' && sc.id === 'scrim_feather_located_photo_bottom')),
    );
    const photoBottom = photo.y + photo.h;
    const isFullTopBanner = photo.y <= 16 && photo.w >= 1100 && photo.h >= 240 && photo.h <= 580;

    // Find genuinely unshielded text elements using 3-point horizontal probing (left / center / right):
    // - Skip any text shielded by an opaque backing card (contrast >= 3.0 or solid backing above photo),
    //   a clean solid canvas area (contrast >= 3.0), or an authoritative VLM scrim_plan_* / feather core!
    const exposedOverlaps = textEls.filter((t) => {
      const ix1 = Math.max(t.x, photo.x);
      const iy1 = Math.max(t.y, photo.y);
      const ix2 = Math.min(t.x + t.w, photo.x + photo.w);
      const iy2 = Math.min(t.y + t.h, photoBottom);
      const ix = Math.max(0, ix2 - ix1);
      const iy = Math.max(0, iy2 - iy1);
      const ovFrac = (ix * iy) / Math.max(1, t.w * t.h);
      const isBottomBannerStraddle =
        isFullTopBanner &&
        t.y >= photoBottom - 160 &&
        t.y <= photoBottom + 10 &&
        t.x + t.w > photo.x + 60 &&
        t.x < photo.x + photo.w - 60;
      const minOvFrac = isFullTopBanner ? 0.12 : hasExplicitVlmScrimArray ? 0.30 : 0.22;
      if (ovFrac < minOvFrac && !isBottomBannerStraddle) return false;

      // Authoritative VLM scrim_plan_* check: if the text overlap is covered by a VLM-authored scrim_plan_*,
      // NEVER stack an emergency auto-scrim over VLM's explicit scrim!
      if (!isBottomBannerStraddle && ix > 0 && iy > 0) {
        const ovArea = Math.max(1, ix * iy);
        const alreadyShieldedByScrim = existingScrims.some((sc) => {
          if ((sc.zIndex ?? 0) <= (photo.zIndex ?? 0)) return false;
          const { effX1, effX2, effY1, effY2 } = getScrimReadableCoreRect(sc);
          const sx = Math.max(0, Math.min(ix2, effX2) - Math.max(ix1, effX1));
          const sy = Math.max(0, Math.min(iy2, effY2) - Math.max(iy1, effY1));
          const reqCov = sc.id.startsWith('scrim_plan_') ? 0.72 : 0.88;
          return (sx * sy) / ovArea >= reqCov;
        });
        if (alreadyShieldedByScrim) return false;
      }

      const tHex =
        t.colorHex ||
        t.paragraphs?.[0]?.runs?.find((r) => r.colorHex)?.colorHex ||
        ds.palette.textPrimary;
      const tLum = hexLuma(tHex);
      if (tLum < 0) return false;

      // 3-point horizontal probe (left / center / right): verify whether ANY probe point actually sits
      // unshielded directly on raw photo pixels (not backed by a card >= 3.0 contrast or solid canvas >= 3.0).
      // When text straddles a banner seam so `cy > photoBottom` yet top overlaps photo (`iy > 0`), probe `overlapCy`
      // so genuinely unshielded straddling text is caught while opaque-panel-shielded text is cleanly skipped!
      const cy = t.y + t.h * 0.5;
      const probeY = cy >= photo.y && cy <= photoBottom ? cy : iy > 0 ? (iy1 + iy2) * 0.5 : cy;
      const cx = t.x + t.w * 0.5;
      const probeXs =
        t.w >= 56
          ? [
              t.x + Math.min(16, Math.max(4, t.w * 0.12)),
              cx,
              t.x + t.w - Math.min(16, Math.max(4, t.w * 0.12)),
            ]
          : [cx];
      let photoProbes = 0;
      let opaquePanelShieldedProbes = 0;
      let unshieldedPhotoProbes = 0;
      for (const px of probeXs) {
        const inPhoto = px >= photo.x && px <= photo.x + photo.w && probeY >= photo.y && probeY <= photoBottom;
        if (!inPhoto) continue; // on solid canvas, not over photo
        photoProbes++;
        const backingCard = opaqueCards
          .filter(
            (c) =>
              (c.zIndex ?? 0) > (photo.zIndex ?? 0) &&
              (c.zIndex ?? 0) < (t.zIndex ?? 10) &&
              px >= c.x &&
              px <= c.x + c.w &&
              probeY >= c.y &&
              probeY <= c.y + c.h,
          )
          .sort((a, b) => (b.zIndex ?? 0) - (a.zIndex ?? 0) || a.w * a.h - b.w * b.h)[0];
        if (backingCard) {
          const cardHex = resolveOpaqueShapeHexAtY(backingCard, probeY);
          // Opaque card above photo with >= 3.0 contrast cleanly shields this point!
          // (Even if < 3.0 on a solid card, Pass F.6 text-contrast repair owns card-text contrast, not photo fog.)
          if (!cardHex || contrastRatioHex(tHex, cardHex) >= 3.0 || (backingCard.opacity ?? 1) >= 0.85) {
            opaquePanelShieldedProbes++;
            continue;
          }
        }
        const pointCoveredByScrim = existingScrims.some((sc) => {
          if ((sc.zIndex ?? 0) <= (photo.zIndex ?? 0)) return false;
          const { effX1, effX2, effY1, effY2 } = getScrimReadableCoreRect(sc);
          return px >= effX1 && px <= effX2 && probeY >= effY1 && probeY <= effY2;
        });
        if (pointCoveredByScrim) continue;
        unshieldedPhotoProbes++;
      }
      const strictlyInsideOpaquePanelAbovePhoto = opaqueCards.some(
        (c) =>
          (c.zIndex ?? 0) > (photo.zIndex ?? 0) &&
          (c.zIndex ?? 0) < (t.zIndex ?? 10) &&
          t.x >= c.x - 4 &&
          t.x + t.w <= c.x + c.w + 4 &&
          t.y >= c.y - 4 &&
          t.y + t.h <= c.y + c.h + 4,
      );
      if (unshieldedPhotoProbes === 0) {
        // NEVER stamp a redundant `scrim_readability_*` when all photo probes are already shielded by an opaque
        // panel/card above the photo, when text sits strictly inside an opaque panel above the photo, or when
        // the host photo already has a paired `scrim_feather_*` covering the overlap (prevents double bottom scrims!).
        if (
          !isBottomBannerStraddle ||
          strictlyInsideOpaquePanelAbovePhoto ||
          (photoProbes > 0 && opaquePanelShieldedProbes === photoProbes) ||
          (photoProbes > 0 && hasPairedFeatherForPhoto) ||
          (photoProbes === 0 && hasBottomFeatherForPhoto)
        ) {
          return false;
        }
      }

      // Only shield text whose ink polarity matches the slide canvas (dark/accent ink on light canvas,
      // or light ink on dark canvas) — NEVER wash over white text intentionally designed on a dark sky!
      // Dark-canvas light-ink threshold is unified at `145` with `copy-reconcile.ts` so muted light-slate
      // subtitles (e.g. `#94A3B8`, luma 160.9) receive feather widening instead of triggering `pCol` penalties.
      const lightCanvasMaxTextLum = isFullTopBanner ? 145 : 115;
      return (isLightCanvas && tLum <= lightCanvasMaxTextLum) || (isDarkCanvas && tLum >= 145);
    });

    if (exposedOverlaps.length === 0) continue;

    // Wide standalone upper-band dark-canvas headings/subtitles (e.g. T5 at x=54..1222 crossing into
    // a bright right-side spacecraft/sky flare past a partial VLM left scrim stopping at x=720):
    // emit a smooth full-width top-down readability veil covering the full horizontal text span!
    const topWideDarkTexts =
      isDarkCanvas && photo.w >= 960 && ef?.top?.mode !== 'hard'
        ? exposedOverlaps.filter(
            (t) =>
              t.w >= 640 &&
              t.x < photo.x + photo.w * 0.35 &&
              t.x + t.w > photo.x + photo.w * 0.72 &&
              t.y + t.h <= photo.y + photo.h * 0.60,
          )
        : [];
    if (topWideDarkTexts.length > 0 && !(hasExplicitVlmScrimArray && explicitVlmScrimCount === 0)) {
      const maxTopTextBottom = Math.max(...topWideDarkTexts.map((t) => t.y + t.h));
      const maxTopScrimH = Math.min(Math.round(photo.h * 0.65), 480);
      const desiredTopH = Math.round(
        clamp(Math.ceil((maxTopTextBottom - photo.y + 24) / 0.62), 180, Math.max(180, maxTopScrimH)),
      );
      const topScrimId =
        photo.id === 'bp_located_web_photo'
          ? 'scrim_readability_located_photo_top'
          : `scrim_readability_${photo.id}_top`;
      const maxTopTextRight = Math.max(...topWideDarkTexts.map((t) => t.x + t.w));
      const coveringTopScrim =
        next.find((e) => e.id === topScrimId) ||
        existingScrims.find((s) => {
          if ((s.zIndex ?? 0) <= (photo.zIndex ?? 0)) return false;
          const core = getScrimReadableCoreRect(s);
          return (
            core.effX1 <= photo.x + 64 &&
            core.effX2 >= maxTopTextRight - 24 &&
            core.effY1 <= photo.y + 24 &&
            core.effY2 >= maxTopTextBottom &&
            evalScrimAlphaAt(s, clamp(maxTopTextRight - 12, s.x, s.x + s.w), clamp(maxTopTextBottom - 4, s.y, s.y + s.h)) >= 0.45
          );
        });
      if (coveringTopScrim) {
        const covZ = coveringTopScrim.zIndex ?? 1;
        for (const t of textEls) {
          if ((rectsOverlap(t, coveringTopScrim) || topWideDarkTexts.includes(t)) && (t.zIndex ?? 1) <= covZ) {
            t.zIndex = covZ + 1;
          }
        }
      } else {
        const topStops: GradientStop[] = [
          { pos: 0, colorHex: bgHex, alpha: 0.78 },
          { pos: 48, colorHex: bgHex, alpha: 0.68 },
          { pos: 74, colorHex: bgHex, alpha: 0.34 },
          { pos: 100, colorHex: bgHex, alpha: 0 },
        ];
        const topScrimEl: FreeformElement = {
          id: topScrimId,
          name: '顶部全宽文字可读性柔光蒙版',
          kind: 'shape',
          shapeKind: 'rect',
          x: Math.round(photo.x),
          y: Math.round(photo.y),
          w: Math.round(photo.w),
          h: desiredTopH,
          zIndex: (photo.zIndex ?? 0) + 1,
          opacity: 1,
          radiusPx: 0,
          fillHex: bgHex,
          gradientAngle: 180,
          gradientStops: topStops,
          fill: { type: 'linear', angleDeg: 180, stops: topStops },
        };
        next.push(topScrimEl);
        existingScrims.push(topScrimEl);
        elevateForegroundOverPhotoFeather(next, photo, topScrimEl);
        for (const t of topWideDarkTexts) {
          if ((t.zIndex ?? 1) <= topScrimEl.zIndex!) {
            t.zIndex = topScrimEl.zIndex! + 1;
          }
        }
        scrimCount++;
      }
    }

    // If VLM explicitly authored `scrimZones` for this slide AND this photo already has a VLM `scrim_plan_*`,
    // respect VLM's explicit scrim geometry without synthesizing extra auto-scrims on top of it!
    if (hasExplicitPlanScrimOnPhoto && explicitVlmScrimCount > 0) continue;

    const hasLeftFeatherForPhoto = existingScrims.some(
      (s) =>
        s.id === `scrim_feather_${photo.id}_left` ||
        (photo.id === 'bp_located_web_photo' && s.id === 'scrim_feather_located_photo_left'),
    );
    const hasRightFeatherForPhoto = existingScrims.some(
      (s) =>
        s.id === `scrim_feather_${photo.id}_right` ||
        (photo.id === 'bp_located_web_photo' && s.id === 'scrim_feather_located_photo_right'),
    );

    // Check bottom readability band (e.g. Slide 1 bottom 02/03 columns OR Slide 3 full-top banner straddling title).
    // If a right/left split-hero photo ALREADY has a side feather and the bottom text only encroaches on that feathered side,
    // defer it to `leftTexts`/`rightTexts` so we gently widen the attached feather instead of whitewashing the full photo bottom!
    const bottomTexts = exposedOverlaps.filter((t) => {
      if (
        hasLeftFeatherForPhoto &&
        !isFullTopBanner &&
        t.x < photo.x + photo.w * 0.45 &&
        t.x + t.w <= photo.x + photo.w * 0.72
      ) {
        return false;
      }
      if (
        hasRightFeatherForPhoto &&
        !isFullTopBanner &&
        t.x + t.w > photo.x + photo.w * 0.55 &&
        t.x >= photo.x + photo.w * 0.28
      ) {
        return false;
      }
      return (
        (t.y >= photo.y + photo.h * 0.55 && t.y + t.h >= photoBottom - 190) ||
        (isFullTopBanner &&
          t.y >= photoBottom - 160 &&
          t.y <= photoBottom + 10 &&
          t.x + t.w > photo.x + 60 &&
          t.x < photo.x + photo.w - 60)
      );
    });
    if (bottomTexts.length > 0 && ef?.bottom?.mode !== 'hard') {
      // When VLM explicitly declared `scrimZones: []` AND explicitly configured edgeFade on this photo,
      // treat VLM's decision as authoritative unless a full-top banner has straddling dark text directly across its seam!
      const vlmExplicitlySuppressedBottom =
        hasExplicitVlmScrimArray &&
        explicitVlmScrimCount === 0 &&
        Boolean(ef) &&
        !isFullTopBanner;
      const minTextY = Math.min(...bottomTexts.map((t) => t.y));
      const maxBottomScrimH = isFullTopBanner
        ? Math.min(Math.round(photo.h * 0.44), 260)
        : Math.min(Math.round(photo.h * 0.44), 300);
      const desiredScrimH = isFullTopBanner
        ? Math.round(clamp(photoBottom - minTextY + 96, 120, Math.max(120, maxBottomScrimH)))
        : Math.min(
            maxBottomScrimH,
            Math.round(photoBottom - Math.max(photo.y, Math.round(minTextY - 78))),
          );
      const desiredScrimY = Math.round(photoBottom - desiredScrimH);
      const scrimId =
        photo.id === 'bp_located_web_photo'
          ? 'scrim_readability_located_photo_bottom'
          : `scrim_readability_${photo.id}_bottom`;
      const coveringBottomScrim =
        next.find((e) => e.id === scrimId) ||
        existingScrims.find(
          (s) =>
            s.y <= minTextY - 12 &&
            s.y + s.h >= photoBottom - 12 &&
            s.x <= photo.x + 24 &&
            s.x + s.w >= photo.x + photo.w - 24 &&
            s.h >= desiredScrimH * 0.72,
        );
      if (coveringBottomScrim) {
        const covZ = coveringBottomScrim.zIndex ?? 1;
        for (const t of textEls) {
          if ((rectsOverlap(t, coveringBottomScrim) || bottomTexts.includes(t)) && (t.zIndex ?? 1) <= covZ) {
            t.zIndex = covZ + 1;
          }
        }
      } else if (!vlmExplicitlySuppressedBottom && desiredScrimH >= 72) {
        const stops: GradientStop[] = isFullTopBanner
          ? [
              { pos: 0, colorHex: bgHex, alpha: 0.98 },
              { pos: 42, colorHex: bgHex, alpha: 0.88 },
              { pos: 74, colorHex: bgHex, alpha: 0.38 },
              { pos: 100, colorHex: bgHex, alpha: 0 },
            ]
          : [
              { pos: 0, colorHex: bgHex, alpha: 0.96 },
              { pos: 46, colorHex: bgHex, alpha: 0.88 },
              { pos: 76, colorHex: bgHex, alpha: 0.44 },
              { pos: 100, colorHex: bgHex, alpha: 0 },
            ];
        const scrimEl: FreeformElement = {
          id: scrimId,
          name: '底部文字可读性柔光蒙版',
          kind: 'shape',
          shapeKind: 'rect',
          x: Math.round(photo.x),
          y: desiredScrimY,
          w: Math.round(photo.w),
          h: desiredScrimH,
          zIndex: (photo.zIndex ?? 0) + 1,
          opacity: 1,
          radiusPx: 0,
          fillHex: bgHex,
          gradientAngle: 0, // bottom-to-top: solid at bottom, fading smoothly upward
          gradientStops: stops,
          fill: { type: 'linear', angleDeg: 0, stops },
        };
        next.push(scrimEl);
        existingScrims.push(scrimEl);
        elevateForegroundOverPhotoFeather(next, photo, scrimEl);
        for (const t of bottomTexts) {
          if ((t.zIndex ?? 1) <= scrimEl.zIndex!) {
            t.zIndex = scrimEl.zIndex! + 1;
          }
        }
        scrimCount++;
      }
    }

    const estimateTextGlyphSpan = estimateTextGlyphHorizontalSpan;

    const strengthenWidenedFeatherStops = (feather: FreeformElement, angleDeg: number): void => {
      const fc =
        feather.fillHex && /^#[0-9A-Fa-f]{6}$/.test(feather.fillHex.trim())
          ? feather.fillHex.trim().toUpperCase()
          : bgHex;
      const stops: GradientStop[] = [
        { pos: 0, colorHex: fc, alpha: 1 },
        { pos: 46, colorHex: fc, alpha: 0.86 },
        { pos: 78, colorHex: fc, alpha: 0.34 },
        { pos: 100, colorHex: fc, alpha: 0 },
      ];
      feather.fillHex = fc;
      feather.gradientAngle = angleDeg;
      feather.gradientStops = stops;
      feather.fill = { type: 'linear', angleDeg, stops };
    };

    // `vlmLockedEmptyScrimZones` blocks creating NEW standalone readability scrim boxes when VLM
    // explicitly declared `scrimZones: []`, but MUST NOT block widening an ALREADY-ATTACHED `edgeFade`
    // photo feather when foreground text physically extends past its opaque readable core (first 78%)!
    const vlmLockedEmptyScrimZones = hasExplicitVlmScrimArray && explicitVlmScrimCount === 0;

    // Check left readability band (if exposed text spans deep into left portion of photo beyond narrow feather)
    const leftTexts = exposedOverlaps.filter(
      (t) =>
        !bottomTexts.includes(t) &&
        t.x < photo.x + photo.w * 0.45 &&
        t.x + t.w <= photo.x + photo.w * 0.72,
    );
    if (leftTexts.length > 0 && ef?.left?.mode !== 'hard') {
      const maxLeftScrimW = Math.min(Math.round(photo.w * 0.48), photo.w >= 1100 ? 480 : 380);
      const existingLeft = next.find(
        (s) =>
          s.id === `scrim_feather_${photo.id}_left` ||
          (photo.id === 'bp_located_web_photo' && s.id === 'scrim_feather_located_photo_left'),
      );
      if (existingLeft) {
        const readableCoreRight = getScrimReadableCoreRect(existingLeft).effX2;
        const protrudingLeft = leftTexts.filter(
          (t) => estimateTextGlyphSpan(t).right > readableCoreRight + 4,
        );
        const shouldWidenLeft = !vlmLockedEmptyScrimZones || protrudingLeft.length > 0;
        if (shouldWidenLeft) {
          const targetTexts = vlmLockedEmptyScrimZones ? protrudingLeft : leftTexts;
          const targetRight = Math.max(
            ...targetTexts.map((t) => {
              const boxR = Math.min(photo.x + photo.w, t.x + t.w);
              if (!vlmLockedEmptyScrimZones) return boxR;
              const physR = Math.min(boxR, estimateTextGlyphSpan(t).right + 16);
              return physR;
            }),
          );
          const desiredW = Math.round(
            clamp(Math.ceil((targetRight - photo.x + 12) / 0.78), 96, Math.max(96, maxLeftScrimW)),
          );
          const curInteriorLeftW = extractInteriorFeatherCoverage(photo, 'left', existingLeft);
          if (curInteriorLeftW < desiredW - 12) {
            const widenedBox = computeFeatherScrimBox(photo, 'left', desiredW);
            existingLeft.x = widenedBox.x;
            existingLeft.y = widenedBox.y;
            existingLeft.w = widenedBox.w;
            existingLeft.h = widenedBox.h;
            strengthenWidenedFeatherStops(existingLeft, 90);
            elevateForegroundOverPhotoFeather(next, photo, existingLeft);
            for (const lt of leftTexts) {
              if ((lt.zIndex ?? 1) <= (existingLeft.zIndex ?? 1)) lt.zIndex = (existingLeft.zIndex ?? 1) + 1;
            }
            scrimCount++;
          }
        }
      } else if (!vlmLockedEmptyScrimZones) {
        const maxTextRight = Math.max(...leftTexts.map((t) => Math.min(photo.x + photo.w, t.x + t.w)));
        const desiredW = Math.round(
          clamp(Math.ceil((maxTextRight - photo.x + 12) / 0.78), 96, Math.max(96, maxLeftScrimW)),
        );
        if (
          !existingScrims.some(
            (s) => s.x <= photo.x + 12 && s.x + s.w >= maxTextRight + 12 && s.h >= photo.h * 0.7,
          )
        ) {
          const scrimId =
            photo.id === 'bp_located_web_photo'
              ? 'scrim_readability_located_photo_left'
              : `scrim_readability_${photo.id}_left`;
          const stops: GradientStop[] = [
            { pos: 0, colorHex: bgHex, alpha: 0.95 },
            { pos: 48, colorHex: bgHex, alpha: 0.80 },
            { pos: 78, colorHex: bgHex, alpha: 0.30 },
            { pos: 100, colorHex: bgHex, alpha: 0 },
          ];
          const scrimEl: FreeformElement = {
            id: scrimId,
            name: '左侧文字可读性柔光蒙版',
            kind: 'shape',
            shapeKind: 'rect',
            x: Math.round(photo.x),
            y: Math.round(photo.y),
            w: desiredW,
            h: Math.round(photo.h),
            zIndex: (photo.zIndex ?? 0) + 1,
            opacity: 1,
            radiusPx: 0,
            fillHex: bgHex,
            gradientAngle: 90,
            gradientStops: stops,
            fill: { type: 'linear', angleDeg: 90, stops },
          };
          next.push(scrimEl);
          existingScrims.push(scrimEl);
          elevateForegroundOverPhotoFeather(next, photo, scrimEl);
          scrimCount++;
        }
      }
    }

    // Symmetric right-side attached feather widening when foreground text physically protrudes
    // leftward past an already-attached `scrim_feather_<id>_right` readable core (first 78% from right edge).
    const rightTexts = exposedOverlaps.filter(
      (t) =>
        !bottomTexts.includes(t) &&
        !leftTexts.includes(t) &&
        t.x + t.w > photo.x + photo.w * 0.55 &&
        t.x >= photo.x + photo.w * 0.28,
    );
    if (rightTexts.length > 0 && ef?.right?.mode !== 'hard') {
      const existingRight = next.find(
        (s) =>
          s.id === `scrim_feather_${photo.id}_right` ||
          (photo.id === 'bp_located_web_photo' && s.id === 'scrim_feather_located_photo_right'),
      );
      if (existingRight) {
        const readableCoreLeft = getScrimReadableCoreRect(existingRight).effX1;
        const protrudingRight = rightTexts.filter(
          (t) => estimateTextGlyphSpan(t).left < readableCoreLeft - 4,
        );
        const shouldWidenRight = !vlmLockedEmptyScrimZones || protrudingRight.length > 0;
        if (shouldWidenRight) {
          const targetTexts = vlmLockedEmptyScrimZones ? protrudingRight : rightTexts;
          const targetLeft = Math.min(
            ...targetTexts.map((t) => {
              const boxL = Math.max(photo.x, t.x);
              if (!vlmLockedEmptyScrimZones) return boxL;
              return Math.max(boxL, estimateTextGlyphSpan(t).left - 16);
            }),
          );
          const maxRightScrimW = Math.min(Math.round(photo.w * 0.48), photo.w >= 1100 ? 480 : 380);
          const desiredRightW = Math.round(
            clamp(
              Math.ceil((photo.x + photo.w - targetLeft + 12) / 0.78),
              96,
              Math.max(96, maxRightScrimW),
            ),
          );
          const curInteriorRightW = extractInteriorFeatherCoverage(photo, 'right', existingRight);
          if (curInteriorRightW < desiredRightW - 12) {
            const widenedBox = computeFeatherScrimBox(photo, 'right', desiredRightW);
            existingRight.x = widenedBox.x;
            existingRight.y = widenedBox.y;
            existingRight.w = widenedBox.w;
            existingRight.h = widenedBox.h;
            strengthenWidenedFeatherStops(existingRight, 270);
            elevateForegroundOverPhotoFeather(next, photo, existingRight);
            for (const rt of rightTexts) {
              if ((rt.zIndex ?? 1) <= (existingRight.zIndex ?? 1)) rt.zIndex = (existingRight.zIndex ?? 1) + 1;
            }
            scrimCount++;
          }
        }
      }
    }
  }

  return { elements: next, scrimCount };
}
