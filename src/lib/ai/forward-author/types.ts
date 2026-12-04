import type { DeckAssetLibrary, DesignSystem, ElementBleedMode, FreeformElement, OutlineSlide, ShapeKind, SlideSpec } from '@/lib/schema/slide-spec';
import type {
  BackdropZoneScanResult,
  RawSlidePerceptionResult,
  VlmRoiMeasureRequest,
  VlmRoiMeasureResult,
} from '@/lib/python/bridge';
import type { ImageOrientation, WebImageDataResult } from '@/lib/ai/web-search';
import type { AiProviderConfig } from '@/lib/ai/config';
import type {
  DeckDesignMemory,
  DeckSlideRole,
  DeckVisualPlan,
  PhotoEdgeFade,
  VisualSlidePlan,
  WebPhotoCuratorOverride,
} from '@/lib/ai/visual-planner';
import type { BatchSvgGeneratorOverride } from './vlm-svg-generator';

export class VisionKeyRequiredError extends Error {
  readonly code = 'VISION_KEY_REQUIRED' as const;
  constructor(
    message = '请先在右上角「模型设置」配置支持多模态看图的视觉大模型 API Key（如 gemini-3.8-flash / qwen-vl-max / gpt-4o）',
  ) {
    super(message);
    this.name = 'VisionKeyRequiredError';
  }
}

export class VlmPlanningError extends Error {
  readonly code = 'VLM_PLANNING_FAILED' as const;
  readonly visionModelUsed?: string;
  readonly plannerError?: string;
  constructor(message: string, opts?: { visionModelUsed?: string; plannerError?: string }) {
    super(message);
    this.name = 'VlmPlanningError';
    this.visionModelUsed = opts?.visionModelUsed;
    this.plannerError = opts?.plannerError;
  }
}


export type BackdropPlanMode = 'solid-gradient' | 'shared-content-bg' | 'bespoke-hero-bg';
export type BackdropLeaveSpaceSide = 'left' | 'right' | 'top' | 'bottom' | 'center';

export interface BackdropPlan {
  mode: BackdropPlanMode;
  backdropPrompt?: string;
  leaveSpaceSide?: BackdropLeaveSpaceSide;
}

export interface SafeZoneRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface LayoutSanityReport {
  clampedCount: number;
  alignedRows: number;
  separatedOverlaps: number;
  expandedCards: number;
}

