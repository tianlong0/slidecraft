import type { DesignSystem, ElementBleedMode, ElementLayoutRole, FreeformElement, OutlineSlide, SlideSpec } from '@/lib/schema/slide-spec';
import type { BackdropLeaveSpaceSide, BackdropPlan, SafeZoneRect } from './types';


export function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export function isRasterDataUrl(url?: string): boolean {
  return Boolean(
    url && /^data:image\/(?:png|jpeg|jpg|webp);base64,/i.test(url.slice(0, 64).trimStart()),
  );
}

export function normalizeTextForMatch(s: string): string {
  return s
    .replace(/\s+/g, '')
    .replace(/[·•・—\-–―─━:：,，、;；.。!！?？"'“”‘’()（）【】[\]「」『』《》|｜/／]/g, '')
    .toLowerCase();
}

export function resolveSafeZoneRect(
  ds: DesignSystem,
  isContentSlide: boolean,
  referenceHasChrome = true,
): SafeZoneRect {
  if (!isContentSlide) {
    return { left: 48, top: 40, right: 1232, bottom: 704 };
  }
  if (!referenceHasChrome) {
    return { left: 48, top: 28, right: 1232, bottom: 692 };
  }
  const hdrH = ds.masterTemplate?.headerHeightPx ?? 46;
  const ftrH = ds.masterTemplate?.footerHeightPx ?? 40;
  return {
    left: 54,
    top: Math.max(56, hdrH + 12),
    right: 1226,
    bottom: Math.min(668, 720 - ftrH - 12),
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// Enhancement #4: 3–30 Slide Deck Bespoke Hero Backdrop Budget Planner
// Strictly caps bespoke-hero-bg count so long decks stay fast, cohesive, & calm
// ═══════════════════════════════════════════════════════════════════════════════

export function planStoryboardBackdropAllocation(
  slides: SlideSpec[],
  outlineSlides?: OutlineSlide[],
): Map<number, BackdropPlan> {
  const planMap = new Map<number, BackdropPlan>();
  const total = slides.length;
  const maxInteriorHeroes = total > 12 ? 3 : 2;
  const interiorCandidates: Array<{ idx: number; priority: number; side: BackdropLeaveSpaceSide; prompt: string }> = [];

  for (let i = 0; i < total; i++) {
    const s = slides[i];
    const os = outlineSlides?.[i];
    const arch = s.archetype;
    const rawPrompt = (s.visual?.prompt || os?.visualIdea || s.title).trim();

    if (arch === 'data-chart' || arch === 'comparison-matrix') {
      planMap.set(i, { mode: 'shared-content-bg' });
      continue;
    }

    if (arch === 'hero-cover') {
      planMap.set(i, {
        mode: 'bespoke-hero-bg',
        backdropPrompt: rawPrompt,
        leaveSpaceSide: 'left',
      });
      continue;
    }

    if (arch === 'closing-cta') {
      planMap.set(i, {
        mode: 'bespoke-hero-bg',
        backdropPrompt: rawPrompt,
        leaveSpaceSide: 'left',
      });
      continue;
    }

    if (arch === 'section-divider') {
      planMap.set(i, {
        mode: 'bespoke-hero-bg',
        backdropPrompt: rawPrompt,
        leaveSpaceSide: 'left',
      });
      continue;
    }

    // Default interior content slides to homologous pure content backdrop
    planMap.set(i, { mode: 'shared-content-bg' });

    // Score visual highlight candidates for limited bespoke-hero-bg slots
    let priority = 0;
    let side: BackdropLeaveSpaceSide = 'left';
    if (arch === 'fullbleed-visual') {
      priority = 100;
      side = 'left';
    } else if (arch === 'split-editorial') {
      priority = 75;
      side = 'left';
    } else if (arch === 'magazine-asymmetric') {
      priority = 72;
      side = 'right';
    } else if (arch === 'quote-spotlight') {
      priority = 65;
      side = 'center';
    }

    if (priority > 0) {
      if (os?.needsVisual || s.visual?.prompt) priority += 12;
      interiorCandidates.push({ idx: i, priority, side, prompt: rawPrompt });
    }
  }

  interiorCandidates
    .sort((a, b) => b.priority - a.priority || a.idx - b.idx)
    .slice(0, maxInteriorHeroes)
    .forEach((cand) => {
      planMap.set(cand.idx, {
        mode: 'bespoke-hero-bg',
        backdropPrompt: cand.prompt,
        leaveSpaceSide: cand.side,
      });
    });

  return planMap;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Enhancement #2: Deterministic Geometric Sanity Solver
// Clamps strictly to MasterTemplateSpec safe zone, aligns sibling card rows/gaps,
// separates overlapping cards, and preserves child-element containment!
// ═══════════════════════════════════════════════════════════════════════════════

export function isNativeFrameOrOrnament(el: FreeformElement): boolean {
  return (
    el.id.startsWith('bp_frame_') ||
    el.id.startsWith('bp_corner_') ||
    el.id.startsWith('bp_motif_') ||
    el.id.startsWith('bp_plaque_rim_') ||
    el.id.startsWith('bp_plaque_outer_rim_') ||
    el.id.startsWith('bp_plaque_finial_') ||
    el.id.startsWith('bp_seal_') ||
    el.id.startsWith('bp_hero_vec_') ||
    el.id.startsWith('bp_hero_web_') ||
    el.id.startsWith('bp_map_svg_') ||
    el.id.startsWith('bp_route_dot_') ||
    el.id.startsWith('bp_band_') ||
    el.id.startsWith('bp_plan_') ||
    el.id.startsWith('bp_offline_')
  );
}

export function isScrimShape(el: FreeformElement): boolean {
  if (el.kind !== 'shape') return false;
  if (
    el.id.startsWith('scrim_') ||
    el.id.startsWith('bg_ambient') ||
    el.id.startsWith('bg_dark') ||
    el.id.startsWith('bg_scrim') ||
    el.id.startsWith('bg_overlay') ||
    el.id.startsWith('bp_frame_') ||
    el.id.startsWith('bp_plaque_rim_') ||
    el.id.startsWith('bp_plaque_outer_rim_')
  ) {
    return true;
  }
  // NEVER classify explicit VLM card/banner containers as scrims (even large z=1 cards like parchment_sheet)
  if (el.id.startsWith('vlm_cont_card_') || el.id.startsWith('vlm_cont_banner_')) {
    return false;
  }
  // NEVER classify fully opaque solid or opaque gradient shapes (opacity >= 0.85 & min fill/stop alpha >= 0.85) as scrims
  const elemOpacity = el.opacity ?? 1;
  const minFillAlpha =
    el.fill?.type === 'none'
      ? 0
      : el.fill?.type === 'solid'
        ? el.fill.alpha ?? el.fillAlpha ?? 1
        : el.fill?.type === 'linear' || el.fill?.type === 'radial'
          ? el.fill.stops.length > 0
            ? Math.min(...el.fill.stops.map((s) => s.alpha ?? 1))
            : 1
          : el.gradientStops && el.gradientStops.length > 0
            ? Math.min(...el.gradientStops.map((s) => s.alpha ?? 1))
            : el.fillAlpha ?? 1;
  const isOpaqueFilledShape =
    el.fill?.type !== 'none' &&
    elemOpacity >= 0.85 &&
    minFillAlpha >= 0.85 &&
    Boolean(el.fillHex || el.fill || el.gradientFrom);
  if (isOpaqueFilledShape) {
    return false;
  }
  return (
    (el.w >= 1120 && el.h >= 480 && (el.zIndex ?? 1) <= 1) ||
    (el.w * el.h >= 1280 * 720 * 0.4 && (el.zIndex ?? 1) <= 1)
  );
}

export function isCardShape(el: FreeformElement): boolean {
  return (
    el.kind === 'shape' &&
    !isScrimShape(el) &&
    !isNativeFrameOrOrnament(el) &&
    el.name !== '蓝图内嵌形状' &&
    el.w >= 140 &&
    el.h >= 68 &&
    el.w <= 1180 &&
    el.h <= 580
  );
}

/**
 * Explicit canvas-edge bleed contract resolver (Single Source of Truth).
 * Honors declared `el.bleedMode` first, then strictly detects:
 * - Flush canvas-edge decorative strips/bars (shapes/lines touching top/bottom/left/right canvas edges)
 * - Genuine edge-to-edge full-bleed vertical split panels & top/bottom panoramic banners
 * - Corner / partial-height edge-bleed hero photos (`touches >= 2 canvas edges` or paired with active `scrim_feather_*`)
 * NEVER misclassifies interior framed photos (`bp_panel_1/2/3`) as full-bleed split panels!
 */
export function resolveElementBleedMode(
  el: Pick<FreeformElement, 'kind' | 'x' | 'y' | 'w' | 'h' | 'bleedMode'> & {
    id?: string;
    transparentAsset?: boolean;
  },
  allElements?: ReadonlyArray<Pick<FreeformElement, 'id' | 'kind' | 'x' | 'y' | 'w' | 'h'>>,
): ElementBleedMode {
  if (el.bleedMode) return el.bleedMode;
  const touchesLeft = el.x <= 12;
  const touchesRight = el.x + el.w >= 1268;
  const touchesTop = el.y <= 12;
  const touchesBottom = el.y + el.h >= 708;

  if (el.kind === 'shape' || el.kind === 'line') {
    if (el.h <= 32 && el.w >= 24 && touchesTop) return 'full-top';
    if (el.h <= 32 && el.w >= 24 && touchesBottom) return 'full-bottom';
    if (el.w <= 32 && el.h >= 24 && touchesLeft) return 'full-left';
    if (el.w <= 32 && el.h >= 24 && touchesRight) return 'full-right';
    return 'none';
  }

  if (el.kind !== 'image' || el.transparentAsset) return 'none';
  if (touchesLeft && touchesRight && touchesTop && touchesBottom) return 'full-canvas';
  if (touchesLeft && touchesRight && touchesTop && el.h >= 160) return 'full-top';
  if (touchesLeft && touchesRight && touchesBottom && el.h >= 160) return 'full-bottom';
  if (touchesLeft && el.w >= 300 && (el.h >= 540 || (touchesTop && touchesBottom))) return 'full-left';
  if (touchesRight && el.w >= 300 && (el.h >= 540 || (touchesTop && touchesBottom))) return 'full-right';

  // Corner / partial-height edge-bleed hero photos (e.g. top-right aerial hero touching top + right)
  const edgeTouchCount =
    (touchesLeft ? 1 : 0) + (touchesRight ? 1 : 0) + (touchesTop ? 1 : 0) + (touchesBottom ? 1 : 0);
  if (edgeTouchCount >= 2 && el.w >= 260 && el.h >= 160) {
    if (touchesLeft && touchesRight) {
      if (touchesTop) return 'full-top';
      if (touchesBottom) return 'full-bottom';
      // Mid-band horizontal strip (`y > 24 && bottom < 680`, or touching neither top nor bottom):
      // NEVER misclassify as `'full-bottom'` (prevents spurious top-edge auto-feathering).
      return 'none';
    }
    if (touchesRight) return 'full-right';
    if (touchesLeft) return 'full-left';
    if (touchesTop) return 'full-top';
    if (touchesBottom) return 'full-bottom';
  }

  // Partial-height split-hero photo paired with an active `scrim_feather_<id>_*`
  const hasActiveFeather = Boolean(
    el.id &&
      allElements?.some(
        (other) =>
          other.kind === 'shape' &&
          (other.id.startsWith(`scrim_feather_${el.id}_`) ||
            (el.id === 'bp_located_web_photo' && other.id.startsWith('scrim_feather_located_photo_'))),
      ),
  );
  if (hasActiveFeather && el.w >= 260 && el.h >= 160) {
    if (touchesLeft && touchesRight) {
      if (touchesTop) return 'full-top';
      if (touchesBottom) return 'full-bottom';
      return 'none';
    }
    if (touchesRight || el.x + el.w >= 1200) return 'full-right';
    if (touchesLeft || el.x <= 80) return 'full-left';
    if (touchesTop || el.y <= 64) return 'full-top';
    if (touchesBottom || el.y + el.h >= 656) return 'full-bottom';
  }

  return 'none';
}

export function resolveImageLayoutRole(
  el: Pick<FreeformElement, 'kind' | 'x' | 'y' | 'w' | 'h' | 'layoutRole' | 'bleedMode' | 'transparentAsset'> & {
    id?: string;
  },
  allElements?: ReadonlyArray<Pick<FreeformElement, 'id' | 'kind' | 'x' | 'y' | 'w' | 'h'>>,
): ElementLayoutRole {
  if (el.layoutRole) return el.layoutRole;
  if (el.transparentAsset) return 'cutout-asset';
  const bleed = resolveElementBleedMode(el, allElements);
  if (bleed === 'full-top' || bleed === 'full-bottom' || bleed === 'full-canvas') {
    return 'fullbleed-banner';
  }
  if (bleed === 'full-left' || bleed === 'full-right') {
    return 'split-panel';
  }
  return 'framed-photo';
}

/** True ONLY for genuine edge-bleeding split panels or top/bottom/full-canvas panoramic banners (sharp corners by default). */
export function isEdgeSplitOrFullBleedPhoto(
  el: FreeformElement,
  allElements?: ReadonlyArray<FreeformElement>,
): boolean {
  if (el.kind !== 'image') return false;
  if (el.layoutRole === 'fullbleed-banner' || el.layoutRole === 'split-panel') return true;
  if (el.layoutRole === 'framed-photo' || el.layoutRole === 'cutout-asset') return false;
  return resolveElementBleedMode(el, allElements) !== 'none';
}

/**
 * Elements exempt from `safeRect` margin clamping in deterministic layout passes:
 * - Native frames/ornaments
 * - ALL explicit full-bleed banners, edge split panels, and flush canvas-edge decorative strips/bars
 * - Exact CV/ONNX/VLM/I2I blueprint image panels & blueprint divider lines
 */
export function isBlueprintSplitPanelImage(
  el: FreeformElement,
  allElements?: ReadonlyArray<FreeformElement>,
): boolean {
  return (
    isNativeFrameOrOrnament(el) ||
    isEdgeSplitOrFullBleedPhoto(el, allElements) ||
    ((el.kind === 'shape' || el.kind === 'line') && resolveElementBleedMode(el, allElements) !== 'none') ||
    (el.kind === 'image' &&
      (el.id.startsWith('bp_panel') ||
        el.id.startsWith('bp_vlm_panel_') ||
        el.id.startsWith('bp_i2i_asset_') ||
        el.id.startsWith('bp_collage') ||
        el.id.startsWith('bp_soft_photo') ||
        el.id.startsWith('bp_soft_blend') ||
        el.id.startsWith('bp_located_web_photo'))) ||
    (el.kind === 'line' && el.id.startsWith('bp_line_'))
  );
}

export function isContainerBarrierShape(el: FreeformElement): boolean {
  return (
    el.kind === 'shape' &&
    !isScrimShape(el) &&
    !isNativeFrameOrOrnament(el) &&
    el.name !== '蓝图内嵌形状' &&
    el.w >= 120 &&
    el.h >= 28 &&
    el.w <= 1180 &&
    el.h <= 580
  );
}

export function hexRgbTriplet(hex?: string): [number, number, number] | null {
  if (!hex) return null;
  const clean = hex.trim().replace(/^#/, '');
  const full =
    clean.length === 3
      ? clean.split('').map((c) => c + c).join('')
      : clean.length === 6
        ? clean
        : null;
  if (!full || !/^[0-9A-Fa-f]{6}$/.test(full)) return null;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

export function hexRgbDist(aHex?: string, bHex?: string): number {
  const a = hexRgbTriplet(aHex);
  const b = hexRgbTriplet(bHex);
  if (!a || !b) return 999;
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function getEnclosedChildren(
  card: FreeformElement,
  allElements: FreeformElement[],
  indexByEl: Map<FreeformElement, number>,
): FreeformElement[] {
  const cz = card.zIndex ?? 1;
  const cardIdx = indexByEl.get(card) ?? -1;
  return allElements.filter((el) => {
    if (el === card || isScrimShape(el)) return false;
    const ez = el.zIndex ?? 1;
    const elIdx = indexByEl.get(el) ?? -1;
    // Allow strictly higher zIndex OR same-z non-card elements rendered after the card in DOM order
    if (ez < cz) return false;
    if (ez === cz && (elIdx <= cardIdx || isCardShape(el))) return false;
    // Do not drag another large sibling card as a child
    if (isCardShape(el) && el.w >= card.w * 0.65 && el.h >= card.h * 0.65) return false;
    const cx = el.x + el.w / 2;
    const cy = el.y + el.h / 2;
    const centerInside =
      cx >= card.x - 4 &&
      cx <= card.x + card.w + 4 &&
      cy >= card.y - 4 &&
      cy <= card.y + card.h + 4;
    if (!centerInside) return false;
    // An ungrouped image straddling a smaller/partial decorative backdrop panel (e.g. a corner accent
    // panel added behind a larger overlapping hero photo) is NOT an enclosed child of that shape:
    // require genuine geometric enclosure (>=75% area inside card and not larger than card).
    if (el.kind === 'image' && !(card.groupId && el.groupId === card.groupId)) {
      if (el.w > card.w + 16 || el.h > card.h + 16) return false;
      const ix = Math.max(0, Math.min(el.x + el.w, card.x + card.w) - Math.max(el.x, card.x));
      const iy = Math.max(0, Math.min(el.y + el.h, card.y + card.h) - Math.max(el.y, card.y));
      const overlapFrac = (ix * iy) / Math.max(1, el.w * el.h);
      if (overlapFrac < 0.75) return false;
    }
    return true;
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// Enhancement #1: Post-Assembly Contrast Scrim Shield
// Protects exposed text elements from bright or high-texture hero backdrop regions
// ═══════════════════════════════════════════════════════════════════════════════

export function getElementPlainText(el: FreeformElement): string {
  if (el.text?.trim()) return el.text.trim();
  if (el.paragraphs && el.paragraphs.length > 0) {
    return el.paragraphs
      .map((p) => p.runs.map((r) => r.text).join(''))
      .join('\n')
      .trim();
  }
  return '';
}

export function getElementEffectiveTextColorHex(el: FreeformElement, ds: DesignSystem): string {
  if (el.colorHex && /^#[0-9A-Fa-f]{6}$/.test(el.colorHex)) return el.colorHex;
  if (el.paragraphs) {
    for (const p of el.paragraphs) {
      for (const r of p.runs) {
        if (!r.text.trim()) continue;
        if (r.colorHex && /^#[0-9A-Fa-f]{6}$/.test(r.colorHex)) return r.colorHex;
        const g0 = r.gradient?.stops?.[0]?.colorHex;
        if (g0 && /^#[0-9A-Fa-f]{6}$/.test(g0)) return g0;
      }
    }
  }
  return ds.palette.textPrimary;
}

export function rectsOverlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function rectsIou2d(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  if (inter <= 0) return 0;
  const union = Math.max(1, a.w * a.h + b.w * b.h - inter);
  return inter / union;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Reference-located web photo placement
// The storyboard generator receives the prefetched web photo and re-composes it into the slide (mask on the right
// half, books inside a rounded panel, sticker in a corner...). Stretching that photo full-bleed + center-cover
// (the old fallback whenever pixel-NCC failed on a re-graded photo) moved the subject to the middle and buried
// light slides under a dark photo. Locate the photo with SIFT/RANSAC instead and place the ORIGINAL web photo as an
// editable picture exactly where (and as cropped as) the reference shows it, with native gradient feathers.
// ═══════════════════════════════════════════════════════════════════════════════

export const hexLuma = (hex?: string | null): number => {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return -1;
  const n = parseInt(m[1], 16);
  return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
};

export function parseHexRgb(hex?: string): [number, number, number] | null {
  if (!hex || !/^#[0-9A-Fa-f]{6}$/.test(hex.trim())) return null;
  const h = hex.trim().slice(1);
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}
