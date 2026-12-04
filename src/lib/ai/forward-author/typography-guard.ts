import type { DesignSystem, FreeformElement, SlideSpec } from '@/lib/schema/slide-spec';
import type { PlannedSiblingGroup, VisualSlidePlan } from '@/lib/ai/visual-planner';
import type { LayoutSanityReport, SafeZoneRect } from './types';
import { computeFeatherScrimBox } from './backdrop-scrim';
import { clamp, getElementPlainText, getEnclosedChildren, hexLuma, hexRgbDist, isBlueprintSplitPanelImage, isCardShape, isContainerBarrierShape, isScrimShape } from './layout-contract';

export function measureTightExplicitLinePx(line: string, fontSizePx: number, letterSpacingPx = 0): number {
  let w = 0;
  for (const ch of line) {
    if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef—–]/.test(ch)) {
      w += fontSizePx * 1.03;
    } else if (/[\u201c\u201d\u2018\u2019\u2026\u00b7]/.test(ch)) {
      w += fontSizePx * 0.82;
    } else if (/\s/.test(ch)) {
      w += fontSizePx * 0.25;
    } else if (/[ilIjtfr1.,;:'"!|()]/.test(ch)) {
      w += fontSizePx * 0.30;
    } else if (/[A-ZMW@#%&]/.test(ch)) {
      w += fontSizePx * 0.62;
    } else {
      w += fontSizePx * 0.48;
    }
  }
  if (line.length > 1) {
    w += Math.max(0, letterSpacingPx) * (line.length - 1);
  }
  return w;
}

export interface LayoutSanityOptions {
  safeRect: SafeZoneRect;
  minCardGapPx?: number;
  featheredLeftPhotoIds?: Set<string>;
  /** When true (slide owns native header/footer chrome with masterChrome='hide'), preserve top/bottom chrome anchors within canvas margins. */
  preserveNativeChrome?: boolean;
  /** When true (or auto-detected from VLM-authored elements), enforce physical canvas bounds [0..1280, 0..720], protect flush/grouped shapes, and skip pre-Chromium heuristic font shrinking. */
  preserveVlmAuthored?: boolean;
  /** Optional VLM layoutPattern (e.g. 'bento-grid', 'horizontal-timeline', 'split-hero') to protect intentional asymmetric layouts from row-equalization heuristics. */
  layoutPattern?: string;
  /** Optional slide canvas background hex used by Pass 4 to recognize canvas-matched borderless partial cover panels. */
  canvasBgHex?: string;
}

const ASYM_ROUNDED_RECT_PATH_RE =
  /^M\s+([\d.]+)\s+0\s+L\s+([\d.]+)\s+0(?:\s+A\s+([\d.]+)\s+([\d.]+)\s+0\s+0\s+1\s+100\s+([\d.]+))?\s+L\s+100\s+([\d.]+)(?:\s+A\s+([\d.]+)\s+([\d.]+)\s+0\s+0\s+1\s+([\d.]+)\s+100)?\s+L\s+([\d.]+)\s+100(?:\s+A\s+([\d.]+)\s+([\d.]+)\s+0\s+0\s+1\s+0\s+([\d.]+))?\s+L\s+0\s+([\d.]+)(?:\s+A\s+([\d.]+)\s+([\d.]+)\s+0\s+0\s+1\s+([\d.]+)\s+0)?\s+Z$/i;

function buildNormalizedAsymmetricRoundedRectPath(
  w: number,
  h: number,
  radii: [number, number, number, number],
): string {
  const safeW = Math.max(4, w);
  const safeH = Math.max(4, h);
  let [tl, tr, br, bl] = radii.map((r) => Math.max(0, Math.min(Number(r) || 0, safeW / 2, safeH / 2)));
  const topSum = tl + tr;
  if (topSum > safeW) {
    const s = safeW / topSum;
    tl *= s;
    tr *= s;
  }
  const botSum = bl + br;
  if (botSum > safeW) {
    const s = safeW / botSum;
    bl *= s;
    br *= s;
  }
  const leftSum = tl + bl;
  if (leftSum > safeH) {
    const s = safeH / leftSum;
    tl *= s;
    bl *= s;
  }
  const rightSum = tr + br;
  if (rightSum > safeH) {
    const s = safeH / rightSum;
    tr *= s;
    br *= s;
  }
  const fmt = (n: number) => Number(n.toFixed(2));
  const rxTL = fmt((tl / safeW) * 100);
  const ryTL = fmt((tl / safeH) * 100);
  const rxTR = fmt((tr / safeW) * 100);
  const ryTR = fmt((tr / safeH) * 100);
  const rxBR = fmt((br / safeW) * 100);
  const ryBR = fmt((br / safeH) * 100);
  const rxBL = fmt((bl / safeW) * 100);
  const ryBL = fmt((bl / safeH) * 100);

  const parts: string[] = [`M ${rxTL} 0`, `L ${fmt(100 - rxTR)} 0`];
  if (rxTR > 0.1 && ryTR > 0.1) parts.push(`A ${rxTR} ${ryTR} 0 0 1 100 ${ryTR}`);
  parts.push(`L 100 ${fmt(100 - ryBR)}`);
  if (rxBR > 0.1 && ryBR > 0.1) parts.push(`A ${rxBR} ${ryBR} 0 0 1 ${fmt(100 - rxBR)} 100`);
  parts.push(`L ${rxBL} 100`);
  if (rxBL > 0.1 && ryBL > 0.1) parts.push(`A ${rxBL} ${ryBL} 0 0 1 0 ${fmt(100 - ryBL)}`);
  parts.push(`L 0 ${ryTL}`);
  if (rxTL > 0.1 && ryTL > 0.1) parts.push(`A ${rxTL} ${ryTL} 0 0 1 ${rxTL} 0`);
  parts.push('Z');
  return parts.join(' ');
}

/**
 * Rebuilds a normalized `0..100` asymmetric rounded-rect `svgPath` whenever a shape's `(w, h)` changes,
 * keeping pixel corner radii crisp instead of stretching elliptical arcs along the resized axis.
 * Leaves non-rounded-rect custom vector `svgPath` strings untouched.
 */
export function rebuildAsymmetricSvgPathForElement(
  el: FreeformElement,
  prevW: number,
  prevH: number,
): boolean {
  if (el.kind !== 'shape' || el.shapeKind !== 'svgPath') return false;
  if (Math.abs(el.w - prevW) < 0.5 && Math.abs(el.h - prevH) < 0.5) return false;

  const explicitRadii = (el as FreeformElement & { cornerRadii?: [number, number, number, number] }).cornerRadii;
  if (
    Array.isArray(explicitRadii) &&
    explicitRadii.length === 4 &&
    explicitRadii.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    el.svgPath = buildNormalizedAsymmetricRoundedRectPath(el.w, el.h, explicitRadii);
    return true;
  }

  if (!el.svgPath) return false;
  const m = el.svgPath.trim().match(ASYM_ROUNDED_RECT_PATH_RE);
  if (!m) return false;
  const safePrevW = Math.max(4, prevW);
  const safePrevH = Math.max(4, prevH);
  const tr = m[3] && m[4] ? ((parseFloat(m[3]) / 100) * safePrevW + (parseFloat(m[4]) / 100) * safePrevH) / 2 : 0;
  const br = m[7] && m[8] ? ((parseFloat(m[7]) / 100) * safePrevW + (parseFloat(m[8]) / 100) * safePrevH) / 2 : 0;
  const bl = m[11] && m[12] ? ((parseFloat(m[11]) / 100) * safePrevW + (parseFloat(m[12]) / 100) * safePrevH) / 2 : 0;
  const tl = m[15] && m[16] ? ((parseFloat(m[15]) / 100) * safePrevW + (parseFloat(m[16]) / 100) * safePrevH) / 2 : 0;
  el.svgPath = buildNormalizedAsymmetricRoundedRectPath(el.w, el.h, [tl, tr, br, bl]);
  return true;
}

function isLeftCoveringScrimShape(s: FreeformElement, img: FreeformElement): boolean {
  if (/_(?:bottom|bot|top|right)$/i.test(s.id)) return false;
  const stops =
    s.fill?.type === 'linear' && s.fill.stops.length >= 2
      ? s.fill.stops
      : s.gradientStops && s.gradientStops.length >= 2
        ? s.gradientStops
        : undefined;
  const isUniformFullScrim = Boolean(
    stops && stops.length >= 2 && stops.every((st) => (st.alpha ?? 1) >= 0.3),
  );
  if (!isUniformFullScrim) {
    const ang = s.fill?.type === 'linear' ? s.fill.angleDeg : s.gradientAngle;
    if (typeof ang === 'number' && Number.isFinite(ang)) {
      const normAng = ((ang % 360) + 360) % 360;
      if (normAng < 45 || normAng > 135) return false;
    }
  }
  return (
    s.x <= img.x + 80 &&
    s.x + s.w >= img.x + 24 &&
    Math.min(s.y + s.h, img.y + img.h) - Math.max(s.y, img.y) >= img.h * 0.45
  );
}

function findPairedFeatherScrims(
  img: FreeformElement,
  allElements: FreeformElement[],
): FreeformElement[] {
  const featherPrefix = `scrim_feather_${img.id}_`;
  const legacyFeatherPrefix = img.id === 'bp_located_web_photo' ? 'scrim_feather_located_photo_' : '';
  const readPrefix = `scrim_readability_${img.id}_`;
  const legacyReadPrefix = img.id === 'bp_located_web_photo' ? 'scrim_readability_located_photo_' : '';
  return allElements.filter(
    (e) =>
      e.kind === 'shape' &&
      (e.id.startsWith(featherPrefix) ||
        (legacyFeatherPrefix !== '' && e.id.startsWith(legacyFeatherPrefix)) ||
        e.id.startsWith(readPrefix) ||
        (legacyReadPrefix !== '' && e.id.startsWith(legacyReadPrefix))),
  );
}

function syncPairedFeatherScrimsForImage(
  img: FreeformElement,
  prevBox: { x: number; y: number; w: number; h: number },
  allElements: FreeformElement[],
): void {
  const dx = img.x - prevBox.x;
  const dy = img.y - prevBox.y;
  const resized = img.w !== prevBox.w || img.h !== prevBox.h;
  if (dx === 0 && dy === 0 && !resized) return;
  const paired = findPairedFeatherScrims(img, allElements);
  for (const sc of paired) {
    const isFeather = sc.id.startsWith('scrim_feather_');
    if (/_left$/i.test(sc.id)) {
      const prevOverhang = isFeather ? Math.max(0, Math.min(2, Math.round(prevBox.x) - sc.x)) : 0;
      const baseCov = Math.max(1, Math.round(sc.w) - prevOverhang);
      const cov = resized ? clamp(baseCov, 24, Math.max(24, Math.round(img.w * 0.45))) : baseCov;
      if (isFeather) {
        const fBox = computeFeatherScrimBox(img, 'left', cov);
        sc.x = fBox.x;
        sc.y = fBox.y;
        sc.w = fBox.w;
        sc.h = fBox.h;
      } else {
        sc.x = Math.round(img.x);
        sc.y = Math.round(img.y);
        if (resized) {
          sc.w = cov;
          sc.h = Math.round(img.h);
        }
      }
    } else if (/_right$/i.test(sc.id)) {
      const prevOverhang = isFeather
        ? Math.max(0, Math.min(2, Math.round(sc.x + sc.w) - Math.round(prevBox.x + prevBox.w)))
        : 0;
      const baseCov = Math.max(1, Math.round(sc.w) - prevOverhang);
      const cov = resized ? clamp(baseCov, 24, Math.max(24, Math.round(img.w * 0.45))) : baseCov;
      if (isFeather) {
        const fBox = computeFeatherScrimBox(img, 'right', cov);
        sc.x = fBox.x;
        sc.y = fBox.y;
        sc.w = fBox.w;
        sc.h = fBox.h;
      } else {
        if (resized) {
          sc.w = cov;
          sc.h = Math.round(img.h);
        }
        sc.x = Math.round(img.x + img.w - sc.w);
        sc.y = Math.round(img.y);
      }
    } else if (/_top$/i.test(sc.id)) {
      const prevOverhang = isFeather ? Math.max(0, Math.min(2, Math.round(prevBox.y) - sc.y)) : 0;
      const baseCov = Math.max(1, Math.round(sc.h) - prevOverhang);
      const cov = resized ? clamp(baseCov, 24, Math.max(24, Math.round(img.h * 0.45))) : baseCov;
      if (isFeather) {
        const fBox = computeFeatherScrimBox(img, 'top', cov);
        sc.x = fBox.x;
        sc.y = fBox.y;
        sc.w = fBox.w;
        sc.h = fBox.h;
      } else {
        sc.x = Math.round(img.x);
        sc.y = Math.round(img.y);
        if (resized) {
          sc.w = Math.round(img.w);
          sc.h = cov;
        }
      }
    } else if (/_bottom$/i.test(sc.id)) {
      const prevOverhang = isFeather
        ? Math.max(0, Math.min(2, Math.round(sc.y + sc.h) - Math.round(prevBox.y + prevBox.h)))
        : 0;
      const baseCov = Math.max(1, Math.round(sc.h) - prevOverhang);
      const cov = resized ? clamp(baseCov, 24, Math.max(24, Math.round(img.h * 0.45))) : baseCov;
      if (isFeather) {
        const fBox = computeFeatherScrimBox(img, 'bottom', cov);
        sc.x = fBox.x;
        sc.y = fBox.y;
        sc.w = fBox.w;
        sc.h = fBox.h;
      } else {
        if (resized) {
          sc.w = Math.round(img.w);
          sc.h = cov;
        }
        sc.x = Math.round(img.x);
        sc.y = Math.round(img.y + img.h - sc.h);
      }
    } else {
      sc.x = Math.round(sc.x + dx);
      sc.y = Math.round(sc.y + dy);
    }
  }
}