export interface ForwardAuthorSlideParams {
  spec: SlideSpec;
  outlineSlide?: OutlineSlide;
  deckTitle: string;
  slideIndex: number;
  totalSlides: number;
  language: 'zh-CN' | 'en-US';
  designSystem: DesignSystem;
  /** Reference-only storyboard cell image. STRICTLY NEVER placed into backgroundDataUrl! */
  gridCellRefUrl?: string;
  /** Compact 1280x720 JPEG reference for VLM vision payloads (prevents large-PNG timeouts). */
  gridCellVlmRefUrl?: string;
  /** True when this slide owns this storyboard blueprint cell 1-to-1 (direct clean-plate & geometry lock). */
  isDirectBlueprintCell?: boolean;
  /** Cover bespoke backdrop / style anchor reference for visual continuity. */
  coverAnchorUrl?: string;
  /** Pre-generated 16:9 text-free hero backdrop (Enhancement #1). */
  bespokeBackdropDataUrl?: string;
  /** True provenance of bespokeBackdropDataUrl (prevents falsely marking AI/SVG fallbacks as 'web'). */
  bespokeBackdropSource?: 'web' | 'ai' | 'blueprint' | 'svg';
  bespokeBackdropSourceUrl?: string;
  bespokeBackdropSourceHost?: string;
  /** Pre-scanned safe-zone luminance & texture metrics for bespokeBackdropDataUrl (Enhancement #1). */
  bespokeBackdropScan?: BackdropZoneScanResult;
  /** Homologous 1-2 pure text-free content backdrop variants for shared-content-bg reuse. */
  sharedContentBgPool?: string[];
  /** Shared deck asset library for lossless assetRef reuse. */
  deckAssets?: DeckAssetLibrary;
  /** Asset IDs inventoried for this slide. */
  preferredSharedAssetIds?: string[];
  /** Pre-planned backdrop allocation from budget planner (Enhancement #4). */
  plannedBackdrop?: BackdropPlan;
  /** Whether a dedicated native transparent asset engine (Seedream 5.5 / GPT-Image-2.6) is configured (Enhancement #3). */
  hasNativeTransparentEngine?: boolean;
  /** Whether this slide is within the deck's bespoke-hero-bg budget (Enhancement #4). */
  allowBespokeHeroBg?: boolean;
  /** Whether to fetch real photographs from web search for bitmap slots. */
  enableWebSearch?: boolean;
  /** Optional pre-fetched real web photograph matched to this slide (from Stage 1 parallel pre-fetch). */
  prefetchedWebPhoto?: WebImageDataResult;
  /** Option 2 exact photo-lock pool pre-fetched BEFORE storyboard grid generation so final slides reuse the EXACT reference photo. */
  prefetchedWebPhotos?: WebImageDataResult[];
  /** Deck-wide pool of pre-fetched web photos (fallback for SIFT when image-gen swaps photos across cells). */
  deckPrefetchedWebPhotos?: WebImageDataResult[];
  /** Whether the reference blueprint actually has header/footer master chrome bands (default true). */
  referenceHasChrome?: boolean;
  /** Shared deck-wide set of already-used web image URLs to guarantee zero duplicates. */
  usedWebImageUrls?: Set<string>;
  aiConfig: AiProviderConfig;
  transparentStyleAnchorUrl?: string;
  /** Optional deck-level visual strategy (shared textured frame reuse + style-aware web-search gate). */
  deckVisualPlan?: DeckVisualPlan | null;
  /** Cross-slide Deck Design Memory carrying locked typography/card/header/framing/frame-plate tokens. */
  deckDesignMemory?: DeckDesignMemory | null;
  /** Optional pre-computed lossless Python raw perception (T1..Tn, R1..Rm, SoM overlay) for VLM-First track. */
  precomputedRawPerception?: RawSlidePerceptionResult;
  /** Authoritative per-slide semantic role decided by VLM Deck Plan. */
  slideRole?: DeckSlideRole;
  /** Explicit quality tier hint ('vlm-full' or 'vlm-failed'). */
  reconstructQualityTier?: 'vlm-full' | 'vlm-failed';
  /** Optional override for batched native SVG icon generation (used by deterministic contract tests). */
  batchSvgOverride?: BatchSvgGeneratorOverride;
  /** Optional override for VLM ROI caliper measurement (used by deterministic contract tests). */
  measureRoisOverride?: (req: VlmRoiMeasureRequest) => Promise<VlmRoiMeasureResult>;
  /** Optional pre-computed per-slide visual plan (used by deterministic tests or caller-provided planning). */
  visualSlidePlanOverride?: VisualSlidePlan | null;
  /** Enable VLM 2x3 contact-sheet visual curation for real web photos (default true when Vision key present). */
  enableVlmPhotoCurator?: boolean;
  /** Optional test override for VLM Visual Photo Curator contact-sheet decisions. */
  vlmCuratorOverride?: WebPhotoCuratorOverride;
  /** Deck-level shared clean Layer-0 textured-frame plate already generated on an earlier content slide (0 extra i2i calls). */
  sharedCleanFramePlateUrl?: string;
  /** Inner-board bounds + top perimeter color of sharedCleanFramePlateUrl so reuse only activates when BOTH geometry (<=22px) AND outer frame tone match! */
  sharedCleanFrameBoardBox?: { x: number; y: number; w: number; h: number; topPerimeterHex?: string };
  /** Optional override for Layer-0 clean textured-frame / cover plate generation (used by deterministic tests). */
  cleanFramePlateOverride?: (params: {
    referenceImageDataUrl: string;
    innerBoardFillHex?: string;
    innerBoardBox?: { x: number; y: number; w: number; h: number };
    preserveCoverScene?: boolean;
  }) => Promise<{ dataUrl: string | null }>;
  /** Optional override for i2i bitmap asset-sheet extraction (used by deterministic offline regression tests). */
  extractAssetSheetOverride?: (params: {
    referenceImageDataUrl: string;
    deckTitle?: string;
    slideTitle?: string;
    sheetKind?: 'illustrations' | 'small-icons';
    assetDescriptions?: Array<{
      id?: string;
      description: string;
      x: number;
      y: number;
      w: number;
      h: number;
      repeatCount?: number;
      keepSlotFrame?: boolean;
    }>;
    regionHints?: Array<{ x: number; y: number; w: number; h: number }>;
  }) => Promise<{ dataUrl: string | null; error?: string; finishReason?: string; isRecitationBlocked?: boolean }>;
  /** Optional override for web-photo fallback (e.g. testing Gemini IMAGE_RECITATION recovery offline). */
  webPhotoFallbackOverride?: (params: {
    query: string;
    orientation: ImageOrientation;
    box?: { x: number; y: number; w: number; h: number };
  }) => Promise<{ dataUrl: string; sourceUrl?: string; host?: string; title?: string } | null>;
  /** Optional progressive callback invoked right after Stage 1 perception resolves (before VLM planning). */
  onPerceptionReady?: (boxes: PerceptionBoxHint[]) => void;
  /** Optional progressive callback invoked right after Stage 2 native skeleton assembly (before Tier 3 hydration). */
  onSkeletonReady?: (snapshot: { backgroundColor?: string; elements: FreeformElement[] }) => void;
}

