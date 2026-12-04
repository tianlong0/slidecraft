import { hasUsableVisionConfig } from '@/lib/ai/config';
import { canUseI2IAssetExtraction, hasExternalImageProvider } from '@/lib/ai/image-provider';
import type { SlideSpec, SlideVlmAudit } from '@/lib/schema/slide-spec';
import {
  buildGroundTruthCopyPayload,
  harmonizeWrappedParagraphWeights,
  reconcileWithGroundTruthCopy,
  repairInvisibleLowContrastTextRuns,
} from '@/lib/ai/visual-decompiler';
import {
  detectTexturedFrameInnerBoardViaPython,
  extractRawPerceptionViaPython,
  type RawSlidePerceptionResult,
  type TexturedFrameInnerBoardResult,
} from '@/lib/python/bridge';
import {
  applyDeckDesignMemoryToSlide,
  harmonizeSlideCanvasBackgroundWithMemory,
  planSlideFromRawPerceptionViaVlm,
  type PhotoEdgeFade,
  type VisualSlidePlan,
} from '@/lib/ai/visual-planner';
import {
  VisionKeyRequiredError,
  VlmPlanningError,
  type BackdropPlan,
  type ForwardAuthorSlideParams,
  type ForwardAuthorSlideResult,
} from './types';
import { isRasterDataUrl, resolveSafeZoneRect } from './layout-contract';
import { harmonizeBorderlessSiblingColumnGroups, runDeterministicLayoutSanityPass } from './typography-guard';
import {
  applyBackdropContrastShield,
  applyDeterministicPhotoTextReadabilityScrims,
  applyEdgeFadeAndScrimZones,
} from './backdrop-scrim';
import {
  assembleSlideFromVlmPlan,
  assignContainerAndCardGroupIds,
  type VlmAuthorAssemblyResult,
} from './vlm-author-engine';
import {
  assignCardGroupIds,
  buildPerceptionBoxesSnapshot,
  buildTrack1VlmAudit,
  detectNativeReconstructedChrome,
  harmonizeTexturedFramePlaqueTitles,
  materializeRoiGridAndPolylineVectors,
  resolveLightBoardInkPalette,
} from './track1-helpers';
import { runImageSlotHydrationPass } from './slot-hydration-pass';
import { runBackdropHydrationPass, runSiftBackdropRelocationPass } from './backdrop-hydration-pass';
import { runI2IAssetExtractionPass } from './i2i-extraction-pass';

export { assignCardGroupIds };

// Pure Single-Track VLM-First Forward PPT DSL v2 Authoring Orchestrator (Strict Vision Key Gate)
// Stages: 1 Perception+VLM Plan+Assembly -> 2 Tier-3 Hydration -> 3 Grouping+Fades+Pass E -> 4 Shield+Memory+Contrast

