import {
  canUseI2IAssetExtraction,
  generateBespokeHeroBackdrop,
  generateCleanTexturedFramePlateViaI2I,
  hasExternalImageProvider,
} from '@/lib/ai/image-provider';
import type { VisualSlidePlan } from '@/lib/ai/visual-planner';
import {
  buildSlideRealPhotoQuery,
  fetchBestWebImageForQuery,
  type WebImageDataResult,
} from '@/lib/ai/web-search';
import {
  alignCleanPlateToReferenceViaPython,
  verifyCleanPlateResidualTextViaPython,
  type LocatePhotoInReferenceResult,
  type RawSlidePerceptionResult,
  type TexturedFrameInnerBoardResult,
} from '@/lib/python/bridge';
import type { AiProviderConfig } from '@/lib/ai/config';
import type {
  DesignSystem,
  FreeformElement,
  OutlineSlide,
  SlideSpec,
} from '@/lib/schema/slide-spec';
import type { BackdropPlan, ForwardAuthorSlideParams } from './types';
import { hexRgbDist, isRasterDataUrl } from './layout-contract';
import { placeWebPhotoWhereReferenceShowsIt } from './asset-hydration';

export interface BackdropHydrationParams {
  elements: FreeformElement[];
  backgroundColor: string;
  spec: SlideSpec;
  outlineSlide?: OutlineSlide;
  deckTitle: string;
  slideIndex: number;
  language: 'zh-CN' | 'en-US';
  ds: DesignSystem;
  effectiveDs: DesignSystem;
  isContentSlide: boolean;
  isDirectBlueprintCell?: boolean;
  gridCellRefUrl?: string;
  gridCellVlmRefUrl?: string;
  coverAnchorUrl?: string;
  bespokeBackdropUrl?: string;
  bespokeBackdropSource?: 'web' | 'ai' | 'blueprint' | 'svg';
  sharedContentBgPool: string[];
  backdropPlan: BackdropPlan;
  rawPerception?: RawSlidePerceptionResult;
  visualSlidePlan: VisualSlidePlan | null;
  detectedFrameBoard: TexturedFrameInnerBoardResult | null;
  plannedInnerBoardBox?: { x: number; y: number; w: number; h: number; fillHex?: string; borderHex?: string };
  plannedTopPlaqueBox?: { x: number; y: number; w: number; h: number; fillHex?: string; borderHex?: string };
  isTexturedFrameSlide: boolean;
  isNativeFrameSlide: boolean;
  isFullbleedPhotoSlide: boolean;
  isFullbleedCleanPlateSlide: boolean;
  isSolidPlanSlide: boolean;
  effectiveEnableWebSearch: boolean;
  i2iCallCount: number;
  maxI2ICalls: number;
  usedWebImages: number;
  curatedWebPhotoCount: number;
  curatedWebRejectedCount: number;
  failedWebUrls: Set<string>;
  prefetchedPool: WebImageDataResult[];
  consumedPrefetchUrls: Set<string>;
  siftAttemptedAndFailedUrls: Set<string>;
  siftSlotBinding: Map<string, { pf: WebImageDataResult; loc: LocatePhotoInReferenceResult }>;
  deferredSiftPlacements: Array<{ pf: WebImageDataResult; loc: LocatePhotoInReferenceResult }>;
  verifiedFullBleedHeroMatch?: WebImageDataResult;
  tryConsumePrefetchedWebPhoto: (
    targetRatio: number,
    allowLooseAspect?: boolean,
    slotHint?: string,
  ) => WebImageDataResult | null;
  aiConfig: AiProviderConfig;
  params: ForwardAuthorSlideParams;
}

export interface BackdropHydrationResult {
  elements: FreeformElement[];
  backgroundColor: string;
  resolvedBackgroundDataUrl?: string;
  resolvedBgSource?: 'web' | 'ai' | 'blueprint' | 'svg';
  resolvedBgSourceUrl?: string;
  resolvedBgSourceHost?: string;
  usedBespokeHeroBg: boolean;
  hasCleanFramePlate: boolean;
  generatedSharedFramePlateUrl?: string;
  i2iCallCount: number;
  usedWebImages: number;
  curatedWebPhotoCount: number;
  curatedWebRejectedCount: number;
}

const FULLBLEED_HERO_MIN_EDGE_PX = 680;
const FULLBLEED_HERO_MIN_WIDTH_PX = 1100;
const FULLBLEED_HERO_WIDE_MIN_HEIGHT_PX = 540;

