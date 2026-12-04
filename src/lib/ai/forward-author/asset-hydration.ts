import type {
  ElementBleedMode,
  ElementShadow,
  FreeformElement,
  SlideSpec,
} from '@/lib/schema/slide-spec';
import { type LocatePhotoInReferenceResult, locatePhotoInReferenceViaPython, type MatchedSheetBitmapAsset } from '@/lib/python/bridge';
import { clamp, getElementPlainText, hexLuma, isScrimShape, rectsIou2d, resolveElementBleedMode, resolveImageLayoutRole } from './layout-contract';
import { findPrimarySubtitleElement, findPrimaryTitleElement, isTextGroundedInAuthoritativeSpec } from './copy-reconcile';

/**
 * Removes any existing elements whose `id` collides with newly emitted asset/feather elements
 * (and collapses any pre-existing duplicate `scrim_feather_*` IDs, keeping the widest/latest instance)
 * so re-placing an asset or feather NEVER creates duplicate React keys!
 */
function dedupeKeptAgainstIncoming(
  kept: FreeformElement[],
  incoming: FreeformElement[],
): FreeformElement[] {
  const incomingIds = new Set(incoming.map((e) => e.id));
  const bestFeatherIdxById = new Map<string, number>();
  for (let i = 0; i < kept.length; i++) {
    const el = kept[i];
    if (incomingIds.has(el.id)) continue;
    if (el.kind === 'shape' && el.id.startsWith('scrim_feather_')) {
      const prevIdx = bestFeatherIdxById.get(el.id);
      if (prevIdx === undefined) {
        bestFeatherIdxById.set(el.id, i);
      } else {
        const prevEl = kept[prevIdx];
        const horiz = /_(?:left|right)$/i.test(el.id);
        const curSpan = horiz ? el.w : el.h;
        const prevSpan = horiz ? prevEl.w : prevEl.h;
        if (curSpan >= prevSpan) {
          bestFeatherIdxById.set(el.id, i);
        }
      }
    }
  }
  return kept.filter((el, idx) => {
    if (incomingIds.has(el.id)) return false;
    if (el.kind === 'shape' && el.id.startsWith('scrim_feather_')) {
      return bestFeatherIdxById.get(el.id) === idx;
    }
    return true;
  });
}