export async function forwardAuthorSlideFromGrid(
  params: ForwardAuthorSlideParams,
): Promise<ForwardAuthorSlideResult> {
  const {
    spec,
    outlineSlide,
    deckTitle,
    slideIndex,
    totalSlides,
    language,
    designSystem: ds,
    gridCellRefUrl,
    gridCellVlmRefUrl,
    isDirectBlueprintCell = true,
    coverAnchorUrl,
    sharedContentBgPool = [],
    deckAssets,
    aiConfig,
  } = params;

  const hasOverridePlan = Boolean(params.visualSlidePlanOverride);
  const hasVision = hasUsableVisionConfig(aiConfig);
  if (!hasVision && !hasOverridePlan) {
    throw new VisionKeyRequiredError();
  }
  if (!gridCellRefUrl || !isRasterDataUrl(gridCellRefUrl)) {
    throw new VlmPlanningError(
      `第 ${slideIndex + 1} 页缺少有效的参考图输入，无法执行 VLM-First 原生重构`,
      { plannerError: 'missing raster reference image' },
    );
  }

  const isCoverOrClosingOrDivider =
    spec.archetype === 'hero-cover' ||
    spec.archetype === 'closing-cta' ||
    spec.archetype === 'section-divider';
  const isContentSlide = !isCoverOrClosingOrDivider;
  const effectiveReferenceHasChrome =
    params.referenceHasChrome !== undefined ? params.referenceHasChrome : spec.masterChrome !== 'hide';
  const visionModelUsed =
    aiConfig.visionModel?.trim() || aiConfig.llmModel?.trim() || (hasOverridePlan ? 'override' : undefined);
  const i2iEnabled = Boolean(
    canUseI2IAssetExtraction(aiConfig) || hasExternalImageProvider(aiConfig),
  );

  const defaultPlan: BackdropPlan = params.plannedBackdrop || {
    mode: isCoverOrClosingOrDivider ? 'bespoke-hero-bg' : 'shared-content-bg',
    backdropPrompt: spec.visual?.prompt || outlineSlide?.visualIdea || spec.title,
    leaveSpaceSide: spec.archetype === 'magazine-asymmetric' ? 'right' : 'left',
  };
  let backdropPlan: BackdropPlan = { ...defaultPlan };

  const groundTruth = buildGroundTruthCopyPayload(spec);

  // ── STAGE 1: Pure Track 1 — Python Lossless Perception + Authoritative VLM Planning ──
  let rawPerception: RawSlidePerceptionResult;
  if (params.precomputedRawPerception) {
    rawPerception = params.precomputedRawPerception;
  } else {
    try {
      rawPerception = await extractRawPerceptionViaPython({
        imageBase64: gridCellRefUrl,
        includeSomOverlay: true,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new VlmPlanningError(`第 ${slideIndex + 1} 页参考图感知测绘失败：${reason}`, {
        visionModelUsed,
        plannerError: reason,
      });
    }
  }
  params.onPerceptionReady?.(buildPerceptionBoxesSnapshot(rawPerception));

  let visualSlidePlan: VisualSlidePlan | null = params.visualSlidePlanOverride
    ? (JSON.parse(JSON.stringify(params.visualSlidePlanOverride)) as VisualSlidePlan)
    : null;
  let plannerStatus: SlideVlmAudit['plannerStatus'] = params.visualSlidePlanOverride ? 'override' : 'skipped';
  let plannerError: string | undefined;

  if (!visualSlidePlan) {
    try {
      visualSlidePlan = await planSlideFromRawPerceptionViaVlm({
        referenceImageDataUrl: gridCellVlmRefUrl || gridCellRefUrl,
        rawPerception,
        slideIndex,
        totalSlides,
        deckTitle,
        slideTitle: spec.title,
        slideRole: params.slideRole ?? params.deckVisualPlan?.slideRoles?.[slideIndex],
        deckPlan: params.deckVisualPlan,
        deckDesignMemory: params.deckDesignMemory,
        groundTruthCopy: groundTruth as unknown as Record<string, unknown>,
        enableWebSearch:
          Boolean(params.enableWebSearch) && params.deckVisualPlan?.allowWebSearchDefault !== false,
        aiConfig,
        onError: (reason) => {
          plannerError = reason;
        },
      });
      plannerStatus = visualSlidePlan ? 'ok' : 'failed';
    } catch (err) {
      visualSlidePlan = null;
      plannerStatus = 'failed';
      plannerError = err instanceof Error ? err.message : String(err);
    }
  }

  if (!visualSlidePlan) {
    const modelLabel = visionModelUsed || '未指定视觉模型';
    const detail = plannerError || '视觉大模型未返回有效的单页版式规划 JSON';
    throw new VlmPlanningError(
      `视觉大模型（${modelLabel}）第 ${slideIndex + 1} 页规划失败：${detail}`,
      { visionModelUsed, plannerError: detail },
    );
  }

  if (params.deckVisualPlan?.allowWebSearchDefault === false) {
    visualSlidePlan.allowWebSearchForSlide = false;
  }
  const effectiveEnableWebSearch =
    Boolean(params.enableWebSearch) &&
    params.deckVisualPlan?.allowWebSearchDefault !== false &&
    visualSlidePlan.allowWebSearchForSlide !== false;

  let vlmFirstAssembly: VlmAuthorAssemblyResult;
  try {
    vlmFirstAssembly = await assembleSlideFromVlmPlan({
      rawPerception,
      plan: visualSlidePlan,
      referenceImageDataUrl: gridCellRefUrl,
      vlmReferenceImageDataUrl: gridCellVlmRefUrl || gridCellRefUrl,
      spec,
      deckTitle,
      slideIndex,
      totalSlides,
      language,
      designSystem: ds,
      aiConfig,
      enableWebSearch: effectiveEnableWebSearch,
      deferGrouping: true,
      batchSvgOverride: params.batchSvgOverride,
      measureRoisOverride: params.measureRoisOverride,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new VlmPlanningError(
      `第 ${slideIndex + 1} 页 VLM 原生装配失败（${visionModelUsed || 'unknown'}）：${reason}`,
      { visionModelUsed, plannerError: reason },
    );
  }

  if (vlmFirstAssembly.elements.length === 0) {
    const reason = 'VLM 规划未产出任何有效画布元素';
    throw new VlmPlanningError(
      `视觉大模型（${visionModelUsed || '未指定视觉模型'}）第 ${slideIndex + 1} 页装配为空：${reason}`,
      { visionModelUsed, plannerError: reason },
    );
  }

  let elements = vlmFirstAssembly.elements;
  let backgroundColor = vlmFirstAssembly.backgroundColor;
  const effectiveDs = vlmFirstAssembly.effectiveDs;
  const refineStatus: SlideVlmAudit['refineStatus'] = 'unified';
  const refineDroppedCount = vlmFirstAssembly.droppedTextCount;
  const snappedAssetCount = vlmFirstAssembly.snappedAssetCount;
  const nativeChartCount = vlmFirstAssembly.nativeChartCount;
  const nativeTableCount = vlmFirstAssembly.nativeTableCount;
  const plannedWebQueryByPanelId = new Map(vlmFirstAssembly.plannedWebQueryByPanelId);
  const plannedEdgeFadeByPanelId = new Map<string, PhotoEdgeFade>(vlmFirstAssembly.plannedEdgeFadeByPanelId);
  const plannedBleedByPanelId = new Map(vlmFirstAssembly.plannedBleedByPanelId);
  const snappedAssetMetaById = new Map(vlmFirstAssembly.snappedAssetMetaById);
  const explicitLabelContainerMap = new Map(vlmFirstAssembly.explicitLabelContainerMap);
  const explicitChildParentContainerMap = new Map(vlmFirstAssembly.explicitChildParentContainerMap);
  const rawContainerIdToElId = new Map(vlmFirstAssembly.rawContainerIdToElId);

  const isTexturedFrameSlide = visualSlidePlan.backdropPlan.mode === 'textured-frame-plate';
  const isNativeFrameSlide = visualSlidePlan.backdropPlan.mode === 'native-frame';
  const isFullbleedPhotoSlide = visualSlidePlan.backdropPlan.mode === 'fullbleed-photo';
  const isFullbleedCleanPlateSlide = visualSlidePlan.backdropPlan.mode === 'fullbleed-clean-plate';
  const isSolidPlanSlide = visualSlidePlan.backdropPlan.mode === 'solid';
  const isZeroI2INativeSlide = Boolean(
    visualSlidePlan.assetStrategy === 'zero-i2i-native' ||
      (!visualSlidePlan.assetStrategy &&
        visualSlidePlan.visualStyle === 'corporate-clean' &&
        (isSolidPlanSlide || isNativeFrameSlide) &&
        visualSlidePlan.foregroundAssets.every((a) => a.source === 'svg-icon')),
  );

  if (isFullbleedPhotoSlide) {
    backdropPlan = {
      ...backdropPlan,
      mode: 'bespoke-hero-bg',
      ...(visualSlidePlan.backdropPlan.photoQuery?.trim()
        ? { backdropPrompt: visualSlidePlan.backdropPlan.photoQuery.trim() }
        : {}),
    };
  } else if (isSolidPlanSlide || isNativeFrameSlide) {
    backdropPlan = { ...backdropPlan, mode: 'solid-gradient' };
  }

  let detectedFrameBoard: TexturedFrameInnerBoardResult | null = null;
  if (isTexturedFrameSlide) {
    try {
      const probed = await detectTexturedFrameInnerBoardViaPython(gridCellRefUrl);
      if (probed.found && probed.innerBoardBox) {
        detectedFrameBoard = probed;
      }
    } catch {
      detectedFrameBoard = null;
    }
  }

  const plannedInnerBoardBox =
    vlmFirstAssembly.measuredInnerBoardBox ||
    visualSlidePlan.backdropPlan.innerBoardBox ||
    detectedFrameBoard?.innerBoardBox ||
    (isTexturedFrameSlide
      ? { x: 72, y: 68, w: 1136, h: 584, fillHex: visualSlidePlan.backdropPlan.backgroundColorHex }
      : undefined);
  const plannedTopPlaqueBox =
    visualSlidePlan.backdropPlan.topPlaqueBox || detectedFrameBoard?.topPlaqueBox || undefined;

  if (visualSlidePlan.nativeVectors?.some((v) => v.kind === 'grid' || v.kind === 'polyline')) {
    const refBoxes = rawPerception.ocrBoxes.length
      ? rawPerception.ocrBoxes.map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }))
      : elements.filter((e) => e.kind === 'text').map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }));
    elements = await materializeRoiGridAndPolylineVectors({
      elements,
      visualSlidePlan,
      gridCellRefUrl,
      refTextBoxes: refBoxes,
    });
  }
  if (isTexturedFrameSlide && plannedTopPlaqueBox) {
    harmonizeTexturedFramePlaqueTitles(elements, plannedTopPlaqueBox);
  }
  params.onSkeletonReady?.({
    backgroundColor,
    elements: elements.map((el) => ({ ...el })),
  });

  const maxI2ICalls = isZeroI2INativeSlide ? (isFullbleedCleanPlateSlide || isTexturedFrameSlide ? 1 : 0) : 2;
  const bespokeBackdropUrl = params.bespokeBackdropDataUrl;

  // ── STAGE 2 (Tier 3 Hydration): Web Photo Slots -> Backdrop -> SIFT Relocation -> I2I Extraction ──
  const slotRes = await runImageSlotHydrationPass({
    elements,
    spec,
    outlineSlide,
    deckTitle,
    slideIndex,
    language,
    ds,
    effectiveDs,
    deckAssets,
    gridCellRefUrl,
    gridCellVlmRefUrl,
    isDirectBlueprintCell,
    coverAnchorUrl,
    bespokeBackdropUrl,
    bespokeBackdropSource: params.bespokeBackdropSource,
    backdropPlan,
    visualSlidePlan,
    plannedWebQueryByPanelId,
    effectiveEnableWebSearch,
    hasVision,
    aiConfig,
    initialSvgIcons: vlmFirstAssembly.usedSvgIcons,
    params,
  });
  elements = slotRes.elements;
  const swappedAssetCount = slotRes.swappedAssetCount;
  const usedTransparentAiAssets = slotRes.usedTransparentAiAssets;
  const usedSvgIcons = slotRes.usedSvgIcons;
  const firstTransparentAssetUrl = slotRes.firstTransparentAssetUrl;
  let usedWebImages = slotRes.usedWebImages;
  let curatedWebPhotoCount = slotRes.curatedWebPhotoCount;
  let curatedWebRejectedCount = slotRes.curatedWebRejectedCount;

  // Pass D: Layer-0 Backdrop Hydration
  const bgRes = await runBackdropHydrationPass({
    elements,
    backgroundColor,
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
    bespokeBackdropSource: params.bespokeBackdropSource,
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
    i2iCallCount: 0,
    maxI2ICalls,
    usedWebImages,
    curatedWebPhotoCount,
    curatedWebRejectedCount,
    failedWebUrls: slotRes.failedWebUrls,
    prefetchedPool: slotRes.prefetchedPool,
    consumedPrefetchUrls: slotRes.consumedPrefetchUrls,
    siftAttemptedAndFailedUrls: slotRes.siftAttemptedAndFailedUrls,
    siftSlotBinding: slotRes.siftSlotBinding,
    deferredSiftPlacements: slotRes.deferredSiftPlacements,
    verifiedFullBleedHeroMatch: slotRes.verifiedFullBleedHeroMatch,
    tryConsumePrefetchedWebPhoto: slotRes.tryConsumePrefetchedWebPhoto,
    aiConfig,
    params,
  });
  elements = bgRes.elements;
  backgroundColor = bgRes.backgroundColor;
  let resolvedBackgroundDataUrl = bgRes.resolvedBackgroundDataUrl;
  let resolvedBgSource = bgRes.resolvedBgSource;
  let resolvedBgSourceUrl = bgRes.resolvedBgSourceUrl;
  let resolvedBgSourceHost = bgRes.resolvedBgSourceHost;
  let usedBespokeHeroBg = bgRes.usedBespokeHeroBg;
  const hasCleanFramePlate = bgRes.hasCleanFramePlate;
  const generatedSharedFramePlateUrl = bgRes.generatedSharedFramePlateUrl;
  let i2iCallCount = bgRes.i2iCallCount;
  usedWebImages = bgRes.usedWebImages;
  curatedWebPhotoCount = bgRes.curatedWebPhotoCount;
  curatedWebRejectedCount = bgRes.curatedWebRejectedCount;

  // Pass E2: Reference-located web photo placement (SIFT relocation — runs BEFORE grouping, fades & Pass E!)
  const siftReloc = await runSiftBackdropRelocationPass({
    elements,
    backgroundColor,
    resolvedBackgroundDataUrl,
    resolvedBgSource,
    resolvedBgSourceUrl,
    resolvedBgSourceHost,
    gridCellRefUrl,
    spec,
    usedWebImages,
    preserveVlmAuthored: true,
    deferredSiftPlacements: slotRes.deferredSiftPlacements,
    siftSlotBinding: slotRes.siftSlotBinding,
  });
  elements = siftReloc.elements;
  backgroundColor = siftReloc.backgroundColor;
  resolvedBackgroundDataUrl = siftReloc.resolvedBackgroundDataUrl;
  resolvedBgSource = siftReloc.resolvedBgSource;
  resolvedBgSourceUrl = siftReloc.resolvedBgSourceUrl;
  resolvedBgSourceHost = siftReloc.resolvedBgSourceHost;
  usedWebImages = siftReloc.usedWebImages;

  // Pass E3: I2I Asset Extraction (runs BEFORE grouping, fades & Pass E so every placed photo/cutout is seen cleanly!)
  const i2iRes = await runI2IAssetExtractionPass({
    elements,
    backgroundColor,
    resolvedBackgroundDataUrl,
    resolvedBgSource,
    resolvedBgSourceUrl,
    resolvedBgSourceHost,
    usedBespokeHeroBg,
    spec,
    deckTitle,
    slideIndex,
    language,
    effectiveDs,
    isContentSlide,
    isDirectBlueprintCell,
    isVlmAuthoritative: true,
    isZeroI2INativeSlide,
    isTexturedFrameSlide,
    isFullbleedCleanPlateSlide,
    hasCleanFramePlate,
    effectiveEnableWebSearch,
    gridCellRefUrl,
    gridCellVlmRefUrl,
    rawPerception,
    visualSlidePlan,
    vlmFirstPlannedI2IAssets: vlmFirstAssembly.plannedI2IAssets,
    plannedInnerBoardBox,
    snappedAssetMetaById,
    plannedBleedByPanelId,
    plannedEdgeFadeByPanelId,
    rawContainerIdToElId,
    explicitChildParentContainerMap,
    detectedInsetRegions: siftReloc.detectedInsetRegions,
    deferredPlaceholderIds: slotRes.deferredPlaceholderIds,
    i2iCallCount,
    maxI2ICalls,
    usedWebImages,
    aiConfig,
    params,
  });
  elements = i2iRes.elements;
  backgroundColor = i2iRes.backgroundColor;
  resolvedBackgroundDataUrl = i2iRes.resolvedBackgroundDataUrl;
  resolvedBgSource = i2iRes.resolvedBgSource;
  resolvedBgSourceUrl = i2iRes.resolvedBgSourceUrl;
  resolvedBgSourceHost = i2iRes.resolvedBgSourceHost;
  usedBespokeHeroBg = i2iRes.usedBespokeHeroBg;
  i2iCallCount = i2iRes.i2iCallCount;
  usedWebImages = i2iRes.usedWebImages;

  // ── STAGE 3: Single Unified Grouping Pass -> Edge Fades & Scrims -> Minimal Physical Guard (Pass E, once) ──
  // Preserves ALL VLM `explicitChildParentContainerMap` & `explicitLabelContainerMap` across native + Tier 2 + Tier 3 elements!
  elements = assignContainerAndCardGroupIds(
    elements,
    explicitLabelContainerMap,
    explicitChildParentContainerMap,
  );
  // Early Outline-SSOT reconciliation AFTER grouping (so cluster binding sees `groupId`) & BEFORE edge fades + Pass E!
  let groundTruthCorrectedCount = 0;
  if ((spec.items && spec.items.length > 0) || spec.subtitle?.trim() || spec.kicker?.trim() || spec.takeaway?.trim() || (outlineSlide && (spec.title?.trim() || ds.brandName?.trim()))) {
    const rec = reconcileWithGroundTruthCopy(elements, spec, { brandName: ds.brandName, themeName: ds.name, deckTitle, slideIndex, totalSlides });
    elements = rec.elements;
    groundTruthCorrectedCount = rec.correctedCount;
  }

  // Edge fades & photo readability scrims execute BEFORE Pass E so Pass E sees EVERY feathered web/SIFT/I2I photo!
  elements = applyEdgeFadeAndScrimZones(
    elements,
    visualSlidePlan,
    backgroundColor,
    effectiveDs,
    plannedEdgeFadeByPanelId,
  ).elements;
  elements = applyDeterministicPhotoTextReadabilityScrims(elements, backgroundColor, effectiveDs, {
    visualSlidePlan,
    edgeFadeByPanelId: plannedEdgeFadeByPanelId,
  }).elements;

  const featheredLeftPhotoIds = new Set<string>();
  for (const [panelId, ef] of plannedEdgeFadeByPanelId.entries()) {
    if (ef?.left?.mode === 'fade') featheredLeftPhotoIds.add(panelId);
  }
  for (const fa of visualSlidePlan.foregroundAssets || []) {
    if (fa.edgeFade?.left?.mode === 'fade') {
      if (fa.panelId) featheredLeftPhotoIds.add(fa.panelId);
      featheredLeftPhotoIds.add(`bp_vlm_panel_${fa.id}`);
    }
  }
  for (const sc of elements) {
    if (sc.kind !== 'shape') continue;
    if (sc.id === 'scrim_feather_located_photo_left') {
      featheredLeftPhotoIds.add('bp_located_web_photo');
    } else if (sc.id.startsWith('scrim_feather_') && sc.id.endsWith('_left')) {
      featheredLeftPhotoIds.add(sc.id.slice('scrim_feather_'.length, -'_left'.length));
    }
  }
  if ((visualSlidePlan.scrimZones || []).length > 0) {
    for (const el of elements) {
      if (el.kind !== 'image' || el.transparentAsset || el.svgMarkup) continue;
      const coveredLeft = (visualSlidePlan.scrimZones || []).some(
        (z) =>
          z?.box &&
          (z.direction === 'left' || z.direction === 'full') &&
          z.box.x <= el.x + 80 &&
          z.box.x + z.box.w >= el.x + 24 &&
          Math.min(z.box.y + z.box.h, el.y + el.h) - Math.max(z.box.y, el.y) >= el.h * 0.45,
      );
      if (coveredLeft) featheredLeftPhotoIds.add(el.id);
    }
  }

  // Pass E: Minimal Physical Layout Guard (runs ONCE on complete hydrated slide with physical canvas bounds & layoutPattern!)
  const prePassEHasNativeChrome = detectNativeReconstructedChrome(elements, visualSlidePlan);
  const safeRect = resolveSafeZoneRect(
    effectiveDs,
    isContentSlide,
    prePassEHasNativeChrome ? false : effectiveReferenceHasChrome,
  );
  const sanity = runDeterministicLayoutSanityPass(elements, {
    safeRect,
    minCardGapPx: 8,
    featheredLeftPhotoIds,
    preserveNativeChrome: prePassEHasNativeChrome,
    preserveVlmAuthored: true,
    layoutPattern: visualSlidePlan.layoutPattern,
  });
  elements = sanity.elements;
  elements = harmonizeBorderlessSiblingColumnGroups(elements, visualSlidePlan, spec, effectiveDs).elements;

  // ── STAGE 4: Backdrop Contrast Shield (Pass F) + Cross-Slide Memory (Pass F.5) + 3-Point Contrast Repair (Pass F.6) ──
  const skipShieldOnCalmCleanPlate = Boolean(hasCleanFramePlate || isFullbleedCleanPlateSlide);
  let scrimShieldCount = 0;
  const fullBleedWebHeroEl = !resolvedBackgroundDataUrl
    ? elements.find(
        (e) =>
          e.id === 'bp_hero_web_scene' &&
          e.kind === 'image' &&
          e.imageSource === 'web' &&
          e.w >= 1150 &&
          isRasterDataUrl(e.src),
      )
    : undefined;
  const effectiveShieldBackdrop = resolvedBackgroundDataUrl || fullBleedWebHeroEl?.src;
  const hasHeroBlendScrim = elements.some((e) => e.id === 'scrim_blend_hero_web');
  if (
    (backdropPlan.mode === 'bespoke-hero-bg' || resolvedBgSource === 'web' || Boolean(fullBleedWebHeroEl)) &&
    effectiveShieldBackdrop &&
    !hasHeroBlendScrim &&
    !skipShieldOnCalmCleanPlate
  ) {
    const shielded = await applyBackdropContrastShield(elements, effectiveShieldBackdrop, effectiveDs, {
      referenceDataUrl: gridCellRefUrl,
      spec,
      deckTitle,
      preserveVlmAuthored: true,
      visualSlidePlan,
    });
    elements = shielded.elements;
    scrimShieldCount = shielded.scrimCount;
  }

  // Pass F.5: Cross-Slide Deck Design Memory Harmonization (canvas bg + typography + chrome)
  let designMemoryHarmonizedCount = 0;
  const mem = params.deckDesignMemory;
  if (
    mem &&
    (mem.lockedFromSlideIndices.length > 0 ||
      mem.headerMetrics ||
      mem.footerMetrics ||
      mem.sharedNativeFrame ||
      mem.sharedPageHeading)
  ) {
    const bgProxy: SlideSpec = {
      ...spec,
      sourceArchetype: spec.archetype,
      freeform: { ...(resolvedBackgroundDataUrl ? { backgroundDataUrl: resolvedBackgroundDataUrl } : {}), backgroundColor, elements },
    };
    const bgHarm = harmonizeSlideCanvasBackgroundWithMemory(bgProxy, mem, effectiveDs, visualSlidePlan);
    if (bgHarm.changed && bgHarm.nextBgHex) {
      backgroundColor = bgHarm.nextBgHex;
      effectiveDs.palette.bg = bgHarm.nextBgHex;
      designMemoryHarmonizedCount++;
    }
    const memRes = applyDeckDesignMemoryToSlide(elements, mem, isContentSlide, effectiveDs, {
      preserveCoverSerifHeading: slideIndex === 0 && visualSlidePlan.typographySystem?.headingStyle === 'serif',
    });
    elements = memRes.elements;
    designMemoryHarmonizedCount += memRes.harmonizedCount;
  }

  // Pass F.6: Wrapped-paragraph weight consistency & 3-point WCAG contrast self-healing
  elements = harmonizeWrappedParagraphWeights(elements);
  elements = repairInvisibleLowContrastTextRuns(elements, {
    canvasBgHex: backgroundColor || effectiveDs.palette.bg,
    hasFullCanvasBgImage: Boolean(resolvedBackgroundDataUrl),
    fallbackDarkInkHex: resolveLightBoardInkPalette(effectiveDs).textPrimary,
    fallbackLightInkHex: '#F8FAFC',
  }).elements;

  const vlmAudit = buildTrack1VlmAudit({
    plannerStatus,
    visionModelUsed,
    i2iEnabled,
    isZeroI2INativeSlide,
    visualSlidePlan,
    snappedAssetCount,
    nativeChartCount,
    nativeTableCount,
    curatedWebPhotoCount,
    curatedWebRejectedCount,
    designMemoryHarmonizedCount,
    refineStatus,
    refineDroppedCount,
  });

  const hasNativeReconstructedChrome = detectNativeReconstructedChrome(elements, visualSlidePlan);
  const finalSlide: SlideSpec = {
    ...spec,
    archetype: 'freeform-canvas',
    sourceArchetype: spec.archetype,
    generationMode: 'storyboard-grid',
    masterChrome:
      isContentSlide &&
      params.referenceHasChrome !== false &&
      !isTexturedFrameSlide &&
      !hasNativeReconstructedChrome
        ? 'show'
        : 'hide',
    freeform: {
      ...(resolvedBackgroundDataUrl ? { backgroundDataUrl: resolvedBackgroundDataUrl } : {}),
      ...(resolvedBgSource ? { backgroundSource: resolvedBgSource } : {}),
      ...(resolvedBgSourceUrl ? { backgroundSourceUrl: resolvedBgSourceUrl } : {}),
      ...(resolvedBgSourceHost ? { backgroundSourceHost: resolvedBgSourceHost } : {}),
      backgroundColor,
      originalPreviewUrl: gridCellRefUrl,
      vlmAudit,
      cleanTextRemovalSource: 'storyboard-forward-dsl',
      elements,
    },
  };

  return {
    slide: finalSlide,
    backdropPlan,
    usedVlmForwardAuthor: true,
    usedBespokeHeroBg,
    usedTransparentAiAssets,
    usedWebImages,
    usedSvgIcons,
    swappedAssetCount,
    groundTruthCorrectedCount,
    scrimShieldCount,
    sanityReport: sanity.report,
    ...(firstTransparentAssetUrl ? { firstTransparentAssetUrl } : {}),
    visualSlidePlan,
    ...(generatedSharedFramePlateUrl ? { generatedSharedFramePlateUrl } : {}),
    ...(generatedSharedFramePlateUrl && plannedInnerBoardBox
      ? {
          generatedSharedFrameBoardBox: {
            x: plannedInnerBoardBox.x,
            y: plannedInnerBoardBox.y,
            w: plannedInnerBoardBox.w,
            h: plannedInnerBoardBox.h,
            ...(detectedFrameBoard?.topPerimeterHex
              ? { topPerimeterHex: detectedFrameBoard.topPerimeterHex }
              : {}),
          },
        }
      : {}),
    i2iCallCount,
    usedVlmFirstEngine: true,
  };
}
