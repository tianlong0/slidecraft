import {
  canUseGeminiImageEdit,
  canUseI2IAssetExtraction,
  generateBitmapAssetSheetViaI2I,
  generateLayeredVisualAsset,
  generateTransparentAsset,
  hasExternalImageProvider,
  isGeminiRecitationError,
  isImageGenerationFailed,
  removeTextFromImageViaGemini,
} from '@/lib/ai/image-provider';
import type { PhotoEdgeFade, PlannedForegroundAsset, VisualSlidePlan } from '@/lib/ai/visual-planner';
import {
  buildSlideRealPhotoQuery,
  fetchBestWebImageForQuery,
  type ImageOrientation,
} from '@/lib/ai/web-search';
import {
  alignCleanPlateToReferenceViaPython,
  analyzeBackdropZonesViaPython,
  detectUnresolvedBitmapRegionsViaPython,
  extractRawPerceptionViaPython,
  segmentAndMatchAssetSheetViaPython,
  verifyCleanPlateResidualTextViaPython,
  type MatchedSheetBitmapAsset,
  type PlannedAssetRegionInput,
  type RawSlidePerceptionResult,
} from '@/lib/python/bridge';
import type { AiProviderConfig } from '@/lib/ai/config';
import type { DesignSystem, ElementBleedMode, FreeformElement, SlideSpec } from '@/lib/schema/slide-spec';
import { svgToDataUrl } from '@/lib/visuals/svg-art';
import type { ForwardAuthorSlideParams } from './types';
import { clamp, isRasterDataUrl, isScrimShape, rectsIou2d } from './layout-contract';
import {
  buildCleanMediaSlotPlaceholderSvg,
  isUnhydratedTextBackedCardBackground,
  resolveLocalSlotHostIsDark,
} from './slot-hydration-pass';
import { placeExtractedSheetAssetOnSlide, placeWebPhotoWhereReferenceShowsIt } from './asset-hydration';
import { resolveShadowPreset } from './vlm-author-engine';

export interface I2IExtractionParams {
  elements: FreeformElement[];
  backgroundColor: string;
  resolvedBackgroundDataUrl?: string;
  resolvedBgSource?: 'web' | 'ai' | 'blueprint' | 'svg';
  resolvedBgSourceUrl?: string;
  resolvedBgSourceHost?: string;
  usedBespokeHeroBg: boolean;
  spec: SlideSpec;
  deckTitle: string;
  slideIndex: number;
  language: 'zh-CN' | 'en-US';
  effectiveDs: DesignSystem;
  isContentSlide: boolean;
  isDirectBlueprintCell?: boolean;
  isVlmAuthoritative: boolean;
  isZeroI2INativeSlide: boolean;
  isTexturedFrameSlide: boolean;
  isFullbleedCleanPlateSlide: boolean;
  hasCleanFramePlate: boolean;
  effectiveEnableWebSearch: boolean;
  gridCellRefUrl?: string;
  gridCellVlmRefUrl?: string;
  rawPerception?: RawSlidePerceptionResult;
  visualSlidePlan: VisualSlidePlan | null;
  vlmFirstPlannedI2IAssets?: PlannedForegroundAsset[];
  plannedInnerBoardBox?: { x: number; y: number; w: number; h: number; fillHex?: string; borderHex?: string };
  snappedAssetMetaById: Map<
    string,
    { radiusPx?: number; borderHex?: string; borderWidthPx?: number; snapped: boolean; edgeDriftPx: number }
  >;
  plannedBleedByPanelId?: Map<string, ElementBleedMode>;
  plannedEdgeFadeByPanelId?: Map<string, PhotoEdgeFade>;
  rawContainerIdToElId?: Map<string, string>;
  explicitChildParentContainerMap?: Map<string, string>;
  detectedInsetRegions: Array<{ x: number; y: number; w: number; h: number }>;
  deferredPlaceholderIds: Set<string>;
  i2iCallCount: number;
  maxI2ICalls: number;
  usedWebImages: number;
  aiConfig: AiProviderConfig;
  params: ForwardAuthorSlideParams;
}

export interface I2IExtractionResult {
  elements: FreeformElement[];
  backgroundColor: string;
  resolvedBackgroundDataUrl?: string;
  resolvedBgSource?: 'web' | 'ai' | 'blueprint' | 'svg';
  resolvedBgSourceUrl?: string;
  resolvedBgSourceHost?: string;
  usedBespokeHeroBg: boolean;
  i2iCallCount: number;
  usedWebImages: number;
}

type Rect2d = { x: number; y: number; w: number; h: number };

function rectContainFrac(inner: Rect2d, outer: Rect2d): number {
  const ix = Math.max(0, Math.min(inner.x + inner.w, outer.x + outer.w) - Math.max(inner.x, outer.x));
  const iy = Math.max(0, Math.min(inner.y + inner.h, outer.y + outer.h) - Math.max(inner.y, outer.y));
  return (ix * iy) / Math.max(1, inner.w * inner.h);
}

function trimCutoutFallbackBoxAgainstSideCopy(box: Rect2d, elements: FreeformElement[]): Rect2d {
  let left = box.x;
  let right = box.x + box.w;
  for (const e of elements) {
    if (e.kind !== 'text' && !(e.kind === 'shape' && !isScrimShape(e) && e.w < 960)) continue;
    const overlapY = Math.min(e.y + e.h, box.y + box.h) - Math.max(e.y, box.y);
    if (overlapY <= 12) continue;
    const eRight = e.x + e.w;
    if (e.x < box.x && eRight > box.x && eRight < box.x + box.w * 0.4) {
      left = Math.max(left, Math.ceil(eRight) + 12);
    } else if (eRight > box.x + box.w && e.x < box.x + box.w && e.x > box.x + box.w * 0.6) {
      right = Math.min(right, Math.floor(e.x) - 12);
    }
  }
  return right - left >= 160 ? { x: left, y: box.y, w: right - left, h: box.h } : box;
}

function isLightHexColor(hex?: string): boolean | null {
  if (!hex) return null;
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b >= 165;
}

function mapSlideTextBoxesToTileWork(
  tileBox: Rect2d,
  slideTextBoxes: ReadonlyArray<Rect2d>,
): Rect2d[] {
  const bw = Math.max(1, tileBox.w);
  const bh = Math.max(1, tileBox.h);
  const srcRatio = bw / bh;
  const targetRatio = 1280 / 720;
  const letterboxed = Math.abs(srcRatio - targetRatio) / targetRatio > 0.14;
  const fitScale = letterboxed ? Math.min(1280 / bw, 720 / bh) : 1;
  const workW = letterboxed ? bw * fitScale : 1280;
  const workH = letterboxed ? bh * fitScale : 720;
  const workOx = letterboxed ? (1280 - workW) / 2 : 0;
  const workOy = letterboxed ? (720 - workH) / 2 : 0;
  const sx = workW / bw;
  const sy = workH / bh;
  const out: Rect2d[] = [];
  for (const tb of slideTextBoxes) {
    const ix0 = Math.max(tileBox.x, tb.x);
    const iy0 = Math.max(tileBox.y, tb.y);
    const ix1 = Math.min(tileBox.x + bw, tb.x + tb.w);
    const iy1 = Math.min(tileBox.y + bh, tb.y + tb.h);
    if (ix1 - ix0 < 6 || iy1 - iy0 < 6) continue;
    out.push({
      x: Math.round(workOx + (ix0 - tileBox.x) * sx),
      y: Math.round(workOy + (iy0 - tileBox.y) * sy),
      w: Math.round((ix1 - ix0) * sx),
      h: Math.round((iy1 - iy0) * sy),
    });
  }
  return out;
}

type MatchedSheetAssetWithWhiteMeta = MatchedSheetBitmapAsset & {
  pureWhiteRatio?: number;
  borderWhiteRatio?: number;
  maxEdgeWhiteRatio?: number;
  refWhiteRatio?: number;
};

function hasUnreferencedDarkTileWhiteVoid(meta: MatchedSheetAssetWithWhiteMeta): boolean {
  if (typeof meta.pureWhiteRatio !== 'number') return false;
  if (
    meta.pureWhiteRatio >= 0.20 &&
    (typeof meta.refWhiteRatio !== 'number' || meta.refWhiteRatio < 0.08)
  ) {
    return true;
  }
  if (
    meta.pureWhiteRatio >= 0.03 &&
    (typeof meta.refWhiteRatio !== 'number' || meta.refWhiteRatio < 0.05) &&
    ((typeof meta.borderWhiteRatio === 'number' && meta.borderWhiteRatio >= 0.15) ||
      (typeof meta.maxEdgeWhiteRatio === 'number' && meta.maxEdgeWhiteRatio >= 0.40))
  ) {
    return true;
  }
  return false;
}

export interface OpaqueI2ITileResidualTextGuardParams {
  tileDataUrl: string;
  tileBox: Rect2d;
  slideTextBoxes: ReadonlyArray<Rect2d>;
  slideCopyTexts: ReadonlyArray<string>;
  inSceneExemptBoxes?: ReadonlyArray<Rect2d>;
  verifyCleanPlateFn?: typeof verifyCleanPlateResidualTextViaPython;
  extractPerceptionFn?: typeof extractRawPerceptionViaPython;
}

export interface OpaqueI2ITileResidualTextGuardResult {
  action: 'keep' | 'scrubbed' | 'reject';
  dataUrl: string;
  residualBeforeCount: number;
  residualAfterCount: number;
  matchedSlideCopyCount: number;
  prominentLeakCount: number;
  detectedTexts: string[];
  reason?: string;
}