export interface PerceptionBoxHint {
  x: number;
  y: number;
  w: number;
  h: number;
  kind: 'text' | 'region' | 'image';
}

export interface ForwardAuthorSlideResult {
  slide: SlideSpec;
  backdropPlan: BackdropPlan;
  usedVlmForwardAuthor: boolean;
  usedBespokeHeroBg: boolean;
  usedTransparentAiAssets: number;
  usedWebImages: number;
  usedSvgIcons: number;
  swappedAssetCount: number;
  groundTruthCorrectedCount: number;
  scrimShieldCount: number;
  sanityReport: LayoutSanityReport;
  firstTransparentAssetUrl?: string;
  fallbackReason?: string;
  visualSlidePlan?: VisualSlidePlan;
  /** Clean Layer-0 textured-frame plate produced by this slide for reuse across sibling slides sharing the same frame. */
  generatedSharedFramePlateUrl?: string;
  /** Measured inner-board bounds + top perimeter color of generatedSharedFramePlateUrl for compatible cross-slide reuse. */
  generatedSharedFrameBoardBox?: { x: number; y: number; w: number; h: number; topPerimeterHex?: string };
  /** Actual count of image-to-image calls consumed on this slide (budget verification). */
  i2iCallCount?: number;
  /** True when the slide was assembled through the Stage 2->3 VLM-First Raw-Perception Engine. */
  usedVlmFirstEngine?: boolean;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Stage 5 (Item 7): "Visual Doctor" Vision QA (Diff Highlight + Full Surgical Toolkit + 1280px Normalization)
// Compares 1280px-normalized [Reference | Rendered | Pixel-Diff Red-Box Highlight], supports
// patches (including image mode repair), dropIds, addElements, and targeted reextractAssetBox ROI
// re-extraction (STRICTLY ZERO reference cropping), up to 2 rounds with strict rollback protection!
// ═══════════════════════════════════════════════════════════════════════════════

export interface SlideHealthMetrics {
  remainingOverflows: number;
  textOnPhotoCollisions: number;
  missingOutlineItems: number;
  duplicateItemTitles: number;
  duplicateCopyBlocks: number;
  invisibleLowContrastRuns: number;
  textTextOverlaps: number;
  orphanBorderLines: number;
  overWideScrims: number;
  squeezedNarrowTexts: number;
  cardRightEdgeClips?: number;
  crossLanguageChromeViolations: number;
  structuralPenalty: number;
}

export interface AestheticQaRunSpec {
  text: string;
  colorHex?: string;
  bold?: boolean;
  fontWeight?: number;
  fontSizePx?: number;
}

export interface AestheticQaPatch {
  id: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  zIndex?: number;
  /** Optional outline-grounded copy repair (strictly verified against spec title/subtitle/items). */
  text?: string;
  /** Optional inline rich-text run styling patch (e.g. colored index + bold lead title + regular body). */
  runs?: AestheticQaRunSpec[];
  /** Optional explicit bleed contract override honored on shapes, lines, AND images. */
  bleedMode?: ElementBleedMode;
  fontSizePx?: number;
  fontWeight?: number;
  align?: 'left' | 'center' | 'right';
  lineHeightRatio?: number;
  letterSpacingPx?: number;
  fontFamily?: string;
  colorHex?: string;
  shapeKind?: ShapeKind;
  /** Optional per-corner radii [tl, tr, br, bl] compiled into asymmetric svgPath when corners differ. */
  cornerRadii?: [number, number, number, number];
  fillHex?: string;
  fillAlpha?: number;
  borderHex?: string;
  radiusPx?: number;
  opacity?: number;
  borderWidthPx?: number;
  lineDirection?: 'horizontal' | 'vertical' | 'diag-down' | 'diag-up';
  bottomGlowHex?: string;
  specularHighlight?: boolean;
  fit?: 'cover' | 'contain';
  transparentAsset?: boolean;
  /** Optional per-side photo edge-fade repair; paired scrim_feather_* automatically syncs/rebuilds. */
  edgeFade?: PhotoEdgeFade;
}

export interface VisualDoctorReextractRequest {
  id?: string;
  description: string;
  kind?: 'real-photo' | 'illustration-cutout' | 'small-icon' | 'scene-panel';
  box: { x: number; y: number; w: number; h: number };
  keepSlotFrame?: boolean;
}

export interface VisualDoctorDecisionPayload {
  score?: number;
  issue?: string;
  /** Optional slide-level solid canvas backgroundColor repair (re-syncs bg-matched feather scrims). */
  backgroundColor?: string;
  patches?: AestheticQaPatch[];
  dropIds?: string[];
  addElements?: Array<Record<string, unknown>>;
  reextractAssetBox?: VisualDoctorReextractRequest[];
}
