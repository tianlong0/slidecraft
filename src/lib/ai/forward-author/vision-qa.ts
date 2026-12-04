import { type DeckAssetLibrary, type DesignSystem, type FidelityReport, type FreeformElement, FreeformElementSchema, type GradientStop, ShapeKindSchema, type SlideSpec, type SlideVlmAudit } from '@/lib/schema/slide-spec';
import { hasUsableVisionConfig, isPermanentVisionApiError, type AiProviderConfig } from '@/lib/ai/config';
import { fetchBestWebImageForQuery, type ImageOrientation } from '@/lib/ai/web-search';
import type { PhotoEdgeFade, WebPhotoCuratorOverride } from '@/lib/ai/visual-planner';
import { calibrateBackdropScrimViaPython, computeVisualFidelityViaPython, type MatchedSheetBitmapAsset, type PlannedAssetRegionInput, renderVisualDoctorDiffViaPython, segmentAndMatchAssetSheetViaPython, snapPlannedAssetBoxesViaPython, type VisualFidelityResult } from '@/lib/python/bridge';
import { measureAndRepairSlide } from '@/lib/compiler/layout-measurer';
import { canUseI2IAssetExtraction, generateBitmapAssetSheetViaI2I, isImageGenerationFailed, svgMarkupToDataUrl } from '@/lib/ai/image-provider';
import { callChatCompletion, extractJsonFromText } from '@/lib/ai/llm-provider';
import { applyReconciledTextPreservingStyle, normalizeAndValidateElements, repairInvisibleLowContrastTextRuns } from '@/lib/ai/visual-decompiler';
import type { SlideHealthMetrics, VisualDoctorDecisionPayload, VisualDoctorReextractRequest } from './types';
import { clamp, getElementEffectiveTextColorHex, getElementPlainText, getEnclosedChildren, hexRgbDist, isCardShape, isEdgeSplitOrFullBleedPhoto, isRasterDataUrl, isScrimShape, normalizeTextForMatch, parseHexRgb, rectsIou2d, rectsOverlap, resolveElementBleedMode, resolveImageLayoutRole, resolveSafeZoneRect } from './layout-contract';
import { auditAuthoritativeItemsCoverage, computeSlideStructuralHealth, findPrimarySubtitleElement, findPrimaryTitleElement, isBoundedReferenceTypoRepair, isTextGroundedInAuthoritativeSpec, type StructuralSlideHealthMetrics } from './copy-reconcile';
import { runDeterministicLayoutSanityPass } from './typography-guard';
import { buildCalibratedScrimElement, evalScrimAlphaAt, isTextCoveredByBackingCard, pruneEclipsedPlanScrims, syncAttachedPhotoFeatherScrims } from './backdrop-scrim';
import { placeExtractedSheetAssetOnSlide } from './asset-hydration';
import { buildAsymmetricRoundedRectSvgPath } from './vlm-author-engine';


/**
 * Pure physical `groupId` re-sync after Vision QA moves a text element across sibling cards
 * (e.g. moving `T6` out of Card 1 down into Card 2): whenever a text sits outside its current group's
 * shape(s) and physically inside a different card container, rebind it cleanly to that host card's group
 * (stamping a deterministic `groupId` onto the host card if it had none).
 */