export async function placeWebPhotoWhereReferenceShowsIt(args: {
  elements: FreeformElement[];
  photo: { dataUrl: string; sourceUrl?: string; host?: string };
  gridCellRefUrl: string;
  backgroundColor: string;
  spec: SlideSpec;
  /** Visible-box coverage above which the photo really is a full-bleed backdrop (keep the old path). */
  maxCoverage?: number;
  precomputedLoc?: LocatePhotoInReferenceResult;
  elementId?: string;
  /** True when VLM-First / reference reconstruction authored the slide (protects non-title text when spec.items is empty). */
  preserveVlmAuthored?: boolean;
}): Promise<{
  placed: boolean;
  elements: FreeformElement[];
  backgroundColor: string;
  reason?: string;
  removedIds?: string[];
  insetRegions?: Array<{ x: number; y: number; w: number; h: number }>;
}> {
  const { photo, gridCellRefUrl, spec } = args;
  const textBoxes = args.elements
    .filter((e) => e.kind === 'text')
    .map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }));
  const loc =
    args.precomputedLoc ||
    (await locatePhotoInReferenceViaPython({
      referenceBase64: gridCellRefUrl,
      webPhotoBase64: photo.dataUrl,
      textBoxes,
      occupiedBoxes: args.elements
        .filter((e) => e.kind !== 'text' && e.kind !== 'line' && !/^scrim_/i.test(e.id) && e.w * e.h < 1280 * 720 * 0.5)
        .map((e) => ({ x: e.x, y: e.y, w: e.w, h: e.h })),
    }));
  if (!loc.ok || !loc.box) {
    return { placed: false, elements: args.elements, backgroundColor: args.backgroundColor, reason: loc.reason || 'not-located' };
  }
  if ((loc.coverage ?? 1) > (args.maxCoverage ?? 0.8)) {
    return { placed: false, elements: args.elements, backgroundColor: args.backgroundColor, reason: 'photo-is-full-bleed' };
  }
  const box = {
    x: Math.round(loc.box.x),
    y: Math.round(loc.box.y),
    w: Math.round(loc.box.w),
    h: Math.round(loc.box.h),
  };
  // VLM Color Sovereignty: NEVER overwrite a valid authoritative slide `backgroundColor` with
  // local `loc.surroundHex` (preserves two-tone split layouts & DeckDesignMemory); only fall back when missing/invalid.
  const bg =
    hexLuma(args.backgroundColor) >= 0
      ? args.backgroundColor
      : loc.surroundHex && hexLuma(loc.surroundHex) >= 0
        ? loc.surroundHex
        : args.backgroundColor;

  // Spec copy (outline-grounded text) must survive even when it sits on top of the photo.
  // Use full semantic grounding (not raw JSON substring match, which falsely drops "02 经典传世" because
  // tag="02" and title="经典传世" live in separate JSON fields!).
  const specCorpus = JSON.stringify({ ...spec, visual: undefined }).replace(/\s+/g, '');
  const titleElPhoto = findPrimaryTitleElement(args.elements, spec.title);
  const subtitleElPhoto = findPrimarySubtitleElement(args.elements, spec.subtitle, titleElPhoto);
  const isReferenceReconWithoutOutline = !spec.items?.length && !spec.subtitle?.trim();
  const isGroundedText = (e: FreeformElement) => {
    const plain = getElementPlainText(e);
    const t = plain.replace(/\s+/g, '');
    if (!t) return false;
    if (args.preserveVlmAuthored || (isReferenceReconWithoutOutline && t.length >= 2)) {
      return true;
    }
    if (specCorpus.includes(t)) return true;
    return isTextGroundedInAuthoritativeSpec(plain, spec, e, {
      titleEl: titleElPhoto,
      subtitleEl: subtitleElPhoto,
    });
  };
  const insideFrac = (e: FreeformElement) => {
    const ix = Math.max(0, Math.min(e.x + e.w, box.x + box.w) - Math.max(e.x, box.x));
    const iy = Math.max(0, Math.min(e.y + e.h, box.y + box.h) - Math.max(e.y, box.y));
    return (ix * iy) / Math.max(1, e.w * e.h);
  };
  // Shapes / OCR text / pictures that the blueprint extracted FROM the photo pixels (gray blobs, red squares,
  // "THOR 2050" ...) would now sit on top of the real photo -> drop them. Large containers and scrims stay.
  const removedIds: string[] = [];
  const textEls = args.elements.filter((e) => e.kind === 'text' && (e.text || '').trim().length > 0);
  const holdsText = (s: FreeformElement) =>
    textEls.some((t) => {
      const cx = t.x + t.w / 2;
      const cy = t.y + t.h / 2;
      return cx >= s.x && cx <= s.x + s.w && cy >= s.y && cy <= s.y + s.h;
    });
  const holdsGroundedText = (s: FreeformElement) =>
    textEls.some((t) => {
      if (!isGroundedText(t)) return false;
      const cx = t.x + t.w / 2;
      const cy = t.y + t.h / 2;
      return cx >= s.x && cx <= s.x + s.w && cy >= s.y && cy <= s.y + s.h;
    });
  const kept = args.elements.filter((e) => {
    // NEVER delete VLM Tier 2 SVG icons (`bp_plan_*`), native containers (`vlm_cont_*`), frames, or scrims!
    if (/^scrim_|^bp_band_|^bp_frame_|^bp_photo_frame_|^bp_plan_|^vlm_cont_/i.test(e.id)) return true;
    // Small TEXTLESS shapes mostly over the photo are photo pixels mis-read as vector boxes (e.g. a red book spine
    // straddling the photo edge) -> drop even when they stick out a little.
    if (
      e.kind === 'shape' &&
      insideFrac(e) >= 0.6 &&
      e.w * e.h < box.w * box.h * 0.15 &&
      !holdsText(e)
    ) {
      removedIds.push(e.id);
      return false;
    }
    if (
      e.kind === 'shape' &&
      insideFrac(e) >= 0.55 &&
      e.w * e.h <= box.w * box.h * 0.96 &&
      !holdsGroundedText(e)
    ) {
      removedIds.push(e.id);
      return false;
    }
    if (insideFrac(e) < 0.85) return true;
    if (e.w * e.h >= box.w * box.h * 0.6 && (e.kind !== 'shape' || holdsGroundedText(e))) return true;
    if (e.kind === 'text') {
      if (isGroundedText(e)) return true;
      removedIds.push(e.id);
      return false;
    }
    if (e.kind === 'shape' || (e.kind === 'image' && e.imageSource !== 'web')) {
      removedIds.push(e.id);
      return false;
    }
    return true;
  });

  const crop = loc.cropRect;
  const hasCrop = Boolean(crop && (crop.left > 0.001 || crop.top > 0.001 || crop.right > 0.001 || crop.bottom > 0.001));
  // Sticker / clip-art whose transparency was flattened onto one flat colour: use the keyed RGBA cut-out so the
  // reference's band / gradient shows through instead of a navy or white box.
  // ZERO-MIRROR CONTRACT: never consume reflected/outpainted paddedDataUrl — always use authentic photo + clean cover crop!
  const cutout = loc.cutoutDataUrl && /^data:image\/png;base64,/.test(loc.cutoutDataUrl) ? loc.cutoutDataUrl : undefined;
  const photoId = args.elementId || 'bp_located_web_photo';

  const inferredBleed = cutout
    ? 'none'
    : resolveElementBleedMode({ kind: 'image', id: photoId, ...box, transparentAsset: false }, kept);
  const inferredRole = resolveImageLayoutRole(
    {
      kind: 'image',
      id: photoId,
      ...box,
      ...(inferredBleed !== 'none' ? { bleedMode: inferredBleed } : {}),
      transparentAsset: Boolean(cutout),
    },
    kept,
  );
  const photoEl: FreeformElement = {
    id: photoId,
    name: cutout ? '联网插画（按参考图定位·透明抠底）' : '联网实景图（按参考图定位）',
    kind: 'image',
    ...(inferredBleed !== 'none' || cutout ? { layoutRole: inferredRole } : {}),
    ...(inferredBleed !== 'none' ? { bleedMode: inferredBleed } : {}),
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    zIndex: 0,
    opacity: 1,
    src: cutout || photo.dataUrl,
    imageSource: 'web',
    ...(photo.sourceUrl ? { sourceUrl: photo.sourceUrl } : {}),
    ...(photo.host ? { sourceHost: photo.host } : {}),
    ...(hasCrop && crop ? { cropRect: crop } : {}),
    fit: 'cover',
    radiusPx: cutout || inferredBleed !== 'none' ? 0 : Math.max(0, Math.round(loc.radiusPx || 0)),
    transparentAsset: Boolean(cutout),
  };

  // Deduplicate any pre-existing photo ID before appending so re-placement NEVER emits duplicate React keys!
  const dedupedKept = dedupeKeptAgainstIncoming(kept, [photoEl]);

  // VLM Sovereignty: NEVER arbitrarily shrink or clamp VLM text boxes upon photo placement.
  return {
    placed: true,
    elements: [photoEl, ...dedupedKept],
    backgroundColor: bg,
    removedIds,
    ...(loc.insetRegions && loc.insetRegions.length > 0 ? { insetRegions: loc.insetRegions } : {}),
  };
}