function isCanvasEdgeBleedStrip(el: FreeformElement): boolean {
  if (el.kind !== 'shape' && el.kind !== 'line') return false;
  const touchesTop = el.y <= 12;
  const touchesBottom = el.y + el.h >= 708;
  const touchesLeft = el.x <= 12;
  const touchesRight = el.x + el.w >= 1268;
  if (el.h <= 32 && (touchesTop || touchesBottom)) return true;
  if (el.w <= 32 && (touchesLeft || touchesRight)) return true;
  return false;
}

function isCornerOrFeatheredEdgeBleedPhoto(
  el: FreeformElement,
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
  return findPairedFeatherScrims(el, allElements).length > 0;
}

export function runDeterministicLayoutSanityPass(
  elements: FreeformElement[],
  options: LayoutSanityOptions,
): { elements: FreeformElement[]; report: LayoutSanityReport } {
  const { safeRect } = options;
  const minGap = options.minCardGapPx ?? 14;
  const next: FreeformElement[] = elements.map((el) => ({ ...el }));
  const indexByEl = new Map<FreeformElement, number>();
  next.forEach((el, idx) => indexByEl.set(el, idx));

  const hasVlmAuthoredMarkers = next.some(
    (el) =>
      el.id.startsWith('vlm_cont_') ||
      el.id.startsWith('bp_vlm_') ||
      el.id.startsWith('bp_plan_svg_') ||
      Boolean(el.groupId?.startsWith('vlm_grp_')),
  );
  const isVlmAuthored = options.preserveVlmAuthored ?? hasVlmAuthoredMarkers;
  const effectiveBounds: SafeZoneRect = isVlmAuthored
    ? { left: 0, top: 0, right: 1280, bottom: 720 }
    : safeRect;
  const normPattern = (options.layoutPattern || '').trim().toLowerCase();
  const isProtectedLayoutPattern = Boolean(
    normPattern &&
      /bento|timeline|split|editorial|magazine|collage|diagram|flowchart|infographic|asymmetric/i.test(
        normPattern,
      ),
  );

  const report: LayoutSanityReport = {
    clampedCount: 0,
    alignedRows: 0,
    separatedOverlaps: 0,
    expandedCards: 0,
  };

  // Pre-compute parent-card child ownership before shifting cards
  const vlmGroupRootByGroupId = new Map<string, FreeformElement>();
  for (const el of next) {
    if (el.kind === 'shape' && el.groupId?.startsWith('vlm_grp_')) {
      const expectedGid = `vlm_grp_${el.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      if (el.groupId === expectedGid) {
        vlmGroupRootByGroupId.set(el.groupId, el);
      }
    }
  }
  const getVlmGroupRoot = (el: FreeformElement): FreeformElement | undefined =>
    el.groupId?.startsWith('vlm_grp_') ? vlmGroupRootByGroupId.get(el.groupId) : undefined;
  const isVlmGroupRoot = (el: FreeformElement): boolean => {
    const root = getVlmGroupRoot(el);
    return Boolean(root && root === el);
  };
  const isNestedVlmGroupChild = (el: FreeformElement): boolean => {
    const root = getVlmGroupRoot(el);
    return Boolean(root && root !== el);
  };
  const isExplicitBleedImage = (el: FreeformElement): boolean =>
    el.kind === 'image' && Boolean(el.bleedMode && el.bleedMode !== 'none');
  const isCircularHubShape = (el: FreeformElement): boolean =>
    el.shapeKind === 'ellipse' || el.id.startsWith('vlm_cont_circle_');

  const cards = next.filter(isCardShape);
  const isNestedInsideAnotherCard = (inner: FreeformElement): boolean => {
    // Any shape belonging to `vlm_grp_<rootId>` where `inner.id !== rootId` (and `rootId` exists on the slide)
    // is ALWAYS a nested child of `rootId` — even when straddling/overhanging `rootId.y` (e.g. top-border tab-block)!
    if (isNestedVlmGroupChild(inner)) return true;
    return cards.some(
      (outer) =>
        outer !== inner &&
        outer.w * outer.h > inner.w * inner.h * 1.15 &&
        inner.x >= outer.x - 8 &&
        inner.x + inner.w <= outer.x + outer.w + 8 &&
        inner.y >= outer.y - 8 &&
        inner.y + inner.h <= outer.y + outer.h + 8,
    );
  };
  // Top-level sibling cards ONLY (nested sub-blocks like left colored `tab-block`s or straddling header tabs
  // belong to their parent card and must NEVER be treated as independent sibling cards in Pass 1 / Pass 2 / Pass 4!)
  const topLevelCards = cards.filter((c) => !isNestedInsideAnotherCard(c));
  const nestedChildCards = new Set(cards.filter((c) => isNestedInsideAnotherCard(c)));

  const cardChildren = new Map<FreeformElement, FreeformElement[]>();
  const ownedChildSet = new Set<FreeformElement>();

  const isOwnedByOtherVlmGroup = (el: FreeformElement, host: FreeformElement): boolean =>
    Boolean(
      el.groupId?.startsWith('vlm_grp_') &&
        el.groupId !== host.groupId &&
        vlmGroupRootByGroupId.has(el.groupId),
    );

  // Assign each enclosed child (including nested sub-blocks + shared-groupId composite parts) to its smallest enclosing top-level card
  const topCardsSmallestFirst = [...topLevelCards].sort((a, b) => a.w * a.h - b.w * b.h);
  for (const card of topCardsSmallestFirst) {
    const kids = getEnclosedChildren(card, next, indexByEl).filter(
      (k) =>
        !ownedChildSet.has(k) &&
        !isExplicitBleedImage(k) &&
        !isOwnedByOtherVlmGroup(k, card),
    );
    const kidSet = new Set(kids);
    const cardIsVlmRoot = isVlmGroupRoot(card);
    // Attach nested child shapes (e.g. tab-block) AND — strictly for the actual `vlm_grp_<rootId>` root —
    // all elements sharing this root card's `vlm_grp_*` groupId!
    for (const el of next) {
      if (el === card || ownedChildSet.has(el) || kidSet.has(el) || isExplicitBleedImage(el)) continue;
      const sameVlmGroup = Boolean(
        cardIsVlmRoot && card.groupId && el.groupId === card.groupId,
      );
      const isNestedChildShape =
        nestedChildCards.has(el) &&
        !isNestedVlmGroupChild(el) &&
        el.x >= card.x - 8 &&
        el.x + el.w <= card.x + card.w + 8 &&
        el.y >= card.y - 8 &&
        el.y + el.h <= card.y + card.h + 8;
      if (sameVlmGroup || isNestedChildShape) {
        kids.push(el);
        kidSet.add(el);
      }
    }
    cardChildren.set(card, kids);
    kids.forEach((k) => ownedChildSet.add(k));
  }

  const moveWithChildren = (card: FreeformElement, dx: number, dy: number) => {
    if (dx === 0 && dy === 0) return;
    card.x = Math.round(card.x + dx);
    card.y = Math.round(card.y + dy);
    for (const child of cardChildren.get(card) || []) {
      const prevChild = { x: child.x, y: child.y, w: child.w, h: child.h };
      child.x = Math.round(child.x + dx);
      child.y = Math.round(child.y + dy);
      if (child.kind === 'image') {
        syncPairedFeatherScrimsForImage(child, prevChild, next);
      }
    }
  };

  // Pass 1: Clamp all top-level cards inside effectiveBounds (physical canvas [0..1280, 0..720] for VLM-authored
  // slides & explicit edge-bleeding shapes; safeRect only for legacy non-VLM layouts!)
  for (const card of topLevelCards) {
    const prevW = card.w;
    const prevH = card.h;
    const cardBleeds =
      isVlmAuthored || Boolean(card.bleedMode && card.bleedMode !== 'none') || isCanvasEdgeBleedStrip(card);
    const bLeft = cardBleeds ? 0 : effectiveBounds.left;
    const bTop = cardBleeds ? 0 : effectiveBounds.top;
    const bRight = cardBleeds ? 1280 : effectiveBounds.right;
    const bBottom = cardBleeds ? 720 : effectiveBounds.bottom;
    let dx = 0;
    let dy = 0;
    if (card.x < bLeft) dx = bLeft - card.x;
    if (card.y < bTop) dy = bTop - card.y;
    if (dx !== 0 || dy !== 0) {
      moveWithChildren(card, dx, dy);
      report.clampedCount++;
    }
    const maxW = Math.max(120, bRight - card.x);
    if (card.w > maxW) {
      const overflowX = card.x + card.w - bRight;
      const shiftLeft = Math.min(overflowX, Math.max(0, card.x - bLeft));
      if (shiftLeft > 0) {
        moveWithChildren(card, -shiftLeft, 0);
      }
      if (card.x + card.w > bRight) {
        card.w = Math.max(120, bRight - card.x);
      }
      report.clampedCount++;
    }
    if (card.y + card.h > bBottom) {
      const overflowY = card.y + card.h - bBottom;
      const shiftUp = Math.min(overflowY, Math.max(0, card.y - bTop));
      if (shiftUp > 0) {
        moveWithChildren(card, 0, -shiftUp);
      }
      if (card.y + card.h > bBottom) {
        card.h = Math.max(72, bBottom - card.y);
      }
      report.clampedCount++;
    }
    if (card.w !== prevW || card.h !== prevH) {
      rebuildAsymmetricSvgPathForElement(card, prevW, prevH);
    }
  }

  // Pass 2: Sibling card horizontal row alignment (unified y, unified h, uniform non-overlapping gap)
  // Strictly excludes nested sub-cards, explicit VLM `vlm_grp_*` shapes, flush two-tone split/stacked pairs,
  // and protected asymmetric layoutPatterns (bento grids, timelines, split-heroes)!
  const isFlushJoinedHorizontalPair = (a: FreeformElement, b: FreeformElement): boolean => {
    if (a.groupId && b.groupId && a.groupId === b.groupId) return true;
    const edgeGap = Math.abs(b.x - (a.x + a.w));
    if (edgeGap > 4 || Math.abs(a.h - b.h) > 8) return false;
    const lumA = hexLuma(a.fillHex);
    const lumB = hexLuma(b.fillHex);
    if (lumA < 0 || lumB < 0) return false;
    // Classic two-tone split card: one solid colored/dark half flush-joined to a light/white half
    const oneLightOneColored = (lumA >= 215 && lumB <= 175) || (lumB >= 215 && lumA <= 175);
    return oneLightOneColored;
  };
  const isFlushJoinedVerticalPair = (topC: FreeformElement, botC: FreeformElement): boolean => {
    if (topC.groupId && botC.groupId && topC.groupId === botC.groupId) return true;
    const edgeGap = botC.y - (topC.y + topC.h);
    if (edgeGap < -4 || edgeGap > 4) return false;
    // Stacked two-tone bands or header-bar + body card sharing matching left & right edges
    return (
      Math.abs(topC.x - botC.x) <= 10 &&
      Math.abs(topC.x + topC.w - (botC.x + botC.w)) <= 10
    );
  };
  const isFlushJoinedSplitPair = (a: FreeformElement, b: FreeformElement): boolean =>
    isFlushJoinedHorizontalPair(a, b) || isFlushJoinedVerticalPair(a, b);
  const isExplicitVlmGroupedShape = (el: FreeformElement): boolean =>
    Boolean(el.groupId?.startsWith('vlm_grp_'));
  const isFlushCardPhoto = (el: FreeformElement): boolean =>
    el.kind === 'image' &&
    (el.id.startsWith('bp_vlm_panel_') ||
      el.id.startsWith('bp_vlm_vec_') ||
      el.id.startsWith('bp_i2i_asset_') ||
      el.id.startsWith('bp_vlm_ai_') ||
      el.id.startsWith('bp_located_web_photo') ||
      el.id.startsWith('bp_panel_') ||
      Boolean(el.groupId?.startsWith('vlm_grp_')) ||
      Boolean((el as FreeformElement & { parentId?: string }).parentId) ||
      Boolean(el.bleedMode && el.bleedMode !== 'none'));

  const usedInRow = new Set<FreeformElement>();
  const rowCandidates = isProtectedLayoutPattern
    ? []
    : [...topLevelCards].sort((a, b) => a.y - b.y || a.x - b.x);
  for (const seed of rowCandidates) {
    if (usedInRow.has(seed)) continue;
    const row = rowCandidates.filter(
      (c) =>
        !usedInRow.has(c) &&
        Math.abs(c.y - seed.y) <= 28 &&
        Math.min(c.h, seed.h) / Math.max(1, Math.max(c.h, seed.h)) >= 0.72,
    );
    if (row.length < 2) continue;

    row.forEach((c) => usedInRow.add(c));
    row.sort((a, b) => a.x - b.x);

    // Check overlaps or uneven gaps between horizontal siblings (ignoring flush-joined composite split halves!)
    let hasOverlap = false;
    let hasHardPhysicalOverlap = false;
    let hasFlushCompositePair = false;
    const hasExplicitVlmGroupInRow = row.some(isExplicitVlmGroupedShape);
    const gaps: number[] = [];
    for (let i = 0; i < row.length - 1; i++) {
      if (
        isFlushJoinedSplitPair(row[i], row[i + 1]) ||
        (isVlmAuthored && (row[i].zIndex ?? 0) !== (row[i + 1].zIndex ?? 0))
      ) {
        hasFlushCompositePair = true;
        continue;
      }
      const g = row[i + 1].x - (row[i].x + row[i].w);
      gaps.push(g);
      if (g < minGap) hasOverlap = true;
      if (g < 0) hasHardPhysicalOverlap = true;
    }

    // NEVER resize/distort shapes carrying explicit `vlm_grp_*` or flush-joined composite split pairs!
    if (hasExplicitVlmGroupInRow || hasFlushCompositePair) {
      if (hasHardPhysicalOverlap) {
        let cursorX = Math.max(effectiveBounds.left, row[0].x);
        for (let i = 0; i < row.length; i++) {
          const c = row[i];
          if (c.x < cursorX) {
            const maxShift = Math.max(0, effectiveBounds.right - (c.x + c.w));
            const dx = Math.min(cursorX - c.x, maxShift);
            if (dx > 0) {
              moveWithChildren(c, dx, 0);
              report.separatedOverlaps++;
            }
          }
          const flushWithNext = i < row.length - 1 && isFlushJoinedSplitPair(c, row[i + 1]);
          cursorX = c.x + c.w + (flushWithNext ? 0 : Math.min(minGap, 8));
        }
      }
      continue;
    }

    const ys = row.map((c) => c.y).sort((a, b) => a - b);
    const targetY = clamp(ys[Math.floor(ys.length / 2)], effectiveBounds.top, effectiveBounds.bottom - 80);
    const targetH = Math.min(effectiveBounds.bottom - targetY, Math.max(...row.map((c) => c.h)));

    let rowMutated = false;
    for (const c of row) {
      const dy = targetY - c.y;
      if (dy !== 0) {
        moveWithChildren(c, 0, dy);
        rowMutated = true;
      }
      if (c.h !== targetH) {
        const prevH = c.h;
        c.h = targetH;
        rebuildAsymmetricSvgPathForElement(c, c.w, prevH);
        rowMutated = true;
      }
    }

    const widths = row.map((c) => c.w);
    const similarWidths = Math.max(...widths) - Math.min(...widths) <= 44;
    const unevenGaps = !hasFlushCompositePair && gaps.length >= 2 && Math.max(...gaps) - Math.min(...gaps) > 12;

    if (hasOverlap || (similarWidths && unevenGaps)) {
      const rowSet = new Set(row);
      const rowOwnedChildren = new Set<FreeformElement>();
      for (const rc of row) {
        for (const kid of cardChildren.get(rc) || []) rowOwnedChildren.add(kid);
      }

      const spanLeft = Math.max(effectiveBounds.left, row[0].x);
      const naturalRight = Math.min(effectiveBounds.right, row[row.length - 1].x + row[row.length - 1].w);
      // Respect obstacles (right-side images, charts, tables, or other non-row cards) so split-column rows NEVER stretch over them!
      let maxRight = effectiveBounds.right;
      const rowRightAnchor = row[row.length - 1].x + row[row.length - 1].w * 0.5;
      for (const obs of next) {
        if (rowSet.has(obs) || rowOwnedChildren.has(obs) || isScrimShape(obs)) continue;
        if (obs.kind !== 'image' && obs.kind !== 'chart' && obs.kind !== 'table' && !isCardShape(obs)) {
          continue;
        }
        const vOverlap = Math.min(targetY + targetH, obs.y + obs.h) - Math.max(targetY, obs.y);
        if (vOverlap > 24 && obs.x >= rowRightAnchor) {
          maxRight = Math.min(maxRight, obs.x - minGap);
        }
      }

      // When cards do not overlap and merely have uneven gaps (e.g. 24-28px gaps holding inter-column arrows),
      // preserve the median existing gap instead of crushing gaps down to minGap+2 (10px) and smashing cards into arrows!
      const validPosGaps = gaps.filter((g) => g >= minGap);
      const medExistingGap =
        !hasOverlap && validPosGaps.length > 0
          ? [...validPosGaps].sort((a, b) => a - b)[Math.floor(validPosGaps.length / 2)]
          : undefined;
      const gap =
        medExistingGap !== undefined
          ? clamp(Math.round(medExistingGap), minGap, 48)
          : clamp(Math.round(minGap + (minGap >= 12 ? 4 : 2)), minGap, 24);
      const minRequiredRight = spanLeft + row.length * 140 + (row.length - 1) * gap;
      const spanRight = Math.min(maxRight, Math.max(naturalRight, Math.min(maxRight, minRequiredRight)));
      const availW = Math.max(140 * row.length + gap * (row.length - 1), spanRight - spanLeft);
      const effectiveAvailW = Math.min(availW, Math.max(120 * row.length + minGap * (row.length - 1), maxRight - spanLeft));

      if (similarWidths && !hasFlushCompositePair) {
        const eqW = Math.max(100, Math.floor((effectiveAvailW - gap * (row.length - 1)) / row.length));
        row.forEach((c, idx) => {
          const oldW = c.w;
          const targetX = spanLeft + idx * (eqW + gap);
          const dx = targetX - c.x;
          moveWithChildren(c, dx, 0);
          c.w = eqW;
          if (c.w !== oldW) {
            rebuildAsymmetricSvgPathForElement(c, oldW, c.h);
          }
          const cardKids = cardChildren.get(c) || [];
          const resizedStrips: FreeformElement[] = [];
          for (const child of cardKids) {
            const isNestedVlmContainer =
              nestedChildCards.has(child) ||
              (child.kind === 'shape' &&
                !isScrimShape(child) &&
                /^vlm_cont_(tab-block|banner|pill|card)_/i.test(child.id));
            if (isNestedVlmContainer) {
              // Full-width horizontal nested header/footer strip (e.g. S4 gold tab-block inside column card):
              // preserve its exact left inset and scale width proportionally with its parent card (NEVER shove to c.x+12!)
              if (child.w >= oldW * 0.65 && child.h <= c.h * 0.35) {
                if (eqW !== oldW) {
                  const prevChildW = child.w;
                  const insetL = Math.max(0, child.x - c.x);
                  const maxStripW = Math.max(24, c.w - insetL * 2);
                  child.w = clamp(Math.round(child.w + (eqW - oldW)), 24, maxStripW);
                  rebuildAsymmetricSvgPathForElement(child, prevChildW, child.h);
                  resizedStrips.push(child);
                }
              }
              continue;
            }
            const prevChild = { x: child.x, y: child.y, w: child.w, h: child.h };
            const isCPhoto = isFlushCardPhoto(child);
            const isFlushDivider = child.kind === 'line';
            const cPadX = isCPhoto || isFlushDivider ? 0 : 12;
            const cRightPadX =
              isCPhoto || isFlushDivider ? 0 : child.kind === 'text' && child.x >= c.x + 16 ? 6 : cPadX;
            if (child.x < c.x + cPadX) child.x = c.x + cPadX;
            if (child.x + child.w > c.x + c.w - cRightPadX) {
              const minChildW = child.kind === 'line' ? 2 : Math.min(child.w, 24);
              if (child.w <= 24 && c.x + c.w - cRightPadX - child.w >= c.x + 6) {
                child.x = Math.round(c.x + c.w - cRightPadX - child.w);
              } else {
                child.w = Math.max(minChildW, c.x + c.w - cRightPadX - child.x);
              }
            }
            if (child.kind === 'image') {
              syncPairedFeatherScrimsForImage(child, prevChild, next);
            }
          }
          // Recenter any centered text label sitting inside a proportionally resized horizontal header strip
          for (const strip of resizedStrips) {
            for (const kid of cardKids) {
              if (kid.kind !== 'text' || kid.verticalText || kid.align !== 'center') continue;
              const kCy = kid.y + kid.h * 0.5;
              if (kCy >= strip.y - 4 && kCy <= strip.y + strip.h + 4 && kid.w <= strip.w - 4) {
                kid.x = clamp(Math.round(strip.x + (strip.w - kid.w) * 0.5), 0, 1280 - kid.w);
              }
            }
          }
        });
      } else {
        // Proportional shrink/push for asymmetric bento rows bounded strictly by maxRight (preserving flush split pairs!)
        let cursorX = spanLeft;
        for (let i = 0; i < row.length; i++) {
          const c = row[i];
          if (c.x < cursorX) {
            moveWithChildren(c, cursorX - c.x, 0);
          }
          if (i === row.length - 1 && c.x + c.w > maxRight) {
            const prevW = c.w;
            c.w = Math.max(120, maxRight - c.x);
            rebuildAsymmetricSvgPathForElement(c, prevW, c.h);
          }
          const flushWithNext = i < row.length - 1 && isFlushJoinedSplitPair(c, row[i + 1]);
          cursorX = c.x + c.w + (flushWithNext ? 0 : gap);
        }
      }
      if (hasOverlap) report.separatedOverlaps++;
      rowMutated = true;
    }

    if (rowMutated) report.alignedRows++;
  }

  // Pass 3: Vertical non-overlap push-apart for stacked cards & banner bars in the same column
  const barrierShapes = next.filter(
    (el) =>
      isContainerBarrierShape(el) &&
      !nestedChildCards.has(el) &&
      !isNestedVlmGroupChild(el) &&
      !ownedChildSet.has(el),
  );
  const barrierChildren = new Map<FreeformElement, FreeformElement[]>(cardChildren);
  for (const bar of barrierShapes) {
    if (!barrierChildren.has(bar)) {
      const kids = getEnclosedChildren(bar, next, indexByEl).filter(
        (k) =>
          !ownedChildSet.has(k) &&
          !isExplicitBleedImage(k) &&
          !isOwnedByOtherVlmGroup(k, bar),
      );
      const kidSet = new Set(kids);
      if (isVlmGroupRoot(bar)) {
        for (const el of next) {
          if (el === bar || ownedChildSet.has(el) || kidSet.has(el) || isExplicitBleedImage(el)) {
            continue;
          }
          if (bar.groupId && el.groupId === bar.groupId) {
            kids.push(el);
            kidSet.add(el);
          }
        }
      }
      barrierChildren.set(bar, kids);
      kids.forEach((k) => ownedChildSet.add(k));
    }
  }
  const moveBarrierWithChildren = (shape: FreeformElement, dx: number, dy: number) => {
    if (dx === 0 && dy === 0) return;
    shape.x = Math.round(shape.x + dx);
    shape.y = Math.round(shape.y + dy);
    for (const child of barrierChildren.get(shape) || []) {
      const prevChild = { x: child.x, y: child.y, w: child.w, h: child.h };
      child.x = Math.round(child.x + dx);
      child.y = Math.round(child.y + dy);
      if (child.kind === 'image') {
        syncPairedFeatherScrimsForImage(child, prevChild, next);
      }
    }
  };

  const verticalCards = [...barrierShapes].sort((a, b) => a.y - b.y || a.x - b.x);
  for (let i = 0; i < verticalCards.length; i++) {
    for (let j = i + 1; j < verticalCards.length; j++) {
      const topC = verticalCards[i];
      const botC = verticalCards[j];
      // Never separate shapes sharing an explicit `vlm_grp_*` group OR flush-joined split/stacked pairs
      // (e.g. stacked two-tone bands or header-bar + body cards)!
      const sameVlmGroup = Boolean(
        topC.groupId?.startsWith('vlm_grp_') && botC.groupId === topC.groupId,
      );
      if (sameVlmGroup || isFlushJoinedSplitPair(topC, botC)) continue;
      // On VLM-authored slides, preserve intentional layered hub-and-spoke / overlapping diagram shapes:
      // skip vertical separation whenever shapes occupy distinct explicit z-layers OR either is a circular/badge hub!
      if (
        isVlmAuthored &&
        ((topC.zIndex ?? 0) !== (botC.zIndex ?? 0) ||
          isCircularHubShape(topC) ||
          isCircularHubShape(botC))
      ) {
        continue;
      }
      // Never eject a nested child shape (table header bar, zebra row stripe, bar column) out of its parent container!
      const botInsideTop =
        botC.x >= topC.x - 6 &&
        botC.x + botC.w <= topC.x + topC.w + 6 &&
        botC.y >= topC.y - 6 &&
        botC.y + botC.h <= topC.y + topC.h + 6;
      const topInsideBot =
        topC.x >= botC.x - 6 &&
        topC.x + topC.w <= botC.x + botC.w + 6 &&
        topC.y >= botC.y - 6 &&
        topC.y + topC.h <= botC.y + botC.h + 6;
      if (botInsideTop || topInsideBot) continue;
      const hOverlap = Math.min(topC.x + topC.w, botC.x + botC.w) - Math.max(topC.x, botC.x);
      if (hOverlap < Math.min(topC.w, botC.w) * 0.3) continue;
      // On VLM-authored slides, preserve intentional tight/touching vertical gaps; only separate genuine physical overlaps!
      if (isVlmAuthored && botC.y >= topC.y + topC.h - 2) continue;
      const targetVertGap = isVlmAuthored ? 0 : minGap;
      const vOverlap = topC.y + topC.h + targetVertGap - botC.y;
      if (vOverlap > 0) {
        const pushDown = Math.min(vOverlap, Math.max(0, effectiveBounds.bottom - (botC.y + botC.h)));
        if (pushDown > 0) {
          moveBarrierWithChildren(botC, 0, pushDown);
        }
        const stillOverlap = topC.y + topC.h + targetVertGap - botC.y;
        const minTopH = isCardShape(topC) ? 72 : 30;
        // NEVER unilaterally shrink `h` on `shapeKind === 'ellipse'` / circular hubs (destroys 1:1 circle aspect!)
        if (stillOverlap > 0 && !isCircularHubShape(topC) && topC.h - stillOverlap >= minTopH) {
          const prevH = topC.h;
          topC.h = Math.round(topC.h - stillOverlap);
          rebuildAsymmetricSvgPathForElement(topC, topC.w, prevH);
        }
        report.separatedOverlaps++;
      }
    }
  }

  // Helper for Pass 4 & Pass 5: find the immediate smaller nested pill/tab/banner container in the SAME `vlm_grp_*`
  // whose box encloses a child element's geometric center (e.g. top-border straddling pill `"以人民为中心"` or tab header).
  const isNestedVlmSubHost = (sh: FreeformElement, outerCard: FreeformElement): boolean =>
    sh !== outerCard &&
    sh.kind === 'shape' &&
    !isScrimShape(sh) &&
    sh.w * sh.h < outerCard.w * outerCard.h * 0.85 &&
    (sh.id.startsWith('vlm_cont_pill_') ||
      sh.id.startsWith('vlm_cont_tab-block_') ||
      sh.id.startsWith('vlm_cont_banner_') ||
      sh.id.startsWith('vlm_cont_circle_') ||
      sh.id.startsWith('vlm_cont_chevron_') ||
      sh.shapeKind === 'pill' ||
      sh.name === '蓝图胶囊标题条');

  const findImmediateVlmSubHost = (
    childEl: FreeformElement,
    outerCard: FreeformElement,
  ): FreeformElement | undefined => {
    if (!outerCard.groupId?.startsWith('vlm_grp_') || childEl.groupId !== outerCard.groupId) {
      return undefined;
    }
    const cx = childEl.x + childEl.w * 0.5;
    const cy = childEl.y + childEl.h * 0.5;
    let best: FreeformElement | undefined;
    let bestArea = Infinity;
    for (const cand of next) {
      if (cand.groupId !== outerCard.groupId || !isNestedVlmSubHost(cand, outerCard)) continue;
      if (
        cx >= cand.x - 4 &&
        cx <= cand.x + cand.w + 4 &&
        cy >= cand.y - 4 &&
        cy <= cand.y + cand.h + 4
      ) {
        const area = cand.w * cand.h;
        if (area < bestArea) {
          bestArea = area;
          best = cand;
        }
      }
    }
    return best;
  };

  // Resolve slide canvas background hex for Pass 4 canvas-colored partial cover panel detection:
  // prefer explicit `options.canvasBgHex`, falling back to canvas-locked `scrim_feather_*`, frame boards, or readability scrims.
  const validHex6 = (h?: string): string | undefined =>
    h && /^#[0-9A-Fa-f]{6}$/.test(h.trim()) ? h.trim().toUpperCase() : undefined;
  const inferredCanvasBgHex: string | undefined =
    validHex6(options.canvasBgHex) ||
    validHex6(next.find((e) => e.kind === 'shape' && e.id.startsWith('scrim_feather_') && validHex6(e.fillHex))?.fillHex) ||
    validHex6(
      next.find(
        (e) =>
          e.kind === 'shape' &&
          (e.id.startsWith('bp_frame_inner_canvas') || e.id === 'bp_offline_inner_board') &&
          validHex6(e.fillHex),
      )?.fillHex,
    ) ||
    validHex6(next.find((e) => e.kind === 'shape' && e.id.startsWith('scrim_readability_') && validHex6(e.fillHex))?.fillHex);

  const getSolidShapeFillHex = (sh: FreeformElement): string | undefined => {
    if (sh.fill?.type === 'none') return undefined;
    if (sh.fill?.type === 'solid') return validHex6(sh.fill.colorHex);
    return validHex6(sh.fillHex);
  };

  // Pass 4: Enforce child containment inside parent cards without re-creating vertical card/bar overlaps
  for (const [card, kids] of barrierChildren.entries()) {
    const cardFillHex = getSolidShapeFillHex(card);
    const cardHasVisibleBorder = Boolean((card.borderWidthPx ?? 0) > 0 && card.borderHex);
    const cardHasVisibleShadow = Boolean(card.shadow && (card.shadow.alpha ?? 0) > 0.05);
    // Borderless partial cover panels whose fill matches canvasBg (e.g. Slide 9 `panel_cover` carving
    // a rounded top edge over a top banner photo) blend seamlessly into the open canvas below/beside them;
    // child text extending past `card.x + card.w` into unobstructed same-color canvas must NOT be crushed!
    const isCanvasMatchedPartialCoverPanel = Boolean(
      !cardHasVisibleBorder &&
        !cardHasVisibleShadow &&
        inferredCanvasBgHex &&
        cardFillHex &&
        hexRgbDist(cardFillHex, inferredCanvasBgHex) <= 18 &&
        card.w >= 480 &&
        card.w < 1260,
    );
    const kidSet = new Set(kids);
    let cardMaxBottom = effectiveBounds.bottom;
    for (const otherCard of barrierShapes) {
      if (otherCard === card || kidSet.has(otherCard)) continue;
      const hOv = Math.min(card.x + card.w, otherCard.x + otherCard.w) - Math.max(card.x, otherCard.x);
      if (hOv > Math.min(card.w, otherCard.w) * 0.2 && otherCard.y >= card.y + card.h - 4) {
        cardMaxBottom = Math.min(cardMaxBottom, otherCard.y - minGap);
      }
    }
    for (const otherEl of next) {
      if (otherEl === card || kidSet.has(otherEl) || isScrimShape(otherEl) || otherEl.kind !== 'text') continue;
      const hOv = Math.min(card.x + card.w, otherEl.x + otherEl.w) - Math.max(card.x, otherEl.x);
      if (hOv > Math.min(card.w, otherEl.w) * 0.2 && otherEl.y >= card.y + card.h - 4) {
        cardMaxBottom = Math.min(cardMaxBottom, otherEl.y - minGap);
      }
    }

    const oldCardH = card.h;
    const isOverlayBadgeCard =
      card.name === '蓝图胶囊标题条' ||
      ((card.shapeKind === 'pill' ||
        card.id.startsWith('vlm_cont_pill_') ||
        card.id.startsWith('vlm_cont_banner_')) &&
        kids.length === 1 &&
        kids[0].kind === 'text' &&
        kids[0].valign === 'middle' &&
        card.h <= 112);
    const isCompactPill = card.h <= 48 && card.w <= 360;
    const padX = isOverlayBadgeCard || isCompactPill ? 4 : 12;
    const padY = isOverlayBadgeCard ? 0 : isCompactPill ? 4 : 8;
    for (const child of kids) {
      if (child.kind !== 'text' && child.kind !== 'image' && child.kind !== 'line') continue;
      if (isExplicitBleedImage(child)) continue;
      const prevChild = { x: child.x, y: child.y, w: child.w, h: child.h };

      // Immediate host pill/tab/banner containment inside the SAME `vlm_grp_*`:
      // clamp/center text (and nested icons) against their immediate straddling pill/tab instead of shoving them into the outer root card!
      const subHost =
        child.kind === 'text' || child.kind === 'image'
          ? findImmediateVlmSubHost(child, card)
          : undefined;
      if (subHost) {
        if (child.kind === 'image') {
          if (child.x < subHost.x) {
            child.x = subHost.x;
            report.clampedCount++;
          }
          if (child.x + child.w > subHost.x + subHost.w) {
            child.w = Math.max(Math.min(child.w, 16), subHost.x + subHost.w - child.x);
            report.clampedCount++;
          }
          if (child.y < subHost.y) {
            child.y = subHost.y;
            report.clampedCount++;
          }
          if (child.y + child.h > subHost.y + subHost.h) {
            child.h = Math.max(Math.min(child.h, 16), subHost.y + subHost.h - child.y);
            report.clampedCount++;
          }
          syncPairedFeatherScrimsForImage(child, prevChild, next);
          continue;
        }
        const hostTextCount = kids.filter(
          (k) =>
            k.kind === 'text' &&
            k.x + k.w * 0.5 >= subHost.x - 4 &&
            k.x + k.w * 0.5 <= subHost.x + subHost.w + 4 &&
            k.y + k.h * 0.5 >= subHost.y - 4 &&
            k.y + k.h * 0.5 <= subHost.y + subHost.h + 4,
        ).length;
        const subIsOverlayBadge =
          subHost.name === '蓝图胶囊标题条' ||
          (hostTextCount === 1 && child.valign === 'middle' && subHost.h <= 112);
        const subIsCompactPill =
          subHost.id.startsWith('vlm_cont_pill_') ||
          subHost.shapeKind === 'pill' ||
          (subHost.h <= 68 && subHost.w <= 480);
        const subPadX = subIsOverlayBadge || subIsCompactPill ? 4 : 8;
        const subPadY = subIsOverlayBadge ? 0 : subIsCompactPill ? 2 : 4;
        if (child.x < subHost.x + subPadX) {
          child.x = subHost.x + subPadX;
          report.clampedCount++;
        }
        if (child.x + child.w > subHost.x + subHost.w - subPadX) {
          const minChildW = Math.min(child.w, 24);
          if (child.w <= 24 && subHost.x + subHost.w - subPadX - child.w >= subHost.x + 2) {
            child.x = Math.round(subHost.x + subHost.w - subPadX - child.w);
          } else {
            child.w = Math.max(minChildW, subHost.x + subHost.w - subPadX - child.x);
          }
          report.clampedCount++;
        }
        if (subIsOverlayBadge) {
          child.y = subHost.y;
          child.h = Math.max(18, Math.round(subHost.h));
        } else {
          if (child.y < subHost.y + subPadY) {
            child.y = subHost.y + subPadY;
            report.clampedCount++;
          }
          if (child.y + child.h > subHost.y + subHost.h - subPadY) {
            if (child.h <= subHost.h - subPadY * 2) {
              child.y = Math.round(subHost.y + (subHost.h - child.h) * 0.5);
            } else {
              child.y = subHost.y + subPadY;
              child.h = Math.max(Math.min(child.h, 18), subHost.h - subPadY * 2);
            }
            report.clampedCount++;
          }
        }
        continue;
      }

      // Exempt flush card photos, interior divider lines, and VLM-authored OCR boxes from `padX=12, padY=8` inward shoving
      // (on `isVlmAuthored` slides, only clamp elements that physically cross outside `card.x .. card.x + card.w`).
      const isCardPhoto = isFlushCardPhoto(child);
      const isFlushDividerOrAccent = child.kind === 'line';
      const noInsetShove = isCardPhoto || isFlushDividerOrAccent || isVlmAuthored;
      const effPadX = noInsetShove ? 0 : padX;
      const effRightPadX = noInsetShove
        ? 0
        : child.kind === 'text' && !isOverlayBadgeCard && !isCompactPill && child.x >= card.x + 16
          ? 6
          : effPadX;
      const effPadY = noInsetShove ? 0 : padY;
      if (child.x < card.x + effPadX) {
        child.x = card.x + effPadX;
        report.clampedCount++;
      }
      if (child.x + child.w > card.x + card.w - effRightPadX) {
        // Do NOT clamp a text box's right edge down to a canvas-colored borderless partial cover panel's right
        // boundary when the text extends into open unobstructed same-color canvas (fixes Slide 9 `T6` crush!).
        let extendsIntoOpenCanvas = false;
        if (isCanvasMatchedPartialCoverPanel && child.kind === 'text') {
          const extLeft = Math.max(child.x, card.x + card.w);
          const extRight = Math.min(1272, child.x + child.w);
          if (extRight > extLeft) {
            const extObstructed = next.some((other) => {
              if (other === card || other === child || isScrimShape(other)) return false;
              if (other.id.startsWith('bp_frame_inner_canvas') || other.id === 'bp_offline_inner_board') return false;
              const ix = Math.min(extRight, other.x + other.w) - Math.max(extLeft, other.x);
              const iy = Math.min(child.y + child.h, other.y + other.h) - Math.max(child.y, other.y);
              if (ix <= 4 || iy <= 4) return false;
              if (other.kind === 'image') return !other.transparentAsset;
              if (other.kind === 'table' || other.kind === 'chart' || other.kind === 'text') return true;
              if (other.kind === 'shape' && other.w >= 24 && other.h >= 24) {
                const otherFill = getSolidShapeFillHex(other);
                const otherBordered = Boolean((other.borderWidthPx ?? 0) > 0 && other.borderHex);
                return otherBordered || !otherFill || !inferredCanvasBgHex || hexRgbDist(otherFill, inferredCanvasBgHex) > 18;
              }
              return false;
            });
            extendsIntoOpenCanvas = !extObstructed;
          }
        }
        if (extendsIntoOpenCanvas) {
          if (child.x + child.w > 1272) {
            child.w = Math.max(24, 1272 - child.x);
            report.clampedCount++;
          }
        } else {
        const plainLen = child.kind === 'text' ? (child.text || '').replace(/\s+/g, '').length : 0;
        const isBodyTextBox =
          child.kind === 'text' &&
          !isOverlayBadgeCard &&
          !isCompactPill &&
          !child.verticalText &&
          child.w >= 96 &&
          plainLen >= 6;
        const minChildW =
          child.kind === 'line'
            ? 2
            : isBodyTextBox
              ? Math.min(child.w, 96)
              : Math.min(child.w, 24);
        const cardRightLimit = card.x + card.w - effRightPadX;
        const availW = cardRightLimit - child.x;
        if (child.w <= 24 && cardRightLimit - child.w >= card.x + 4) {
          child.x = Math.round(cardRightLimit - child.w);
        } else if (isBodyTextBox && availW < minChildW) {
          // Never crush a body text box below 96px into 1-char vertical strips when a card was unsnapped/drifted.
          const targetW = Math.min(minChildW, Math.max(24, 1280 - child.x));
          const neededShiftLeft = Math.max(0, Math.round(child.x + targetW - cardRightLimit));
          const leftBound = card.x + effPadX;
          const hasLeftFlankSibling = kids.some((sib) => {
            if (sib === child || sib === card) return false;
            const vOv = Math.min(child.y + child.h, sib.y + sib.h) - Math.max(child.y, sib.y);
            if (vOv < Math.min(child.h, sib.h) * 0.25) return false;
            return sib.x + sib.w <= child.x + 8 && sib.x + sib.w > child.x - neededShiftLeft - 6;
          });
          if (neededShiftLeft > 0 && !hasLeftFlankSibling && child.x - neededShiftLeft >= leftBound) {
            child.x = Math.round(child.x - neededShiftLeft);
            child.w = Math.min(child.w, Math.max(minChildW, cardRightLimit - child.x));
          } else {
            child.w = Math.min(child.w, Math.max(minChildW, availW));
            if (child.x + child.w > 1280) {
              child.w = Math.max(24, 1280 - child.x);
            }
          }
        } else {
          child.w = Math.max(minChildW, availW);
        }
        report.clampedCount++;
        }
      }
      if (isOverlayBadgeCard && child.kind === 'text') {
        child.y = card.y;
        child.h = Math.max(18, Math.round(card.h));
        continue;
      }
      if (child.y < card.y + effPadY) {
        child.y = card.y + effPadY;
        report.clampedCount++;
      }
      if (child.y + child.h > card.y + card.h - effPadY) {
        const neededBottom = child.y + child.h + (isCompactPill ? 4 : 10);
        if (
          !isOverlayBadgeCard &&
          !isCardPhoto &&
          !isFlushDividerOrAccent &&
          !isCircularHubShape(card) &&
          neededBottom <= cardMaxBottom
        ) {
          card.h = Math.round(neededBottom - card.y);
          report.expandedCards++;
        } else {
          const minChildH = child.kind === 'line' ? 2 : Math.min(child.h, 20);
          child.h = Math.max(minChildH, card.y + card.h - effPadY - child.y);
        }
      }
      if (child.kind === 'image') {
        syncPairedFeatherScrimsForImage(child, prevChild, next);
      }
    }

    // Re-sync same-row sibling top-level cards if this card expanded (and rebuild asymmetric svgPath cleanly!)
    if (card.h > oldCardH) {
      rebuildAsymmetricSvgPathForElement(card, card.w, oldCardH);
      for (const sib of topLevelCards) {
        if (sib === card || isCircularHubShape(sib)) continue;
        if (Math.abs(sib.y - card.y) <= 14 && Math.abs(sib.h - oldCardH) <= 16 && sib.y + card.h <= effectiveBounds.bottom) {
          const sibBlocked = topLevelCards.some((oc) => {
            if (oc === sib || oc === card) return false;
            const hOv = Math.min(sib.x + sib.w, oc.x + oc.w) - Math.max(sib.x, oc.x);
            return hOv > Math.min(sib.w, oc.w) * 0.2 && oc.y >= sib.y + sib.h - 4 && oc.y < sib.y + card.h + minGap;
          });
          if (!sibBlocked) {
            const prevSibH = sib.h;
            sib.h = card.h;
            rebuildAsymmetricSvgPathForElement(sib, sib.w, prevSibH);
          }
        }
      }
    }
  }

  for (const el of next) {
    if (isScrimShape(el) || isCardShape(el) || isBlueprintSplitPanelImage(el, next)) continue;
    // Physical canvas bounds [0..1280, 0..720] for VLM-authored slides, edge-bleeding elements,
    // edge-anchored accents, charts, tables, and feathered edge-bleed photos (NEVER shoved into cramped safeRect!)
    const hasExplicitBleed = Boolean(el.bleedMode && el.bleedMode !== 'none');
    const isEdgeAnchoredAccent =
      el.kind === 'shape' &&
      el.w <= 220 &&
      el.h <= 220 &&
      (el.x <= 16 || el.y <= 16 || el.x + el.w >= 1264 || el.y + el.h >= 704);
    const isChartOrTable = el.kind === 'chart' || el.kind === 'table';
    if (
      isVlmAuthored ||
      hasExplicitBleed ||
      isEdgeAnchoredAccent ||
      isChartOrTable ||
      isCanvasEdgeBleedStrip(el) ||
      isCornerOrFeatheredEdgeBleedPhoto(el, next)
    ) {
      const prevBox = { x: el.x, y: el.y, w: el.w, h: el.h };
      el.x = clamp(Math.round(el.x), 0, Math.max(0, 1280 - el.w));
      el.y = clamp(Math.round(el.y), 0, Math.max(0, 720 - el.h));
      if (el.x + el.w > 1280) el.w = Math.max(el.kind === 'line' ? 1 : 16, 1280 - el.x);
      if (el.y + el.h > 720) el.h = Math.max(el.kind === 'line' ? 1 : 12, 720 - el.y);
      if (el.kind === 'shape' && (el.w !== prevBox.w || el.h !== prevBox.h)) {
        rebuildAsymmetricSvgPathForElement(el, prevBox.w, prevBox.h);
      }
      if (el.kind === 'image') {
        syncPairedFeatherScrimsForImage(el, prevBox, next);
      }
      continue;
    }
    // Preserve native header/footer running-chrome elements (incl. chrome icons & pills with h > 8!)
    // when slide owns native chrome (masterChrome='hide')
    if (
      options.preserveNativeChrome &&
      ((el.kind === 'text' && !el.verticalText && (el.y <= 92 || el.y >= 630)) ||
        ((el.kind === 'line' ||
          (el.kind === 'shape' && el.h <= 64) ||
          (el.kind === 'image' && el.h <= 64)) &&
          (el.y <= 98 || el.y >= 620)))
    ) {
      el.x = clamp(Math.round(el.x), 0, Math.max(0, 1280 - el.w));
      el.y = clamp(Math.round(el.y), 0, Math.max(0, 720 - el.h));
      continue;
    }
    const prevBox = { x: el.x, y: el.y, w: el.w, h: el.h };
    let clamped = false;
    if (el.x < effectiveBounds.left) {
      el.x = effectiveBounds.left;
      clamped = true;
    }
    if (el.y < effectiveBounds.top) {
      el.y = effectiveBounds.top;
      clamped = true;
    }
    if (el.x + el.w > effectiveBounds.right) {
      const overflowX = el.x + el.w - effectiveBounds.right;
      if (el.kind === 'text' && el.align === 'left' && overflowX <= 28 && effectiveBounds.right - el.x >= 96) {
        // Keep left-aligned column text anchored to its column header edge instead of shifting left
        el.w = Math.max(96, effectiveBounds.right - el.x);
      } else if (el.w <= effectiveBounds.right - effectiveBounds.left) {
        el.x = effectiveBounds.right - el.w;
      } else {
        const minElW = el.kind === 'line' ? 2 : Math.min(el.w, 24);
        el.w = Math.max(minElW, effectiveBounds.right - el.x);
      }
      clamped = true;
    }
    if (el.y + el.h > effectiveBounds.bottom) {
      const overflow = el.y + el.h - effectiveBounds.bottom;
      if (el.y - overflow >= effectiveBounds.top) {
        el.y = Math.round(el.y - overflow);
      } else {
        const minElH = el.kind === 'line' ? 2 : Math.min(el.h, 18);
        el.h = Math.max(minElH, effectiveBounds.bottom - el.y);
      }
      clamped = true;
    }
    if (clamped) {
      if (el.kind === 'shape' && (el.w !== prevBox.w || el.h !== prevBox.h)) {
        rebuildAsymmetricSvgPathForElement(el, prevBox.w, prevBox.h);
      }
      if (el.kind === 'image') {
        syncPairedFeatherScrimsForImage(el, prevBox, next);
      }
      report.clampedCount++;
    }
  }

  // Pass 5: Text-to-Text Horizontal & Visual-Vertical Collision Guard
  // Prevents multi-column text boxes from smashing horizontally into adjacent columns or vertically colliding!
  const textEls = next.filter(
    (e) => e.kind === 'text' && !e.verticalText && getElementPlainText(e).length > 0,
  );
  const estimateVisualTextH = (t: FreeformElement): number => {
    const plain = getElementPlainText(t);
    const fs = t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
    const lh = t.lineHeightRatio ?? (fs >= 36 ? 1.18 : 1.32);
    const ls = t.letterSpacingPx ?? t.paragraphs?.[0]?.runs?.[0]?.letterSpacingPx ?? 0;
    const usableW = Math.max(48, t.w);
    const lines = plain.split('\n').reduce((sum, ln) => {
      const lw = measureTightExplicitLinePx(ln, fs, ls);
      return sum + Math.max(1, Math.ceil(lw / usableW));
    }, 0);
    return Math.ceil(lines * fs * lh);
  };

  // Map grouped card children (`el.groupId`) to their parent card bounds so Pass 5A/5B NEVER push
  // grouped text outside its enclosing card container!
  const parentCardByGroup = new Map<string, FreeformElement>();
  for (const cand of next) {
    if (
      cand.kind === 'shape' &&
      cand.groupId &&
      !cand.id.startsWith('scrim_') &&
      cand.w >= 100 &&
      cand.h >= 28
    ) {
      const existing = parentCardByGroup.get(cand.groupId);
      if (!existing || cand.w * cand.h > existing.w * existing.h) {
        parentCardByGroup.set(cand.groupId, cand);
      }
    }
  }
  const getBoundsForText = (t: FreeformElement) => {
    const parentCard = t.groupId ? parentCardByGroup.get(t.groupId) : undefined;
    if (parentCard) {
      const subHost = findImmediateVlmSubHost(t, parentCard);
      const host = subHost || parentCard;
      const pad = subHost ? 2 : 6;
      return {
        top: Math.max(effectiveBounds.top, host.y + pad),
        bottom: Math.min(effectiveBounds.bottom, host.y + host.h - pad),
        left: Math.max(effectiveBounds.left, host.x + pad),
        right: Math.min(effectiveBounds.right, host.x + host.w - pad),
      };
    }
    return effectiveBounds;
  };

  // 5A) Horizontal sibling column collisions (strictly same horizontal row: aligned tops, comparable heights & font sizes!)
  const hSorted = [...textEls].sort((a, b) => a.x - b.x || a.y - b.y);
  for (let i = 0; i < hSorted.length; i++) {
    const a = hSorted[i];
    const fsA = a.fontSizePx ?? a.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
    if (fsA >= 64) continue;
    const plainA = getElementPlainText(a).trim();
    const minVisualW =
      plainA && !plainA.includes('\n')
        ? Math.min(72, Math.max(24, Math.ceil(measureTightExplicitLinePx(plainA, fsA, a.letterSpacingPx ?? 0) + 8)))
        : 72;
    const aBounds = getBoundsForText(a);
    for (let j = i + 1; j < hSorted.length; j++) {
      const b = hSorted[j];
      const fsB = b.fontSizePx ?? b.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
      if (fsB >= 64) continue;
      if (b.x <= a.x + 24) continue;
      const fsRatio = Math.max(fsA, fsB) / Math.max(1, Math.min(fsA, fsB));
      if (fsRatio > 1.75) continue;
      const topDiff = Math.abs(a.y - b.y);
      const minH = Math.max(1, Math.min(a.h, b.h));
      const maxH = Math.max(1, Math.max(a.h, b.h));
      if (topDiff > Math.max(24, minH * 0.45)) continue;
      const vOv = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (vOv <= maxH * 0.45) continue;
      const hOv = a.x + a.w - b.x;
      if (hOv <= 6) continue;
      const gapPx = minVisualW < 72 ? 6 : 14;
      const targetMaxW = Math.max(minVisualW, Math.min(b.x - gapPx - a.x, aBounds.right - a.x));
      if (targetMaxW < a.w) {
        a.w = Math.round(targetMaxW);
        const neededH = Math.ceil(estimateVisualTextH(a) + 6);
        if (neededH > a.h && a.y + neededH <= aBounds.bottom) {
          // Only expand height if it won't collide vertically with another text below
          const blockedBelow = textEls.some(
            (other) =>
              other !== a &&
              other !== b &&
              other.y > a.y + 8 &&
              Math.min(other.x + other.w, a.x + a.w) - Math.max(other.x, a.x) > 16 &&
              a.y + neededH > other.y - 4,
          );
          if (!blockedBelow) {
            a.h = Math.min(aBounds.bottom - a.y, neededH);
          }
        }
        report.separatedOverlaps++;
      }
    }
  }

  // 5B-Trim) Tighten overly generous single-line CSS bounding boxes when they vertically overlap the box below
  // without actual glyph overlap (e.g. fs=37 single-line heading with h=60 overlapping sublabel at dy=48).
  const vSortedPre = [...textEls].sort((a, b) => a.y - b.y || a.x - b.x);
  for (let i = 0; i < vSortedPre.length; i++) {
    const topEl = vSortedPre[i];
    const topPlain = getElementPlainText(topEl).trim();
    if (!topPlain || topPlain.includes('\n')) continue;
    const topFs = topEl.fontSizePx ?? topEl.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
    const tightH = Math.ceil(topFs * 1.18);
    if (topEl.h <= tightH + 4) continue;
    const estLineW = measureTightExplicitLinePx(topPlain, topFs, topEl.letterSpacingPx ?? 0);
    if (estLineW > topEl.w * 1.06) continue; // wraps to >=2 lines, do not trim
    for (let j = i + 1; j < vSortedPre.length; j++) {
      const botEl = vSortedPre[j];
      if (botEl.y <= topEl.y + 4) continue;
      const hOv = Math.min(topEl.x + topEl.w, botEl.x + botEl.w) - Math.max(topEl.x, botEl.x);
      if (hOv <= Math.min(topEl.w, botEl.w) * 0.25) continue;
      if (topEl.y + topEl.h > botEl.y - 2 && topEl.y + tightH <= botEl.y) {
        topEl.h = Math.max(tightH, Math.round(botEl.y - topEl.y - 2));
        if (!topEl.lineHeightRatio || topEl.lineHeightRatio > 1.18) {
          topEl.lineHeightRatio = 1.15;
        }
        break;
      }
    }
  }

  // 5B-Giant) Stacked giant display headlines (>= 54px) pitch-clamping & separation:
  // When OCR measures two stacked cover title lines (e.g. fs=110 at y=197 and fs=106 at y=281, pitch=84px < 110px),
  // clamp oversized fontSizePx proportionally to fit the vertical pitch cleanly with zero glyph collision!
  const giantSorted = textEls
    .filter((t) => (t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16) >= 54)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  for (let i = 0; i < giantSorted.length; i++) {
    const topEl = giantSorted[i];
    const topPlain = getElementPlainText(topEl).trim();
    if (!topPlain || topPlain.includes('\n')) continue;
    const topFs = topEl.fontSizePx ?? topEl.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 64;
    for (let j = i + 1; j < giantSorted.length; j++) {
      const botEl = giantSorted[j];
      if (botEl.y <= topEl.y + 12) continue;
      const hOv = Math.min(topEl.x + topEl.w, botEl.x + botEl.w) - Math.max(topEl.x, botEl.x);
      if (hOv <= Math.min(topEl.w, botEl.w) * 0.30) continue;
      const botFs = botEl.fontSizePx ?? botEl.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 64;
      const pitch = botEl.y - topEl.y;
      if (pitch > 24 && pitch < topFs * 0.98) {
        // Side-by-side inline giant display titles (e.g. "中国梦" left + "民族复兴" right with slight flourish X-overlap):
        // ONLY when they actually overlap vertically (`pitch < topFs * 0.98`), separate HORIZONTALLY instead of
        // crushing topEl vertically into a tiny sliver above botEl.y! Never match lower subtitles far below topEl!
        const topCx = topEl.x + topEl.w * 0.5;
        const botCx = botEl.x + botEl.w * 0.5;
        const isSideBySideInline =
          Math.abs(topCx - botCx) >= Math.min(topEl.w, botEl.w) * 0.45 &&
          ((topEl.x < botEl.x - 100 && topEl.x + topEl.w < botEl.x + botEl.w - 60) ||
            (botEl.x < topEl.x - 100 && botEl.x + botEl.w < topEl.x + topEl.w - 60));
        if (isSideBySideInline) {
          const leftEl = topEl.x <= botEl.x ? topEl : botEl;
          const rightEl = leftEl === topEl ? botEl : topEl;
          const nextLeftW = Math.max(120, Math.round(rightEl.x - leftEl.x - 8));
          if (nextLeftW < leftEl.w) {
            leftEl.w = nextLeftW;
            report.separatedOverlaps++;
          }
          continue;
        }
        const fittedFs = Math.max(46, Math.floor(pitch * 0.88));
        const applyFs = (el: FreeformElement, targetFs: number) => {
          el.fontSizePx = targetFs;
          el.lineHeightRatio = 1.08;
          if (el.paragraphs) {
            for (const p of el.paragraphs) {
              p.lineHeightRatio = 1.08;
              for (const r of p.runs) {
                if ((r.fontSizePx ?? targetFs) > targetFs) {
                  r.fontSizePx = targetFs;
                }
              }
            }
          }
        };
        applyFs(topEl, fittedFs);
        if (Math.abs(topFs - botFs) <= 12 && botFs > fittedFs) {
          applyFs(botEl, fittedFs);
        }
        topEl.h = Math.max(Math.ceil(fittedFs * 1.10), Math.round(botEl.y - topEl.y - 2));
        report.separatedOverlaps++;
      } else if (topEl.y + topEl.h > botEl.y - 2 && topEl.y + Math.ceil(topFs * 1.10) <= botEl.y) {
        topEl.h = Math.max(Math.ceil(topFs * 1.08), Math.round(botEl.y - topEl.y - 2));
      }
      break;
    }
  }

  // 5B) Visual-vertical collisions on overlapping X-columns (uses actual rendered text height, not padded CSS box!)
  // Skips giant calligraphic display titles (>=64px) whose generous CSS bounding box intentionally tucks close to eyebrows!
  const vSorted = [...textEls].sort((a, b) => a.y - b.y || a.x - b.x);
  for (let i = 0; i < vSorted.length; i++) {
    const topEl = vSorted[i];
    const topFs = topEl.fontSizePx ?? topEl.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
    if (topFs >= 64) continue;
    const topBounds = getBoundsForText(topEl);
    for (let j = i + 1; j < vSorted.length; j++) {
      const botEl = vSorted[j];
      const botFs = botEl.fontSizePx ?? botEl.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
      if (botFs >= 64) continue;
      if (botEl.y <= topEl.y + 4) continue;
      const botBounds = getBoundsForText(botEl);
      const hOv = Math.min(topEl.x + topEl.w, botEl.x + botEl.w) - Math.max(topEl.x, botEl.x);
      const minW = Math.max(1, Math.min(topEl.w, botEl.w));
      if (hOv <= minW * 0.30) continue;
      const topVisBottom = topEl.y + estimateVisualTextH(topEl);
      const overlapY = topVisBottom - botEl.y;
      if (overlapY <= 6) continue;
      // On VLM-authored slides, only resolve genuine hard physical box overlap (never heuristic line-height inflation!)
      // and NEVER shrink VLM fontSizePx before Chromium DOM measurement runs!
      if (isVlmAuthored && topEl.y + topEl.h <= botEl.y + 6) continue;
      // Try lifting topEl up if headroom above is clear (respecting parent card top bound AND sibling card photos!)
      const shiftUpNeed = Math.ceil(overlapY + 4);
      const aboveTextBlockerY = textEls
        .filter(
          (o) =>
            o !== topEl &&
            o !== botEl &&
            o.y < topEl.y &&
            Math.min(o.x + o.w, topEl.x + topEl.w) - Math.max(o.x, topEl.x) > 16,
        )
        .reduce((maxB, o) => Math.max(maxB, o.y + estimateVisualTextH(o) + 6), topBounds.top);
      const aboveGroupImageBlockerY = topEl.groupId
        ? next
            .filter(
              (o) =>
                o.kind === 'image' &&
                o.groupId === topEl.groupId &&
                o.y + o.h <= topEl.y + 16 &&
                Math.min(o.x + o.w, topEl.x + topEl.w) - Math.max(o.x, topEl.x) > 16,
            )
            .reduce((maxB, o) => Math.max(maxB, o.y + o.h + 6), topBounds.top)
        : topBounds.top;
      const aboveBlockerY = Math.max(aboveTextBlockerY, aboveGroupImageBlockerY);
      const canLift = Math.max(0, topEl.y - aboveBlockerY);
      if (canLift >= shiftUpNeed) {
        topEl.y = Math.round(topEl.y - shiftUpNeed);
        report.separatedOverlaps++;
      } else if (canLift > 0) {
        topEl.y = Math.round(topEl.y - canLift);
        const rem = shiftUpNeed - canLift;
        if (botEl.y + botEl.h + rem <= botBounds.bottom) {
          botEl.y = Math.round(botEl.y + rem);
        }
        report.separatedOverlaps++;
      } else if (botEl.y + botEl.h + shiftUpNeed <= botBounds.bottom) {
        botEl.y = Math.round(botEl.y + shiftUpNeed);
        report.separatedOverlaps++;
      }
    }
  }

  // 5B-Bar-Div) Prevent thin vertical card dividers (`kind === 'line'` or thin vertical `shape`,
  // `w <= 10 && h >= 20`) from bisecting a compact badge/index text (e.g. "01"/"02"/"03") inside a card:
  // nudge the thin divider cleanly to the right of the index text instead of pushing the index off its badge.
  const thinVerticalDividers = next.filter(
    (e) =>
      ((e.kind === 'line' &&
        (e.lineDirection === 'vertical' || e.h > e.w * 2) &&
        e.w <= 10 &&
        e.h >= 20) ||
        (e.kind === 'shape' &&
          !isScrimShape(e) &&
          (e.fill?.type !== 'none' || (e.borderWidthPx ?? 0) > 0) &&
          e.w >= 1 &&
          e.w <= 10 &&
          e.h >= 20 &&
          e.h > e.w * 2)) &&
      (e.opacity ?? 1) >= 0.25,
  );
  if (thinVerticalDividers.length > 0) {
    const cardContainers = next.filter((c) => isCardShape(c));
    for (const div of thinVerticalDividers) {
      const divMidX = div.x + div.w * 0.5;
      const enclosingCard =
        (div.groupId ? cardContainers.find((c) => c.groupId === div.groupId) : undefined) ||
        cardContainers.find(
          (c) =>
            divMidX >= c.x - 4 &&
            divMidX <= c.x + c.w + 4 &&
            div.y >= c.y - 6 &&
            div.y + div.h <= c.y + c.h + 6,
        );
      if (!enclosingCard) continue;

      const isTextInSameCard = (t: FreeformElement): boolean =>
        Boolean(div.groupId && t.groupId && div.groupId === t.groupId) ||
        (t.x >= enclosingCard.x - 6 &&
          t.x + t.w <= enclosingCard.x + enclosingCard.w + 6 &&
          t.y >= enclosingCard.y - 6 &&
          t.y + t.h <= enclosingCard.y + enclosingCard.h + 6);

      const bisectedBadge = textEls.find((t) => {
        if (t.verticalText || !isTextInSameCard(t)) return false;
        const plain = (
          t.paragraphs && t.paragraphs.length > 0
            ? t.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join('\n')
            : t.text || ''
        ).trim();
        if (!plain || plain.includes('\n') || plain.length > 8 || t.w > 180) return false;
        const vOv = Math.min(t.y + t.h, div.y + div.h) - Math.max(t.y, div.y);
        if (vOv < Math.max(8, Math.min(t.h, div.h) * 0.4)) return false;
        return div.x > t.x + 2 && div.x < t.x + t.w - 4;
      });
      if (!bisectedBadge) continue;

      const badgeRight = bisectedBadge.x + bisectedBadge.w;
      const nextRightText = textEls
        .filter((o) => {
          if (o === bisectedBadge || o.verticalText || !isTextInSameCard(o)) return false;
          const oVOv =
            Math.min(o.y + o.h, enclosingCard.y + enclosingCard.h) -
            Math.max(o.y, enclosingCard.y);
          return oVOv > 8 && o.x >= badgeRight - 4;
        })
        .sort((a, b) => a.x - b.x)[0];

      const desiredX = Math.round(badgeRight + 8);
      let targetDivX = desiredX;
      if (nextRightText) {
        const rightCap = Math.round(nextRightText.x - Math.max(10, div.w + 8));
        if (rightCap >= Math.round(badgeRight + 2)) {
          targetDivX = Math.min(rightCap, desiredX);
        } else {
          targetDivX = Math.round((badgeRight + nextRightText.x - div.w) * 0.5);
        }
      }
      const maxCardDivX = Math.round(enclosingCard.x + enclosingCard.w - div.w - 6);
      targetDivX = Math.min(targetDivX, maxCardDivX);
      if (
        targetDivX > div.x &&
        (!nextRightText || targetDivX + div.w <= nextRightText.x - 2)
      ) {
        div.x = targetDivX;
        report.separatedOverlaps++;
      }
    }
  }

  // 5B-Bar) Prevent thin vertical accent bars/lines (`w <= 18, h >= 20, h > w * 1.8`) from slicing into
  // immediately-right sibling text boxes: shift `t.x` cleanly to `bar.x + bar.w + 8` and trim `t.w`
  // if needed to stay within container/obstacle bounds.
  const thinVerticalAccentBars = next.filter(
    (e) =>
      ((e.kind === 'shape' &&
        !isScrimShape(e) &&
        (e.fill?.type !== 'none' || (e.borderWidthPx ?? 0) > 0) &&
        e.w >= 1 &&
        e.w <= 18 &&
        e.h >= 20 &&
        e.h > e.w * 1.8) ||
        (e.kind === 'line' &&
          (e.lineDirection === 'vertical' || e.h > e.w * 1.8) &&
          e.w >= 1 &&
          e.w <= 10 &&
          e.h >= 20)) &&
      (e.opacity ?? 1) >= 0.25,
  );
  if (thinVerticalAccentBars.length > 0) {
    const isOpaqueShieldShape = (c: FreeformElement): boolean => {
      if (c.kind !== 'shape' || isScrimShape(c) || c.w < 20 || c.h < 20) return false;
      if (c.fill?.type === 'none') return false;
      const elemOp = c.opacity ?? 1;
      if (c.fill?.type === 'solid') {
        return (c.fill.alpha ?? c.fillAlpha ?? 1) * elemOp >= 0.5;
      }
      if (c.fill?.type === 'linear' || c.fill?.type === 'radial') {
        const maxStopAlpha = Math.max(...c.fill.stops.map((s) => s.alpha ?? 1), 0);
        return maxStopAlpha * elemOp >= 0.5;
      }
      if (!c.fillHex && c.fill?.type !== 'backdrop-blur-slice') return false;
      return (c.fillAlpha ?? 1) * elemOp >= 0.5;
    };
    const opaqueShieldShapes = next.filter(isOpaqueShieldShape);

    for (const bar of thinVerticalAccentBars) {
      const barRight = bar.x + bar.w;
      const barZ = bar.zIndex ?? 1;
      for (const t of textEls) {
        if (t.x < bar.x - 10 || t.x >= barRight + 6) continue;
        // Skip tiny labels centered strictly inside the bar itself
        if (t.x >= bar.x - 2 && t.x + t.w <= barRight + 2) continue;
        const vOv = Math.min(t.y + t.h, bar.y + bar.h) - Math.max(t.y, bar.y);
        const minH = Math.max(1, Math.min(t.h, bar.h));
        if (vOv < minH * 0.4) continue;
        // Skip when an opaque container/badge sits between `bar` and `t` (e.g. `01..04` badges
        // over a vertical timeline spine), or `t` is centered inside / grouped with a compact badge.
        const tZ = t.zIndex ?? 1;
        const tArea = Math.max(1, t.w * t.h);
        const tCx = t.x + t.w * 0.5;
        const isShieldedByOpaqueContainerOrBadge = opaqueShieldShapes.some((c) => {
          if (c === bar) return false;
          const cZ = c.zIndex ?? 1;
          const cHOv = Math.min(t.x + t.w, c.x + c.w) - Math.max(t.x, c.x);
          const cVOv = Math.min(t.y + t.h, c.y + c.h) - Math.max(t.y, c.y);
          const coversText = cHOv > 0 && cVOv > 0 && cHOv * cVOv >= tArea * 0.55;
          if (
            barZ < cZ &&
            cZ <= tZ &&
            coversText &&
            c.x <= barRight + 4 &&
            c.x + c.w >= bar.x - 4
          ) {
            return true;
          }
          const isCompactBadge = c.w <= 96 && c.h <= 96;
          if (isCompactBadge && cZ >= barZ) {
            if (t.groupId && c.groupId && t.groupId === c.groupId) {
              return true;
            }
            const cCx = c.x + c.w * 0.5;
            if (
              cVOv >= Math.min(t.h, c.h) * 0.5 &&
              t.x >= c.x - 6 &&
              t.x + t.w <= c.x + c.w + 6 &&
              Math.abs(tCx - cCx) <= Math.max(12, c.w * 0.25)
            ) {
              return true;
            }
          }
          return false;
        });
        if (isShieldedByOpaqueContainerOrBadge) continue;
        const targetX = Math.round(barRight + 8);
        const dx = targetX - t.x;
        if (dx <= 0) continue;
        const tBounds = getBoundsForText(t);
        const origRight = t.x + t.w;
        let maxRight = tBounds.right;
        for (const obs of next) {
          if (obs === t || obs === bar || isScrimShape(obs)) continue;
          if (
            obs.kind !== 'text' &&
            obs.kind !== 'image' &&
            obs.kind !== 'chart' &&
            obs.kind !== 'table' &&
            !isCardShape(obs)
          ) {
            continue;
          }
          // Skip enclosing card/container backing `t`
          if (
            obs.kind === 'shape' &&
            obs.x <= t.x + 8 &&
            obs.x + obs.w >= origRight - 8 &&
            obs.y <= t.y + 8 &&
            obs.y + obs.h >= t.y + t.h - 8
          ) {
            continue;
          }
          const obsVOv = Math.min(t.y + t.h, obs.y + obs.h) - Math.max(t.y, obs.y);
          if (obsVOv > 6 && obs.x >= origRight - 8) {
            maxRight = Math.min(maxRight, obs.x - 8);
          }
        }
        t.x = targetX;
        if (t.x + t.w > maxRight) {
          t.w = Math.max(Math.min(t.w, 48), Math.round(maxRight - t.x));
        }
        report.separatedOverlaps++;
      }
    }
  }

  // 5C) Side-photo right-edge & left-feather readable-core pure-geometry clamp (zero pre-Chromium font shrinking;
  //     exempts VLM-authored titles/subtitles & `scrim_plan_*` overlays on `isVlmAuthored` slides).
  const opaqueSidePhotos = next.filter(
    (e) => e.kind === 'image' && !e.transparentAsset && !e.svgMarkup && e.w >= 160 && e.h >= 180 && e.w <= 760 && e.x >= 420 && (e.opacity ?? 1) >= 0.85,
  );
  if (opaqueSidePhotos.length > 0) {
    const scrimShapes = next.filter(isScrimShape);
    const opaqueBackingCards = next.filter(
      (e) => e.kind === 'shape' && !isScrimShape(e) && e.fill?.type !== 'none' && (e.opacity ?? 1) >= 0.72 && (e.fillAlpha ?? 1) >= 0.72 && e.w >= 40 && e.h >= 24,
    );
    const getLeftScrimReadableRight = (s: FreeformElement): number => {
      const stops = s.fill?.type === 'linear' && s.fill.stops.length >= 2 ? s.fill.stops : s.gradientStops && s.gradientStops.length >= 2 ? s.gradientStops : undefined;
      const fadesToClear = Boolean(stops && (stops[stops.length - 1].alpha ?? 1) <= 0.15);
      return s.id.startsWith('scrim_feather_') || fadesToClear ? s.x + s.w * 0.78 : s.x + s.w;
    };
    const matchesAttachedSideScrim = (sid: string, imgId: string, edge: 'left' | 'top'): boolean =>
      sid === `scrim_feather_${imgId}_${edge}` ||
      sid === `scrim_readability_${imgId}_${edge}` ||
      (imgId === 'bp_located_web_photo' &&
        (sid === `scrim_feather_located_photo_${edge}` || sid === `scrim_readability_located_photo_${edge}`));

    for (const img of opaqueSidePhotos) {
      const attachedLeftScrims = scrimShapes.filter(
        (s) => matchesAttachedSideScrim(s.id, img.id, 'left') || ((s.zIndex ?? 0) > (img.zIndex ?? 0) && isLeftCoveringScrimShape(s, img)),
      );
      const hasExplicitScrimEl = attachedLeftScrims.length > 0;
      if (!hasExplicitScrimEl && options.featheredLeftPhotoIds?.has(img.id)) continue;

      const attachedTopFeathers = scrimShapes.filter((s) => {
        if (matchesAttachedSideScrim(s.id, img.id, 'top')) return true;
        const ang = s.fill?.type === 'linear' ? s.fill.angleDeg : s.gradientAngle;
        return (s.zIndex ?? 0) > (img.zIndex ?? 0) && ang === 180 && s.y <= img.y + 16 && s.y + s.h >= img.y + 24 && Math.min(s.x + s.w, img.x + img.w) - Math.max(s.x, img.x) >= img.w * 0.65;
      });
      const topFeatherReadableBottom = attachedTopFeathers.length > 0 ? Math.max(...attachedTopFeathers.map((s) => s.y + s.h * 0.78)) : -Infinity;
      const topFeatherMaxRight = attachedTopFeathers.length > 0 ? Math.max(...attachedTopFeathers.map((s) => s.x + s.w)) : -Infinity;

      const hasVlmPlanScrim = attachedLeftScrims.some((s) => s.id.startsWith('scrim_plan_'));
      const readableRight = hasExplicitScrimEl
        ? Math.max(img.x - 12, ...attachedLeftScrims.map(getLeftScrimReadableRight))
        : img.x - 16;

      for (const t of textEls) {
        if (t.groupId && img.groupId && t.groupId === img.groupId) continue;
        // On VLM-authored slides, NEVER hard-clamp/crush titles/subtitles or texts shielded by VLM-authored `scrim_plan_*`!
        if (
          isVlmAuthored &&
          (hasVlmPlanScrim ||
            t.textRole === 'primary-title' ||
            t.textRole === 'subtitle' ||
            (t.fontSizePx ?? 0) >= 36)
        ) {
          continue;
        }
        if (hasExplicitScrimEl) {
          if (t.x >= readableRight - 40) continue; // text starts past left-feather readable core -> intentional overlay
        } else {
          if (t.x + 80 >= img.x) continue; // text starts inside or near hard-edged photo -> intentional overlay
        }
        const ovTop = Math.max(t.y, img.y);
        const ovBot = Math.min(t.y + t.h, img.y + img.h);
        const vOv = ovBot - ovTop;
        if (vOv < Math.min(t.h, img.h) * 0.28) continue;

        if (
          topFeatherReadableBottom > img.y &&
          t.y <= img.y + 8 &&
          ovBot <= topFeatherReadableBottom &&
          Math.min(t.x + t.w, img.x + img.w) <= topFeatherMaxRight + 4
        ) {
          continue;
        }

        const backedByCardAboveImg = opaqueBackingCards.some((c) => {
          if ((c.zIndex ?? 0) <= (img.zIndex ?? 0) || (c.zIndex ?? 0) >= (t.zIndex ?? 10)) return false;
          const ix = Math.max(0, Math.min(t.x + t.w, c.x + c.w) - Math.max(t.x, c.x));
          const iy = Math.max(0, Math.min(t.y + t.h, c.y + c.h) - Math.max(t.y, c.y));
          return (ix * iy) / Math.max(1, t.w * t.h) >= 0.7;
        });
        if (backedByCardAboveImg) continue;

        const textRight = t.x + t.w;
        if (hasExplicitScrimEl) {
          if (textRight <= readableRight + 16) continue;
          const spillPastImg = textRight - img.x;
          const startedInsideLeftFeatherCore = t.x >= img.x - 80 && t.x < readableRight - 40;
          if (!startedInsideLeftFeatherCore && spillPastImg >= img.w * 0.65 && (t.fontSizePx ?? 24) >= 48 && t.w >= 760) {
            continue;
          }
        } else {
          const spill = textRight - img.x;
          if (spill <= 14 || spill >= img.w * 0.55) continue;
        }

        const availW = Math.max(120, Math.round(readableRight - t.x));
        if (availW >= t.w) continue;
        const plain = getElementPlainText(t).trim();
        const curFs = t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 24;
        // Pure-geometry width clamp & wrap-height expansion ONLY (zero pre-Chromium fontSizePx shrinking!)
        let maxBot = 716;
        for (const other of [...textEls, ...barrierShapes]) {
          if (other === t || (t.groupId && other.groupId === t.groupId)) continue;
          const hOv = Math.min(t.x + availW, other.x + other.w) - Math.max(t.x, other.x);
          if (hOv > 8 && other.y >= t.y + t.h - 4) maxBot = Math.min(maxBot, other.y - 6);
        }
        const lh = t.lineHeightRatio ?? 1.24;
        const wrappedLines = plain
          ? plain.split(/\r?\n/).reduce((sum, ln) => sum + Math.max(1, Math.ceil(measureTightExplicitLinePx(ln, curFs, t.letterSpacingPx ?? 0) / Math.max(60, availW - 8))), 0)
          : 1;
        const neededH = plain ? Math.ceil(wrappedLines * curFs * lh + 8) : t.h;
        if (isVlmAuthored && neededH > maxBot - t.y && neededH > t.h) continue;
        t.w = availW;
        if (neededH > t.h) {
          const nextH = Math.min(neededH, Math.max(t.h, maxBot - t.y));
          if (nextH > t.h) t.h = Math.round(nextH);
        }
        report.separatedOverlaps++;
      }
    }
  }

  return { elements: next, report };
}

/**
 * Item 5: Explicit VLM Sibling Column Groups (`visualSlidePlan.siblingGroups`).
 * Harmonizes ONLY explicit VLM-declared `siblingGroups` (NEVER auto-clusters untagged columns,
 * NEVER mutates text strings or injects trailing em-dashes, NEVER forces unsolicited 700 bold,
 * and NEVER extremizes colors while strictly preserving inline rich-text `runs[]`!).
 */
export function harmonizeBorderlessSiblingColumnGroups(
  elements: FreeformElement[],
  visualSlidePlan: VisualSlidePlan | null | undefined,
  spec: SlideSpec,
  ds: DesignSystem,
): { elements: FreeformElement[]; harmonizedCount: number } {
  let harmonizedCount = 0;
  const explicitGroups = visualSlidePlan?.siblingGroups || [];
  if (explicitGroups.length === 0) {
    void spec;
    return { elements, harmonizedCount: 0 };
  }

  const isSerifStack = (f: string) =>
    /(?<!sans-)\bserif\b|song|宋体|明体|仿宋|georgia|garamond|playfair|times|didot|bodoni/i.test(f);
  const rawEditorial = ds.typography.editorialFont?.trim() || '';
  const serifStack =
    rawEditorial.includes(',') && isSerifStack(rawEditorial)
      ? rawEditorial
      : '"Noto Serif SC", "Songti SC", "STSong", "SimSun", serif';
  const rawBody = ds.typography.bodyFont?.trim() || '';
  const sansStack =
    rawBody.includes(',') && !isSerifStack(rawBody)
      ? rawBody
      : '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';

  interface ResolvedGroup {
    members: FreeformElement[];
    specHint: PlannedSiblingGroup;
  }
  const groups: ResolvedGroup[] = [];
  for (const sg of explicitGroups) {
    const idSet = new Set(sg.textIds || []);
    const members = elements
      .filter((e) => e.kind === 'text' && !e.verticalText && idSet.has(e.id))
      .sort((a, b) => a.x - b.x);
    if (members.length >= 2) {
      groups.push({ members, specHint: sg });
    }
  }

  for (const { members, specHint } of groups) {
    const headSizes = members
      .map((m) =>
        m.paragraphs?.[0]?.runs?.length
          ? Math.max(...m.paragraphs[0].runs.map((r) => r.fontSizePx ?? m.fontSizePx ?? 24))
          : (m.fontSizePx ?? 24),
      )
      .sort((a, b) => a - b);
    const targetHeadFs = specHint.headingFontSizePx
      ? Math.round(specHint.headingFontSizePx)
      : headSizes[Math.floor(headSizes.length / 2)];

    const headWeights = members
      .map((m) =>
        m.paragraphs?.[0]?.runs?.length
          ? Math.max(...m.paragraphs[0].runs.map((r) => r.fontWeight ?? (r.bold ? 700 : 400)))
          : (m.fontWeight ?? (m.bold ? 700 : 400)),
      )
      .sort((a, b) => a - b);
    const medHeadW = headWeights[Math.floor(headWeights.length / 2)] ?? 400;
    // Respect explicit VLM headingFontWeight when provided; otherwise harmonize to median without auto-bold forcing!
    const targetHeadW = specHint.headingFontWeight
      ? Math.round(specHint.headingFontWeight / 100) * 100
      : medHeadW;

    const targetHeadFam =
      specHint.headingFontFamily === 'serif' || specHint.headingFontFamily === 'editorial-serif'
        ? serifStack
        : specHint.headingFontFamily === 'sans'
          ? sansStack
          : undefined;

    // Only apply explicit VLM headingColorHex (NEVER extremize untagged column colors!)
    const targetHeadColor = specHint.headingColorHex
      ? specHint.headingColorHex.toUpperCase()
      : undefined;

    // Body font metrics across Paragraph 1+
    const bodySizes: number[] = [];
    for (const m of members) {
      if (m.paragraphs && m.paragraphs.length >= 2) {
        for (let pi = 1; pi < m.paragraphs.length; pi++) {
          const r0 = m.paragraphs[pi].runs[0];
          if (r0?.fontSizePx) bodySizes.push(r0.fontSizePx);
        }
      }
    }
    bodySizes.sort((a, b) => a - b);
    const targetBodyFs = specHint.bodyFontSizePx
      ? Math.round(specHint.bodyFontSizePx)
      : bodySizes.length > 0
        ? bodySizes[Math.floor(bodySizes.length / 2)]
        : undefined;
    const targetBodyFam =
      specHint.bodyFontFamily === 'serif'
        ? serifStack
        : specHint.bodyFontFamily === 'sans'
          ? sansStack
          : undefined;

    for (let mi = 0; mi < members.length; mi++) {
      const m = members[mi];
      if (specHint.align) {
        m.align = specHint.align;
        m.paragraphs?.forEach((p) => {
          p.align = specHint.align;
        });
      }

      if (m.paragraphs && m.paragraphs.length > 0) {
        const p0 = m.paragraphs[0];
        const p0Runs = p0?.runs || [];
        const p0HasMixedWeights =
          p0Runs.length >= 2 &&
          p0Runs.some((r) => (r.fontWeight ?? (r.bold ? 700 : 400)) >= 600) &&
          p0Runs.some((r) => (r.fontWeight ?? (r.bold ? 700 : 400)) < 600);
        const isChromaticRunHex = (hex?: string): boolean => {
          if (!hex) return false;
          const clean = hex.trim().replace(/^#/, '');
          if (!/^[0-9a-f]{6}$/i.test(clean)) return false;
          const rC = parseInt(clean.slice(0, 2), 16);
          const gC = parseInt(clean.slice(2, 4), 16);
          const bC = parseInt(clean.slice(4, 6), 16);
          const maxC = Math.max(rC, gC, bC);
          const minC = Math.min(rC, gC, bC);
          return maxC >= 64 && (maxC - minC) / Math.max(1, maxC) >= 0.28;
        };
        if (p0 && p0.runs.length > 0) {
          for (let ri = 0; ri < p0.runs.length; ri++) {
            const r = p0.runs[ri];
            const rTrim = (r.text || '').trim();
            const isLeadIndexNum = ri === 0 && /^0?[1-9]\.?$/.test(rTrim);
            if (!p0HasMixedWeights && (r.fontWeight ?? (r.bold ? 700 : 400)) !== targetHeadW) {
              r.fontWeight = targetHeadW;
              r.bold = targetHeadW >= 600;
              harmonizedCount++;
            }
            if (typeof targetHeadFs === 'number' && (!r.fontSizePx || Math.abs(r.fontSizePx - targetHeadFs) <= 6)) {
              if (r.fontSizePx !== targetHeadFs) {
                r.fontSizePx = targetHeadFs;
                harmonizedCount++;
              }
            }
            if (targetHeadFam && r.fontFamily !== targetHeadFam && !isLeadIndexNum) {
              r.fontFamily = targetHeadFam;
              harmonizedCount++;
            }
            if (targetHeadColor && !isLeadIndexNum) {
              const curCol = (r.colorHex || m.colorHex || '').toUpperCase();
              const isIntentionalInlineAccent =
                p0.runs.length >= 2 &&
                isChromaticRunHex(curCol) &&
                hexRgbDist(curCol, targetHeadColor) >= 48;
              if (!isIntentionalInlineAccent && !p0HasMixedWeights && curCol !== targetHeadColor) {
                r.colorHex = targetHeadColor;
                harmonizedCount++;
              }
            }
          }
        }
        for (let pi = 1; pi < m.paragraphs.length; pi++) {
          for (const r of m.paragraphs[pi].runs) {
            if (typeof targetBodyFs === 'number' && r.fontSizePx && Math.abs(r.fontSizePx - targetBodyFs) <= 4) {
              if (r.fontSizePx !== targetBodyFs) {
                r.fontSizePx = targetBodyFs;
                harmonizedCount++;
              }
            }
            if (targetBodyFam && r.fontFamily !== targetBodyFam) {
              r.fontFamily = targetBodyFam;
              harmonizedCount++;
            }
          }
        }
        if (m.paragraphs.length === 1) {
          if (!p0HasMixedWeights) {
            m.fontWeight = targetHeadW;
            m.bold = targetHeadW >= 600;
          }
          if (typeof targetHeadFs === 'number') m.fontSizePx = targetHeadFs;
          if (targetHeadFam) m.fontFamily = targetHeadFam;
          if (targetHeadColor && m.paragraphs[0].runs.every((r) => r.colorHex === targetHeadColor)) {
            m.colorHex = targetHeadColor;
          }
        }
      } else {
        if ((m.fontWeight ?? (m.bold ? 700 : 400)) !== targetHeadW) {
          m.fontWeight = targetHeadW;
          m.bold = targetHeadW >= 600;
          harmonizedCount++;
        }
        if (typeof targetHeadFs === 'number' && (!m.fontSizePx || Math.abs(m.fontSizePx - targetHeadFs) <= 6)) {
          m.fontSizePx = targetHeadFs;
        }
        if (targetHeadFam) m.fontFamily = targetHeadFam;
        if (targetHeadColor) m.colorHex = targetHeadColor;
      }

      // Gently allow column width up to next sibling - 14px (NEVER overlapping adjacent placed images/illustrations!)
      const nextSib = members[mi + 1];
      const nextRightImg = elements
        .filter(
          (im) =>
            im.kind === 'image' &&
            im.x > m.x + 60 &&
            im.y < m.y + m.h + 12 &&
            im.y + im.h > m.y - 12,
        )
        .sort((a, b) => a.x - b.x)[0];
      const maxRight = Math.min(
        1246,
        nextSib ? nextSib.x - 14 : 1246,
        nextRightImg ? nextRightImg.x - 10 : 1246,
      );
      const availW = Math.max(m.w, Math.round(maxRight - m.x));
      if (availW > m.w && availW - m.w <= 48) {
        m.w = availW;
      }
    }
  }

  void spec;
  return { elements, harmonizedCount };
}