export function reconcileDisplacedTextGroupIds(
  elements: FreeformElement[],
  movedTextIds: ReadonlySet<string>,
): void {
  const cardShapes = elements.filter(
    (s) =>
      s.kind === 'shape' &&
      !isScrimShape(s) &&
      !s.id.startsWith('bp_frame_') &&
      !s.id.startsWith('bp_offline_') &&
      s.w > 28 &&
      s.h >= 24 &&
      !(s.w >= 880 && s.h >= 540),
  );
  if (cardShapes.length === 0) return;

  const shapesByGroup = new Map<string, FreeformElement[]>();
  for (const s of cardShapes) {
    if (!s.groupId) continue;
    const arr = shapesByGroup.get(s.groupId) || [];
    arr.push(s);
    shapesByGroup.set(s.groupId, arr);
  }

  for (const t of elements) {
    if (t.kind !== 'text') continue;
    const wasMoved = movedTextIds.has(t.id);
    if (!wasMoved && !t.groupId) continue;
    const cx = t.x + t.w * 0.5;
    const cy = t.y + t.h * 0.5;
    const tArea = Math.max(1, t.w * t.h);
    const oldShapes = t.groupId ? shapesByGroup.get(t.groupId) || [] : [];
    const stillInsideOldGroup = oldShapes.some((s) => {
      const ix = Math.max(0, Math.min(t.x + t.w, s.x + s.w) - Math.max(t.x, s.x));
      const iy = Math.max(0, Math.min(t.y + t.h, s.y + s.h) - Math.max(t.y, s.y));
      return (
        (cx >= s.x - 4 && cx <= s.x + s.w + 4 && cy >= s.y - 4 && cy <= s.y + s.h + 4) ||
        (ix * iy) / tArea >= 0.25
      );
    });
    if (stillInsideOldGroup) continue;

    let bestHost: FreeformElement | undefined;
    let bestArea = Infinity;
    for (const s of cardShapes) {
      if ((s.zIndex ?? 0) > (t.zIndex ?? 13)) continue;
      if (t.w > s.w + 24 || t.h > s.h + 24) continue;
      if (cx < s.x - 2 || cx > s.x + s.w + 2 || cy < s.y - 2 || cy > s.y + s.h + 2) continue;
      const ix = Math.max(0, Math.min(t.x + t.w, s.x + s.w) - Math.max(t.x, s.x));
      const iy = Math.max(0, Math.min(t.y + t.h, s.y + s.h) - Math.max(t.y, s.y));
      if ((ix * iy) / tArea < 0.5) continue;
      const area = s.w * s.h;
      if (area < bestArea) {
        bestArea = area;
        bestHost = s;
      }
    }
    if (bestHost) {
      if (!bestHost.groupId) {
        const prefix = bestHost.id.startsWith('vlm_cont_') ? 'vlm_grp_' : 'card_grp_';
        bestHost.groupId = `${prefix}${bestHost.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const arr = shapesByGroup.get(bestHost.groupId) || [];
        arr.push(bestHost);
        shapesByGroup.set(bestHost.groupId, arr);
      }
      t.groupId = bestHost.groupId;
    } else if (wasMoved && t.groupId && oldShapes.length > 0) {
      delete t.groupId;
    }
  }
}

function rgbToCieLab(r: number, g: number, b: number): [number, number, number] {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lr = lin(r);
  const lg = lin(g);
  const lb = lin(b);
  const x = (lr * 0.4124564 + lg * 0.3575761 + lb * 0.1804375) / 0.95047;
  const y = lr * 0.2126729 + lg * 0.7151522 + lb * 0.072175;
  const z = (lr * 0.0193339 + lg * 0.119192 + lb * 0.9503041) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/**
 * Perceptual color difference combining CIELAB DeltaE (CIE76), cool-to-warm R-B hue tilt, and RGB distance.
 * Catches subtle cool-vs-warm background drifts (e.g. #EFF3F5 cool blue-gray vs #F6F5F0 warm cream,
 * whose raw RGB Euclidean distance is only 8.8 < 14 yet hue tilt is 12 and Lab DeltaE is ~3.9!).
 */
export function computePerceptualColorShift(
  hexA?: string,
  hexB?: string,
): { rgbDist: number; deltaE: number; hueTilt: number; isNoticeableDrift: boolean } | null {
  const rgbA = parseHexRgb(hexA);
  const rgbB = parseHexRgb(hexB);
  if (!rgbA || !rgbB) return null;
  const rgbDist = Math.hypot(rgbA[0] - rgbB[0], rgbA[1] - rgbB[1], rgbA[2] - rgbB[2]);
  const labA = rgbToCieLab(rgbA[0], rgbA[1], rgbA[2]);
  const labB = rgbToCieLab(rgbB[0], rgbB[1], rgbB[2]);
  const deltaE = Math.hypot(labA[0] - labB[0], labA[1] - labB[1], labA[2] - labB[2]);
  const hueTilt = Math.abs((rgbA[0] - rgbA[2]) - (rgbB[0] - rgbB[2]));
  const isNoticeableDrift = rgbDist > 14 || deltaE >= 3.2 || (hueTilt >= 8 && rgbDist >= 6);
  return {
    rgbDist: Number(rgbDist.toFixed(2)),
    deltaE: Number(deltaE.toFixed(2)),
    hueTilt: Number(hueTilt.toFixed(1)),
    isNoticeableDrift,
  };
}

function hexRelativeLuminance(hex?: string): number | null {
  const rgb = parseHexRgb(hex);
  if (!rgb) return null;
  const toL = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toL(rgb[0]) + 0.7152 * toL(rgb[1]) + 0.0722 * toL(rgb[2]);
}

function decodeInlineSvgMarkup(el: FreeformElement): string {
  if (el.svgMarkup && el.svgMarkup.trim()) return el.svgMarkup;
  if (!el.src || !el.src.startsWith('data:image/svg+xml')) return '';
  const commaIdx = el.src.indexOf(',');
  if (commaIdx < 0) return '';
  const header = el.src.slice(0, commaIdx);
  const payload = el.src.slice(commaIdx + 1);
  try {
    if (header.includes(';base64')) {
      return Buffer.from(payload, 'base64').toString('utf8');
    }
    return decodeURIComponent(payload);
  } catch {
    return '';
  }
}

function extractHeroVecBaseLuminance(el: FreeformElement): number | null {
  const svg = decodeInlineSvgMarkup(el);
  if (!svg) return null;
  // Inspect early background/gradient base hex colors (first <rect>/<stop> fills carry the SVG canvas polarity)
  const hexes: string[] = [];
  const baseMatches = svg.matchAll(/(?:fill|stop-color)\s*=\s*["'](#[0-9a-fA-F]{6})["']/g);
  for (const m of baseMatches) {
    hexes.push(m[1].toUpperCase());
    if (hexes.length >= 4) break;
  }
  if (hexes.length === 0) {
    const anyHex = svg.match(/#[0-9a-fA-F]{6}/g) || [];
    for (const h of anyHex.slice(0, 4)) hexes.push(h.toUpperCase());
  }
  const lums = hexes
    .map((h) => hexRelativeLuminance(h))
    .filter((v): v is number => v !== null);
  if (lums.length === 0) return null;
  return lums.reduce((a, b) => a + b, 0) / lums.length;
}

/**
 * Removes stale opposite-polarity offline `bp_hero_vec_scene` (and its paired `scrim_blend_hero_vec`)
 * whenever canvas background calibration flips polarity or exposes mismatched dark/light SVG tones.
 */
function pruneStalePolarityHeroVecScene(
  elements: FreeformElement[],
  prevBgHex: string,
  nextBgHex: string,
): { elements: FreeformElement[]; removed: boolean } {
  const heroVec = elements.find((e) => e.id === 'bp_hero_vec_scene');
  if (!heroVec) return { elements, removed: false };
  const nextLum = hexRelativeLuminance(nextBgHex);
  if (nextLum === null) return { elements, removed: false };
  const prevLum = hexRelativeLuminance(prevBgHex);
  const bgPolarityFlipped =
    prevLum !== null && (prevLum < 0.42) !== (nextLum < 0.42) && Math.abs(prevLum - nextLum) >= 0.2;
  const svgLum = extractHeroVecBaseLuminance(heroVec);
  const svgPolarityMismatched =
    svgLum !== null && (svgLum < 0.38) !== (nextLum < 0.42) && Math.abs(svgLum - nextLum) >= 0.28;
  if (!bgPolarityFlipped && !svgPolarityMismatched) {
    return { elements, removed: false };
  }
  const filtered = elements.filter(
    (e) => e.id !== 'bp_hero_vec_scene' && e.id !== 'scrim_blend_hero_vec',
  );
  return { elements: filtered, removed: filtered.length < elements.length };
}

function normalizeQaHex(rawHex: unknown): string | undefined {
  if (typeof rawHex !== 'string') return undefined;
  const clean = rawHex.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toUpperCase();
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) return `#${clean.toUpperCase()}`;
  return undefined;
}

function isInvisibleHollowGhostShape(el: FreeformElement): boolean {
  if (el.kind !== 'shape' || isScrimShape(el)) return false;
  const hasBorder = Boolean(el.borderWidthPx && el.borderWidthPx > 0);
  if (hasBorder) return false;
  if (el.fill?.type === 'none') return true;
  if (typeof el.fillAlpha === 'number' && el.fillAlpha <= 0) return true;
  if ((el.opacity ?? 1) <= 0) return true;
  if (!el.fill && !el.fillHex && !(el.gradientStops && el.gradientStops.length >= 2) && !el.gradientFrom) {
    return true;
  }
  return false;
}

function isCanvasEdgeBleedStrip(
  el: Pick<FreeformElement, 'kind' | 'x' | 'y' | 'w' | 'h'>,
): boolean {
  if (el.kind !== 'shape' && el.kind !== 'line') return false;
  const touchesTop = el.y <= 12;
  const touchesBottom = el.y + el.h >= 708;
  const touchesLeft = el.x <= 12;
  const touchesRight = el.x + el.w >= 1268;
  if (el.h <= 32 && (touchesTop || touchesBottom)) return true;
  if (el.w <= 32 && (touchesLeft || touchesRight)) return true;
  return false;
}

function findPairedImageFeatherScrims(
  imgId: string,
  elements: FreeformElement[],
): FreeformElement[] {
  const fPrefix = `scrim_feather_${imgId}_`;
  const legacyFPrefix = imgId === 'bp_located_web_photo' ? 'scrim_feather_located_photo_' : '';
  const rPrefix = `scrim_readability_${imgId}_`;
  const legacyRPrefix = imgId === 'bp_located_web_photo' ? 'scrim_readability_located_photo_' : '';
  return elements.filter(
    (e) =>
      e.kind === 'shape' &&
      (e.id.startsWith(fPrefix) ||
        (legacyFPrefix !== '' && e.id.startsWith(legacyFPrefix)) ||
        e.id.startsWith(rPrefix) ||
        (legacyRPrefix !== '' && e.id.startsWith(legacyRPrefix))),
  );
}

function isCornerOrFeatheredBleedImage(
  el: Pick<FreeformElement, 'id' | 'kind' | 'x' | 'y' | 'w' | 'h' | 'bleedMode'>,
  allElements: FreeformElement[],
): boolean {
  if (el.kind !== 'image') return false;
  if (el.bleedMode && el.bleedMode !== 'none') return true;
  const edgeTouchCount =
    (el.x <= 12 ? 1 : 0) +
    (el.x + el.w >= 1268 ? 1 : 0) +
    (el.y <= 12 ? 1 : 0) +
    (el.y + el.h >= 708 ? 1 : 0);
  if (edgeTouchCount >= 2 && el.w >= 200 && el.h >= 160) return true;
  return findPairedImageFeatherScrims(el.id, allElements).length > 0;
}

/**
 * Returns true when `cand` is a backing container card shape that encloses (or overlaps >= 60% of)
 * a native chart element (`kind === 'chart'` / `bp_plan_chart_*`) sitting at or above `cand`'s zIndex.
 * Vision QA MUST NEVER delete a chart's contrast backing card!
 */
export function isChartBackingContainerShape(
  cand: FreeformElement,
  allEls: FreeformElement[],
): boolean {
  if (cand.kind !== 'shape' || isScrimShape(cand)) return false;
  const candZ = cand.zIndex ?? 0;
  return allEls.some((el) => {
    const isChart = el.kind === 'chart' || el.id.startsWith('bp_plan_chart_') || Boolean(el.chart);
    if (!isChart) return false;
    if (candZ > (el.zIndex ?? 6)) return false;
    const chartArea = Math.max(1, el.w * el.h);
    const ix = Math.max(0, Math.min(cand.x + cand.w, el.x + el.w) - Math.max(cand.x, el.x));
    const iy = Math.max(0, Math.min(cand.y + cand.h, el.y + el.h) - Math.max(cand.y, el.y));
    const overlapRatio = (ix * iy) / chartArea;
    const enclosesChart =
      cand.x <= el.x + 8 &&
      cand.y <= el.y + 8 &&
      cand.x + cand.w >= el.x + el.w - 8 &&
      cand.y + cand.h >= el.y + el.h - 8;
    return enclosesChart || overlapRatio >= 0.6;
  });
}

function collectFeatheredLeftPhotoIds(elements: FreeformElement[]): Set<string> {
  const ids = new Set<string>();
  const scrims = elements.filter(isScrimShape);
  for (const el of elements) {
    if (el.kind !== 'image' || el.transparentAsset || el.svgMarkup) continue;
    const hasLeft = scrims.some((s) => {
      if (
        s.id === `scrim_feather_${el.id}_left` ||
        s.id === `scrim_readability_${el.id}_left` ||
        (el.id === 'bp_located_web_photo' &&
          (s.id === 'scrim_feather_located_photo_left' ||
            s.id === 'scrim_readability_located_photo_left'))
      ) {
        return true;
      }
      if (!s.id.startsWith('scrim_plan_')) return false;
      const stops = s.fill?.type === 'linear' ? s.fill.stops : s.gradientStops;
      const isUniformFull = Boolean(
        stops && stops.length >= 2 && stops.every((st) => (st.alpha ?? 1) >= 0.3),
      );
      const ang = s.fill?.type === 'linear' ? s.fill.angleDeg : s.gradientAngle;
      const normAng = typeof ang === 'number' && Number.isFinite(ang) ? ((ang % 360) + 360) % 360 : -1;
      const isLeftOrFull = isUniformFull || (normAng >= 45 && normAng <= 135);
      return (
        isLeftOrFull &&
        s.x <= el.x + 80 &&
        s.x + s.w >= el.x + 24 &&
        Math.min(s.y + s.h, el.y + el.h) - Math.max(s.y, el.y) >= el.h * 0.45
      );
    });
    if (hasLeft) ids.add(el.id);
  }
  return ids;
}

function syncFeatherScrimColorsToBackground(
  elements: FreeformElement[],
  prevBgHex: string | undefined,
  nextBgHex: string,
): number {
  let updated = 0;
  for (const sc of elements) {
    if (
      sc.kind !== 'shape' ||
      (!sc.id.startsWith('scrim_feather_') &&
        !sc.id.startsWith('scrim_blend_') &&
        !sc.id.startsWith('scrim_readability_') &&
        !sc.id.startsWith('scrim_plan_'))
    ) {
      continue;
    }
    const curHex =
      sc.fillHex ||
      (sc.fill?.type === 'linear' ? sc.fill.stops[0]?.colorHex : undefined) ||
      sc.gradientStops?.[0]?.colorHex;
    const nearPrev = Boolean(prevBgHex && curHex && hexRgbDist(curHex, prevBgHex) <= 42);
    const nearNext = Boolean(curHex && hexRgbDist(curHex, nextBgHex) <= 42);
    if (nearPrev || nearNext) {
      const lockFirst = sc.id.startsWith('scrim_feather_');
      sc.fillHex = nextBgHex;
      const patchStops = (stops: GradientStop[]) =>
        stops.map((st, idx) => ({
          ...st,
          colorHex: nextBgHex,
          ...(lockFirst && idx === 0 ? { alpha: 1 } : {}),
        }));
      if (sc.gradientStops && sc.gradientStops.length > 0) {
        sc.gradientStops = patchStops(sc.gradientStops);
      }
      if (sc.fill && (sc.fill.type === 'linear' || sc.fill.type === 'radial') && sc.fill.stops.length > 0) {
        sc.fill = { ...sc.fill, stops: patchStops(sc.fill.stops) };
      }
      updated++;
    }
  }
  return updated;
}

function syncAttachedFeatherScrimsForImage(
  elements: FreeformElement[],
  imgEl: FreeformElement,
  backgroundColor: string,
  ds: DesignSystem,
  patchedEdgeFade?: PhotoEdgeFade,
): { elements: FreeformElement[]; changed: boolean } {
  const exactBg = normalizeQaHex(backgroundColor) || normalizeQaHex(ds.palette.bg) || '#FFFFFF';
  const res = syncAttachedPhotoFeatherScrims(
    { elements, backgroundColor: exactBg },
    {
      imageId: imgEl.id,
      backgroundColor: exactBg,
      ...(patchedEdgeFade ? { edgeFade: patchedEdgeFade } : {}),
    },
  );
  return { elements: res.elements, changed: res.syncedCount > 0 };
}

export function isPhotographicVisualSlotEl(e: FreeformElement): boolean {
  return (
    e.kind === 'image' &&
    !e.svgMarkup &&
    e.imageSource !== 'svg' &&
    !(e.src && e.src.startsWith('data:image/svg+xml')) &&
    (e.w > 96 || e.h > 96) &&
    !e.id.startsWith('bp_plan_svg_') &&
    !e.id.startsWith('bp_corner_') &&
    !e.id.startsWith('bp_motif_') &&
    !e.id.startsWith('bp_plaque_finial_') &&
    !e.id.startsWith('bp_badge_icon_') &&
    !e.id.startsWith('bp_map_svg_') &&
    !e.id.startsWith('bp_graphic_')
  );
}

function carveTextBoxesFromPhotoMasks(
  rawMasks: Array<{ x: number; y: number; w: number; h: number }>,
  textBoxes: Array<{ x: number; y: number; w: number; h: number }>,
): Array<{ x: number; y: number; w: number; h: number }> {
  if (rawMasks.length === 0 || textBoxes.length === 0) return rawMasks;
  const sortedCuts = [...textBoxes].sort((a, b) => b.w * b.h - a.w * a.h);
  const result: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (const mask of rawMasks) {
    let pieces: Array<{ x: number; y: number; w: number; h: number }> = [mask];
    for (const cut of sortedCuts) {
      if (pieces.length >= 64) break;
      const cx1 = cut.x;
      const cy1 = cut.y;
      const cx2 = cut.x + cut.w;
      const cy2 = cut.y + cut.h;
      const nextPieces: Array<{ x: number; y: number; w: number; h: number }> = [];
      for (const p of pieces) {
        const px1 = p.x;
        const py1 = p.y;
        const px2 = p.x + p.w;
        const py2 = p.y + p.h;
        const ix1 = Math.max(px1, cx1);
        const iy1 = Math.max(py1, cy1);
        const ix2 = Math.min(px2, cx2);
        const iy2 = Math.min(py2, cy2);
        if (ix2 <= ix1 || iy2 <= iy1) {
          nextPieces.push(p);
          continue;
        }
        if (iy1 - py1 >= 4) nextPieces.push({ x: px1, y: py1, w: px2 - px1, h: iy1 - py1 });
        if (py2 - iy2 >= 4) nextPieces.push({ x: px1, y: iy2, w: px2 - px1, h: py2 - iy2 });
        if (ix1 - px1 >= 4 && iy2 - iy1 >= 4) {
          nextPieces.push({ x: px1, y: iy1, w: ix1 - px1, h: iy2 - iy1 });
        }
        if (px2 - ix2 >= 4 && iy2 - iy1 >= 4) {
          nextPieces.push({ x: ix2, y: iy1, w: px2 - ix2, h: iy2 - iy1 });
        }
      }
      pieces = nextPieces;
    }
    result.push(...pieces);
  }
  return result;
}

function computeDynamicSlidePhotoMasks(
  slide: SlideSpec,
  attachedUrlSet?: Set<string>,
): {
  photoMasks: Array<{ x: number; y: number; w: number; h: number }>;
  rawPhotoMasks: Array<{ x: number; y: number; w: number; h: number }>;
  attachedPhotoMasks: Array<{ x: number; y: number; w: number; h: number }>;
  photoSwapped: boolean;
  photoLockedMode: FidelityReport['photoLockedMode'];
  swappedWebPhotoIds: string[];
} {
  const els = slide.freeform?.elements || [];
  const visibleTextBoxes = els
    .filter(
      (e) =>
        e.kind === 'text' &&
        !e.hidden &&
        (e.opacity ?? 1) >= 0.35 &&
        e.w >= 4 &&
        e.h >= 4 &&
        getElementPlainText(e).trim().length > 0,
    )
    .map((e) => ({ x: e.x, y: e.y, w: e.w, h: e.h }));
  const isUrlAttached = (u?: string) =>
    Boolean(
      attachedUrlSet &&
        u &&
        (attachedUrlSet.has(u.trim()) ||
          attachedUrlSet.has(u.trim().split('?')[0].toLowerCase())),
    );
  const nonIconImgs = els.filter(isPhotographicVisualSlotEl);
  const webNonIconImgs = nonIconImgs.filter((im) => im.imageSource === 'web');
  const swappedWebImgs = webNonIconImgs.filter((im) => !isUrlAttached(im.sourceUrl));
  const zeroCropSynthImgs = nonIconImgs.filter(
    (im) => im.imageSource === 'ai' || im.imageSource === 'svg',
  );
  const swappedImgs = [...swappedWebImgs, ...zeroCropSynthImgs];
  const webBgActive = Boolean(
    slide.freeform?.backgroundDataUrl && slide.freeform.backgroundSource === 'web',
  );
  const aiOrSvgBgActive = Boolean(
    slide.freeform?.backgroundDataUrl &&
      (slide.freeform.backgroundSource === 'ai' || slide.freeform.backgroundSource === 'svg'),
  );
  const bgSwapped = Boolean(
    (webBgActive && !isUrlAttached(slide.freeform?.backgroundSourceUrl)) || aiOrSvgBgActive,
  );
  const rawPhotoMasks: Array<{ x: number; y: number; w: number; h: number }> = swappedImgs.map((im) => ({
    x: im.x,
    y: im.y,
    w: im.w,
    h: im.h,
  }));
  if (bgSwapped && rawPhotoMasks.length === 0) {
    const textEls = els.filter((e) => e.kind === 'text');
    const avgTxtCx =
      textEls.length > 0
        ? textEls.reduce((acc, e) => acc + e.x + e.w * 0.5, 0) / textEls.length
        : 360;
    rawPhotoMasks.push(
      avgTxtCx < 640 ? { x: 560, y: 0, w: 720, h: 720 } : { x: 0, y: 0, w: 720, h: 720 },
    );
  }
  // Un-mask (carve out) all text element bounding boxes so unreadable text over large hero photos
  // is NEVER hidden from nonPhotoSsim or visual diff scoring!
  const photoMasks = carveTextBoxesFromPhotoMasks(rawPhotoMasks, visibleTextBoxes);
  const photoSwapped = bgSwapped || swappedImgs.length > 0;
  const rawAttachedPhotoMasks: Array<{ x: number; y: number; w: number; h: number }> = !photoSwapped
    ? webNonIconImgs.map((im) => ({ x: im.x, y: im.y, w: im.w, h: im.h }))
    : [];
  if (!photoSwapped && webBgActive && rawAttachedPhotoMasks.length === 0) {
    const textEls = els.filter((e) => e.kind === 'text');
    const avgTxtCx =
      textEls.length > 0
        ? textEls.reduce((acc, e) => acc + e.x + e.w * 0.5, 0) / textEls.length
        : 360;
    rawAttachedPhotoMasks.push(
      avgTxtCx < 640 ? { x: 520, y: 0, w: 760, h: 720 } : { x: 0, y: 0, w: 760, h: 720 },
    );
  }
  const attachedPhotoMasks = carveTextBoxesFromPhotoMasks(rawAttachedPhotoMasks, visibleTextBoxes);
  const totalWebPhotoSlots = webNonIconImgs.length + (webBgActive ? 1 : 0);
  const hasWebSwapped =
    swappedWebImgs.length > 0 || (webBgActive && !isUrlAttached(slide.freeform?.backgroundSourceUrl));
  const photoLockedMode: FidelityReport['photoLockedMode'] =
    totalWebPhotoSlots > 0 && !photoSwapped
      ? 'exact-web'
      : hasWebSwapped
        ? 'swapped-web'
        : 'zero-crop-native';
  return {
    photoMasks,
    rawPhotoMasks,
    attachedPhotoMasks,
    photoSwapped,
    photoLockedMode,
    swappedWebPhotoIds: swappedWebImgs.map((im) => im.id),
  };
}

function formatHealthDeltaSummary(
  before: SlideHealthMetrics,
  after: SlideHealthMetrics,
  beforeOverflows: number,
  afterOverflows: number,
  severeFontShrinks = 0,
): string {
  return [
    `penalty ${before.structuralPenalty}->${after.structuralPenalty}`,
    `overflows ${beforeOverflows}->${afterOverflows}`,
    `photoCollisions ${before.textOnPhotoCollisions}->${after.textOnPhotoCollisions}`,
    `textOverlaps ${before.textTextOverlaps}->${after.textTextOverlaps}`,
    `invisRuns ${before.invisibleLowContrastRuns}->${after.invisibleLowContrastRuns}`,
    `missingItems ${before.missingOutlineItems}->${after.missingOutlineItems}`,
    `severeFontShrinks=${severeFontShrinks}`,
  ].join(', ');
}

export function evaluateVisionQaTrack2FidelityGate(params: {
  baselineFidelity: number;
  postFidelity: number;
  beforePenalty: number;
  afterPenalty: number;
  beforeOverlaps: number;
  afterOverlaps: number;
  beforeOverflows: number;
  afterOverflows: number;
  heroImageBoundsModified: boolean;
  photoLockedMode?: FidelityReport['photoLockedMode'];
  isPureCopyTypoRepair?: boolean;
}): {
  ok: boolean;
  maxAllowedStructuralFidelityDrop: number;
  minRequiredFidelity: number;
  rollbackReason?: string;
} {
  const strictlyImprovedStructure = params.afterPenalty < params.beforePenalty;
  // On swapped-web slides without hero-image bounds mutations, eliminating ALL structural defects
  // (e.g. widening a readability scrim over a bright swapped web photo so penalty drops >=10 -> 0)
  // legitimately shifts pixels around photoMasks; allow up to -9.5% instead of rolling back a clean sweep.
  const isSwappedWebCleanSweep =
    params.photoLockedMode === 'swapped-web' &&
    !params.heroImageBoundsModified &&
    params.beforePenalty >= 10 &&
    params.afterPenalty === 0 &&
    params.afterOverlaps <= params.beforeOverlaps &&
    params.afterOverflows <= params.beforeOverflows;
  const maxAllowedStructuralFidelityDrop = params.heroImageBoundsModified
    ? 2.5
    : isSwappedWebCleanSweep
      ? 9.5
      : 6.0;
  const minRequiredFidelity = strictlyImprovedStructure
    ? params.baselineFidelity - maxAllowedStructuralFidelityDrop
    : params.isPureCopyTypoRepair
      ? params.baselineFidelity - 0.1
      : params.baselineFidelity + 0.5;

  if (params.postFidelity + 1e-9 < minRequiredFidelity) {
    const deltaVal = params.postFidelity - params.baselineFidelity;
    const rollbackReason = strictlyImprovedStructure
      ? `Track2 fidelity gate: ${params.baselineFidelity.toFixed(1)}%->${params.postFidelity.toFixed(1)}% (drop ${(-deltaVal).toFixed(1)}% > allowed ${maxAllowedStructuralFidelityDrop.toFixed(1)}%${params.heroImageBoundsModified ? ' [hero-bounds-modified]' : isSwappedWebCleanSweep ? ' [swapped-web-clean-sweep]' : ''}, penalty ${params.beforePenalty}->${params.afterPenalty})`
      : `Track2 non-regression gate: ${params.baselineFidelity.toFixed(1)}%->${params.postFidelity.toFixed(1)}% (delta ${deltaVal >= 0 ? '+' : ''}${deltaVal.toFixed(1)}% < required ${params.isPureCopyTypoRepair ? '-0.1%' : '+0.5%'}, penalty ${params.beforePenalty}->${params.afterPenalty})`;
    return {
      ok: false,
      maxAllowedStructuralFidelityDrop,
      minRequiredFidelity,
      rollbackReason,
    };
  }

  return {
    ok: true,
    maxAllowedStructuralFidelityDrop,
    minRequiredFidelity,
  };
}

/**
 * Formats a single crisp line listing ONLY non-zero pre-QA health defects (e.g. exact duplicated item titles,
 * missing outline items, overflowing element IDs) so Visual Doctor knows precisely why QA fired.
 */
export function formatPreQaHealthDefectsLine(
  health: StructuralSlideHealthMetrics,
  elements: FreeformElement[],
  slide: SlideSpec,
  overflowElementIds?: ReadonlySet<string>,
): string {
  if (health.structuralPenalty <= 0) return '';
  const parts: string[] = [];

  if (health.remainingOverflows > 0) {
    const ovIds =
      overflowElementIds && overflowElementIds.size > 0
        ? Array.from(overflowElementIds).slice(0, 6)
        : [];
    parts.push(
      ovIds.length > 0
        ? `overflows: ${JSON.stringify(ovIds)}`
        : `overflows: ${health.remainingOverflows}`,
    );
  }

  if (health.duplicateItemTitles > 0) {
    const dupTitles: string[] = [];
    const textEls = elements.filter((e) => e.kind === 'text' && getElementPlainText(e).length > 0);
    const pillShapes = elements.filter(
      (e) =>
        e.kind === 'shape' &&
        !isScrimShape(e) &&
        e.w >= 24 &&
        e.w <= 220 &&
        e.h >= 16 &&
        e.h <= 46 &&
        (Boolean(e.fillHex) || e.fill?.type === 'solid' || (e.borderWidthPx ?? 0) > 0),
    );
    const effFs = (el: FreeformElement): number =>
      el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
    const inCompactPill = (t: FreeformElement): boolean => {
      const cx = t.x + t.w * 0.5;
      const cy = t.y + t.h * 0.5;
      return pillShapes.some(
        (sh) =>
          (sh.zIndex ?? 0) < (t.zIndex ?? 10) &&
          cx >= sh.x - 4 &&
          cx <= sh.x + sh.w + 4 &&
          cy >= sh.y - 4 &&
          cy <= sh.y + sh.h + 4,
      );
    };
    for (const item of slide.items || []) {
      const rawTitle = (item.title || '').trim();
      const normTitle = normalizeTextForMatch(rawTitle);
      if (normTitle.length < 2) continue;
      const matched: FreeformElement[] = [];
      for (const t of textEls) {
        const plain = getElementPlainText(t);
        if (plain.length > 26) continue;
        const stripped = plain.replace(/^\s*(?:0?[1-9]|1\d)\s*[.、:：)\]-]?\s*/, '');
        const nt = normalizeTextForMatch(stripped);
        const np = normalizeTextForMatch(plain);
        if ((nt && nt === normTitle) || np === normTitle) matched.push(t);
      }
      const exempted = new Set<string>();
      for (const h of matched) {
        if (effFs(h) < 28) continue;
        const pill = matched.find(
          (c) =>
            c !== h &&
            !exempted.has(c.id) &&
            effFs(c) <= 22 &&
            inCompactPill(c) &&
            Math.abs(c.y + c.h * 0.5 - (h.y + h.h * 0.5)) <= 120 &&
            Math.abs(c.x + c.w * 0.5 - (h.x + h.w * 0.5)) <= 200,
        );
        if (pill) exempted.add(pill.id);
      }
      if (matched.length - exempted.size > 1 && !dupTitles.includes(rawTitle)) {
        dupTitles.push(rawTitle);
      }
    }
    if (dupTitles.length === 0 && (slide.items?.length ?? 0) <= 6) {
      const idxCounts = new Map<string, number>();
      for (const t of textEls) {
        if (t.verticalText || t.y <= 88 || t.y + t.h >= 680 || (t.fontSizePx ?? 16) < 18) continue;
        const m = getElementPlainText(t).trim().match(/^(0?[1-9])$/);
        if (!m) continue;
        idxCounts.set(m[1], (idxCounts.get(m[1]) || 0) + 1);
      }
      for (const [k, cnt] of idxCounts.entries()) {
        if (cnt > 1) dupTitles.push(k);
      }
    }
    parts.push(
      dupTitles.length > 0
        ? `duplicateItemTitles: ${JSON.stringify(dupTitles.slice(0, 6))}`
        : `duplicateItemTitles: ${health.duplicateItemTitles}`,
    );
  }

  if (health.missingOutlineItems > 0) {
    const cov = auditAuthoritativeItemsCoverage(elements, slide);
    const missing = [
      ...cov.missingTitles,
      ...(cov.enforcedMissingDescriptions > 0
        ? cov.missingDescriptions.map((d) => d.slice(0, 20))
        : []),
    ].slice(0, 6);
    parts.push(
      missing.length > 0
        ? `missingOutlineItems: ${JSON.stringify(missing)}`
        : `missingOutlineItems: ${health.missingOutlineItems}`,
    );
  }

  if (health.textOnPhotoCollisions > 0) parts.push(`textOnPhotoCollisions: ${health.textOnPhotoCollisions}`);
  if (health.photoBuriedByShape > 0) parts.push(`photoBuriedByShape: ${health.photoBuriedByShape}`);
  if (health.textTextOverlaps > 0) parts.push(`textTextOverlaps: ${health.textTextOverlaps}`);
  if (health.invisibleLowContrastRuns > 0) {
    parts.push(`invisibleLowContrastRuns: ${health.invisibleLowContrastRuns}`);
  }
  if (health.duplicateCopyBlocks > 0) parts.push(`duplicateCopyBlocks: ${health.duplicateCopyBlocks}`);
  if (health.duplicateHeroKpis > 0) parts.push(`duplicateHeroKpis: ${health.duplicateHeroKpis}`);
  if (health.orphanBorderLines >= 6) parts.push(`orphanBorderLines: ${health.orphanBorderLines}`);
  if (health.overWideScrims > 0) parts.push(`overWideScrims: ${health.overWideScrims}`);
  if (health.squeezedNarrowTexts > 0) parts.push(`squeezedNarrowTexts: ${health.squeezedNarrowTexts}`);
  if ((health.cardRightEdgeClips ?? 0) > 0) parts.push(`cardRightEdgeClips: ${health.cardRightEdgeClips}`);
  if (health.crossLanguageChromeViolations > 0) {
    parts.push(`crossLanguageChromeViolations: ${health.crossLanguageChromeViolations}`);
  }

  if (parts.length === 0) return '';
  return `TRIGGERING HEALTH DEFECTS (penalty=${health.structuralPenalty} — prioritize fixing these): ${parts.join(', ')}`;
}

export function normalizeQaDesktopFontStack(rawFontFamily: string, ds: DesignSystem): string {
  const trimmed = rawFontFamily.trim().slice(0, 120);
  if (!trimmed) return trimmed;
  // Never allow uninstalled web calligraphy fonts (`Ma Shan Zheng`); map cleanly to desktop KaiTi stack.
  if (/ma\s*shan\s*zheng|kaiti|stkaiti|楷体|楷书|calligraph/i.test(trimmed)) {
    return '"KaiTi", "STKaiti", "Songti SC", serif';
  }
  if (trimmed.includes(',')) {
    return trimmed;
  }
  const clean = trimmed.replace(/^['"]|['"]$/g, '').trim();
  const isSerif = /(?<!sans-)\bserif\b|song|宋体|明体|仿宋|georgia|garamond|playfair|times|didot|bodoni/i.test(clean);
  if (isSerif) {
    const dsSerif = ds.typography?.editorialFont;
    if (
      dsSerif &&
      dsSerif.includes(',') &&
      /(?<!sans-)\bserif\b|song|宋体|明体/i.test(dsSerif) &&
      !/ma\s*shan\s*zheng/i.test(dsSerif)
    ) {
      return dsSerif;
    }
    return '"Noto Serif SC", "Songti SC", "STSong", "SimSun", serif';
  }
  if (/mono|consolas|courier|menlo|fira\s*code|jetbrains/i.test(clean)) {
    return '"JetBrains Mono", "Consolas", monospace';
  }
  if (/microsoft\s*yahei|微软雅黑|pingfang|noto\s*sans|heiti|黑体|sans-?serif|inter|arial|helvetica/i.test(clean)) {
    const dsSans = ds.typography?.bodyFont;
    if (
      dsSans &&
      dsSans.includes(',') &&
      !/(?<!sans-)\bserif\b|song|宋体|ma\s*shan\s*zheng/i.test(dsSans)
    ) {
      return dsSans;
    }
    return '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';
  }
  return trimmed;
}

/**
 * Enforces fontFamily uniformity across vertically stacked multi-line hero title elements (`fs >= 44`,
 * same `align`, same column, vertical gap `<= 28px`) whenever Vision QA patches `fontFamily` on one line,
 * preventing half-sans/half-serif split titles (e.g. T1 Microsoft YaHei + T2 Noto Serif SC).
 */
export function syncStackedHeroTitleFontFamily(
  elements: FreeformElement[],
  patchedSeeds: Array<{ el: FreeformElement; fontFamily: string }>,
): number {
  let syncedCount = 0;
  const effFsOf = (t: FreeformElement): number =>
    t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
  const applyFamToTitleEl = (t: FreeformElement, targetFam: string): boolean => {
    let changed = false;
    if (t.fontFamily !== targetFam) {
      t.fontFamily = targetFam;
      changed = true;
    }
    if (t.paragraphs && t.paragraphs.length > 0) {
      const isTieredHeadBodyFam =
        t.paragraphs.length >= 2 &&
        Math.max(...t.paragraphs[0].runs.map((r) => r.fontSizePx ?? t.fontSizePx ?? 18)) >=
          Math.max(...t.paragraphs[1].runs.map((r) => r.fontSizePx ?? t.fontSizePx ?? 18)) + 4;
      t.paragraphs = t.paragraphs.map((para, pIdx) =>
        isTieredHeadBodyFam && pIdx > 0
          ? para
          : {
              ...para,
              runs: para.runs.map((run) => {
                if (run.fontFamily !== targetFam) changed = true;
                return { ...run, fontFamily: targetFam };
              }),
            },
      );
    }
    return changed;
  };

  for (const seed of patchedSeeds) {
    if (seed.el.kind !== 'text' || seed.el.verticalText || effFsOf(seed.el) < 44) continue;
    const targetFam = seed.fontFamily;
    const visited = new Set<FreeformElement>([seed.el]);
    const queue: FreeformElement[] = [seed.el];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const curAlign = cur.align || 'left';
      for (const sib of elements) {
        if (visited.has(sib) || sib.kind !== 'text' || sib.verticalText) continue;
        if (/^(?:0?[1-9]|[1-9]\d?)\.?$/.test(getElementPlainText(sib).trim())) continue;
        if (effFsOf(sib) < 44) continue;
        if ((sib.align || 'left') !== curAlign) continue;
        const hOv = Math.min(sib.x + sib.w, cur.x + cur.w) - Math.max(sib.x, cur.x);
        if (hOv <= Math.min(sib.w, cur.w) * 0.35) continue;
        const sameCol =
          curAlign === 'right'
            ? Math.abs(sib.x + sib.w - (cur.x + cur.w)) <= 40
            : curAlign === 'center'
              ? Math.abs(sib.x + sib.w * 0.5 - (cur.x + cur.w * 0.5)) <= 48
              : Math.abs(sib.x - cur.x) <= 40;
        if (!sameCol) continue;
        const vGap = Math.max(sib.y - (cur.y + cur.h), cur.y - (sib.y + sib.h));
        if (vGap < -12 || vGap > 28) continue;
        visited.add(sib);
        queue.push(sib);
        if (applyFamToTitleEl(sib, targetFam)) {
          syncedCount++;
        }
      }
    }
  }
  return syncedCount;
}

/**
 * Guards against unilateral single-card height overhang during Vision QA:
 * When a QA patch changes `h` on a card belonging to a horizontal peer row of equal-height cards
 * (`|y1 - y2| <= 4 && |h1 - h2| <= 6` pre-QA), either reject gratuitous overhang when the card
 * already has ample bottom padding OR propagate the same height delta to unobstructed row peers
 * so the horizontal row stays symmetrical.
 */
export function guardAndHarmonizeQaPeerCardHeights(params: {
  elements: FreeformElement[];
  prePatchCardBoxes: Map<string, { x: number; y: number; w: number; h: number }>;
  maxBoundBottom: number;
  mutatedShapeIds?: Set<string>;
}): { revertedIds: string[]; propagatedIds: string[] } {
  const { elements, prePatchCardBoxes, maxBoundBottom, mutatedShapeIds } = params;
  const revertedIds: string[] = [];
  const propagatedIds: string[] = [];
  if (prePatchCardBoxes.size < 2) return { revertedIds, propagatedIds };

  const idxByEl = new Map<FreeformElement, number>();
  elements.forEach((el, idx) => idxByEl.set(el, idx));

  const cards = elements.filter(
    (e) =>
      isCardShape(e) &&
      !isScrimShape(e) &&
      e.w >= 120 &&
      e.h >= 44 &&
      prePatchCardBoxes.has(e.id),
  );
  if (cards.length < 2) return { revertedIds, propagatedIds };

  const arePreQaRowPeers = (a: FreeformElement, b: FreeformElement): boolean => {
    const pa = prePatchCardBoxes.get(a.id);
    const pb = prePatchCardBoxes.get(b.id);
    if (!pa || !pb) return false;
    if (Math.abs(pa.y - pb.y) > 4 || Math.abs(pa.h - pb.h) > 6) return false;
    const hOv = Math.min(pa.x + pa.w, pb.x + pb.w) - Math.max(pa.x, pb.x);
    if (hOv > 8) return false;
    const wRatio = Math.max(pa.w, pb.w) / Math.max(1, Math.min(pa.w, pb.w));
    if (wRatio > 1.25) return false;
    const leftP = pa.x <= pb.x ? pa : pb;
    const rightP = pa.x <= pb.x ? pb : pa;
    const gapX = rightP.x - (leftP.x + leftP.w);
    return gapX >= -8 && gapX <= Math.max(120, Math.min(pa.w, pb.w) * 0.9);
  };

  const maxChildBottomOf = (card: FreeformElement): number => {
    const children = getEnclosedChildren(card, elements, idxByEl);
    let maxB = card.y;
    for (const ch of children) {
      maxB = Math.max(maxB, ch.y + ch.h);
    }
    return maxB;
  };

  const canExpandCardToBottom = (card: FreeformElement, targetBottom: number): boolean => {
    if (targetBottom > maxBoundBottom) return false;
    const cardBottom = card.y + card.h;
    if (targetBottom <= cardBottom + 1) return true;
    const childSet = new Set(getEnclosedChildren(card, elements, idxByEl));
    for (const other of elements) {
      if (other === card || childSet.has(other) || isScrimShape(other)) continue;
      if (
        other.kind !== 'shape' &&
        other.kind !== 'text' &&
        other.kind !== 'image' &&
        other.kind !== 'chart' &&
        other.kind !== 'table'
      ) {
        continue;
      }
      if (other.kind === 'image' && other.w >= 960 && other.h >= 380) continue;
      const hOv = Math.min(card.x + card.w, other.x + other.w) - Math.max(card.x, other.x);
      if (hOv > Math.min(card.w, other.w) * 0.2 && other.y >= cardBottom - 6 && other.y < targetBottom + 8) {
        return false;
      }
    }
    return true;
  };

  const visited = new Set<string>();
  for (const seed of cards) {
    if (visited.has(seed.id)) continue;
    const row: FreeformElement[] = [];
    const queue: FreeformElement[] = [seed];
    visited.add(seed.id);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      row.push(cur);
      for (const cand of cards) {
        if (visited.has(cand.id)) continue;
        if (arePreQaRowPeers(cur, cand)) {
          visited.add(cand.id);
          queue.push(cand);
        }
      }
    }
    if (row.length < 2) continue;

    const curYs = row.map((c) => c.y);
    if (Math.max(...curYs) - Math.min(...curYs) > 6) continue;
    const curBottoms = row.map((c) => c.y + c.h);
    if (Math.max(...curBottoms) - Math.min(...curBottoms) <= 4) continue;

    const stretched = row.filter((c) => {
      const pre = prePatchCardBoxes.get(c.id)!;
      return c.h > pre.h + 3 && Math.abs(c.y - pre.y) <= 4;
    });

    if (stretched.length > 0 && stretched.length < row.length) {
      let maxNeededBottom = 0;
      const genuinelyNeedsStretch: FreeformElement[] = [];
      for (const st of stretched) {
        const pre = prePatchCardBoxes.get(st.id)!;
        const preBottom = pre.y + pre.h;
        const childBottom = maxChildBottomOf(st);
        const preBottomPad = childBottom > st.y ? preBottom - childBottom : pre.h;
        const postBottomPad = childBottom > st.y ? st.y + st.h - childBottom : st.h;
        if (preBottomPad >= 18 || (preBottomPad >= 12 && postBottomPad >= 28)) {
          const peerUnstretchedH = Math.round(
            Math.min(
              pre.h,
              ...row
                .filter((r) => !stretched.includes(r))
                .map((r) => r.y + r.h - st.y),
            ),
          );
          st.h = Math.max(44, peerUnstretchedH > 0 ? peerUnstretchedH : pre.h);
          revertedIds.push(st.id);
        } else {
          genuinelyNeedsStretch.push(st);
          maxNeededBottom = Math.max(maxNeededBottom, st.y + st.h);
        }
      }

      if (genuinelyNeedsStretch.length > 0 && maxNeededBottom > 0) {
        const shorterPeers = row.filter((c) => c.y + c.h < maxNeededBottom - 2);
        const allPeersClear = shorterPeers.every((peer) => canExpandCardToBottom(peer, maxNeededBottom));
        if (allPeersClear) {
          for (const peer of shorterPeers) {
            peer.h = Math.round(maxNeededBottom - peer.y);
            mutatedShapeIds?.add(peer.id);
            propagatedIds.push(peer.id);
          }
        } else {
          for (const st of genuinelyNeedsStretch) {
            const pre = prePatchCardBoxes.get(st.id)!;
            const childBottom = maxChildBottomOf(st);
            const tightH = Math.max(pre.h, Math.ceil(childBottom + 12 - st.y));
            if (tightH < st.h) {
              st.h = tightH;
              revertedIds.push(st.id);
            }
          }
        }
      }
      continue;
    }

    const shrunk = row.filter((c) => {
      const pre = prePatchCardBoxes.get(c.id)!;
      return c.h < pre.h - 3 && Math.abs(c.y - pre.y) <= 4;
    });
    if (shrunk.length > 0 && shrunk.length < row.length) {
      const targetBottom = Math.min(...shrunk.map((c) => c.y + c.h));
      const tallerPeers = row.filter((c) => c.y + c.h > targetBottom + 2);
      const allCanTrim = tallerPeers.every((peer) => maxChildBottomOf(peer) + 12 <= targetBottom);
      if (allCanTrim) {
        for (const peer of tallerPeers) {
          peer.h = Math.max(44, Math.round(targetBottom - peer.y));
          mutatedShapeIds?.add(peer.id);
          propagatedIds.push(peer.id);
        }
      } else {
        for (const sh of shrunk) {
          const pre = prePatchCardBoxes.get(sh.id)!;
          sh.h = pre.h;
          revertedIds.push(sh.id);
        }
      }
    }
  }

  return { revertedIds, propagatedIds };
}

export async function runForwardAestheticVisionQa(params: {
  slide: SlideSpec;
  ds: DesignSystem;
  gridCellRefUrl?: string;
  /** Canonical reference image used for compositeFidelity rollback scoring (when different from VLM visual reference). */
  scoringRefUrl?: string;
  slideIndex: number;
  totalSlides: number;
  deckTitle?: string;
  assets?: DeckAssetLibrary;
  aiConfig: AiProviderConfig;
  worstRegions?: Array<{
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
    ssim: number;
    deltaE: number;
    refMeanHex: string;
    candMeanHex: string;
  }>;
  compositeFidelity?: number;
  targetFidelity?: number;
  triggeredByStructuralDefect?: boolean;
  referenceHasChrome?: boolean;
  photoMasks?: Array<{ x: number; y: number; w: number; h: number }>;
  attachedPhotoMasks?: Array<{ x: number; y: number; w: number; h: number }>;
  /** Exact URLs of Option-2 attached storyboard photos so post-QA photoMasks can be recomputed accurately. */
  attachedUrlSet?: Set<string>;
  photoSwapped?: boolean;
  roundIndex?: number;
  allowReextract?: boolean;
  baselineScreenshotBase64?: string;
  /** Baseline remaining overflows when baselineScreenshotBase64 is already supplied by caller (skips redundant Chromium pass). */
  baselineOverflows?: number;
  /** Element IDs that had unresolved DOM overflow before QA (so non-overflowing text boxes reject >18% font shrink). */
  baselineOverflowElementIds?: Set<string>;
  /** Initial text font sizes preserved across Vision QA rounds to prevent cumulative >18% over-shrink on non-overflowing text. */
  lockedTextFontSizes?: Map<string, number>;
  /** Feedback from a previous rolled-back QA round so Round 2 can see why it failed and self-correct. */
  previousRoundFeedback?: {
    roundIndex: number;
    rollbackReason: string;
    healthDelta?: string;
  };
  /** Optional test override returning a VisualDoctorDecisionPayload after receiving normalized 1280px diff inputs. */
  visionQaOverride?: (ctx: {
    roundIndex: number;
    ref1280DataUrl: string;
    cand1280DataUrl: string;
    diffHighlightDataUrl?: string;
    diffBoxes: Array<{ tag: string; x: number; y: number; w: number; h: number; severity: number }>;
    elements: FreeformElement[];
    qaPrompt?: string;
    previousRoundFeedback?: {
      roundIndex: number;
      rollbackReason: string;
      healthDelta?: string;
    };
  }) => Promise<VisualDoctorDecisionPayload>;
  /** Optional test override for targeted ROI 2K I2I re-extraction (strictly ZERO reference cropping). */
  reextractAssetOverride?: (params: {
    referenceImageDataUrl: string;
    assetDescriptions: Array<{ id?: string; description: string; x: number; y: number; w: number; h: number; kind?: string }>;
    regionHints: Array<{ x: number; y: number; w: number; h: number }>;
  }) => Promise<{ dataUrl: string | null; error?: string; finishReason?: string; isRecitationBlocked?: boolean }>;
  /** Optional override for web-photo fallback when reextractAssetBox hits Gemini IMAGE_RECITATION. */
  webPhotoFallbackOverride?: (params: {
    query: string;
    orientation: ImageOrientation;
    box?: { x: number; y: number; w: number; h: number };
  }) => Promise<{ dataUrl: string; sourceUrl?: string; host?: string; title?: string } | null>;
  enableWebSearch?: boolean;
  language?: 'zh-CN' | 'en-US';
  vlmCuratorOverride?: WebPhotoCuratorOverride;
  usedWebImageUrls?: Set<string>;
  /** Initial OCR headline/subtitle/kicker coordinates preserved across Vision QA rounds to prevent cumulative Y/X drift. */
  lockedTextOrigins?: Map<string, { x: number; y: number }>;
  /** Optional VLM layoutPattern forwarded to post-patch deterministic layout sanity pass. */
  layoutPattern?: string;
  /** Optional VLM-authored preservation flag forwarded to post-patch deterministic layout sanity pass. */
  preserveVlmAuthored?: boolean;
}): Promise<{
  improved: boolean;
  score?: number;
  rolledBack?: boolean;
  status?: 'applied' | 'passed' | 'rolled-back' | 'failed' | 'skipped';
  patchCount?: number;
  droppedCount?: number;
  addedCount?: number;
  reextractedCount?: number;
  imageModeFixCount?: number;
  postFidelity?: VisualFidelityResult;
  postScreenshotBase64?: string;
  postOverflows?: number;
  postOverflowElementIds?: string[];
  diffHighlightDataUrl?: string;
  rollbackReason?: string;
  healthDelta?: string;
  error?: string;
}> {
  const { slide, ds, gridCellRefUrl, slideIndex, totalSlides, deckTitle, assets, aiConfig } = params;
  const hasVision = hasUsableVisionConfig(aiConfig);
  const roundIndex = params.roundIndex ?? 1;
  if (
    (!aiConfig.enableVisionQa && !params.visionQaOverride) ||
    (!hasVision && !params.visionQaOverride) ||
    slide.archetype !== 'freeform-canvas' ||
    !slide.freeform ||
    slide.freeform.elements.length === 0 ||
    !gridCellRefUrl ||
    !isRasterDataUrl(gridCellRefUrl)
  ) {
    return { improved: false, status: 'skipped' };
  }

  const isContentSlide = slide.masterChrome !== 'hide';
  const safeRect = resolveSafeZoneRect(ds, isContentSlide, params.referenceHasChrome !== false);

  // Measure baseline & capture current forward-rendered screenshot ONLY when caller has not already rendered it
  let baseShotB64 = params.baselineScreenshotBase64;
  let baselineRemainingOverflows =
    typeof params.baselineOverflows === 'number' && Number.isFinite(params.baselineOverflows)
      ? Math.max(0, Math.round(params.baselineOverflows))
      : 0;
  const baselineOverflowElementIds = new Set<string>(params.baselineOverflowElementIds || []);
  let hasExplicitOverflowIdSet = params.baselineOverflowElementIds !== undefined;
  if (!baseShotB64) {
    const baseline = await measureAndRepairSlide(slide, ds, slideIndex, totalSlides, {
      captureScreenshot: true,
      deviceScaleFactor: 1,
      deckTitle,
      assets,
      repairFreeformOverflow: true,
    });
    baseShotB64 = baseline.screenshotBase64;
    baselineRemainingOverflows = baseline.audit.remainingOverflows;
    hasExplicitOverflowIdSet = true;
    for (const w of baseline.audit.warnings || []) {
      if (!w.resolved && w.elementId) baselineOverflowElementIds.add(w.elementId);
    }
  }
  if (!baseShotB64) return { improved: false, status: 'failed', error: 'baseline screenshot unavailable' };

  const backupElements = JSON.parse(JSON.stringify(slide.freeform.elements)) as FreeformElement[];
  const backupBg = slide.freeform.backgroundColor;
  const baseShotDataUrl = baseShotB64.startsWith('data:image/')
    ? baseShotB64
    : `data:image/png;base64,${baseShotB64}`;

  // Mask swapped real photo slots & homography-aligned cropRect hero photos out of Visual Doctor diff inputs &
  // red-box diagnostics so interior photo texture diffs never bait QA into damaging aligned hero photography!
  const hasMeaningfulCropRect = (el: FreeformElement): boolean =>
    Boolean(
      el.cropRect &&
        (el.cropRect.left > 0.005 ||
          el.cropRect.top > 0.005 ||
          el.cropRect.right > 0.005 ||
          el.cropRect.bottom > 0.005),
    );
  const isUrlAttachedForQa = (u?: string): boolean =>
    Boolean(
      params.attachedUrlSet &&
        u &&
        (params.attachedUrlSet.has(u.trim()) ||
          params.attachedUrlSet.has(u.trim().split('?')[0].toLowerCase())),
    );
  const dynamicMaskState = computeDynamicSlidePhotoMasks(slide, params.attachedUrlSet);
  const isLargeSiftI2iHeroPhoto = (el: FreeformElement): boolean =>
    isPhotographicVisualSlotEl(el) &&
    el.id.startsWith('bp_i2i_asset_') &&
    !el.transparentAsset &&
    el.w * el.h >= 1280 * 720 * 0.1;
  const isLargeExactOrCroppedHeroPhoto = (el: FreeformElement): boolean => {
    if (!isPhotographicVisualSlotEl(el)) return false;
    if (isLargeSiftI2iHeroPhoto(el)) return true;
    const isLargeHero = el.w * el.h >= 1280 * 720 * 0.12 || el.w >= 400 || el.h >= 300;
    if (!isLargeHero) return false;
    const isCropAligned = hasMeaningfulCropRect(el);
    const isExactWeb =
      el.imageSource === 'web' &&
      (isUrlAttachedForQa(el.sourceUrl) ||
        (!params.photoSwapped &&
          (dynamicMaskState.photoLockedMode === 'exact-web' ||
            Boolean(params.attachedPhotoMasks && params.attachedPhotoMasks.length > 0))));
    return isCropAligned || isExactWeb;
  };
  const isProtectedLargeHeroPhoto = (el: FreeformElement): boolean =>
    isLargeExactOrCroppedHeroPhoto(el) ||
    (isPhotographicVisualSlotEl(el) && !el.transparentAsset && el.w * el.h >= 1280 * 720 * 0.1);
  const isVlmPlannedForegroundImage = (el: FreeformElement): boolean =>
    el.kind === 'image' &&
    (el.id.startsWith('bp_vlm_panel_') || el.id.startsWith('bp_i2i_asset_'));
  const basePhotoMasks =
    params.photoMasks && params.photoMasks.length > 0
      ? params.photoMasks
      : dynamicMaskState.photoMasks;
  const exactCroppedHeroPhotoMasks = slide.freeform.elements
    .filter((el) => isLargeExactOrCroppedHeroPhoto(el) && hasMeaningfulCropRect(el))
    .map((el) => ({ x: el.x, y: el.y, w: el.w, h: el.h }));
  const activePhotoMasks = [...basePhotoMasks];
  for (const hm of exactCroppedHeroPhotoMasks) {
    if (!activePhotoMasks.some((m) => rectsIou2d(m, hm) >= 0.85)) {
      activePhotoMasks.push(hm);
    }
  }
  const protectedSlotBoxes = [...dynamicMaskState.rawPhotoMasks];
  for (const hm of exactCroppedHeroPhotoMasks) {
    if (!protectedSlotBoxes.some((m) => rectsIou2d(m, hm) >= 0.85)) {
      protectedSlotBoxes.push(hm);
    }
  }
  const isBoxMaskedByPhotoMasks = (
    box: { x: number; y: number; w: number; h: number },
    masks: Array<{ x: number; y: number; w: number; h: number }>,
  ): boolean => {
    if (masks.length === 0) return false;
    const boxArea = Math.max(1, box.w * box.h);
    return masks.some((m) => {
      const ix = Math.max(0, Math.min(box.x + box.w, m.x + m.w) - Math.max(box.x, m.x));
      const iy = Math.max(0, Math.min(box.y + box.h, m.y + m.h) - Math.max(box.y, m.y));
      return (ix * iy) / boxArea >= 0.45;
    });
  };
  const filteredWorstRegions = params.worstRegions?.filter(
    (w) => !isBoxMaskedByPhotoMasks(w, activePhotoMasks),
  );

  // Normalize reference + rendered candidate strictly to 1280px AND build pixel-diff red-box highlight (D1..D6)
  let ref1280Url = gridCellRefUrl;
  let cand1280Url = baseShotDataUrl;
  let diffHighlightUrl: string | undefined;
  let suppressDiffImageForPrompt = false;
  let diffBoxes: Array<{ tag: string; x: number; y: number; w: number; h: number; severity: number }> = [];
  try {
    const diffVis = await renderVisualDoctorDiffViaPython({
      referenceBase64: gridCellRefUrl,
      candidateBase64: baseShotDataUrl,
      worstRegions: filteredWorstRegions?.map((w) => ({
        x: w.x,
        y: w.y,
        w: w.w,
        h: w.h,
        deltaE: w.deltaE,
      })),
      maxWidth: 1280,
    });
    if (diffVis.ref1280DataUrl) ref1280Url = diffVis.ref1280DataUrl;
    if (diffVis.cand1280DataUrl) cand1280Url = diffVis.cand1280DataUrl;
    if (diffVis.diffHighlightDataUrl) diffHighlightUrl = diffVis.diffHighlightDataUrl;
    const rawDiffBoxes = diffVis.diffBoxes || [];
    diffBoxes =
      activePhotoMasks.length > 0
        ? rawDiffBoxes.filter((db) => !isBoxMaskedByPhotoMasks(db, activePhotoMasks))
        : rawDiffBoxes;
    if (activePhotoMasks.length > 0 && rawDiffBoxes.length > 0 && diffBoxes.length === 0) {
      // Every red diff box lay exclusively inside a swapped real photo slot — withhold Image 3 from VLM prompt!
      suppressDiffImageForPrompt = true;
    }
  } catch (err) {
    console.warn('[forward-author:visual-doctor-diff]', err instanceof Error ? err.message : err);
  }

  const allSlideElements = slide.freeform.elements;
  const compactList = allSlideElements
    .filter((e) => !e.id.startsWith('scrim_shield_'))
    .map((e) => {
      const compactRuns =
        e.kind === 'text' && e.paragraphs && e.paragraphs.length > 0
          ? e.paragraphs.slice(0, 3).map((p) =>
              p.runs.slice(0, 4).map((r) => ({
                t: (r.text || '').slice(0, 18),
                ...(r.fontSizePx ? { fs: r.fontSizePx } : {}),
                ...(r.fontWeight ? { w: r.fontWeight } : {}),
                ...(r.colorHex ? { c: r.colorHex } : {}),
                ...(r.fontFamily ? { f: r.fontFamily.split(',')[0].replace(/"/g, '').trim() } : {}),
              })),
            )
          : undefined;
      let shapeFields: Record<string, unknown> = {};
      if (e.kind === 'shape') {
        const fillType = e.fill?.type
          ? e.fill.type
          : e.gradientStops && e.gradientStops.length >= 2
            ? 'linear'
            : e.fillHex
              ? 'solid'
              : 'none';
        const effFillHex =
          fillType === 'none'
            ? undefined
            : e.fill?.type === 'solid'
              ? e.fill.colorHex
              : e.fill?.type === 'linear' || e.fill?.type === 'radial'
                ? e.fill.stops[0]?.colorHex || e.fillHex
                : e.fillHex;
        const effFillAlpha =
          fillType === 'none'
            ? 0
            : e.fill?.type === 'solid'
              ? (e.fill.alpha ?? e.fillAlpha ?? 1)
              : (e.fillAlpha ?? 1);
        const rawStops =
          e.fill?.type === 'linear' || e.fill?.type === 'radial'
            ? e.fill.stops
            : e.gradientStops;
        const compactStops =
          rawStops && rawStops.length >= 2
            ? rawStops.slice(0, 4).map((st) => ({
                p: st.pos,
                c: st.colorHex,
                a: st.alpha ?? 1,
              }))
            : undefined;
        const invisibleHollow = isInvisibleHollowGhostShape(e);
        shapeFields = {
          shapeKind: e.shapeKind || ((e.radiusPx ?? 0) > 0 ? 'roundRect' : 'rect'),
          radiusPx: e.radiusPx ?? 0,
          borderWidthPx: e.borderWidthPx ?? 0,
          ...(e.borderHex ? { borderHex: e.borderHex } : {}),
          fillType,
          ...(effFillHex ? { fillHex: effFillHex } : {}),
          fillAlpha: Number(effFillAlpha.toFixed(2)),
          ...(compactStops ? { gradientStops: compactStops } : {}),
          ...(e.svgPath ? { hasSvgPath: true } : {}),
          ...(invisibleHollow ? { invisibleHollow: true } : {}),
          ...(e.surfacePreset ? { surfacePreset: e.surfacePreset } : {}),
        };
      }
      let lineFields: Record<string, unknown> = {};
      if (e.kind === 'line' || e.kind === 'connector') {
        lineFields = {
          lineDirection: e.lineDirection || (e.h > e.w * 2 ? 'vertical' : 'horizontal'),
          borderWidthPx: e.borderWidthPx ?? 2,
          ...(e.borderHex || e.colorHex ? { borderHex: e.borderHex || e.colorHex } : {}),
          ...(e.lineStyle ? { lineStyle: e.lineStyle } : {}),
        };
      }
      let imageFields: Record<string, unknown> = {};
      if (e.kind === 'image') {
        const pairedScrims = findPairedImageFeatherScrims(e.id, allSlideElements);
        const featheredSides = (['left', 'top', 'right', 'bottom'] as const).filter((side) =>
          pairedScrims.some((s) => s.id.endsWith(`_${side}`)),
        );
        imageFields = {
          fit: e.fit || 'cover',
          transparentAsset: Boolean(e.transparentAsset),
          imageSource: e.imageSource,
          hasCrop: Boolean(
            e.cropRect &&
              (e.cropRect.left > 0.005 ||
                e.cropRect.top > 0.005 ||
                e.cropRect.right > 0.005 ||
                e.cropRect.bottom > 0.005),
          ),
          ...(e.radiusPx ? { radiusPx: e.radiusPx } : {}),
          ...(e.borderWidthPx ? { borderWidthPx: e.borderWidthPx } : {}),
          ...(e.borderHex ? { borderHex: e.borderHex } : {}),
          ...(featheredSides.length > 0 ? { featheredSides } : {}),
        };
      }
      return {
        id: e.id,
        kind: e.kind,
        x: e.x,
        y: e.y,
        w: e.w,
        h: e.h,
        zIndex: e.zIndex ?? 1,
        ...(e.kind !== 'text' || (e.opacity ?? 1) < 1
          ? { opacity: Number((e.opacity ?? 1).toFixed(2)) }
          : {}),
        ...(e.bleedMode ? { bleedMode: e.bleedMode } : {}),
        ...(e.groupId ? { groupId: e.groupId } : {}),
        ...(e.kind === 'text' && e.textRole ? { textRole: e.textRole } : {}),
        ...(e.kind === 'text' ? { text: getElementPlainText(e).slice(0, 48) } : {}),
        ...(e.fontFamily ? { fontFamily: e.fontFamily.split(',')[0].replace(/"/g, '').trim() } : {}),
        ...(e.fontSizePx ? { fontSizePx: e.fontSizePx } : {}),
        ...(e.fontWeight ? { fontWeight: e.fontWeight } : {}),
        ...(e.align ? { align: e.align } : {}),
        ...(e.lineHeightRatio ? { lineHeightRatio: e.lineHeightRatio } : {}),
        ...(e.letterSpacingPx ? { letterSpacingPx: e.letterSpacingPx } : {}),
        ...(e.colorHex ? { colorHex: e.colorHex } : {}),
        ...(compactRuns ? { runs: compactRuns } : {}),
        ...shapeFields,
        ...lineFields,
        ...imageFields,
      };
    });

  const canReextract =
    params.allowReextract !== false &&
    (canUseI2IAssetExtraction(aiConfig) || Boolean(params.reextractAssetOverride));

  const preQaHealth = computeSlideStructuralHealth(backupElements, slide, {
    remainingOverflows: baselineRemainingOverflows,
    language: params.language,
    canvasBgHex: backupBg,
    hasFullCanvasBgImage: Boolean(slide.freeform.backgroundDataUrl),
  });
  const preQaHealthLine = formatPreQaHealthDefectsLine(
    preQaHealth,
    backupElements,
    slide,
    baselineOverflowElementIds,
  );
  const preQaHealthBlock = preQaHealthLine ? `\n${preQaHealthLine}` : '';

  const fidelityHintBlock =
    diffBoxes.length > 0 || (filteredWorstRegions && filteredWorstRegions.length > 0)
      ? `\nPIXEL-DIFF RED-BOX DIAGNOSTICS (Round ${roundIndex}, composite=${params.compositeFidelity ?? 'N/A'}%):\nDiff Red Boxes (Image 3): ${JSON.stringify(diffBoxes.slice(0, 6))}${filteredWorstRegions && filteredWorstRegions.length > 0 ? `\nWorst Regions: ${JSON.stringify(filteredWorstRegions.slice(0, 5))}` : ''}`
      : '';
  const swappedPhotoMaskHint =
    protectedSlotBoxes.length > 0
      ? `\nPROTECTED REAL PHOTO SLOTS (IGNORE pixel-content differences inside these regions — they hold curated or homography-aligned real photos; NEVER drop, disturb crop/geometry, or re-extract them): ${JSON.stringify(protectedSlotBoxes)}`
      : '';

  const previousFeedbackBlock = params.previousRoundFeedback
    ? `\nPREVIOUS ROUND ${params.previousRoundFeedback.roundIndex} ROLLBACK FEEDBACK (MUST SELF-CORRECT — DO NOT REPEAT THIS MISTAKE!):\n- Rejection reason: ${params.previousRoundFeedback.rollbackReason}${params.previousRoundFeedback.healthDelta ? `\n- Health delta: ${params.previousRoundFeedback.healthDelta}` : ''}\nAdjust your patches carefully to fix the true visual discrepancies while strictly avoiding the rejection cause above!`
    : '';

  const hasAuthoritativeOutlineCopy = Boolean(
    (slide.items && slide.items.length > 0) ||
      slide.subtitle?.trim() ||
      slide.kicker?.trim() ||
      slide.takeaway?.trim(),
  );
  const authoritativeOutlineSummary = hasAuthoritativeOutlineCopy
    ? {
        ...(slide.kicker?.trim() ? { kicker: slide.kicker.trim() } : {}),
        ...(slide.title?.trim() ? { title: slide.title.trim() } : {}),
        ...(slide.subtitle?.trim() ? { subtitle: slide.subtitle.trim() } : {}),
        ...(slide.takeaway?.trim() ? { takeaway: slide.takeaway.trim() } : {}),
        ...(slide.items && slide.items.length > 0
          ? {
              items: slide.items.map((it) => ({
                ...(it.tag ? { tag: it.tag } : {}),
                ...(it.value ? { value: `${it.value}${it.unit || ''}` } : {}),
                title: it.title,
                ...(it.description ? { description: it.description } : {}),
              })),
            }
          : {}),
      }
    : null;
  const authoritativeOutlineCopyBlock = authoritativeOutlineSummary
    ? `\nAUTHORITATIVE OUTLINE COPY (SINGLE SOURCE OF TRUTH FOR TEXT WORDING — NEVER revert, shorten, drop, or re-extract regions where Candidate text matches Authoritative Outline Copy, even if Image 1 (reference storyboard) had garbled or abbreviated text! Ignore red diff boxes caused purely by richer/corrected Outline wording):\n${JSON.stringify(authoritativeOutlineSummary)}`
    : '';

  const currentSlideBgHex = slide.freeform.backgroundColor || ds.palette.bg;
  const includeDiffImageInPrompt = Boolean(diffHighlightUrl && !suppressDiffImageForPrompt);

  const qaPrompt = `You are a Principal Presentation "Visual Doctor" performing Surgical Round ${roundIndex} visual repair.
Inspect the ${includeDiffImageInPrompt ? '3' : '2'} crisp 1280x720 images:
- Image 1: Target Reference Slide
- Image 2: Current Reconstructed Native PPT Slide Render
${includeDiffImageInPrompt ? '- Image 3: Pixel-Diff Red-Box Highlight Map (red boxes D1..D6 mark the largest non-photo visual discrepancies!)' : ''}

Slide canvas backgroundColor: ${currentSlideBgHex}${slide.freeform.backgroundDataUrl ? ' (full-canvas raster backdrop active)' : ' (solid canvas)'}

Score structural, typographic, visual, and framing fidelity (1..10). If score >= 8.5 with no structural defect or major visual mismatch, return {"score": score, "patches": [], "dropIds": [], "addElements": [], "reextractAssetBox": []} without speculative micro-edits.

Otherwise prescribe surgical repairs (keep regular text inside safeRect ${JSON.stringify(safeRect)} unless already near edges; edge-bleed shapes/lines/images may extend to 0..1280 / 0..720 via "bleedMode": "full-top"|"full-bottom"|"full-left"|"full-right"|"full-canvas"):
0. Optional "backgroundColor": "#RRGGBB" if the solid canvas tone visibly drifted from Image 1 (auto re-locks feather scrims).
1. "patches" (up to 12):
   - Typography & Runs: fix fontSizePx, fontWeight, fontFamily, align, lineHeightRatio, colorHex, or inline "runs": [{ "text", "colorHex"?, "bold": true|false }] (concatenated text must match element text). Never shrink non-overflowing cards/OCR sizes; keep identical fontSizePx across sibling cards/columns and same-textRole peers (never resize one "01"/"02"/card-title peer without patching its siblings together); preserve serif display families and distinct per-card accent title colors (never flatten colored card titles to "#FFFFFF"); when a hero title spans 2+ stacked text lines, patch the exact same fontFamily on ALL lines together.
   - Geometry, Layering & Copy: fix x/y/w/h, zIndex (to unbury pills/accents/bars), lines (w/h >= 1px, "lineDirection": "horizontal"|"vertical"), or Outline-grounded "text" (ONLY to restore a dropped item index or misbound outline title — never invent copy). Never shift non-colliding OCR headlines/subtitles/chrome vertically by >16px.
   - Shapes & Cards: patch fillHex/fillAlpha (setting fillHex on "invisibleHollow": true restores solid fill), shapeKind, radiusPx, cornerRadii: [tl,tr,br,bl], borderHex, borderWidthPx, opacity, bleedMode.
   - Images & Feathers: set "fit": "cover" & "transparentAsset": false if a rectangular photo was cut out; "borderWidthPx": 0 to strip unwanted borders; "edgeFade": { "left"|"top"|"right"|"bottom": { "mode": "fade"|"hard", "coveragePx": 180 } } to adjust soft feathers (moving/resizing an image auto-syncs paired scrim_feather_*).
2. "dropIds" (up to 8): Drop stray/duplicate/orphan shapes, lines, broken images, or non-outline labels. NEVER drop a scrim_feather_*/scrim_plan_* shielding text, a backing card behind a native chart, or a VLM-planned visual asset without reextractAssetBox.
3. "addElements" (up to 8): Add missing native editable vectors visible in Image 1 (card/pill "shape" — may replace an "invisibleHollow": true ghost; subtle "line" divider; readability gradient scrim; native "table"/"chart"; or flat monochrome inline "svgMarkup" icon — no raw text strings or opaque full-canvas boxes).
${canReextract ? '4. "reextractAssetBox" (up to 2): If an illustration/icon inside red diff box D# is missing, badly cropped, or has cutout holes in a rectangular photo, request 2K ROI re-extraction: { "id"?: "broken_id", "description": "concise English visual", "kind": "real-photo"|"scene-panel"|"illustration-cutout"|"small-icon", "box": { "x", "y", "w", "h" } }. Use "real-photo"/"scene-panel" for rectangular photos; NEVER target an imageSource="web" photo.' : ''}${authoritativeOutlineCopyBlock}${preQaHealthBlock}${fidelityHintBlock}${swappedPhotoMaskHint}${previousFeedbackBlock}

Current elements (${compactList.length} total):
${JSON.stringify(compactList)}

Return ONLY valid JSON:
{
  "score": 8.2,
  "issue": "short note",
  "backgroundColor": "#OPTIONAL_HEX_IF_CHANGED",
  "dropIds": [],
  "patches": [],
  "addElements": [],
  "reextractAssetBox": []
}`;

  const qaContentParts: Array<
    { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
  > = [
    { type: 'text', text: qaPrompt },
    { type: 'image_url', image_url: { url: ref1280Url } },
    { type: 'image_url', image_url: { url: cand1280Url } },
  ];
  if (includeDiffImageInPrompt && diffHighlightUrl) {
    qaContentParts.push({ type: 'image_url', image_url: { url: diffHighlightUrl } });
  }

  const runQaCall = (cfg: AiProviderConfig) =>
    callChatCompletion([{ role: 'user', content: qaContentParts }], cfg, {
      useVision: true,
      temperature: 0.12,
      jsonMode: true,
      maxTokens: 4096,
      reasoningEffort: 'medium',
      timeoutMs: 75000,
    });

  try {
    let res: VisualDoctorDecisionPayload;
    if (params.visionQaOverride) {
      res = await params.visionQaOverride({
        roundIndex,
        ref1280DataUrl: ref1280Url,
        cand1280DataUrl: cand1280Url,
        diffHighlightDataUrl: diffHighlightUrl,
        diffBoxes,
        elements: slide.freeform.elements,
        qaPrompt,
        ...(params.previousRoundFeedback ? { previousRoundFeedback: params.previousRoundFeedback } : {}),
      });
    } else {
      let raw: string;
      try {
        raw = await runQaCall(aiConfig);
      } catch (firstErr) {
        const firstErrMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
        const errCause =
          firstErr && typeof firstErr === 'object' && 'cause' in firstErr
            ? (firstErr as { cause?: { name?: string; message?: string; code?: string } }).cause
            : undefined;
        const isTimeoutErr =
          (firstErr instanceof Error &&
            (firstErr.name === 'TimeoutError' || firstErr.name === 'AbortError')) ||
          errCause?.name === 'TimeoutError' ||
          /timeout|timed out|aborted due to timeout|ETIMEDOUT|UND_ERR_.*TIMEOUT/i.test(
            `${firstErrMsg} ${errCause?.code || ''} ${errCause?.message || ''}`,
          );
        const isHighVisionThinking =
          typeof aiConfig.visionThinkingLevel === 'string' &&
          aiConfig.visionThinkingLevel.trim().toLowerCase() === 'high';
        const fallbackThinking: AiProviderConfig['visionThinkingLevel'] =
          isTimeoutErr && isHighVisionThinking ? 'medium' : aiConfig.visionThinkingLevel;
        const normUrl = (u?: string) => (u || '').trim().replace(/\/+$/, '');
        const fallbackLlmCfg: AiProviderConfig = {
          ...aiConfig,
          visionBaseUrl: aiConfig.llmBaseUrl,
          visionApiKey: aiConfig.llmApiKey,
          visionModel: aiConfig.llmModel,
          visionThinkingLevel: fallbackThinking,
        };
        const hasDistinctLlm =
          Boolean(aiConfig.llmApiKey?.trim()) &&
          Boolean(aiConfig.llmModel?.trim()) &&
          hasUsableVisionConfig(fallbackLlmCfg) &&
          (normUrl(aiConfig.visionBaseUrl || aiConfig.llmBaseUrl) !== normUrl(aiConfig.llmBaseUrl) ||
            (aiConfig.visionModel || aiConfig.llmModel) !== aiConfig.llmModel);
        if (hasDistinctLlm) {
          raw = await runQaCall(fallbackLlmCfg);
        } else if (isPermanentVisionApiError(firstErrMsg)) {
          throw firstErr;
        } else {
          // Single transient-timeout retry (step down high thinking to medium on timeout)
          const retryCfg: AiProviderConfig =
            isTimeoutErr && isHighVisionThinking
              ? { ...aiConfig, visionThinkingLevel: 'medium' }
              : aiConfig;
          raw = await runQaCall(retryCfg);
        }
      }
      res = extractJsonFromText<VisualDoctorDecisionPayload>(raw);
    }

    const score = typeof res.score === 'number' ? res.score : 9;
    const patchedBgHex =
      !slide.freeform.backgroundDataUrl ? normalizeQaHex(res.backgroundColor) : undefined;
    const hasBgPatch = Boolean(
      patchedBgHex && patchedBgHex !== (slide.freeform.backgroundColor || '').toUpperCase(),
    );
    const patches = Array.isArray(res.patches) ? res.patches.slice(0, 12) : [];
    const rawDropSource = Array.isArray(res.dropIds)
      ? res.dropIds
      : Array.isArray((res as unknown as Record<string, unknown>).deleteElementIds)
        ? ((res as unknown as Record<string, unknown>).deleteElementIds as unknown[])
        : [];
    const rawDropIds = rawDropSource
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .slice(0, 8);
    const rawAddElements = Array.isArray(res.addElements)
      ? res.addElements
          .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === 'object' && !Array.isArray(it)))
          .slice(0, 8)
      : [];
    const rawReextract = canReextract && Array.isArray(res.reextractAssetBox)
      ? res.reextractAssetBox
          .filter(
            (r): r is VisualDoctorReextractRequest =>
              Boolean(
                r &&
                  typeof r === 'object' &&
                  r.box &&
                  typeof r.box.x === 'number' &&
                  typeof r.box.y === 'number' &&
                  typeof r.box.w === 'number' &&
                  typeof r.box.h === 'number' &&
                  r.box.w >= 24 &&
                  r.box.h >= 24,
              ),
          )
          .slice(0, 2)
      : [];

    const targetFid = params.targetFidelity ?? 90;
    const qaFidelityCeiling = targetFid > 95 ? targetFid : Math.min(62, targetFid);
    const belowTargetFidelity =
      typeof params.compositeFidelity === 'number' && params.compositeFidelity < qaFidelityCeiling;
    const hasAnyAction =
      hasBgPatch ||
      patches.length > 0 ||
      rawDropIds.length > 0 ||
      rawAddElements.length > 0 ||
      rawReextract.length > 0;
    if (!hasAnyAction) {
      return {
        improved: false,
        score,
        status: 'passed',
        patchCount: 0,
        droppedCount: 0,
        addedCount: 0,
        reextractedCount: 0,
        imageModeFixCount: 0,
        diffHighlightDataUrl: diffHighlightUrl,
      };
    }
    if (score >= 8.5 && !belowTargetFidelity && !params.triggeredByStructuralDefect) {
      return {
        improved: false,
        score,
        status: 'passed',
        patchCount: 0,
        droppedCount: 0,
        addedCount: 0,
        reextractedCount: 0,
        imageModeFixCount: 0,
        diffHighlightDataUrl: diffHighlightUrl,
      };
    }

    const initialBeforeHealth: SlideHealthMetrics = preQaHealth;

    const resolvedLayoutPattern =
      params.layoutPattern ||
      slide.freeform.vlmAudit?.visualSlidePlanSummary?.layoutPattern ||
      slide.sourceArchetype;
    const resolvedPreserveVlmAuthored =
      params.preserveVlmAuthored ??
      (slide.freeform.vlmAudit?.usedVlmFirstEngine === true ||
        slide.freeform.elements.some(
          (el) =>
            el.id.startsWith('vlm_cont_') ||
            el.id.startsWith('bp_vlm_') ||
            el.id.startsWith('bp_plan_svg_') ||
            Boolean(el.groupId?.startsWith('vlm_grp_')),
        ));

    const didHeroImageBoundsChange = (
      beforeEls: FreeformElement[],
      afterEls: FreeformElement[],
    ): boolean => {
      const afterById = new Map(afterEls.map((e) => [e.id, e]));
      for (const b of beforeEls) {
        if (!isProtectedLargeHeroPhoto(b)) continue;
        const a = afterById.get(b.id);
        if (!a) return true;
        if (
          Math.abs(a.x - b.x) > 2 ||
          Math.abs(a.y - b.y) > 2 ||
          Math.abs(a.w - b.w) > 2 ||
          Math.abs(a.h - b.h) > 2
        ) {
          return true;
        }
      }
      return false;
    };

    // Helper: Validate candidate slide after a commit stage (guardrails + contrast self-heal + Chromium audit + post-QA photoMasks fidelity gate)
    const validateCommitStage = async (stageOpts: {
      stageBaselineElements: FreeformElement[];
      stageBaselineHealth: SlideHealthMetrics;
      stageBaselineOverflows: number;
      stageBaselineFidelity?: number;
      hasConstructiveRepair: boolean;
      droppedPhotoInStage: boolean;
      isPureCopyTypoRepair?: boolean;
      explicitTextColorPatchedIds?: Set<string>;
      mutatedShapeIds?: Set<string>;
      backgroundMutated?: boolean;
    }): Promise<{
      ok: boolean;
      rollbackReason?: string;
      healthDelta: string;
      afterHealth: SlideHealthMetrics;
      afterOverflows: number;
      afterOverflowElementIds: string[];
      postFidelity?: VisualFidelityResult;
      postScreenshotBase64?: string;
    }> => {
      // 1) Re-apply deterministic geometry guard with full orchestrator.ts parity (`layoutPattern`, `preserveVlmAuthored`, `featheredLeftPhotoIds`)
      slide.freeform!.elements = runDeterministicLayoutSanityPass(slide.freeform!.elements, {
        safeRect,
        minCardGapPx: 8,
        featheredLeftPhotoIds: collectFeatheredLeftPhotoIds(slide.freeform!.elements),
        preserveNativeChrome: slide.masterChrome === 'hide',
        preserveVlmAuthored: resolvedPreserveVlmAuthored,
        ...(resolvedLayoutPattern ? { layoutPattern: resolvedLayoutPattern } : {}),
      }).elements;

      // 2) Mandatory contrast self-healing helper BEFORE screenshot AND again before checking `invisRuns` regression:
      // Allows moving/adding/recoloring colored badges or cards behind previously darkened text (e.g. Slide 3 "01/02/03")
      // to auto-restore legible white/dark ink instead of rolling back, while still catching isolated adversarial colorHex washes!
      const tpLum = hexRelativeLuminance(ds.palette.textPrimary);
      const fallbackDarkInkHex = tpLum !== null && tpLum < 0.2 ? ds.palette.textPrimary : '#181A1F';
      const fallbackLightInkHex = tpLum !== null && tpLum > 0.7 ? ds.palette.textPrimary : '#F8FAFC';
      const runPostPatchContrastAutoHeal = (): number => {
        const mutatedShapes =
          stageOpts.mutatedShapeIds && stageOpts.mutatedShapeIds.size > 0
            ? slide.freeform!.elements.filter(
                (sh) =>
                  sh.kind === 'shape' &&
                  !isScrimShape(sh) &&
                  stageOpts.mutatedShapeIds!.has(sh.id),
              )
            : [];
        const preservedPatchedTextColors = new Map<
          string,
          { colorHex?: string; paragraphs?: FreeformElement['paragraphs'] }
        >();
        if (
          !stageOpts.backgroundMutated &&
          stageOpts.explicitTextColorPatchedIds &&
          stageOpts.explicitTextColorPatchedIds.size > 0
        ) {
          for (const el of slide.freeform!.elements) {
            if (el.kind !== 'text' || !stageOpts.explicitTextColorPatchedIds.has(el.id)) continue;
            const backingShapeMutated = mutatedShapes.some((sh) => rectsOverlap(el, sh));
            if (backingShapeMutated) continue;
            preservedPatchedTextColors.set(el.id, {
              colorHex: el.colorHex,
              paragraphs: el.paragraphs ? JSON.parse(JSON.stringify(el.paragraphs)) : undefined,
            });
          }
        }
        const healed = repairInvisibleLowContrastTextRuns(slide.freeform!.elements, {
          canvasBgHex: slide.freeform!.backgroundColor || ds.palette.bg,
          hasFullCanvasBgImage: Boolean(slide.freeform!.backgroundDataUrl),
          fallbackDarkInkHex,
          fallbackLightInkHex,
        });
        slide.freeform!.elements = healed.elements;
        let restoredIsolated = 0;
        if (preservedPatchedTextColors.size > 0) {
          for (const el of slide.freeform!.elements) {
            const orig = preservedPatchedTextColors.get(el.id);
            if (!orig) continue;
            if (el.colorHex !== orig.colorHex) restoredIsolated++;
            el.colorHex = orig.colorHex;
            if (orig.paragraphs !== undefined) el.paragraphs = orig.paragraphs;
          }
        }
        return Math.max(0, healed.repairedRuns - restoredIsolated);
      };

      runPostPatchContrastAutoHeal();

      // 3) Real Chromium overflow verification + screenshot capture
      let after = await measureAndRepairSlide(slide, ds, slideIndex, totalSlides, {
        captureScreenshot: true,
        deviceScaleFactor: 1,
        deckTitle,
        assets,
        repairFreeformOverflow: true,
      });

      // Re-run contrast auto-heal AFTER overflow nudges/resizing and BEFORE checking `invisRuns` regression
      // so text nudged onto a colored badge/card restores legible ink cleanly before the commit gate!
      const postMeasureHealedRuns = runPostPatchContrastAutoHeal();
      if (postMeasureHealedRuns > 0) {
        const refreshed = await measureAndRepairSlide(slide, ds, slideIndex, totalSlides, {
          captureScreenshot: true,
          deviceScaleFactor: 1,
          deckTitle,
          assets,
          repairFreeformOverflow: false,
        });
        if (refreshed.screenshotBase64) {
          after = {
            ...after,
            screenshotBase64: refreshed.screenshotBase64,
          };
        }
      }

      const afterHealth: SlideHealthMetrics = computeSlideStructuralHealth(slide.freeform!.elements, slide, {
        remainingOverflows: after.audit.remainingOverflows,
        language: params.language,
        canvasBgHex: slide.freeform!.backgroundColor,
        hasFullCanvasBgImage: Boolean(slide.freeform!.backgroundDataUrl),
      });

      const severeFontShrinks = after.actualFontShrinkCount ?? 0;
      const totalBoxNudges = after.boxNudgeCount ?? 0;
      const nonNudgeFixes = Math.max(0, after.audit.overflowFixedCount - totalBoxNudges);
      const benignNudgesOnly =
        severeFontShrinks === 0 && nonNudgeFixes === 0 && after.audit.remainingOverflows === 0;
      const healthDelta = formatHealthDeltaSummary(
        stageOpts.stageBaselineHealth,
        afterHealth,
        stageOpts.stageBaselineOverflows,
        after.audit.remainingOverflows,
        severeFontShrinks,
      );

      // Track 1 (Hard Structural Gate)
      const track1Reasons: string[] = [];
      if (after.audit.remainingOverflows > stageOpts.stageBaselineOverflows) {
        track1Reasons.push(`overflows ${stageOpts.stageBaselineOverflows}->${after.audit.remainingOverflows}`);
      }
      if (
        severeFontShrinks >= 3 ||
        (severeFontShrinks >= 2 &&
          afterHealth.structuralPenalty >= stageOpts.stageBaselineHealth.structuralPenalty) ||
        (!benignNudgesOnly &&
          nonNudgeFixes >= 4 &&
          !(
            after.audit.remainingOverflows === 0 &&
            afterHealth.structuralPenalty < stageOpts.stageBaselineHealth.structuralPenalty
          ))
      ) {
        track1Reasons.push(
          `emergencyShrink(severe=${severeFontShrinks},nonNudge=${nonNudgeFixes},total=${after.audit.overflowFixedCount})`,
        );
      }
      if (afterHealth.missingOutlineItems > stageOpts.stageBaselineHealth.missingOutlineItems) {
        track1Reasons.push(
          `missingItems ${stageOpts.stageBaselineHealth.missingOutlineItems}->${afterHealth.missingOutlineItems}`,
        );
      }
      if (afterHealth.textOnPhotoCollisions > stageOpts.stageBaselineHealth.textOnPhotoCollisions) {
        track1Reasons.push(
          `photoCollisions ${stageOpts.stageBaselineHealth.textOnPhotoCollisions}->${afterHealth.textOnPhotoCollisions}`,
        );
      }
      if (afterHealth.textTextOverlaps > stageOpts.stageBaselineHealth.textTextOverlaps) {
        track1Reasons.push(
          `textOverlaps ${stageOpts.stageBaselineHealth.textTextOverlaps}->${afterHealth.textTextOverlaps}`,
        );
      }
      if (afterHealth.invisibleLowContrastRuns > stageOpts.stageBaselineHealth.invisibleLowContrastRuns) {
        track1Reasons.push(
          `invisRuns ${stageOpts.stageBaselineHealth.invisibleLowContrastRuns}->${afterHealth.invisibleLowContrastRuns}`,
        );
      }
      const afterOverflowElementIds = (after.audit.warnings || [])
        .filter((w) => !w.resolved && Boolean(w.elementId))
        .map((w) => w.elementId!);
      if (stageOpts.droppedPhotoInStage) {
        const beforePlannedImgs = stageOpts.stageBaselineElements.filter(
          isVlmPlannedForegroundImage,
        ).length;
        const afterPlannedImgs = slide.freeform!.elements.filter(
          isVlmPlannedForegroundImage,
        ).length;
        const beforeTotalImgs = stageOpts.stageBaselineElements.filter(
          (e) => e.kind === 'image' && Boolean(e.src),
        ).length;
        const afterTotalImgs = slide.freeform!.elements.filter(
          (e) => e.kind === 'image' && Boolean(e.src),
        ).length;
        if (afterPlannedImgs < beforePlannedImgs && afterTotalImgs < beforeTotalImgs) {
          track1Reasons.push(`droppedPlannedAssets ${beforePlannedImgs}->${afterPlannedImgs}`);
        }
      }
      if (afterHealth.structuralPenalty > stageOpts.stageBaselineHealth.structuralPenalty) {
        track1Reasons.push(
          `penalty ${stageOpts.stageBaselineHealth.structuralPenalty}->${afterHealth.structuralPenalty}`,
        );
      }
      if (track1Reasons.length > 0) {
        return {
          ok: false,
          rollbackReason: `Track1 structural gate: ${track1Reasons.join(', ')}`,
          healthDelta,
          afterHealth,
          afterOverflows: after.audit.remainingOverflows,
          afterOverflowElementIds,
        };
      }

      // Track 2 (Dual-Track Fidelity Gate with post-QA dynamic photoMasks!)
      let postFidelity: VisualFidelityResult | undefined;
      if (typeof stageOpts.stageBaselineFidelity === 'number' && after.screenshotBase64) {
        try {
          const dynamicMasks = computeDynamicSlidePhotoMasks(slide, params.attachedUrlSet);
          const effPhotoMasks =
            dynamicMasks.photoMasks.length > 0
              ? dynamicMasks.photoMasks
              : !stageOpts.droppedPhotoInStage && params.photoMasks && params.photoMasks.length > 0
                ? params.photoMasks
                : undefined;
          const effAttachedMasks =
            dynamicMasks.attachedPhotoMasks.length > 0
              ? dynamicMasks.attachedPhotoMasks
              : !stageOpts.droppedPhotoInStage &&
                  params.attachedPhotoMasks &&
                  params.attachedPhotoMasks.length > 0
                ? params.attachedPhotoMasks
                : undefined;
          const effPhotoSwapped = dynamicMasks.photoSwapped || Boolean(params.photoSwapped);

          postFidelity = await computeVisualFidelityViaPython({
            referenceBase64: params.scoringRefUrl || gridCellRefUrl,
            candidateBase64: after.screenshotBase64,
            ...(effPhotoMasks && effPhotoMasks.length > 0 ? { photoMasks: effPhotoMasks } : {}),
            ...(effAttachedMasks && effAttachedMasks.length > 0
              ? { attachedPhotoMasks: effAttachedMasks }
              : {}),
            photoSwapped: effPhotoSwapped,
          });
          const postComposite = postFidelity.compositeFidelity ?? 0;
          // Strict Non-Regression Gate:
          // - When structural penalty strictly improved, allow up to 6.0% fidelity trade-off (9.5% on swapped-web
          //   clean-sweep penalty >=10->0 without hero bounds changes), tightened to 2.5% whenever hero bounds changed.
          // - When penalty did not improve, require net fidelity gain >= +0.5% (-0.1% for pure OCR copy-typo fixes).
          const heroImageBoundsModified = didHeroImageBoundsChange(
            stageOpts.stageBaselineElements,
            slide.freeform!.elements,
          );
          const track2Gate = evaluateVisionQaTrack2FidelityGate({
            baselineFidelity: stageOpts.stageBaselineFidelity,
            postFidelity: postComposite,
            beforePenalty: stageOpts.stageBaselineHealth.structuralPenalty,
            afterPenalty: afterHealth.structuralPenalty,
            beforeOverlaps: stageOpts.stageBaselineHealth.textTextOverlaps,
            afterOverlaps: afterHealth.textTextOverlaps,
            beforeOverflows: stageOpts.stageBaselineOverflows,
            afterOverflows: after.audit.remainingOverflows,
            heroImageBoundsModified,
            photoLockedMode: dynamicMasks.photoLockedMode,
            isPureCopyTypoRepair: stageOpts.isPureCopyTypoRepair,
          });
          if (!track2Gate.ok) {
            return {
              ok: false,
              rollbackReason: track2Gate.rollbackReason,
              healthDelta,
              afterHealth,
              afterOverflows: after.audit.remainingOverflows,
              afterOverflowElementIds,
              postFidelity,
            };
          }
        } catch {
          // Non-fatal: hard structural & overflow gate already passed
        }
      }

      return {
        ok: true,
        healthDelta,
        afterHealth,
        afterOverflows: after.audit.remainingOverflows,
        afterOverflowElementIds,
        postFidelity,
        postScreenshotBase64: after.screenshotBase64,
      };
    };

    // Partition patches & dropIds into Stage 1 (safe structural/text/card/non-hero edits)
    // vs Stage 2 (risky photo drops & patches mutating large exact-web / cropRect hero photos)
    const initialById = new Map(slide.freeform.elements.map((e) => [e.id, e]));
    const stage1Patches: typeof patches = [];
    const stage2HeroPhotoPatches: typeof patches = [];
    for (const p of patches) {
      const el = initialById.get(p.id);
      if (el && isLargeExactOrCroppedHeroPhoto(el)) {
        stage2HeroPhotoPatches.push(p);
      } else {
        stage1Patches.push(p);
      }
    }
    const stage1DropIds: string[] = [];
    const stage2PhotoDropIds: string[] = [];
    for (const did of rawDropIds) {
      const el = initialById.get(did);
      if (el && el.kind === 'image' && (el.w > 96 || el.h > 96)) {
        stage2PhotoDropIds.push(did);
      } else {
        stage1DropIds.push(did);
      }
    }

    // ═══════════════════════════════════════════════════════════════════════════════
    // STAGE 1 COMMIT: Safe Deterministic Edits (backgroundColor, non-hero patches, non-photo drops, addElements)
    // Validated BEFORE risky hero-photo patches / reextractAssetBox / photo drops so a bad Stage 2 NEVER reverts good Stage 1 fixes!
    // ═══════════════════════════════════════════════════════════════════════════════
    let applied = 0;
    let textCopyRepairedCount = 0;
    let nonCopyPatchCount = 0;
    let imageModeFixCount = 0;
    const explicitTextColorPatchedIds = new Set<string>();
    const mutatedShapeIds = new Set<string>();
    const patchedTitleFontSeeds: Array<{ el: FreeformElement; fontFamily: string }> = [];
    const slideHeadingStyle =
      slide.freeform.vlmAudit?.typographySystem?.headingStyle?.trim().toLowerCase() || '';
    const slideBodyStyle =
      slide.freeform.vlmAudit?.typographySystem?.bodyStyle?.trim().toLowerCase() || '';
    const slideExpectsSerifHeading = slideHeadingStyle === 'serif';
    const slideNumeralStyle =
      slide.freeform.vlmAudit?.typographySystem?.numeralStyle?.trim().toLowerCase() || '';
    const isSerifFontFamQa = (fam?: string): boolean =>
      Boolean(
        fam &&
          /(?<!sans-)\bserif\b|song|宋体|明体|仿宋|楷|georgia|garamond|playfair|times|didot|bodoni/i.test(fam),
      );
    const isCalligraphyFontFamQa = (fam?: string): boolean =>
      Boolean(fam && /kaiti|stkaiti|楷体|楷书|calligraph/i.test(fam));
    const isMonoFontFamQa = (fam?: string): boolean =>
      Boolean(fam && /mono|consolas|courier|menlo|fira\s*code|jetbrains/i.test(fam));
    const isBareYaHeiQa = (fam: string): boolean =>
      /^['"]?\s*(?:microsoft\s+yahei|微软雅黑)\s*['"]?$/i.test(fam.trim());
    const slideExpectsSansHeading =
      slideHeadingStyle === 'sans' ||
      (!slideHeadingStyle && !isSerifFontFamQa(ds.typography?.headingFont));
    const slideExpectsSansBody =
      slideBodyStyle === 'sans' ||
      (!slideBodyStyle && !isSerifFontFamQa(ds.typography?.bodyFont));
    const PEER_UNIFORM_TEXT_ROLES = new Set([
      'card-title',
      'card-body',
      'kpi-number',
      'badge',
      'bullet',
    ]);

    if (hasBgPatch && patchedBgHex) {
      const prevBgHex = (slide.freeform.backgroundColor || ds.palette.bg || '').toUpperCase();
      slide.freeform.backgroundColor = patchedBgHex;
      const heroPrune = pruneStalePolarityHeroVecScene(slide.freeform.elements, prevBgHex, patchedBgHex);
      if (heroPrune.removed) {
        slide.freeform.elements = heroPrune.elements;
      }
      syncFeatherScrimColorsToBackground(slide.freeform.elements, prevBgHex, patchedBgHex);
      applied++;
    }

    // 1) Surgical Patches helper (typography, geometry, stacking zIndex, outline-grounded copy repair,
    // card styling, shapeKind/cornerRadii, fillHex/fillAlpha, bleedMode, lineDirection, AND image mode/edgeFade)
    const applySurgicalPatchList = (patchList: typeof patches) => {
      let appliedCount = 0;
      let copyRepairedCount = 0;
      let nonCopyCount = 0;
      let imgModeFixes = 0;
      if (patchList.length === 0) {
        return { appliedCount, copyRepairedCount, nonCopyCount, imgModeFixes };
      }
      const byId = new Map(slide.freeform!.elements.map((e) => [e.id, e]));
      const patchById = new Map(patchList.map((p) => [p.id, p]));
      const idxByEl = new Map<FreeformElement, number>();
      slide.freeform!.elements.forEach((el, idx) => idxByEl.set(el, idx));
      const prePatchCardBoxes = new Map<string, { x: number; y: number; w: number; h: number }>();
      for (const el of slide.freeform!.elements) {
        if (isCardShape(el) && !isScrimShape(el) && el.w >= 120 && el.h >= 44) {
          prePatchCardBoxes.set(el.id, { x: el.x, y: el.y, w: el.w, h: el.h });
        }
      }

      const qaPrimaryTitle = findPrimaryTitleElement(slide.freeform!.elements, slide.title);
      const qaPrimarySub = findPrimarySubtitleElement(slide.freeform!.elements, slide.subtitle, qaPrimaryTitle);
      const allTextsForCollision = slide.freeform!.elements.filter((e) => e.kind === 'text');
      const prePatchTextFs = new Map<string, number>();
      for (const el of allTextsForCollision) {
        const fs =
          params.lockedTextFontSizes?.get(el.id) ??
          el.fontSizePx ??
          el.paragraphs?.[0]?.runs?.[0]?.fontSizePx;
        if (typeof fs === 'number' && Number.isFinite(fs) && fs > 0) {
          prePatchTextFs.set(el.id, fs);
        }
      }
      const isElOverflowingBeforeQa = (elId: string): boolean =>
        baselineRemainingOverflows > 0 &&
        (hasExplicitOverflowIdSet
          ? baselineOverflowElementIds.has(elId)
          : baselineOverflowElementIds.size === 0 || baselineOverflowElementIds.has(elId));
      const getIntendedPatchFs = (el: FreeformElement): number | undefined => {
        const preFs = prePatchTextFs.get(el.id);
        const sibPatch = patchById.get(el.id);
        if (!sibPatch) return preFs;
        let rawNext: number | undefined;
        if (typeof sibPatch.fontSizePx === 'number' && Number.isFinite(sibPatch.fontSizePx)) {
          rawNext = clamp(Math.round(sibPatch.fontSizePx), 11, 240);
        } else if (Array.isArray(sibPatch.runs) && sibPatch.runs.length > 0) {
          const r0 = sibPatch.runs[0] as unknown as Record<string, unknown>;
          const rawFs = r0?.fontSizePx ?? r0?.font_size_px;
          if (typeof rawFs === 'number' && Number.isFinite(rawFs)) {
            rawNext = clamp(Math.round(rawFs), 8, 240);
          }
        }
        if (rawNext === undefined) return preFs;
        if (
          !isElOverflowingBeforeQa(el.id) &&
          typeof preFs === 'number' &&
          preFs > 0 &&
          rawNext < preFs * 0.85
        ) {
          return preFs;
        }
        return rawNext;
      };
      const breaksUniformSiblingFontSize = (el: FreeformElement, proposedFs: number): boolean => {
        const baseFs = prePatchTextFs.get(el.id);
        if (typeof baseFs !== 'number' || baseFs <= 0) return false;
        if (Math.abs(proposedFs - baseFs) <= 2) return false;
        const role = el.textRole?.trim().toLowerCase();
        if (!role || !PEER_UNIFORM_TEXT_ROLES.has(role)) return false;
        const uniformPeers = allTextsForCollision.filter((other) => {
          if (other.id === el.id) return false;
          if (other.textRole?.trim().toLowerCase() !== role) return false;
          const otherPreFs = prePatchTextFs.get(other.id);
          return typeof otherPreFs === 'number' && Math.abs(otherPreFs - baseFs) <= 2;
        });
        if (uniformPeers.length === 0) return false;
        return uniformPeers.some((peer) => {
          const peerIntendedFs = getIntendedPatchFs(peer);
          return typeof peerIntendedFs === 'number' && Math.abs(peerIntendedFs - proposedFs) > 2;
        });
      };
      const movedTextIds = new Set<string>();
      for (const p of patchList) {
      const target = byId.get(p.id);
      if (!target || isScrimShape(target)) continue;
      const oldX = target.x;
      const oldY = target.y;
      const oldW = target.w;
      const oldH = target.h;
      const oldZ = target.zIndex;
      const oldFs = target.fontSizePx ?? target.paragraphs?.[0]?.runs?.[0]?.fontSizePx;
      const enclosedChildren = isCardShape(target)
        ? getEnclosedChildren(target, slide.freeform!.elements, idxByEl)
        : [];
      const isNativeChromeText =
        target.kind === 'text' && (target.y <= 92 || target.y >= 635);
      const isOcrHeadlineOrSubtitle =
        target.kind === 'text' &&
        (target === qaPrimaryTitle ||
          target === qaPrimarySub ||
          isNativeChromeText ||
          (/^(?:TXT_\d+|T\d+)$/i.test(target.id) &&
            ((target.y <= 280 && (target.fontSizePx ?? 0) >= 22) ||
              (target.y <= 120 && (target.fontSizePx ?? 0) >= 13))));
      const originAnchor = params.lockedTextOrigins?.get(target.id) || { x: oldX, y: oldY };
      const hasTextCollisionNow =
        isOcrHeadlineOrSubtitle &&
        allTextsForCollision.some((other) => {
          if (other === target) return false;
          const ix = Math.min(target.x + target.w, other.x + other.w) - Math.max(target.x, other.x);
          const iy = Math.min(target.y + target.h, other.y + other.h) - Math.max(target.y, other.y);
          return ix > 12 && iy > Math.max(20, Math.min(target.h, other.h) * 0.42);
        });

      const candidate: FreeformElement = { ...target };
      let touched = false;
      let touchedOnlyCopy = false;
      let touchedNonCopy = false;
      let fixedImgMode = false;
      let appliedPatchFontFamily: string | undefined;
      if (p.bleedMode) {
        candidate.bleedMode = p.bleedMode;
        if (candidate.kind === 'image') {
          candidate.layoutRole = resolveImageLayoutRole({ ...candidate, bleedMode: p.bleedMode });
        }
        touched = true;
        touchedNonCopy = true;
      }
      if (typeof p.zIndex === 'number' && Number.isFinite(p.zIndex)) {
        candidate.zIndex = clamp(Math.round(p.zIndex), 0, 30);
        touched = true;
        touchedNonCopy = true;
      }
      const previewBox = {
        id: candidate.id,
        kind: candidate.kind,
        bleedMode: candidate.bleedMode,
        x: typeof p.x === 'number' && Number.isFinite(p.x) ? Math.round(p.x) : candidate.x,
        y: typeof p.y === 'number' && Number.isFinite(p.y) ? Math.round(p.y) : candidate.y,
        w: typeof p.w === 'number' && Number.isFinite(p.w) ? Math.round(p.w) : candidate.w,
        h: typeof p.h === 'number' && Number.isFinite(p.h) ? Math.round(p.h) : candidate.h,
      };
      const isEdgeAnchoredPatchShape =
        candidate.kind === 'shape' &&
        previewBox.w <= 220 &&
        previewBox.h <= 220 &&
        (previewBox.x <= 16 ||
          previewBox.y <= 16 ||
          previewBox.x + previewBox.w >= 1264 ||
          previewBox.y + previewBox.h >= 704);
      const isNativeChromePatchLine =
        slide.masterChrome === 'hide' &&
        (candidate.kind === 'line' || (candidate.kind === 'shape' && previewBox.h <= 8)) &&
        (previewBox.y <= 98 || previewBox.y >= 624);
      const allowCanvasBleed =
        (candidate.bleedMode !== undefined && candidate.bleedMode !== 'none') ||
        (p.bleedMode !== undefined && p.bleedMode !== 'none') ||
        isCanvasEdgeBleedStrip(previewBox) ||
        isEdgeAnchoredPatchShape ||
        isNativeChromePatchLine ||
        (candidate.kind === 'image' &&
          (isEdgeSplitOrFullBleedPhoto(candidate, slide.freeform!.elements) ||
            isCornerOrFeatheredBleedImage(previewBox, slide.freeform!.elements) ||
            (previewBox.x <= 12 && previewBox.w >= 1256) ||
            (previewBox.y <= 12 && previewBox.h >= 696)));
      const isLineEl = candidate.kind === 'line' || candidate.kind === 'connector';
      const minW = isLineEl ? 1 : 16;
      const minH = isLineEl ? 1 : 12;
      const usePhysicalBounds = allowCanvasBleed || resolvedPreserveVlmAuthored;
      const minBoundX = usePhysicalBounds ? 0 : isNativeChromeText ? 12 : safeRect.left;
      const maxBoundRight = usePhysicalBounds ? 1280 : isNativeChromeText ? 1268 : safeRect.right;
      const minBoundY = usePhysicalBounds ? 0 : isNativeChromeText ? 4 : safeRect.top;
      const maxBoundBottom = usePhysicalBounds ? 720 : isNativeChromeText ? 716 : safeRect.bottom;

      const proposedX =
        typeof p.x === 'number' && Number.isFinite(p.x)
          ? (() => {
              const rawX = clamp(Math.round(p.x), minBoundX, Math.max(minBoundX, maxBoundRight - minW));
              return isOcrHeadlineOrSubtitle && !hasTextCollisionNow
                ? clamp(rawX, originAnchor.x - 20, originAnchor.x + 20)
                : rawX;
            })()
          : candidate.x;
      const proposedY =
        typeof p.y === 'number' && Number.isFinite(p.y)
          ? (() => {
              const rawY = clamp(Math.round(p.y), minBoundY, Math.max(minBoundY, maxBoundBottom - minH));
              return isOcrHeadlineOrSubtitle && !hasTextCollisionNow
                ? clamp(rawY, originAnchor.y - 16, originAnchor.y + 16)
                : rawY;
            })()
          : candidate.y;
      const proposedW =
        typeof p.w === 'number' && Number.isFinite(p.w)
          ? clamp(Math.round(p.w), minW, Math.max(minW, maxBoundRight - proposedX))
          : candidate.w;
      const proposedH =
        typeof p.h === 'number' && Number.isFinite(p.h)
          ? clamp(Math.round(p.h), minH, Math.max(minH, maxBoundBottom - proposedY))
          : candidate.h;
      const hasGeomMutation =
        proposedX !== oldX || proposedY !== oldY || proposedW !== oldW || proposedH !== oldH;
      const rejectsDestructiveHeroGeom = (() => {
        if (!hasGeomMutation || target.kind !== 'image' || !isProtectedLargeHeroPhoto(target)) {
          return false;
        }
        const oldArea = Math.max(1, oldW * oldH);
        const newArea = Math.max(1, proposedW * proposedH);
        const shrinkFrac = (oldArea - newArea) / oldArea;
        const oldCx = oldX + oldW * 0.5;
        const oldCy = oldY + oldH * 0.5;
        const clampedCenterShiftPx = Math.hypot(
          proposedX + proposedW * 0.5 - oldCx,
          proposedY + proposedH * 0.5 - oldCy,
        );
        const rawReqX = typeof p.x === 'number' && Number.isFinite(p.x) ? p.x : oldX;
        const rawReqY = typeof p.y === 'number' && Number.isFinite(p.y) ? p.y : oldY;
        const rawReqW = typeof p.w === 'number' && Number.isFinite(p.w) ? p.w : oldW;
        const rawReqH = typeof p.h === 'number' && Number.isFinite(p.h) ? p.h : oldH;
        const rawCenterShiftPx = Math.hypot(
          rawReqX + rawReqW * 0.5 - oldCx,
          rawReqY + rawReqH * 0.5 - oldCy,
        );
        const centerShiftPx = Math.max(clampedCenterShiftPx, rawCenterShiftPx);
        return shrinkFrac > 0.3 || centerShiftPx > 120;
      })();

      if (rejectsDestructiveHeroGeom) {
        candidate.bleedMode = target.bleedMode;
        candidate.layoutRole = target.layoutRole;
        touched = candidate.zIndex !== oldZ;
        touchedNonCopy = candidate.zIndex !== oldZ;
      } else {
        if (typeof p.x === 'number' && Number.isFinite(p.x)) {
          candidate.x = proposedX;
          touched = true;
          touchedNonCopy = true;
        }
        if (typeof p.y === 'number' && Number.isFinite(p.y)) {
          candidate.y = proposedY;
          touched = true;
          touchedNonCopy = true;
        }
        if (typeof p.w === 'number' && Number.isFinite(p.w)) {
          candidate.w = proposedW;
          touched = true;
          touchedNonCopy = true;
        }
        if (typeof p.h === 'number' && Number.isFinite(p.h)) {
          candidate.h = proposedH;
          touched = true;
          touchedNonCopy = true;
        }
      }
      if (isLineEl) {
        if (
          p.lineDirection === 'horizontal' ||
          p.lineDirection === 'vertical' ||
          p.lineDirection === 'diag-down' ||
          p.lineDirection === 'diag-up'
        ) {
          candidate.lineDirection = p.lineDirection;
          touched = true;
        } else if (
          (typeof p.w === 'number' || typeof p.h === 'number') &&
          candidate.lineDirection !== 'diag-down' &&
          candidate.lineDirection !== 'diag-up'
        ) {
          candidate.lineDirection = candidate.h > candidate.w * 2 ? 'vertical' : 'horizontal';
          touched = true;
        }
      }
      if (allowCanvasBleed && candidate.kind === 'image' && !rejectsDestructiveHeroGeom) {
        const resolvedBleed = resolveElementBleedMode(candidate, slide.freeform!.elements);
        if (resolvedBleed !== 'none') {
          candidate.bleedMode = resolvedBleed;
          candidate.layoutRole = resolveImageLayoutRole(
            { ...candidate, bleedMode: resolvedBleed },
            slide.freeform!.elements,
          );
        }
      }
      // Outline-grounded OR reference-mode bounded OCR typo surgical copy repair
      // (e.g. fixing "爽抓实干" -> "真抓实干" on Track-1 `T#` or legacy `TXT_#` elements in reference reconstruction!)
      if (target.kind === 'text' && typeof p.text === 'string' && p.text.trim().length > 0) {
        const nextCopy = p.text.trim();
        const prevCopy = getElementPlainText(target).trim();
        const isPureRefReconSlide =
          (!slide.items || slide.items.length === 0) &&
          !slide.subtitle?.trim() &&
          !slide.takeaway?.trim();
        const allowedCopyEdit = isPureRefReconSlide
          ? isBoundedReferenceTypoRepair(prevCopy, nextCopy)
          : isTextGroundedInAuthoritativeSpec(nextCopy, slide, candidate, {
              ds,
              slideIndex,
              isContentSlide,
              titleEl: qaPrimaryTitle,
              subtitleEl: qaPrimarySub,
            });
        if (nextCopy !== prevCopy && allowedCopyEdit) {
          const styledText = applyReconciledTextPreservingStyle(candidate, nextCopy);
          candidate.text = styledText.text;
          candidate.paragraphs = styledText.paragraphs;
          touched = true;
          touchedOnlyCopy = true;
        }
      }
      const elementHadOverflowBeforeQa = isElOverflowingBeforeQa(target.id);
      const preQaAnchorFs = params.lockedTextFontSizes?.get(target.id) ?? oldFs;
      if (target.kind === 'text' && typeof p.fontSizePx === 'number' && Number.isFinite(p.fontSizePx)) {
        const nextFs = clamp(Math.round(p.fontSizePx), 11, 240);
        // Reject >15% font shrink OR unilateral peer-diverging shrink/upsize on non-overflowing text
        const isExcessiveNonOverflowShrink =
          !elementHadOverflowBeforeQa &&
          typeof preQaAnchorFs === 'number' &&
          preQaAnchorFs > 0 &&
          nextFs < preQaAnchorFs * 0.85;
        const breaksSiblingFs =
          !elementHadOverflowBeforeQa && breaksUniformSiblingFontSize(target, nextFs);
        if (!isExcessiveNonOverflowShrink && !breaksSiblingFs) {
          candidate.fontSizePx = nextFs;
          if (candidate.paragraphs && candidate.paragraphs.length > 0 && oldFs && oldFs > 0) {
            const ratio = nextFs / oldFs;
            candidate.paragraphs = candidate.paragraphs.map((para) => ({
              ...para,
              runs: para.runs.map((run) => ({
                ...run,
                ...(typeof run.fontSizePx === 'number'
                  ? { fontSizePx: clamp(Math.round(run.fontSizePx * ratio), 11, 240) }
                  : {}),
              })),
            }));
          }
          touched = true;
          touchedNonCopy = true;
        }
      }
      const parseQaFontWeight = (rawFw: unknown): number | undefined => {
        if (typeof rawFw === 'number' && Number.isFinite(rawFw)) {
          return clamp(Math.round(rawFw / 100) * 100, 100, 900);
        }
        if (typeof rawFw === 'string') {
          const k = rawFw.trim().toLowerCase();
          if (k === 'thin') return 100;
          if (k === 'extralight') return 200;
          if (k === 'light') return 300;
          if (k === 'normal' || k === 'regular') return 400;
          if (k === 'medium') return 500;
          if (k === 'semibold' || k === 'demibold') return 600;
          if (k === 'bold') return 700;
          if (k === 'extrabold' || k === 'ultrabold') return 800;
          if (k === 'black' || k === 'heavy') return 900;
          const n = Number(k);
          if (Number.isFinite(n) && n >= 100 && n <= 900) {
            return clamp(Math.round(n / 100) * 100, 100, 900);
          }
        }
        return undefined;
      };
      const parsedPatchWeight = parseQaFontWeight(
        (p as unknown as Record<string, unknown>).fontWeight ??
          (p as unknown as Record<string, unknown>).font_weight,
      );
      if (target.kind === 'text' && parsedPatchWeight !== undefined) {
        const nextWeight = parsedPatchWeight;
        candidate.fontWeight = nextWeight;
        candidate.bold = nextWeight >= 600;
        if (candidate.paragraphs && candidate.paragraphs.length > 0) {
          const isTieredHeadBody =
            candidate.paragraphs.length >= 2 &&
            Math.max(...candidate.paragraphs[0].runs.map((r) => r.fontSizePx ?? candidate.fontSizePx ?? 18)) >=
              Math.max(...candidate.paragraphs[1].runs.map((r) => r.fontSizePx ?? candidate.fontSizePx ?? 18)) + 4;
          candidate.paragraphs = candidate.paragraphs.map((para, pIdx) =>
            isTieredHeadBody && pIdx > 0
              ? para
              : {
                  ...para,
                  runs: para.runs.map((run) => ({ ...run, fontWeight: nextWeight, bold: nextWeight >= 600 })),
                },
          );
        }
        touched = true;
      }
      if (target.kind === 'text' && (p.align === 'left' || p.align === 'center' || p.align === 'right')) {
        candidate.align = p.align;
        if (candidate.paragraphs && candidate.paragraphs.length > 0) {
          candidate.paragraphs = candidate.paragraphs.map((para) => ({ ...para, align: p.align }));
        }
        touched = true;
      }
      if (target.kind === 'text' && typeof p.lineHeightRatio === 'number' && Number.isFinite(p.lineHeightRatio)) {
        const nextLh = clamp(Number(p.lineHeightRatio.toFixed(2)), 1.0, 2.2);
        candidate.lineHeightRatio = nextLh;
        if (candidate.paragraphs && candidate.paragraphs.length > 0) {
          candidate.paragraphs = candidate.paragraphs.map((para) => ({ ...para, lineHeightRatio: nextLh }));
        }
        touched = true;
      }
      if (target.kind === 'text' && typeof p.letterSpacingPx === 'number' && Number.isFinite(p.letterSpacingPx)) {
        const nextLs = clamp(Number(p.letterSpacingPx.toFixed(1)), 0, 24);
        candidate.letterSpacingPx = nextLs;
        if (candidate.paragraphs && candidate.paragraphs.length > 0) {
          candidate.paragraphs = candidate.paragraphs.map((para) => ({
            ...para,
            runs: para.runs.map((run) => ({ ...run, letterSpacingPx: nextLs })),
          }));
        }
        touched = true;
      }
      const isBlockedFontFamilyOverride = (curFam: string | undefined, rawNextFam: string): boolean => {
        const targetFs = oldFs ?? target.fontSizePx ?? 0;
        const plainTargetText = getElementPlainText(target).trim();
        const isStandaloneIndexNumeral = /^(?:0?[1-9]|[1-9]\d?)(?:\s*[\/\-]\s*(?:0?[1-9]|[1-9]\d?))?\.?$/.test(
          plainTargetText,
        );
        const nextIsSerif = isSerifFontFamQa(rawNextFam);
        const nextIsCalligraphy = isCalligraphyFontFamQa(rawNextFam);
        const blocksNumeralStyleOverride =
          isStandaloneIndexNumeral &&
          Boolean(slideNumeralStyle) &&
          (((slideNumeralStyle === 'sans' || slideNumeralStyle === 'tabular') && nextIsSerif) ||
            (slideNumeralStyle === 'serif' && !nextIsSerif));
        const blocksCalligraphyOrMonoStrip =
          (isCalligraphyFontFamQa(curFam) && !nextIsCalligraphy) ||
          (isMonoFontFamQa(curFam) && !isMonoFontFamQa(rawNextFam));
        const targetRole = target.textRole?.trim().toLowerCase() || '';
        const isHeadingLike =
          !isStandaloneIndexNumeral &&
          (target === qaPrimaryTitle ||
            targetRole === 'primary-title' ||
            targetFs >= 32 ||
            (isSerifFontFamQa(curFam) && !isCalligraphyFontFamQa(curFam)));
        const blocksSerifHeadingOverride =
          slideExpectsSerifHeading &&
          isHeadingLike &&
          (isBareYaHeiQa(rawNextFam) || (isSerifFontFamQa(curFam) && !nextIsSerif));
        const blocksSansDeckSerifFlip =
          nextIsSerif &&
          !nextIsCalligraphy &&
          !isSerifFontFamQa(curFam) &&
          (isHeadingLike ? slideExpectsSansHeading : slideExpectsSansBody);
        return (
          blocksSerifHeadingOverride ||
          blocksNumeralStyleOverride ||
          blocksCalligraphyOrMonoStrip ||
          blocksSansDeckSerifFlip
        );
      };
      if (target.kind === 'text' && typeof p.fontFamily === 'string' && p.fontFamily.trim().length >= 2) {
        const rawNextFam = p.fontFamily.trim().slice(0, 120);
        const curFam = target.fontFamily || target.paragraphs?.[0]?.runs?.[0]?.fontFamily;
        if (!isBlockedFontFamilyOverride(curFam, rawNextFam)) {
          const nextFam = normalizeQaDesktopFontStack(rawNextFam, ds);
          candidate.fontFamily = nextFam;
          if (candidate.paragraphs && candidate.paragraphs.length > 0) {
            const isTieredHeadBodyFam =
              candidate.paragraphs.length >= 2 &&
              Math.max(...candidate.paragraphs[0].runs.map((r) => r.fontSizePx ?? candidate.fontSizePx ?? 18)) >=
                Math.max(...candidate.paragraphs[1].runs.map((r) => r.fontSizePx ?? candidate.fontSizePx ?? 18)) + 4;
            candidate.paragraphs = candidate.paragraphs.map((para, pIdx) =>
              isTieredHeadBodyFam && pIdx > 0
                ? para
                : {
                    ...para,
                    runs: para.runs.map((run) => ({ ...run, fontFamily: nextFam })),
                  },
            );
          }
          appliedPatchFontFamily = nextFam;
          touched = true;
          touchedNonCopy = true;
        }
      }
      const normalizedColorPatch = normalizeQaHex(p.colorHex);
      if (normalizedColorPatch) {
        const nextHex = normalizedColorPatch;
        candidate.colorHex = nextHex;
        if (target.kind === 'text') {
          explicitTextColorPatchedIds.add(target.id);
        }
        if (target.kind === 'text' && candidate.paragraphs && candidate.paragraphs.length > 0) {
          const distinctRunColors = Array.from(
            new Set(
              candidate.paragraphs.flatMap((para) =>
                para.runs.map((r) => r.colorHex?.toUpperCase()).filter((c): c is string => Boolean(c)),
              ),
            ),
          );
          let maxDistQa = 0;
          for (let ci = 0; ci < distinctRunColors.length; ci++) {
            for (let cj = ci + 1; cj < distinctRunColors.length; cj++) {
              const pd = hexRgbDist(distinctRunColors[ci], distinctRunColors[cj]);
              if (pd > maxDistQa) maxDistQa = pd;
            }
          }
          if (distinctRunColors.length <= 1 || maxDistQa < 38) {
            candidate.paragraphs = candidate.paragraphs.map((para) => ({
              ...para,
              runs: para.runs.map((run) => ({ ...run, colorHex: nextHex })),
            }));
          }
        }
        touched = true;
      }
      // Surgical inline rich-text runs[] repair (e.g. red "01 " + bold "2035年远景" + regular body, or inline colored stat)
      if (target.kind === 'text' && Array.isArray(p.runs) && p.runs.length >= 1) {
        const validRuns = p.runs
          .filter((r) => r && typeof r.text === 'string' && r.text.length > 0)
          .slice(0, 12);
        if (validRuns.length >= 1) {
          const joined = validRuns.map((r) => r.text).join('');
          const curPlain = getElementPlainText(candidate);
          const normJoined = normalizeTextForMatch(joined);
          const normCur = normalizeTextForMatch(curPlain);
          if (normJoined.length > 0 && normJoined === normCur) {
            const baseFont =
              candidate.fontFamily || candidate.paragraphs?.[0]?.runs?.[0]?.fontFamily;
            const baseFs =
              candidate.fontSizePx ?? candidate.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
            const baseFw =
              candidate.fontWeight ?? (candidate.bold ? 700 : 400);
            const baseColor =
              candidate.colorHex ||
              candidate.paragraphs?.[0]?.runs?.[0]?.colorHex ||
              (ds.isDark ? '#F8FAFC' : '#181A1F');
            const existingFlatRuns: Array<{
              normStart: number;
              normEnd: number;
              run: NonNullable<FreeformElement['paragraphs']>[number]['runs'][number];
            }> = [];
            let flatCursor = 0;
            for (const ep of candidate.paragraphs || []) {
              for (const er of ep.runs || []) {
                const nLen = normalizeTextForMatch(er.text || '').length;
                existingFlatRuns.push({ normStart: flatCursor, normEnd: flatCursor + nLen, run: er });
                flatCursor += nLen;
              }
            }
            const builtParas: Array<{
              align?: 'left' | 'center' | 'right';
              lineHeightRatio?: number;
              runs: Array<{
                text: string;
                fontFamily?: string;
                fontSizePx?: number;
                fontWeight?: number;
                bold?: boolean;
                italic?: boolean;
                underline?: boolean;
                letterSpacingPx?: number;
                colorHex?: string;
              }>;
            }> = [{ align: candidate.align || 'left', lineHeightRatio: candidate.lineHeightRatio ?? 1.24, runs: [] }];
            let runNormCursor = 0;
            for (const vr of validRuns) {
              const vrRec = vr as unknown as Record<string, unknown>;
              const vrNormLen = normalizeTextForMatch(vr.text).length;
              const probePos =
                vrNormLen > 0 ? runNormCursor + Math.floor(vrNormLen * 0.5) : runNormCursor;
              const matchedExistingRun =
                existingFlatRuns.find(
                  (entry) =>
                    entry.normEnd > entry.normStart &&
                    probePos >= entry.normStart &&
                    probePos < entry.normEnd,
                )?.run || existingFlatRuns[0]?.run;
              runNormCursor += vrNormLen;
              const fallbackRunFont = matchedExistingRun?.fontFamily || baseFont;
              const rawRunFam =
                typeof vrRec.fontFamily === 'string' && vrRec.fontFamily.trim().length >= 2
                  ? vrRec.fontFamily.trim().slice(0, 120)
                  : typeof vrRec.font_family === 'string' && vrRec.font_family.trim().length >= 2
                    ? vrRec.font_family.trim().slice(0, 120)
                    : undefined;
              const rFont =
                rawRunFam && !isBlockedFontFamilyOverride(fallbackRunFont, rawRunFam)
                  ? normalizeQaDesktopFontStack(rawRunFam, ds)
                  : fallbackRunFont;
              const rColor =
                normalizeQaHex(vrRec.colorHex ?? vrRec.color_hex) ?? baseColor;
              const parsedRunFw = parseQaFontWeight(vrRec.fontWeight ?? vrRec.font_weight);
              const rFw =
                parsedRunFw !== undefined
                  ? parsedRunFw
                  : vr.bold === true
                    ? 700
                    : vr.bold === false
                      ? 400
                      : baseFw;
              const rawRunFs = vrRec.fontSizePx ?? vrRec.font_size_px;
              const hasExplicitRunFs = typeof rawRunFs === 'number' && Number.isFinite(rawRunFs);
              const fallbackRunFs = matchedExistingRun?.fontSizePx ?? baseFs;
              const candRunFs = hasExplicitRunFs
                ? clamp(Math.round(rawRunFs), 8, 240)
                : fallbackRunFs;
              const matchesExistingRunSize =
                typeof matchedExistingRun?.fontSizePx === 'number' &&
                Math.abs(matchedExistingRun.fontSizePx - candRunFs) <= 2;
              const blocksRunFsChange =
                hasExplicitRunFs &&
                !elementHadOverflowBeforeQa &&
                !matchesExistingRunSize &&
                ((typeof preQaAnchorFs === 'number' &&
                  preQaAnchorFs > 0 &&
                  candRunFs < preQaAnchorFs * 0.85) ||
                  breaksUniformSiblingFontSize(target, candRunFs));
              const rFs = blocksRunFsChange ? fallbackRunFs : candRunFs;
              const rItalic =
                typeof vrRec.italic === 'boolean'
                  ? vrRec.italic
                  : (matchedExistingRun?.italic ?? candidate.italic);
              const rUnderline =
                typeof vrRec.underline === 'boolean'
                  ? vrRec.underline
                  : (matchedExistingRun?.underline ?? candidate.underline);
              const rawRunLs = vrRec.letterSpacingPx ?? vrRec.letter_spacing_px;
              const rLetterSpacing =
                typeof rawRunLs === 'number' && Number.isFinite(rawRunLs)
                  ? clamp(Number(rawRunLs.toFixed(1)), 0, 24)
                  : (matchedExistingRun?.letterSpacingPx ?? candidate.letterSpacingPx);
              const segs = vr.text.split('\n');
              segs.forEach((seg, sIdx) => {
                if (sIdx > 0) {
                  builtParas.push({
                    align: candidate.align || 'left',
                    lineHeightRatio: candidate.lineHeightRatio ?? 1.24,
                    runs: [],
                  });
                }
                if (seg.length > 0) {
                  builtParas[builtParas.length - 1].runs.push({
                    text: seg,
                    ...(rFont ? { fontFamily: rFont } : {}),
                    fontSizePx: rFs,
                    fontWeight: rFw,
                    bold: rFw >= 600,
                    ...(rItalic !== undefined ? { italic: rItalic } : {}),
                    ...(rUnderline !== undefined ? { underline: rUnderline } : {}),
                    ...(rLetterSpacing !== undefined ? { letterSpacingPx: rLetterSpacing } : {}),
                    colorHex: rColor,
                  });
                }
              });
            }
            const nonEmptyParas = builtParas.filter((bp) => bp.runs.length > 0);
            if (nonEmptyParas.length > 0) {
              candidate.paragraphs = nonEmptyParas;
              candidate.text = joined;
              touched = true;
            }
          }
        }
      }
      if (target.kind === 'image' && (p.fit === 'cover' || p.fit === 'contain')) {
        if (candidate.fit !== p.fit) fixedImgMode = true;
        candidate.fit = p.fit;
        touched = true;
      }
      if (target.kind === 'image' && typeof p.transparentAsset === 'boolean') {
        if (Boolean(candidate.transparentAsset) !== p.transparentAsset) fixedImgMode = true;
        candidate.transparentAsset = p.transparentAsset;
        if (!p.transparentAsset && !p.fit) {
          candidate.fit = 'cover';
        }
        touched = true;
      }
      if (target.kind === 'shape') {
        const parsedShapeKind =
          typeof p.shapeKind === 'string' && ShapeKindSchema.safeParse(p.shapeKind).success
            ? p.shapeKind
            : undefined;
        if (parsedShapeKind) {
          candidate.shapeKind = parsedShapeKind;
          if (parsedShapeKind !== 'svgPath') {
            delete candidate.svgPath;
          }
          touched = true;
        }
        const rawCornerRadii = Array.isArray(p.cornerRadii) && p.cornerRadii.length === 4 ? p.cornerRadii : undefined;
        if (rawCornerRadii && rawCornerRadii.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          const maxCornerR = Math.max(4, Math.min(120, Math.round(Math.min(candidate.w, candidate.h) / 2)));
          const clampedRadii: [number, number, number, number] = [
            clamp(Math.round(rawCornerRadii[0]), 0, maxCornerR),
            clamp(Math.round(rawCornerRadii[1]), 0, maxCornerR),
            clamp(Math.round(rawCornerRadii[2]), 0, maxCornerR),
            clamp(Math.round(rawCornerRadii[3]), 0, maxCornerR),
          ];
          const minR = Math.min(...clampedRadii);
          const maxR = Math.max(...clampedRadii);
          if (maxR <= 0) {
            candidate.shapeKind = 'rect';
            candidate.radiusPx = 0;
            delete candidate.svgPath;
          } else if (maxR - minR <= 1) {
            candidate.shapeKind = 'roundRect';
            candidate.radiusPx = maxR;
            delete candidate.svgPath;
          } else {
            candidate.shapeKind = 'svgPath';
            candidate.svgPath = buildAsymmetricRoundedRectSvgPath(candidate.w, candidate.h, clampedRadii);
            candidate.radiusPx = maxR;
          }
          touched = true;
        }
        const normalizedFillHex = normalizeQaHex(p.fillHex);
        const parsedFillAlpha =
          typeof p.fillAlpha === 'number' && Number.isFinite(p.fillAlpha)
            ? clamp(Number(p.fillAlpha.toFixed(2)), 0, 1)
            : undefined;
        if (parsedFillAlpha === 0) {
          candidate.fill = { type: 'none' };
          candidate.fillAlpha = 0;
          delete candidate.gradientStops;
          touched = true;
        } else if (normalizedFillHex || (parsedFillAlpha !== undefined && parsedFillAlpha > 0)) {
          const nextFillHex =
            normalizedFillHex ||
            normalizeQaHex(candidate.fillHex) ||
            (candidate.fill?.type === 'solid' ? normalizeQaHex(candidate.fill.colorHex) : undefined) ||
            ds.palette.surface;
          const nextAlpha =
            parsedFillAlpha !== undefined
              ? parsedFillAlpha
              : candidate.fill?.type === 'solid' && typeof candidate.fill.alpha === 'number'
                ? candidate.fill.alpha
                : typeof candidate.fillAlpha === 'number' && candidate.fillAlpha > 0
                  ? candidate.fillAlpha
                  : 1;
          candidate.fillHex = nextFillHex;
          candidate.fillAlpha = nextAlpha;
          // MUST clear stale fill: { type: 'none' } (or stale gradient) and sync fill: { type: 'solid', ... }!
          candidate.fill = { type: 'solid', colorHex: nextFillHex, alpha: nextAlpha };
          delete candidate.gradientStops;
          if ((candidate.opacity ?? 1) <= 0 && p.opacity === undefined) {
            candidate.opacity = 1;
          }
          touched = true;
        }
      }
      const normalizedBorderHex = normalizeQaHex(p.borderHex);
      if (normalizedBorderHex) {
        candidate.borderHex = normalizedBorderHex;
        touched = true;
      }
      if (typeof p.radiusPx === 'number' && Number.isFinite(p.radiusPx)) {
        const maxR = Math.max(40, Math.min(120, Math.round(Math.min(candidate.w, candidate.h) / 2)));
        const nextRadius = clamp(Math.round(p.radiusPx), 0, maxR);
        candidate.radiusPx = nextRadius;
        if (target.kind === 'shape' && !p.shapeKind && !p.cornerRadii) {
          const halfMinDim = Math.min(candidate.w, candidate.h) / 2;
          if (nextRadius === 0 && (candidate.shapeKind === 'roundRect' || candidate.shapeKind === 'pill')) {
            candidate.shapeKind = 'rect';
          } else if (nextRadius > 0 && (!candidate.shapeKind || candidate.shapeKind === 'rect')) {
            candidate.shapeKind = 'roundRect';
          } else if (candidate.shapeKind === 'pill' && nextRadius > 0 && nextRadius < halfMinDim - 4) {
            candidate.shapeKind = 'roundRect';
          }
        }
        touched = true;
        touchedNonCopy = true;
      }
      if (typeof p.opacity === 'number' && Number.isFinite(p.opacity)) {
        const isCompactPill = target.kind === 'shape' && target.h <= 56 && target.w <= 360;
        const minOpacity =
          target.kind === 'shape'
            ? isCompactPill
              ? Math.min(target.opacity ?? 1, 0.5)
              : 0
            : 0.6;
        candidate.opacity = clamp(p.opacity, minOpacity, 1);
        touched = true;
      }
      if (
        (target.kind === 'shape' || target.kind === 'image' || target.kind === 'line' || target.kind === 'connector') &&
        typeof p.borderWidthPx === 'number' &&
        Number.isFinite(p.borderWidthPx)
      ) {
        const maxBw = target.kind === 'line' || target.kind === 'connector' ? 16 : 6;
        const minBw = target.kind === 'line' || target.kind === 'connector' ? 0.5 : 0;
        candidate.borderWidthPx = clamp(Number(p.borderWidthPx.toFixed(1)), minBw, maxBw);
        if (target.kind === 'image' && candidate.borderWidthPx === 0) {
          delete candidate.borderHex;
        }
        touched = true;
      }
      const normalizedBottomGlow = normalizeQaHex(p.bottomGlowHex);
      if (target.kind === 'shape' && normalizedBottomGlow) {
        candidate.bottomGlowHex = normalizedBottomGlow;
        touched = true;
      }
      if (target.kind === 'shape' && typeof p.specularHighlight === 'boolean') {
        candidate.specularHighlight = p.specularHighlight;
        touched = true;
      }
      const hasEdgeFadePatch = Boolean(target.kind === 'image' && p.edgeFade && typeof p.edgeFade === 'object');
      if (touched && FreeformElementSchema.safeParse(candidate).success) {
        const isCopyOnlyMutation =
          touchedOnlyCopy &&
          !touchedNonCopy &&
          candidate.fontSizePx === target.fontSizePx &&
          candidate.fontWeight === target.fontWeight &&
          candidate.colorHex === target.colorHex &&
          candidate.align === target.align &&
          candidate.lineHeightRatio === target.lineHeightRatio &&
          candidate.letterSpacingPx === target.letterSpacingPx &&
          candidate.fontFamily === target.fontFamily &&
          !(Array.isArray(p.runs) && p.runs.length >= 1) &&
          candidate.fillHex === target.fillHex &&
          candidate.borderHex === target.borderHex &&
          candidate.borderWidthPx === target.borderWidthPx &&
          candidate.opacity === target.opacity &&
          candidate.fit === target.fit &&
          candidate.transparentAsset === target.transparentAsset;
        const dx = candidate.x - oldX;
        const dy = candidate.y - oldY;
        const resizedOrMoved = dx !== 0 || dy !== 0 || candidate.w !== oldW || candidate.h !== oldH || candidate.zIndex !== oldZ;
        Object.assign(target, candidate);
        if (target.kind === 'text' && (dx !== 0 || dy !== 0)) {
          movedTextIds.add(target.id);
        }
        if (appliedPatchFontFamily) {
          patchedTitleFontSeeds.push({ el: target, fontFamily: appliedPatchFontFamily });
        }
        if (target.kind === 'shape' && !isScrimShape(target)) {
          mutatedShapeIds.add(target.id);
        }
        if ((dx !== 0 || dy !== 0) && enclosedChildren.length > 0) {
          const childMinX = resolvedPreserveVlmAuthored ? 0 : safeRect.left;
          const childMaxR = resolvedPreserveVlmAuthored ? 1280 : safeRect.right;
          const childMinY = resolvedPreserveVlmAuthored ? 0 : safeRect.top;
          const childMaxB = resolvedPreserveVlmAuthored ? 720 : safeRect.bottom;
          for (const ch of enclosedChildren) {
            const chPatch = patchById.get(ch.id);
            const prevCh = { x: ch.x, y: ch.y, w: ch.w, h: ch.h };
            if (dx !== 0 && typeof chPatch?.x !== 'number') {
              ch.x = clamp(Math.round(ch.x + dx), childMinX, Math.max(childMinX, childMaxR - ch.w));
            }
            if (dy !== 0 && typeof chPatch?.y !== 'number') {
              ch.y = clamp(Math.round(ch.y + dy), childMinY, Math.max(childMinY, childMaxB - ch.h));
            }
            if (ch.kind === 'image' && (ch.x !== prevCh.x || ch.y !== prevCh.y)) {
              const syncedCh = syncAttachedFeatherScrimsForImage(
                slide.freeform!.elements,
                ch,
                slide.freeform!.backgroundColor || ds.palette.bg,
                ds,
              );
              slide.freeform!.elements = syncedCh.elements;
            }
          }
        }
        if (target.kind === 'image' && (resizedOrMoved || hasEdgeFadePatch)) {
          const synced = syncAttachedFeatherScrimsForImage(
            slide.freeform!.elements,
            target,
            slide.freeform!.backgroundColor || ds.palette.bg,
            ds,
            hasEdgeFadePatch ? p.edgeFade : undefined,
          );
          slide.freeform!.elements = synced.elements;
        }
        appliedCount++;
        if (isCopyOnlyMutation) {
          copyRepairedCount++;
        } else {
          nonCopyCount++;
        }
        if (fixedImgMode) imgModeFixes++;
      } else if (hasEdgeFadePatch) {
        const synced = syncAttachedFeatherScrimsForImage(
          slide.freeform!.elements,
          target,
          slide.freeform!.backgroundColor || ds.palette.bg,
          ds,
          p.edgeFade,
        );
        slide.freeform!.elements = synced.elements;
        if (synced.changed) {
          appliedCount++;
          nonCopyCount++;
        }
      }
      }
      const peerCardSync = guardAndHarmonizeQaPeerCardHeights({
        elements: slide.freeform!.elements,
        prePatchCardBoxes,
        maxBoundBottom: resolvedPreserveVlmAuthored ? 716 : safeRect.bottom,
        mutatedShapeIds,
      });
      if (peerCardSync.propagatedIds.length > 0) {
        appliedCount += peerCardSync.propagatedIds.length;
        nonCopyCount += peerCardSync.propagatedIds.length;
      }
      reconcileDisplacedTextGroupIds(slide.freeform!.elements, movedTextIds);
      return { appliedCount, copyRepairedCount, nonCopyCount, imgModeFixes };
    };

    const stage1PatchRes = applySurgicalPatchList(stage1Patches);
    applied += stage1PatchRes.appliedCount;
    textCopyRepairedCount += stage1PatchRes.copyRepairedCount;
    nonCopyPatchCount += stage1PatchRes.nonCopyCount;
    imageModeFixCount += stage1PatchRes.imgModeFixes;

    // 1b) Propagate patched hero-title fontFamily across vertically stacked sibling title lines
    // so multi-line split hero titles (e.g. T1 + T2) NEVER end up half-sans / half-serif!
    if (patchedTitleFontSeeds.length > 0) {
      const syncedSibTitleFonts = syncStackedHeroTitleFontFamily(
        slide.freeform.elements,
        patchedTitleFontSeeds,
      );
      if (syncedSibTitleFonts > 0) {
        applied += syncedSibTitleFonts;
        nonCopyPatchCount += syncedSibTitleFonts;
      }
    }

    // 2) Stage 1 Surgical Drops (safe non-photo drops, coverage-guarded against post-patch copy + kicker & text-shielding scrims protected!)
    const isFeatherScrimShieldingText = (
      scrimEl: FreeformElement,
      allEls: FreeformElement[],
    ): boolean => {
      if (
        !scrimEl.id.startsWith('scrim_feather_') &&
        !scrimEl.id.startsWith('scrim_readability_') &&
        !scrimEl.id.startsWith('scrim_plan_')
      ) {
        return false;
      }
      // 1) Direct overlap with any text element on the slide
      if (allEls.some((t) => t.kind === 'text' && rectsOverlap(t, scrimEl))) {
        return true;
      }
      // 2) Left-side photo feather protecting left-column texts extending near/into the host photo's left edge
      //    (dropping it strips the photo from collectFeatheredLeftPhotoIds and triggers Pass 5C mass clamping!)
      if (scrimEl.id.startsWith('scrim_feather_') && scrimEl.id.endsWith('_left')) {
        const photoId =
          scrimEl.id === 'scrim_feather_located_photo_left'
            ? 'bp_located_web_photo'
            : scrimEl.id.slice('scrim_feather_'.length, -'_left'.length);
        const hostPhoto = allEls.find((e) => e.kind === 'image' && e.id === photoId);
        if (
          hostPhoto &&
          allEls.some(
            (t) =>
              t.kind === 'text' &&
              t.x < hostPhoto.x &&
              t.x + t.w > hostPhoto.x - 16 &&
              Math.min(t.y + t.h, hostPhoto.y + hostPhoto.h) > Math.max(t.y, hostPhoto.y),
          )
        ) {
          return true;
        }
      }
      return false;
    };

    let stage1DroppedCount = 0;
    if (stage1DropIds.length > 0) {
      const dropSet = new Set(stage1DropIds);
      const beforeCov = auditAuthoritativeItemsCoverage(slide.freeform.elements, slide);
      const qaDropKickerNorm = normalizeTextForMatch(slide.kicker || '');
      const qaKeepKicker = slide.masterChrome === 'hide' || params.referenceHasChrome === false;
      const qaDropTitle = findPrimaryTitleElement(slide.freeform.elements, slide.title);
      const qaDropSub = findPrimarySubtitleElement(slide.freeform.elements, slide.subtitle, qaDropTitle);
      for (let di = slide.freeform.elements.length - 1; di >= 0; di--) {
        const cand = slide.freeform.elements[di];
        if (!dropSet.has(cand.id)) continue;
        // NEVER drop a scrim_feather_* / scrim_readability_* that shields overlapping text!
        if (isFeatherScrimShieldingText(cand, slide.freeform.elements)) continue;
        // NEVER drop a backing container card shape enclosing or overlapping >= 60% of a native chart!
        if (isChartBackingContainerShape(cand, slide.freeform.elements)) continue;
        if (cand.kind === 'text') {
          if (cand === qaDropTitle || cand === qaDropSub) continue;
          if (qaKeepKicker && qaDropKickerNorm.length >= 2) {
            const cNorm = normalizeTextForMatch(getElementPlainText(cand));
            if (cNorm && (cNorm === qaDropKickerNorm || cNorm.includes(qaDropKickerNorm) || qaDropKickerNorm.includes(cNorm))) {
              continue;
            }
          }
        }
        const canDrop =
          (cand.kind === 'line' && !cand.id.startsWith('bp_frame_') && !cand.id.startsWith('bp_plan_')) ||
          cand.id.startsWith('scrim_feather_') ||
          cand.id.startsWith('bp_graphic_') ||
          (cand.kind === 'shape' && !cand.id.startsWith('bp_frame_') && !cand.id.startsWith('scrim_shield_')) ||
          (cand.kind === 'image' &&
            !cand.id.startsWith('bp_frame_') &&
            !cand.id.startsWith('bp_plan_svg_') &&
            !cand.id.startsWith('bp_vlm_panel_') &&
            !cand.id.startsWith('bp_i2i_asset_') &&
            cand.w <= 96 &&
            cand.h <= 96) ||
          cand.kind === 'text';
        if (!canDrop) continue;
        const remaining = slide.freeform.elements.filter((_, idx) => idx !== di);
        if (!remaining.some((e) => e.kind === 'text')) continue;
        if (cand.kind === 'text') {
          const afterCov = auditAuthoritativeItemsCoverage(remaining, slide);
          if (afterCov.coveredCount < beforeCov.coveredCount) continue;
          if (beforeCov.acceptable && !afterCov.acceptable) continue;
        }
        slide.freeform.elements.splice(di, 1);
        stage1DroppedCount++;
      }
    }

    // 3) Stage 1 Surgical addElements (cap raised 4->8; replaces/promotes invisible hollow ghost shapes at IoU>=0.45!)
    let addedCount = 0;
    if (rawAddElements.length > 0) {
      const normalizedAdds = normalizeAndValidateElements(
        rawAddElements,
        isContentSlide && slide.masterChrome === 'show',
      );
      for (const addEl of normalizedAdds) {
        if (addedCount >= 8) break;
        if (addEl.kind === 'text') continue; // NEVER invent ungrounded copy during Vision QA
        if (addEl.kind === 'image' && !addEl.svgMarkup) continue;
        if (addEl.kind === 'chart' && !addEl.chart) continue;
        if (addEl.kind === 'table' && !addEl.table) continue;

        const effectiveStops =
          Array.isArray(addEl.gradientStops) && addEl.gradientStops.length >= 2
            ? addEl.gradientStops
            : addEl.fill?.type === 'linear' && addEl.fill.stops.length >= 2
              ? addEl.fill.stops
              : undefined;
        const hasFadingGradient =
          Boolean(effectiveStops) &&
          Math.min(...effectiveStops!.map((st) => st.alpha ?? 1)) <= 0.35;
        const isGentleSolidWash =
          !effectiveStops &&
          typeof addEl.opacity === 'number' &&
          addEl.opacity > 0.05 &&
          addEl.opacity <= 0.42 &&
          (addEl.borderWidthPx ?? 0) <= 1 &&
          addEl.w * addEl.h <= 1280 * 720 * 0.36;
        const overlapsSlideText = slide.freeform.elements.some(
          (t) => t.kind === 'text' && rectsOverlap(t, addEl),
        );
        const overlappingPhotos = slide.freeform.elements.filter(
          (im) => im.kind === 'image' && rectsOverlap(im, addEl),
        );
        const overlapsPhotoOrBackdrop =
          Boolean(slide.freeform.backgroundDataUrl) || overlappingPhotos.length > 0;
        const solidCoversTooMuchPhoto =
          isGentleSolidWash &&
          overlappingPhotos.some((im) => {
            const ix = Math.max(0, Math.min(im.x + im.w, addEl.x + addEl.w) - Math.max(im.x, addEl.x));
            const iy = Math.max(0, Math.min(im.y + im.h, addEl.y + addEl.h) - Math.max(im.y, addEl.y));
            return (ix * iy) / Math.max(1, im.w * im.h) > 0.45;
          });
        const isSafeReadabilityScrim =
          addEl.kind === 'shape' &&
          (hasFadingGradient || (isGentleSolidWash && !solidCoversTooMuchPhoto)) &&
          overlapsSlideText &&
          overlapsPhotoOrBackdrop &&
          (addEl.h <= 420 || addEl.w <= 640);

        const addArea = addEl.w * addEl.h;
        const isGiantOpaqueSlab = addArea >= 1280 * 720 * 0.46;
        const isMidOpacityUnborderedSlab =
          !hasFadingGradient &&
          (addEl.opacity ?? 1) > 0.42 &&
          (addEl.opacity ?? 1) < 0.85 &&
          (addEl.borderWidthPx ?? 0) < 0.5 &&
          addArea >= 1280 * 720 * 0.22;
        const enclosesPhotoAsCard =
          overlappingPhotos.length > 0 &&
          overlappingPhotos.every((im) => {
            const imArea = Math.max(1, im.w * im.h);
            return (
              addArea >= imArea * 1.15 &&
              im.x >= addEl.x - 16 &&
              im.y >= addEl.y - 16 &&
              im.x + im.w <= addEl.x + addEl.w + 16 &&
              im.y + im.h <= addEl.y + addEl.h + 16
            );
          });
        const isRestorableStructuralCard =
          addEl.kind === 'shape' &&
          !isScrimShape(addEl) &&
          !isGiantOpaqueSlab &&
          !isMidOpacityUnborderedSlab &&
          !solidCoversTooMuchPhoto &&
          overlapsSlideText &&
          (!overlapsPhotoOrBackdrop ||
            enclosesPhotoAsCard ||
            ((addEl.borderWidthPx ?? 0) >= 0.5 && addArea <= 1280 * 720 * 0.42));
        if (
          addEl.kind === 'shape' &&
          !isSafeReadabilityScrim &&
          (isScrimShape(addEl) ||
            isGiantOpaqueSlab ||
            isMidOpacityUnborderedSlab ||
            (overlapsPhotoOrBackdrop &&
              !isRestorableStructuralCard &&
              !hasFadingGradient &&
              (addEl.opacity ?? 1) > 0.42 &&
              addArea >= 1280 * 720 * 0.24))
        ) {
          continue;
        }
        if (
          isSafeReadabilityScrim &&
          slide.freeform.elements.some(
            (ex) => ex.id === addEl.id || (isScrimShape(ex) && rectsIou2d(ex, addEl) >= 0.55),
          )
        ) {
          continue;
        }
        // Allow replacing/promoting invisible hollow ghost shapes (fill.type === 'none' && !borderWidthPx) at IoU >= 0.45!
        const overlappingHollowGhosts =
          !isSafeReadabilityScrim && addEl.kind === 'shape'
            ? slide.freeform.elements.filter(
                (ex) => isInvisibleHollowGhostShape(ex) && rectsIou2d(ex, addEl) >= 0.45,
              )
            : [];
        const hollowGhostIdSet = new Set(overlappingHollowGhosts.map((g) => g.id));
        if (
          !isSafeReadabilityScrim &&
          slide.freeform.elements.some(
            (ex) =>
              !hollowGhostIdSet.has(ex.id) &&
              (ex.id === addEl.id ||
                (!isScrimShape(ex) &&
                  (!isRestorableStructuralCard || ex.kind === addEl.kind) &&
                  rectsIou2d(ex, addEl) >= 0.45)),
          )
        ) {
          continue;
        }
        if (isRestorableStructuralCard && !isSafeReadabilityScrim) {
          // Ensure a restored structural card ALWAYS renders strictly BEHIND its enclosed text and photos!
          const enclosedEls = slide.freeform.elements.filter(
            (ex) => (ex.kind === 'text' || ex.kind === 'image') && rectsOverlap(ex, addEl),
          );
          const minEnclosedZ = enclosedEls.reduce((minZ, ex) => Math.min(minZ, ex.zIndex ?? 5), 6);
          const targetCardZ = Math.max(1, Math.min(addEl.zIndex ?? 2, minEnclosedZ - 1));
          addEl.zIndex = targetCardZ;
          for (const ex of enclosedEls) {
            if ((ex.zIndex ?? 1) <= targetCardZ) {
              ex.zIndex = targetCardZ + 1;
            }
          }
        }
        const hasExplicitAddBleed = Boolean(addEl.bleedMode && addEl.bleedMode !== 'none');
        const isEdgeAnchoredAccent =
          addEl.kind === 'shape' &&
          !isScrimShape(addEl) &&
          addEl.w <= 220 &&
          addEl.h <= 220 &&
          (addEl.x <= 16 || addEl.y <= 16 || addEl.x + addEl.w >= 1264 || addEl.y + addEl.h >= 704);
        const isFlushEdgeStrip = isCanvasEdgeBleedStrip(addEl);
        const isNativeChromeAddLine =
          slide.masterChrome === 'hide' &&
          (addEl.kind === 'line' || (addEl.kind === 'shape' && addEl.h <= 8)) &&
          (addEl.y <= 98 || addEl.y >= 624);
        if (isSafeReadabilityScrim) {
          addEl.x = clamp(Math.round(addEl.x), 0, Math.max(0, 1280 - addEl.w));
          addEl.y = clamp(Math.round(addEl.y), 0, Math.max(0, 720 - addEl.h));
          const maxPhotoZ = overlappingPhotos.reduce((acc, im) => Math.max(acc, im.zIndex ?? 0), 0);
          const scrimZ = Math.max(1, maxPhotoZ + 1);
          addEl.zIndex = scrimZ;
          for (const t of slide.freeform.elements) {
            if (t.kind === 'text' && (t.zIndex ?? 1) <= scrimZ && rectsOverlap(t, addEl)) {
              t.zIndex = scrimZ + 1;
            }
          }
        } else if (
          resolvedPreserveVlmAuthored ||
          hasExplicitAddBleed ||
          isEdgeAnchoredAccent ||
          isFlushEdgeStrip ||
          isNativeChromeAddLine
        ) {
          addEl.x = clamp(Math.round(addEl.x), 0, Math.max(0, 1280 - addEl.w));
          addEl.y = clamp(Math.round(addEl.y), 0, Math.max(0, 720 - addEl.h));
        } else {
          addEl.x = clamp(Math.round(addEl.x), safeRect.left, Math.max(safeRect.left, safeRect.right - addEl.w));
          addEl.y = clamp(Math.round(addEl.y), safeRect.top, Math.max(safeRect.top, safeRect.bottom - addEl.h));
        }

        // Harmful text-covering shape pre-rejection: NEVER add an opaque non-scrim shape (whether via fillHex
        // OR DSL v2 `fill`) that overlaps existing text with low contrast (<3.0) or partially overlaps a y<=110 header!
        const effectiveAddFillHex =
          addEl.fill?.type === 'none'
            ? undefined
            : addEl.fill?.type === 'solid'
              ? addEl.fill.colorHex
              : addEl.fill?.type === 'linear' && addEl.fill.stops.length > 0
                ? addEl.fill.stops[0].colorHex
                : addEl.fillHex;
        const effectiveAddAlpha =
          (addEl.opacity ?? 1) *
          (addEl.fill?.type === 'solid'
            ? (addEl.fill.alpha ?? addEl.fillAlpha ?? 1)
            : addEl.fill?.type === 'linear' && addEl.fill.stops.length > 0
              ? (addEl.fill.stops[0].alpha ?? 1)
              : (addEl.fillAlpha ?? 1));
        if (
          addEl.kind === 'shape' &&
          !isSafeReadabilityScrim &&
          effectiveAddAlpha >= 0.65 &&
          Boolean(effectiveAddFillHex)
        ) {
          const fillLum = hexRelativeLuminance(effectiveAddFillHex);
          const harmsExistingText = slide.freeform.elements.some((t) => {
            if (t.kind !== 'text' || !rectsOverlap(t, addEl)) return false;
            const ix = Math.max(0, Math.min(t.x + t.w, addEl.x + addEl.w) - Math.max(t.x, addEl.x));
            const iy = Math.max(0, Math.min(t.y + t.h, addEl.y + addEl.h) - Math.max(t.y, addEl.y));
            const encloseFrac = (ix * iy) / Math.max(1, t.w * t.h);
            if (encloseFrac < 0.75 && t.y <= 110) return true;
            const txtLum = hexRelativeLuminance(getElementEffectiveTextColorHex(t, ds));
            if (fillLum !== null && txtLum !== null) {
              const cr = (Math.max(fillLum, txtLum) + 0.05) / (Math.min(fillLum, txtLum) + 0.05);
              if (cr < 3.0) return true;
            }
            return false;
          });
          if (harmsExistingText) {
            continue;
          }
        }

        // Item 7C: Default decorative divider lines to subtle palette.border light grey & sync vertical/horizontal direction!
        if (addEl.kind === 'line') {
          if (!addEl.borderHex && !addEl.colorHex && !addEl.fillHex) {
            addEl.borderHex = ds.palette.border;
            addEl.colorHex = ds.palette.border;
          }
          if (addEl.borderWidthPx === undefined) {
            addEl.borderWidthPx = 1;
          }
          if (
            addEl.lineDirection !== 'diag-down' &&
            addEl.lineDirection !== 'diag-up' &&
            ((addEl.h > addEl.w * 2 && addEl.lineDirection === 'horizontal') ||
              (addEl.w > addEl.h * 2 && addEl.lineDirection === 'vertical') ||
              !addEl.lineDirection)
          ) {
            addEl.lineDirection = addEl.h > addEl.w * 2 ? 'vertical' : 'horizontal';
          }
        }

        if (addEl.kind === 'image' && addEl.svgMarkup && !addEl.src) {
          addEl.src = svgMarkupToDataUrl(addEl.svgMarkup);
          addEl.imageSource = 'svg';
        }

        // Replace/promote any overlapping invisible hollow ghost shape while preserving its groupId
        if (overlappingHollowGhosts.length > 0) {
          const inheritedGroup = overlappingHollowGhosts.find((g) => g.groupId)?.groupId;
          if (inheritedGroup && !addEl.groupId) {
            addEl.groupId = inheritedGroup;
          }
          slide.freeform.elements = slide.freeform.elements.filter((ex) => !hollowGhostIdSet.has(ex.id));
        }

        slide.freeform.elements.push(addEl);
        if (addEl.kind === 'shape' && !isScrimShape(addEl)) {
          mutatedShapeIds.add(addEl.id);
        }
        addedCount++;
      }
    }

    const stage1Mutated = applied > 0 || stage1DroppedCount > 0 || addedCount > 0;
    const isPureCopyTypoRepair =
      textCopyRepairedCount > 0 &&
      nonCopyPatchCount === 0 &&
      stage1DroppedCount === 0 &&
      addedCount === 0 &&
      !hasBgPatch;
    let stage1Committed = false;
    let stage1ElementsCheckpoint: FreeformElement[] = backupElements;
    let stage1BgCheckpoint = backupBg;
    let stage1Health: SlideHealthMetrics = initialBeforeHealth;
    let stage1Overflows = baselineRemainingOverflows;
    let stage1OverflowElementIds: string[] = Array.from(baselineOverflowElementIds);
    let stage1Fidelity: VisualFidelityResult | undefined;
    let stage1Shot: string | undefined;

    if (stage1Mutated) {
      const s1Val = await validateCommitStage({
        stageBaselineElements: backupElements,
        stageBaselineHealth: initialBeforeHealth,
        stageBaselineOverflows: baselineRemainingOverflows,
        stageBaselineFidelity: params.compositeFidelity,
        hasConstructiveRepair: applied > 0 || addedCount > 0,
        droppedPhotoInStage: false,
        isPureCopyTypoRepair,
        explicitTextColorPatchedIds,
        mutatedShapeIds,
        backgroundMutated: Boolean(hasBgPatch && patchedBgHex),
      });
      if (!s1Val.ok) {
        console.warn('[vision-qa:stage1-rollback]', s1Val.rollbackReason);
        slide.freeform.elements = backupElements;
        slide.freeform.backgroundColor = backupBg;
        return {
          improved: false,
          score,
          rolledBack: true,
          status: 'rolled-back',
          patchCount: applied,
          droppedCount: stage1DroppedCount,
          addedCount,
          reextractedCount: 0,
          imageModeFixCount,
          postFidelity: s1Val.postFidelity,
          diffHighlightDataUrl: diffHighlightUrl,
          rollbackReason: s1Val.rollbackReason,
          healthDelta: s1Val.healthDelta,
        };
      }
      stage1Committed = true;
      stage1ElementsCheckpoint = JSON.parse(JSON.stringify(slide.freeform.elements)) as FreeformElement[];
      stage1BgCheckpoint = slide.freeform.backgroundColor;
      stage1Health = s1Val.afterHealth;
      stage1Overflows = s1Val.afterOverflows;
      stage1OverflowElementIds = s1Val.afterOverflowElementIds;
      stage1Fidelity = s1Val.postFidelity;
      stage1Shot = s1Val.postScreenshotBase64;
    }

    // ═══════════════════════════════════════════════════════════════════════════════
    // STAGE 2 COMMIT (ISOLATED): Risky Hero-Photo Patches, Photo Drops & Targeted 2K ROI reextractAssetBox
    // If Stage 2 fails validation, ONLY Stage 2 reverts — committed Stage 1 card/pill/typography fixes SURVIVE!
    // ═══════════════════════════════════════════════════════════════════════════════
    const stage2PatchRes = applySurgicalPatchList(stage2HeroPhotoPatches);
    const stage2Applied = stage2PatchRes.appliedCount;
    const stage2ImgModeFixes = stage2PatchRes.imgModeFixes;
    // Forbid reextractAssetBox from cannibalizing an already-hydrated curated web photo when enableWebSearch !== false!
    const protectedWebPhotos =
      params.enableWebSearch !== false
        ? slide.freeform.elements.filter(
            (el) => el.kind === 'image' && el.imageSource === 'web' && Boolean(el.src),
          )
        : [];
    const effectiveReextract =
      protectedWebPhotos.length > 0
        ? rawReextract.filter((req) => {
            if (req.id && protectedWebPhotos.some((wp) => wp.id === req.id)) return false;
            return !protectedWebPhotos.some((wp) => {
              if (rectsIou2d(wp, req.box) >= 0.35) return true;
              const ix = Math.max(
                0,
                Math.min(wp.x + wp.w, req.box.x + req.box.w) - Math.max(wp.x, req.box.x),
              );
              const iy = Math.max(
                0,
                Math.min(wp.y + wp.h, req.box.y + req.box.h) - Math.max(wp.y, req.box.y),
              );
              const inter = ix * iy;
              return (
                inter > 0 &&
                inter / Math.max(1, Math.min(wp.w * wp.h, req.box.w * req.box.h)) >= 0.5
              );
            });
          })
        : rawReextract;

    let stage2DroppedCount = 0;
    let reextractedCount = 0;
    const reextractTargetIds = new Set(effectiveReextract.map((r) => r.id).filter((id): id is string => Boolean(id)));
    const protectedWebPhotoIds = new Set(protectedWebPhotos.map((wp) => wp.id));
    const standalonePhotoDrops = stage2PhotoDropIds.filter((id) => !reextractTargetIds.has(id));
    if (standalonePhotoDrops.length > 0) {
      const photoDropSet = new Set(standalonePhotoDrops);
      for (let di = slide.freeform.elements.length - 1; di >= 0; di--) {
        const cand = slide.freeform.elements[di];
        if (!photoDropSet.has(cand.id)) continue;
        if (cand.kind !== 'image' || cand.id.startsWith('bp_frame_')) continue;
        if (
          isProtectedLargeHeroPhoto(cand) ||
          protectedWebPhotoIds.has(cand.id) ||
          isBoxMaskedByPhotoMasks(cand, protectedSlotBoxes) ||
          isVlmPlannedForegroundImage(cand)
        ) {
          continue;
        }
        const droppedId = cand.id;
        slide.freeform.elements.splice(di, 1);
        // Remove orphaned paired feather scrims for the dropped photo
        const pairedToRemove = new Set(findPairedImageFeatherScrims(droppedId, slide.freeform.elements).map((s) => s.id));
        if (pairedToRemove.size > 0) {
          slide.freeform.elements = slide.freeform.elements.filter((e) => !pairedToRemove.has(e.id));
        }
        stage2DroppedCount++;
      }
    }

    if (effectiveReextract.length > 0 && canReextract) {
      try {
        const textBoxesNow = slide.freeform.elements
          .filter((e) => e.kind === 'text')
          .map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }));
        const snappedReqBoxesById = new Map<string, { x: number; y: number; w: number; h: number }>();
        try {
          const snapRes = await snapPlannedAssetBoxesViaPython({
            imageBase64: gridCellRefUrl,
            plannedAssets: effectiveReextract.map((r, idx) => ({
              id: r.id || `qa_reex_${idx + 1}`,
              kind: r.kind || 'real-photo',
              ...(r.keepSlotFrame ? { keepSlotFrame: true } : {}),
              approxBox: r.box,
            })),
            textBoxes: textBoxesNow,
          });
          (snapRes.snappedAssets || []).forEach((sa) => {
            snappedReqBoxesById.set(sa.id, { x: sa.x, y: sa.y, w: sa.w, h: sa.h });
          });
        } catch {
          // Non-fatal: keep requested box
        }

        const assetDescriptions = effectiveReextract.map((r, idx) => {
          const reqId = r.id || `qa_reex_${idx + 1}`;
          const b = snappedReqBoxesById.get(reqId) || r.box;
          return {
            id: reqId,
            kind: r.kind || 'real-photo',
            description: r.description || 'visual asset',
            x: Math.round(b.x),
            y: Math.round(b.y),
            w: Math.round(b.w),
            h: Math.round(b.h),
            ...(r.keepSlotFrame ? { keepSlotFrame: true } : {}),
          };
        });
        const regionHints = assetDescriptions.map((a) => ({ x: a.x, y: a.y, w: a.w, h: a.h }));
        const sheetRes = params.reextractAssetOverride
          ? await params.reextractAssetOverride({
              referenceImageDataUrl: gridCellRefUrl,
              assetDescriptions,
              regionHints,
            })
          : await generateBitmapAssetSheetViaI2I(
              {
                referenceImageDataUrl: gridCellRefUrl,
                deckTitle,
                slideTitle: slide.title,
                sheetKind: assetDescriptions.some((a) => a.kind === 'small-icon') ? 'small-icons' : 'illustrations',
                assetDescriptions,
                regionHints,
              },
              aiConfig,
            );
        if (sheetRes.dataUrl) {
          const plannedRegions: PlannedAssetRegionInput[] = assetDescriptions.map((a) => ({
            id: a.id,
            kind: a.kind,
            ...(a.keepSlotFrame ? { keepSlotFrame: true } : {}),
            x: a.x,
            y: a.y,
            w: a.w,
            h: a.h,
          }));
          const segMatch = await segmentAndMatchAssetSheetViaPython({
            sheetBase64: sheetRes.dataUrl,
            referenceBase64: gridCellRefUrl,
            textBoxes: textBoxesNow,
            unresolvedRegions: regionHints,
            allowSmallIcons: assetDescriptions.some((a) => a.kind === 'small-icon'),
            plannedRegions,
          });
          if (segMatch.ok && segMatch.assets.length > 0) {
            const reqKindById = new Map(assetDescriptions.map((a) => [a.id, a.kind]));
            const replaceIds = new Set(effectiveReextract.map((r) => r.id).filter((id): id is string => Boolean(id)));
            const matchedReplaceIds = new Set<string>();
            for (const asset of segMatch.assets) {
              if (asset.matchedPlanId && replaceIds.has(asset.matchedPlanId)) {
                matchedReplaceIds.add(asset.matchedPlanId);
              }
            }
            if (matchedReplaceIds.size > 0) {
              // ALWAYS purge paired scrim_feather_${oldId}_* / scrim_readability_${oldId}_* BEFORE re-placing
              // so placeExtractedSheetAssetOnSlide never creates duplicate React keys / double feather scrims!
              const pairedScrimIdsToPurge = new Set<string>();
              for (const oldId of matchedReplaceIds) {
                for (const sc of findPairedImageFeatherScrims(oldId, slide.freeform.elements)) {
                  pairedScrimIdsToPurge.add(sc.id);
                }
              }
              slide.freeform.elements = slide.freeform.elements.filter(
                (el) => !matchedReplaceIds.has(el.id) && !pairedScrimIdsToPurge.has(el.id),
              );
            }
            for (let ai = 0; ai < segMatch.assets.length; ai++) {
              const asset = segMatch.assets[ai];
              const mKind = asset.matchedPlanId ? reqKindById.get(asset.matchedPlanId) : undefined;
              const effectiveAsset: MatchedSheetBitmapAsset =
                mKind === 'real-photo' || mKind === 'scene-panel'
                  ? { ...asset, isCutout: false }
                  : asset;
              const targetId =
                asset.matchedPlanId && matchedReplaceIds.has(asset.matchedPlanId)
                  ? asset.matchedPlanId
                  : `bp_qa_reex_${roundIndex}_${ai + 1}`;
              const staleTargetScrimIds = new Set(
                findPairedImageFeatherScrims(targetId, slide.freeform.elements).map((s) => s.id),
              );
              if (staleTargetScrimIds.size > 0) {
                slide.freeform.elements = slide.freeform.elements.filter(
                  (el) => !staleTargetScrimIds.has(el.id),
                );
              }
              const placed = placeExtractedSheetAssetOnSlide({
                elements: slide.freeform.elements,
                asset: effectiveAsset,
                backgroundColor: slide.freeform.backgroundColor || ds.palette.bg,
                spec: slide,
                elementId: targetId,
                skipTextClamp: mKind === 'small-icon',
                preserveVlmAuthored: true,
              });
              slide.freeform.elements = placed.elements;
              const placedImg = slide.freeform.elements.find((e) => e.id === targetId && e.kind === 'image');
              if (placedImg) {
                slide.freeform.elements = syncAttachedFeatherScrimsForImage(
                  slide.freeform.elements,
                  placedImg,
                  slide.freeform.backgroundColor || ds.palette.bg,
                  ds,
                ).elements;
              }
              reextractedCount++;
            }
          }
        } else {
          const vStyle = slide.freeform?.vlmAudit?.visualStyle;
          const isStylized =
            vStyle === 'stylized-illustration' ||
            vStyle === 'game-ui-textured' ||
            vStyle === 'ornate-framed';
          if (isImageGenerationFailed(sheetRes) && params.enableWebSearch !== false && !isStylized) {
            const photoReqs = assetDescriptions.filter(
              (a) =>
                a.kind === 'real-photo' ||
                a.kind === 'scene-panel' ||
                (a.kind === 'illustration-cutout' && a.w >= 110 && a.h >= 110),
            );
            for (const req of photoReqs) {
            try {
              const orient: ImageOrientation =
                req.w >= req.h * 1.15 ? 'landscape' : req.h >= req.w * 1.15 ? 'portrait' : 'square';
              const qStr = req.description?.trim() || `${deckTitle} ${slide.title}`.trim();
              const webFb = params.webPhotoFallbackOverride
                ? await params.webPhotoFallbackOverride({
                    query: qStr,
                    orientation: orient,
                    box: { x: req.x, y: req.y, w: req.w, h: req.h },
                  })
                : await fetchBestWebImageForQuery(qStr, {
                    deckTitle,
                    slideTitle: slide.title,
                    orientation: orient,
                    language: params.language || 'zh-CN',
                    excludeUrls: params.usedWebImageUrls,
                    maxEdge: Math.max(1080, Math.min(1600, Math.round(Math.max(req.w, req.h) * 2.2))),
                    minEdge: 180,
                    harmonizeTheme: ds.isDark ? 'dark' : 'light',
                    surfaceHex: ds.palette.surface,
                    aiConfig,
                    enableVlmCurator: true,
                    referenceImageDataUrl: gridCellRefUrl,
                    vlmCuratorOverride: params.vlmCuratorOverride,
                  });
              if (webFb?.dataUrl) {
                const targetId = req.id || `bp_qa_recitation_fb_${roundIndex}_${reextractedCount + 1}`;
                const existingIdx = slide.freeform.elements.findIndex((el) => el.id === targetId);
                const replacementEl: FreeformElement = {
                  id: targetId,
                  name: (webFb.title || '联网实景图（RECITATION回退）').slice(0, 28),
                  kind: 'image',
                  x: req.x,
                  y: req.y,
                  w: req.w,
                  h: req.h,
                  zIndex: 0,
                  opacity: 1,
                  src: webFb.dataUrl,
                  imageSource: 'web',
                  ...(webFb.sourceUrl ? { sourceUrl: webFb.sourceUrl } : {}),
                  ...(webFb.host ? { sourceHost: webFb.host } : {}),
                  fit: 'cover',
                  radiusPx: 0,
                  transparentAsset: false,
                };
                if (existingIdx >= 0) {
                  slide.freeform.elements[existingIdx] = replacementEl;
                } else {
                  slide.freeform.elements.push(replacementEl);
                }
                slide.freeform.elements = syncAttachedFeatherScrimsForImage(
                  slide.freeform.elements,
                  replacementEl,
                  slide.freeform.backgroundColor || ds.palette.bg,
                  ds,
                ).elements;
                if (webFb.sourceUrl && params.usedWebImageUrls) params.usedWebImageUrls.add(webFb.sourceUrl);
                reextractedCount++;
              }
            } catch {
              // Non-fatal: continue to next photo request
            }
          }
          }
        }
      } catch (err) {
        console.warn('[forward-author:visual-doctor-reextract]', err instanceof Error ? err.message : err);
      }
    }

    const stage2Mutated = stage2Applied > 0 || stage2DroppedCount > 0 || reextractedCount > 0;
    if (!stage1Committed && !stage2Mutated) {
      return {
        improved: false,
        score,
        status: 'passed',
        patchCount: 0,
        droppedCount: 0,
        addedCount: 0,
        reextractedCount: 0,
        imageModeFixCount: 0,
        diffHighlightDataUrl: diffHighlightUrl,
      };
    }

    if (stage2Mutated) {
      const stage2BaselineFidelity = stage1Committed
        ? (stage1Fidelity?.compositeFidelity ?? params.compositeFidelity)
        : params.compositeFidelity;
      const s2Val = await validateCommitStage({
        stageBaselineElements: stage1Committed ? stage1ElementsCheckpoint : backupElements,
        stageBaselineHealth: stage1Committed ? stage1Health : initialBeforeHealth,
        stageBaselineOverflows: stage1Committed ? stage1Overflows : baselineRemainingOverflows,
        stageBaselineFidelity: stage2BaselineFidelity,
        hasConstructiveRepair: stage2Applied > 0 || reextractedCount > 0,
        droppedPhotoInStage: stage2DroppedCount > 0,
      });
      if (!s2Val.ok) {
        if (stage1Committed) {
          // Preserve committed Stage 1 card/pill/typography fixes; roll back ONLY risky Stage 2!
          const partialNote = `Stage2 partial rollback (Stage1 preserved): ${s2Val.rollbackReason}`;
          console.warn('[vision-qa:stage2-partial-rollback]', partialNote);
          slide.freeform.elements = stage1ElementsCheckpoint;
          slide.freeform.backgroundColor = stage1BgCheckpoint;
          return {
            improved: true,
            score,
            status: 'applied',
            patchCount: applied,
            droppedCount: stage1DroppedCount,
            addedCount,
            reextractedCount: 0,
            imageModeFixCount,
            postFidelity: stage1Fidelity,
            postScreenshotBase64: stage1Shot,
            postOverflows: stage1Overflows,
            postOverflowElementIds: stage1OverflowElementIds,
            diffHighlightDataUrl: diffHighlightUrl,
            rollbackReason: partialNote,
            healthDelta: s2Val.healthDelta,
          };
        }
        console.warn('[vision-qa:stage2-rollback]', s2Val.rollbackReason);
        slide.freeform.elements = backupElements;
        slide.freeform.backgroundColor = backupBg;
        return {
          improved: false,
          score,
          rolledBack: true,
          status: 'rolled-back',
          patchCount: stage2Applied,
          droppedCount: stage2DroppedCount,
          addedCount: 0,
          reextractedCount,
          imageModeFixCount: stage2ImgModeFixes,
          postFidelity: s2Val.postFidelity,
          diffHighlightDataUrl: diffHighlightUrl,
          rollbackReason: s2Val.rollbackReason,
          healthDelta: s2Val.healthDelta,
        };
      }
      return {
        improved: true,
        score,
        status: 'applied',
        patchCount: applied + stage2Applied,
        droppedCount: stage1DroppedCount + stage2DroppedCount,
        addedCount,
        reextractedCount,
        imageModeFixCount: imageModeFixCount + stage2ImgModeFixes,
        postFidelity: s2Val.postFidelity,
        postScreenshotBase64: s2Val.postScreenshotBase64,
        postOverflows: s2Val.afterOverflows,
        postOverflowElementIds: s2Val.afterOverflowElementIds,
        diffHighlightDataUrl: diffHighlightUrl,
        healthDelta: s2Val.healthDelta,
      };
    }

    return {
      improved: true,
      score,
      status: 'applied',
      patchCount: applied,
      droppedCount: stage1DroppedCount,
      addedCount,
      reextractedCount: 0,
      imageModeFixCount,
      postFidelity: stage1Fidelity,
      postScreenshotBase64: stage1Shot,
      postOverflows: stage1Overflows,
      postOverflowElementIds: stage1OverflowElementIds,
      diffHighlightDataUrl: diffHighlightUrl,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn('[forward-author:vision-qa]', errMsg);
    slide.freeform.elements = backupElements;
    slide.freeform.backgroundColor = backupBg;
    return {
      improved: false,
      rolledBack: true,
      status: 'failed',
      diffHighlightDataUrl: diffHighlightUrl,
      error: errMsg.slice(0, 180),
    };
  }
}

export interface VisionQaTriggerResult {
  health: SlideHealthMetrics;
  lowFidelity: boolean;
  structuralDefect: boolean;
  missingHeroAsset: boolean;
  swappedWebTextOverlap: boolean;
  triggered: boolean;
}

/**
 * Surgical Vision QA trigger gate:
 * Fires ONLY on real structural defects (penalty > 0 || remainingOverflows > 0 || invisibleLowContrastRuns > 0),
 * missing hero/planned assets, unshielded text overlapping a swapped-web foreground photo,
 * OR genuinely low fidelity (compositeFidelity < 62% || nonPhotoSsim < 0.52).
 * Clean native slides (65–80% fidelity, penalty=0) skip unnecessary Vision QA rounds completely.
 * Explicit high-target test harnesses (`targetFidelity > 95`, e.g. 98/99) preserve their explicit threshold.
 */
export function evaluateVisionQaTriggers(params: {
  slide: SlideSpec;
  fidelity: Pick<VisualFidelityResult, 'compositeFidelity' | 'nonPhotoSsim'>;
  remainingOverflows?: number;
  targetFidelity?: number;
  language?: 'zh-CN' | 'en-US';
  maskState?: {
    photoLockedMode?: FidelityReport['photoLockedMode'];
    swappedWebPhotoIds?: string[];
  };
}): VisionQaTriggerResult {
  const { slide, fidelity } = params;
  const remainingOverflows = Math.max(0, Math.round(params.remainingOverflows ?? 0));
  const currentEls = slide.freeform?.elements || [];
  const health = computeSlideStructuralHealth(currentEls, slide, {
    remainingOverflows,
    language: params.language,
    canvasBgHex: slide.freeform?.backgroundColor,
    hasFullCanvasBgImage: Boolean(slide.freeform?.backgroundDataUrl),
  });
  const structuralDefect =
    health.structuralPenalty > 0 ||
    remainingOverflows > 0 ||
    health.invisibleLowContrastRuns > 0;

  const composite = fidelity.compositeFidelity ?? 0;
  const nonPhotoSsim = fidelity.nonPhotoSsim;
  const explicitHighTarget =
    typeof params.targetFidelity === 'number' && params.targetFidelity > 95;
  const lowFidelity = explicitHighTarget
    ? composite < params.targetFidelity!
    : composite < Math.min(62, params.targetFidelity ?? 62) ||
      (typeof nonPhotoSsim === 'number' && nonPhotoSsim < 0.52);

  const plannedAssetCount = slide.freeform?.vlmAudit?.plannedAssetCount ?? 0;
  const placedForegroundAssets = currentEls.filter(
    (e) =>
      e.kind === 'image' &&
      Boolean(e.src || e.svgMarkup) &&
      !e.id.startsWith('bp_frame_') &&
      !e.id.startsWith('bp_corner_') &&
      !e.id.startsWith('bp_motif_') &&
      !e.id.startsWith('bp_plaque_finial_') &&
      e.id !== 'bp_hero_vec_scene',
  ).length;
  const effectivePlacedAssets =
    placedForegroundAssets + (isRasterDataUrl(slide.freeform?.backgroundDataUrl) ? 1 : 0);
  const missingHeroAsset =
    currentEls.some((e) => e.id === 'bp_hero_vec_scene') ||
    (plannedAssetCount > 0 && effectivePlacedAssets < plannedAssetCount) ||
    ((slide.sourceArchetype === 'hero-cover' || slide.sourceArchetype === 'fullbleed-visual') &&
      slide.freeform?.vlmAudit?.backdropMode !== 'solid' &&
      !slide.freeform?.backgroundDataUrl &&
      placedForegroundAssets === 0);

  const effectivePhotoMode =
    params.maskState?.photoLockedMode ?? slide.freeform?.fidelityReport?.photoLockedMode;
  const swappedWebPhotos =
    effectivePhotoMode === 'exact-web' || effectivePhotoMode === 'zero-crop-native'
      ? []
      : params.maskState?.swappedWebPhotoIds
        ? currentEls.filter(
            (e) => e.kind === 'image' && params.maskState!.swappedWebPhotoIds!.includes(e.id),
          )
        : effectivePhotoMode === 'swapped-web'
          ? (() => {
              const webImgs = currentEls.filter(
                (e) => isPhotographicVisualSlotEl(e) && e.imageSource === 'web',
              );
              return webImgs.length > 0 ? webImgs : currentEls.filter(isPhotographicVisualSlotEl);
            })()
          : currentEls.filter((e) => isPhotographicVisualSlotEl(e) && e.imageSource === 'web');

  let swappedWebTextOverlap = false;
  if (swappedWebPhotos.length > 0) {
    const idxById = new Map(currentEls.map((e, idx) => [e.id, idx]));
    const shieldShapes = currentEls.filter((s) => {
      if (s.kind !== 'shape') return false;
      if (isScrimShape(s)) {
        const rawStops = [
          ...(s.gradientStops || []),
          ...(s.fill?.type === 'linear' || s.fill?.type === 'radial' ? s.fill.stops : []),
        ];
        const stopAlphas = rawStops.map((st) => (typeof st.alpha === 'number' ? st.alpha : 1));
        const maxAlpha = stopAlphas.length > 0 ? Math.max(...stopAlphas) : (s.opacity ?? 1);
        return maxAlpha * (s.opacity ?? 1) >= 0.35;
      }
      const hasSolidFill =
        s.fill?.type !== 'none' && (s.fill?.type === 'solid' || Boolean(s.fillHex));
      if (!hasSolidFill) return false;
      const effAlpha =
        (s.fill?.type === 'solid' ? s.fill.alpha : undefined) ?? s.fillAlpha ?? s.opacity ?? 1;
      return effAlpha >= 0.55;
    });

    outer: for (const photo of swappedWebPhotos) {
      const pZ = photo.zIndex ?? 0;
      const pIdx = idxById.get(photo.id) ?? 0;
      for (const txt of currentEls) {
        if (txt.kind !== 'text' || !getElementPlainText(txt)) continue;
        const tZ = txt.zIndex ?? 1;
        const tIdx = idxById.get(txt.id) ?? 0;
        if (tZ < pZ || (tZ === pZ && tIdx < pIdx)) continue;
        const ix1 = Math.max(txt.x, photo.x);
        const iy1 = Math.max(txt.y, photo.y);
        const ix2 = Math.min(txt.x + txt.w, photo.x + photo.w);
        const iy2 = Math.min(txt.y + txt.h, photo.y + photo.h);
        const interArea = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
        const txtArea = Math.max(1, txt.w * txt.h);
        if (interArea < 64 || interArea / txtArea < 0.12) continue;

        const hasCuratorTextShadow =
          Boolean(txt.textShadow) ||
          Boolean(txt.paragraphs?.some((p) => p.runs.some((r) => Boolean(r.shadow))));
        if (
          hasCuratorTextShadow &&
          health.textOnPhotoCollisions === 0 &&
          health.invisibleLowContrastRuns === 0
        ) {
          continue;
        }

        const hasShieldBetween = shieldShapes.some((s) => {
          const sZ = s.zIndex ?? 0;
          const sIdx = idxById.get(s.id) ?? 0;
          const abovePhoto = sZ > pZ || (sZ === pZ && sIdx > pIdx);
          const belowText = sZ < tZ || (sZ === tZ && sIdx < tIdx);
          if (!abovePhoto || !belowText) return false;
          let effX1 = s.x;
          let effY1 = s.y;
          let effX2 = s.x + s.w;
          let effY2 = s.y + s.h;
          if (isScrimShape(s)) {
            const stops = s.fill?.type === 'linear' ? s.fill.stops : s.gradientStops;
            const fadesToClear = Boolean(
              stops && stops.length >= 2 && (stops[stops.length - 1].alpha ?? 1) <= 0.15,
            );
            if (s.id.startsWith('scrim_feather_') || fadesToClear) {
              const ang = s.fill?.type === 'linear' ? s.fill.angleDeg : s.gradientAngle;
              if (/_left$/i.test(s.id) || ang === 90) effX2 = s.x + s.w * 0.78;
              else if (/_right$/i.test(s.id) || ang === 270) effX1 = s.x + s.w * 0.22;
              else if (/_top$/i.test(s.id) || ang === 180) effY2 = s.y + s.h * 0.78;
              else if (/_bottom$/i.test(s.id) || ang === 0) effY1 = s.y + s.h * 0.22;
            }
          }
          const sx1 = Math.max(ix1, effX1);
          const sy1 = Math.max(iy1, effY1);
          const sx2 = Math.min(ix2, effX2);
          const sy2 = Math.min(iy2, effY2);
          const shieldCover = Math.max(0, sx2 - sx1) * Math.max(0, sy2 - sy1);
          if (shieldCover / interArea < 0.7) return false;
          if (isScrimShape(s)) {
            const midX = (ix1 + ix2) * 0.5;
            const midY = (iy1 + iy2) * 0.5;
            const dx = (ix2 - ix1) * 0.12;
            const dy = (iy2 - iy1) * 0.15;
            const alphas = [
              evalScrimAlphaAt(s, midX, midY),
              evalScrimAlphaAt(s, ix1 + dx, midY),
              evalScrimAlphaAt(s, ix2 - dx, midY),
              evalScrimAlphaAt(s, midX, iy1 + dy),
              evalScrimAlphaAt(s, midX, iy2 - dy),
            ];
            const minLocalAlpha = Math.min(...alphas);
            const meanLocalAlpha = alphas.reduce((acc, a) => acc + a, 0) / alphas.length;
            if (minLocalAlpha < 0.35 || meanLocalAlpha < 0.42) return false;
          }
          return true;
        });
        if (!hasShieldBetween) {
          swappedWebTextOverlap = true;
          break outer;
        }
      }
    }
  }

  return {
    health,
    lowFidelity,
    structuralDefect,
    missingHeroAsset,
    swappedWebTextOverlap,
    triggered: lowFidelity || structuralDefect || missingHeroAsset || swappedWebTextOverlap,
  };
}

export async function auditAndRefineSlideAgainstReference(params: {
  slide: SlideSpec;
  ds: DesignSystem;
  gridCellRefUrl: string;
  gridCellVlmRefUrl?: string;
  slideIndex: number;
  totalSlides: number;
  deckTitle?: string;
  assets?: DeckAssetLibrary;
  aiConfig: AiProviderConfig;
  referenceHasChrome?: boolean;
  prefetchedPrimarySourceUrl?: string;
  /** Exact set of web photo URLs actually attached to this slide's storyboard cell (Option 2 multi-photo lock). */
  prefetchedAttachedSourceUrls?: string[];
  initialScreenshotBase64?: string;
  /** Remaining overflow count from caller's initial measureAndRepairSlide (avoids redundant Chromium pass in Vision QA). */
  initialOverflows?: number;
  /** Exact element IDs with unresolved DOM overflow from caller's initial measureAndRepairSlide. */
  initialOverflowElementIds?: string[] | Set<string>;
  targetFidelity?: number;
  maxVisionQaRounds?: number;
  enableWebSearch?: boolean;
  language?: 'zh-CN' | 'en-US';
  usedWebImageUrls?: Set<string>;
  vlmCuratorOverride?: WebPhotoCuratorOverride;
  webPhotoFallbackOverride?: Parameters<typeof runForwardAestheticVisionQa>[0]['webPhotoFallbackOverride'];
  visionQaOverride?: Parameters<typeof runForwardAestheticVisionQa>[0]['visionQaOverride'];
  reextractAssetOverride?: Parameters<typeof runForwardAestheticVisionQa>[0]['reextractAssetOverride'];
}): Promise<{
  fidelityReport?: FidelityReport;
  improved: boolean;
  ranVisionQa: boolean;
  visionQaRounds?: number;
  screenshotBase64?: string;
}> {
  const {
    slide,
    ds,
    gridCellRefUrl,
    gridCellVlmRefUrl,
    slideIndex,
    totalSlides,
    deckTitle,
    assets,
    aiConfig,
    referenceHasChrome = true,
    prefetchedPrimarySourceUrl,
    prefetchedAttachedSourceUrls,
    targetFidelity = 90,
  } = params;

  if (slide.archetype !== 'freeform-canvas' || !slide.freeform || !isRasterDataUrl(gridCellRefUrl)) {
    return { improved: false, ranVisionQa: false };
  }

  let latestShot = params.initialScreenshotBase64;
  let latestOverflows =
    typeof params.initialOverflows === 'number' && Number.isFinite(params.initialOverflows)
      ? Math.max(0, Math.round(params.initialOverflows))
      : 0;
  let latestOverflowElementIds = new Set<string>(
    params.initialOverflowElementIds ? Array.from(params.initialOverflowElementIds) : [],
  );
  let hasKnownOverflowIds = params.initialOverflowElementIds !== undefined;
  if (!latestShot) {
    const firstRender = await measureAndRepairSlide(slide, ds, slideIndex, totalSlides, {
      captureScreenshot: true,
      deviceScaleFactor: 1,
      deckTitle,
      assets,
      repairFreeformOverflow: true,
    });
    latestShot = firstRender.screenshotBase64;
    latestOverflows = firstRender.audit.remainingOverflows;
    latestOverflowElementIds = new Set<string>();
    hasKnownOverflowIds = true;
    for (const w of firstRender.audit.warnings || []) {
      if (!w.resolved && w.elementId) latestOverflowElementIds.add(w.elementId);
    }
  }
  if (!latestShot) {
    return { improved: false, ranVisionQa: false };
  }

  // Build exact set of web photo URLs attached to this cell in storyboard generation
  const attachedUrlSet = new Set<string>();
  const registerAttached = (u?: string) => {
    if (!u || !u.trim()) return;
    attachedUrlSet.add(u.trim());
    attachedUrlSet.add(u.trim().split('?')[0].toLowerCase());
  };
  if (prefetchedAttachedSourceUrls && prefetchedAttachedSourceUrls.length > 0) {
    prefetchedAttachedSourceUrls.forEach(registerAttached);
  } else if (prefetchedPrimarySourceUrl) {
    registerAttached(prefetchedPrimarySourceUrl);
  }
  // Classify honestly whether photo slots were Option-2 exact-locked, swapped via web search, or synthesized zero-crop
  // STRICTLY EXCLUDE structural vector ornaments (frames, corners, clouds, finials, icons, vector maps) from photoMasks
  // so every structural design element is scored 100% pixel-strictly by nonPhotoSsim!
  let maskState = computeDynamicSlidePhotoMasks(slide, attachedUrlSet);

  let fidelity: VisualFidelityResult;
  try {
    fidelity = await computeVisualFidelityViaPython({
      referenceBase64: gridCellRefUrl,
      candidateBase64: latestShot,
      photoMasks: maskState.photoMasks,
      ...(maskState.attachedPhotoMasks.length > 0 ? { attachedPhotoMasks: maskState.attachedPhotoMasks } : {}),
      photoSwapped: maskState.photoSwapped,
    });
  } catch {
    return { improved: false, ranVisionQa: false, screenshotBase64: latestShot };
  }

  let repairRounds = 0;
  let improved = false;
  let ranVisionQa = false;

  // Compute Visual Doctor eligibility BEFORE Round 1 so disabling Vision QA (`enableVisionQa: false`
  // without `visionQaOverride`) performs strictly read-only fidelity scoring and mutates ZERO elements,
  // colors, or scrims. Circuit-breaker: never fire QA after a permanent 4xx / auth planner failure.
  const hasVision = hasUsableVisionConfig(aiConfig);
  const plannerErrText = slide.freeform?.vlmAudit?.plannerError || '';
  const plannerPermanentFailure =
    slide.freeform?.vlmAudit?.plannerStatus === 'failed' &&
    isPermanentVisionApiError(plannerErrText);
  const canRunVisualDoctor = Boolean(
    params.visionQaOverride || (aiConfig.enableVisionQa && hasVision && !plannerPermanentFailure),
  );

  // Round 1 (Deterministic Backdrop Scrim Calibration, 0 LLM calls) when Vision QA is enabled & below targetFidelity.
  // Never overwrite VLM-authored slide.backgroundColor or cardEl.fillHex via reference pixel-mean calibration.
  if (
    canRunVisualDoctor &&
    (fidelity.compositeFidelity ?? 0) < targetFidelity &&
    slide.freeform.backgroundDataUrl &&
    isRasterDataUrl(slide.freeform.backgroundDataUrl)
  ) {
    const beforeComposite = fidelity.compositeFidelity ?? 0;
    const bgBackup = slide.freeform.backgroundColor;
    const elsBackup = JSON.parse(JSON.stringify(slide.freeform.elements)) as FreeformElement[];
    const beforeCalHealth: SlideHealthMetrics = computeSlideStructuralHealth(
      slide.freeform.elements,
      slide,
      {
        remainingOverflows: latestOverflows,
        language: params.language,
        canvasBgHex: slide.freeform.backgroundColor,
        hasFullCanvasBgImage: Boolean(slide.freeform.backgroundDataUrl),
      },
    );
    let calibrated = false;
    let didCalibrateScrim = false;
    try {
      const exposedForCal = slide.freeform.elements.filter(
        (el) =>
          el.kind === 'text' &&
          Boolean(getElementPlainText(el)) &&
          !isTextCoveredByBackingCard(el, slide.freeform!.elements),
      );
      const cal = await calibrateBackdropScrimViaPython({
        referenceBase64: gridCellRefUrl,
        backdropBase64: slide.freeform.backgroundDataUrl,
        textBoxes: exposedForCal.map((t) => ({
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
        const prevScrims = slide.freeform.elements.filter((e) => e.id.startsWith('scrim_shield_'));
        const withoutScrims = slide.freeform.elements.filter((e) => !e.id.startsWith('scrim_shield_'));
        const exactScrims =
          cal.scrims && cal.scrims.length > 0
            ? cal.scrims
            : cal.hasScrim && cal.scrim
              ? [cal.scrim]
              : [];
        if (cal.hasScrim && exactScrims.length > 0) {
          const nextScrims = exactScrims.map((sc, idx) =>
            buildCalibratedScrimElement(sc, exactScrims.length > 1 ? `r1_${idx + 1}` : 'r1'),
          );
          const sigOf = (arr: FreeformElement[]) =>
            arr
              .map((s) => `${s.x},${s.y},${s.w},${s.h},${s.fill?.type || 'linear'},${s.gradientAngle ?? 0},${JSON.stringify(s.gradientStops)}`)
              .join('|');
          const dedupedPlan = pruneEclipsedPlanScrims(withoutScrims, nextScrims);
          if (sigOf(prevScrims) !== sigOf(nextScrims) || dedupedPlan.prunedCount > 0) {
            const hasZ1 = dedupedPlan.elements.some((el) => !isScrimShape(el) && (el.zIndex ?? 1) <= 1);
            const nextEls = dedupedPlan.elements.map((el) => ({
              ...el,
              ...(hasZ1 && !isScrimShape(el) ? { zIndex: (el.zIndex ?? 1) + 1 } : {}),
            }));
            nextEls.unshift(...nextScrims);
            slide.freeform.elements = nextEls;
            calibrated = true;
            didCalibrateScrim = true;
          }
        } else if (prevScrims.length > 0) {
          slide.freeform.elements = withoutScrims;
          calibrated = true;
          didCalibrateScrim = true;
        }
      }
    } catch {
      // Non-fatal: fall through to partition luminance check
    }

    if (!didCalibrateScrim) {
      const scrimEls = slide.freeform.elements.filter((e) => e.id.startsWith('scrim_shield_'));
      const contentParts = fidelity.partitions.filter((p) => p.id.startsWith('content_'));
      const overlyDarkPhoto = contentParts.some((p) => {
        const rr = parseHexRgb(p.refMeanHex);
        const cr = parseHexRgb(p.candMeanHex);
        if (!rr || !cr) return false;
        const rLum = 0.299 * rr[0] + 0.587 * rr[1] + 0.114 * rr[2];
        const cLum = 0.299 * cr[0] + 0.587 * cr[1] + 0.114 * cr[2];
        return cLum < rLum - 18;
      });
      if (scrimEls.length > 0 && overlyDarkPhoto) {
        for (const sc of scrimEls) {
          if (sc.gradientStops) {
            sc.gradientStops = sc.gradientStops.map((st) => ({
              ...st,
              alpha: typeof st.alpha === 'number' ? Number((st.alpha * 0.78).toFixed(2)) : st.alpha,
            }));
          }
          if (sc.fill && 'stops' in sc.fill && Array.isArray(sc.fill.stops)) {
            sc.fill = {
              ...sc.fill,
              stops: sc.fill.stops.map((st) => ({
                ...st,
                alpha: typeof st.alpha === 'number' ? Number((st.alpha * 0.78).toFixed(2)) : st.alpha,
              })),
            };
          }
        }
        calibrated = true;
      }
    }

    if (calibrated) {
      try {
        const calAudit = await measureAndRepairSlide(slide, ds, slideIndex, totalSlides, {
          captureScreenshot: true,
          deviceScaleFactor: 1,
          deckTitle,
          assets,
          repairFreeformOverflow: true,
        });
        const afterCalHealth: SlideHealthMetrics = computeSlideStructuralHealth(
          slide.freeform.elements,
          slide,
          {
            remainingOverflows: calAudit.audit.remainingOverflows,
            language: params.language,
            canvasBgHex: slide.freeform.backgroundColor,
            hasFullCanvasBgImage: Boolean(slide.freeform.backgroundDataUrl),
          },
        );
        const calHealthOk =
          afterCalHealth.structuralPenalty <= beforeCalHealth.structuralPenalty &&
          afterCalHealth.invisibleLowContrastRuns === 0;
        const calStrictlyFixedHealth =
          afterCalHealth.structuralPenalty < beforeCalHealth.structuralPenalty &&
          afterCalHealth.invisibleLowContrastRuns === 0;
        if (calAudit.screenshotBase64 && calAudit.audit.remainingOverflows === 0 && calHealthOk) {
          maskState = computeDynamicSlidePhotoMasks(slide, attachedUrlSet);
          const calFidelity = await computeVisualFidelityViaPython({
            referenceBase64: gridCellRefUrl,
            candidateBase64: calAudit.screenshotBase64,
            photoMasks: maskState.photoMasks,
            ...(maskState.attachedPhotoMasks.length > 0
              ? { attachedPhotoMasks: maskState.attachedPhotoMasks }
              : {}),
            photoSwapped: maskState.photoSwapped,
          });
          if (
            (calFidelity.compositeFidelity ?? 0) >= beforeComposite + 0.3 ||
            (calStrictlyFixedHealth && (calFidelity.compositeFidelity ?? 0) >= beforeComposite - 1.5)
          ) {
            fidelity = calFidelity;
            latestShot = calAudit.screenshotBase64;
            latestOverflows = calAudit.audit.remainingOverflows;
            latestOverflowElementIds = new Set(
              (calAudit.audit.warnings || [])
                .filter((w) => !w.resolved && Boolean(w.elementId))
                .map((w) => w.elementId!),
            );
            hasKnownOverflowIds = true;
            repairRounds++;
            improved = true;
          } else {
            slide.freeform.backgroundColor = bgBackup;
            slide.freeform.elements = elsBackup;
          }
        } else {
          slide.freeform.backgroundColor = bgBackup;
          slide.freeform.elements = elsBackup;
        }
      } catch {
        slide.freeform.backgroundColor = bgBackup;
        slide.freeform.elements = elsBackup;
      }
    }
  }

  // Conditional VLM Visual Diff QA (strictly max 1–2 rounds, runs ONLY when triggered by
  // low fidelity, structural health penalty, or missing hero asset, with strict structural non-regression gate!)
  const isStrictHighTargetTest = targetFidelity > 95;
  const maxQaRounds =
    params.maxVisionQaRounds !== undefined
      ? clamp(params.maxVisionQaRounds, 0, 2)
      : 2;
  let qaRoundsExecuted = 0;
  let qaAnyApplied = false;
  let totalQaPatches = 0;
  let totalQaDropped = 0;
  let totalQaAdded = 0;
  let totalQaReextracted = 0;
  let totalQaImageModeFixes = 0;
  let lastQaStatus: SlideVlmAudit['visionQaStatus'] | undefined;
  let lastQaScore: number | undefined;
  let lastQaError: string | undefined;
  let lastQaRollbackReason: string | undefined;

  const evalCurrentQaTriggers = () =>
    evaluateVisionQaTriggers({
      slide,
      fidelity,
      remainingOverflows: latestOverflows,
      targetFidelity,
      language: params.language,
      maskState,
    });

  const initialQaTriggers = evalCurrentQaTriggers();
  if (canRunVisualDoctor && maxQaRounds > 0 && initialQaTriggers.triggered) {
    ranVisionQa = true;
    const lockedTextOrigins = new Map<string, { x: number; y: number }>();
    const lockedTextFontSizes = new Map<string, number>();
    for (const el of slide.freeform?.elements || []) {
      if (el.kind === 'text') {
        lockedTextOrigins.set(el.id, { x: el.x, y: el.y });
        const initFs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx;
        if (typeof initFs === 'number' && Number.isFinite(initFs) && initFs > 0) {
          lockedTextFontSizes.set(el.id, initFs);
        }
      }
    }
    let previousRoundFeedback:
      | { roundIndex: number; rollbackReason: string; healthDelta?: string }
      | undefined;
    for (let qaRound = 1; qaRound <= maxQaRounds; qaRound++) {
      const roundTrig = qaRound === 1 ? initialQaTriggers : evalCurrentQaTriggers();
      if (!roundTrig.triggered) break;
      qaRoundsExecuted++;
      maskState = computeDynamicSlidePhotoMasks(slide, attachedUrlSet);
      const qaRes = await runForwardAestheticVisionQa({
        slide,
        ds,
        gridCellRefUrl: gridCellVlmRefUrl || gridCellRefUrl,
        scoringRefUrl: gridCellRefUrl,
        slideIndex,
        totalSlides,
        deckTitle,
        assets,
        aiConfig,
        worstRegions: fidelity.worstRegions,
        compositeFidelity: fidelity.compositeFidelity,
        targetFidelity,
        triggeredByStructuralDefect:
          roundTrig.structuralDefect || roundTrig.missingHeroAsset || roundTrig.swappedWebTextOverlap,
        referenceHasChrome,
        photoMasks: maskState.photoMasks,
        ...(maskState.attachedPhotoMasks.length > 0
          ? { attachedPhotoMasks: maskState.attachedPhotoMasks }
          : {}),
        attachedUrlSet,
        photoSwapped: maskState.photoSwapped,
        roundIndex: qaRound,
        allowReextract: qaRound === 1,
        baselineScreenshotBase64: latestShot,
        baselineOverflows: latestOverflows,
        ...(hasKnownOverflowIds || latestOverflowElementIds.size > 0
          ? { baselineOverflowElementIds: latestOverflowElementIds }
          : {}),
        ...(previousRoundFeedback ? { previousRoundFeedback } : {}),
        ...(params.enableWebSearch !== undefined ? { enableWebSearch: params.enableWebSearch } : {}),
        ...(params.language ? { language: params.language } : {}),
        ...(params.usedWebImageUrls ? { usedWebImageUrls: params.usedWebImageUrls } : {}),
        ...(params.vlmCuratorOverride ? { vlmCuratorOverride: params.vlmCuratorOverride } : {}),
        ...(params.webPhotoFallbackOverride ? { webPhotoFallbackOverride: params.webPhotoFallbackOverride } : {}),
        lockedTextOrigins,
        lockedTextFontSizes,
        visionQaOverride: params.visionQaOverride,
        reextractAssetOverride: params.reextractAssetOverride,
      });
      lastQaStatus = qaRes.status || (qaRes.improved ? 'applied' : qaRes.rolledBack ? 'rolled-back' : 'passed');
      if (typeof qaRes.score === 'number') lastQaScore = qaRes.score;
      if (qaRes.error) lastQaError = qaRes.error;
      if (qaRes.rollbackReason) {
        lastQaRollbackReason = qaRes.rollbackReason;
      } else if (qaRes.improved) {
        // Clear any prior Round-1 rollback reason once Round 2 succeeds cleanly!
        lastQaRollbackReason = undefined;
      }
      if (qaRes.improved) {
        qaAnyApplied = true;
        totalQaPatches += qaRes.patchCount || 0;
        totalQaDropped += qaRes.droppedCount || 0;
        totalQaAdded += qaRes.addedCount || 0;
        totalQaReextracted += qaRes.reextractedCount || 0;
        totalQaImageModeFixes += qaRes.imageModeFixCount || 0;
        repairRounds++;
        improved = true;
        previousRoundFeedback = qaRes.rollbackReason
          ? {
              roundIndex: qaRound,
              rollbackReason: qaRes.rollbackReason,
              healthDelta: qaRes.healthDelta,
            }
          : undefined;
        if (qaRes.postScreenshotBase64) {
          latestShot = qaRes.postScreenshotBase64;
        }
        if (typeof qaRes.postOverflows === 'number') {
          latestOverflows = qaRes.postOverflows;
          if (Array.isArray(qaRes.postOverflowElementIds)) {
            latestOverflowElementIds = new Set(qaRes.postOverflowElementIds);
            hasKnownOverflowIds = true;
          } else if (latestOverflows === 0) {
            latestOverflowElementIds = new Set();
            hasKnownOverflowIds = true;
          }
        }
        if (qaRes.postFidelity) {
          fidelity = qaRes.postFidelity;
        } else {
          try {
            const postRender = await measureAndRepairSlide(slide, ds, slideIndex, totalSlides, {
              captureScreenshot: true,
              deviceScaleFactor: 1,
              deckTitle,
              assets,
              repairFreeformOverflow: false,
            });
            latestOverflows = postRender.audit.remainingOverflows;
            latestOverflowElementIds = new Set(
              (postRender.audit.warnings || [])
                .filter((w) => !w.resolved && Boolean(w.elementId))
                .map((w) => w.elementId!),
            );
            hasKnownOverflowIds = true;
            if (postRender.screenshotBase64) {
              latestShot = postRender.screenshotBase64;
              maskState = computeDynamicSlidePhotoMasks(slide, attachedUrlSet);
              fidelity = await computeVisualFidelityViaPython({
                referenceBase64: gridCellRefUrl,
                candidateBase64: latestShot,
                photoMasks: maskState.photoMasks,
                ...(maskState.attachedPhotoMasks.length > 0
                  ? { attachedPhotoMasks: maskState.attachedPhotoMasks }
                  : {}),
                photoSwapped: maskState.photoSwapped,
              });
            }
          } catch {
            // Non-fatal: keep last valid fidelity metric
          }
        }
        // In production (targetFidelity <= 95): 1 successful QA round is sufficient — stop cleanly!
        // (Only continue to Round 2 after success in explicit strict test harnesses with targetFidelity > 95.)
        if (!isStrictHighTargetTest) {
          break;
        }
        const postTrig = evalCurrentQaTriggers();
        if ((qaRes.score ?? 9) >= 8.5 && !postTrig.triggered) {
          break;
        }
      } else if (
        qaRes.rolledBack &&
        qaRound < maxQaRounds &&
        (isStrictHighTargetTest ||
          roundTrig.structuralDefect ||
          roundTrig.missingHeroAsset ||
          roundTrig.swappedWebTextOverlap)
      ) {
        // Feedback-Driven Round 2: allow Round 2 ONLY when Round 1 rolled back on structuralDefect or missingHeroAsset
        // (never burn a 2nd round on fidelity-only rollbacks!). Pass exact rollbackReason + healthDelta to self-correct.
        previousRoundFeedback = {
          roundIndex: qaRound,
          rollbackReason: qaRes.rollbackReason || 'Round 1 failed acceptance gate',
          healthDelta: qaRes.healthDelta,
        };
        continue;
      } else {
        // Passed, failed, fidelity-only rollback, or final round rolled back -> stop surgical loop cleanly
        break;
      }
    }

    const prevVlmAudit: SlideVlmAudit = slide.freeform.vlmAudit || { plannerStatus: 'skipped' };
    const nextVlmAudit: SlideVlmAudit = {
      ...prevVlmAudit,
      visionQaStatus: qaAnyApplied
        ? 'applied'
        : lastQaStatus === 'rolled-back' || lastQaStatus === 'failed'
          ? lastQaStatus
          : repairRounds > 0
            ? 'applied'
            : lastQaStatus || 'passed',
      visionQaRounds: Math.max(qaRoundsExecuted, repairRounds),
      ...(typeof lastQaScore === 'number' ? { visionQaScore: lastQaScore } : {}),
      ...(totalQaPatches > 0 ? { visionQaPatches: totalQaPatches } : {}),
      ...(totalQaDropped > 0 ? { visionQaDropped: totalQaDropped } : {}),
      ...(totalQaAdded > 0 ? { visionQaAdded: totalQaAdded } : {}),
      ...(totalQaReextracted > 0 ? { visionQaReextracted: totalQaReextracted } : {}),
      ...(totalQaImageModeFixes > 0 ? { visionQaImageModeFixes: totalQaImageModeFixes } : {}),
      ...(lastQaRollbackReason ? { visionQaRollbackReason: lastQaRollbackReason.slice(0, 260) } : {}),
      ...(lastQaError ? { visionQaError: lastQaError } : {}),
    };
    if (!lastQaRollbackReason) {
      delete nextVlmAudit.visionQaRollbackReason;
    }
    slide.freeform.vlmAudit = nextVlmAudit;
  } else if (repairRounds > 0) {
    const prevVlmAudit: SlideVlmAudit = slide.freeform.vlmAudit || { plannerStatus: 'skipped' };
    slide.freeform.vlmAudit = {
      ...prevVlmAudit,
      visionQaStatus: 'applied',
      visionQaRounds: Math.max(prevVlmAudit.visionQaRounds ?? 0, repairRounds),
    };
  } else if (slide.freeform.vlmAudit && !slide.freeform.vlmAudit.visionQaStatus) {
    slide.freeform.vlmAudit = {
      ...slide.freeform.vlmAudit,
      visionQaStatus: 'skipped',
    };
  }

  maskState = computeDynamicSlidePhotoMasks(slide, attachedUrlSet);
  const composite =
    fidelity.compositeFidelity ??
    Math.round((fidelity.structuralSsim ?? fidelity.globalSsim) * 1000) / 10;
  const fidelityReport: FidelityReport = {
    compositeFidelity: composite,
    globalSsim: fidelity.globalSsim,
    structuralSsim: fidelity.structuralSsim ?? fidelity.globalSsim,
    ...(typeof fidelity.nonPhotoSsim === 'number' ? { nonPhotoSsim: fidelity.nonPhotoSsim } : {}),
    ...(typeof fidelity.edgeStructureScore === 'number'
      ? { edgeStructureScore: fidelity.edgeStructureScore }
      : {}),
    ...(typeof fidelity.paletteHarmonyScore === 'number'
      ? { paletteHarmonyScore: fidelity.paletteHarmonyScore }
      : {}),
    globalDeltaE: fidelity.globalDeltaE,
    passedTarget: composite >= targetFidelity,
    repairRounds,
    photoLockedMode: maskState.photoLockedMode,
  };
  slide.freeform.fidelityReport = fidelityReport;

  return {
    fidelityReport,
    improved,
    ranVisionQa,
    ...(qaRoundsExecuted > 0 ? { visionQaRounds: qaRoundsExecuted } : {}),
    screenshotBase64: latestShot,
  };
}