export function placeExtractedSheetAssetOnSlide(args: {
  elements: FreeformElement[];
  asset: MatchedSheetBitmapAsset;
  backgroundColor: string;
  spec: SlideSpec;
  elementId: string;
  minForegroundZ?: number;
  /** Explicit VLM zLayer for this foreground asset (takes priority over default z heuristic). */
  zLayer?: number;
  /** Optional parent container element ID so the placed asset inherits `parentZ + 1`. */
  parentContainerElId?: string;
  /** Deprecated no-op kept for signature compatibility (photo placement never clamps VLM text). */
  skipTextClamp?: boolean;
  /** When true (Track 1 VLM-First), VLM already adjudicated textDirectives.dropIds so surviving text MUST NOT be deleted even if spec.items is empty! */
  preserveVlmAuthored?: boolean;
  /** Optional explicit VLM bleed mode for this asset. */
  bleedMode?: ElementBleedMode;
  /** Optional explicit VLM photo border decision (AGENTS.md #4: NEVER auto-stamp photo borders unless VLM requests hasBorder=true). */
  photoBorder?: {
    hasBorder?: boolean;
    borderHex?: string;
    borderWidthPx?: number;
  };
  /** Optional VLM clipping mask (`rect`, `roundRect`, `ellipse`, `diamond`, `hexagon`). */
  clipShape?: FreeformElement['clipShape'];
  /** Optional explicit VLM corner radius in px. */
  radiusPx?: number;
  /** Optional VLM drop shadow. */
  shadow?: ElementShadow;
  /** Optional VLM rotation in degrees. */
  rotationDeg?: number;
  /** Optional VLM opacity (0.05..1). */
  opacity?: number;
  /** Optional groupId to preserve VLM parent-child grouping. */
  groupId?: string;
  /** Optional matched VLM planned asset ID so its deferred wireframe placeholder (`bp_vlm_panel_<id>`) is always removed directly. */
  matchedPlanId?: string;
  /** Optional explicit placeholder element ID (e.g. `fa.panelId` or `bp_vlm_panel_<id>`) replaced by this asset. */
  slotElId?: string;
}): { elements: FreeformElement[]; backgroundColor: string } {
  const { asset, spec, elementId } = args;
  const box = {
    x: Math.round(asset.box.x),
    y: Math.round(asset.box.y),
    w: Math.round(asset.box.w),
    h: Math.round(asset.box.h),
  };
  // VLM Color Sovereignty: NEVER overwrite a valid authoritative slide `backgroundColor` with
  // local `asset.surroundHex` (preserves two-tone split layouts); only fall back when missing/invalid.
  const effectiveSlideBg =
    hexLuma(args.backgroundColor) >= 0
      ? args.backgroundColor
      : asset.surroundHex && hexLuma(asset.surroundHex) >= 0
        ? asset.surroundHex
        : args.backgroundColor;

  const specCorpus = JSON.stringify({ ...spec, visual: undefined }).replace(/\s+/g, '');
  const titleElAsset = findPrimaryTitleElement(args.elements, spec.title);
  const subtitleElAsset = findPrimarySubtitleElement(args.elements, spec.subtitle, titleElAsset);
  const isGroundedText = (e: FreeformElement) => {
    const plain = getElementPlainText(e);
    const t = plain.replace(/\s+/g, '');
    if (!t) return false;
    if (specCorpus.includes(t)) return true;
    return isTextGroundedInAuthoritativeSpec(plain, spec, e, {
      titleEl: titleElAsset,
      subtitleEl: subtitleElAsset,
    });
  };
  const insideFrac = (e: FreeformElement) => {
    const ix = Math.max(0, Math.min(e.x + e.w, box.x + box.w) - Math.max(e.x, box.x));
    const iy = Math.max(0, Math.min(e.y + e.h, box.y + box.h) - Math.max(e.y, box.y));
    return (ix * iy) / Math.max(1, e.w * e.h);
  };
  const textEls = args.elements.filter((e) => e.kind === 'text' && (e.text || '').trim().length > 0);
  const holdsGroundedText = (s: FreeformElement) =>
    textEls.some((t) => {
      if (!isGroundedText(t)) return false;
      const cx = t.x + t.w / 2;
      const cy = t.y + t.h / 2;
      return cx >= s.x && cx <= s.x + s.w && cy >= s.y && cy <= s.y + s.h;
    });

  // Protected VLM-authored elements (`bp_plan_*` Tier 2 SVG icons/charts/tables, `vlm_cont_*`, frames, scrims)
  // MUST NEVER be deleted by `replacedSvgIds` when placing an I2I photo/cutout!
  const isProtectedElement = (e: FreeformElement): boolean =>
    /^scrim_|^bp_band_|^bp_frame_|^bp_photo_frame_|^bp_located_|^bp_i2i_asset_|^bp_plan_|^bp_offline_|^vlm_cont_/i.test(
      e.id,
    );

  const directPlaceholderIds = new Set<string>();
  const effectivePlanId = args.matchedPlanId || asset.matchedPlanId;
  if (effectivePlanId) {
    directPlaceholderIds.add(`bp_vlm_panel_${effectivePlanId}`);
    directPlaceholderIds.add(effectivePlanId);
  }
  if (args.slotElId) {
    directPlaceholderIds.add(args.slotElId);
  }

  const replacedSvgIds = new Set<string>();
  for (const e of args.elements) {
    if (isProtectedElement(e)) continue;
    const isDirectPlannedPlaceholder =
      e.kind === 'image' && e.imageSource === 'svg' && directPlaceholderIds.has(e.id);
    if (
      isDirectPlannedPlaceholder ||
      (e.kind === 'image' && e.imageSource === 'svg' && (insideFrac(e) >= 0.45 || rectsIou2d(e, box) >= 0.35))
    ) {
      replacedSvgIds.add(e.id);
    }
  }

  const kept = args.elements.filter((e) => {
    // Check whitelist BEFORE `replacedSvgIds` deletion so VLM Tier 2 icons (`bp_plan_svg_*`) always survive!
    if (isProtectedElement(e)) return true;
    if (replacedSvgIds.has(e.id)) return false;
    if (e.id.startsWith('scrim_blend_')) {
      for (const sid of replacedSvgIds) {
        if (e.id.startsWith(`scrim_blend_${sid}_`) || e.id === `scrim_blend_${sid}`) return false;
      }
    }
    if (
      e.kind === 'shape' &&
      insideFrac(e) >= 0.65 &&
      e.w * e.h <= box.w * box.h * 0.96 &&
      !holdsGroundedText(e)
    ) {
      return false;
    }
    if (insideFrac(e) < 0.85) return true;
    if (e.w * e.h >= box.w * box.h * 0.6 && (e.kind !== 'shape' || holdsGroundedText(e))) return true;
    if (e.kind === 'text') return Boolean(args.preserveVlmAuthored) || isGroundedText(e);
    if (e.kind === 'shape' || (e.kind === 'image' && e.imageSource !== 'web')) return false;
    return true;
  });

  // Resolve parent container zIndex (explicit `parentContainerElId` first, then enclosing card container)
  // so non-cutout I2I images default to `zLayer ?? (parentZ + 1 || 7)` — NEVER `0` buried behind cards!
  let hostParentZ: number | undefined;
  if (args.parentContainerElId) {
    const explicitParent = kept.find((e) => e.id === args.parentContainerElId);
    if (explicitParent) hostParentZ = explicitParent.zIndex ?? 2;
  }
  if (hostParentZ === undefined) {
    const cx = box.x + box.w * 0.5;
    const cy = box.y + box.h * 0.5;
    let smallestArea = Infinity;
    for (const s of kept) {
      if (
        s.kind !== 'shape' ||
        isScrimShape(s) ||
        s.id.startsWith('bp_frame_') ||
        s.id.startsWith('bp_offline_') ||
        (s.w >= 1100 && s.h >= 600)
      ) {
        continue;
      }
      if (cx >= s.x - 4 && cx <= s.x + s.w + 4 && cy >= s.y - 4 && cy <= s.y + s.h + 4) {
        const area = s.w * s.h;
        if (area >= box.w * box.h * 0.9 && area < smallestArea) {
          smallestArea = area;
          hostParentZ = s.zIndex ?? 2;
        }
      }
    }
  }

  // If this extracted asset is an inset sitting inside/over a larger placed background photo, place it above
  // that background photo; for cutouts/regular I2I images, sit above cards (`parentZ + 1` or `7`), NEVER at z=0!
  const overlapsLargerPlacedPhoto = kept.some(
    (e) =>
      e.kind === 'image' &&
      (e.w > 96 || e.h > 96) &&
      e.w * e.h > box.w * box.h * 1.6 &&
      Math.max(0, Math.min(e.x + e.w, box.x + box.w) - Math.max(e.x, box.x)) *
        Math.max(0, Math.min(e.y + e.h, box.y + box.h) - Math.max(e.y, box.y)) >
        box.w * box.h * 0.35,
  );
  const textZValues = kept
    .filter((e) => e.kind === 'text')
    .map((e) => e.zIndex ?? 13);
  const minTextZ = textZValues.length > 0 ? Math.min(...textZValues) : 13;
  const cutoutZ = Math.min(8, Math.max(7, minTextZ - 4));
  const defaultNonCutoutZ = hostParentZ !== undefined ? Math.max(hostParentZ + 1, 3) : 7;
  const baseZ = overlapsLargerPlacedPhoto
    ? Math.max(6, hostParentZ !== undefined ? hostParentZ + 1 : 6)
    : asset.isCutout
      ? Math.max(cutoutZ, hostParentZ !== undefined ? hostParentZ + 1 : cutoutZ)
      : defaultNonCutoutZ;
  const zIndex =
    typeof args.zLayer === 'number' && Number.isFinite(args.zLayer)
      ? clamp(Math.round(args.zLayer), 0, 11)
      : args.minForegroundZ !== undefined
        ? Math.max(args.minForegroundZ, baseZ)
        : baseZ;

  // When placing a non-cutout scenic `bp_i2i_asset_*` (w>=500 && h>=240), prevent any textless solid
  // edge-bleed rect/banner (`h < 25% canvas = 180px`, `z <= asset.z`) overlapping the scenic interior
  // from slicing off the illustration: drop when completely covered (>=95%), else push strictly below asset.
  let effectiveAssetZ = zIndex;
  let scenicFilteredKept = kept;
  if (!asset.isCutout && elementId.startsWith('bp_i2i_asset_') && box.w >= 500 && box.h >= 240) {
    const keptTextEls = kept.filter((e) => e.kind === 'text' && getElementPlainText(e).trim().length > 0);
    const hasLabelTextOrGroup = (sh: FreeformElement): boolean => {
      if (getElementPlainText(sh).trim().length > 0) return true;
      return keptTextEls.some((t) => {
        if (sh.groupId && t.groupId === sh.groupId) return true;
        const cx = t.x + t.w * 0.5;
        const cy = t.y + t.h * 0.5;
        return cx >= sh.x && cx <= sh.x + sh.w && cy >= sh.y && cy <= sh.y + sh.h;
      });
    };
    const nextKept: FreeformElement[] = [];
    for (const el of kept) {
      const isSolidRectBanner =
        el.kind === 'shape' &&
        !isScrimShape(el) &&
        !el.id.startsWith('bp_frame_') &&
        !el.id.startsWith('bp_photo_frame_') &&
        !el.id.startsWith('bp_band_') &&
        !el.id.startsWith('bp_offline_') &&
        (!el.shapeKind || el.shapeKind === 'rect' || el.shapeKind === 'roundRect') &&
        el.fill?.type !== 'none' &&
        (el.fillAlpha ?? 1) > 0.05 &&
        (Boolean(el.fillHex) || Boolean(el.fill));
      if (!isSolidRectBanner) {
        nextKept.push(el);
        continue;
      }
      const touchesLeft = el.x <= 8;
      const touchesRight = el.x + el.w >= 1272;
      const touchesTop = el.y <= 8;
      const touchesBottom = el.y + el.h >= 712;
      const isEdgeBleed =
        (Boolean(el.bleedMode) && el.bleedMode !== 'none') ||
        ((touchesTop || touchesBottom) && (touchesLeft || touchesRight || el.w >= 480)) ||
        ((touchesLeft || touchesRight) && el.w >= 480);
      const elZ = el.zIndex ?? 0;
      if (!isEdgeBleed || el.h >= 720 * 0.25 || elZ > effectiveAssetZ || hasLabelTextOrGroup(el)) {
        nextKept.push(el);
        continue;
      }
      const ix = Math.max(0, Math.min(el.x + el.w, box.x + box.w) - Math.max(el.x, box.x));
      const iy = Math.max(0, Math.min(el.y + el.h, box.y + box.h) - Math.max(el.y, box.y));
      if (ix <= 4 || iy <= 4) {
        nextKept.push(el);
        continue;
      }
      const coveredFrac = (ix * iy) / Math.max(1, el.w * el.h);
      if (coveredFrac >= 0.95) {
        continue;
      }
      if (effectiveAssetZ <= 0) {
        effectiveAssetZ = 1;
      }
      nextKept.push({ ...el, zIndex: Math.min(elZ, effectiveAssetZ - 1) });
    }
    scenicFilteredKept = nextKept;
  }

  // VLM Photo Border Sovereignty: only apply borders when VLM explicitly declared `hasBorder: true`.
  // Edge fading is strictly VLM-authored (`backdropPlan.edgeFadeSides` / `edgeFade`), NEVER auto-injected from OpenCV `asset.edges`.
  const hasExplicitVlmBorder = !asset.isCutout && args.photoBorder?.hasBorder === true;

  // Ensure editable slide text NEVER renders behind extracted cutouts or insets
  for (const e of scenicFilteredKept) {
    if (e.kind === 'text' && (e.zIndex ?? 1) <= effectiveAssetZ) {
      e.zIndex = Math.max(13, effectiveAssetZ + 3);
    }
  }

  const inferredBleed = asset.isCutout
    ? 'none'
    : resolveElementBleedMode(
        {
          kind: 'image',
          id: elementId,
          ...box,
          transparentAsset: false,
          ...(args.bleedMode ? { bleedMode: args.bleedMode } : {}),
        },
        scenicFilteredKept,
      );
  const inferredRole = resolveImageLayoutRole(
    {
      kind: 'image',
      id: elementId,
      ...box,
      ...(inferredBleed !== 'none' ? { bleedMode: inferredBleed } : {}),
      transparentAsset: Boolean(asset.isCutout),
    },
    scenicFilteredKept,
  );
  // AGENTS.md #4 VLM Photo Border Sovereignty: NEVER auto-stamp borders onto bp_i2i_asset_* photos
  // unless VLM explicitly set hasBorder: true!
  const explicitPhotoBorder = hasExplicitVlmBorder
    ? {
        borderHex: args.photoBorder!.borderHex || '#FFFFFF',
        borderWidthPx: clamp(args.photoBorder!.borderWidthPx ?? 2, 1, 10),
        borderAlpha: 0.92,
      }
    : {};

  const explicitRoundRectClip = !asset.isCutout && args.clipShape === 'roundRect';
  const rawCandidateRadius =
    args.radiusPx !== undefined
      ? Math.max(0, Math.round(args.radiusPx))
      : Math.max(0, Math.round(asset.radiusPx || 0));
  const resolvedRadiusPx =
    asset.isCutout || args.clipShape === 'rect'
      ? 0
      : explicitRoundRectClip
        ? rawCandidateRadius > 0
          ? rawCandidateRadius
          : 12
        : inferredBleed !== 'none'
          ? 0
          : rawCandidateRadius;

  const assetCrop = !asset.isCutout ? asset.cropRect : undefined;
  const hasAssetCrop = Boolean(
    assetCrop &&
      (assetCrop.left > 0.001 || assetCrop.top > 0.001 || assetCrop.right > 0.001 || assetCrop.bottom > 0.001) &&
      assetCrop.left + assetCrop.right < 0.96 &&
      assetCrop.top + assetCrop.bottom < 0.96,
  );

  const assetEl: FreeformElement = {
    id: elementId,
    name: asset.isCutout ? '图生图提取插画（透明抠底）' : '图生图提取位图素材',
    kind: 'image',
    ...(inferredBleed !== 'none' || asset.isCutout || args.bleedMode ? { layoutRole: inferredRole } : {}),
    ...(inferredBleed !== 'none' ? { bleedMode: inferredBleed } : args.bleedMode ? { bleedMode: args.bleedMode } : {}),
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    zIndex: effectiveAssetZ,
    opacity: args.opacity !== undefined ? clamp(args.opacity, 0.05, 1) : 1,
    ...(typeof args.rotationDeg === 'number' && Number.isFinite(args.rotationDeg) && args.rotationDeg !== 0
      ? { rotationDeg: args.rotationDeg }
      : {}),
    ...(args.groupId ? { groupId: args.groupId } : {}),
    src: asset.dataUrl,
    imageSource: 'ai',
    ...(hasAssetCrop && assetCrop ? { cropRect: assetCrop } : {}),
    fit: asset.isCutout ? 'contain' : 'cover',
    ...(args.clipShape ? { clipShape: args.clipShape } : {}),
    radiusPx: resolvedRadiusPx,
    ...(args.shadow ? { shadow: args.shadow } : {}),
    transparentAsset: Boolean(asset.isCutout),
    ...explicitPhotoBorder,
  };

  // Deduplicate `elementId` before appending so Vision QA `reextractAssetBox` or repeat placements NEVER produce duplicate React keys!
  const dedupedKept = dedupeKeptAgainstIncoming(scenicFilteredKept, [assetEl]);

  // VLM Sovereignty: NEVER arbitrarily clamp or shrink VLM text boxes upon photo/cutout placement!
  return {
    elements:
      overlapsLargerPlacedPhoto || args.minForegroundZ !== undefined
        ? [...dedupedKept, assetEl]
        : [assetEl, ...dedupedKept],
    backgroundColor: effectiveSlideBg,
  };
}