function parseRasterDataUrlDims(
  dataUrl?: string,
): { width: number; height: number } | null {
  if (!dataUrl || !dataUrl.startsWith('data:image/')) return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx <= 0) return null;
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  if (!header.includes(';base64') || header.includes('svg')) return null;
  try {
    // Only need the first ~64KB to read PNG IHDR / JPEG SOF / WebP headers
    const b64Slice = dataUrl.slice(commaIdx + 1, commaIdx + 1 + 87384);
    const buf = Buffer.from(b64Slice, 'base64');
    if (buf.length < 24) return null;
    // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..24
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    // JPEG: FF D8 ... SOF0/1/2/3 (C0/C1/C2/C3)
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) {
          i++;
          continue;
        }
        while (i < buf.length && buf[i] === 0xff) i++;
        if (i >= buf.length) break;
        const marker = buf[i++];
        if (
          marker === 0xc0 ||
          marker === 0xc1 ||
          marker === 0xc2 ||
          marker === 0xc3
        ) {
          if (i + 7 <= buf.length) {
            const height = buf.readUInt16BE(i + 3);
            const width = buf.readUInt16BE(i + 5);
            return width > 0 && height > 0 ? { width, height } : null;
          }
          break;
        }
        if (
          marker === 0xd8 ||
          marker === 0xd9 ||
          marker === 0x01 ||
          (marker >= 0xd0 && marker <= 0xd7)
        ) {
          continue;
        }
        if (i + 2 > buf.length) break;
        const segLen = buf.readUInt16BE(i);
        if (segLen < 2) break;
        i += segLen;
      }
      return null;
    }
    // WebP: RIFF....WEBP
    if (
      buf.length >= 30 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return width > 0 && height > 0 ? { width, height } : null;
      }
      if (chunk === 'VP8 ' && buf.length >= 30) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        return width > 0 && height > 0 ? { width, height } : null;
      }
      if (chunk === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        return width > 0 && height > 0 ? { width, height } : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function meetsFullbleedHeroResolutionFloor(candidate: {
  width?: number;
  height?: number;
  dataUrl?: string;
}): boolean {
  let width =
    typeof candidate.width === 'number' &&
    Number.isFinite(candidate.width) &&
    candidate.width > 0
      ? candidate.width
      : undefined;
  let height =
    typeof candidate.height === 'number' &&
    Number.isFinite(candidate.height) &&
    candidate.height > 0
      ? candidate.height
      : undefined;
  if (width === undefined || height === undefined) {
    const parsed = parseRasterDataUrlDims(candidate.dataUrl);
    if (parsed) {
      width = parsed.width;
      height = parsed.height;
    }
  }
  if (width === undefined || height === undefined) {
    return true;
  }
  return (
    Math.min(width, height) >= FULLBLEED_HERO_MIN_EDGE_PX ||
    (width >= FULLBLEED_HERO_MIN_WIDTH_PX &&
      height >= FULLBLEED_HERO_WIDE_MIN_HEIGHT_PX)
  );
}

/**
 * Pass D: Resolve Layer-0 Clean Backdrop (NEVER gridCellRefUrl and NEVER TELEA-inpainted cell!).
 *
 * Pure Single-Track VLM-First: supports ALL 5 VLM backdrop modes (`solid`, `native-frame`,
 * `textured-frame-plate`, `fullbleed-photo`, `fullbleed-clean-plate`).
 */
export async function runBackdropHydrationPass(
  input: BackdropHydrationParams,
): Promise<BackdropHydrationResult> {
  let {
    elements,
    backgroundColor,
    i2iCallCount,
    usedWebImages,
    curatedWebPhotoCount,
    curatedWebRejectedCount,
  } = input;
  const {
    spec,
    outlineSlide,
    deckTitle,
    slideIndex,
    language,
    ds,
    effectiveDs,
    isContentSlide,
    isDirectBlueprintCell,
    gridCellRefUrl,
    gridCellVlmRefUrl,
    coverAnchorUrl,
    bespokeBackdropUrl,
    bespokeBackdropSource,
    sharedContentBgPool,
    backdropPlan,
    rawPerception,
    visualSlidePlan,
    detectedFrameBoard,
    plannedInnerBoardBox,
    plannedTopPlaqueBox,
    isTexturedFrameSlide,
    isNativeFrameSlide,
    isFullbleedPhotoSlide,
    isFullbleedCleanPlateSlide,
    isSolidPlanSlide,
    effectiveEnableWebSearch,
    maxI2ICalls,
    failedWebUrls,
    prefetchedPool,
    consumedPrefetchUrls,
    siftAttemptedAndFailedUrls,
    siftSlotBinding,
    deferredSiftPlacements,
    verifiedFullBleedHeroMatch,
    tryConsumePrefetchedWebPhoto,
    aiConfig,
    params,
  } = input;

  let resolvedBackgroundDataUrl: string | undefined;
  let resolvedBgSource: 'web' | 'ai' | 'blueprint' | 'svg' | undefined;
  let resolvedBgSourceUrl: string | undefined;
  let resolvedBgSourceHost: string | undefined;
  let usedBespokeHeroBg = false;
  let hasCleanFramePlate = false;
  let generatedSharedFramePlateUrl: string | undefined;
  let rejectedLowResWebHero = false;

  const isFullbleedHeroBackdrop = Boolean(
    isFullbleedPhotoSlide ||
      spec.archetype === 'hero-cover' ||
      spec.sourceArchetype === 'hero-cover' ||
      backdropPlan.mode === 'bespoke-hero-bg',
  );

  const tryFetchRealHeroWebBackdrop = async (): Promise<WebImageDataResult | null> => {
    if (!effectiveEnableWebSearch) return null;
    if (verifiedFullBleedHeroMatch?.dataUrl) {
      if (!isFullbleedHeroBackdrop || meetsFullbleedHeroResolutionFloor(verifiedFullBleedHeroMatch)) {
        return verifiedFullBleedHeroMatch;
      }
      rejectedLowResWebHero = true;
    }
    const preHit = tryConsumePrefetchedWebPhoto(16 / 9, true);
    if (preHit?.dataUrl) {
      if (!isFullbleedHeroBackdrop || meetsFullbleedHeroResolutionFloor(preHit)) {
        return preHit;
      }
      rejectedLowResWebHero = true;
    }
    if (
      !isFullbleedPhotoSlide &&
      isDirectBlueprintCell &&
      siftAttemptedAndFailedUrls.size > 0 &&
      (canUseI2IAssetExtraction(aiConfig) || Boolean(params.extractAssetSheetOverride))
    ) {
      return null;
    }
    try {
      const baseHeroVisual =
        visualSlidePlan?.backdropPlan.photoQuery?.trim() ||
        backdropPlan.backdropPrompt ||
        spec.visual?.prompt ||
        outlineSlide?.visualIdea ||
        '';
      const darkHeroVisual =
        effectiveDs.isDark && !/(?:夜景|灯光|黄昏|暮色|夜晚|night|dusk|twilight)/i.test(`${baseHeroVisual} ${spec.title}`)
          ? `${baseHeroVisual} ${language === 'en-US' ? 'night dusk aerial' : '夜景 航拍 全景'}`.trim()
          : baseHeroVisual;
      const heroQuery =
        visualSlidePlan?.backdropPlan.photoQuery?.trim() ||
        buildSlideRealPhotoQuery({
          deckTitle,
          slideTitle: spec.title,
          itemTitles: (spec.items || []).map((it) => it.title),
          visualPrompt: darkHeroVisual,
          archetype: spec.archetype,
          language,
          panelKind: 'backdrop',
          slotIndex: slideIndex,
          harmonizeTheme: effectiveDs.isDark ? 'dark' : 'light',
        });
      const fetched = await fetchBestWebImageForQuery(heroQuery, {
        deckTitle,
        slideTitle: spec.title,
        orientation: 'landscape',
        language,
        excludeUrls: params.usedWebImageUrls,
        failedUrls: failedWebUrls,
        timeoutBudgetMs: 12000,
        maxEdge: 1600,
        minEdge: isFullbleedHeroBackdrop ? FULLBLEED_HERO_MIN_EDGE_PX : 320,
        harmonizeTheme: effectiveDs.isDark ? 'dark' : 'light',
        surfaceHex: effectiveDs.palette.bg,
        aiConfig,
        enableVlmCurator: params.enableVlmPhotoCurator,
        referenceImageDataUrl: gridCellVlmRefUrl || gridCellRefUrl,
        vlmCuratorOverride: params.vlmCuratorOverride,
        onCuratorDecision: (d) => {
          if (d.decision === 'selected') curatedWebPhotoCount++;
          else if (d.decision === 'none') curatedWebRejectedCount++;
        },
      });
      if (
        fetched?.dataUrl &&
        isFullbleedHeroBackdrop &&
        !meetsFullbleedHeroResolutionFloor(fetched)
      ) {
        rejectedLowResWebHero = true;
        return null;
      }
      return fetched;
    } catch {
      return null;
    }
  };

  const applyPrecomputedBespokeBackdrop = (): boolean => {
    if (!bespokeBackdropUrl) return false;
    const isMatchedPrefetched =
      Boolean(params.prefetchedWebPhoto?.dataUrl) && params.prefetchedWebPhoto?.dataUrl === bespokeBackdropUrl;
    const trueSource: 'web' | 'ai' | 'blueprint' | 'svg' =
      bespokeBackdropSource ??
      (bespokeBackdropUrl.startsWith('data:image/svg+xml')
        ? 'svg'
        : isMatchedPrefetched
          ? 'web'
          : 'ai');
    if (
      trueSource === 'web' &&
      isFullbleedHeroBackdrop &&
      !meetsFullbleedHeroResolutionFloor({
        width: isMatchedPrefetched ? params.prefetchedWebPhoto?.width : undefined,
        height: isMatchedPrefetched ? params.prefetchedWebPhoto?.height : undefined,
        dataUrl: bespokeBackdropUrl,
      })
    ) {
      rejectedLowResWebHero = true;
      return false;
    }
    resolvedBackgroundDataUrl = bespokeBackdropUrl;
    resolvedBgSource = trueSource;
    if (trueSource === 'web') {
      resolvedBgSourceUrl =
        params.bespokeBackdropSourceUrl || (isMatchedPrefetched ? params.prefetchedWebPhoto?.sourceUrl : undefined);
      resolvedBgSourceHost =
        params.bespokeBackdropSourceHost || (isMatchedPrefetched ? params.prefetchedWebPhoto?.host : undefined);
      usedWebImages++;
    }
    usedBespokeHeroBg = true;
    return true;
  };

  const hasUnconsumedPrefetch =
    effectiveEnableWebSearch &&
    prefetchedPool.some(
      (pf) => !consumedPrefetchUrls.has(pf.sourceUrl) && !siftAttemptedAndFailedUrls.has(pf.sourceUrl),
    );
  // NEVER let SIFT inset placements preempt an explicit VLM `fullbleed-photo` backdrop plan!
  const skipFullBleedBecauseSiftPlaced = Boolean(
    !isFullbleedPhotoSlide &&
      !hasUnconsumedPrefetch &&
      !(bespokeBackdropUrl && bespokeBackdropSource === 'web') &&
      (deferredSiftPlacements.length > 0 || (siftSlotBinding.size > 0 && isContentSlide)),
  );

  const tryGenerateCleanPlateViaI2I = async (opts: {
    preserveCoverScene: boolean;
    innerBoardFillHex?: string;
    innerBoardBox?: { x: number; y: number; w: number; h: number };
    keepTopPlaqueEmpty?: boolean;
  }): Promise<string | null> => {
    if (
      !isDirectBlueprintCell ||
      !gridCellRefUrl ||
      !isRasterDataUrl(gridCellRefUrl) ||
      i2iCallCount >= maxI2ICalls ||
      (!params.cleanFramePlateOverride && !canUseI2IAssetExtraction(aiConfig))
    ) {
      return null;
    }
    const refTextBoxesPlate =
      rawPerception?.ocrBoxes && rawPerception.ocrBoxes.length > 0
        ? rawPerception.ocrBoxes.map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }))
        : elements.filter((e) => e.kind === 'text').map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }));
    try {
      const plateRes = params.cleanFramePlateOverride
        ? await params.cleanFramePlateOverride({
            referenceImageDataUrl: gridCellRefUrl,
            innerBoardFillHex: opts.innerBoardFillHex,
            innerBoardBox: opts.innerBoardBox,
            preserveCoverScene: opts.preserveCoverScene,
          })
        : await generateCleanTexturedFramePlateViaI2I(
            {
              referenceImageDataUrl: gridCellRefUrl,
              innerBoardFillHex: opts.innerBoardFillHex,
              innerBoardBox: opts.innerBoardBox,
              keepTopPlaqueEmpty: opts.keepTopPlaqueEmpty,
              preserveCoverScene: opts.preserveCoverScene,
            },
            aiConfig,
          );
      i2iCallCount++;
      if (!plateRes.dataUrl) return null;
      let cleanUrl = plateRes.dataUrl;
      try {
        const aligned = await alignCleanPlateToReferenceViaPython({
          referenceBase64: gridCellRefUrl,
          cleanPlateBase64: cleanUrl,
          textBoxes: refTextBoxesPlate,
        });
        if (aligned.aligned && aligned.dataUrl) cleanUrl = aligned.dataUrl;
      } catch {
        // Non-fatal
      }
      try {
        const verified = await verifyCleanPlateResidualTextViaPython({
          cleanPlateBase64: cleanUrl,
          textBoxes: refTextBoxesPlate,
        });
        if (verified.dataUrl) cleanUrl = verified.dataUrl;
      } catch {
        // Non-fatal
      }
      return cleanUrl;
    } catch (err) {
      console.warn('[forward-author:clean-frame-plate]', err instanceof Error ? err.message : err);
      return null;
    }
  };

  if (
    isDirectBlueprintCell &&
    gridCellRefUrl &&
    isRasterDataUrl(gridCellRefUrl) &&
    (isTexturedFrameSlide || isFullbleedCleanPlateSlide)
  ) {
    // ── Layer-0 Clean Textured-Frame Plate (with Deck-Level Shared Reuse) or Cover Clean Plate ──
    const effectiveSharedFramePlateUrl =
      params.sharedCleanFramePlateUrl ||
      (visualSlidePlan?.backdropPlan.reusesSharedDeckFrame
        ? params.deckDesignMemory?.sharedFramePlate?.plateUrl
        : undefined);
    const effectiveSharedFrameBoardBox =
      params.sharedCleanFrameBoardBox ||
      (visualSlidePlan?.backdropPlan.reusesSharedDeckFrame
        ? params.deckDesignMemory?.sharedFramePlate?.innerBoardBox
        : undefined);
    const currentTopPerimeterHex = detectedFrameBoard?.topPerimeterHex;
    const sharedTopPerimeterHex = effectiveSharedFrameBoardBox?.topPerimeterHex;
    const sharedTopBorderMatches =
      !sharedTopPerimeterHex ||
      !currentTopPerimeterHex ||
      hexRgbDist(sharedTopPerimeterHex, currentTopPerimeterHex) <= 42;

    const sharedFrameMatchesGeometry = Boolean(
      isTexturedFrameSlide &&
        effectiveSharedFramePlateUrl &&
        isRasterDataUrl(effectiveSharedFramePlateUrl) &&
        sharedTopBorderMatches &&
        (!effectiveSharedFrameBoardBox ||
          !plannedInnerBoardBox ||
          (Math.abs(effectiveSharedFrameBoardBox.x - plannedInnerBoardBox.x) <= 22 &&
            Math.abs(effectiveSharedFrameBoardBox.y - plannedInnerBoardBox.y) <= 22 &&
            Math.abs(effectiveSharedFrameBoardBox.w - plannedInnerBoardBox.w) <= 36 &&
            Math.abs(effectiveSharedFrameBoardBox.h - plannedInnerBoardBox.h) <= 36)),
    );

    if (sharedFrameMatchesGeometry && effectiveSharedFramePlateUrl) {
      resolvedBackgroundDataUrl = effectiveSharedFramePlateUrl;
      resolvedBgSource = 'ai';
      usedBespokeHeroBg = true;
      hasCleanFramePlate = true;
    } else {
      const cleanUrl = await tryGenerateCleanPlateViaI2I({
        preserveCoverScene: isFullbleedCleanPlateSlide,
        innerBoardFillHex: plannedInnerBoardBox?.fillHex,
        innerBoardBox: plannedInnerBoardBox
          ? {
              x: plannedInnerBoardBox.x,
              y: plannedInnerBoardBox.y,
              w: plannedInnerBoardBox.w,
              h: plannedInnerBoardBox.h,
            }
          : undefined,
        keepTopPlaqueEmpty: Boolean(plannedTopPlaqueBox),
      });
      if (cleanUrl) {
        resolvedBackgroundDataUrl = cleanUrl;
        resolvedBgSource = 'ai';
        usedBespokeHeroBg = true;
        hasCleanFramePlate = isTexturedFrameSlide;
        if (isTexturedFrameSlide) generatedSharedFramePlateUrl = cleanUrl;
      }
    }

    // CRITICAL P0 FIX: When `fullbleed-clean-plate` has no Gemini/Seedream I2I (or I2I returned null),
    // fall back to user's configured external image provider (OpenAI / Dashscope) or curated web backdrop
    // rather than leaving a 100% blank solid canvas!
    if (isFullbleedCleanPlateSlide && !resolvedBackgroundDataUrl) {
      if (
        bespokeBackdropUrl &&
        ((effectiveEnableWebSearch && bespokeBackdropSource === 'web') ||
          bespokeBackdropSource === 'ai' ||
          !effectiveEnableWebSearch)
      ) {
        applyPrecomputedBespokeBackdrop();
      } else if (hasExternalImageProvider(aiConfig) && params.allowBespokeHeroBg !== false) {
        try {
          const heroRes = await generateBespokeHeroBackdrop(
            {
              prompt:
                visualSlidePlan?.backdropPlan.photoQuery?.trim() ||
                backdropPlan.backdropPrompt ||
                spec.visual?.prompt ||
                outlineSlide?.visualIdea ||
                spec.title,
              deckTitle,
              archetype: spec.archetype,
              leaveSpaceSide: backdropPlan.leaveSpaceSide || 'left',
              designSystem: effectiveDs,
              gridCellRefUrl,
              coverAnchorUrl,
              slide: spec,
              seed: `${deckTitle}-${spec.id}`,
            },
            aiConfig,
          );
          if (heroRes.source === 'ai' && heroRes.dataUrl) {
            resolvedBackgroundDataUrl = heroRes.dataUrl;
            resolvedBgSource = 'ai';
            usedBespokeHeroBg = true;
          }
        } catch (err) {
          console.warn('[forward-author:fullbleed-clean-plate-fallback]', err instanceof Error ? err.message : err);
        }
      }
      if (!resolvedBackgroundDataUrl && effectiveEnableWebSearch) {
        try {
          const webHeroBg = await tryFetchRealHeroWebBackdrop();
          if (webHeroBg?.dataUrl) {
            resolvedBackgroundDataUrl = webHeroBg.dataUrl;
            resolvedBgSource = 'web';
            resolvedBgSourceUrl = webHeroBg.sourceUrl;
            resolvedBgSourceHost = webHeroBg.host;
            usedBespokeHeroBg = true;
            usedWebImages++;
          }
        } catch {
          // Non-fatal
        }
      }
    }

    if (isTexturedFrameSlide && !hasCleanFramePlate && plannedInnerBoardBox) {
      backgroundColor =
        detectedFrameBoard?.topPerimeterHex ||
        visualSlidePlan?.backdropPlan.frameSpec?.outerFrameHex ||
        visualSlidePlan?.backdropPlan.backgroundColorHex ||
        backgroundColor ||
        '#1C1A18';
      resolvedBackgroundDataUrl = undefined;
      resolvedBgSource = undefined;
      const boardFill = plannedInnerBoardBox.fillHex || '#E5D7BF';
      const boardBorder = plannedInnerBoardBox.borderHex || '#222222';
      elements = elements.filter((e) => {
        if (e.kind !== 'image' || !e.id.startsWith('bp_panel_')) return true;
        const ix = Math.max(
          0,
          Math.min(e.x + e.w, plannedInnerBoardBox.x + plannedInnerBoardBox.w) - Math.max(e.x, plannedInnerBoardBox.x),
        );
        const iy = Math.max(
          0,
          Math.min(e.y + e.h, plannedInnerBoardBox.y + plannedInnerBoardBox.h) - Math.max(e.y, plannedInnerBoardBox.y),
        );
        return (ix * iy) / Math.max(1, e.w * e.h) >= 0.45;
      });
      const alreadyHasBoard = elements.some((e) => e.id.startsWith('bp_frame_inner_canvas'));
      if (!alreadyHasBoard) {
        // Inherit rounded corners when `frameSpec`, an assembled top header banner, or a matching outer
        // container indicates rounded corners (eliminating white corner triangles behind rounded banners).
        const inferOfflineBoardRadiusPx = (): number => {
          const fromFrameSpec = visualSlidePlan?.backdropPlan.frameSpec?.radiusPx;
          if (typeof fromFrameSpec === 'number' && Number.isFinite(fromFrameSpec) && fromFrameSpec > 0) {
            return Math.min(48, Math.round(fromFrameSpec));
          }
          const b = plannedInnerBoardBox;
          if (!b) return 0;
          const candidates: number[] = [];
          for (const el of elements) {
            if (el.kind !== 'shape' || el.id.startsWith('scrim_') || el.id.startsWith('bp_offline_')) continue;
            const spansBoardWidth =
              el.w >= b.w * 0.72 &&
              Math.abs(el.x - b.x) <= 36 &&
              Math.abs(el.x + el.w - (b.x + b.w)) <= 36;
            const atBoardTop = Math.abs(el.y - b.y) <= 28;
            const matchesBoardBox = spansBoardWidth && atBoardTop && Math.abs(el.h - b.h) <= 40;
            const isTopHeaderBanner = spansBoardWidth && atBoardTop && el.h >= 36 && el.h <= 180;
            if (!matchesBoardBox && !isTopHeaderBanner) continue;
            if (el.shapeKind === 'roundRect' && typeof el.radiusPx === 'number' && el.radiusPx >= 4) {
              candidates.push(el.radiusPx);
            } else if (el.shapeKind === 'svgPath' && el.svgPath) {
              const mPath = el.svgPath.trim().match(/^M\s*([0-9.]+)\s+0\b/i);
              if (mPath) {
                const rxPx = Math.round((parseFloat(mPath[1]) / 100) * el.w);
                if (rxPx >= 4 && rxPx <= 48) candidates.push(rxPx);
              }
            }
          }
          for (const nc of visualSlidePlan?.nativeContainers || []) {
            const ab = nc.approxBox;
            if (!ab) continue;
            const spansBoardWidth =
              ab.w >= b.w * 0.72 &&
              Math.abs(ab.x - b.x) <= 44 &&
              Math.abs(ab.x + ab.w - (b.x + b.w)) <= 44;
            const atBoardTop = Math.abs(ab.y - b.y) <= 36;
            const isRelevant =
              spansBoardWidth && atBoardTop && ((ab.h >= 36 && ab.h <= 180) || Math.abs(ab.h - b.h) <= 48);
            if (!isRelevant) continue;
            if (typeof nc.radiusPx === 'number' && nc.radiusPx >= 4) {
              candidates.push(nc.radiusPx);
            } else if (nc.cornerRadii && nc.cornerRadii.length === 4) {
              const topR = Math.min(nc.cornerRadii[0], nc.cornerRadii[1]);
              if (topR >= 4) candidates.push(topR);
            }
          }
          if (candidates.length === 0) return 0;
          return Math.min(48, Math.max(4, Math.round(Math.max(...candidates))));
        };
        const boardRadiusPx = inferOfflineBoardRadiusPx();
        elements.unshift({
          id: 'bp_offline_inner_board',
          name: '纹理画框内板（离线原生兜底）',
          kind: 'shape',
          shapeKind: boardRadiusPx > 2 ? 'roundRect' : 'rect',
          x: Math.round(plannedInnerBoardBox.x),
          y: Math.round(plannedInnerBoardBox.y),
          w: Math.round(plannedInnerBoardBox.w),
          h: Math.round(plannedInnerBoardBox.h),
          zIndex: 0,
          opacity: 1,
          fillHex: boardFill,
          borderHex: boardBorder,
          borderWidthPx: 3,
          borderAlpha: 0.95,
          radiusPx: boardRadiusPx > 2 ? boardRadiusPx : 0,
        });
      }
      if (plannedTopPlaqueBox) {
        elements.push({
          id: 'bp_offline_top_plaque',
          name: '顶部标题石碑牌匾（离线原生兜底）',
          kind: 'shape',
          shapeKind: 'roundRect',
          x: Math.round(plannedTopPlaqueBox.x),
          y: Math.round(plannedTopPlaqueBox.y),
          w: Math.round(plannedTopPlaqueBox.w),
          h: Math.round(plannedTopPlaqueBox.h),
          zIndex: 1,
          opacity: 1,
          fillHex: plannedTopPlaqueBox.fillHex || '#4B4B4B',
          borderHex: plannedTopPlaqueBox.borderHex || '#1C1C1C',
          borderWidthPx: 3,
          borderAlpha: 0.96,
          radiusPx: 4,
        });
      }
    }
  } else if (skipFullBleedBecauseSiftPlaced) {
    resolvedBackgroundDataUrl = undefined;
    resolvedBgSource = undefined;
    usedBespokeHeroBg = true;
  } else if (visualSlidePlan) {
    // ── TRACK 1 (VLM-First) Authoritative Backdrop Hydration ──
    if (isNativeFrameSlide) {
      resolvedBackgroundDataUrl = undefined;
      resolvedBgSource = undefined;
      backgroundColor =
        visualSlidePlan.backdropPlan.frameSpec?.outerFrameHex || backgroundColor;
    } else if (isSolidPlanSlide) {
      resolvedBackgroundDataUrl = undefined;
      resolvedBgSource = undefined;
      backgroundColor =
        visualSlidePlan.backdropPlan.backgroundColorHex || backgroundColor;
    } else if (isFullbleedPhotoSlide) {
      // Full-bleed photo backdrop hydration for Track 1 VLM-First slides!
      if (
        bespokeBackdropUrl &&
        ((effectiveEnableWebSearch && bespokeBackdropSource === 'web') ||
          bespokeBackdropSource === 'ai' ||
          !effectiveEnableWebSearch)
      ) {
        applyPrecomputedBespokeBackdrop();
      }
      if (!resolvedBackgroundDataUrl && effectiveEnableWebSearch) {
        const webHeroBg = await tryFetchRealHeroWebBackdrop();
        if (webHeroBg?.dataUrl) {
          resolvedBackgroundDataUrl = webHeroBg.dataUrl;
          resolvedBgSource = 'web';
          resolvedBgSourceUrl = webHeroBg.sourceUrl;
          resolvedBgSourceHost = webHeroBg.host;
          usedBespokeHeroBg = true;
          usedWebImages++;
        }
      }
      // On direct storyboard cells where web search is disabled or yielded no usable photo,
      // prioritize polarity-preserving clean-plate text erasure I2I over blind T2I so the exact
      // storyboard scene composition is preserved; fall back to blind T2I ONLY if clean-plate fails/unavailable.
      if (
        !resolvedBackgroundDataUrl &&
        !usedBespokeHeroBg &&
        isDirectBlueprintCell &&
        gridCellRefUrl &&
        isRasterDataUrl(gridCellRefUrl)
      ) {
        const cleanUrl = await tryGenerateCleanPlateViaI2I({ preserveCoverScene: true });
        if (cleanUrl) {
          resolvedBackgroundDataUrl = cleanUrl;
          resolvedBgSource = 'ai';
          usedBespokeHeroBg = true;
        }
      }
      if (
        !resolvedBackgroundDataUrl &&
        !usedBespokeHeroBg &&
        (!effectiveEnableWebSearch || isFullbleedPhotoSlide || curatedWebRejectedCount > 0 || rejectedLowResWebHero) &&
        hasExternalImageProvider(aiConfig) &&
        params.allowBespokeHeroBg !== false
      ) {
        try {
          const heroRes = await generateBespokeHeroBackdrop(
            {
              prompt:
                visualSlidePlan.backdropPlan.photoQuery?.trim() ||
                backdropPlan.backdropPrompt ||
                spec.visual?.prompt ||
                outlineSlide?.visualIdea ||
                spec.title,
              deckTitle,
              archetype: spec.archetype,
              leaveSpaceSide: backdropPlan.leaveSpaceSide || 'left',
              designSystem: effectiveDs,
              gridCellRefUrl,
              coverAnchorUrl,
              slide: spec,
              seed: `${deckTitle}-${spec.id}`,
            },
            aiConfig,
          );
          if (heroRes.source === 'ai' && heroRes.dataUrl) {
            resolvedBackgroundDataUrl = heroRes.dataUrl;
            resolvedBgSource = 'ai';
            usedBespokeHeroBg = true;
          }
        } catch (err) {
          console.warn(
            '[forward-author:fullbleed-photo-ai-fallback]',
            err instanceof Error ? err.message : err,
          );
        }
      }
      // VLM-Sovereign Contract: NEVER inject procedural `bp_hero_vec_scene` scenery or flip `backgroundColor`
      // to `#151922` when a VLM plan exists and backdrop photo hydration could not find an image!
      if (!resolvedBackgroundDataUrl && visualSlidePlan.backdropPlan.backgroundColorHex) {
        backgroundColor = visualSlidePlan.backdropPlan.backgroundColorHex;
      }
    } else if (backdropPlan.mode === 'bespoke-hero-bg') {
      if (bespokeBackdropUrl) {
        applyPrecomputedBespokeBackdrop();
      }
      if (!resolvedBackgroundDataUrl && effectiveEnableWebSearch) {
        const webHero = await tryFetchRealHeroWebBackdrop();
        if (webHero?.dataUrl) {
          resolvedBackgroundDataUrl = webHero.dataUrl;
          resolvedBgSource = 'web';
          resolvedBgSourceUrl = webHero.sourceUrl;
          resolvedBgSourceHost = webHero.host;
          usedBespokeHeroBg = true;
          usedWebImages++;
        }
      }
    } else if (backdropPlan.mode === 'shared-content-bg') {
      if (sharedContentBgPool.length > 0) {
        resolvedBackgroundDataUrl = sharedContentBgPool[slideIndex % sharedContentBgPool.length];
      } else if (ds.masterContentBg && ds.masterContentBg !== gridCellRefUrl) {
        resolvedBackgroundDataUrl = ds.masterContentBg;
      }
    }
  } else {
    resolvedBackgroundDataUrl = undefined;
  }

  // Ironclad Firewall: NEVER allow a storyboard grid cell reference image to leak into backgroundDataUrl!
  if (resolvedBackgroundDataUrl && gridCellRefUrl && resolvedBackgroundDataUrl === gridCellRefUrl) {
    resolvedBackgroundDataUrl =
      sharedContentBgPool[0] && sharedContentBgPool[0] !== gridCellRefUrl
        ? sharedContentBgPool[0]
        : undefined;
  }

  return {
    elements,
    backgroundColor,
    resolvedBackgroundDataUrl,
    resolvedBgSource,
    resolvedBgSourceUrl,
    resolvedBgSourceHost,
    usedBespokeHeroBg,
    hasCleanFramePlate,
    generatedSharedFramePlateUrl,
    i2iCallCount,
    usedWebImages,
    curatedWebPhotoCount,
    curatedWebRejectedCount,
  };
}