const RESIDUAL_COPY_STRIP_RE = /[\s·•|—–\-:：,，.。;；!！?？()（）【】[\]「」"'“”‘’/\\]+/g;

function normalizeCopyToken(raw: string): string {
  return raw.replace(RESIDUAL_COPY_STRIP_RE, '');
}

function classifyTileOcrBoxes(
  ocrBoxes: ReadonlyArray<{ x: number; y: number; w: number; h: number; text: string; score?: number }>,
  slideCopyCorpus: string,
  slideCopyCorpusLower: string,
  mappedTileTextBoxes: ReadonlyArray<Rect2d>,
  mappedInSceneExemptBoxes: ReadonlyArray<Rect2d> = [],
): {
  matchedSlideCopyCount: number;
  prominentLeakCount: number;
  overlappedMappedCount: number;
  leakedCount: number;
  detectedTexts: string[];
} {
  let matchedSlideCopyCount = 0;
  let prominentLeakCount = 0;
  let overlappedMappedCount = 0;
  let leakedCount = 0;
  const detectedTexts: string[] = [];

  const matchesSlideCopy = (norm: string, cjkOnly: string, latinOnly: string, box: { w: number; h: number; score?: number }): boolean => {
    if (!slideCopyCorpus) return false;
    if (cjkOnly.length >= 3) {
      if (slideCopyCorpus.includes(cjkOnly)) return true;
      if (cjkOnly.length >= 4) {
        for (let i = 0; i <= cjkOnly.length - 3; i++) {
          if (slideCopyCorpus.includes(cjkOnly.slice(i, i + 3))) return true;
        }
      }
    } else if (cjkOnly.length === 2 && (box.h >= 20 || box.w >= 64) && (box.score ?? 1) >= 0.65) {
      if (slideCopyCorpus.includes(cjkOnly)) return true;
    }
    if (latinOnly.length >= 4) {
      const low = latinOnly.toLowerCase();
      if (slideCopyCorpusLower.includes(low)) return true;
      if (low.length >= 6) {
        for (let i = 0; i <= low.length - 5; i++) {
          if (slideCopyCorpusLower.includes(low.slice(i, i + 5))) return true;
        }
      }
    }
    if (norm.length >= 4 && slideCopyCorpusLower.includes(norm.toLowerCase())) return true;
    return false;
  };

  const overlapsMappedBox = (b: Rect2d): boolean =>
    mappedTileTextBoxes.some((mb) => {
      const ox0 = mb.x - 18;
      const oy0 = mb.y - 14;
      const ox1 = mb.x + mb.w + 18;
      const oy1 = mb.y + mb.h + 14;
      return Math.min(b.x + b.w, ox1) > Math.max(b.x, ox0) && Math.min(b.y + b.h, oy1) > Math.max(b.y, oy0);
    });

  const overlapsExemptBox = (b: Rect2d): boolean =>
    mappedInSceneExemptBoxes.some((eb) => {
      const ox0 = eb.x - 36;
      const oy0 = eb.y - 28;
      const ox1 = eb.x + eb.w + 36;
      const oy1 = eb.y + eb.h + 28;
      return Math.min(b.x + b.w, ox1) > Math.max(b.x, ox0) && Math.min(b.y + b.h, oy1) > Math.max(b.y, oy0);
    });

  for (const b of ocrBoxes) {
    const raw = (b.text || '').trim();
    if (!raw) continue;
    detectedTexts.push(raw);
    const isMappedOverlap = overlapsMappedBox(b);
    if (!isMappedOverlap && overlapsExemptBox(b)) {
      // VLM intentionally kept this physical scene inscription/sign inside the photo (not slide UI text)
      continue;
    }
    const norm = normalizeCopyToken(raw);
    const cjkOnly = norm.replace(/[^\u4e00-\u9fff]/g, '');
    const latinOnly = norm.replace(/[^A-Za-z]/g, '');
    const score = b.score ?? 1;

    const isCopyMatch = matchesSlideCopy(norm, cjkOnly, latinOnly, b);
    const isProminent =
      mappedTileTextBoxes.length > 0 &&
      score >= 0.55 &&
      (b.w >= 100 || b.h >= 24) &&
      (cjkOnly.length >= 4 || latinOnly.length >= 5);

    if (isCopyMatch) matchedSlideCopyCount++;
    if (isProminent) prominentLeakCount++;
    if (isMappedOverlap) overlappedMappedCount++;
    if (isCopyMatch || isProminent || isMappedOverlap) leakedCount++;
  }

  return { matchedSlideCopyCount, prominentLeakCount, overlappedMappedCount, leakedCount, detectedTexts };
}

/**
 * Guards opaque I2I sprite-sheet tiles (`box.w >= 120 && box.h >= 80`) against leaked slide headlines / copy.
 * Clean tiles short-circuit in 1 OCR pass with zero re-encoding; tiles with slide-copy or prominent leaked text
 * are scrubbed (when `residualAfterCount === 0` or no prominent leak survives) or rejected, while preserving
 * tiny natural photographic details (`<= 3` short noisy chars unrelated to slide copy).
 */
export async function guardOpaqueI2ITileResidualText(
  params: OpaqueI2ITileResidualTextGuardParams,
): Promise<OpaqueI2ITileResidualTextGuardResult> {
  const {
    tileDataUrl,
    tileBox,
    slideTextBoxes,
    slideCopyTexts,
    inSceneExemptBoxes = [],
    verifyCleanPlateFn = verifyCleanPlateResidualTextViaPython,
    extractPerceptionFn = extractRawPerceptionViaPython,
  } = params;

  if (tileBox.w < 120 || tileBox.h < 80 || !isRasterDataUrl(tileDataUrl)) {
    return {
      action: 'keep',
      dataUrl: tileDataUrl,
      residualBeforeCount: 0,
      residualAfterCount: 0,
      matchedSlideCopyCount: 0,
      prominentLeakCount: 0,
      detectedTexts: [],
      reason: 'below-size-floor',
    };
  }

  const mappedTileTextBoxes = mapSlideTextBoxesToTileWork(tileBox, slideTextBoxes);
  const mappedInSceneExemptBoxes = mapSlideTextBoxesToTileWork(tileBox, inSceneExemptBoxes);
  const slideCopyCorpus = slideCopyTexts.map((t) => normalizeCopyToken(t)).filter(Boolean).join('|');
  const slideCopyCorpusLower = slideCopyCorpus.toLowerCase();

  let verifiedTile: Awaited<ReturnType<typeof verifyCleanPlateResidualTextViaPython>>;
  try {
    // Pass empty textBoxes so leaked slide headlines ANYWHERE on the tile (even far outside local tileBox) are caught.
    verifiedTile = await verifyCleanPlateFn({
      cleanPlateBase64: tileDataUrl,
      textBoxes: [],
    });
  } catch {
    return {
      action: 'keep',
      dataUrl: tileDataUrl,
      residualBeforeCount: 0,
      residualAfterCount: 0,
      matchedSlideCopyCount: 0,
      prominentLeakCount: 0,
      detectedTexts: [],
      reason: 'worker-unavailable',
    };
  }

  if (verifiedTile.residualBeforeCount <= 0) {
    return {
      action: 'keep',
      dataUrl: tileDataUrl,
      residualBeforeCount: 0,
      residualAfterCount: 0,
      matchedSlideCopyCount: 0,
      prominentLeakCount: 0,
      detectedTexts: [],
      reason: 'clean-tile',
    };
  }

  const hasHeavyResidualSlab =
    mappedTileTextBoxes.length > 0
      ? verifiedTile.residualBeforeCount >= 5 || verifiedTile.residualAfterCount >= 3
      : verifiedTile.residualBeforeCount >= 6 || verifiedTile.residualAfterCount >= 3;
  if (hasHeavyResidualSlab) {
    return {
      action: 'reject',
      dataUrl: tileDataUrl,
      residualBeforeCount: verifiedTile.residualBeforeCount,
      residualAfterCount: verifiedTile.residualAfterCount,
      matchedSlideCopyCount: 0,
      prominentLeakCount: verifiedTile.residualBeforeCount,
      detectedTexts: [],
      reason: 'heavy-residual-text-slab',
    };
  }

  let beforeCls: ReturnType<typeof classifyTileOcrBoxes> | null = null;
  try {
    const percBefore = await extractPerceptionFn({
      imageBase64: tileDataUrl,
      minOcrScore: 0.45,
      includeSomOverlay: false,
    });
    beforeCls = classifyTileOcrBoxes(
      percBefore.ocrBoxes || [],
      slideCopyCorpus,
      slideCopyCorpusLower,
      mappedTileTextBoxes,
      mappedInSceneExemptBoxes,
    );
  } catch {
    beforeCls = null;
  }

  if (beforeCls) {
    // Only tiny natural photographic details (<= 3 noisy chars unrelated to slide copy & outside mapped text) -> keep untouched!
    if (beforeCls.leakedCount === 0) {
      return {
        action: 'keep',
        dataUrl: tileDataUrl,
        residualBeforeCount: verifiedTile.residualBeforeCount,
        residualAfterCount: verifiedTile.residualAfterCount,
        matchedSlideCopyCount: 0,
        prominentLeakCount: 0,
        detectedTexts: beforeCls.detectedTexts,
        reason: 'natural-photo-micro-detail',
      };
    }

    if (verifiedTile.scrubbed && verifiedTile.dataUrl && verifiedTile.residualAfterCount === 0) {
      return {
        action: 'scrubbed',
        dataUrl: verifiedTile.dataUrl,
        residualBeforeCount: verifiedTile.residualBeforeCount,
        residualAfterCount: 0,
        matchedSlideCopyCount: beforeCls.matchedSlideCopyCount,
        prominentLeakCount: beforeCls.prominentLeakCount,
        detectedTexts: beforeCls.detectedTexts,
        reason: 'scrubbed-leaked-text-cleanly',
      };
    }

    if (verifiedTile.scrubbed && verifiedTile.dataUrl && verifiedTile.residualAfterCount >= 1) {
      let afterCls: ReturnType<typeof classifyTileOcrBoxes> | null = null;
      try {
        const percAfter = await extractPerceptionFn({
          imageBase64: verifiedTile.dataUrl,
          minOcrScore: 0.45,
          includeSomOverlay: false,
        });
        afterCls = classifyTileOcrBoxes(
          percAfter.ocrBoxes || [],
          slideCopyCorpus,
          slideCopyCorpusLower,
          mappedTileTextBoxes,
          mappedInSceneExemptBoxes,
        );
      } catch {
        afterCls = null;
      }
      if (!afterCls || afterCls.matchedSlideCopyCount >= 1 || afterCls.prominentLeakCount >= 1) {
        return {
          action: 'reject',
          dataUrl: tileDataUrl,
          residualBeforeCount: verifiedTile.residualBeforeCount,
          residualAfterCount: verifiedTile.residualAfterCount,
          matchedSlideCopyCount: beforeCls.matchedSlideCopyCount,
          prominentLeakCount: beforeCls.prominentLeakCount,
          detectedTexts: beforeCls.detectedTexts,
          reason: 'leaked-text-persisted-after-scrub',
        };
      }
      return {
        action: 'scrubbed',
        dataUrl: verifiedTile.dataUrl,
        residualBeforeCount: verifiedTile.residualBeforeCount,
        residualAfterCount: verifiedTile.residualAfterCount,
        matchedSlideCopyCount: beforeCls.matchedSlideCopyCount,
        prominentLeakCount: beforeCls.prominentLeakCount,
        detectedTexts: beforeCls.detectedTexts,
        reason: 'scrubbed-leaked-text-only-micro-detail-left',
      };
    }

    return {
      action: 'reject',
      dataUrl: tileDataUrl,
      residualBeforeCount: verifiedTile.residualBeforeCount,
      residualAfterCount: verifiedTile.residualAfterCount,
      matchedSlideCopyCount: beforeCls.matchedSlideCopyCount,
      prominentLeakCount: beforeCls.prominentLeakCount,
      detectedTexts: beforeCls.detectedTexts,
      reason: 'unscrubbed-leaked-text',
    };
  }

  // Fallback when OCR perception inspection is unavailable: count-based conservative scrub/reject
  if (mappedTileTextBoxes.length > 0 && verifiedTile.residualAfterCount >= 1) {
    return {
      action: 'reject',
      dataUrl: tileDataUrl,
      residualBeforeCount: verifiedTile.residualBeforeCount,
      residualAfterCount: verifiedTile.residualAfterCount,
      matchedSlideCopyCount: 0,
      prominentLeakCount: verifiedTile.residualBeforeCount,
      detectedTexts: [],
      reason: 'fallback-residual-persisted',
    };
  }
  if (verifiedTile.scrubbed && verifiedTile.dataUrl && verifiedTile.residualAfterCount === 0) {
    return {
      action: 'scrubbed',
      dataUrl: verifiedTile.dataUrl,
      residualBeforeCount: verifiedTile.residualBeforeCount,
      residualAfterCount: 0,
      matchedSlideCopyCount: 0,
      prominentLeakCount: verifiedTile.residualBeforeCount,
      detectedTexts: [],
      reason: 'fallback-scrubbed-cleanly',
    };
  }
  return {
    action: 'keep',
    dataUrl: tileDataUrl,
    residualBeforeCount: verifiedTile.residualBeforeCount,
    residualAfterCount: verifiedTile.residualAfterCount,
    matchedSlideCopyCount: 0,
    prominentLeakCount: 0,
    detectedTexts: [],
    reason: 'fallback-keep',
  };
}

/**
 * Filters segmented I2I asset-sheet matches before placement on the slide.
 * Never lets empty `placedPhotoBoxes` bypass ROI / OCR-overlap validation when VLM planned explicit I2I slots,
 * preventing leaked text bitmaps (e.g. rogue sprites pasted into text cards) from landing on the canvas.
 */
export function filterSafeExtractedSheetAssets(params: {
  assets: MatchedSheetBitmapAsset[];
  explicitI2IIdSet: Set<string>;
  isVlmAuthoritative: boolean;
  explicitI2IAssetCount: number;
  unresolvedPlannedBoxes: Rect2d[];
  targetRegions: Rect2d[];
  placedPhotoBoxes: Rect2d[];
  detectedInsetRegions: Rect2d[];
  nonDroppedOcrBoxes: Rect2d[];
  isLightCanvas?: boolean;
}): MatchedSheetBitmapAsset[] {
  const {
    assets,
    explicitI2IIdSet,
    isVlmAuthoritative,
    explicitI2IAssetCount,
    unresolvedPlannedBoxes,
    targetRegions,
    placedPhotoBoxes,
    detectedInsetRegions,
    nonDroppedOcrBoxes,
    isLightCanvas,
  } = params;

  const heavilyOverlapsNonDroppedOcr = (ab: Rect2d): boolean => {
    if (nonDroppedOcrBoxes.length === 0) return false;
    const abArea = Math.max(1, ab.w * ab.h);
    let totalOcrInter = 0;
    for (const tb of nonDroppedOcrBoxes) {
      const ix = Math.max(0, Math.min(ab.x + ab.w, tb.x + tb.w) - Math.max(ab.x, tb.x));
      const iy = Math.max(0, Math.min(ab.y + ab.h, tb.y + tb.h) - Math.max(ab.y, tb.y));
      const inter = ix * iy;
      if (inter <= 0) continue;
      totalOcrInter += inter;
      const tbArea = Math.max(1, tb.w * tb.h);
      if (
        inter / abArea >= 0.45 ||
        rectsIou2d(ab, tb) >= 0.45 ||
        (inter / tbArea >= 0.45 && abArea <= tbArea * 4.5)
      ) {
        return true;
      }
    }
    return totalOcrInter / abArea >= 0.45;
  };

  return assets.filter((asset) => {
    const ab = asset.box;
    // Reject large opaque tiles carrying massive unreferenced pure-white voids on dark slides
    // (never allow a #FFFFFF sheet slab to wipe out white headlines on dark slides, even if planned!).
    if (isLightCanvas === false && !asset.isCutout && ab.w >= 480 && ab.h >= 280) {
      const meta = asset as MatchedSheetAssetWithWhiteMeta;
      if (hasUnreferencedDarkTileWhiteVoid(meta)) {
        return false;
      }
    }
    // Authoritative VLM foreground i2i-sheet assets ALWAYS pass through on top of full-bleed backdrops!
    if (asset.matchedPlanId && explicitI2IIdSet.has(asset.matchedPlanId)) {
      return true;
    }
    // Unmatched sprites must NEVER paste leaked text bitmaps over non-dropped OCR boxes!
    if (!asset.matchedPlanId && heavilyOverlapsNonDroppedOcr(ab)) {
      return false;
    }
    // When VLM authoritatively planned explicit I2I slots, NEVER bypass ROI checks just because placedPhotoBoxes is empty!
    if (isVlmAuthoritative && explicitI2IAssetCount > 0 && !asset.matchedPlanId) {
      const hitsPlannedRoi = unresolvedPlannedBoxes.some(
        (pr) =>
          rectsIou2d(ab, pr) >= 0.22 ||
          rectContainFrac(ab, pr) >= 0.45 ||
          rectContainFrac(pr, ab) >= 0.45,
      );
      if (!hitsPlannedRoi) return false;
    }
    if (placedPhotoBoxes.length === 0) return true;
    const hitsUnresolved = targetRegions.some(
      (ur) =>
        rectsIou2d(ab, ur) >= 0.22 ||
        rectContainFrac(ab, ur) >= 0.45 ||
        rectContainFrac(ur, ab) >= 0.45,
    );
    if (!hitsUnresolved && !asset.matchedPlanId) return false;
    const overlapsPlaced = placedPhotoBoxes.some(
      (pb) =>
        rectsIou2d(ab, pb) >= 0.40 ||
        rectContainFrac(ab, pb) >= 0.35 ||
        rectContainFrac(pb, ab) >= 0.55,
    );
    if (overlapsPlaced) {
      const backedByInset = detectedInsetRegions.some(
        (ir) => rectsIou2d(ab, ir) >= 0.25 || rectContainFrac(ab, ir) >= 0.55,
      );
      if (!backedByInset) return false;
    }
    return true;
  });
}

/**
 * Pass E3: Image-to-Image Bitmap Asset Extraction & Crop-Place (STRICTLY ZERO reference cropping!).
 *
 * Handles:
 *  - Clean-plate soft-hero extraction & Gemini IMAGE_RECITATION web-photo fallback
 *  - Batched #FFFFFF sprite-sheet extraction + segmentation + repeated-icon tiling
 *  - Targeted completeness retry within strict max-2 I2I call budget
 *  - Graceful Vision-key-only native vector fallback when no I2I key is configured
 *  - Deferred SVG placeholder cleanup and late VLM `photoFraming` directives
 */
export async function runI2IAssetExtractionPass(
  input: I2IExtractionParams,
): Promise<I2IExtractionResult> {
  let {
    elements,
    backgroundColor,
    resolvedBackgroundDataUrl,
    resolvedBgSource,
    resolvedBgSourceUrl,
    resolvedBgSourceHost,
    usedBespokeHeroBg,
    i2iCallCount,
    usedWebImages,
  } = input;
  const {
    spec,
    deckTitle,
    slideIndex,
    language,
    effectiveDs,
    isContentSlide,
    isDirectBlueprintCell,
    isVlmAuthoritative,
    isZeroI2INativeSlide,
    isTexturedFrameSlide,
    isFullbleedCleanPlateSlide,
    hasCleanFramePlate,
    effectiveEnableWebSearch,
    gridCellRefUrl,
    gridCellVlmRefUrl,
    rawPerception,
    visualSlidePlan,
    vlmFirstPlannedI2IAssets,
    plannedInnerBoardBox,
    snappedAssetMetaById,
    plannedBleedByPanelId,
    plannedEdgeFadeByPanelId,
    rawContainerIdToElId,
    explicitChildParentContainerMap,
    detectedInsetRegions,
    deferredPlaceholderIds,
    maxI2ICalls,
    aiConfig,
    params,
  } = input;

  // Consolidate explicit VLM i2i-sheet assets + any unplaced Track-1 foreground assets (e.g. web-photo assets
  // deferred when web search is disabled) so `vlmFirstAssembly.plannedI2IAssets` is actively consumed!
  const explicitI2IById = new Map<string, PlannedForegroundAsset>();
  for (const a of visualSlidePlan?.foregroundAssets || []) {
    if (a.source === 'i2i-sheet') explicitI2IById.set(a.id, a);
  }
  for (const a of vlmFirstPlannedI2IAssets || []) {
    if (!explicitI2IById.has(a.id)) explicitI2IById.set(a.id, a);
  }
  const allExplicitI2IAssets = Array.from(explicitI2IById.values());
  const explicitI2IIdSet = new Set(explicitI2IById.keys());
  const placedElIdToFa = new Map<string, PlannedForegroundAsset>();
  const allPlannedForegroundAssets: PlannedForegroundAsset[] = [
    ...(visualSlidePlan?.foregroundAssets || []),
    ...(vlmFirstPlannedI2IAssets || []).filter(
      (a) => !(visualSlidePlan?.foregroundAssets || []).some((f) => f.id === a.id),
    ),
  ];
  const plannedFaById = new Map<string, PlannedForegroundAsset>(
    allPlannedForegroundAssets.map((a) => [a.id, a]),
  );

  const resolveMatchedForegroundAsset = (
    matchedPlanId: string | undefined,
    box: { x: number; y: number; w: number; h: number },
  ): PlannedForegroundAsset | undefined => {
    if (matchedPlanId && plannedFaById.has(matchedPlanId)) {
      return plannedFaById.get(matchedPlanId);
    }
    let best: PlannedForegroundAsset | undefined;
    let bestIou = 0.45;
    for (const fa of allPlannedForegroundAssets) {
      if (fa.source === 'svg-icon') continue;
      const ov = rectsIou2d(box, fa.approxBox);
      if (ov > bestIou) {
        bestIou = ov;
        best = fa;
      }
      if (fa.repeatedInstances) {
        for (const rb of fa.repeatedInstances) {
          const rov = rectsIou2d(box, rb);
          if (rov > bestIou) {
            bestIou = rov;
            best = fa;
          }
        }
      }
    }
    return best;
  };

  const resolveVlmPlacementOptionsForFa = (fa: PlannedForegroundAsset | undefined) => {
    if (!fa) {
      return {
        bleedMode: undefined as ElementBleedMode | undefined,
        photoBorder: undefined as { hasBorder?: boolean; borderHex?: string; borderWidthPx?: number } | undefined,
        clipShape: undefined as FreeformElement['clipShape'],
        radiusPx: undefined as number | undefined,
        shadow: undefined as FreeformElement['shadow'],
        zLayer: undefined as number | undefined,
        rotationDeg: undefined as number | undefined,
        opacity: undefined as number | undefined,
        parentContainerElId: undefined as string | undefined,
      };
    }
    const snapMeta = snappedAssetMetaById.get(fa.id);
    const bleedMode =
      fa.bleedMode ??
      plannedBleedByPanelId?.get(fa.id) ??
      plannedBleedByPanelId?.get(`bp_vlm_panel_${fa.id}`);
    const vlmHasBorder =
      fa.hasBorder === true ||
      (fa.hasBorder !== false &&
        (Boolean(fa.borderHex) || (fa.borderWidthPx !== undefined && fa.borderWidthPx > 0)));
    const photoBorder = vlmHasBorder
      ? {
          hasBorder: true,
          borderHex: fa.borderHex || (snapMeta?.snapped ? snapMeta.borderHex : undefined),
          borderWidthPx: fa.borderWidthPx ?? (snapMeta?.snapped ? snapMeta.borderWidthPx : undefined),
        }
      : fa.hasBorder === false
        ? { hasBorder: false }
        : undefined;
    const cornerRadFallback =
      fa.cornerRadii && fa.cornerRadii.length === 4
        ? Math.max(0, Math.round(Math.max(...fa.cornerRadii.map((v) => Number(v) || 0))))
        : undefined;
    const radiusPx =
      fa.radiusPx !== undefined
        ? fa.radiusPx
        : cornerRadFallback !== undefined
          ? cornerRadFallback
          : snapMeta?.snapped && snapMeta.radiusPx !== undefined
            ? snapMeta.radiusPx
            : undefined;
    const parentContainerElId = fa.parentId ? rawContainerIdToElId?.get(fa.parentId) : undefined;
    return {
      bleedMode,
      photoBorder,
      clipShape: fa.clipShape,
      radiusPx,
      shadow: resolveShadowPreset(fa.shadow),
      zLayer: fa.zLayer,
      rotationDeg: fa.rotationDeg,
      opacity: fa.opacity,
      parentContainerElId,
    };
  };

  const isStylizedNonPhotoSlide =
    visualSlidePlan?.visualStyle === 'stylized-illustration' ||
    visualSlidePlan?.visualStyle === 'game-ui-textured' ||
    visualSlidePlan?.visualStyle === 'ornate-framed';
  const canFallbackToWebOnI2IFailure =
    effectiveEnableWebSearch ||
    (Boolean(params.enableWebSearch) &&
      params.deckVisualPlan?.allowWebSearchDefault !== false &&
      !isStylizedNonPhotoSlide);

  const emitWireframeSlotForPlannedAsset = (
    fa: PlannedForegroundAsset,
    rawBox: Rect2d,
    rIdx: number,
    instanceCount: number,
  ): boolean => {
    const adjBox =
      fa.kind === 'illustration-cutout' ? trimCutoutFallbackBoxAgainstSideCopy(rawBox, elements) : rawBox;
    const ix = clamp(Math.round(adjBox.x), 4, 1264);
    const iy = clamp(Math.round(adjBox.y), 4, 704);
    const iw = clamp(Math.round(adjBox.w), 16, 1280 - ix);
    const ih = clamp(Math.round(adjBox.h), 16, 720 - iy);
    const isSmallIcon = fa.kind === 'small-icon' || (iw <= 96 && ih <= 96);
    const snapMeta = snappedAssetMetaById.get(fa.id);
    const faOpts = resolveVlmPlacementOptionsForFa(fa);
    const slotZ =
      typeof faOpts.zLayer === 'number'
        ? clamp(Math.round(faOpts.zLayer), 0, 15)
        : isSmallIcon
          ? 8
          : 6;
    const vecElId = instanceCount > 1 ? `bp_vlm_vec_${fa.id}_${rIdx + 1}` : `bp_vlm_vec_${fa.id}`;
    const probeSlot: FreeformElement = {
      id: vecElId,
      kind: 'image',
      x: ix,
      y: iy,
      w: iw,
      h: ih,
      zIndex: slotZ,
      opacity: faOpts.opacity ?? 1,
    };
    if (isUnhydratedTextBackedCardBackground(probeSlot, elements)) return false;
    const slotIsDark = resolveLocalSlotHostIsDark(
      { x: ix, y: iy, w: iw, h: ih, zIndex: slotZ },
      elements,
      effectiveDs.isDark,
    );
    const slotRadius = faOpts.radiusPx ?? snapMeta?.radiusPx ?? (isSmallIcon ? 6 : 10);
    const svgMarkup = buildCleanMediaSlotPlaceholderSvg({
      width: iw,
      height: ih,
      radiusPx: slotRadius,
      isDark: slotIsDark,
      accentHex: slotIsDark ? effectiveDs.palette.accent : undefined,
    });
    elements.push({
      ...probeSlot,
      name: `待替换素材槽：${fa.description.slice(0, 18)}`,
      ...(faOpts.bleedMode ? { bleedMode: faOpts.bleedMode } : {}),
      ...(faOpts.rotationDeg ? { rotationDeg: faOpts.rotationDeg } : {}),
      svgMarkup,
      src: svgToDataUrl(svgMarkup),
      imageSource: 'svg',
      fit: 'cover',
      ...(faOpts.clipShape ? { clipShape: faOpts.clipShape } : {}),
      radiusPx: slotRadius,
      ...(faOpts.shadow ? { shadow: faOpts.shadow } : {}),
      transparentAsset: false,
      imageSlotPrompt: fa.description,
    });
    placedElIdToFa.set(vecElId, fa);
    if (faOpts.parentContainerElId && explicitChildParentContainerMap) {
      explicitChildParentContainerMap.set(vecElId, faOpts.parentContainerElId);
    }
    return true;
  };

  if (
    !isZeroI2INativeSlide &&
    isDirectBlueprintCell &&
    gridCellRefUrl &&
    isRasterDataUrl(gridCellRefUrl) &&
    (canUseI2IAssetExtraction(aiConfig) || Boolean(params.extractAssetSheetOverride))
  ) {
    try {
      const textElsNow = elements.filter((e) => e.kind === 'text' && (e.text || '').trim().length > 0);
      const specCorpusNow = JSON.stringify({ ...spec, visual: undefined }).replace(/\s+/g, '');
      const placedPhotoBoxes: Array<{ x: number; y: number; w: number; h: number }> = [];
      // CRITICAL P0 FIX: When VLM explicitly declared foreground `i2i-sheet` assets on a full-bleed
      // backdrop slide (e.g. Minecraft cave + hearts/chicken/monsters, or cover + characters), NEVER
      // push full-canvas `{0,0,1280,720}` into `placedPhotoBoxes` — otherwise `detectUnresolvedBitmapRegions`,
      // `segmentAndMatchAssetSheet`, and `safeAssets` wipe out 100% of extracted foreground sprites!
      const hasExplicitForegroundI2I = allExplicitI2IAssets.length > 0;
      if (
        resolvedBackgroundDataUrl &&
        resolvedBgSource !== 'svg' &&
        !hasCleanFramePlate &&
        !hasExplicitForegroundI2I
      ) {
        placedPhotoBoxes.push({ x: 0, y: 0, w: 1280, h: 720 });
      } else {
        for (const el of elements) {
          if (
            el.kind === 'image' &&
            (el.w > 96 || el.h > 96) &&
            !(hasExplicitForegroundI2I && el.w >= 1150 && el.h >= 620) &&
            el.imageSource !== 'svg' &&
            el.id !== 'bp_hero_vec_scene' &&
            isRasterDataUrl(el.src)
          ) {
            placedPhotoBoxes.push({ x: el.x, y: el.y, w: el.w, h: el.h });
          }
        }
      }

      const boxCoveredByPlaced = (b: { x: number; y: number; w: number; h: number }) =>
        placedPhotoBoxes.some((pb) => {
          const ix = Math.max(0, Math.min(b.x + b.w, pb.x + pb.w) - Math.max(b.x, pb.x));
          const iy = Math.max(0, Math.min(b.y + b.h, pb.y + pb.h) - Math.max(b.y, pb.y));
          const inter = ix * iy;
          return rectsIou2d(b, pb) >= 0.30 || inter / Math.max(1, b.w * b.h) >= 0.55;
        });

      const explicitI2IAssets = allExplicitI2IAssets;
      const unplacedWebPhotoAssets = (visualSlidePlan?.foregroundAssets || []).filter(
        (a) => a.source === 'web-photo' && !explicitI2IIdSet.has(a.id) && !boxCoveredByPlaced(a.approxBox),
      );
      const plannedI2IAssets = [...explicitI2IAssets, ...unplacedWebPhotoAssets];
      const allowSmallIcons = explicitI2IAssets.some(
        (a) => a.kind === 'small-icon' || Math.min(a.approxBox.w, a.approxBox.h) < 76,
      );
      const plannedRegionsForPy: PlannedAssetRegionInput[] = plannedI2IAssets.map((a) => ({
        id: a.id,
        kind: a.kind,
        ...(a.keepSlotFrame ? { keepSlotFrame: true } : {}),
        x: a.approxBox.x,
        y: a.approxBox.y,
        w: a.approxBox.w,
        h: a.approxBox.h,
        ...(a.repeatedInstances && a.repeatedInstances.length > 0
          ? { repeatedInstances: a.repeatedInstances }
          : {}),
      }));

      const cardBoxesNow = elements
        .filter((e) => e.kind === 'shape' && !isScrimShape(e) && !e.id.startsWith('bp_offline_') && e.w >= 48 && e.h >= 36)
        .map((s) => {
          const kids = textElsNow.filter((t) => {
            const cx = t.x + t.w / 2;
            const cy = t.y + t.h / 2;
            return cx >= s.x && cx <= s.x + s.w && cy >= s.y && cy <= s.y + s.h;
          });
          const hasGrounded = kids.some((t) => {
            const nt = (t.text || '').replace(/\s+/g, '');
            return nt.length > 0 && specCorpusNow.includes(nt);
          });
          return {
            x: s.x,
            y: s.y,
            w: s.w,
            h: s.h,
            enclosedTextCount: kids.length,
            hasGroundedText: hasGrounded,
          };
        });

      const droppedOcrIdSet = new Set(visualSlidePlan?.textDirectives?.dropIds || []);
      const nonDroppedOcrBoxes =
        rawPerception?.ocrBoxes && rawPerception.ocrBoxes.length > 0
          ? rawPerception.ocrBoxes
              .filter((t) => !droppedOcrIdSet.has(t.id))
              .map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }))
          : textElsNow.map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }));
      const refTextBoxesForDetection =
        rawPerception?.ocrBoxes && rawPerception.ocrBoxes.length > 0
          ? rawPerception.ocrBoxes.map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }))
          : textElsNow.map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }));

      const unresolved = await detectUnresolvedBitmapRegionsViaPython({
        imageBase64: gridCellRefUrl,
        textBoxes: refTextBoxesForDetection,
        cardBoxes: cardBoxesNow,
        placedPhotoBoxes,
        insetRegions: detectedInsetRegions,
        stripChrome: isContentSlide && params.referenceHasChrome !== false,
        allowSmallIcons,
        ...(plannedRegionsForPy.length > 0 ? { plannedRegions: plannedRegionsForPy } : {}),
        ...(plannedInnerBoardBox
          ? {
              innerBoardBox: {
                x: plannedInnerBoardBox.x,
                y: plannedInnerBoardBox.y,
                w: plannedInnerBoardBox.w,
                h: plannedInnerBoardBox.h,
                fillHex: plannedInnerBoardBox.fillHex,
              },
            }
          : {}),
        hasCleanFramePlate,
        vlmAuthoritative: isVlmAuthoritative,
      });

      const hasWorkToExtract =
        (unresolved.hasUnresolvedBitmaps && unresolved.regions.length > 0) ||
        (plannedI2IAssets.length > 0 && !(isFullbleedCleanPlateSlide && explicitI2IAssets.length === 0));

      let hadI2IFailure = false;
      let i2iPolicyBlocked = false;
      if (hasWorkToExtract && i2iCallCount < maxI2ICalls) {
        const hasNoPlacedRealPhotoYet = placedPhotoBoxes.length === 0 && !resolvedBackgroundDataUrl;
        const effectiveArchetype = spec.sourceArchetype || spec.archetype;
        const isLightCanvas =
          visualSlidePlan?.backdropPlan?.canvasPolarity === 'light'
            ? true
            : visualSlidePlan?.backdropPlan?.canvasPolarity === 'dark'
              ? false
              : (isLightHexColor(backgroundColor) ?? !effectiveDs.isDark);
        const isDarkScenicHeroArchetype =
          effectiveArchetype === 'hero-cover' ||
          effectiveArchetype === 'closing-cta' ||
          effectiveArchetype === 'fullbleed-visual' ||
          effectiveArchetype === 'split-editorial' ||
          effectiveArchetype === 'magazine-asymmetric' ||
          visualSlidePlan?.layoutPattern === 'split-hero';
        const isHeroOrSplitArchetype =
          isDarkScenicHeroArchetype || effectiveArchetype === 'section-divider';
        const singleHeroAsset =
          plannedI2IAssets.length === 1 &&
          plannedI2IAssets[0].kind !== 'small-icon' &&
          !plannedI2IAssets[0].keepSlotFrame
            ? plannedI2IAssets[0]
            : null;
        const singleHeroArea = singleHeroAsset ? singleHeroAsset.approxBox.w * singleHeroAsset.approxBox.h : 0;
        const singleFullCanvasPlannedAsset =
          singleHeroAsset && singleHeroAsset.approxBox.w >= 1150 && singleHeroAsset.approxBox.h >= 620
            ? singleHeroAsset
            : null;
        const singleDarkLargeScenicHero =
          !isLightCanvas &&
          singleHeroAsset &&
          (singleHeroArea >= 1280 * 720 * 0.55 || (isDarkScenicHeroArchetype && singleHeroArea >= 1280 * 720 * 0.4))
            ? singleHeroAsset
            : null;
        const cleanPlatePlannedAsset = singleFullCanvasPlannedAsset ?? singleDarkLargeScenicHero;
        const hasSingleFullCanvasUnresolved =
          plannedRegionsForPy.length === 0 &&
          unresolved.hasFullBleedHero &&
          unresolved.regions.length === 1;
        const isSingleSoftHeroBackdrop =
          hasNoPlacedRealPhotoYet &&
          !hasCleanFramePlate &&
          (isHeroOrSplitArchetype || cleanPlatePlannedAsset !== null) &&
          (hasSingleFullCanvasUnresolved || cleanPlatePlannedAsset !== null) &&
          canUseGeminiImageEdit(aiConfig);

        let handledAsCleanPlate = false;
        if (isSingleSoftHeroBackdrop && !params.extractAssetSheetOverride) {
          const cleanRes = await removeTextFromImageViaGemini(gridCellRefUrl, aiConfig, {
            force16x9Aspect: true,
            preserveMargins: isContentSlide,
            paletteBgHex: backgroundColor,
          });
          i2iCallCount++;
          if (cleanRes.dataUrl) {
            let finalCleanPlateUrl = cleanRes.dataUrl;
            try {
              const alignedPlate = await alignCleanPlateToReferenceViaPython({
                referenceBase64: gridCellRefUrl,
                cleanPlateBase64: cleanRes.dataUrl,
                textBoxes: refTextBoxesForDetection,
              });
              if (alignedPlate.aligned && alignedPlate.dataUrl) finalCleanPlateUrl = alignedPlate.dataUrl;
            } catch {
              // Non-fatal
            }
            try {
              const verifiedPlate = await verifyCleanPlateResidualTextViaPython({
                cleanPlateBase64: finalCleanPlateUrl,
                textBoxes: refTextBoxesForDetection,
              });
              if (verifiedPlate.dataUrl) finalCleanPlateUrl = verifiedPlate.dataUrl;
            } catch {
              // Non-fatal
            }
            elements = elements.filter(
              (e) => e.id !== 'bp_hero_vec_scene' && e.id !== 'scrim_blend_hero_vec',
            );
            if (cleanPlatePlannedAsset) {
              const slotIdsToClear = new Set<string>([
                `bp_vlm_panel_${cleanPlatePlannedAsset.id}`,
                ...(cleanPlatePlannedAsset.panelId ? [cleanPlatePlannedAsset.panelId] : []),
              ]);
              for (const sid of slotIdsToClear) deferredPlaceholderIds.delete(sid);
              elements = elements.filter(
                (e) => !(e.kind === 'image' && e.imageSource === 'svg' && slotIdsToClear.has(e.id)),
              );
            }
            resolvedBackgroundDataUrl = finalCleanPlateUrl;
            resolvedBgSource = 'ai';
            usedBespokeHeroBg = true;
            handledAsCleanPlate = true;
          } else {
            if (isImageGenerationFailed(cleanRes)) {
              hadI2IFailure = true;
              if (isGeminiRecitationError(cleanRes)) i2iPolicyBlocked = true;
            }
            if (
              isImageGenerationFailed(cleanRes) &&
              canFallbackToWebOnI2IFailure &&
              (hasSingleFullCanvasUnresolved || Boolean(singleFullCanvasPlannedAsset))
            ) {
              try {
                const recHeroQuery = buildSlideRealPhotoQuery({
                  deckTitle,
                  slideTitle: spec.title,
                  itemTitles: (spec.items || []).map((it) => it.title),
                  archetype: spec.archetype,
                  language,
                  slotIndex: slideIndex,
                  harmonizeTheme: effectiveDs.isDark ? 'dark' : 'light',
                });
                const webFb = params.webPhotoFallbackOverride
                  ? await params.webPhotoFallbackOverride({ query: recHeroQuery, orientation: 'landscape' })
                  : await fetchBestWebImageForQuery(recHeroQuery, {
                      deckTitle,
                      slideTitle: spec.title,
                      orientation: 'landscape',
                      language,
                      excludeUrls: params.usedWebImageUrls,
                      maxEdge: 1600,
                      minEdge: 320,
                      harmonizeTheme: effectiveDs.isDark ? 'dark' : 'light',
                      surfaceHex: effectiveDs.palette.bg,
                      aiConfig,
                      enableVlmCurator: params.enableVlmPhotoCurator !== false,
                      referenceImageDataUrl: gridCellVlmRefUrl || gridCellRefUrl,
                      vlmCuratorOverride: params.vlmCuratorOverride,
                    });
                if (webFb?.dataUrl) {
                  const relocated = await placeWebPhotoWhereReferenceShowsIt({
                    elements,
                    photo: { dataUrl: webFb.dataUrl, sourceUrl: webFb.sourceUrl, host: webFb.host },
                    gridCellRefUrl,
                    backgroundColor,
                    spec,
                    preserveVlmAuthored: isVlmAuthoritative,
                  });
                  if (relocated.placed) {
                    elements = relocated.elements;
                    backgroundColor = relocated.backgroundColor;
                  } else {
                    resolvedBackgroundDataUrl = webFb.dataUrl;
                    resolvedBgSource = 'web';
                    resolvedBgSourceUrl = webFb.sourceUrl;
                    resolvedBgSourceHost = webFb.host;
                  }
                  if (webFb.sourceUrl && params.usedWebImageUrls) params.usedWebImageUrls.add(webFb.sourceUrl);
                  usedWebImages++;
                  handledAsCleanPlate = true;
                }
              } catch {
                // Non-fatal
              }
            }
          }
        }

        if (!handledAsCleanPlate) {
          const matchedPlanIds = new Set<string>();
          let placedSheetAssetSeq = 0;

          const runSpriteSheetExtractionPass = async (
            targetPlanned: typeof plannedI2IAssets,
            targetRegions: Array<{ x: number; y: number; w: number; h: number }>,
          ): Promise<number> => {
            if (i2iCallCount >= maxI2ICalls) return 0;
            const assetDescriptions = targetPlanned.map((a) => ({
              id: a.id,
              kind: a.kind,
              description: a.description,
              x: a.approxBox.x,
              y: a.approxBox.y,
              w: a.approxBox.w,
              h: a.approxBox.h,
              ...(a.repeatedInstances && a.repeatedInstances.length > 1
                ? { repeatCount: a.repeatedInstances.length }
                : {}),
              ...(a.keepSlotFrame ? { keepSlotFrame: true } : {}),
            }));
            const sheetKind: 'illustrations' | 'small-icons' = allowSmallIcons ? 'small-icons' : 'illustrations';
            const sheetRes = params.extractAssetSheetOverride
              ? await params.extractAssetSheetOverride({
                  referenceImageDataUrl: gridCellRefUrl,
                  deckTitle,
                  slideTitle: spec.title,
                  sheetKind,
                  ...(assetDescriptions.length > 0 ? { assetDescriptions } : {}),
                  regionHints: targetRegions,
                })
              : await generateBitmapAssetSheetViaI2I(
                  {
                    referenceImageDataUrl: gridCellRefUrl,
                    deckTitle,
                    slideTitle: spec.title,
                    sheetKind,
                    ...(assetDescriptions.length > 0 ? { assetDescriptions } : {}),
                    regionHints: targetRegions,
                    excludeRegions: placedPhotoBoxes,
                  },
                  aiConfig,
                );
            i2iCallCount++;
            if (!sheetRes.dataUrl) {
              if (isImageGenerationFailed(sheetRes)) {
                hadI2IFailure = true;
                if (isGeminiRecitationError(sheetRes)) i2iPolicyBlocked = true;
              }
              if (isImageGenerationFailed(sheetRes) && canFallbackToWebOnI2IFailure) {
                let recoveredCount = 0;
                const photoCandidates: Array<{
                  id: string;
                  planId?: string;
                  kind?: PlannedForegroundAsset['kind'];
                  query: string;
                  box: { x: number; y: number; w: number; h: number };
                }> = [];
                for (const a of targetPlanned) {
                  const isStandaloneCutout =
                    a.kind === 'illustration-cutout' &&
                    a.approxBox.w >= 110 &&
                    a.approxBox.h >= 110 &&
                    !(a.repeatedInstances && a.repeatedInstances.length >= 2);
                  if (a.kind === 'real-photo' || a.kind === 'scene-panel' || isStandaloneCutout) {
                    const fallbackBox =
                      a.kind === 'illustration-cutout'
                        ? trimCutoutFallbackBoxAgainstSideCopy(a.approxBox, elements)
                        : a.approxBox;
                    photoCandidates.push({
                      id: a.panelId || `bp_recitation_fb_${a.id}`,
                      planId: a.id,
                      kind: a.kind,
                      query: a.webQuery || a.description || spec.title,
                      box: fallbackBox,
                    });
                  }
                }
                if (photoCandidates.length === 0) {
                  for (let ri = 0; ri < targetRegions.length; ri++) {
                    const reg = targetRegions[ri];
                    if (reg.w >= 140 && reg.h >= 110) {
                      const qFb = buildSlideRealPhotoQuery({
                        deckTitle,
                        slideTitle: spec.title,
                        itemTitles: (spec.items || []).map((it) => it.title),
                        archetype: spec.archetype,
                        language,
                        slotIndex: slideIndex + ri + 1,
                        harmonizeTheme: effectiveDs.isDark ? 'dark' : 'light',
                      });
                      photoCandidates.push({
                        id: `bp_recitation_fb_${ri + 1}`,
                        query: qFb,
                        box: reg,
                      });
                    }
                  }
                }
                for (const pc of photoCandidates.slice(0, 3)) {
                  try {
                    const orient: ImageOrientation =
                      pc.box.w >= pc.box.h * 1.15
                        ? 'landscape'
                        : pc.box.h >= pc.box.w * 1.15
                          ? 'portrait'
                          : 'square';
                    const webFb = params.webPhotoFallbackOverride
                      ? await params.webPhotoFallbackOverride({ query: pc.query, orientation: orient, box: pc.box })
                      : await fetchBestWebImageForQuery(pc.query, {
                          deckTitle,
                          slideTitle: spec.title,
                          orientation: orient,
                          language,
                          excludeUrls: params.usedWebImageUrls,
                          maxEdge: Math.max(1080, Math.min(1600, Math.round(Math.max(pc.box.w, pc.box.h) * 2.2))),
                          minEdge: 180,
                          harmonizeTheme: effectiveDs.isDark ? 'dark' : 'light',
                          surfaceHex: effectiveDs.palette.surface,
                          aiConfig,
                          enableVlmCurator: params.enableVlmPhotoCurator !== false,
                          referenceImageDataUrl: gridCellVlmRefUrl || gridCellRefUrl,
                          vlmCuratorOverride: params.vlmCuratorOverride,
                        });
                    if (webFb?.dataUrl) {
                      const existingSlot = elements.find(
                        (e) => e.kind === 'image' && (e.id === pc.id || rectsIou2d(e, pc.box) >= 0.45),
                      );
                      if (existingSlot) {
                        existingSlot.src = webFb.dataUrl;
                        existingSlot.imageSource = 'web';
                        existingSlot.sourceUrl = webFb.sourceUrl;
                        existingSlot.sourceHost = webFb.host;
                        existingSlot.fit = 'cover';
                        existingSlot.transparentAsset = false;
                        delete existingSlot.svgMarkup;
                        delete existingSlot.imageSlotPrompt;
                        deferredPlaceholderIds.delete(existingSlot.id);
                      } else {
                        const recFa = pc.planId ? plannedFaById.get(pc.planId) : undefined;
                        const recOpts = resolveVlmPlacementOptionsForFa(recFa);
                        const recZ =
                          typeof recOpts.zLayer === 'number'
                            ? clamp(Math.round(recOpts.zLayer), 0, 15)
                            : 7;
                        const cornerStyle = visualSlidePlan?.photoFraming?.cornerStyle;
                        const isFloatingCutoutFallback =
                          pc.kind === 'illustration-cutout' && pc.box.x > 36 && pc.box.x + pc.box.w < 1244;
                        elements.push({
                          id: pc.id,
                          name: (webFb.title || '联网实景图（生图失败自动回退）').slice(0, 28),
                          kind: 'image',
                          ...(recOpts.bleedMode ? { bleedMode: recOpts.bleedMode } : {}),
                          x: Math.round(pc.box.x),
                          y: Math.round(pc.box.y),
                          w: Math.round(pc.box.w),
                          h: Math.round(pc.box.h),
                          zIndex: recZ,
                          opacity: recOpts.opacity ?? 1,
                          ...(recOpts.rotationDeg ? { rotationDeg: recOpts.rotationDeg } : {}),
                          src: webFb.dataUrl,
                          imageSource: 'web',
                          ...(webFb.sourceUrl ? { sourceUrl: webFb.sourceUrl } : {}),
                          ...(webFb.host ? { sourceHost: webFb.host } : {}),
                          fit: 'cover',
                          ...(recOpts.clipShape ? { clipShape: recOpts.clipShape } : {}),
                          radiusPx:
                            recOpts.radiusPx ??
                            (cornerStyle === 'soft-rounded'
                              ? 10
                              : cornerStyle === 'pill'
                                ? 24
                                : !cornerStyle && isFloatingCutoutFallback
                                  ? 12
                                  : 0),
                          ...(recOpts.shadow ? { shadow: recOpts.shadow } : {}),
                          ...(recOpts.photoBorder?.hasBorder
                            ? {
                                borderHex: recOpts.photoBorder.borderHex || effectiveDs.palette.border,
                                borderWidthPx: clamp(recOpts.photoBorder.borderWidthPx ?? 2, 1, 10),
                                borderAlpha: 0.92,
                              }
                            : {}),
                          transparentAsset: false,
                        });
                        if (recFa) {
                          placedElIdToFa.set(pc.id, recFa);
                          if (recFa.edgeFade && plannedEdgeFadeByPanelId) {
                            plannedEdgeFadeByPanelId.set(pc.id, recFa.edgeFade);
                          }
                          if (recOpts.parentContainerElId && explicitChildParentContainerMap) {
                            explicitChildParentContainerMap.set(pc.id, recOpts.parentContainerElId);
                          }
                        }
                      }
                      if (pc.planId) matchedPlanIds.add(pc.planId);
                      matchedPlanIds.add(pc.id);
                      if (webFb.sourceUrl && params.usedWebImageUrls) params.usedWebImageUrls.add(webFb.sourceUrl);
                      placedPhotoBoxes.push(pc.box);
                      usedWebImages++;
                      recoveredCount++;
                    }
                  } catch {
                    // Non-fatal
                  }
                }
                return recoveredCount;
              }
              return 0;
            }

            const occBoxes = elements
              .filter(
                (e) =>
                  e.kind !== 'text' &&
                  !/^scrim_|^bp_offline_|^bp_plan_poly_/i.test(e.id) &&
                  e.id !== 'bp_hero_vec_scene' &&
                  e.w * e.h < 1280 * 720 * 0.5,
              )
              .map((e) => ({ x: e.x, y: e.y, w: e.w, h: e.h }));

            const passPlannedRegions: PlannedAssetRegionInput[] = targetPlanned.map((a) => ({
              id: a.id,
              kind: a.kind,
              ...(a.keepSlotFrame ? { keepSlotFrame: true } : {}),
              x: a.approxBox.x,
              y: a.approxBox.y,
              w: a.approxBox.w,
              h: a.approxBox.h,
              ...(a.repeatedInstances && a.repeatedInstances.length > 0
                ? { repeatedInstances: a.repeatedInstances }
                : {}),
            }));
            const plannedKindById = new Map(targetPlanned.map((a) => [a.id, a.kind]));

            const segMatch = await segmentAndMatchAssetSheetViaPython({
              sheetBase64: sheetRes.dataUrl,
              referenceBase64: gridCellRefUrl,
              textBoxes: refTextBoxesForDetection,
              occupiedBoxes: occBoxes,
              placedBoxes: placedPhotoBoxes,
              unresolvedRegions: targetRegions,
              insetRegions: detectedInsetRegions,
              allowSmallIcons,
              ...(passPlannedRegions.length > 0 ? { plannedRegions: passPlannedRegions } : {}),
            });
            if (!segMatch.ok || segMatch.assets.length === 0) return 0;

            const unresolvedPlannedBoxes = targetPlanned
              .filter((a) => !matchedPlanIds.has(a.id))
              .flatMap((a) => [a.approxBox, ...(a.repeatedInstances || [])]);
            const safeAssets = filterSafeExtractedSheetAssets({
              assets: segMatch.assets,
              explicitI2IIdSet,
              isVlmAuthoritative,
              explicitI2IAssetCount: explicitI2IAssets.length,
              unresolvedPlannedBoxes,
              targetRegions,
              placedPhotoBoxes,
              detectedInsetRegions,
              nonDroppedOcrBoxes,
              isLightCanvas,
            });

            if (safeAssets.length === 0) return 0;
            elements = elements.filter(
              (e) => e.id !== 'bp_hero_vec_scene' && e.id !== 'scrim_blend_hero_vec',
            );

            let newlyPlaced = 0;
            for (const asset of safeAssets) {
              const matchedKind = asset.matchedPlanId ? plannedKindById.get(asset.matchedPlanId) : undefined;
              const matchedFa = resolveMatchedForegroundAsset(asset.matchedPlanId, asset.box);
              const resolvedMatchedPlanId = asset.matchedPlanId || matchedFa?.id;
              const resolvedSlotElId =
                matchedFa?.panelId || (resolvedMatchedPlanId ? `bp_vlm_panel_${resolvedMatchedPlanId}` : undefined);
              const vlmOpts = resolveVlmPlacementOptionsForFa(matchedFa);
              let effectiveAsset: MatchedSheetBitmapAsset =
                matchedKind === 'real-photo' || matchedKind === 'scene-panel'
                  ? { ...asset, isCutout: false }
                  : asset;

              // 1) Guard large opaque sprite-sheet tiles (w>=480 && h>=280) on dark slides against pure-white voids.
              if (
                !effectiveAsset.isCutout &&
                !isLightCanvas &&
                effectiveAsset.box.w >= 480 &&
                effectiveAsset.box.h >= 280 &&
                isRasterDataUrl(effectiveAsset.dataUrl)
              ) {
                const whiteMeta = effectiveAsset as MatchedSheetAssetWithWhiteMeta;
                if (hasUnreferencedDarkTileWhiteVoid(whiteMeta)) {
                  continue;
                }
                if (typeof whiteMeta.pureWhiteRatio !== 'number') {
                  try {
                    const zoneScan = await analyzeBackdropZonesViaPython({
                      imageBase64: effectiveAsset.dataUrl,
                      isDarkTheme: true,
                    });
                    const flatWhiteZones = (zoneScan.zones || []).filter(
                      (z) => z.meanLum >= 245 && z.lumStd <= 8,
                    );
                    if (
                      zoneScan.zones &&
                      zoneScan.zones.length > 0 &&
                      flatWhiteZones.length / zoneScan.zones.length >= 0.20
                    ) {
                      continue;
                    }
                  } catch {
                    // Non-fatal
                  }
                }
              }

              // 2) Guard ALL opaque I2I tiles >= 120x80 against baked-in leaked slide headlines / residual text
              // (removes the old 480x280 blindspot while keeping tiny natural photographic details untouched).
              if (
                !effectiveAsset.isCutout &&
                effectiveAsset.box.w >= 120 &&
                effectiveAsset.box.h >= 80 &&
                isRasterDataUrl(effectiveAsset.dataUrl)
              ) {
                const slideCopyTexts: string[] = [];
                if (spec.title) slideCopyTexts.push(spec.title);
                if (spec.subtitle) slideCopyTexts.push(spec.subtitle);
                if (spec.kicker) slideCopyTexts.push(spec.kicker);
                for (const it of spec.items || []) {
                  if (it.title) slideCopyTexts.push(it.title);
                  if (it.description) slideCopyTexts.push(it.description);
                  if (it.value) slideCopyTexts.push(it.value);
                }
                for (const h of spec.table?.headers || []) slideCopyTexts.push(h);
                for (const row of spec.table?.rows || []) {
                  for (const cell of row) slideCopyTexts.push(String(cell ?? ''));
                }
                if (spec.chart?.title) slideCopyTexts.push(spec.chart.title);
                for (const lbl of spec.chart?.labels || []) slideCopyTexts.push(lbl);
                for (const te of textElsNow) {
                  if (te.text) slideCopyTexts.push(te.text);
                }
                const droppedInSceneOcrBoxes =
                  rawPerception?.ocrBoxes && rawPerception.ocrBoxes.length > 0
                    ? rawPerception.ocrBoxes
                        .filter((t) => droppedOcrIdSet.has(t.id))
                        .map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }))
                    : [];
                const tileTextGuard = await guardOpaqueI2ITileResidualText({
                  tileDataUrl: effectiveAsset.dataUrl,
                  tileBox: effectiveAsset.box,
                  slideTextBoxes: nonDroppedOcrBoxes,
                  slideCopyTexts,
                  inSceneExemptBoxes: droppedInSceneOcrBoxes,
                });
                if (tileTextGuard.action === 'reject') {
                  continue;
                }
                if (tileTextGuard.action === 'scrubbed' && tileTextGuard.dataUrl) {
                  effectiveAsset = { ...effectiveAsset, dataUrl: tileTextGuard.dataUrl };
                }
              }

              if (asset.matchedPlanId) matchedPlanIds.add(asset.matchedPlanId);
              // Respect explicit VLM `zLayer` instead of blindly forcing `minForegroundZ = 7` (which breaks z-order & kills edge fades!).
              const fallbackMinFgZ =
                vlmOpts.zLayer !== undefined
                  ? undefined
                  : isTexturedFrameSlide ||
                      hasCleanFramePlate ||
                      (Boolean(resolvedBackgroundDataUrl) &&
                        (effectiveAsset.isCutout || matchedKind === 'illustration-cutout' || matchedKind === 'small-icon'))
                    ? 7
                    : undefined;
              const repBoxes =
                effectiveAsset.repeatedInstances && effectiveAsset.repeatedInstances.length >= 2
                  ? effectiveAsset.repeatedInstances
                  : null;
              if (repBoxes) {
                placedSheetAssetSeq++;
                const baseSeq = placedSheetAssetSeq;
                for (let rIdx = 0; rIdx < repBoxes.length; rIdx++) {
                  const rb = repBoxes[rIdx];
                  const tiledAsset: MatchedSheetBitmapAsset = {
                    ...effectiveAsset,
                    box: { x: rb.x, y: rb.y, w: rb.w, h: rb.h },
                  };
                  const tiledId = `bp_i2i_asset_${baseSeq}_rep_${rIdx + 1}`;
                  const placedRes = placeExtractedSheetAssetOnSlide({
                    elements,
                    asset: tiledAsset,
                    backgroundColor,
                    spec,
                    elementId: tiledId,
                    minForegroundZ: vlmOpts.zLayer !== undefined ? undefined : fallbackMinFgZ ?? 8,
                    zLayer: vlmOpts.zLayer,
                    parentContainerElId: vlmOpts.parentContainerElId,
                    bleedMode: vlmOpts.bleedMode,
                    photoBorder: vlmOpts.photoBorder,
                    clipShape: vlmOpts.clipShape,
                    radiusPx: vlmOpts.radiusPx,
                    shadow: vlmOpts.shadow,
                    rotationDeg: vlmOpts.rotationDeg,
                    opacity: vlmOpts.opacity,
                    matchedPlanId: resolvedMatchedPlanId,
                    slotElId: resolvedSlotElId,
                    skipTextClamp: true,
                    preserveVlmAuthored: isVlmAuthoritative,
                  });
                  elements = placedRes.elements;
                  backgroundColor = placedRes.backgroundColor;
                  if (matchedFa) {
                    placedElIdToFa.set(tiledId, matchedFa);
                    if (matchedFa.edgeFade && plannedEdgeFadeByPanelId) {
                      plannedEdgeFadeByPanelId.set(tiledId, matchedFa.edgeFade);
                    }
                    if (vlmOpts.bleedMode && vlmOpts.bleedMode !== 'none' && plannedBleedByPanelId) {
                      plannedBleedByPanelId.set(tiledId, vlmOpts.bleedMode);
                    }
                    if (vlmOpts.parentContainerElId && explicitChildParentContainerMap) {
                      explicitChildParentContainerMap.set(tiledId, vlmOpts.parentContainerElId);
                    }
                  }
                  newlyPlaced++;
                }
                if (resolvedSlotElId) deferredPlaceholderIds.delete(resolvedSlotElId);
                if (resolvedMatchedPlanId) deferredPlaceholderIds.delete(`bp_vlm_panel_${resolvedMatchedPlanId}`);
              } else {
                placedSheetAssetSeq++;
                const placedId = `bp_i2i_asset_${placedSheetAssetSeq}`;
                const placedRes = placeExtractedSheetAssetOnSlide({
                  elements,
                  asset: effectiveAsset,
                  backgroundColor,
                  spec,
                  elementId: placedId,
                  minForegroundZ: fallbackMinFgZ,
                  zLayer: vlmOpts.zLayer,
                  parentContainerElId: vlmOpts.parentContainerElId,
                  bleedMode: vlmOpts.bleedMode,
                  photoBorder: vlmOpts.photoBorder,
                  clipShape: vlmOpts.clipShape,
                  radiusPx: vlmOpts.radiusPx,
                  shadow: vlmOpts.shadow,
                  rotationDeg: vlmOpts.rotationDeg,
                  opacity: vlmOpts.opacity,
                  matchedPlanId: resolvedMatchedPlanId,
                  slotElId: resolvedSlotElId,
                  skipTextClamp: true,
                  preserveVlmAuthored: isVlmAuthoritative,
                });
                elements = placedRes.elements;
                backgroundColor = placedRes.backgroundColor;
                if (resolvedSlotElId) deferredPlaceholderIds.delete(resolvedSlotElId);
                if (resolvedMatchedPlanId) deferredPlaceholderIds.delete(`bp_vlm_panel_${resolvedMatchedPlanId}`);
                if (matchedFa) {
                  placedElIdToFa.set(placedId, matchedFa);
                  if (matchedFa.edgeFade && plannedEdgeFadeByPanelId) {
                    plannedEdgeFadeByPanelId.set(placedId, matchedFa.edgeFade);
                  }
                  if (vlmOpts.bleedMode && vlmOpts.bleedMode !== 'none' && plannedBleedByPanelId) {
                    plannedBleedByPanelId.set(placedId, vlmOpts.bleedMode);
                  }
                  if (vlmOpts.parentContainerElId && explicitChildParentContainerMap) {
                    explicitChildParentContainerMap.set(placedId, vlmOpts.parentContainerElId);
                  }
                }
                newlyPlaced++;
              }
            }
            return newlyPlaced;
          };

          const effectiveTargetRegions = [
            ...unresolved.regions,
            ...plannedRegionsForPy.filter(
              (pr) => !unresolved.regions.some((ur) => rectsIou2d(pr, ur) >= 0.45),
            ),
          ];
          await runSpriteSheetExtractionPass(plannedI2IAssets, effectiveTargetRegions);

          if (plannedI2IAssets.length > 0 && i2iCallCount < maxI2ICalls) {
            const placedI2IBoxes = elements
              .filter((e) => e.kind === 'image' && e.id.startsWith('bp_i2i_asset_'))
              .map((e) => ({ x: e.x, y: e.y, w: e.w, h: e.h }));
            const missedPlanned = plannedI2IAssets.filter((pa) => {
              if (matchedPlanIds.has(pa.id)) return false;
              return !placedI2IBoxes.some((pb) => rectsIou2d(pa.approxBox, pb) >= 0.25);
            });
            const hasMajorMissed =
              missedPlanned.some((m) => m.approxBox.w >= 110 || m.approxBox.h >= 110) ||
              missedPlanned.length >= 2;
            if (hasMajorMissed && !i2iPolicyBlocked) {
              await runSpriteSheetExtractionPass(
                missedPlanned,
                missedPlanned.map((m) => m.approxBox),
              );
            }
          }
        }
      }

      if (deferredPlaceholderIds.size > 0) {
        const dropDeferredIds = new Set<string>();
        for (const el of elements) {
          if (!deferredPlaceholderIds.has(el.id) || el.imageSource !== 'svg') continue;
          const backedByUnresolved = (unresolved.regions || []).some(
            (ur) => rectsIou2d(el, ur) >= 0.20,
          );
          if (!backedByUnresolved) {
            dropDeferredIds.add(el.id);
          }
        }
        if (dropDeferredIds.size > 0) {
          elements = elements.filter((e) => {
            if (dropDeferredIds.has(e.id)) return false;
            if (e.id.startsWith('scrim_blend_') || e.id.startsWith('scrim_soft_txt_v_')) {
              for (const did of dropDeferredIds) {
                if (
                  e.id.startsWith(`scrim_blend_${did}_`) ||
                  e.id === `scrim_blend_${did}` ||
                  e.id === `scrim_soft_txt_v_${did}`
                ) {
                  return false;
                }
              }
            }
            return true;
          });
        }
      }

      if (hadI2IFailure && isVlmAuthoritative && allExplicitI2IAssets.length > 0 && !resolvedBackgroundDataUrl) {
        for (const fa of allExplicitI2IAssets) {
          const instances =
            fa.repeatedInstances && fa.repeatedInstances.length >= 2 ? fa.repeatedInstances : [fa.approxBox];
          for (let rIdx = 0; rIdx < instances.length; rIdx++) {
            const b = instances[rIdx];
            if (fa.kind === 'small-icon' && b.w < 72 && b.h < 72) continue;
            const adjBox =
              fa.kind === 'illustration-cutout' ? trimCutoutFallbackBoxAgainstSideCopy(b, elements) : b;
            const ix = clamp(Math.round(adjBox.x), 4, 1264);
            const iy = clamp(Math.round(adjBox.y), 4, 704);
            const slotBox = {
              x: ix,
              y: iy,
              w: clamp(Math.round(adjBox.w), 16, 1280 - ix),
              h: clamp(Math.round(adjBox.h), 16, 720 - iy),
            };
            const alreadyCovered = elements.some(
              (e) =>
                (e.kind === 'image' || e.kind === 'chart' || e.kind === 'table') &&
                !(e.w >= 1150 && e.h >= 620) &&
                rectsIou2d(e, slotBox) >= 0.25,
            );
            if (!alreadyCovered) {
              emitWireframeSlotForPlannedAsset(fa, b, rIdx, instances.length);
            }
          }
        }
      }
    } catch (err) {
      console.warn('[forward-author:i2i-assets]', err instanceof Error ? err.message : err);
    }
  } else if (
    isVlmAuthoritative &&
    allExplicitI2IAssets.length > 0 &&
    (!isZeroI2INativeSlide || (vlmFirstPlannedI2IAssets && vlmFirstPlannedI2IAssets.length > 0))
  ) {
    // Non-Gemini/Seedream fallback channel (A4 strict 3-tier red line):
    // If user configured an external image provider (OpenAI GPT-Image / Dashscope Wanx), hydrate foreground
    // assets via generateTransparentAsset / generateLayeredVisualAsset; otherwise emit a clean minimal
    // theme-adaptive wireframe placeholder slot (NEVER fake mountain/stick-figure SVGs!).
    const canCallExternalGen = !isZeroI2INativeSlide && hasExternalImageProvider(aiConfig);
    let externalGenCalls = 0;
    let noI2ISeq = 0;
    for (const fa of allExplicitI2IAssets) {
      const instances =
        fa.repeatedInstances && fa.repeatedInstances.length >= 2 ? fa.repeatedInstances : [fa.approxBox];
      const firstBox = instances[0];
      const isSmallIcon = fa.kind === 'small-icon' || (firstBox.w <= 96 && firstBox.h <= 96);
      const wantsCutout = fa.kind === 'illustration-cutout' || fa.kind === 'small-icon';

      let generatedAiDataUrl: string | undefined;
      if (canCallExternalGen && externalGenCalls < 4) {
        externalGenCalls++;
        try {
          if (wantsCutout) {
            const tr = await generateTransparentAsset(
              {
                prompt: `${fa.description} (${visualSlidePlan?.visualStyle || effectiveDs.visualMood})`,
                designSystem: effectiveDs,
                allowGeminiMatting: false,
              },
              aiConfig,
            );
            if (tr.dataUrl) generatedAiDataUrl = tr.dataUrl;
          } else {
            const gen = await generateLayeredVisualAsset(
              {
                kind: 'editorial-illustration',
                prompt: `${fa.description} (${visualSlidePlan?.visualStyle || effectiveDs.visualMood})`,
                designSystem: effectiveDs,
                seed: `${deckTitle}-${spec.id}-${fa.id}`,
                styleReferenceDataUrl: gridCellRefUrl,
              },
              aiConfig,
            );
            if (gen.source === 'ai' && gen.dataUrl) generatedAiDataUrl = gen.dataUrl;
          }
        } catch {
          // Non-fatal: fall through to crisp vector fallback
        }
      }

      for (let rIdx = 0; rIdx < instances.length; rIdx++) {
        const b = instances[rIdx];
        const ix = clamp(Math.round(b.x), 4, 1264);
        const iy = clamp(Math.round(b.y), 4, 704);
        const iw = clamp(Math.round(b.w), 16, 1280 - ix);
        const ih = clamp(Math.round(b.h), 16, 720 - iy);
        const slotBox = { x: ix, y: iy, w: iw, h: ih };
        const alreadyCovered = elements.some(
          (e) =>
            (e.kind === 'image' || e.kind === 'chart' || e.kind === 'table') &&
            !(e.w >= 1150 && e.h >= 620) &&
            rectsIou2d(e, slotBox) >= 0.35,
        );
        if (alreadyCovered) continue;
        const snapMeta = snappedAssetMetaById.get(fa.id);
        const faOpts = resolveVlmPlacementOptionsForFa(fa);

        if (generatedAiDataUrl) {
          const aiElId = instances.length > 1 ? `bp_vlm_ai_${fa.id}_${rIdx + 1}` : `bp_vlm_ai_${fa.id}`;
          const aiZ =
            typeof faOpts.zLayer === 'number'
              ? clamp(Math.round(faOpts.zLayer), 0, 15)
              : isSmallIcon
                ? 8
                : 7;
          elements.push({
            id: aiElId,
            name: `AI前景素材：${fa.description.slice(0, 16)}`,
            kind: 'image',
            ...(faOpts.bleedMode ? { bleedMode: faOpts.bleedMode } : {}),
            x: ix,
            y: iy,
            w: iw,
            h: ih,
            zIndex: aiZ,
            opacity: faOpts.opacity ?? 1,
            ...(faOpts.rotationDeg ? { rotationDeg: faOpts.rotationDeg } : {}),
            src: generatedAiDataUrl,
            imageSource: 'ai',
            fit: wantsCutout ? 'contain' : 'cover',
            ...(faOpts.clipShape ? { clipShape: faOpts.clipShape } : {}),
            radiusPx: wantsCutout ? 0 : (faOpts.radiusPx ?? snapMeta?.radiusPx ?? 0),
            ...(faOpts.shadow ? { shadow: faOpts.shadow } : {}),
            ...(faOpts.photoBorder?.hasBorder && !wantsCutout
              ? {
                  borderHex: faOpts.photoBorder.borderHex || effectiveDs.palette.border,
                  borderWidthPx: clamp(faOpts.photoBorder.borderWidthPx ?? 2, 1, 10),
                  borderAlpha: 0.92,
                }
              : {}),
            transparentAsset: wantsCutout,
          });
          placedElIdToFa.set(aiElId, fa);
          if (fa.edgeFade && plannedEdgeFadeByPanelId) {
            plannedEdgeFadeByPanelId.set(aiElId, fa.edgeFade);
          }
          if (faOpts.parentContainerElId && explicitChildParentContainerMap) {
            explicitChildParentContainerMap.set(aiElId, faOpts.parentContainerElId);
          }
          noI2ISeq++;
          continue;
        }

        if (emitWireframeSlotForPlannedAsset(fa, b, rIdx, instances.length)) {
          noI2ISeq++;
        }
      }
    }
  }

  // Apply VLM photoFraming directives to Pass E2 / Pass E3 placed rectangular photos too,
  // preserving stable `fa.id` mapping (`placedElIdToFa` + `faByElId` + IoU fallback) so
  // `pfLate.hasExplicitBorder` NEVER stamps CV borders when VLM set `hasBorder: false`!
  if (visualSlidePlan?.photoFraming) {
    const pfLate = visualSlidePlan.photoFraming;
    const lateRadius =
      pfLate.cornerStyle === 'sharp'
        ? 0
        : pfLate.cornerStyle === 'soft-rounded'
          ? 12
          : pfLate.cornerStyle === 'pill'
            ? 24
            : undefined;
    const faByElId = new Map<string, PlannedForegroundAsset>(placedElIdToFa);
    for (const fa of allPlannedForegroundAssets) {
      faByElId.set(`bp_vlm_panel_${fa.id}`, fa);
      faByElId.set(`bp_vlm_ai_${fa.id}`, fa);
      faByElId.set(`bp_vlm_vec_${fa.id}`, fa);
      if (fa.panelId) faByElId.set(fa.panelId, fa);
    }
    for (const imgEl of elements) {
      if (imgEl.kind !== 'image' || imgEl.transparentAsset || imgEl.svgMarkup) continue;
      if (imgEl.w <= 96 && imgEl.h <= 96) continue;
      const matchedFa =
        faByElId.get(imgEl.id) || resolveMatchedForegroundAsset(undefined, imgEl);
      const hasExplicitPerPhotoRadius =
        matchedFa?.radiusPx !== undefined || Boolean(matchedFa?.cornerRadii) || imgEl.clipShape === 'ellipse';
      if (
        lateRadius !== undefined &&
        !hasExplicitPerPhotoRadius &&
        (pfLate.cornerStyle === 'sharp' || imgEl.radiusPx === undefined)
      ) {
        imgEl.radiusPx = lateRadius;
      }
      const borderExplicitlyDenied =
        matchedFa !== undefined &&
        (matchedFa.hasBorder === false ||
          (matchedFa.hasBorder !== true && !matchedFa.borderHex && !(matchedFa.borderWidthPx && matchedFa.borderWidthPx > 0)));
      if (pfLate.hasExplicitBorder && !borderExplicitlyDenied && (!imgEl.borderWidthPx || imgEl.borderWidthPx <= 0)) {
        imgEl.borderHex = imgEl.borderHex || effectiveDs.palette.border;
        imgEl.borderWidthPx = 1;
      }
    }
  }

  return {
    elements,
    backgroundColor,
    resolvedBackgroundDataUrl,
    resolvedBgSource,
    resolvedBgSourceUrl,
    resolvedBgSourceHost,
    usedBespokeHeroBg,
    i2iCallCount,
    usedWebImages,
  };
}