export interface SiftRelocationParams {
  elements: FreeformElement[];
  backgroundColor: string;
  resolvedBackgroundDataUrl?: string;
  resolvedBgSource?: 'web' | 'ai' | 'blueprint' | 'svg';
  resolvedBgSourceUrl?: string;
  resolvedBgSourceHost?: string;
  gridCellRefUrl?: string;
  spec: SlideSpec;
  usedWebImages: number;
  preserveVlmAuthored?: boolean;
  deferredSiftPlacements: Array<{ pf: WebImageDataResult; loc: LocatePhotoInReferenceResult }>;
  siftSlotBinding: Map<string, { pf: WebImageDataResult; loc: LocatePhotoInReferenceResult }>;
}

export interface SiftRelocationResult {
  elements: FreeformElement[];
  backgroundColor: string;
  resolvedBackgroundDataUrl?: string;
  resolvedBgSource?: 'web' | 'ai' | 'blueprint' | 'svg';
  resolvedBgSourceUrl?: string;
  resolvedBgSourceHost?: string;
  usedWebImages: number;
  detectedInsetRegions: Array<{ x: number; y: number; w: number; h: number }>;
}

/**
 * Pass E2: Reference-located web photo placement (SIFT relocation).
 */
export async function runSiftBackdropRelocationPass(
  input: SiftRelocationParams,
): Promise<SiftRelocationResult> {
  let {
    elements,
    backgroundColor,
    resolvedBackgroundDataUrl,
    resolvedBgSource,
    resolvedBgSourceUrl,
    resolvedBgSourceHost,
    usedWebImages,
  } = input;
  const { gridCellRefUrl, spec, preserveVlmAuthored, deferredSiftPlacements, siftSlotBinding } = input;

  const detectedInsetRegions: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (const bound of siftSlotBinding.values()) {
    if (bound.loc.insetRegions?.length) detectedInsetRegions.push(...bound.loc.insetRegions);
  }

  // Clean-plate hero takes priority (AGENTS.md §7): when Pass D already resolved an AI
  // full-canvas clean-plate backdrop, skip overlaying a smaller SIFT web photo over it.
  const hasResolvedAiCleanPlate = Boolean(
    resolvedBackgroundDataUrl &&
      isRasterDataUrl(resolvedBackgroundDataUrl) &&
      resolvedBgSource === 'ai',
  );
  const snapNearFullBleedBottom = (els: FreeformElement[], targetId: string): void => {
    const img = els.find((e) => e.id === targetId && e.kind === 'image' && !e.transparentAsset);
    if (!img) return;
    const isEdgeBleed = img.y <= 8 || img.x <= 8 || img.x + img.w >= 1272;
    const bottom = img.y + img.h;
    if (isEdgeBleed && bottom >= 720 - 24 && bottom < 720) {
      img.h = 720 - img.y;
    }
  };

  if (
    !hasResolvedAiCleanPlate &&
    deferredSiftPlacements.length > 0 &&
    gridCellRefUrl &&
    isRasterDataUrl(gridCellRefUrl)
  ) {
    let anyPlaced = false;
    for (let idx = 0; idx < deferredSiftPlacements.length; idx++) {
      const { pf, loc } = deferredSiftPlacements[idx];
      const elId = idx === 0 ? 'bp_located_web_photo' : `bp_located_web_photo_${idx + 1}`;
      try {
        const relocated = await placeWebPhotoWhereReferenceShowsIt({
          elements,
          photo: { dataUrl: pf.dataUrl, sourceUrl: pf.sourceUrl, host: pf.host },
          gridCellRefUrl,
          backgroundColor,
          spec,
          precomputedLoc: loc,
          elementId: elId,
          preserveVlmAuthored,
        });
        if (relocated.placed) {
          elements = relocated.elements;
          snapNearFullBleedBottom(elements, elId);
          backgroundColor = relocated.backgroundColor;
          usedWebImages++;
          anyPlaced = true;
          if (relocated.insetRegions?.length) detectedInsetRegions.push(...relocated.insetRegions);
        }
      } catch {
        // Non-fatal
      }
    }
    if (anyPlaced && resolvedBackgroundDataUrl) {
      resolvedBackgroundDataUrl = undefined;
      resolvedBgSource = undefined;
      resolvedBgSourceUrl = undefined;
      resolvedBgSourceHost = undefined;
    }
  } else if (
    resolvedBgSource === 'web' &&
    resolvedBackgroundDataUrl &&
    isRasterDataUrl(resolvedBackgroundDataUrl) &&
    gridCellRefUrl &&
    isRasterDataUrl(gridCellRefUrl)
  ) {
    try {
      const relocated = await placeWebPhotoWhereReferenceShowsIt({
        elements,
        photo: { dataUrl: resolvedBackgroundDataUrl, sourceUrl: resolvedBgSourceUrl, host: resolvedBgSourceHost },
        gridCellRefUrl,
        backgroundColor,
        spec,
        preserveVlmAuthored,
      });
      if (relocated.placed) {
        elements = relocated.elements;
        snapNearFullBleedBottom(elements, 'bp_located_web_photo');
        backgroundColor = relocated.backgroundColor;
        resolvedBackgroundDataUrl = undefined;
        resolvedBgSource = undefined;
        resolvedBgSourceUrl = undefined;
        resolvedBgSourceHost = undefined;
        if (relocated.insetRegions?.length) detectedInsetRegions.push(...relocated.insetRegions);
      }
    } catch {
      // Non-fatal
    }
  } else if (gridCellRefUrl && isRasterDataUrl(gridCellRefUrl) && !resolvedBackgroundDataUrl) {
    const heroScene = elements.find(
      (e) => e.id === 'bp_hero_web_scene' && e.kind === 'image' && e.imageSource === 'web' && isRasterDataUrl(e.src),
    );
    if (heroScene?.src) {
      try {
        const relocated = await placeWebPhotoWhereReferenceShowsIt({
          elements: elements.filter((e) => e !== heroScene && e.id !== 'scrim_blend_hero_web'),
          photo: { dataUrl: heroScene.src, sourceUrl: heroScene.sourceUrl, host: heroScene.sourceHost },
          gridCellRefUrl,
          backgroundColor,
          spec,
          preserveVlmAuthored,
        });
        if (relocated.placed) {
          elements = relocated.elements;
          snapNearFullBleedBottom(elements, 'bp_located_web_photo');
          backgroundColor = relocated.backgroundColor;
          if (relocated.insetRegions?.length) detectedInsetRegions.push(...relocated.insetRegions);
        }
      } catch {
        // Non-fatal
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
    usedWebImages,
    detectedInsetRegions,
  };
}
