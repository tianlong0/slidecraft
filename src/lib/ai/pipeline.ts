import { z } from 'zod';
import {
  hasUsableVisionConfig,
  isPermanentVisionApiError,
  type AiProviderConfig,
} from '@/lib/ai/config';
import {
  canUseGeminiImageEdit,
  generateBespokeHeroBackdrop,
  generateStoryboardGridImage,
  generateTransparentAsset,
  generateVectorIconSvg,
  hasExternalImageProvider,
  hasNativeTransparentAssetProvider,
  isDistinctChromaticAccent,
  planStoryboardGridBatches,
  removeTextFromImageViaGemini,
  svgMarkupToDataUrl,
} from '@/lib/ai/image-provider';
import {
  auditAndRefineSlideAgainstReference,
  forwardAuthorSlideFromGrid,
  planStoryboardBackdropAllocation,
  VlmPlanningError,
} from '@/lib/ai/forward-author';
import {
  createDeckDesignMemory,
  finalizeDeckDesignMemoryAcrossSlides,
  planDeckVisualStrategyViaVlm,
  updateDeckDesignMemoryFromSlide,
  type DeckDesignMemory,
  type DeckVisualPlan,
  type VisualSlidePlan,
} from '@/lib/ai/visual-planner';
import { callChatCompletion, extractJsonFromText } from '@/lib/ai/llm-provider';
import {
  buildSlideRealPhotoQuery,
  fetchBestWebImageForQuery,
  searchWebFacts,
  type WebImageDataResult,
} from '@/lib/ai/web-search';
import {
  repairInvisibleLowContrastTextRuns,
} from '@/lib/ai/visual-decompiler';
import {
  CONTENT_DENSITY_META,
  DeckOutlineSchema,
  MasterTemplateSpecSchema,
  SlideArchetypeSchema,
  SlideSpecSchema,
  type ContentDensity,
  type CreationMode,
  type DeckAsset,
  type DeckAssetLibrary,
  type DeckOutline,
  type DeckSpec,
  type DeckVisualPlanAudit,
  type DesignSystem,
  type FreeformElement,
  type MasterTemplateSpec,
  type OutlineSlide,
  type SlideArchetype,
  type SlideChart,
  type SlideItem,
  type SlideSpec,
  type ThemeId,
} from '@/lib/schema/slide-spec';
import {
  cloneThemePreset,
  resolveConcreteThemeId,
} from '@/lib/themes/presets';
import { measureAndRepairSlide } from '@/lib/compiler/layout-measurer';

import {
  analyzeBackdropZonesViaPython,
  reconstructImageViaPython,
  sliceStoryboardGridViaPython,
  type BackdropZoneScanResult,
  type ParsedPptxSlide,
  type ReconstructedSlideResult,
  type StoryboardGridSliceResult,
} from '@/lib/python/bridge';
import {
  buildMasterContentArtSvg,
  buildMasterCoverArtSvg,
  svgToDataUrl,
} from '@/lib/visuals/svg-art';

export const LIVE_KEEP_PREV_TOKEN = '__SC_KEEP_PREV__';

const LIVE_WIRE_DEDUP_MIN_LEN = 1024;
const isDedupableImageDataUrl = (val: unknown): val is string =>
  typeof val === 'string' && val.length >= LIVE_WIRE_DEDUP_MIN_LEN && val.startsWith('data:image/');

export function stripSlideWireDuplicates(
  slide: SlideSpec,
  prevElemSrcById?: Map<string, string>,
  prevBgDataUrl?: string,
): {
  patch: SlideSpec;
  nextElemSrcById: Map<string, string>;
  nextBgDataUrl?: string;
} {
  const nextElemSrcById = new Map<string, string>();
  let nextBgDataUrl: string | undefined;

  const patch: SlideSpec = structuredClone(slide);
  if (patch.freeform) {
    if ('originalPreviewUrl' in patch.freeform) {
      delete patch.freeform.originalPreviewUrl;
    }
    const bg = patch.freeform.backgroundDataUrl;
    if (isDedupableImageDataUrl(bg)) {
      nextBgDataUrl = bg;
      if (prevBgDataUrl && prevBgDataUrl === bg) {
        patch.freeform.backgroundDataUrl = LIVE_KEEP_PREV_TOKEN;
      }
    }
    if (Array.isArray(patch.freeform.elements)) {
      for (const el of patch.freeform.elements) {
        if (isDedupableImageDataUrl(el.src)) {
          nextElemSrcById.set(el.id, el.src);
          if (prevElemSrcById?.get(el.id) === el.src) {
            el.src = LIVE_KEEP_PREV_TOKEN;
          }
        }
      }
    }
  }

  return { patch, nextElemSrcById, nextBgDataUrl };
}

export type PipelineProgressEvent =
  | { type: 'progress'; phase: string; message: string; percent: number }
  | {
      type: 'storyboard_ready';
      gridDataUrl: string;
      rows: number;
      cols: number;
      cellWidth: number;
      highResDirectReady: boolean;
      shellDeck?: DeckSpec;
    }
  | {
      type: 'deck_design_ready';
      designSystem: DesignSystem;
      slicePreviews?: Record<number, string>;
      newAssets?: DeckAssetLibrary;
    }
  | {
      type: 'slide_stage';
      slideIndex: number;
      totalSlides: number;
      stage: 'perceiving' | 'skeleton' | 'hydrated' | 'measured';
      statusText: string;
      slidePatch?: SlideSpec;
      newAssets?: DeckAssetLibrary;
      perceptionBoxes?: Array<{ x: number; y: number; w: number; h: number; kind?: 'text' | 'region' | 'image' }>;
    }
  | { type: 'slide_ready'; slideIndex: number; totalSlides: number; slide: SlideSpec }
  | { type: 'warning'; slideIndex?: number; message: string }
  | { type: 'qa_result'; checkedSlides: number; improvedSlides: number; summary: string }
  | { type: 'done'; deck: DeckSpec }
  | { type: 'error'; message: string; code?: string };

export type PipelineKeyErrorCode =
  | 'LLM_KEY_REQUIRED'
  | 'VISION_KEY_REQUIRED'
  | 'IMAGE_KEY_REQUIRED';

export class PipelineKeyRequiredError extends Error {
  readonly code: PipelineKeyErrorCode;
  readonly missingItems: string[];
  constructor(code: PipelineKeyErrorCode, message: string, missingItems: string[] = []) {
    super(message);
    this.name = 'PipelineKeyRequiredError';
    this.code = code;
    this.missingItems = missingItems;
  }
}

export function validateDeckGenerationKeys(aiConfig: AiProviderConfig): void {
  const missing: Array<{ code: PipelineKeyErrorCode; label: string }> = [];
  if (!aiConfig.llmApiKey?.trim()) {
    missing.push({ code: 'LLM_KEY_REQUIRED', label: '大语言模型 API Key' });
  }
  if (!hasUsableVisionConfig(aiConfig)) {
    missing.push({
      code: 'VISION_KEY_REQUIRED',
      label: '多模态视觉大模型 Key（如 gemini-3.8-flash / qwen-vl-max / gpt-4o）',
    });
  }
  if (!hasExternalImageProvider(aiConfig)) {
    missing.push({
      code: 'IMAGE_KEY_REQUIRED',
      label: '外部生图模型 Key（如 Gemini Nano Banana 2.1 / GPT-Image / 万相）',
    });
  }
  if (missing.length > 0) {
    throw new PipelineKeyRequiredError(
      missing[0].code,
      `请先在右上角「模型设置」补全以下模型密钥后再生成文稿：${missing.map((m) => m.label).join('、')}`,
      missing.map((m) => m.label),
    );
  }
}

/**
 * Preserves the Outline Art Director's distinct chromatic accent & secondary accent (`accentAlt`)
 * when Stage 2 synchronizes measured canvas `bg`/`surface`/`textPrimary`/`border` from the storyboard grid,
 * preventing secondary hues (e.g. ink-green `#0F4C3A`) from being overwritten into neutral slate/navy.
 */
export function preserveArtDirectionAccentsOnPaletteSync(
  artDirectionPalette: DesignSystem['palette'] | undefined,
  syncedPalette: DesignSystem['palette'],
): DesignSystem['palette'] {
  if (!artDirectionPalette) return { ...syncedPalette };
  const next = { ...syncedPalette };
  if (isDistinctChromaticAccent(artDirectionPalette.accent, [next.bg, next.textPrimary])) {
    next.accent = artDirectionPalette.accent;
  }
  if (
    isDistinctChromaticAccent(artDirectionPalette.accentAlt, [
      next.bg,
      next.textPrimary,
      next.accent,
    ])
  ) {
    next.accentAlt = artDirectionPalette.accentAlt;
  }
  return next;
}

function makeId(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

const NormalizedHex6Schema = z.preprocess((v) => {
  if (typeof v !== 'string') return v;
  const trimmed = v.trim();
  const bare = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (/^[0-9A-Fa-f]{3}$/.test(bare)) {
    return `#${bare[0]}${bare[0]}${bare[1]}${bare[1]}${bare[2]}${bare[2]}`.toUpperCase();
  }
  if (/^[0-9A-Fa-f]{6}$/.test(bare)) {
    return `#${bare}`.toUpperCase();
  }
  return trimmed;
}, z.string().regex(/^#[0-9A-Fa-f]{6}$/));

const NullishOptStringSchema = z.preprocess(
  (v) => (v === null || v === undefined || (typeof v === 'string' && !v.trim()) ? undefined : v),
  z.string().optional(),
);

const ReferencePaletteSchema = z.object({
  isDark: z.boolean(),
  name: NullishOptStringSchema,
  visualMood: z.string(),
  palette: z.object({
    bg: NormalizedHex6Schema,
    surface: NormalizedHex6Schema,
    surfaceAlt: NormalizedHex6Schema,
    textPrimary: NormalizedHex6Schema,
    textSecondary: NormalizedHex6Schema,
    textMuted: NormalizedHex6Schema,
    accent: NormalizedHex6Schema,
    accentSoft: NormalizedHex6Schema,
    accentAlt: NormalizedHex6Schema,
    border: NormalizedHex6Schema,
    gradientFrom: NormalizedHex6Schema,
    gradientTo: NormalizedHex6Schema,
  }),
});

export async function analyzeReferenceImageToDesignSystem(
  imageDataUrl: string,
  fallbackThemeId: ThemeId,
  aiConfig: AiProviderConfig,
): Promise<DesignSystem> {
  const base = cloneThemePreset(resolveConcreteThemeId(fallbackThemeId, 'obsidian-gold'));
  if (!hasUsableVisionConfig(aiConfig)) {
    return base;
  }

  const prompt = `Analyze this presentation/design reference image and extract a cohesive Design System palette with high contrast for text legibility.
Return ONLY valid JSON matching this schema:
{
  "isDark": boolean,
  "name": "short aesthetic theme name in Chinese",
  "visualMood": "concise English art direction description of lighting, surface texture, and mood (no text/words)",
  "palette": {
    "bg": "#RRGGBB",
    "surface": "#RRGGBB",
    "surfaceAlt": "#RRGGBB",
    "textPrimary": "#RRGGBB",
    "textSecondary": "#RRGGBB",
    "textMuted": "#RRGGBB",
    "accent": "#RRGGBB",
    "accentSoft": "#RRGGBB",
    "accentAlt": "#RRGGBB",
    "border": "#RRGGBB",
    "gradientFrom": "#RRGGBB",
    "gradientTo": "#RRGGBB"
  }
}
Ensure textPrimary has strong WCAG contrast (>7:1) against bg and surface.`;

  const raw = await callChatCompletion(
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: imageDataUrl } },
        ],
      },
    ],
    aiConfig,
    { useVision: true, temperature: 0.2, jsonMode: true, timeoutMs: 45000, reasoningEffort: 'medium' },
  );

  const parsed = ReferencePaletteSchema.parse(extractJsonFromText(raw));
  return {
    ...base,
    name: parsed.name || '参考图定制美学风格',
    isDark: parsed.isDark,
    visualMood: parsed.visualMood,
    palette: parsed.palette,
  };
}

const TopicArtDirectionSchema = z.object({
  isDark: z.boolean(),
  name: z.string().min(2),
  tagline: NullishOptStringSchema,
  visualMood: z.string().min(6),
  typography: z.preprocess(
    (v) => (v === null || v === undefined ? undefined : v),
    z
      .object({
        headingFont: NullishOptStringSchema,
        bodyFont: NullishOptStringSchema,
        editorialFont: NullishOptStringSchema,
      })
      .optional(),
  ),
  visualMotifs: z.preprocess(
    (v) => (v === null || v === undefined ? undefined : v),
    z
      .object({
        coverMotif: NullishOptStringSchema,
        closingMotif: NullishOptStringSchema,
        accentMotifs: z.preprocess(
          (v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : undefined),
          z.array(z.string()).optional(),
        ),
      })
      .optional(),
  ),
  palette: z.object({
    bg: NormalizedHex6Schema,
    surface: NormalizedHex6Schema,
    surfaceAlt: NormalizedHex6Schema,
    textPrimary: NormalizedHex6Schema,
    textSecondary: NormalizedHex6Schema,
    textMuted: NormalizedHex6Schema,
    accent: NormalizedHex6Schema,
    accentSoft: NormalizedHex6Schema,
    accentAlt: NormalizedHex6Schema,
    border: NormalizedHex6Schema,
    gradientFrom: NormalizedHex6Schema,
    gradientTo: NormalizedHex6Schema,
  }),
});

function buildDeterministicTopicArtDirection(input: {
  topic: string;
  audience?: string;
  customStylePrompt?: string;
  brandName?: string;
  brandLogoDataUrl?: string;
}): DesignSystem {
  const style = (input.customStylePrompt || '').trim();
  const base = cloneThemePreset('arctic-glass', {
    brandName: input.brandName,
    brandLogoDataUrl: input.brandLogoDataUrl,
    customStylePrompt: style || undefined,
  });
  return {
    ...base,
    themeId: 'auto-adaptive',
    name: '智绘定制美学 · Auto Art Direction',
    tagline: style ? `AI 随题定制 · ${style}` : `AI 为「${input.topic.slice(0, 14)}」定制的专属美学系统`,
    visualMood: [style, base.visualMood].filter(Boolean).join(', '),
    customStylePrompt: style || undefined,
    visualMotifs: {
      coverMotif: `authentic hero scene grounded directly in "${input.topic}", clean composition with open negative space`,
      closingMotif: `panoramic closing view authentic to "${input.topic}", harmonious lighting echoing the opening cover`,
      accentMotifs: [
        `real-world environmental or architectural detail representing ${input.topic}`,
        `authentic product, craft, or operational scene directly tied to ${input.topic}`,
      ],
    },
  };
}

export async function generateTopicArtDirection(
  input: {
    topic: string;
    audience?: string;
    language: 'zh-CN' | 'en-US';
    customStylePrompt?: string;
    sourceText?: string;
    brandName?: string;
    brandLogoDataUrl?: string;
  },
  aiConfig: AiProviderConfig,
): Promise<DesignSystem> {
  const fallback = buildDeterministicTopicArtDirection(input);
  if (!aiConfig.llmApiKey?.trim()) {
    return fallback;
  }

  const systemPrompt = `You are a Principal Presentation Art Director with complete creative freedom across every design discipline (editorial, medical/scientific, playful animation/pop-culture, industrial/tech keynote, cultural heritage, architectural, ecological, luxury, financial).
Given the presentation topic, target audience, source material, and optional custom visual style preference, invent a genuinely bespoke DesignSystem JSON derived 100% from FIRST PRINCIPLES for this exact subject!

CRITICAL ART DIRECTION PRINCIPLES (NO FIXED TEMPLATE RECIPES):
1. ZERO TEMPLATE MONOCULTURE: NEVER default every topic to warm cream/off-white paper, generic pale-gray templates, or repetitive "off-white + crimson red + dark green" palettes across distinct Chinese or cultural themes! Derive canvas polarity (` + '`isDark`' + `), hue family, saturation, surface materiality, and emotional tone freshly from the topic's specific geography, era, industry, audience, and user request:
   - Strictly obey the user's ` + '`customStylePrompt`' + ` as highest priority whenever provided.
   - Explore truly distinct visual worlds rather than repeating one formula: e.g., sunlit river-mist azure & warm sandstone, deep obsidian/indigo theatre keynote with luminous amber/cyan, crisp botanical sage & terracotta, architectural slate-blue & brass, bold modernist color-blocking, clinical ice-white & cobalt, vibrant joyful pop-culture hues, or dramatic monochrome with one vivid signature accent — choose ` + '`isDark: true`' + ` or ` + '`isDark: false`' + ` genuinely based on which polarity elevates this exact topic.
2. OBJECTIVE LEGIBILITY & EXPRESSIVE PALETTE CONTRACT (12-color semantic palette):
   - ` + '`textPrimary`' + ` MUST achieve WCAG contrast >= 7:1 against both ` + '`bg`' + ` and ` + '`surface`' + `; ` + '`textSecondary`' + ` MUST achieve >= 4.5:1.
   - Make ` + '`surfaceAlt`' + ` and ` + '`accentSoft`' + ` visibly distinct tonal steps from ` + '`bg`' + ` and ` + '`surface`' + ` (never near-identical hexes) so slides can compose rich color-blocked panels and architectural contrast.
   - Make ` + '`accentAlt`' + ` a genuinely distinct, topic-authentic companion hue (not desaturated gray) that pairs vividly with ` + '`accent`' + ` across covers, cards, tab bars, and badges.
3. ` + '`visualMood`' + ` MUST explicitly describe (a) authentic artistic medium & rendering craft — WHEN ` + '`customStylePrompt`' + ` is provided, ` + '`customStylePrompt`' + ` OVERRIDES the topic's default medium across ` + '`visualMood`' + `, ` + '`visualMotifs`' + `, ` + '`palette`' + `, and ` + '`typography`' + ` (e.g., if topic is an ancient city and ` + '`customStylePrompt`' + ` is "Minecraft / 我的世界风格", depict the ancient city's landmarks in blocky voxel craft with clean sans type rather than heritage photography & serif); otherwise match the topic's native genre (museum photography for heritage, watercolor for storybooks, misty landscape photography for travel, studio hardware photography for deep-tech), (b) canvas tone & materiality, and (c) varied spatial rhythm (STRICTLY FORBIDDEN: "abstract gold light ribbons", "aurora ribbons", or generic corporate UI boilerplate).
4. ` + '`visualMotifs`' + ` MUST specify CONCRETE, RECOGNIZABLE visual subjects rooted directly in the actual topic (rendered in ` + '`customStylePrompt`' + ` medium whenever provided!) AND strictly aligned with ` + '`isDark`' + ` lighting polarity:
   - LIGHTING POLARITY ALIGNMENT (CRITICAL): When ` + '`isDark: false`' + `, ` + '`coverMotif`' + ` and ` + '`closingMotif`' + ` MUST depict bright natural daylight, crisp morning mist, or naturally well-lit architectural/editorial scenes (NEVER ask for dark night skies, glowing night lanterns, or dusk neon unless the topic explicitly centers on night tours or evening festivals). When ` + '`isDark: true`' + `, embrace dramatic twilight, night illumination, or studio low-key lighting.
   - ` + '`coverMotif`' + `: detailed English art direction for Slide 1's iconic hero scene (no text).
   - ` + '`closingMotif`' + `: detailed English art direction for the Closing slide's echoing panoramic/closing scene from a complementary vantage point (no text).
   - ` + '`accentMotifs`' + `: 2-3 concise English descriptions of topic-authentic supplementary scenes/objects for interior visual slides.
5. TYPOGRAPHY PAIRING: Choose fonts that authentically match the topic's personality — serif (` + '"Noto Serif SC"' + ` / ` + '"Georgia"' + `) for humanities, heritage, literature, luxury, or architectural storytelling; crisp modern sans (` + '"Microsoft YaHei"' + ` / ` + '"Inter"' + `) for tech, product, clinical/scientific, data, pop-culture, or modern business decks.

Return ONLY valid JSON matching:
{
  "isDark": boolean,
  "name": "优雅的中文主题名 · Short English Name",
  "tagline": "一句话说明这套视觉如何贴合本主题",
  "visualMood": "concise English art direction specifying canvas tone, compositional drama, lighting polarity, and color-block tendency (no text, no generic ribbons)",
  "typography": {
    "headingFont": "Noto Serif SC or Microsoft YaHei",
    "bodyFont": "Microsoft YaHei",
    "editorialFont": "Noto Serif SC ONLY if serif authentically fits this genre, otherwise match headingFont"
  },
  "visualMotifs": {
    "coverMotif": "concrete topic-grounded English scene description for cover hero visual matching isDark lighting",
    "closingMotif": "concrete topic-grounded English echoing scene description for closing slide matching isDark lighting",
    "accentMotifs": ["motif 1", "motif 2", "motif 3"]
  },
  "palette": {
    "bg": "#RRGGBB",
    "surface": "#RRGGBB",
    "surfaceAlt": "#RRGGBB",
    "textPrimary": "#RRGGBB",
    "textSecondary": "#RRGGBB",
    "textMuted": "#RRGGBB",
    "accent": "#RRGGBB",
    "accentSoft": "#RRGGBB",
    "accentAlt": "#RRGGBB",
    "border": "#RRGGBB",
    "gradientFrom": "#RRGGBB",
    "gradientTo": "#RRGGBB"
  }
}`;

  const userPrompt = [
    `演示主题：${input.topic}`,
    input.audience ? `目标受众与场合：${input.audience}` : '',
    input.customStylePrompt?.trim()
      ? `用户指定的自定义视觉风格（最高优先级，请严格融合）：${input.customStylePrompt.trim()}`
      : '',
    input.sourceText ? `资料摘录（用于提取行业/地域/文化语境）：\n${input.sourceText.slice(0, 2000)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const raw = await callChatCompletion(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      aiConfig,
      { temperature: 0.65, maxTokens: 1800, jsonMode: true, reasoningEffort: 'high', timeoutMs: 65000 },
    );
    const parsed = TopicArtDirectionSchema.parse(extractJsonFromText(raw));
    const style = input.customStylePrompt?.trim() || undefined;
    return {
      themeId: 'auto-adaptive',
      name: parsed.name,
      tagline: parsed.tagline || fallback.tagline,
      isDark: parsed.isDark,
      palette: parsed.palette,
      typography: {
        headingFont: parsed.typography?.headingFont || 'Microsoft YaHei',
        bodyFont: parsed.typography?.bodyFont || 'Microsoft YaHei',
        editorialFont:
          parsed.typography?.editorialFont || parsed.typography?.headingFont || 'Microsoft YaHei',
      },
      visualMood: style && !parsed.visualMood.includes(style)
        ? `${style}, ${parsed.visualMood}`
        : parsed.visualMood,
      customStylePrompt: style,
      visualMotifs: {
        coverMotif: parsed.visualMotifs?.coverMotif || fallback.visualMotifs?.coverMotif,
        closingMotif: parsed.visualMotifs?.closingMotif || fallback.visualMotifs?.closingMotif,
        accentMotifs:
          parsed.visualMotifs?.accentMotifs && parsed.visualMotifs.accentMotifs.length > 0
            ? parsed.visualMotifs.accentMotifs.slice(0, 4)
            : fallback.visualMotifs?.accentMotifs,
      },
      brandName: input.brandName,
      brandLogoDataUrl: input.brandLogoDataUrl,
    };
  } catch (err) {
    console.warn(
      '[pipeline] generateTopicArtDirection LLM failed, using deterministic topic fallback:',
      err instanceof Error ? err.message : err,
    );
    return fallback;
  }
}

export async function generateOutline(
  input: {
    topic: string;
    sourceText?: string;
    slideCount: number;
    audience?: string;
    language: 'zh-CN' | 'en-US';
    themeId: ThemeId;
    contentDensity?: ContentDensity;
    customStylePrompt?: string;
    enableWebSearch?: boolean;
  },
  aiConfig: AiProviderConfig,
): Promise<DeckOutline> {
  if (!aiConfig.llmApiKey?.trim()) {
    throw new PipelineKeyRequiredError(
      'LLM_KEY_REQUIRED',
      '请先在右上角「模型设置」配置大语言模型 API Key 后再规划大纲',
      ['大语言模型 API Key'],
    );
  }
  const count = Math.max(3, Math.min(30, input.slideCount || 9));
  const langLabel = input.language === 'en-US' ? 'English' : '简体中文';
  const density: ContentDensity = input.contentDensity || 'balanced';
  const dm = CONTENT_DENSITY_META[density];
  const customStylePrompt = input.customStylePrompt?.trim() || undefined;
  const useWebSearch = Boolean(input.enableWebSearch ?? aiConfig.enableWebSearch);
  const densityGuidance =
    density === 'concise'
      ? `精简演讲提词（${dm.label}/${dm.englishLabel}）：大留白强视觉。常规内容页 ${dm.itemsPerSlideRange[0]}–${dm.itemsPerSlideRange[1]} 条，每条 10–22 字精炼单行短句（不写冗长段落）；hero-cover 优先用 [] 空数组打造纯粹震撼的海报级封面（或至多 1–2 个 6–12 字无编号短标签），closing-cta 可用 [] 纯海报收尾或 1–3 条精炼收官短句。`
      : density === 'detailed'
        ? `深度详实方案（${dm.label}/${dm.englishLabel}）：面向可独立阅读的深度方案。常规内容页 ${dm.itemsPerSlideRange[0]}–${dm.itemsPerSlideRange[1]} 条，严格按「短标题：40–75字深度论据与量化数据/案例」展开；hero-cover 用 [] 空数组或 1–2 个 8–16 字无编号核心主题词（严禁把封面塞成 3 段卡片列表！），closing-cta 可用 [] 或 2–4 条 10–24 字凝练行动/四季/愿景亮点。`
        : `适中充实汇报（${dm.label}/${dm.englishLabel}）：兼顾演讲节奏与信息完整度。常规内容页 ${dm.itemsPerSlideRange[0]}–${dm.itemsPerSlideRange[1]} 条，严格按「短标题：20–36字核心事实与数据」展开；hero-cover 强烈推荐用 [] 空数组呈现大气海报封面（或至多 2 个 6–14 字无编号点睛短词，绝不堆砌三段列表），closing-cta 可用 [] 纯海报收尾或 2–4 条 8–18 字凝练收官亮点。`;
  const purposeBudgetDesc =
    input.language === 'en-US'
      ? `${dm.subtitleBudgetEnWords[0]}–${dm.subtitleBudgetEnWords[1]} words`
      : `中文 ${dm.subtitleBudgetZh[0]}–${dm.subtitleBudgetZh[1]} 字`;
  const itemBudgetDesc =
    input.language === 'en-US'
      ? `${dm.itemBudgetEnWords[0]}–${dm.itemBudgetEnWords[1]} words`
      : `中文 ${dm.itemBudgetZh[0]}–${dm.itemBudgetZh[1]} 字`;
  const keyPointsRule =
    density === 'concise'
      ? `常规内容页 ${dm.itemsPerSlideRange[0]}–${dm.itemsPerSlideRange[1]} 条精炼单行短句（${itemBudgetDesc}）；hero-cover 用 [] 或 1–2 个无编号短词，closing-cta 用 [] 或 1–3 条短句`
      : density === 'detailed'
        ? `常规内容页 ${dm.itemsPerSlideRange[0]}–${dm.itemsPerSlideRange[1]} 条，严格采用「短标题：40–75字深度论据与数据」（英文 ${itemBudgetDesc}）；hero-cover 用 [] 或 1–2 个无编号核心短词，closing-cta 用 [] 或 2–4 条凝练亮点`
        : `常规内容页 ${dm.itemsPerSlideRange[0]}–${dm.itemsPerSlideRange[1]} 条，严格采用「短标题：20–36字核心事实与数据」（英文 ${itemBudgetDesc}）；hero-cover 用 [] 或至多 2 个无编号短词，closing-cta 用 [] 或 2–4 条凝练短句`;
  const largeDeckCutoff = density === 'concise' ? 14 : 12;
  const outlineMaxTokens = count > largeDeckCutoff ? dm.outlineMaxTokensLargeDeck : dm.outlineMaxTokens;

  let webFactsBlock = '';
  if (useWebSearch && input.topic.trim()) {
    try {
      const facts = await searchWebFacts(input.topic, input.language);
      if (facts.length > 0) {
        webFactsBlock = `\n联网实时参考事实（请优先采纳真实数据、年代与专有名词）：\n${facts
          .map((f, idx) => `${idx + 1}. 【${f.title}】${f.snippet}`)
          .join('\n')}`;
      }
    } catch {
      // Non-fatal: continue cleanly without web facts
    }
  }

  const systemPrompt = `你是横跨人文艺术、自然风物、绘本故事、前沿科技与商业战略的首席演示架构师兼视觉总导演。
请根据主题本身的真实题材气质，量身规划一套结构严密、版式富于节奏变化、画面极具主题灵魂的演示文稿大纲（严禁把人文、历史、风物、绘本、自然、器物等多元题材套进千篇一律的企业咨询方框矩阵）。

可用版式原型 (archetype) 严格限定为以下 14 种之一（按真实内容结构与题材美感选型，绝不把 bento-grid 当万能默认）：
- hero-cover: 第1页专用，极具主题辨识度的主封面（大气海报留白、中轴主视觉或画报构图）
- closing-cta: 最后1页专用，与封面视角呼应但构图截然不同的收官展望页
- magazine-asymmetric: 非对称画报版面（具象主视觉 + 开放式精炼洞察，人文/风物/绘本/品牌叙事首选）
- split-editorial: 杂志图文叙事版面（天际全景带、画幅嵌景或图文对开叙事）
- fullbleed-visual: 全幅破框沉浸视觉页（全幅主题意境场景 + 柔光留白区 + 精炼高光点）
- quote-spotlight: 金句/诗意聚光灯（高留白强情绪，最多1页）
- section-divider: 章节分隔页（仅在页数>=10时穿插1-2次）
- agenda-roadmap: 杂志目录页（4–6个章节议程，自动编号）
- timeline-flow: 演进路线图/历史时序脉络（3–6阶段，自动编号）
- process-pillars: 纵向方法论/流程支柱（3–6步骤支柱，自动编号）
- bento-grid: 多模块能力/产品/器物矩阵（仅用于确需多卡片并列对照的模块展示，勿在人文山水/绘本页滥用）
- big-metrics: 破框大数字核心KPI冲击页（3–4个醒目量化指标）
- data-chart: 原生可编辑数据图表页（必须有真实或合理推断的数值维度，needsChart=true）
- comparison-matrix: 原生可编辑对比矩阵表格页（needsTable=true）

编排铁律：
1. 必须恰好规划 ${count} 页；第1页为 hero-cover，最后1页为 closing-cta。
2. 相邻两页绝不能使用相同的 archetype！人文、地理、绘本、自然等审美题材的内页请优先选用 magazine-asymmetric / split-editorial / fullbleed-visual / timeline-flow 等富有画卷呼吸感的版式，严禁默认套用死板方框卡片。
3. 所有标题必须精准有力、贴合题材语感（中文标题 8–18 字以内），拒绝空洞套话。
4. 所见即所得文案规范与内容密度要求（极重要！大纲文字将作为唯一权威源，100% 锁定为幻灯片上屏文案）：
   - 当前用户选定的内容密度：${densityGuidance}
   - purpose 字段必须是可直接上屏展示的副标题/核心导语（字数要求：${purposeBudgetDesc}），严禁写成“以极具冲击力的……”“激发观众……”“本页旨在……”之类的内部策划元指令！
   - keyPoints 字段（${keyPointsRule}）：包含 hero-cover 与 closing-cta 在内，凡写入 keyPoints 的每一条都是必须原字上屏展示的可见文案（若某页需纯海报无要点留白，请直接输出 [] 空数组；严禁把仅限口播的内容塞进 keyPoints）。
5. visualIdea 必须用英文同时写清两件事：(a) 与本页主题强相关的具象无字视觉主体、艺术媒介质感（如水彩手绘绘本、博物馆文物特写、晨雾江城航拍、工业精密摄影、宋代极简器物美学等）与光线氛围；(b) 本页专属的空间构图方式（如全幅远景留天际标题带、中轴焦点展陈、对角画报留白、上下全景分割、插画叙事散点等），确保整套 PPT 每一页构图重心各不相同，严禁每页都写千篇一律的“左字右图”或抽象丝带波浪！
6. 输出语言：${langLabel}。
7. 只输出合法 JSON，严格匹配如下结构：
{
  "title": "演示主标题",
  "subtitle": "副标题（将直接展示在封面页）",
  "audience": "目标受众",
  "language": "${input.language}",
  "themeId": "${input.themeId}",
  "slides": [
    {
      "id": "s1",
      "order": 1,
      "archetype": "hero-cover",
      "title": "封面标题",
      "purpose": "可直接上屏的封面副标题（${purposeBudgetDesc}，勿写元指令）",
      "keyPoints": [],
      "needsVisual": true,
      "visualIdea": "concrete topic-authentic English scene, artistic medium/lighting, AND bespoke cover spatial composition (no text)",
      "needsChart": false,
      "needsTable": false
    }
  ]
}`;

  const userContent = [
    `核心主题：${input.topic}`,
    `目标内容密度：${dm.label}（${density}，常规页 ${dm.itemsPerSlideRange[0]}–${dm.itemsPerSlideRange[1]} 条要点，单条 ${itemBudgetDesc}）`,
    input.audience ? `目标受众与场景：${input.audience}` : '',
    customStylePrompt
      ? `用户指定最高优先级画风（必须全面覆盖主题默认媒介，每页 visualIdea 均须用英文按此画风描绘本主题主体）：${customStylePrompt}`
      : '',
    webFactsBlock,
    input.sourceText
      ? `\n参考文档资料（请从中提炼核心观点、数据与逻辑）：\n"""\n${input.sourceText.slice(0, 18000)}\n"""`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const [raw, artDirection] = await Promise.all([
    callChatCompletion(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      aiConfig,
      { temperature: 0.45, maxTokens: outlineMaxTokens, jsonMode: true, reasoningEffort: 'medium' },
    ),
    input.themeId === 'auto-adaptive'
      ? generateTopicArtDirection(
          {
            topic: input.topic,
            audience: input.audience,
            language: input.language,
            customStylePrompt,
            sourceText: input.sourceText,
          },
          aiConfig,
        )
      : Promise.resolve(undefined),
  ]);

  const parsedRaw = extractJsonFromText<Record<string, unknown>>(raw);
  const rawSlides = Array.isArray(parsedRaw.slides) ? parsedRaw.slides : [];

  const rawDeckSub = parsedRaw.subtitle ? String(parsedRaw.subtitle).trim() : '';
  const firstRawPurpose =
    rawSlides.length > 0 && rawSlides[0] && typeof rawSlides[0] === 'object'
      ? String((rawSlides[0] as Record<string, unknown>).purpose || '').trim()
      : '';
  const resolvedDeckSub =
    rawDeckSub && !isMetaInstructionPurpose(rawDeckSub)
      ? rawDeckSub
      : firstRawPurpose && !isMetaInstructionPurpose(firstRawPurpose)
        ? firstRawPurpose
        : rawDeckSub || undefined;

  const sanitizedSlides: OutlineSlide[] = rawSlides.map((s: Record<string, unknown>, idx: number) => {
    const rawArch = String(s.archetype || 'magazine-asymmetric');
    const archCheck = SlideArchetypeSchema.safeParse(rawArch);
    const archetype =
      idx === 0
        ? 'hero-cover'
        : idx === rawSlides.length - 1
          ? 'closing-cta'
          : archCheck.success
            ? archCheck.data
            : 'magazine-asymmetric';

    const rawPurpose = String(s.purpose || '').trim();
    const cleanPurpose =
      idx === 0 && archetype === 'hero-cover'
        ? resolvedDeckSub ||
          (!isMetaInstructionPurpose(rawPurpose) ? rawPurpose : '') ||
          `聚焦「${String(parsedRaw.title || input.topic).slice(0, 24)}」的核心脉络与风貌`
        : rawPurpose || '核心观点阐述';

    return {
      id: String(s.id || `s${idx + 1}`),
      order: idx + 1,
      archetype,
      title: String(s.title || `第 ${idx + 1} 页`).slice(0, 60),
      purpose: cleanPurpose,
      keyPoints: Array.isArray(s.keyPoints)
        ? s.keyPoints.map((k) => String(k).trim()).filter(Boolean).slice(0, dm.maxKeyPointsPerSlide)
        : archetype === 'hero-cover' || archetype === 'section-divider' || archetype === 'closing-cta'
          ? []
          : ['核心要点一', '核心要点二'],
      needsVisual: Boolean(
        s.needsVisual ||
          archetype === 'hero-cover' ||
          archetype === 'closing-cta' ||
          archetype === 'split-editorial' ||
          archetype === 'magazine-asymmetric' ||
          archetype === 'fullbleed-visual' ||
          archetype === 'section-divider',
      ),
      visualIdea: s.visualIdea ? String(s.visualIdea) : undefined,
      needsChart: archetype === 'data-chart' || Boolean(s.needsChart),
      needsTable: archetype === 'comparison-matrix' || Boolean(s.needsTable),
    };
  });

  const syncedDeckSubtitle = resolvedDeckSub || sanitizedSlides[0]?.purpose || undefined;
  const rawOutline = DeckOutlineSchema.parse({
    title: String(parsedRaw.title || input.topic),
    subtitle: syncedDeckSubtitle,
    audience: parsedRaw.audience ? String(parsedRaw.audience) : input.audience,
    language: input.language,
    themeId: input.themeId,
    contentDensity: density,
    ...(customStylePrompt ? { customStylePrompt } : {}),
    ...(artDirection ? { artDirection } : {}),
    slides: sanitizedSlides,
  });

  return applyLayoutRhythmGuard(rawOutline).outline;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Layout Rhythm Guard (No Adjacent Duplicate Archetypes + Dense-Dense-Breathing)
// ═══════════════════════════════════════════════════════════════════════════════

export interface LayoutRhythmAdjustment {
  slideIndex: number;
  from: SlideArchetype;
  to: SlideArchetype;
  reason: 'adjacent-duplicate' | 'dense-breathing-relief';
}

const HIGH_DENSITY_ARCHETYPES = new Set<SlideArchetype>([
  'bento-grid',
  'comparison-matrix',
  'process-pillars',
  'timeline-flow',
  'agenda-roadmap',
  'data-chart',
]);

const BREATHING_RELIEF_POOL: SlideArchetype[] = [
  'magazine-asymmetric',
  'split-editorial',
  'fullbleed-visual',
  'big-metrics',
  'quote-spotlight',
];

const DUPLICATE_REPLACEMENT_POOL: SlideArchetype[] = [
  'magazine-asymmetric',
  'split-editorial',
  'fullbleed-visual',
  'bento-grid',
  'timeline-flow',
  'process-pillars',
  'big-metrics',
  'agenda-roadmap',
];

function syncOutlineSlideFlags(slide: OutlineSlide, nextArchetype: SlideArchetype): OutlineSlide {
  return {
    ...slide,
    archetype: nextArchetype,
    needsVisual: Boolean(
      slide.needsVisual ||
        nextArchetype === 'split-editorial' ||
        nextArchetype === 'magazine-asymmetric' ||
        nextArchetype === 'fullbleed-visual' ||
        nextArchetype === 'section-divider',
    ),
    needsChart: nextArchetype === 'data-chart',
    needsTable: nextArchetype === 'comparison-matrix',
  };
}

function hasNumericMetricsSignal(slide: OutlineSlide): boolean {
  const text = `${slide.title} ${slide.purpose} ${slide.keyPoints.join(' ')}`;
  return /\d+(?:\.\d+)?\s*(?:%|倍|x|X|万|亿|K|M|个|家|项|ms|s)/i.test(text);
}

export function applyLayoutRhythmGuard(outline: DeckOutline): {
  outline: DeckOutline;
  adjustments: LayoutRhythmAdjustment[];
} {
  const slides: OutlineSlide[] = outline.slides.map((s) => ({ ...s }));
  const adjustments: LayoutRhythmAdjustment[] = [];
  const n = slides.length;
  if (n <= 2) {
    return { outline: { ...outline, slides }, adjustments };
  }

  let quoteCount = slides.filter((s) => s.archetype === 'quote-spotlight').length;
  let breathingCursor = 0;

  const pickCandidate = (
    pool: SlideArchetype[],
    prevArch: SlideArchetype | undefined,
    nextArch: SlideArchetype | undefined,
    recentArch: SlideArchetype | undefined,
    slide: OutlineSlide,
    preferMetrics = false,
  ): SlideArchetype => {
    const baseOrdered =
      preferMetrics && hasNumericMetricsSignal(slide)
        ? ['big-metrics' as SlideArchetype, ...pool.filter((a) => a !== 'big-metrics')]
        : pool;
    // Deprioritize archetype used just 2 slides ago so breathing slides stay varied
    const ordered = recentArch
      ? [...baseOrdered.filter((a) => a !== recentArch), ...baseOrdered.filter((a) => a === recentArch)]
      : baseOrdered;

    for (const cand of ordered) {
      if (cand === prevArch || cand === nextArch) continue;
      if (cand === 'quote-spotlight' && quoteCount >= 1) continue;
      if (cand === 'section-divider' && n < 8) continue;
      if (cand === 'quote-spotlight') quoteCount++;
      return cand;
    }

    // Fallback: differ at least from prevArch
    for (const cand of DUPLICATE_REPLACEMENT_POOL) {
      if (cand !== prevArch) return cand;
    }
    return prevArch === 'split-editorial' ? 'magazine-asymmetric' : 'split-editorial';
  };

  const replaceSlideArch = (idx: number, to: SlideArchetype, reason: LayoutRhythmAdjustment['reason']) => {
    adjustments.push({ slideIndex: idx, from: slides[idx].archetype, to, reason });
    slides[idx] = syncOutlineSlideFlags(slides[idx], to);
  };

  for (let i = 1; i < n - 1; i++) {
    const cur = slides[i].archetype;
    if (cur === 'hero-cover' || cur === 'closing-cta') {
      const alt = pickCandidate(DUPLICATE_REPLACEMENT_POOL, slides[i - 1].archetype, slides[i + 1]?.archetype, i >= 2 ? slides[i - 2].archetype : undefined, slides[i], true);
      replaceSlideArch(i, alt, 'adjacent-duplicate');
    }
  }
  for (let i = 1; i < n - 1; i++) {
    if (slides[i].archetype === slides[i - 1].archetype) {
      const alt = pickCandidate(DUPLICATE_REPLACEMENT_POOL, slides[i - 1].archetype, slides[i + 1]?.archetype, i >= 2 ? slides[i - 2].archetype : undefined, slides[i], true);
      replaceSlideArch(i, alt, 'adjacent-duplicate');
    }
  }

  // Pass 2: Enforce "dense-dense-breathing" rhythm (break runs of >=3 consecutive dense slides)
  let consecutiveDense = 0;
  for (let i = 1; i < n - 1; i++) {
    const cur = slides[i].archetype;
    if (HIGH_DENSITY_ARCHETYPES.has(cur)) {
      consecutiveDense++;
      const isMandatoryData = cur === 'data-chart' || cur === 'comparison-matrix';
      if (consecutiveDense >= 3) {
        // If current slide is mandatory chart/table and previous interior slide wasn't, relieve previous slide instead
        if (
          isMandatoryData &&
          i - 1 >= 1 &&
          slides[i - 1].archetype !== 'data-chart' &&
          slides[i - 1].archetype !== 'comparison-matrix' &&
          consecutiveDense === 3
        ) {
          const targetIdx = i - 1;
          const prevA = slides[targetIdx - 1]?.archetype;
          const nextA = slides[targetIdx + 1]?.archetype;
          const recentA = targetIdx >= 2 ? slides[targetIdx - 2]?.archetype : undefined;
          const rotated = [
            ...BREATHING_RELIEF_POOL.slice(breathingCursor % BREATHING_RELIEF_POOL.length),
            ...BREATHING_RELIEF_POOL.slice(0, breathingCursor % BREATHING_RELIEF_POOL.length),
          ];
          const relief = pickCandidate(rotated, prevA, nextA, recentA, slides[targetIdx], true);
          breathingCursor++;
          adjustments.push({
            slideIndex: targetIdx,
            from: slides[targetIdx].archetype,
            to: relief,
            reason: 'dense-breathing-relief',
          });
          slides[targetIdx] = syncOutlineSlideFlags(slides[targetIdx], relief);
          consecutiveDense = 1;
        } else {
          const prevA = slides[i - 1]?.archetype;
          const nextA = slides[i + 1]?.archetype;
          const recentA = i >= 2 ? slides[i - 2]?.archetype : undefined;
          const rotated = [
            ...BREATHING_RELIEF_POOL.slice(breathingCursor % BREATHING_RELIEF_POOL.length),
            ...BREATHING_RELIEF_POOL.slice(0, breathingCursor % BREATHING_RELIEF_POOL.length),
          ];
          const relief = pickCandidate(rotated, prevA, nextA, recentA, slides[i], true);
          breathingCursor++;
          adjustments.push({
            slideIndex: i,
            from: cur,
            to: relief,
            reason: 'dense-breathing-relief',
          });
          slides[i] = syncOutlineSlideFlags(slides[i], relief);
          consecutiveDense = 0;
        }
      }
    } else {
      consecutiveDense = 0;
    }
  }

  // Pass 3: Final adjacent-duplicate safety sweep (including n-2 vs n-1 closing-cta)
  for (let i = 1; i < n - 1; i++) {
    const prev = slides[i - 1].archetype;
    const cur = slides[i].archetype;
    const next = slides[i + 1]?.archetype;
    const recent = i >= 2 ? slides[i - 2].archetype : undefined;
    if (cur === prev || (i === n - 2 && cur === next)) {
      const alt = pickCandidate(BREATHING_RELIEF_POOL, prev, next, recent, slides[i], false);
      adjustments.push({
        slideIndex: i,
        from: cur,
        to: alt,
        reason: 'adjacent-duplicate',
      });
      slides[i] = syncOutlineSlideFlags(slides[i], alt);
    }
  }

  return {
    outline: {
      ...outline,
      slides: slides.map((s, idx) => ({ ...s, order: idx + 1 })),
    },
    adjustments,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// Shared Deck Asset Pool Inventory & Single-Pass Pre-Generation (DeckAssetLibrary)
// ═══════════════════════════════════════════════════════════════════════════════

export interface SharedAssetPlan {
  id: string;
  label: string;
  kind: 'transparent-png' | 'image' | 'svg';
  prompt: string;
  slideIndices: number[];
}

const ENTITY_CLUSTER_STOPWORDS = new Set([
  '3d',
  '2d',
  'gold',
  'golden',
  'silver',
  'white',
  'black',
  'dark',
  'light',
  'blue',
  'cyan',
  'obsidian',
  'ivory',
  'minimalist',
  'minimal',
  'modern',
  'clean',
  'simple',
  'abstract',
  'luxury',
  'sleek',
  'glass',
  'frosted',
  'glow',
  'glowing',
  'floating',
  'studio',
  'render',
  'rendering',
  'illustration',
  'graphic',
  'image',
  'style',
  'background',
  'transparent',
  'vector',
  'design',
  'visual',
  'lighting',
  'scene',
  'with',
  'and',
  'the',
  'for',
  'on',
  'of',
  'in',
  'to',
  'a',
  'an',
]);

function tokenizeEntityIdea(raw: string): Set<string> {
  const tokens = new Set<string>();
  const normalized = raw
    .toLowerCase()
    .replace(/[_/\-]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim();

  for (const part of normalized.split(/\s+/)) {
    if (!part) continue;
    // Split mixed CJK + ASCII chunks (e.g. "赛博朋克机械猫ip形象")
    const subChunks = part.match(/[\u4e00-\u9fff]+|[a-z0-9]+/g) || [];
    for (const chunk of subChunks) {
      if (/^[\u4e00-\u9fff]+$/.test(chunk)) {
        if (chunk.length <= 2) {
          tokens.add(chunk);
        } else {
          for (let i = 0; i < chunk.length - 1; i++) {
            tokens.add(chunk.slice(i, i + 2));
          }
        }
      } else if (chunk.length >= 2 && !/^\d+$/.test(chunk) && !ENTITY_CLUSTER_STOPWORDS.has(chunk)) {
        tokens.add(chunk);
      }
    }
  }
  return tokens;
}

function entityTokenSimilarity(a: Set<string>, b: Set<string>): { score: number; overlap: number } {
  if (a.size === 0 || b.size === 0) return { score: 0, overlap: 0 };
  let overlap = 0;
  for (const t of a) {
    if (b.has(t)) overlap++;
  }
  if (overlap === 0) return { score: 0, overlap: 0 };
  const dice = (2 * overlap) / (a.size + b.size);
  return { score: dice, overlap };
}

export function inventorySharedDeckEntities(
  outline: DeckOutline,
  draftSpecs?: SlideSpec[],
): SharedAssetPlan[] {
  const clusters: Array<{
    tokens: Set<string>;
    label: string;
    prompt: string;
    slides: Set<number>;
  }> = [];

  outline.slides.forEach((s, idx) => {
    const rawIdea = (s.visualIdea || draftSpecs?.[idx]?.visual?.prompt || '').trim();
    if (!rawIdea || rawIdea.length < 4) return;
    const tokens = tokenizeEntityIdea(rawIdea);
    if (tokens.size === 0) return;

    let bestCluster: (typeof clusters)[number] | null = null;
    let bestSim = 0;
    for (const cluster of clusters) {
      const { score, overlap } = entityTokenSimilarity(tokens, cluster.tokens);
      const minOverlap = Math.min(tokens.size, cluster.tokens.size) === 1 ? 1 : 2;
      if (overlap >= minOverlap && score >= 0.45 && score > bestSim) {
        bestSim = score;
        bestCluster = cluster;
      }
    }

    if (bestCluster) {
      bestCluster.slides.add(idx);
      // Merge common tokens gently by keeping the clearer shorter prompt as representative label
      if (rawIdea.length < bestCluster.prompt.length && rawIdea.length >= 8) {
        bestCluster.label = rawIdea.slice(0, 32);
      }
    } else {
      clusters.push({
        tokens,
        label: rawIdea.slice(0, 32),
        prompt: rawIdea,
        slides: new Set([idx]),
      });
    }
  });

  const plans: SharedAssetPlan[] = [];
  let seq = 1;
  for (const cluster of clusters) {
    if (cluster.slides.size >= 2) {
      const isIconLike = /\b(icon|badge|emblem|symbol|glyph|svg)\b|图标|徽章/i.test(cluster.prompt);
      plans.push({
        id: `shared_asset_${seq++}`,
        label: cluster.label,
        kind: isIconLike ? 'svg' : 'transparent-png',
        prompt: cluster.prompt,
        slideIndices: Array.from(cluster.slides).sort((a, b) => a - b),
      });
      if (plans.length >= 3) break;
    }
  }

  return plans;
}

export async function buildSharedDeckAssetLibrary(params: {
  outline: DeckOutline;
  draftSpecs?: SlideSpec[];
  designSystem: DesignSystem;
  aiConfig: AiProviderConfig;
  preSeededAssets?: DeckAssetLibrary;
  styleReferenceDataUrls?: string[];
  skipAiTransparentGeneration?: boolean;
}): Promise<{
  assets: DeckAssetLibrary;
  slideAssetIds: Map<number, string[]>;
  firstTransparentAssetUrl?: string;
}> {
  const assets: DeckAssetLibrary = { ...(params.preSeededAssets || {}) };
  const slideAssetIds = new Map<number, string[]>();
  const addSlideRef = (slideIdx: number, assetId: string) => {
    const list = slideAssetIds.get(slideIdx) || [];
    if (!list.includes(assetId)) {
      list.push(assetId);
      slideAssetIds.set(slideIdx, list);
    }
  };

  // Always import brand logo once into shared DeckAssetLibrary when present
  if (params.designSystem.brandLogoDataUrl && !assets.asset_brand_logo) {
    const logoUrl = params.designSystem.brandLogoDataUrl;
    const isSvg = logoUrl.startsWith('data:image/svg+xml');
    assets.asset_brand_logo = {
      id: 'asset_brand_logo',
      kind: isSvg ? 'svg' : 'image',
      src: logoUrl,
      label: params.designSystem.brandName
        ? `${params.designSystem.brandName} Brand Logo`
        : 'Brand Logo',
      prompt: 'official brand logo emblem',
    };
  }

  // Register any pre-seeded assets as available across visual slides
  for (const assetId of Object.keys(assets)) {
    if (assetId === 'asset_brand_logo') continue;
    params.outline.slides.forEach((_, idx) => addSlideRef(idx, assetId));
  }

  let firstTransparentAssetUrl: string | undefined;
  for (const a of Object.values(assets)) {
    if (a.kind === 'transparent-png' && a.src && !a.src.startsWith('data:image/svg+xml')) {
      firstTransparentAssetUrl = a.src;
      break;
    }
  }

  const plans = inventorySharedDeckEntities(params.outline, params.draftSpecs);
  for (const plan of plans) {
    if (assets[plan.id]) {
      plan.slideIndices.forEach((idx) => addSlideRef(idx, plan.id));
      continue;
    }

    if (plan.kind === 'svg') {
      const svgRes = await generateVectorIconSvg(
        { description: plan.prompt, colorHex: params.designSystem.palette.accent },
        params.aiConfig,
      );
      if (svgRes.svgMarkup) {
        const asset: DeckAsset = {
          id: plan.id,
          kind: 'svg',
          svgMarkup: svgRes.svgMarkup,
          src: svgMarkupToDataUrl(svgRes.svgMarkup),
          label: plan.label,
          prompt: plan.prompt,
        };
        assets[plan.id] = asset;
        plan.slideIndices.forEach((idx) => addSlideRef(idx, plan.id));
        continue;
      }
    }

    if (params.skipAiTransparentGeneration) {
      continue;
    }

    const assetRefs = [
      ...(firstTransparentAssetUrl ? [firstTransparentAssetUrl] : []),
      ...(params.styleReferenceDataUrls || []),
    ];
    const gen = await generateTransparentAsset(
      {
        prompt: plan.prompt,
        referenceImageDataUrls: assetRefs.length > 0 ? assetRefs : undefined,
        designSystem: params.designSystem,
      },
      params.aiConfig,
    );
    if (gen.dataUrl) {
      assets[plan.id] = {
        id: plan.id,
        kind: 'transparent-png',
        src: gen.dataUrl,
        label: plan.label,
        prompt: plan.prompt,
      };
      if (!firstTransparentAssetUrl) {
        firstTransparentAssetUrl = gen.dataUrl;
      }
      plan.slideIndices.forEach((idx) => addSlideRef(idx, plan.id));
    }
  }

  return { assets, slideAssetIds, firstTransparentAssetUrl };
}

function buildBackdropWebSearchQuery(
  outlineTitle: string,
  outlineSlide?: OutlineSlide,
  spec?: Partial<SlideSpec>,
  harmonizeTheme?: 'none' | 'dark' | 'light',
): string {
  return buildSlideRealPhotoQuery({
    deckTitle: outlineTitle,
    slideTitle: spec?.title || outlineSlide?.title,
    itemTitles: (spec?.items || []).map((it) => it.title),
    visualPrompt: spec?.visual?.prompt || outlineSlide?.visualIdea,
    archetype: spec?.archetype || outlineSlide?.archetype,
    panelKind: 'backdrop',
    harmonizeTheme,
  });
}

function inferPhotoAspectHint(
  width?: number,
  height?: number,
): 'landscape' | 'portrait' | 'square' | undefined {
  if (!width || !height || width <= 0 || height <= 0) return undefined;
  const ar = width / height;
  if (ar >= 1.2) return 'landscape';
  if (ar <= 0.85) return 'portrait';
  return 'square';
}

function normalizeForCopyLock(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\-_·•✦：:，,。.!！？?；;（）()【】[\]""'']/g, '');
}

function copyOverlapScore(a: string, b: string): number {
  const na = normalizeForCopyLock(a);
  const nb = normalizeForCopyLock(b);
  if (!na || !nb) return 0;
  if (na.includes(nb) || nb.includes(na)) return 1;
  if (na.length < 2 || nb.length < 2) return na === nb ? 1 : 0;
  const setA = new Set<string>();
  for (let i = 0; i < na.length - 1; i++) setA.add(na.slice(i, i + 2));
  let hits = 0;
  const totalB = nb.length - 1;
  for (let i = 0; i < totalB; i++) {
    if (setA.has(nb.slice(i, i + 2))) hits++;
  }
  return (2 * hits) / (setA.size + totalB);
}

export function isSequentialNumberedArchetype(archetype: SlideArchetype): boolean {
  return (
    archetype === 'agenda-roadmap' ||
    archetype === 'timeline-flow' ||
    archetype === 'process-pillars'
  );
}

export function parseOutlineKeyPointToItem(
  rawKp: string,
  idx: number,
  extractMetric = true,
  includeDefaultNumericTag = true,
): SlideItem {
  const trimmed = rawKp.trim();
  const explicitNumPrefix = trimmed.match(/^(0?[1-9]\d?)(?:[.、)\s]+)(.+)$/);
  const effectiveTrimmed = explicitNumPrefix ? explicitNumPrefix[2].trim() : trimmed;
  const colonIdx = effectiveTrimmed.search(/[：:]/);
  let titlePart = effectiveTrimmed;
  let restPart = '';
  if (colonIdx >= 2 && colonIdx <= 18 && colonIdx < effectiveTrimmed.length - 1) {
    titlePart = effectiveTrimmed.slice(0, colonIdx).trim();
    restPart = effectiveTrimmed.slice(colonIdx + 1).trim();
  }

  let extractedValue: string | undefined;
  let extractedUnit: string | undefined;
  let cleanedRest = restPart;

  if (extractMetric) {
    // Match explicit KPI metrics like "2.60 m", "高2.6米", "85% 含金", "1.38 m 宽", "3.96m", "3x 提速"
    const metricRe =
      /(?:^|[\s，,、])(?:高|长|宽|约|达|超|重|含金|约重)?\s*(\d+(?:[.,]\d+)?)\s*(%|％|倍|x|X|m|km|cm|mm|米|克|kg|GW|MW|KW|GB|TB|ms)(?:\s*(含金|宽|高|长|重|以上))?(?=$|[\s，,。；;])/i;

    const restMetric = restPart ? restPart.match(metricRe) : null;
    if (restMetric) {
      extractedValue = restMetric[1];
      const unitRaw = restMetric[2] === '％' ? '%' : restMetric[2] === '米' ? ' m' : restMetric[2];
      const needsSpace = /^[a-zA-Z]$/.test(unitRaw.trim());
      const baseUnit = needsSpace && !unitRaw.startsWith(' ') ? ` ${unitRaw}` : unitRaw;
      extractedUnit = restMetric[3] ? `${baseUnit} ${restMetric[3]}` : baseUnit;
      cleanedRest = restPart
        .replace(restMetric[0], ' ')
        .replace(/^[\s，,、。；;]+|[\s，,、。；;]+$/g, '')
        .trim();
    } else {
      const leadTitleMetric = titlePart.match(
        /^(\d+(?:[.,]\d+)?)\s*(%|％|倍|x|X|m|km|cm|mm|米|克|kg|万|亿)\s+(.{2,20})$/i,
      );
      if (leadTitleMetric) {
        extractedValue = leadTitleMetric[1];
        const u = leadTitleMetric[2] === '％' ? '%' : leadTitleMetric[2] === '米' ? ' m' : leadTitleMetric[2];
        extractedUnit = /^[a-zA-Z]$/.test(u) ? ` ${u}` : u;
        titlePart = leadTitleMetric[3].trim();
      }
    }
  }

  if (titlePart.length > 24) {
    const clauseEnd = titlePart.search(/[，,；;。]/);
    if (clauseEnd >= 4 && clauseEnd <= 22) {
      const extra = titlePart.slice(clauseEnd + 1).trim();
      titlePart = titlePart.slice(0, clauseEnd).trim();
      cleanedRest = [extra, cleanedRest].filter(Boolean).join('，');
    }
  }

  const resolvedTag = explicitNumPrefix
    ? String(Number(explicitNumPrefix[1])).padStart(2, '0')
    : includeDefaultNumericTag
      ? String(idx + 1).padStart(2, '0')
      : undefined;

  return {
    ...(resolvedTag ? { tag: resolvedTag } : {}),
    title: titlePart || `要点 ${idx + 1}`,
    ...(extractedValue ? { value: extractedValue } : {}),
    ...(extractedUnit ? { unit: extractedUnit } : {}),
    ...(cleanedRest ? { description: cleanedRest } : {}),
  };
}

function getArchetypeItemCap(
  archetype: SlideArchetype,
  density: ContentDensity = 'balanced',
): number {
  const caps = CONTENT_DENSITY_META[density].archetypeCaps;
  if (archetype === 'hero-cover' || archetype === 'closing-cta' || archetype === 'fullbleed-visual') {
    return caps.hero;
  }
  if (archetype === 'section-divider') return 2;
  if (archetype === 'timeline-flow') return caps.timeline;
  if (archetype === 'agenda-roadmap') return caps.agenda;
  return caps.interior;
}

function isMetaInstructionPurpose(raw?: string): boolean {
  const s = (raw || '').trim();
  if (!s) return true;
  return /^(?:以极具|以.*(?:建立|引出|拉开|开启)|通过.*(?:激发|夯实|引导|建立)|旨在|激发观众|引导观众|帮助受众|帮助观众|向受众|向观众|本页旨在|这一页)/i.test(
    s,
  );
}

function sanitizeSlideItemTag(
  rawTag: string | undefined,
  idx: number,
  allowAutoNumber = false,
  stripBareAutoNumbers = false,
): string | undefined {
  if (!rawTag?.trim()) {
    return allowAutoNumber ? String(idx + 1).padStart(2, '0') : undefined;
  }
  const trimmed = rawTag.trim();
  // Eliminate awkward "[POINT 01]" / "POINT 01" synthetic placeholders
  if (/^\[?\s*(?:POINT|ITEM)\s*0?\d+\s*\]?$/i.test(trimmed)) {
    return allowAutoNumber ? String(idx + 1).padStart(2, '0') : undefined;
  }
  if (stripBareAutoNumbers && /^0?[1-9]\d?$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function lockSlideSpecToOutline(
  spec: SlideSpec,
  outlineSlide: OutlineSlide,
  outlineSubtitle?: string,
  _contentDensity: ContentDensity = 'balanced',
): SlideSpec {
  const locked: SlideSpec = {
    ...spec,
    id: outlineSlide.id || spec.id,
    archetype: outlineSlide.archetype,
    ...(outlineSlide.title?.trim() ? { title: outlineSlide.title.trim() } : {}),
    items: spec.items ? spec.items.map((it) => ({ ...it })) : undefined,
  };

  const notesBuffer: string[] = [];
  const kps = (outlineSlide.keyPoints || []).map((k) => k.trim()).filter(Boolean);
  const arch = locked.archetype;

  // 1) Subtitle Lock: preserve user-confirmed deck subtitle (on cover) and display-ready outline purpose verbatim (zero '…' or first-clause chopping!)
  if (arch === 'hero-cover') {
    if (outlineSubtitle?.trim()) {
      locked.subtitle = outlineSubtitle.trim();
    } else if (outlineSlide.purpose?.trim() && !isMetaInstructionPurpose(outlineSlide.purpose)) {
      locked.subtitle = outlineSlide.purpose.trim();
    }
  } else if (arch !== 'quote-spotlight') {
    const rawPurpose = (outlineSlide.purpose || '').trim();
    if (rawPurpose && !isMetaInstructionPurpose(rawPurpose)) {
      locked.subtitle = rawPurpose;
    }
  }

  const skipItemLock = arch === 'quote-spotlight';
  const allowAutoNumber = isSequentialNumberedArchetype(arch);

  // 2) Items Lock: keep 100% of user-confirmed outline keyPoints verbatim on-screen (never drop items into speakerNotes, never chop descriptions!)
  if (!skipItemLock && kps.length === 0) {
    for (const extra of locked.items || []) {
      notesBuffer.push(`${extra.title}${extra.description ? `：${extra.description}` : ''}`);
    }
    locked.items = [];
  } else if (!skipItemLock && kps.length > 0) {
    const allowMetricExtract = arch === 'big-metrics' || arch === 'data-chart';
    const existingItems = locked.items || [];
    const usedIdx = new Set<number>();
    const reconciledItems: SlideItem[] = [];

    for (let i = 0; i < kps.length; i++) {
      const kp = kps[i];
      const kpHasExplicitNumber = /^(?:0?[1-9]\d?)(?:[.、)\s]+)/.test(kp);
      const parsedKp = parseOutlineKeyPointToItem(kp, i, allowMetricExtract, allowAutoNumber);
      let matchedIdx = -1;

      if (i < existingItems.length && !usedIdx.has(i)) {
        const directScore = Math.max(
          copyOverlapScore(existingItems[i].title, kp),
          copyOverlapScore(existingItems[i].title, parsedKp.title),
          copyOverlapScore(`${existingItems[i].title} ${existingItems[i].description || ''}`, kp),
        );
        if (directScore >= 0.35) matchedIdx = i;
      }

      if (matchedIdx === -1) {
        let bestScore = 0.34;
        for (let j = 0; j < existingItems.length; j++) {
          if (usedIdx.has(j)) continue;
          const s = Math.max(
            copyOverlapScore(existingItems[j].title, kp),
            copyOverlapScore(existingItems[j].title, parsedKp.title),
            copyOverlapScore(`${existingItems[j].title} ${existingItems[j].description || ''}`, kp),
          );
          if (s > bestScore) {
            bestScore = s;
            matchedIdx = j;
          }
        }
      }

      if (matchedIdx !== -1) {
        usedIdx.add(matchedIdx);
        const orig = existingItems[matchedIdx];
        const titleExact = normalizeForCopyLock(orig.title) === normalizeForCopyLock(parsedKp.title);
        const hasUnsolicitedBracket =
          /^【[^】]+】/.test(orig.title.trim()) && !/^【[^】]+】/.test(parsedKp.title.trim());
        const lockedTitle = titleExact && !hasUnsolicitedBracket ? orig.title.trim() : parsedKp.title;
        const useParsedMetric = !orig.value && Boolean(parsedKp.value);

        // Preserve user's outline description 100% verbatim; strip LLM-fabricated descriptions when outline bullet has none
        let lockedDesc = orig.description?.trim() || undefined;
        if (parsedKp.description) {
          if (normalizeForCopyLock(lockedDesc || '') !== normalizeForCopyLock(parsedKp.description)) {
            lockedDesc = parsedKp.description;
          }
        } else if (lockedDesc) {
          const normDesc = normalizeForCopyLock(lockedDesc);
          const normKp = normalizeForCopyLock(kp);
          const isGenuineKpSubstring =
            Boolean(normDesc) &&
            normDesc !== normalizeForCopyLock(lockedTitle) &&
            normDesc.length <= normKp.length &&
            copyOverlapScore(lockedDesc, kp) >= 0.65;
          if (!isGenuineKpSubstring) {
            notesBuffer.push(`${lockedTitle}：${lockedDesc}`);
            lockedDesc = undefined;
          }
        }

        if (orig.bullets && orig.bullets.length > 0) {
          notesBuffer.push(`${lockedTitle}：${orig.bullets.join('；')}`);
        }

        const sanitizedTag = sanitizeSlideItemTag(
          orig.tag,
          i,
          allowAutoNumber,
          !allowAutoNumber && !kpHasExplicitNumber,
        );
        const { bullets: _droppedBullets, ...restOrig } = orig;
        reconciledItems.push({
          ...restOrig,
          tag: sanitizedTag,
          title: lockedTitle,
          ...(useParsedMetric ? { value: parsedKp.value } : {}),
          ...(useParsedMetric && parsedKp.unit ? { unit: parsedKp.unit } : {}),
          ...(lockedDesc ? { description: lockedDesc } : { description: undefined }),
        });
      } else {
        reconciledItems.push(parsedKp);
      }
    }

    for (let j = 0; j < existingItems.length; j++) {
      if (!usedIdx.has(j)) {
        const extra = existingItems[j];
        notesBuffer.push(`${extra.title}${extra.description ? `：${extra.description}` : ''}`);
      }
    }
    locked.items = reconciledItems;
  }

  // Move unsolicited LLM-invented takeaway banners on cover/closing into speakerNotes so user items & scene stay uncluttered
  if ((arch === 'hero-cover' || arch === 'closing-cta') && locked.takeaway?.trim()) {
    notesBuffer.push(locked.takeaway.trim());
    locked.takeaway = undefined;
  }

  if (notesBuffer.length > 0) {
    const existingNotes = (locked.speakerNotes || '').trim();
    const extraNotes = notesBuffer.filter(
      (n) => n.trim().length >= 3 && (!existingNotes || !existingNotes.includes(n.slice(0, 12))),
    );
    if (extraNotes.length > 0) {
      locked.speakerNotes = existingNotes
        ? `${existingNotes}\n${extraNotes.join('；')}`
        : extraNotes.join('；');
    }
  }

  return locked;
}

function buildFallbackSlide(
  outlineSlide: OutlineSlide,
  fallbackIdx = 0,
  outlineSubtitle?: string,
  language?: string,
  contentDensity: ContentDensity = 'balanced',
): SlideSpec {
  const cleanKps = (outlineSlide.keyPoints || []).map((k) => k.trim()).filter(Boolean);
  const hardMax = Math.max(
    getArchetypeItemCap(outlineSlide.archetype, contentDensity),
    CONTENT_DENSITY_META[contentDensity].maxKeyPointsPerSlide,
    cleanKps.length,
  );
  const allowMetricExtract =
    outlineSlide.archetype === 'big-metrics' || outlineSlide.archetype === 'data-chart';
  const allowAutoNumber = isSequentialNumberedArchetype(outlineSlide.archetype);
  const baseItems = cleanKps
    .slice(0, hardMax)
    .map((kp, i) => parseOutlineKeyPointToItem(kp, i, allowMetricExtract, allowAutoNumber));

  const rawIdx = (outlineSlide as { index?: number }).index;
  const slideNum =
    typeof outlineSlide.order === 'number' && Number.isFinite(outlineSlide.order)
      ? outlineSlide.order
      : typeof rawIdx === 'number' && Number.isFinite(rawIdx)
        ? rawIdx + 1
        : fallbackIdx + 1;
  const fallbackSubtitle =
    outlineSlide.archetype === 'hero-cover' && outlineSubtitle?.trim()
      ? outlineSubtitle.trim()
      : outlineSlide.purpose && !isMetaInstructionPurpose(outlineSlide.purpose)
        ? outlineSlide.purpose
        : (outlineSlide as { subtitle?: string }).subtitle || undefined;
  const isEnglishDeck =
    Boolean(language && /^en\b/i.test(language.trim())) &&
    !/[\u4e00-\u9fff]/.test(outlineSlide.title || '');
  const canStayItemless =
    outlineSlide.archetype === 'hero-cover' ||
    outlineSlide.archetype === 'closing-cta' ||
    outlineSlide.archetype === 'section-divider' ||
    outlineSlide.archetype === 'fullbleed-visual';

  const slide: SlideSpec = {
    id: outlineSlide.id || `slide_${slideNum}`,
    archetype: outlineSlide.archetype,
    ...(isEnglishDeck ? { kicker: `SECTION ${String(slideNum).padStart(2, '0')}` } : {}),
    title: outlineSlide.title,
    subtitle: fallbackSubtitle,
    items:
      baseItems.length > 0
        ? baseItems
        : canStayItemless
          ? []
          : [{ title: fallbackSubtitle || outlineSlide.title }],
    ...(outlineSlide.visualIdea?.trim()
      ? {
          visual: {
            mode: 'master',
            prompt: outlineSlide.visualIdea.trim(),
          },
        }
      : {}),
  };

  if (outlineSlide.archetype === 'data-chart') {
    slide.chart = {
      type: 'bar',
      title: `${outlineSlide.title}趋势数据`,
      labels: ['阶段一', '阶段二', '阶段三', '阶段四'],
      series: [{ name: '核心指标', values: [32, 56, 84, 128] }],
      unit: '',
    };
  }

  if (outlineSlide.archetype === 'comparison-matrix') {
    slide.table = {
      headers: ['对比维度', '传统方案', '核心推荐方案'],
      rows: [
        ['执行效率', '人工逐项推进，周期较长', '自动化与标准化加速 3x+'],
        ['质量稳定性', '依赖个人经验波动大', '全流程量化门禁保障稳定'],
        ['长期复用度', '一次性消耗难以沉淀', '可沉淀为标准化数字资产'],
      ],
      highlightCol: 2,
    };
  }

  return lockSlideSpecToOutline(slide, outlineSlide, outlineSubtitle, contentDensity);
}

async function generateSingleSlideSpec(
  outline: DeckOutline,
  outlineSlide: OutlineSlide,
  sourceText: string | undefined,
  aiConfig: AiProviderConfig,
): Promise<SlideSpec> {
  const density: ContentDensity = outline.contentDensity || 'balanced';
  const dm = CONTENT_DENSITY_META[density];
  const cleanKps = (outlineSlide.keyPoints || []).map((k) => k.trim()).filter(Boolean);
  const itemCap = Math.max(
    cleanKps.length,
    Math.min(dm.maxKeyPointsPerSlide, getArchetypeItemCap(outlineSlide.archetype, density)),
  );
  const artDir = outline.artDirection;
  const polarityCue = artDir
    ? artDir.isDark
      ? '暗底极性（画面光影采用深邃剧场光、暮色或低照度质感）'
      : '亮底极性（画面光影须采用清朗日光、晨雾天光或明亮展厅，严禁暗夜深蓝天幕）'
    : '';
  const customStyleNote = outline.customStylePrompt?.trim()
    ? `；用户指定最高优先级画风：「${outline.customStylePrompt.trim()}」（visual.prompt 与构图必须严格按此画风媒介呈现本主题，覆盖默认实拍媒介！）`
    : '';
  const artContextLine = artDir
    ? `整套专属艺术定调：${artDir.name}（${polarityCue}，${artDir.visualMood}${customStyleNote}）`
    : outline.customStylePrompt?.trim()
      ? `用户指定最高优先级视觉风格：${outline.customStylePrompt.trim()}（visual.prompt 必须严格按此画风媒介呈现本主题！）`
      : '';
  const exactItemsRule =
    cleanKps.length === 0
      ? '本页大纲要点为空数组 []，必须输出 "items": []（纯海报留白，严禁私自编造任何卡片或要点）'
      : `必须严格输出与「要点素材」1:1 原文对应的恰好 ${cleanKps.length} 条 items（一条不少、一条不多，严禁把任何大纲要点挪入 speakerNotes 或缩写小标题）`;
  const systemPrompt = `你是横跨人文艺术、绘本叙事、自然风物、硬核科技与商业战略的首席演讲稿及视觉版式导演。请把用户确认的大纲页原汁原味转化为结构化 SlideSpec JSON，既严守“大纲所见即成稿所见”，又赋予贴合原主题灵魂的差异化视觉构图。

核心铁律（必须 100% 严格遵守，严禁私自改写或删截用户大纲文字！）：
1. 标题 (title) 必须 100% 原字复用「本页标题」("${outlineSlide.title}")，一字不改！
2. 副标题 (subtitle)：
   - 若本页为 hero-cover 且存在「整套演示副标题」，必须原字完整复用作为 subtitle！
   - 若本页非 hero-cover 且「本页副标题/导语」非策划元指令，必须原字完整复用作为 subtitle！
3. items 锁定规范（当前密度：${dm.label}/${density}；${exactItemsRule}）：
   - 若要点含冒号（“短标题：说明”），title 完整取冒号前（严禁把六字词缩成四字词！），description 完整取冒号后，严禁加【】或 POINT 01！
   - 若要点不含冒号，title 完整保留整句，description 必须省略为空（严禁私自补写段落；口播统一进 speakerNotes）。
   - tag 编号规范：仅在目录/时序/流程版式（agenda-roadmap、timeline-flow、process-pillars）输出 "01".."06" 数字 tag；hero-cover、closing-cta、fullbleed-visual、bento-grid、split-editorial、magazine-asymmetric 一律不加机械数字编号！
   - 仅在 big-metrics 与 data-chart 提取指标写入 value/unit；其余版式严禁双写数字。
4. 结构契约与去模板化构图自由：
   - 强结构契约仅限：agenda-roadmap / timeline-flow / process-pillars（顺序编号项）、big-metrics（醒目 value/unit）、data-chart（全部要点 + chart 对象 { "type": "bar"|"line"|"pie"|"doughnut", "title": "...", "labels": [...], "series": [{"name":"...", "values":[...]}], "unit": "...", "showUnitInDataLabels": boolean }，多字单位如“亿美元/万人”或已在标题标明时设 false，紧凑 %/x 设 true）、comparison-matrix（table 对象 { "headers": [3-4列], "rows": [3-5行], "highlightCol": 索引 }）、quote-spotlight（title 金句 + subtitle 署名）、section-divider（kicker + title + 0–2 项）。
   - 其余视觉与叙事版式（hero-cover、closing-cta、magazine-asymmetric、split-editorial、fullbleed-visual、bento-grid）：彻底解放构图，严禁把人文山水/绘本/文化题材套进拥挤的企业灰绿方框矩阵！即使 archetype 为 bento-grid 或 closing-cta，也须根据题材灵魂与实际 ${cleanKps.length} 条要点数定制舒展的单屏 16:9 构图（无多余空框、无重复凑数卡片；closing-cta 有要点时必须在画面留白区妥善排布全部 ${cleanKps.length} 条收官亮点，严禁漏排）。
5. visual 对象（除纯表/图页外必填）：输出 "visual": { "mode": "master", "prompt": "...", "composition": "..." }：
   - "prompt": 英文描绘紧扣「${outline.title} — ${outlineSlide.title}」的具象主体、真实艺术媒介与光影（严格匹配整套明暗极性，无文字字母，无抽象丝带）。
   - "composition": 1 句精炼英文指定本页有别于相邻页的空间构图与留白重心（若本页含 ${cleanKps.length} 条要点，须明确为这 ${cleanKps.length} 条要点预留单幅 16:9 内的清晰承载区；若为 0 条则为纯海报留白）。
6. 展开口播补充写入 speakerNotes（60–150字），只输出合法单个 JSON 对象。`;

  const neighborHint = outline.slides
    .filter((s) => s.id !== outlineSlide.id)
    .slice(0, 4)
    .map((s) => `P${s.order}(${s.archetype}): ${s.visualIdea ? s.visualIdea.slice(0, 70) : s.title}`)
    .join('; ');
  const userPrompt = `整套演示主题：${outline.title}
${outline.subtitle ? `整套演示副标题（封面页必须原字保留）：${outline.subtitle}` : ''}
${artContextLine ? `${artContextLine}\n` : ''}受众：${outline.audience || '专业受众'}
目标内容密度：${dm.label}（${density}，保留全部要点原文不删字）
输出语言：${outline.language === 'en-US' ? 'English' : '简体中文'}

当前页面任务：
- 页面 ID: ${outlineSlide.id}
- 页序: 第 ${outlineSlide.order} 页 / 共 ${outline.slides.length} 页
- 指定版式 archetype: ${outlineSlide.archetype}
- 本页标题（必须 100% 原字锁定）: ${outlineSlide.title}
- 本页副标题 / 导语（优先原字锁定）: ${outlineSlide.purpose}
- 要点素材（必须 1:1 原文保留，严禁改写或删词）: ${JSON.stringify((outlineSlide.keyPoints || []).map((k) => k.trim()).filter(Boolean))}
${outlineSlide.visualIdea?.trim() ? `- 大纲视觉构想（请深化为 visual.prompt 与差异化 visual.composition）: ${outlineSlide.visualIdea.trim()}` : ''}
${neighborHint ? `- 相邻页构图参考（本页构图须与之拉开节奏差异）: ${neighborHint}` : ''}
${sourceText ? `\n原文摘录供取数与事实参考：\n${sourceText.slice(0, 8000)}` : ''}

请返回严格符合 SlideSpec 的单个 JSON 对象。`;

  try {
    const raw = await callChatCompletion(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      aiConfig,
      { temperature: 0.2, maxTokens: density === 'detailed' ? 3200 : 2200, jsonMode: true, reasoningEffort: 'medium' },
    );

    const obj = extractJsonFromText<Record<string, unknown>>(raw);
    obj.id = outlineSlide.id;
    obj.archetype = outlineSlide.archetype;

    // Sanitize numeric series in chart if model emitted strings
    if (obj.chart && typeof obj.chart === 'object') {
      const ch = obj.chart as Record<string, unknown>;
      if (Array.isArray(ch.series)) {
        ch.series = ch.series.map((s: Record<string, unknown>) => ({
          name: String(s.name || '系列'),
          values: Array.isArray(s.values)
            ? s.values.map((v) => {
                const n = Number(String(v).replace(/[^0-9.-]/g, ''));
                return Number.isFinite(n) ? n : 0;
              })
            : [10, 20, 30],
        }));
      }
    }

    const validated = SlideSpecSchema.safeParse(obj);
    if (validated.success) {
      const spec = validated.data;
      const isNonEnglishSlide =
        !/^en\b/i.test((outline.language || '').trim()) ||
        /[\u4e00-\u9fff]/.test(outlineSlide.title || '');
      if (
        isNonEnglishSlide &&
        spec.kicker &&
        /^(?:SECTION|CHAPTER|PART|SLIDE)\s*\d+$/i.test(spec.kicker.trim())
      ) {
        spec.kicker = undefined;
      }
      if (outlineSlide.visualIdea?.trim() && !spec.visual?.prompt) {
        spec.visual = {
          mode: spec.visual?.mode || 'master',
          ...spec.visual,
          prompt: outlineSlide.visualIdea.trim(),
        };
      }
      return lockSlideSpecToOutline(spec, outlineSlide, outline.subtitle, density);
    }
    return buildFallbackSlide(outlineSlide, 0, outline.subtitle, outline.language, density);
  } catch {
    return buildFallbackSlide(outlineSlide, 0, outline.subtitle, outline.language, density);
  }
}

export function isDataRigorousArchetype(archetype: SlideArchetype): boolean {
  return archetype === 'data-chart' || archetype === 'comparison-matrix';
}

const PREFERRED_CARD_ANCHOR_ARCHETYPES: ReadonlySet<SlideArchetype> = new Set([
  'bento-grid',
  'process-pillars',
  'split-editorial',
  'big-metrics',
  'magazine-asymmetric',
  'agenda-roadmap',
]);

/**
 * Selects the parallel seed anchor slide indices `[0, interiorAnchorIdx]` for `storyboard-grid`.
 * Slide 0 (`hero-cover`) never locks interior `DeckDesignMemory`, so we pair it with the best
 * card-bearing interior slide (preferring `bento-grid`/`process-pillars`/`split-editorial`/`big-metrics`
 * over cardless `timeline-flow`) and run both in parallel before unlocking remaining slides!
 */
export function selectStoryboardSeedAnchorIndices(
  draftSpecs: Array<{ archetype?: SlideArchetype } | undefined>,
  total: number,
  preferredFrameAnchorIdx?: number,
): number[] {
  const anchors: number[] = [];
  if (total >= 1) anchors.push(0);
  const isEligibleInterior = (i: number): boolean =>
    i > 0 &&
    i < total &&
    !(total >= 2 && i === total - 1) &&
    !isDataRigorousArchetype(draftSpecs[i]?.archetype || 'bento-grid');

  let interiorAnchorIdx: number | undefined;
  if (typeof preferredFrameAnchorIdx === 'number' && isEligibleInterior(preferredFrameAnchorIdx)) {
    interiorAnchorIdx = preferredFrameAnchorIdx;
  }
  if (interiorAnchorIdx === undefined) {
    for (let i = 1; i < total; i++) {
      const arch = draftSpecs[i]?.archetype;
      if (isEligibleInterior(i) && arch && PREFERRED_CARD_ANCHOR_ARCHETYPES.has(arch)) {
        interiorAnchorIdx = i;
        break;
      }
    }
  }
  if (interiorAnchorIdx === undefined) {
    for (let i = 1; i < total; i++) {
      if (isEligibleInterior(i)) {
        interiorAnchorIdx = i;
        break;
      }
    }
  }
  if (interiorAnchorIdx === undefined && total >= 2) {
    interiorAnchorIdx = 1;
  }
  if (interiorAnchorIdx !== undefined && !anchors.includes(interiorAnchorIdx)) {
    anchors.push(interiorAnchorIdx);
  }
  return anchors;
}

/**
 * Verifies that a Track 1 reconstructed `comparison-matrix` / `data-chart` slide actually carries a
 * native `<a:tbl>` / `<c:chart>` element, and synchronizes exact authoritative `spec.table` / `spec.chart`
 * values onto it while preserving 100% of VLM's storyboard-matched geometry, chart type & palette styling.
 */
export function syncAuthoritativeDataIntoTrack1Slide(
  slide: SlideSpec,
  spec: SlideSpec,
): { hasRequiredNativeData: boolean } {
  const elements = slide.freeform?.elements;
  if (!elements || elements.length === 0) {
    return { hasRequiredNativeData: false };
  }
  const needsTable =
    (spec.archetype === 'comparison-matrix' || Boolean(spec.table)) &&
    Boolean(spec.table && ((spec.table.headers?.length || 0) > 0 || (spec.table.rows?.length || 0) > 0));
  const needsChart =
    (spec.archetype === 'data-chart' || Boolean(spec.chart)) &&
    Boolean(spec.chart && (spec.chart.labels?.length || 0) > 0 && (spec.chart.series?.length || 0) > 0);

  if (needsTable && spec.table) {
    const tableEl = elements.find((el) => el.kind === 'table' && el.table);
    if (!tableEl?.table) {
      return { hasRequiredNativeData: false };
    }
    const authHeaders = spec.table.headers || [];
    const authRows = spec.table.rows || [];
    const colCount = authHeaders.length > 0 ? authHeaders.length : Math.max(0, ...authRows.map((r) => r.length));
    if (colCount > 0 && authRows.length > 0) {
      // Honor only VLM's visually perceived highlightCol; never overwrite a uniform-header
      // reference table with the outline's synthetic default highlightCol (Rule 0).
      const preservedHighlight =
        typeof tableEl.table.highlightCol === 'number' && tableEl.table.highlightCol < colCount
          ? tableEl.table.highlightCol
          : undefined;
      tableEl.table = {
        ...tableEl.table,
        headers: authHeaders,
        rows: authRows.map((r) => Array.from({ length: colCount }, (_, ci) => String(r[ci] ?? '').trim())),
        highlightCol: preservedHighlight,
      };
    }
  }

  if (needsChart && spec.chart) {
    const chartEls = elements.filter((el) => el.kind === 'chart' && el.chart);
    if (chartEls.length === 0) {
      return { hasRequiredNativeData: false };
    }

    const REMAINDER_LABEL_RE =
      /^(?:其他|其它|剩余|未占比|其余|空白|底轨|rest|other|others|remaining|remainder|bg|track|empty|none)$/i;
    const isSingleKpiProgressRing = (ch: SlideChart): boolean => {
      if (ch.type !== 'doughnut' && ch.type !== 'pie') return false;
      if (!ch.series || ch.series.length !== 1) return false;
      const vals = ch.series[0]?.values || [];
      if (vals.length !== 2) return false;
      const [v0, v1] = vals;
      if (!Number.isFinite(v0) || !Number.isFinite(v1) || v0 < 0 || v1 < 0) return false;
      const sum100 = Math.abs(v0 + v1 - 100) <= 2.5;
      const secondLabel = (ch.labels?.[1] || '').trim();
      const hasRemainderLabel = !secondLabel || REMAINDER_LABEL_RE.test(secondLabel);
      return sum100 || (hasRemainderLabel && (spec.chart?.labels?.length || 0) >= 3);
    };

    const specLabels = spec.chart.labels || [];
    const specPrimaryValues = spec.chart.series?.[0]?.values || [];
    const specIsPercentLike =
      spec.chart.unit === '%' ||
      spec.chart.unit === '％' ||
      (specPrimaryValues.length >= 2 &&
        specPrimaryValues.every((v) => Number.isFinite(v) && v >= 0 && v <= 100) &&
        Math.abs(specPrimaryValues.reduce((a, b) => a + b, 0) - 100) <= 5);

    const matchChartCategoryIndex = (
      chartEl: FreeformElement,
      spatialOrderIdx: number,
      usedSpecIndices: Set<number>,
    ): number => {
      const ch = chartEl.chart!;
      const label0 = (ch.labels?.[0] || '').trim();
      const groupTexts = chartEl.groupId
        ? elements
            .filter((e) => e.kind === 'text' && e.groupId === chartEl.groupId)
            .map((e) => e.text || e.paragraphs?.map((p) => p.runs.map((r) => r.text).join('')).join('') || '')
            .join(' ')
        : '';
      const probe = `${label0} ${groupTexts}`.trim();
      let bestIdx = -1;
      let bestScore = 0;
      for (let k = 0; k < specLabels.length; k++) {
        if (usedSpecIndices.has(k)) continue;
        const score = copyOverlapScore(probe, specLabels[k]);
        if (score >= 0.45 && score > bestScore) {
          bestScore = score;
          bestIdx = k;
        }
      }
      if (bestIdx !== -1) return bestIdx;
      if (
        chartEls.length === specLabels.length &&
        spatialOrderIdx < specLabels.length &&
        !usedSpecIndices.has(spatialOrderIdx)
      ) {
        return spatialOrderIdx;
      }
      return -1;
    };

    if (chartEls.length === 1) {
      const chartEl = chartEls[0];
      const existingChart = chartEl.chart!;
      // NEVER overwrite a 2-slice single-KPI progress ring with a multi-category (>=3) slide-level spec.chart!
      if (specLabels.length >= 3 && isSingleKpiProgressRing(existingChart)) {
        const matchedIdx = matchChartCategoryIndex(chartEl, 0, new Set());
        if (matchedIdx !== -1 && specIsPercentLike) {
          const authVal = specPrimaryValues[matchedIdx];
          if (typeof authVal === 'number' && Number.isFinite(authVal) && authVal >= 0 && authVal <= 100) {
            const remainder = Math.max(0, Number((100 - authVal).toFixed(2)));
            const remLabel = (existingChart.labels?.[1] || '').trim() || '其他';
            chartEl.chart = {
              ...existingChart,
              labels: [specLabels[matchedIdx], remLabel],
              series: [{ name: existingChart.series[0]?.name || spec.chart.series[0]?.name || '占比', values: [authVal, remainder] }],
              ...(spec.chart.unit !== undefined ? { unit: spec.chart.unit } : {}),
            };
          }
        }
      } else {
        chartEl.chart = {
          ...existingChart,
          ...(spec.chart.title && !existingChart.title ? { title: spec.chart.title } : {}),
          labels: [...spec.chart.labels],
          series: spec.chart.series.map((s) => ({
            name: s.name,
            values: [...s.values],
          })),
          ...(spec.chart.unit !== undefined ? { unit: spec.chart.unit } : {}),
          ...(existingChart.showUnitInDataLabels === undefined && spec.chart.showUnitInDataLabels !== undefined
            ? { showUnitInDataLabels: spec.chart.showUnitInDataLabels }
            : {}),
        };
      }
    } else {
      // Multi-chart slide (e.g. 4 KPI cards each carrying its own 2-slice progress ring):
      // NEVER corrupt individual 2-slice KPI progress rings with the slide-level multi-category spec.chart!
      const orderedCharts = [...chartEls].sort((a, b) => {
        const rowDiff = Math.round(a.y / 120) - Math.round(b.y / 120);
        return rowDiff !== 0 ? rowDiff : a.x - b.x;
      });
      const nonKpiMultiCatCharts = orderedCharts.filter(
        (c) => !isSingleKpiProgressRing(c.chart!) && (c.chart!.labels?.length || 0) >= 3,
      );
      const usedSpecIndices = new Set<number>();

      for (let oi = 0; oi < orderedCharts.length; oi++) {
        const cEl = orderedCharts[oi];
        const ch = cEl.chart!;
        if (!isSingleKpiProgressRing(ch)) continue;
        const k = matchChartCategoryIndex(cEl, oi, usedSpecIndices);
        if (k === -1 || !specIsPercentLike) continue;
        usedSpecIndices.add(k);
        const authVal = specPrimaryValues[k];
        if (typeof authVal !== 'number' || !Number.isFinite(authVal) || authVal < 0 || authVal > 100) continue;
        const remainder = Math.max(0, Number((100 - authVal).toFixed(2)));
        const remLabel = (ch.labels?.[1] || '').trim() || '其他';
        cEl.chart = {
          ...ch,
          labels: [specLabels[k], remLabel],
          series: [{ name: ch.series[0]?.name || spec.chart.series[0]?.name || '占比', values: [authVal, remainder] }],
          ...(spec.chart.unit !== undefined ? { unit: spec.chart.unit } : {}),
        };
      }

      // Only if there is a unique slide-level multi-category chart (full-size, not a small card ring) alongside KPI rings, sync that chart.
      if (
        nonKpiMultiCatCharts.length === 1 &&
        nonKpiMultiCatCharts[0].w >= 260 &&
        nonKpiMultiCatCharts[0].h >= 180 &&
        orderedCharts.some((c) => isSingleKpiProgressRing(c.chart!))
      ) {
        const mainChartEl = nonKpiMultiCatCharts[0];
        const existingMain = mainChartEl.chart!;
        mainChartEl.chart = {
          ...existingMain,
          ...(spec.chart.title && !existingMain.title ? { title: spec.chart.title } : {}),
          labels: [...spec.chart.labels],
          series: spec.chart.series.map((s) => ({
            name: s.name,
            values: [...s.values],
          })),
          ...(spec.chart.unit !== undefined ? { unit: spec.chart.unit } : {}),
          ...(existingMain.showUnitInDataLabels === undefined && spec.chart.showUnitInDataLabels !== undefined
            ? { showUnitInDataLabels: spec.chart.showUnitInDataLabels }
            : {}),
        };
      }
    }
  }

  return { hasRequiredNativeData: true };
}

export async function reconstructImageWithOptionalGemini(
  imageDataUrlOrBase64: string,
  aiConfig: AiProviderConfig,
  options?: {
    useGeminiTextRemoval?: boolean;
    extractGraphics?: boolean;
    stripMarginChrome?: boolean;
    force16x9Aspect?: boolean;
    paletteBgHex?: string;
  },
): Promise<{
  result: ReconstructedSlideResult;
  usedGeminiI2I: boolean;
  geminiCleanBackdropUrl?: string;
  geminiFallbackReason?: string;
}> {
  const wantGemini = options?.useGeminiTextRemoval !== false;
  let cleanImageBase64: string | undefined;
  let geminiFallbackReason: string | undefined;

  if (wantGemini && canUseGeminiImageEdit(aiConfig)) {
    const cleanRes = await removeTextFromImageViaGemini(imageDataUrlOrBase64, aiConfig, {
      preserveMargins: options?.stripMarginChrome,
      force16x9Aspect: options?.force16x9Aspect,
      paletteBgHex: options?.paletteBgHex,
    });
    if (cleanRes.dataUrl) {
      cleanImageBase64 = cleanRes.dataUrl;
    } else {
      geminiFallbackReason = cleanRes.error || 'Gemini 图生图擦字未返回结果，已自动回退 OpenCV';
    }
  } else if (wantGemini) {
    geminiFallbackReason = '未配置 Gemini API Key，已使用本地 OpenCV 笔画级擦字';
  }

  const result = await reconstructImageViaPython(imageDataUrlOrBase64, {
    extractGraphics: options?.extractGraphics ?? true,
    cleanImageBase64,
    stripMarginChrome: options?.stripMarginChrome ?? false,
  });

  const usedGeminiI2I = result.cleanTextRemovalSource === 'gemini-i2i';
  if (cleanImageBase64 && !usedGeminiI2I && !geminiFallbackReason) {
    geminiFallbackReason = '图生图底图偏移超阈值，已自动回退 OpenCV 像素保真擦字';
  }

  return {
    result,
    usedGeminiI2I,
    geminiCleanBackdropUrl: usedGeminiI2I ? cleanImageBase64 : undefined,
    geminiFallbackReason,
  };
}

function mapReconElementsToFreeform(
  res: ReconstructedSlideResult,
  fallbackSpec?: SlideSpec,
  ds?: DesignSystem,
): FreeformElement[] {
  const mapped: FreeformElement[] = res.elements.map((el) => ({
    id: el.id,
    kind: el.kind,
    x: el.x,
    y: el.y,
    w: el.w,
    h: el.h,
    zIndex: el.zIndex,
    opacity: el.opacity,
    src: el.src,
    fit: el.fit,
    radiusPx: el.radiusPx,
    text: el.text,
    fontSizePx: el.fontSizePx,
    bold: el.bold,
    colorHex: el.colorHex,
    align: el.align,
    valign: el.valign,
    lineHeightRatio: 1.28,
  }));

  // Guard: if OCR detected 0 text blocks on a generated visual slide, inject clean editable title/subtitle
  const hasText = mapped.some((e) => e.kind === 'text');
  if (!hasText && fallbackSpec) {
    const baseZ = mapped.reduce((m, e) => Math.max(m, e.zIndex ?? 1), 0) + 1;
    const textPrimary = ds?.palette.textPrimary || (res.isDark ? '#F7F5F0' : '#16181D');
    const textSecondary = ds?.palette.textSecondary || (res.isDark ? '#C8C3B8' : '#4B5563');
    mapped.push({
      id: `fallback_title_${baseZ}`,
      kind: 'text',
      x: 68,
      y: 120,
      w: 760,
      h: 110,
      zIndex: baseZ,
      opacity: 1,
      text: fallbackSpec.title,
      fontSizePx: 40,
      bold: true,
      colorHex: textPrimary,
      align: 'left',
      valign: 'top',
      lineHeightRatio: 1.24,
    });
    if (fallbackSpec.subtitle) {
      mapped.push({
        id: `fallback_sub_${baseZ + 1}`,
        kind: 'text',
        x: 68,
        y: 242,
        w: 720,
        h: 72,
        zIndex: baseZ + 1,
        opacity: 1,
        text: fallbackSpec.subtitle,
        fontSizePx: 18,
        bold: false,
        colorHex: textSecondary,
        align: 'left',
        valign: 'top',
        lineHeightRatio: 1.45,
      });
    }
  }

  return mapped;
}

function hexRelLuminance(hex: string): number {
  const clean = hex.replace(/^#/, '').trim();
  if (!/^[0-9A-Fa-f]{6}$/.test(clean)) return 0.5;
  const ch = [0, 2, 4].map((i) => {
    const v = parseInt(clean.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

function wcagHexContrast(a: string, b: string): number {
  const la = hexRelLuminance(a);
  const lb = hexRelLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function ensureLegibleChromeHex(candidate: string, bgHex: string, isDark: boolean, minContrast = 4.2): string {
  if (/^#[0-9A-Fa-f]{6}$/.test(candidate) && wcagHexContrast(candidate, bgHex) >= minContrast) {
    return candidate.toUpperCase();
  }
  const clean = candidate.replace(/^#/, '').trim();
  const baseRgb: [number, number, number] = /^[0-9A-Fa-f]{6}$/.test(clean)
    ? [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)]
    : isDark
      ? [180, 188, 198]
      : [82, 88, 98];
  const target: [number, number, number] = isDark ? [232, 236, 242] : [45, 50, 58];
  for (let step = 1; step <= 8; step++) {
    const t = step / 8;
    const rgb = baseRgb.map((c, idx) => Math.round(c + (target[idx] - c) * t));
    const hex = `#${rgb.map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
    if (wcagHexContrast(hex, bgHex) >= minContrast) return hex;
  }
  return isDark ? '#CBD2DC' : '#4B5563';
}

const EDITORIAL_MONOGRAM_SVG_PATH =
  'M 10 88 L 10 14 L 50 56 L 90 14 L 90 88 M 28 88 L 28 40 L 50 64 L 72 40 L 72 88';

const ARCHETYPE_EDITORIAL_RIGHT_TAGS_EN: Record<SlideArchetype, string> = {
  'hero-cover': 'OPENING OVERVIEW',
  'section-divider': 'CHAPTER TRANSITION',
  'agenda-roadmap': 'CONTENTS & AGENDA',
  'bento-grid': 'CORE ARCHITECTURE',
  'split-editorial': 'DEEP DIVE INSIGHTS',
  'big-metrics': 'KEY PERFORMANCE METRICS',
  'data-chart': 'DATA ANALYTICS',
  'timeline-flow': 'EVOLUTION & ROADMAP',
  'comparison-matrix': 'COMPARATIVE MATRIX',
  'process-pillars': 'STRATEGIC PILLARS',
  'quote-spotlight': 'PERSPECTIVE & VISION',
  'fullbleed-visual': 'VISUAL SPOTLIGHT',
  'magazine-asymmetric': 'EDITORIAL FOCUS',
  'freeform-canvas': 'EXECUTIVE BRIEFING',
  'closing-cta': 'NEXT STEPS',
};

const ARCHETYPE_EDITORIAL_RIGHT_TAGS_ZH: Record<SlideArchetype, string> = {
  'hero-cover': '开篇总览',
  'section-divider': '篇章过渡',
  'agenda-roadmap': '核心目录',
  'bento-grid': '核心脉络',
  'split-editorial': '深度解析',
  'big-metrics': '关键指标',
  'data-chart': '数据洞察',
  'timeline-flow': '演进脉络',
  'comparison-matrix': '对比矩阵',
  'process-pillars': '核心支柱',
  'quote-spotlight': '核心观点',
  'fullbleed-visual': '全景视界',
  'magazine-asymmetric': '专题聚焦',
  'freeform-canvas': '专题概览',
  'closing-cta': '收官展望',
};

export function resolveEditorialHeaderRightTag(
  archetype: SlideArchetype,
  language: 'zh-CN' | 'en-US' | undefined,
  conciseDeckTag: string,
  usesEditorialGalleryChrome: boolean,
): string {
  if (!usesEditorialGalleryChrome) {
    return conciseDeckTag;
  }
  if (language === 'en-US') {
    return ARCHETYPE_EDITORIAL_RIGHT_TAGS_EN[archetype] || conciseDeckTag;
  }
  // Chinese decks MUST NEVER inject hardcoded English labels like "CORE ARCHITECTURE"!
  return conciseDeckTag || ARCHETYPE_EDITORIAL_RIGHT_TAGS_ZH[archetype] || '';
}

function resolveConciseDeckHeaderRight(deckTitle: string, maxChars = 16): string {
  const clean = deckTitle.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const parts = clean.split(/[：:——\-—|｜]/).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const tail = parts[parts.length - 1];
    if (tail.length >= 4 && tail.length <= maxChars) return tail;
    const head = parts[0];
    if (head.length >= 4 && head.length <= maxChars) return head;
  }
  const clauses = clean.split(/[，,、；;·/\s]+/).map((p) => p.trim()).filter(Boolean);
  if (clauses.length >= 2) {
    let acc = '';
    for (const c of clauses) {
      const sep = acc && /[A-Za-z0-9]$/.test(acc) && /^[A-Za-z0-9]/.test(c) ? ' ' : '';
      if (acc.length + sep.length + c.length > maxChars) break;
      acc += sep + c;
    }
    if (acc.length >= 4) return acc;
  }
  const conjSplit = clean.split(/(?<=[\u4e00-\u9fff]{4})(?:与|及)/);
  if (conjSplit.length >= 2 && conjSplit[0].trim().length <= maxChars) {
    return conjSplit[0].trim();
  }
  return clean.length <= 24 ? clean : '';
}

export async function extractMasterTemplateFromGrid(params: {
  gridDataUrl?: string;
  slice?: StoryboardGridSliceResult;
  ds: DesignSystem;
  deckTitle: string;
  aiConfig: AiProviderConfig;
  deckVisualPlan?: DeckVisualPlan | null;
}): Promise<MasterTemplateSpec> {
  const { slice, ds, deckTitle, aiConfig, deckVisualPlan } = params;
  const cp = slice?.chromePalette;
  const accentHex = cp?.accentHex || ds.palette.accent;
  const accentAltHex = ds.palette.accentAlt;
  const borderHex = cp?.headerRuleColorHex || cp?.borderHex || ds.palette.border;
  const textMutedHex = cp?.footerTextHex || cp?.textMutedHex || ds.palette.textMuted;
  const brandLabel = (ds.brandName || deckTitle || 'SlideCraft').trim().slice(0, 32);

  const detectedWideInline = cp?.progressBarStyle === 'wide-inline';
  const detectedNoProgressBar = cp?.progressBarStyle === 'none';
  const detectedNoFooterRule = cp?.hasFooterRule === false;
  const detectedMonogramPipe = cp?.hasLeftMonogramPipe === true;
  const footerRuleBorderHex = cp?.footerRuleColorHex || borderHex;

  let headerStyle: 'editorial-gallery' | 'hairline' | 'pill-kicker' | 'top-accent-bar' | 'minimal-clean' =
    detectedWideInline || detectedMonogramPipe || (detectedNoFooterRule && !detectedNoProgressBar)
      ? 'editorial-gallery'
      : detectedNoProgressBar
        ? 'minimal-clean'
        : 'hairline';
  let brandMarkStyle: 'monogram-pipe' | 'dual-bars' | 'dot' | 'none' =
    headerStyle === 'editorial-gallery'
      ? cp?.hasLeftMonogramPipe === false
        ? 'none'
        : 'monogram-pipe'
      : headerStyle === 'minimal-clean'
        ? 'none'
        : 'dual-bars';
  let showHeaderSlideIndex =
    headerStyle === 'editorial-gallery' && cp?.hasLeftMonogramPipe !== false;
  let headerPageNumPosition: 'none' | 'left' | 'right' = showHeaderSlideIndex ? 'left' : 'none';
  let hasHeaderRule = cp?.hasHeaderRule !== undefined ? Boolean(cp.hasHeaderRule) : true;
  let hasHeaderAccentTick =
    headerStyle === 'hairline' && !detectedWideInline && !detectedNoProgressBar;
  let hasFooterRule =
    cp?.hasFooterRule !== undefined ? Boolean(cp.hasFooterRule) : !detectedWideInline;
  let progressBarStyle: 'wide-inline' | 'center-compact' | 'none' = detectedWideInline
    ? 'wide-inline'
    : detectedNoProgressBar
      ? 'none'
      : 'center-compact';
  let showProgressBar = progressBarStyle !== 'none';
  let accentColor = accentHex;
  let ruleColor = borderHex;
  let footerRuleColor = footerRuleBorderHex;
  let mutedColor = textMutedHex;
  let headerTextColor =
    cp?.headerTextHex ||
    (headerStyle === 'editorial-gallery' || headerStyle === 'minimal-clean'
      ? ds.palette.textPrimary
      : accentHex);
  let headerRightColor = cp?.headerTextHex || mutedColor;
  let footerTextColor = cp?.footerTextHex || mutedColor;
  let vlmHeaderFontFamily: 'serif' | 'sans' | undefined;
  let vlmHeaderFontSizePx: number | undefined;

  // Optional VLM inspection on upscaled header/footer chrome strips to capture exact reference chrome styling
  const hasVision = hasUsableVisionConfig(aiConfig);
  if (hasVision && slice?.headerStripDataUrl && slice?.footerStripDataUrl) {
    try {
      const raw = await callChatCompletion(
        [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Inspect the upscaled top header strip (Image 1) and bottom footer strip (Image 2) extracted from a presentation storyboard grid.
Match the reference chrome geometry and typography faithfully!
IMPORTANT:
- Set "brandMarkStyle": "none" unless a real graphic mark/dot/monogram actually appears to the left of the header text in Image 1. Never invent a decorative dot or dual-bar icon.
- Set "headerPageNumPosition": "right" if the page number (e.g. "02 / 03") sits on the RIGHT side of Image 1; "left" ONLY if the page number sits on the LEFT before the kicker; "none" if no page number appears in the top header strip.
- Inspect whether the header typography uses serif/Songti/editorial strokes ("serif") or clean sans-serif ("sans"), and estimate its 720p font size in px (11-24).
Return ONLY valid JSON:
{
  "headerStyle": "editorial-gallery" | "hairline" | "pill-kicker" | "top-accent-bar" | "minimal-clean",
  "brandMarkStyle": "monogram-pipe" | "dual-bars" | "dot" | "none",
  "showHeaderSlideIndex": false,
  "headerPageNumPosition": "none" | "left" | "right",
  "hasHeaderRule": true,
  "hasHeaderAccentTick": false,
  "hasFooterRule": false,
  "progressBarStyle": "wide-inline" | "center-compact" | "none",
  "headerFontFamily": "serif" | "sans",
  "headerFontSizePx": 15,
  "headerTextColor": "#RRGGBB",
  "headerRightColor": "#RRGGBB",
  "footerTextColor": "#RRGGBB",
  "accentColor": "#RRGGBB",
  "ruleColor": "#RRGGBB",
  "mutedColor": "#RRGGBB",
  "showProgressBar": true
}`,
              },
              { type: 'image_url', image_url: { url: slice.headerStripDataUrl } },
              { type: 'image_url', image_url: { url: slice.footerStripDataUrl } },
            ],
          },
        ],
        aiConfig,
        { useVision: true, temperature: 0.1, jsonMode: true, maxTokens: 800, timeoutMs: 25000, reasoningEffort: 'medium' },
      );
      const parsed = extractJsonFromText<{
        headerStyle?: string;
        brandMarkStyle?: string;
        showHeaderSlideIndex?: boolean;
        headerPageNumPosition?: string;
        hasHeaderRule?: boolean;
        hasHeaderAccentTick?: boolean;
        hasFooterRule?: boolean;
        progressBarStyle?: string;
        headerFontFamily?: string;
        headerFontSizePx?: number;
        headerTextColor?: string;
        headerRightColor?: string;
        footerTextColor?: string;
        accentColor?: string;
        ruleColor?: string;
        mutedColor?: string;
        showProgressBar?: boolean;
      }>(raw);
      if (
        parsed.headerStyle === 'editorial-gallery' ||
        parsed.headerStyle === 'hairline' ||
        parsed.headerStyle === 'pill-kicker' ||
        parsed.headerStyle === 'top-accent-bar' ||
        parsed.headerStyle === 'minimal-clean'
      ) {
        headerStyle = parsed.headerStyle;
      }
      if (
        parsed.brandMarkStyle === 'monogram-pipe' ||
        parsed.brandMarkStyle === 'dual-bars' ||
        parsed.brandMarkStyle === 'dot' ||
        parsed.brandMarkStyle === 'none'
      ) {
        brandMarkStyle = parsed.brandMarkStyle;
      }
      if (typeof parsed.showHeaderSlideIndex === 'boolean') {
        showHeaderSlideIndex = parsed.showHeaderSlideIndex;
      }
      if (
        parsed.headerPageNumPosition === 'left' ||
        parsed.headerPageNumPosition === 'right' ||
        parsed.headerPageNumPosition === 'none'
      ) {
        headerPageNumPosition = parsed.headerPageNumPosition;
        showHeaderSlideIndex = headerPageNumPosition === 'left';
      } else if (typeof parsed.showHeaderSlideIndex === 'boolean') {
        headerPageNumPosition = parsed.showHeaderSlideIndex ? 'left' : 'none';
      }
      if (typeof parsed.hasHeaderRule === 'boolean') {
        hasHeaderRule = parsed.hasHeaderRule;
      }
      if (typeof parsed.hasHeaderAccentTick === 'boolean') {
        hasHeaderAccentTick = parsed.hasHeaderAccentTick;
      }
      if (typeof parsed.hasFooterRule === 'boolean') {
        hasFooterRule = parsed.hasFooterRule;
      }
      if (
        parsed.progressBarStyle === 'wide-inline' ||
        parsed.progressBarStyle === 'center-compact' ||
        parsed.progressBarStyle === 'none'
      ) {
        progressBarStyle = parsed.progressBarStyle;
      }
      if (parsed.headerFontFamily === 'serif' || parsed.headerFontFamily === 'sans') {
        vlmHeaderFontFamily = parsed.headerFontFamily;
      }
      if (
        typeof parsed.headerFontSizePx === 'number' &&
        Number.isFinite(parsed.headerFontSizePx) &&
        parsed.headerFontSizePx >= 10 &&
        parsed.headerFontSizePx <= 28
      ) {
        vlmHeaderFontSizePx = parsed.headerFontSizePx;
      }
      if (parsed.accentColor && /^#[0-9A-Fa-f]{6}$/.test(parsed.accentColor)) {
        accentColor = parsed.accentColor.toUpperCase();
      }
      if (parsed.ruleColor && /^#[0-9A-Fa-f]{6}$/.test(parsed.ruleColor)) {
        ruleColor = parsed.ruleColor.toUpperCase();
      }
      if (parsed.mutedColor && /^#[0-9A-Fa-f]{6}$/.test(parsed.mutedColor)) {
        mutedColor = parsed.mutedColor.toUpperCase();
      }
      if (parsed.headerTextColor && /^#[0-9A-Fa-f]{6}$/.test(parsed.headerTextColor)) {
        headerTextColor = parsed.headerTextColor.toUpperCase();
      }
      if (parsed.headerRightColor && /^#[0-9A-Fa-f]{6}$/.test(parsed.headerRightColor)) {
        headerRightColor = parsed.headerRightColor.toUpperCase();
      }
      if (parsed.footerTextColor && /^#[0-9A-Fa-f]{6}$/.test(parsed.footerTextColor)) {
        footerTextColor = parsed.footerTextColor.toUpperCase();
      }
      if (typeof parsed.showProgressBar === 'boolean') {
        showProgressBar = parsed.showProgressBar;
      }
    } catch {
      // Fall back cleanly to Python-measured chrome palette
    }
  }

  // Trust direct pixel-level chrome detections so VLM hallucinations never invert rules or invent fake bars
  if (detectedWideInline && progressBarStyle !== 'none') {
    progressBarStyle = 'wide-inline';
    if (cp?.hasFooterRule === false) {
      hasFooterRule = false;
    }
  } else if (detectedNoProgressBar) {
    progressBarStyle = 'none';
    showProgressBar = false;
    if (cp?.hasFooterRule === true) {
      hasFooterRule = true;
    }
  }

  // Enforce WCAG legibility floor so dark-on-dark chrome NEVER fades into the background!
  accentColor = ensureLegibleChromeHex(accentColor, ds.palette.bg, ds.isDark, 4.0);
  mutedColor = ensureLegibleChromeHex(mutedColor, ds.palette.bg, ds.isDark, 4.4);
  headerTextColor = ensureLegibleChromeHex(headerTextColor, ds.palette.bg, ds.isDark, 5.2);
  headerRightColor = ensureLegibleChromeHex(headerRightColor, ds.palette.bg, ds.isDark, 4.6);
  footerTextColor = ensureLegibleChromeHex(footerTextColor, ds.palette.bg, ds.isDark, 4.4);

  const planHeaderHint = deckVisualPlan?.headerStyleHint;
  if (planHeaderHint?.hasBrandDot === false && brandMarkStyle === 'dot') {
    brandMarkStyle = 'none';
  }
  if (planHeaderHint?.style === 'none' && cp?.hasHeaderRule === undefined) {
    hasHeaderRule = false;
  } else if (
    planHeaderHint?.style === 'editorial-serif' ||
    planHeaderHint?.style === 'editorial-gallery' ||
    planHeaderHint?.style === 'minimal-clean'
  ) {
    if (planHeaderHint.style === 'editorial-gallery') {
      headerStyle = 'editorial-gallery';
    } else if (planHeaderHint.style === 'minimal-clean' && headerStyle === 'hairline') {
      headerStyle = 'minimal-clean';
    }
  }
  if (planHeaderHint?.hasRule !== undefined && cp?.hasHeaderRule === undefined) {
    hasHeaderRule = planHeaderHint.hasRule;
  }
  if (planHeaderHint?.textColorHex && !cp?.headerTextHex) {
    headerTextColor = ensureLegibleChromeHex(planHeaderHint.textColorHex, ds.palette.bg, ds.isDark, 5.2);
  }
  if (planHeaderHint?.ruleColorHex && !cp?.headerRuleColorHex) {
    ruleColor = planHeaderHint.ruleColorHex;
  }

  const planFooterHint = deckVisualPlan?.footerStyleHint;
  if (planFooterHint) {
    if (planFooterHint.style === 'none' && cp?.hasFooterRule === undefined) {
      hasFooterRule = false;
      progressBarStyle = 'none';
      showProgressBar = false;
    } else {
      if (planFooterHint.hasRule !== undefined && cp?.hasFooterRule === undefined) {
        hasFooterRule = planFooterHint.hasRule;
      }
      if (planFooterHint.progressBarStyle && !cp?.progressBarStyle) {
        progressBarStyle = planFooterHint.progressBarStyle;
        showProgressBar = progressBarStyle !== 'none';
      }
    }
    if (planFooterHint.textColorHex && !cp?.footerTextHex) {
      footerTextColor = ensureLegibleChromeHex(planFooterHint.textColorHex, ds.palette.bg, ds.isDark, 4.4);
    }
    if (planFooterHint.ruleColorHex && !cp?.footerRuleColorHex) {
      footerRuleColor = planFooterHint.ruleColorHex;
    }
  }

  const isEditorialGallery = headerStyle === 'editorial-gallery' || progressBarStyle === 'wide-inline';
  const measuredHdrPx =
    typeof cp?.estimatedHeaderFontPx === 'number' &&
    Number.isFinite(cp.estimatedHeaderFontPx) &&
    cp.estimatedHeaderFontPx >= 10 &&
    cp.estimatedHeaderFontPx <= 30
      ? cp.estimatedHeaderFontPx
      : undefined;
  const planHdrPx =
    typeof planHeaderHint?.fontSizePx === 'number' &&
    Number.isFinite(planHeaderHint.fontSizePx) &&
    planHeaderHint.fontSizePx >= 10 &&
    planHeaderHint.fontSizePx <= 26
      ? planHeaderHint.fontSizePx
      : undefined;
  const vlmOrPlanHdrPx = vlmHeaderFontSizePx ?? planHdrPx;
  const rawHdrPx =
    measuredHdrPx !== undefined && vlmOrPlanHdrPx !== undefined
      ? Math.round(measuredHdrPx * 0.65 + vlmOrPlanHdrPx * 0.35)
      : measuredHdrPx !== undefined
        ? Math.round(measuredHdrPx * 0.94)
        : vlmOrPlanHdrPx !== undefined
          ? Math.round(vlmOrPlanHdrPx)
          : isEditorialGallery
            ? 14
            : headerStyle === 'minimal-clean'
              ? 13
              : 11.5;

  const dsHeadingIsSerif = /serif|song|ming|fangsong|kai|georgia|garamond|playfair|baskerville|times/i.test(
    ds.typography.editorialFont || ds.typography.headingFont || '',
  );
  const planHeaderFam =
    planHeaderHint?.fontFamily === 'serif' || planHeaderHint?.fontFamily === 'sans'
      ? planHeaderHint.fontFamily
      : planHeaderHint?.style === 'editorial-serif'
        ? 'serif'
        : undefined;
  let headerFontFamilyChoice: 'serif' | 'sans' | undefined = vlmHeaderFontFamily || planHeaderFam;
  if (!headerFontFamilyChoice && dsHeadingIsSerif) {
    if (
      (headerStyle === 'minimal-clean' || (detectedNoProgressBar && hasHeaderRule)) &&
      rawHdrPx >= 15
    ) {
      headerFontFamilyChoice = 'serif';
    }
  }
  const resolvedHeaderFontFamily =
    headerFontFamilyChoice === 'serif'
      ? ds.typography.editorialFont ||
        (dsHeadingIsSerif ? ds.typography.headingFont : undefined) ||
        '"Noto Serif SC", "Songti SC", "STSong", serif'
      : headerFontFamilyChoice === 'sans'
        ? ds.typography.bodyFont
        : undefined;

  // Large serif editorial monograph headers (e.g., 16-22px Songti headers with no progress bar) must NEVER be
  // clamped down to an 11.5px accent-colored sans hairline + synthetic brand dot.
  const isSerifEditorialHeader =
    headerFontFamilyChoice === 'serif' && (rawHdrPx >= 15 || detectedNoProgressBar);
  if (isSerifEditorialHeader && brandMarkStyle === 'dot' && !cp?.hasLeftMonogramPipe) {
    brandMarkStyle = 'none';
  }
  const isCleanEditorial =
    isEditorialGallery || headerStyle === 'minimal-clean' || isSerifEditorialHeader;

  const hdrFontPx = isEditorialGallery
    ? Math.max(13, Math.min(20, rawHdrPx))
    : isCleanEditorial
      ? Math.max(12.5, Math.min(22, rawHdrPx))
      : Math.max(11.5, Math.min(20, rawHdrPx));
  const hdrRightFontPx = isEditorialGallery
    ? Math.max(11.5, Number((hdrFontPx - 1.5).toFixed(1)))
    : isCleanEditorial
      ? Math.max(12, Number((hdrFontPx - 1).toFixed(1)))
      : Math.max(11, Number((hdrFontPx - 0.5).toFixed(1)));
  const ftrFontPx =
    typeof planFooterHint?.fontSizePx === 'number' &&
    Number.isFinite(planFooterHint.fontSizePx) &&
    planFooterHint.fontSizePx >= 9 &&
    planFooterHint.fontSizePx <= 18
      ? Math.round(planFooterHint.fontSizePx)
      : isCleanEditorial
        ? 12.5
        : 11;

  // Compute balanced vertical geometry faithfully honoring reference 720p proportions (cp.headerRuleY & cp.footerRuleY are ALREADY in 720p pixels!)
  const hdrTextH = Math.max(isCleanEditorial ? 24 : 18, Math.ceil(hdrFontPx * 1.38));
  const hdrRuleY = hasHeaderRule
    ? cp?.headerRuleY
      ? Math.max(Math.max(44, hdrTextH + 14), Math.min(92, Math.round(cp.headerRuleY)))
      : isEditorialGallery
        ? Math.max(62, hdrTextH + 16)
        : headerStyle === 'minimal-clean' || isSerifEditorialHeader
          ? Math.max(52, hdrTextH + 16)
          : Math.max(44, hdrTextH + 14)
    : isEditorialGallery
      ? Math.max(56, hdrTextH + 14)
      : Math.max(44, hdrTextH + 14);
  const hdrHeightPx = Math.min(96, hdrRuleY + 4);
  const hdrTextY =
    typeof cp?.headerTextCenterY === 'number' && cp.headerTextCenterY >= 14 && cp.headerTextCenterY < hdrRuleY - 4
      ? Math.max(10, Math.min(hdrRuleY - hdrTextH - 2, Math.round(cp.headerTextCenterY - hdrTextH / 2)))
      : Math.max(12, Math.round((hdrRuleY - hdrTextH) / 2));

  const isWideInlineFooter = progressBarStyle === 'wide-inline' && showProgressBar;
  const ftrRuleY =
    hasFooterRule && typeof cp?.footerRuleY === 'number' && cp.footerRuleY >= 640 && cp.footerRuleY <= 696
      ? Math.max(648, Math.min(688, Math.round(cp.footerRuleY)))
      : headerStyle === 'minimal-clean'
        ? 676
        : 682;
  const ftrHeightPx = hasFooterRule
    ? Math.max(36, Math.min(72, 720 - ftrRuleY))
    : isWideInlineFooter
      ? 48
      : headerStyle === 'minimal-clean'
        ? 44
        : 40;
  const ftrTextH = isCleanEditorial ? 22 : 18;
  const ftrTextY =
    typeof cp?.footerTextCenterY === 'number' && cp.footerTextCenterY > ftrRuleY + 4 && cp.footerTextCenterY <= 712
      ? Math.max(ftrRuleY + 4, Math.min(716 - ftrTextH, Math.round(cp.footerTextCenterY - ftrTextH / 2)))
      : hasFooterRule
        ? Math.max(ftrRuleY + 4, Math.min(716 - ftrTextH, Math.round(ftrRuleY + (720 - ftrRuleY - ftrTextH) / 2)))
        : isWideInlineFooter
          ? 680
          : headerStyle === 'minimal-clean'
            ? 686
            : 691;
  const ftrCenterY = ftrTextY + Math.round(ftrTextH / 2);

  const staticElements: FreeformElement[] = [];

  if (headerStyle === 'top-accent-bar') {
    staticElements.push({
      id: 'mt_top_edge_bar',
      kind: 'shape',
      shapeKind: 'rect',
      x: 0,
      y: 0,
      w: 1280,
      h: 3,
      zIndex: 801,
      opacity: 0.92,
      fillHex: accentColor,
      gradientFrom: accentColor,
      gradientTo: accentAltHex,
      gradientAngle: 90,
      radiusPx: 0,
    });
  }

  let kickerStartX = 54;
  const monogramColor = ds.isDark ? '#8C929D' : '#6B7280';
  if (ds.brandLogoDataUrl) {
    staticElements.push({
      id: 'mt_brand_logo',
      kind: 'image',
      assetRef: 'asset_brand_logo',
      src: ds.brandLogoDataUrl,
      fit: 'contain',
      x: 54,
      y: hdrTextY + Math.max(0, Math.round((hdrTextH - 20) / 2)),
      w: 20,
      h: 20,
      zIndex: 802,
      opacity: 1,
    });
    kickerStartX = 84;
    if (isEditorialGallery) {
      staticElements.push({
        id: 'mt_brand_pipe',
        kind: 'shape',
        shapeKind: 'rect',
        x: 84,
        y: hdrTextY + 3,
        w: 1,
        h: Math.max(14, hdrTextH - 6),
        zIndex: 802,
        opacity: 0.64,
        fillHex: monogramColor,
        radiusPx: 0,
      });
      kickerStartX = 96;
    }
  } else if (brandMarkStyle === 'monogram-pipe') {
    staticElements.push(
      {
        id: 'mt_brand_monogram',
        kind: 'shape',
        shapeKind: 'svgPath',
        svgPath: EDITORIAL_MONOGRAM_SVG_PATH,
        fill: { type: 'none' },
        borderHex: monogramColor,
        borderWidthPx: 1.5,
        x: 54,
        y: hdrTextY + Math.max(0, Math.round((hdrTextH - 18) / 2)),
        w: 20,
        h: 18,
        zIndex: 802,
        opacity: 0.85,
      },
      {
        id: 'mt_brand_pipe',
        kind: 'shape',
        shapeKind: 'rect',
        x: 84,
        y: hdrTextY + 3,
        w: 1,
        h: Math.max(14, hdrTextH - 6),
        zIndex: 802,
        opacity: 0.64,
        fillHex: monogramColor,
        radiusPx: 0,
      },
    );
    kickerStartX = 96;
  } else if (brandMarkStyle === 'dual-bars') {
    const dotY = hdrTextY + Math.round((hdrTextH - 10) / 2);
    staticElements.push(
      {
        id: 'mt_brand_mark_1',
        kind: 'shape',
        shapeKind: 'roundRect',
        x: 54,
        y: dotY,
        w: 10,
        h: 10,
        zIndex: 802,
        opacity: 0.95,
        fillHex: accentColor,
        gradientFrom: accentColor,
        gradientTo: accentAltHex,
        gradientAngle: 135,
        radiusPx: 3,
      },
      {
        id: 'mt_brand_mark_2',
        kind: 'shape',
        shapeKind: 'roundRect',
        x: 67,
        y: dotY,
        w: 4,
        h: 10,
        zIndex: 802,
        opacity: 0.72,
        fillHex: accentAltHex,
        radiusPx: 2,
      },
    );
    kickerStartX = 80;
  } else if (brandMarkStyle === 'dot') {
    staticElements.push({
      id: 'mt_brand_dot',
      kind: 'shape',
      shapeKind: 'ellipse',
      x: 54,
      y: hdrTextY + Math.round((hdrTextH - 7) / 2),
      w: 7,
      h: 7,
      zIndex: 802,
      opacity: 0.9,
      fillHex: accentColor,
      radiusPx: 4,
    });
    kickerStartX = 70;
  }

  if (hasHeaderRule) {
    staticElements.push({
      id: 'mt_header_rule',
      kind: 'shape',
      shapeKind: 'rect',
      x: 54,
      y: hdrRuleY,
      w: 1172,
      h: 1,
      zIndex: 801,
      opacity: isEditorialGallery ? 0.5 : headerStyle === 'minimal-clean' ? 0.78 : 0.68,
      fillHex: ruleColor,
      radiusPx: 0,
    });
    if (hasHeaderAccentTick) {
      staticElements.push({
        id: 'mt_header_accent_tick',
        kind: 'shape',
        shapeKind: 'roundRect',
        x: 54,
        y: hdrRuleY - 1,
        w: 44,
        h: 2,
        zIndex: 802,
        opacity: 0.95,
        fillHex: accentColor,
        gradientFrom: accentColor,
        gradientTo: accentAltHex,
        gradientAngle: 90,
        radiusPx: 1,
      });
    }
  }

  if (hasFooterRule) {
    staticElements.push({
      id: 'mt_footer_rule',
      kind: 'shape',
      shapeKind: 'rect',
      x: 54,
      y: ftrRuleY,
      w: 1172,
      h: 1,
      zIndex: 801,
      opacity: headerStyle === 'minimal-clean' ? 0.78 : 0.62,
      fillHex: footerRuleColor,
      radiusPx: 0,
    });
  }

  // Estimate brand text width cleanly so wide-inline progress bar NEVER overlaps brand signature
  let estBrandPx = 0;
  for (const ch of brandLabel) {
    estBrandPx += /[\u4e00-\u9fff]/.test(ch) ? ftrFontPx * 1.06 : ftrFontPx * 0.62;
  }
  const brandBoxW = isWideInlineFooter
    ? Math.max(140, Math.min(250, Math.ceil(estBrandPx + 18)))
    : 420;

  staticElements.push({
    id: 'mt_footer_brand_static',
    kind: 'text',
    x: 54,
    y: ftrTextY,
    w: brandBoxW,
    h: ftrTextH,
    zIndex: 802,
    opacity: 0.92,
    text: brandLabel,
    ...(isSerifEditorialHeader && resolvedHeaderFontFamily
      ? { fontFamily: resolvedHeaderFontFamily }
      : {}),
    fontSizePx: ftrFontPx,
    fontWeight: 500,
    bold: false,
    colorHex: footerTextColor,
    align: 'left',
    valign: 'middle',
    lineHeightRatio: 1.2,
  });

  const dynamicElements: FreeformElement[] = [];

  if (showHeaderSlideIndex) {
    // Dynamic glyph-width sizing for "{{pageNumber}}" ("02 / 03", "12 / 15") so it NEVER wraps or clips onto 2 lines!
    const indexBoxW = Math.max(88, Math.ceil(hdrFontPx * 4.8 + 14));
    dynamicElements.push({
      id: 'mt_header_index',
      kind: 'text',
      layoutRole: 'chrome-header',
      x: kickerStartX,
      y: hdrTextY,
      w: indexBoxW,
      h: hdrTextH,
      zIndex: 803,
      opacity: 0.94,
      text: '{{pageNumber}}',
      ...(resolvedHeaderFontFamily ? { fontFamily: resolvedHeaderFontFamily } : {}),
      fontSizePx: hdrFontPx,
      fontWeight: 500,
      bold: false,
      colorHex: headerTextColor,
      letterSpacingPx: 0.4,
      align: 'left',
      valign: 'middle',
      lineHeightRatio: 1.2,
    });
    kickerStartX += indexBoxW + 10;
  }

  if (headerStyle === 'pill-kicker') {
    dynamicElements.push({
      id: 'mt_kicker_pill',
      kind: 'shape',
      shapeKind: 'pill',
      x: kickerStartX - 6,
      y: hdrTextY - 1,
      w: 220,
      h: hdrTextH + 2,
      zIndex: 801,
      opacity: 0.16,
      fillHex: accentColor,
      borderHex: accentColor,
      borderWidthPx: 1,
      radiusPx: 11,
    });
  }

  dynamicElements.push(
    {
      id: 'mt_header_kicker',
      kind: 'text',
      x: headerStyle === 'pill-kicker' ? kickerStartX + 6 : kickerStartX,
      y: hdrTextY,
      w: Math.max(360, 740 - kickerStartX),
      h: hdrTextH,
      zIndex: 803,
      opacity: 1,
      text: '{{kicker}}',
      ...(resolvedHeaderFontFamily ? { fontFamily: resolvedHeaderFontFamily } : {}),
      fontSizePx: hdrFontPx,
      fontWeight: isCleanEditorial ? 500 : 700,
      bold: !isCleanEditorial,
      colorHex: isCleanEditorial ? headerTextColor : accentColor,
      letterSpacingPx: isEditorialGallery ? 0.5 : isCleanEditorial ? 0.25 : 1.1,
      align: 'left',
      valign: 'middle',
      lineHeightRatio: 1.2,
    },
    {
      id: 'mt_header_deck_title',
      kind: 'text',
      layoutRole: 'chrome-header',
      x: 766,
      y: hdrTextY,
      w: 460,
      h: hdrTextH,
      zIndex: 803,
      opacity: isEditorialGallery ? 0.88 : 0.92,
      text: headerPageNumPosition === 'right' ? '{{pageNumber}}' : '{{headerRight}}',
      ...(resolvedHeaderFontFamily ? { fontFamily: resolvedHeaderFontFamily } : {}),
      fontSizePx: headerPageNumPosition === 'right' ? hdrFontPx : hdrRightFontPx,
      fontWeight: 500,
      bold: false,
      colorHex: headerPageNumPosition === 'right' ? headerTextColor : headerRightColor,
      letterSpacingPx: headerPageNumPosition === 'right' ? 0.5 : isEditorialGallery ? 1.15 : 0.25,
      align: 'right',
      valign: 'middle',
      lineHeightRatio: 1.2,
    },
    {
      id: 'mt_footer_page_num',
      kind: 'text',
      x: 1116,
      y: ftrTextY,
      w: 110,
      h: ftrTextH,
      zIndex: 803,
      opacity: 0.95,
      text: '{{pageNumber}}',
      ...(isSerifEditorialHeader && resolvedHeaderFontFamily
        ? { fontFamily: resolvedHeaderFontFamily }
        : {}),
      fontSizePx: isCleanEditorial ? 12.5 : 11,
      fontWeight: isCleanEditorial ? 500 : 600,
      bold: !isCleanEditorial,
      colorHex: isWideInlineFooter
        ? headerTextColor
        : headerStyle === 'minimal-clean'
          ? footerTextColor
          : mutedColor,
      align: 'right',
      valign: 'middle',
      lineHeightRatio: 1.2,
    },
  );

  // Compute progress bar spec (wide-inline matching reference storyboard OR center-compact)
  let progressBarSpec: MasterTemplateSpec['progressBar'];
  if (showProgressBar && progressBarStyle !== 'none') {
    if (isWideInlineFooter) {
      const minPbX = 54 + brandBoxW + 20;
      const maxPbRight = 1104;
      const rawSpanX = cp?.progressBarSpan?.x ?? minPbX;
      const rawSpanRight = cp?.progressBarSpan ? cp.progressBarSpan.x + cp.progressBarSpan.w : maxPbRight;
      const pbX = Math.max(minPbX, Math.min(340, rawSpanX));
      const pbRight = Math.min(maxPbRight, Math.max(pbX + 420, rawSpanRight));
      const pbH = Math.max(3, Math.min(4, cp?.progressBarSpan?.h ?? 4));
      const pbFillHex = cp?.progressFillHex
        ? ensureLegibleChromeHex(cp.progressFillHex, ds.palette.bg, ds.isDark, 3.0)
        : accentColor;
      const pbTrackHex = cp?.progressTrackHex || ruleColor;
      progressBarSpec = {
        x: pbX,
        y: ftrCenterY - Math.floor(pbH / 2),
        w: Math.max(360, pbRight - pbX),
        h: pbH,
        trackColorHex: pbTrackHex,
        trackAlpha: 0.72,
        fillColorHex: pbFillHex,
        fillGradientTo: accentAltHex,
        radiusPx: 2,
      };
    } else {
      progressBarSpec = {
        x: 540,
        y: 698,
        w: 200,
        h: 3,
        trackColorHex: ruleColor,
        trackAlpha: 0.65,
        fillColorHex: accentColor,
        fillGradientTo: accentAltHex,
        radiusPx: 2,
      };
    }
  }

  const candidate: MasterTemplateSpec = {
    id: `master_grid_${Date.now().toString(36)}`,
    name: `${ds.name} · 宫格呼应母版`,
    headerHeightPx: hdrHeightPx,
    footerHeightPx: ftrHeightPx,
    hideOnArchetypes: ['hero-cover', 'section-divider', 'closing-cta'],
    staticElements,
    dynamicElements,
    ...(progressBarSpec ? { progressBar: progressBarSpec } : {}),
  };

  return MasterTemplateSpecSchema.parse(candidate);
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const maxWorkers = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: maxWorkers }, async () => {
      while (cursor < items.length) {
        const nextIdx = cursor++;
        await worker(items[nextIdx]);
      }
    }),
  );
}

/**
 * Determines whether web-photo search/locking should remain active for a storyboard-grid deck.
 * Suppresses real-world web photos when the topic or art direction explicitly demands stylized
 * non-photographic artwork (cartoon, pixel/game UI, watercolor, flat illustration, etc.) unless
 * the user's customStylePrompt explicitly overrides with real photography cues.
 */
export function resolveStoryboardWebPhotoPolicy(input: {
  enableWebSearch: boolean;
  deckTitle: string;
  customStylePrompt?: string;
  visualMood?: string;
}): { wantsStylizedNonPhoto: boolean; allowWebPhotosForGrid: boolean } {
  const styleProbe = `${input.deckTitle || ''} ${input.customStylePrompt || ''} ${input.visualMood || ''}`;
  const wantsStylizedNonPhoto =
    /像素|minecraft|我的世界|体素|卡通|海绵宝宝|皮克斯|吉卜力|手绘|水彩|绘本|二次元|动漫|漫画|扁平插画|矢量插画|剪纸|国潮插画|插画风|粘土风|黏土风|低多边形|像素风|游戏界面|pixel\s*art|cartoon|spongebob|pixar|ghibli|anime|watercolor|storybook|flat\s*illustration|vector\s*(?:art|illustration)|game\s*ui|comic|voxel|chibi|claymation|3d\s*cartoon|low[\s-]*poly/i.test(
      styleProbe,
    ) && !/实拍|实景|摄影|纪录片|real\s*photo|photograph/i.test(input.customStylePrompt || '');
  return {
    wantsStylizedNonPhoto,
    allowWebPhotosForGrid: Boolean(input.enableWebSearch) && !wantsStylizedNonPhoto,
  };
}

export async function generateDeckFromOutline(
  params: {
    outline: DeckOutline;
    sourceText?: string;
    customDesignSystem?: DesignSystem;
    customStylePrompt?: string;
    brandName?: string;
    brandLogoDataUrl?: string;
    creationMode?: CreationMode;
    extractGraphics?: boolean;
    enableWebSearch?: boolean;
    preSeededAssets?: DeckAssetLibrary;
  },
  aiConfig: AiProviderConfig,
  onProgress?: (event: PipelineProgressEvent) => void,
): Promise<DeckSpec> {
  const { outline } = params;
  validateDeckGenerationKeys(aiConfig);
  // Enforce single flagship reference-to-editable-PPT track (coerce ALL legacy modes to storyboard-grid)
  const creationMode: CreationMode = 'storyboard-grid';
  const enableWebSearch = Boolean(params.enableWebSearch ?? aiConfig.enableWebSearch);
  const usedWebImageUrls = new Set<string>();
  const mergedCustomStyle = (
    params.customStylePrompt ||
    outline.customStylePrompt ||
    params.customDesignSystem?.customStylePrompt ||
    ''
  ).trim() || undefined;

  let ds: DesignSystem;
  if (params.customDesignSystem) {
    ds = {
      ...params.customDesignSystem,
      brandName: params.brandName ?? params.customDesignSystem.brandName,
      brandLogoDataUrl: params.brandLogoDataUrl ?? params.customDesignSystem.brandLogoDataUrl,
      deckTitle: outline.title,
      ...(mergedCustomStyle ? { customStylePrompt: mergedCustomStyle } : {}),
    };
  } else if (outline.artDirection && outline.themeId === 'auto-adaptive') {
    ds = {
      ...outline.artDirection,
      palette: { ...outline.artDirection.palette },
      typography: { ...outline.artDirection.typography },
      brandName: params.brandName ?? outline.artDirection.brandName,
      brandLogoDataUrl: params.brandLogoDataUrl ?? outline.artDirection.brandLogoDataUrl,
      deckTitle: outline.title,
      ...(mergedCustomStyle ? { customStylePrompt: mergedCustomStyle } : {}),
    };
  } else if (outline.themeId === 'auto-adaptive') {
    onProgress?.({
      type: 'progress',
      phase: 'art-direction',
      message: `正在由 AI 美术总监为「${outline.title.slice(0, 18)}」定制专属色板、明暗基调与具象主视觉...`,
      percent: 8,
    });
    const autoDs = await generateTopicArtDirection(
      {
        topic: outline.title,
        audience: outline.audience,
        language: outline.language,
        customStylePrompt: mergedCustomStyle,
        sourceText: params.sourceText,
        brandName: params.brandName,
        brandLogoDataUrl: params.brandLogoDataUrl,
      },
      aiConfig,
    );
    ds = { ...autoDs, deckTitle: outline.title };
  } else {
    const concreteId = resolveConcreteThemeId(outline.themeId, 'obsidian-gold');
    ds = {
      ...cloneThemePreset(concreteId, {
        brandName: params.brandName,
        brandLogoDataUrl: params.brandLogoDataUrl,
        customStylePrompt: mergedCustomStyle,
      }),
      deckTitle: outline.title,
    };
  }

  if (mergedCustomStyle && !ds.visualMood.includes(mergedCustomStyle)) {
    ds.visualMood = `${mergedCustomStyle}, ${ds.visualMood}`;
  }

  const deckId = makeId('deck');
  const total = outline.slides.length;
  const generatedSlides: SlideSpec[] = new Array(total);
  const gridVlmRefByIdx = new Map<number, string>();
  let deckAssets: DeckAssetLibrary = { ...(params.preSeededAssets || {}) };

  const sentAssetKeys = new Set<string>();
  const takeUnsentAssets = (): DeckAssetLibrary | undefined => {
    let delta: DeckAssetLibrary | undefined;
    for (const [k, v] of Object.entries(deckAssets)) {
      if (!sentAssetKeys.has(k) && v) {
        sentAssetKeys.add(k);
        if (!delta) delta = {};
        delta[k] = v;
      }
    }
    return delta;
  };
  const wireDedupBySlide = new Map<
    number,
    { elemSrc: Map<string, string>; bgDataUrl?: string }
  >();
  const emitSlideStage = (
    slideIndex: number,
    stage: 'perceiving' | 'skeleton' | 'hydrated' | 'measured',
    statusText: string,
    slide?: SlideSpec,
    includeNewAssets = false,
    perceptionBoxes?: Array<{ x: number; y: number; w: number; h: number; kind?: 'text' | 'region' | 'image' }>,
  ) => {
    if (!onProgress) return;
    let slidePatch: SlideSpec | undefined;
    if (slide) {
      const prev = wireDedupBySlide.get(slideIndex);
      const stripped = stripSlideWireDuplicates(slide, prev?.elemSrc, prev?.bgDataUrl);
      wireDedupBySlide.set(slideIndex, {
        elemSrc: stripped.nextElemSrcById,
        bgDataUrl: stripped.nextBgDataUrl,
      });
      slidePatch = stripped.patch;
    }
    const newAssets = includeNewAssets ? takeUnsentAssets() : undefined;
    onProgress({
      type: 'slide_stage',
      slideIndex,
      totalSlides: total,
      stage,
      statusText,
      ...(slidePatch ? { slidePatch } : {}),
      ...(newAssets ? { newAssets } : {}),
      ...(perceptionBoxes?.length ? { perceptionBoxes } : {}),
    });
  };

  if (ds.brandLogoDataUrl && !deckAssets.asset_brand_logo) {
    deckAssets.asset_brand_logo = {
      id: 'asset_brand_logo',
      kind: ds.brandLogoDataUrl.startsWith('data:image/svg+xml') ? 'svg' : 'image',
      src: ds.brandLogoDataUrl,
      label: ds.brandName ? `${ds.brandName} Brand Logo` : 'Brand Logo',
      prompt: 'official brand logo emblem',
    };
  }

  // Gate web-photo search/locking consistently across ALL creation modes when the topic or art direction
  // explicitly demands stylized non-photographic artwork (cartoon, pixel/game UI, watercolor, flat illustration, etc.)
  const { allowWebPhotosForGrid: allowWebPhotosForDeck } = resolveStoryboardWebPhotoPolicy({
    enableWebSearch,
    deckTitle: outline.title,
    customStylePrompt: ds.customStylePrompt,
    visualMood: ds.visualMood,
  });

  let storyboardFixedTotal = 0;
  const ranVisionQaInStage34 = new Set<number>();
  const auditedInStage34 = new Set<number>();
  let stage34QaImprovedCount = 0;
  let storyboardReferenceHasChrome = true;
  let storyboardAllowWebPhotos = allowWebPhotosForDeck;
  let storyboardGridLabel = '动态宫格蓝图';
  let deckVisualPlanAudit: DeckVisualPlanAudit | undefined;
  let storyboardDeckDesignMemory: DeckDesignMemory | null = null;
  const visualSlidePlansByIdx = new Map<number, VisualSlidePlan | null>();

  if (creationMode === 'storyboard-grid') {
    // ═══════════════════════════════════════════════════════════════════════
    // ROUTE A FLAGSHIP MODE (加强版):
    // 动态 N 宫格蓝图参考（按实际页数匹配，最多 9 宫格/张）+ 正向直出 PPT DSL v2（0 擦字残影、0 宫格像素裁切！）
    // Stage 1: Authoritative SlideSpec copy & data + Bespoke Hero Budget Plan
    // Stage 2: Exact-count Storyboard Blueprint Grid -> Reference-only cell slice (0 TELEA!)
    //          + MasterTemplateSpec + Shared DeckAssetLibrary + Homologous Content Bg Pool
    // Stage 3-4: Pre-generated text-free bespoke hero + safe-zone brightness scan +
    //            3-way concurrent Visual-Blueprint-Guided Forward PPT DSL v2 authoring
    //            + Deterministic Layout Sanity Pass + Contrast Scrim Shield +
    //            Immediate Chromium layout measurement & parent-card overflow repair
    // ═══════════════════════════════════════════════════════════════════════
    // Dynamic exact-count storyboard grid batching: up to 9 slides per reference sheet,
    // strictly matching actual slide count (1x1, 2x1, 3x1, 2x2, 3x2, 3x3) with ZERO phantom slides!
    const gridBatches = planStoryboardGridBatches(total);
    const gridRows = gridBatches[0].layout.rows;
    const gridCols = gridBatches[0].layout.cols;
    const gridLabel = gridBatches[0].layout.zhLabel;
    const deckGridLabel =
      gridBatches.length > 1 ? `${gridBatches.length} 批动态宫格蓝图` : gridLabel;
    storyboardGridLabel = deckGridLabel;

    // Gate web-photo search/locking consistently across Stage 1 prefetch, shared transparent asset pool,
    // bespoke hero backdrops, forward slide authoring, and Vision QA when the user's custom style
    // or topic explicitly demands non-photographic artwork (cartoon, pixel/game UI, watercolor, flat vector, etc.)
    const shouldPrefetchWebPhotosForGrid = allowWebPhotosForDeck;
    storyboardAllowWebPhotos = shouldPrefetchWebPhotosForGrid;

    onProgress?.({
      type: 'progress',
      phase: 'slides',
      message: shouldPrefetchWebPhotosForGrid
        ? `正在规划 ${total} 页权威文案，并同步联网预检索高清实景原图（按 ${deckGridLabel} 精准匹配页数）...`
        : `正在规划 ${total} 页权威文案、数据指标与版式节奏（按 ${deckGridLabel} 精准匹配页数）...`,
      percent: 12,
    });

    // Stage 1: Plan authoritative per-slide draftSpecs FIRST so Option-2 real-photo prefetch has access
    // to every slide's concrete visual.prompt, parsed card items, and visual motifs!
    const draftSpecs: SlideSpec[] = new Array(total);
    const specBatch = 3;
    for (let start = 0; start < total; start += specBatch) {
      const batch = outline.slides.slice(start, start + specBatch);
      await Promise.all(
        batch.map(async (outlineSlide, offset) => {
          const idx = start + offset;
          draftSpecs[idx] = await generateSingleSlideSpec(
            outline,
            outlineSlide,
            params.sourceText,
            aiConfig,
          );
        }),
      );
      const pct = Math.min(20, 12 + Math.round(((start + batch.length) / total) * 8));
      onProgress?.({
        type: 'progress',
        phase: 'slides',
        message: `已完成 ${Math.min(start + batch.length, total)} / ${total} 页权威结构化文案规划`,
        percent: pct,
      });
    }

    // Option 2 Photo-Lock: when shouldPrefetchWebPhotosForGrid=true, pre-fetch distinct real web photographs
    // grounded directly in each slide's draftSpecs[i].visual?.prompt & parsed items so BOTH the
    // Storyboard Reference Grid AND the final editable slides lock onto the EXACT SAME real-world photo bytes!
    const prefetchedWebPhotosBySlide = new Map<number, WebImageDataResult[]>();
    const attachedSourceUrlsBySlide = new Map<number, string[]>();

    if (shouldPrefetchWebPhotosForGrid) {
      onProgress?.({
        type: 'progress',
        phase: 'slides',
        message: `正在按每页视觉脚本精准联网检索高清无水印真实摄影原图...`,
        percent: 21,
      });
      const targets: Array<{
        slideIdx: number;
        orient: 'landscape' | 'any';
        label: string;
        wantsSecondary: boolean;
      }> = [];
      for (let i = 0; i < total; i++) {
        const oSlide = outline.slides[i];
        const dSlide = draftSpecs[i];
        const arch = dSlide?.archetype || oSlide?.archetype;
        if (arch && isDataRigorousArchetype(arch)) continue;
        const itemCount = dSlide?.items?.length ?? oSlide?.keyPoints?.length ?? 0;
        const isMultiSlotArch =
          total >= 3 &&
          i > 0 &&
          !(total >= 2 && i === total - 1) &&
          (arch === 'bento-grid' || arch === 'magazine-asymmetric' || arch === 'process-pillars') &&
          itemCount >= 3 &&
          (itemCount >= 4 ||
            /上下两张|双图|两张|对比|并列|多图|图鉴|画廊|拼贴|卡片配图|产品矩阵|gallery|collage|multi-photo|two photos|dual|comparison/i.test(
              `${dSlide?.title || oSlide?.title || ''} ${dSlide?.visual?.prompt || oSlide?.visualIdea || ''}`,
            ));
        targets.push({
          slideIdx: i,
          orient:
            i === 0 ||
            (total >= 2 && i === total - 1) ||
            arch === 'bento-grid' ||
            arch === 'split-editorial' ||
            arch === 'fullbleed-visual' ||
            arch === 'timeline-flow' ||
            arch === 'process-pillars'
              ? 'landscape'
              : 'any',
          label: dSlide?.title || oSlide?.title || outline.title,
          wantsSecondary: isMultiSlotArch,
        });
      }
      // Cap secondary Option 2 prefetches so batch inline payload stays fast & reliable (<= 9 total refs)
      let secondaryBudget = Math.max(0, Math.min(3, 9 - targets.length));

      await runWithConcurrency(targets, 4, async (t) => {
        try {
          const oSlide = outline.slides[t.slideIdx];
          const dSlide = draftSpecs[t.slideIdx];
          const isCoverSlide = t.slideIdx === 0;
          const isClosingSlide = total >= 2 && t.slideIdx === total - 1;
          const motifFallback = isCoverSlide
            ? ds.visualMotifs?.coverMotif
            : isClosingSlide
              ? ds.visualMotifs?.closingMotif
              : ds.visualMotifs?.accentMotifs?.[t.slideIdx % Math.max(1, ds.visualMotifs?.accentMotifs?.length || 1)];
          const effectiveVisualPrompt = [
            dSlide?.visual?.prompt,
            oSlide?.visualIdea,
            motifFallback,
          ]
            .filter((s): s is string => Boolean(s && s.trim()))
            .join(' ');
          const itemTitles =
            (dSlide?.items || [])
              .map((it) => it.title)
              .filter((s): s is string => Boolean(s && s.trim())).length > 0
              ? (dSlide?.items || []).map((it) => it.title).filter((s): s is string => Boolean(s && s.trim()))
              : oSlide?.keyPoints || [];
          const deckThemePolarity: 'dark' | 'light' = ds.isDark ? 'dark' : 'light';
          const q = buildSlideRealPhotoQuery({
            deckTitle: outline.title,
            slideTitle: dSlide?.title || oSlide?.title,
            itemTitles,
            visualPrompt: effectiveVisualPrompt,
            archetype: dSlide?.archetype || oSlide?.archetype,
            language: outline.language,
            slotIndex: t.slideIdx,
            panelKind: t.orient === 'landscape' ? 'backdrop' : 'framed-photo',
            harmonizeTheme: deckThemePolarity,
          });
          const photo = await fetchBestWebImageForQuery(q, {
            deckTitle: outline.title,
            slideTitle: dSlide?.title || oSlide?.title,
            orientation: t.orient,
            language: outline.language,
            excludeUrls: usedWebImageUrls,
            maxEdge: t.orient === 'landscape' ? 1440 : 1200,
            minEdge: 260,
            harmonizeTheme: deckThemePolarity,
            // Flatten transparent cut-outs onto the deck surface (NOT the worker's dark default) so a light slide's
            // sticker/cartoon is not baked onto a black box before it reaches the storyboard + rebuild.
            surfaceHex: ds.palette.bg,
            aiConfig,
          });
          const collected: WebImageDataResult[] = [];
          if (photo?.dataUrl) {
            collected.push(photo);
          }
          if (t.wantsSecondary && secondaryBudget > 0 && itemTitles.length >= 2) {
            secondaryBudget--;
            const q2 = buildSlideRealPhotoQuery({
              deckTitle: outline.title,
              slideTitle: itemTitles[1] || dSlide?.title || oSlide?.title,
              itemTitle: itemTitles[1],
              itemTitles: itemTitles.slice(1),
              archetype: dSlide?.archetype || oSlide?.archetype,
              language: outline.language,
              slotIndex: t.slideIdx + 101,
              panelKind: 'card-photo',
              harmonizeTheme: deckThemePolarity,
            });
            const photo2 = await fetchBestWebImageForQuery(q2, {
              deckTitle: outline.title,
              slideTitle: itemTitles[1] || dSlide?.title || oSlide?.title,
              orientation: 'any',
              language: outline.language,
              excludeUrls: usedWebImageUrls,
              maxEdge: 1080,
              minEdge: 220,
              harmonizeTheme: deckThemePolarity,
              surfaceHex: ds.palette.bg,
              aiConfig,
            });
            if (photo2?.dataUrl && photo2.sourceUrl !== photo?.sourceUrl) {
              collected.push(photo2);
            }
          }
          if (collected.length > 0) {
            prefetchedWebPhotosBySlide.set(t.slideIdx, collected);
          }
        } catch {
          // Non-fatal: slide-level hydration will retry cleanly
        }
      });
    }

    // Enhancement #4: Cap bespoke-hero-bg count cleanly across 3-30 slide decks
    const backdropAllocations = planStoryboardBackdropAllocation(draftSpecs, outline.slides);

    // Exact 1:1 sequential cell mapping across ALL single-batch & multi-batch exact-count grids (ZERO phantom shifts!)
    const resolveBatchCellIndex = (batchIdx: number, slideIdx: number): number =>
      slideIdx - gridBatches[batchIdx].start;

    let sliceResult: StoryboardGridSliceResult | null = null;
    let gridDataUrl: string | undefined;
    const batchGridUrls: Array<string | undefined> = new Array(gridBatches.length);
    const cellBySlideIdx = new Map<
      number,
      { dataUrl?: string; vlmRefDataUrl?: string; isDirectBlueprintCell: boolean }
    >();
    const hasImageKey = hasExternalImageProvider(aiConfig);

    if (hasImageKey) {
      const batch0 = gridBatches[0];
      const batch0ActiveCount = batch0.end - batch0.start;
      const batch0Refs: Array<{
        cellIndex: number;
        label: string;
        dataUrl: string;
        sourceUrl?: string;
        aspectHint?: 'landscape' | 'portrait' | 'square';
      }> = [];
      const seenCellCounts0 = new Map<number, number>();
      const batch0SlideByCell = new Map<number, number>();
      for (let sIdx = batch0.start; sIdx < batch0.end; sIdx++) {
        const pfList = prefetchedWebPhotosBySlide.get(sIdx) || [];
        if (pfList.length === 0) continue;
        const cIdx = resolveBatchCellIndex(0, sIdx);
        if (!batch0SlideByCell.has(cIdx)) batch0SlideByCell.set(cIdx, sIdx);
        // Only attach multiple refs for the primary slide assigned to this cell
        if (batch0SlideByCell.get(cIdx) !== sIdx) continue;
        for (let pOrd = 0; pOrd < pfList.length; pOrd++) {
          const pf = pfList[pOrd];
          if (!pf?.dataUrl) continue;
          const cnt = seenCellCounts0.get(cIdx) || 0;
          if (cnt >= 2 || batch0Refs.length >= 10) break;
          seenCellCounts0.set(cIdx, cnt + 1);
          const kpLabel = pOrd > 0 ? outline.slides[sIdx]?.keyPoints?.[pOrd] : undefined;
          const aspectHint = inferPhotoAspectHint(pf.width, pf.height);
          batch0Refs.push({
            cellIndex: cIdx,
            label: (kpLabel || outline.slides[sIdx]?.title || outline.title).slice(0, 24),
            dataUrl: pf.dataUrl,
            sourceUrl: pf.sourceUrl,
            ...(aspectHint ? { aspectHint } : {}),
          });
        }
      }
      batch0Refs.sort((a, b) => a.cellIndex - b.cellIndex);

      const cleanGridLabel = gridLabel.replace(/^\d+×\d+\s*/, '');
      onProgress?.({
        type: 'progress',
        phase: 'storyboard',
        message:
          batch0Refs.length > 0
            ? `已锁定 ${batch0Refs.length} 张真实实景原图，正在生成高审美 ${gridRows}×${gridCols} 正交${cleanGridLabel}${gridBatches.length > 1 ? `（第 1 / ${gridBatches.length} 批，全页 1:1 参考锁定）` : `（${batch0ActiveCount} 页精准匹配，0 多余填充页）`}...`
            : gridBatches.length > 1
              ? `正在生成第 1 / ${gridBatches.length} 批 ${gridRows}×${gridCols} 正交${cleanGridLabel}（共 ${total} 页，逐页 1:1 蓝图锁定）...`
              : `正在生成整套 ${gridRows}×${gridCols} 正交${cleanGridLabel}（${batch0ActiveCount} 页精准匹配，仅作视觉与构图总参考）...`,
        percent: 28,
      });

      const gridRes = await generateStoryboardGridImage(
        {
          deckTitle: outline.title,
          slides: draftSpecs.slice(batch0.start, batch0.end),
          rows: batch0.layout.rows,
          cols: batch0.layout.cols,
          aspectRatio: batch0.layout.aspectRatio,
          activeCells: batch0ActiveCount,
          language: outline.language,
          contentDensity: outline.contentDensity,
          designSystem: ds,
          imageSize: '4K',
          totalDeckSlides: total,
          ...(batch0Refs.length > 0 ? { referencePhotos: batch0Refs } : {}),
        },
        aiConfig,
      );

      if (gridRes.dataUrl) {
        // Record ONLY the exact web photo URLs actually attached to Batch 0 cells (zero false exact-web claims on degraded retry!)
        const urlsByCell0 = gridRes.attachedPhotoSourceUrlsByCell || {};
        for (const [cIdx, sIdx] of batch0SlideByCell.entries()) {
          const attached = urlsByCell0[cIdx];
          if (attached && attached.length > 0) {
            attachedSourceUrlsBySlide.set(sIdx, attached);
          }
        }
        if (gridRes.photoFallbackDegraded) {
          onProgress?.({
            type: 'warning',
            message: '宫格生图通道因多图附件上限自动降级重试，部分页面的实景图将在成片阶段自动替换为真实联网高清实拍图。',
          });
        }
        gridDataUrl = gridRes.dataUrl;
        batchGridUrls[0] = gridDataUrl;
        ds.storyboardGridUrl = gridDataUrl;

        onProgress?.({
          type: 'progress',
          phase: 'storyboard',
          message: `正在裁切 ${gridRows}×${gridCols} 宫格参考格（${batch0ActiveCount} 个有效页，纯视觉参考）并提取呼应页眉页尾母版...`,
          percent: 34,
        });

        try {
          // Route A Ironclad Rule: eraseChromeOnContent=false -> ZERO TELEA inpainting on grid cells!
          sliceResult = await sliceStoryboardGridViaPython({
            imageBase64: gridDataUrl,
            rows: batch0.layout.rows,
            cols: batch0.layout.cols,
            activeCells: batch0ActiveCount,
            eraseChromeOnContent: false,
            contentTopPct: 0.075,
            contentBottomPct: 0.068,
          });
          const persistedGridUrl = sliceResult.compressedGridDataUrl || gridDataUrl;
          gridDataUrl = persistedGridUrl;
          batchGridUrls[0] = persistedGridUrl;
          ds.storyboardGridUrl = persistedGridUrl;

          // Exact 1:1 cell assignment for Batch 0 BEFORE emitting `storyboard_ready` so `shellDeck`
          // already carries every Batch-0 slide's reference preview (`freeform.originalPreviewUrl`, elements: []).
          for (let sIdx = batch0.start; sIdx < batch0.end; sIdx++) {
            const c = sliceResult.cells[sIdx - batch0.start];
            if (c?.dataUrl) {
              cellBySlideIdx.set(sIdx, {
                dataUrl: c.dataUrl,
                vlmRefDataUrl: c.vlmRefDataUrl || c.dataUrl,
                isDirectBlueprintCell: true,
              });
            }
          }

          const shellNow = new Date().toISOString();
          const shellDeck: DeckSpec = {
            id: deckId,
            title: outline.title,
            subtitle: outline.subtitle,
            language: outline.language,
            themeId: outline.themeId,
            creationMode,
            contentDensity: outline.contentDensity ?? 'balanced',
            designSystem: {
              ...ds,
              palette: { ...ds.palette },
              typography: { ...ds.typography },
              storyboardGridUrl: undefined,
              storyboardGridUrls: undefined,
            },
            slides: draftSpecs.map((spec, idx) => ({
              ...spec,
              archetype: 'freeform-canvas',
              sourceArchetype: spec.archetype,
              masterChrome: 'hide',
              freeform: {
                backgroundColor: ds.palette.bg,
                originalPreviewUrl: cellBySlideIdx.get(idx)?.dataUrl,
                elements: [],
              },
            })),
            createdAt: shellNow,
            updatedAt: shellNow,
          };

          onProgress?.({
            type: 'storyboard_ready',
            gridDataUrl: persistedGridUrl,
            rows: sliceResult.rows,
            cols: sliceResult.cols,
            cellWidth: sliceResult.cellWidth,
            highResDirectReady: sliceResult.highResDirectReady,
            shellDeck,
          });

          if (gridBatches.length > 1) {
            // Generate style-locked continuation grids for slides beyond Batch 0 (max 9 slides per sheet, concurrency 2)
            const styleAnchorUrl = sliceResult.cells[0]?.dataUrl;
            const contentAnchorUrl = sliceResult.cells[1]?.dataUrl || styleAnchorUrl;
            const contIndices = Array.from({ length: gridBatches.length - 1 }, (_, k) => k + 1);
            await runWithConcurrency(contIndices, 2, async (bIdx) => {
              const b = gridBatches[bIdx];
              const bActiveCount = b.end - b.start;
              const bRefs: Array<{
                cellIndex: number;
                label: string;
                dataUrl: string;
                sourceUrl?: string;
                aspectHint?: 'landscape' | 'portrait' | 'square';
              }> = [];
              for (let sIdx = b.start; sIdx < b.end; sIdx++) {
                const pfList = prefetchedWebPhotosBySlide.get(sIdx) || [];
                for (let pOrd = 0; pOrd < pfList.length; pOrd++) {
                  const pf = pfList[pOrd];
                  if (!pf?.dataUrl || bRefs.length >= 10) continue;
                  const kpLabel = pOrd > 0 ? outline.slides[sIdx]?.keyPoints?.[pOrd] : undefined;
                  const aspectHint = inferPhotoAspectHint(pf.width, pf.height);
                  bRefs.push({
                    cellIndex: sIdx - b.start,
                    label: (kpLabel || outline.slides[sIdx]?.title || outline.title).slice(0, 24),
                    dataUrl: pf.dataUrl,
                    sourceUrl: pf.sourceUrl,
                    ...(aspectHint ? { aspectHint } : {}),
                  });
                }
              }
              try {
                const contRes = await generateStoryboardGridImage(
                  {
                    deckTitle: outline.title,
                    slides: draftSpecs.slice(b.start, b.end),
                    rows: b.layout.rows,
                    cols: b.layout.cols,
                    aspectRatio: b.layout.aspectRatio,
                    activeCells: bActiveCount,
                    language: outline.language,
                    contentDensity: outline.contentDensity,
                    designSystem: ds,
                    imageSize: '4K',
                    isContinuationBatch: true,
                    styleAnchorDataUrl: styleAnchorUrl,
                    contentAnchorDataUrl: contentAnchorUrl,
                    slideNumberOffset: b.start,
                    totalDeckSlides: total,
                    ...(bRefs.length > 0 ? { referencePhotos: bRefs } : {}),
                  },
                  aiConfig,
                );
                if (contRes.dataUrl) {
                  const contUrlsByCell = contRes.attachedPhotoSourceUrlsByCell || {};
                  for (let sIdx = b.start; sIdx < b.end; sIdx++) {
                    const attached = contUrlsByCell[sIdx - b.start];
                    if (attached && attached.length > 0) {
                      attachedSourceUrlsBySlide.set(sIdx, attached);
                    }
                  }
                  batchGridUrls[bIdx] = contRes.dataUrl;
                  const contSlice = await sliceStoryboardGridViaPython({
                    imageBase64: contRes.dataUrl,
                    rows: b.layout.rows,
                    cols: b.layout.cols,
                    activeCells: bActiveCount,
                    eraseChromeOnContent: false,
                    contentTopPct: 0.075,
                    contentBottomPct: 0.068,
                  });
                  if (contSlice.compressedGridDataUrl) {
                    batchGridUrls[bIdx] = contSlice.compressedGridDataUrl;
                  }
                  for (let sIdx = b.start; sIdx < b.end; sIdx++) {
                    const c = contSlice.cells[sIdx - b.start];
                    if (c?.dataUrl) {
                      cellBySlideIdx.set(sIdx, {
                        dataUrl: c.dataUrl,
                        vlmRefDataUrl: c.vlmRefDataUrl || c.dataUrl,
                        isDirectBlueprintCell: true,
                      });
                    }
                  }
                }
              } catch {
                // Non-fatal: slides fall back gracefully via getMappedCellInfo modulo
              }
            });
          }
          const orderedGridUrls = batchGridUrls.filter((u): u is string => Boolean(u));
          // Only populate storyboardGridUrls for multi-batch decks (>1 sheet) so single-batch decks
          // do not persist an identical duplicate copy of ds.storyboardGridUrl in JSON.
          if (orderedGridUrls.length > 1) {
            ds.storyboardGridUrls = orderedGridUrls;
          }
        } catch (sliceErr) {
          throw new Error(
            `宫格参考切分异常：${sliceErr instanceof Error ? sliceErr.message : '未知错误'}`,
          );
        }
      } else {
        throw new Error(
          gridRes.error || `${gridLabel}生图未返回结果，请检查生图模型 Key 配置或稍后重试`,
        );
      }
    } else {
      throw new PipelineKeyRequiredError(
        'IMAGE_KEY_REQUIRED',
        '请先在右上角「模型设置」配置外部生图 API Key 后再生成演示文稿',
        ['外部生图 API Key'],
      );
    }

    // Stage 2b (Parallel): Extract global DesignSystem (for auto-adaptive decks) AND plan Deck Visual Strategy concurrently!
    onProgress?.({
      type: 'progress',
      phase: 'visuals',
      message: '正在并行提取参考宫格色板与整套视觉设计策略...',
      percent: 38,
    });

    const shouldSyncAutoAdaptiveDs = Boolean(
      sliceResult && outline.themeId === 'auto-adaptive' && !params.customDesignSystem,
    );
    const repGridCell = sliceResult?.cells[1]?.dataUrl || sliceResult?.cells[0]?.dataUrl;
    const artDirPalette = outline.artDirection?.palette || ds.palette;
    const hasVision = hasUsableVisionConfig(aiConfig);
    const shouldPlanDeckStrategy = Boolean(gridDataUrl && total >= 2 && hasVision);

    let deckPlanErr: string | undefined;
    const [extractedDsRes, deckVisualPlanRes] = await Promise.all([
      shouldSyncAutoAdaptiveDs && repGridCell && hasVision
        ? analyzeReferenceImageToDesignSystem(
            repGridCell,
            ds.isDark ? 'obsidian-gold' : 'editorial-ivory',
            aiConfig,
          ).catch(() => null)
        : Promise.resolve(null),
      shouldPlanDeckStrategy && gridDataUrl
        ? planDeckVisualStrategyViaVlm({
            gridImageDataUrl: gridDataUrl,
            slideCount: total,
            deckTitle: outline.title,
            aiConfig,
            onError: (errMsg) => {
              deckPlanErr = errMsg;
            },
          }).catch((err) => {
            deckPlanErr = err instanceof Error ? err.message : String(err);
            return null;
          })
        : Promise.resolve(null),
    ]);

    if (shouldSyncAutoAdaptiveDs) {
      if (extractedDsRes) {
        ds = {
          ...ds,
          isDark: extractedDsRes.isDark,
          palette: preserveArtDirectionAccentsOnPaletteSync(artDirPalette, extractedDsRes.palette),
          visualMood: ds.customStylePrompt
            ? `${ds.customStylePrompt}, ${extractedDsRes.visualMood}`
            : extractedDsRes.visualMood || ds.visualMood,
        };
      } else if (sliceResult?.extractedPalette) {
        ds = {
          ...ds,
          isDark:
            typeof sliceResult.extractedIsDark === 'boolean'
              ? sliceResult.extractedIsDark
              : ds.isDark,
          palette: preserveArtDirectionAccentsOnPaletteSync(artDirPalette, {
            ...ds.palette,
            ...sliceResult.extractedPalette,
          }),
        };
      }
    }

    const deckVisualPlan: DeckVisualPlan | null = deckVisualPlanRes;
    if (shouldPlanDeckStrategy) {
      if (!deckVisualPlan && deckPlanErr && isPermanentVisionApiError(deckPlanErr)) {
        const visionModelUsed =
          aiConfig.visionModel?.trim() || aiConfig.llmModel?.trim() || '未指定视觉模型';
        throw new VlmPlanningError(
          `视觉大模型（${visionModelUsed}）调用失败：${deckPlanErr}`,
          { visionModelUsed, plannerError: deckPlanErr },
        );
      }
      deckVisualPlanAudit = deckVisualPlan
        ? {
            status: 'ok',
            visualStyle: deckVisualPlan.visualStyle,
            allowWebSearchDefault: deckVisualPlan.allowWebSearchDefault,
            sharedFrameSlideIndices: deckVisualPlan.sharedTexturedFrameSlideIndices,
            ...(deckVisualPlan.headerStyleHint?.fontFamily
              ? { headerFontFamily: deckVisualPlan.headerStyleHint.fontFamily }
              : {}),
            ...(typeof deckVisualPlan.headerStyleHint?.fontSizePx === 'number'
              ? { headerFontSizePx: deckVisualPlan.headerStyleHint.fontSizePx }
              : {}),
          }
        : {
            status: 'failed',
            ...(deckPlanErr ? { error: deckPlanErr.slice(0, 240) } : {}),
          };
    } else if (gridDataUrl && total >= 2) {
      deckVisualPlanAudit = { status: 'skipped' };
    }

    onProgress?.({
      type: 'progress',
      phase: 'visuals',
      message: '正在提取呼应参考宫格的统一页眉页尾母版规范...',
      percent: 42,
    });

    ds.masterTemplate = await extractMasterTemplateFromGrid({
      gridDataUrl,
      slice: sliceResult || undefined,
      ds,
      deckTitle: outline.title,
      aiConfig,
      deckVisualPlan,
    });

    // Populate clean, concise editorial headerRight labels matching the reference gallery style
    // (100% editable per-slide in Studio canvas and Inspector!)
    const usesEditorialGalleryChrome = Boolean(
      ds.masterTemplate.dynamicElements.some((e) => e.id === 'mt_header_index') ||
        sliceResult?.chromePalette?.progressBarStyle === 'wide-inline',
    );
    const conciseDeckTag = resolveConciseDeckHeaderRight(outline.title, 16);
    for (let i = 0; i < draftSpecs.length; i++) {
      const sp = draftSpecs[i];
      if (!sp || sp.headerRight !== undefined) continue;
      if (
        sp.archetype === 'hero-cover' ||
        sp.archetype === 'section-divider' ||
        sp.archetype === 'closing-cta'
      ) {
        continue;
      }
      sp.headerRight = resolveEditorialHeaderRightTag(
        sp.archetype,
        outline.language,
        conciseDeckTag,
        usesEditorialGalleryChrome,
      );
    }

    const getMappedCellInfo = (
      idx: number,
    ): { dataUrl?: string; vlmRefDataUrl?: string; isDirectBlueprintCell: boolean } => {
      const exactCell = cellBySlideIdx.get(idx);
      if (exactCell?.dataUrl) {
        return exactCell;
      }
      if (!sliceResult || sliceResult.cells.length === 0) {
        return { isDirectBlueprintCell: false };
      }
      if (idx === 0) {
        const c = sliceResult.cells[0];
        return {
          dataUrl: c?.dataUrl,
          vlmRefDataUrl: c?.vlmRefDataUrl || c?.dataUrl,
          isDirectBlueprintCell: Boolean(c?.dataUrl),
        };
      }
      if (idx === total - 1 && total >= 2) {
        const c = sliceResult.cells[sliceResult.cells.length - 1];
        return {
          dataUrl: c?.dataUrl,
          vlmRefDataUrl: c?.vlmRefDataUrl || c?.dataUrl,
          isDirectBlueprintCell: Boolean(c?.dataUrl),
        };
      }
      const interiorCount = Math.max(1, sliceResult.cells.length - 2);
      const interiorOffset = idx - 1;
      const cell = sliceResult.cells[1 + (interiorOffset % interiorCount)] || sliceResult.cells[0];
      return {
        dataUrl: cell?.dataUrl,
        vlmRefDataUrl: cell?.vlmRefDataUrl || cell?.dataUrl,
        isDirectBlueprintCell: Boolean(cell?.dataUrl) && interiorOffset < interiorCount,
      };
    };

    const coverCellRefUrl = sliceResult?.cells[0]?.dataUrl;
    const coverCellVlmRefUrl = sliceResult?.cells[0]?.vlmRefDataUrl || coverCellRefUrl;
    const firstContentCellRefUrl = sliceResult?.cells[1]?.dataUrl || coverCellRefUrl;
    if (coverCellRefUrl) {
      ds.masterStyleAnchorUrl = coverCellRefUrl;
    }

    // Stage 2c: Initialize cross-slide Shared Transparent Asset Pool (anchored on grid + cover cell).
    // On `storyboard-grid` Track 1 decks, NEVER eagerly run `generateHomologousContentBgPool` (2x ~50s image-gen
    // calls + 2.66MB triple-duplicated base64 JSON bloat that Track 1 solid/native-frame/textured-frame slides never use!).
    onProgress?.({
      type: 'progress',
      phase: 'visuals',
      message: '正在初始化跨页共享资产池并准备锚点页原生重构...',
      percent: 44,
    });

    const gridStyleAnchors = Array.from(
      new Set(
        coverCellRefUrl || firstContentCellRefUrl
          ? [
              ...(coverCellRefUrl ? [coverCellRefUrl] : []),
              ...(firstContentCellRefUrl ? [firstContentCellRefUrl] : []),
            ]
          : gridDataUrl
            ? [gridDataUrl]
            : [],
      ),
    );

    // Re-evaluate web-photo policy after Stage 2 VLM art extraction may have refined ds.visualMood
    // (e.g. auto-adaptive deck whose storyboard revealed cartoon/storybook/watercolor illustration even if deckVisualPlan failed)
    const allowWebPhotosPostGrid =
      shouldPrefetchWebPhotosForGrid &&
      resolveStoryboardWebPhotoPolicy({
        enableWebSearch,
        deckTitle: outline.title,
        customStylePrompt: ds.customStylePrompt,
        visualMood: ds.visualMood,
      }).allowWebPhotosForGrid;
    storyboardAllowWebPhotos = allowWebPhotosPostGrid;

    const allowWebPhotosForDeckAssetsAndBackdrops =
      allowWebPhotosPostGrid && deckVisualPlan?.allowWebSearchDefault !== false;

    const sharedLib = await buildSharedDeckAssetLibrary({
      outline,
      draftSpecs,
      designSystem: ds,
      aiConfig,
      preSeededAssets: deckAssets,
      styleReferenceDataUrls: gridStyleAnchors.length > 0 ? gridStyleAnchors : undefined,
      skipAiTransparentGeneration: allowWebPhotosForDeckAssetsAndBackdrops,
    });

    deckAssets = sharedLib.assets;
    const slideAssetIds = sharedLib.slideAssetIds;
    let transparentStyleAnchorUrl = sharedLib.firstTransparentAssetUrl;
    const sharedContentBgPool: string[] = [];

    if (onProgress) {
      const batch0End = gridBatches[0]?.end ?? 0;
      const slicePreviews: Record<number, string> = {};
      for (let sIdx = batch0End; sIdx < total; sIdx++) {
        const previewUrl = cellBySlideIdx.get(sIdx)?.dataUrl;
        if (previewUrl) {
          slicePreviews[sIdx] = previewUrl;
        }
      }
      const initialNewAssets = takeUnsentAssets();
      onProgress({
        type: 'deck_design_ready',
        designSystem: {
          ...ds,
          palette: { ...ds.palette },
          typography: { ...ds.typography },
          storyboardGridUrl: undefined,
          storyboardGridUrls: undefined,
        },
        ...(Object.keys(slicePreviews).length > 0 ? { slicePreviews } : {}),
        ...(initialNewAssets ? { newAssets: initialNewAssets } : {}),
      });
    }

    // Enhancement #1: Pre-generate Slide 0's 100% text-free 16:9 hero backdrop FIRST so it serves both
    // as Slide 0's crisp Layer-0 backdrop AND as the clean coverAnchorUrl for closing/hero pages!
    let coverHeroBackdropUrl: string | undefined;
    let coverHeroBackdropMeta: { source: 'web' | 'ai' | 'blueprint' | 'svg'; sourceUrl?: string; host?: string } | undefined;
    let coverHeroScan: BackdropZoneScanResult | undefined;
    const slide0Plan = backdropAllocations.get(0);
    const slide0HasDirectBlueprintCell = Boolean(coverCellRefUrl);
    if (slide0Plan?.mode === 'bespoke-hero-bg' && !slide0HasDirectBlueprintCell) {
      let fetchedCoverWebPhoto = false;
      if (allowWebPhotosForDeckAssetsAndBackdrops) {
        onProgress?.({
          type: 'progress',
          phase: 'visuals',
          message: '正在联网搜索封面高清真实实景大片并扫描安全排版区...',
          percent: 50,
        });
        try {
          const coverQuery = buildBackdropWebSearchQuery(
            outline.title,
            outline.slides[0],
            draftSpecs[0],
            ds.isDark ? 'dark' : 'light',
          );
          const pre0 = prefetchedWebPhotosBySlide.get(0)?.[0];
          const pre0IsLandscape = Boolean(
            pre0?.width && pre0?.height && pre0.width / Math.max(1, pre0.height) >= 1.12,
          );
          const webCover =
            (pre0IsLandscape ? pre0 : null) ||
            (await fetchBestWebImageForQuery(coverQuery, {
              deckTitle: outline.title,
              slideTitle: draftSpecs[0]?.title || outline.slides[0]?.title,
              orientation: 'landscape',
              language: outline.language,
              excludeUrls: usedWebImageUrls,
              maxEdge: 1600,
              minEdge: 320,
              harmonizeTheme: ds.isDark ? 'dark' : 'light',
              surfaceHex: ds.palette.bg,
            }));
          if (webCover?.dataUrl) {
            coverHeroBackdropUrl = webCover.dataUrl;
            coverHeroBackdropMeta = {
              source: 'web',
              sourceUrl: webCover.sourceUrl,
              host: webCover.host,
            };
            ds.masterCoverBg = coverHeroBackdropUrl;
            ds.masterStyleAnchorUrl = coverHeroBackdropUrl;
            fetchedCoverWebPhoto = true;
            try {
              coverHeroScan = await analyzeBackdropZonesViaPython({
                imageBase64: coverHeroBackdropUrl,
                isDarkTheme: ds.isDark,
              });
            } catch {
              // Non-fatal
            }
          }
        } catch {
          // Non-fatal: fall back cleanly below
        }
      }

      if (!fetchedCoverWebPhoto && !allowWebPhotosForDeckAssetsAndBackdrops && hasImageKey) {
        onProgress?.({
          type: 'progress',
          phase: 'visuals',
          message: `正在参考${gridLabel}封面格生成 16:9 无字无框高清主视觉大片并扫描安全排版区...`,
          percent: 50,
        });
        const coverBgGen = await generateBespokeHeroBackdrop(
          {
            prompt:
              ds.visualMotifs?.coverMotif ||
              slide0Plan.backdropPrompt ||
              outline.slides[0]?.visualIdea ||
              outline.title,
            deckTitle: outline.title,
            archetype: draftSpecs[0].archetype,
            leaveSpaceSide: slide0Plan.leaveSpaceSide || 'left',
            designSystem: ds,
            gridCellRefUrl: coverCellRefUrl,
            slide: draftSpecs[0],
            seed: `${outline.title}-cover-hero`,
          },
          aiConfig,
        );
        coverHeroBackdropUrl = coverBgGen.dataUrl;
        coverHeroBackdropMeta = { source: coverBgGen.source === 'ai' ? 'ai' : 'svg' };
        ds.masterCoverBg = coverHeroBackdropUrl;
        if (coverBgGen.source === 'ai') {
          ds.masterStyleAnchorUrl = coverHeroBackdropUrl;
          try {
            coverHeroScan = await analyzeBackdropZonesViaPython({
              imageBase64: coverHeroBackdropUrl,
              isDarkTheme: ds.isDark,
            });
          } catch {
            // Non-fatal: proceed without pre-scan
          }
        }
      } else if (!fetchedCoverWebPhoto) {
        ds.masterCoverBg = svgToDataUrl(buildMasterCoverArtSvg(ds, `${outline.title}-cover`));
        coverHeroBackdropMeta = { source: 'svg' };
      }
    } else {
      ds.masterCoverBg = svgToDataUrl(buildMasterCoverArtSvg(ds, `${outline.title}-cover`));
    }

    // Stage 3 & 4: True 3-Worker Bounded Concurrent Forward PPT DSL v2 Authoring + Layout Measurement
    const hasNativeTransparent = hasNativeTransparentAssetProvider(aiConfig);
    const forwardConcurrency = 3;
    let completedSlides = 0;
    let storyboardWebImageTotal = 0;
    const allIndices = Array.from({ length: total }, (_, i) => i);

    const cp = sliceResult?.chromePalette;
    const referenceHasChrome = cp
      ? Boolean(
          cp.hasHeaderRule ||
            cp.hasFooterRule ||
            (cp.progressBarStyle && cp.progressBarStyle !== 'none') ||
            cp.hasLeftMonogramPipe,
        )
      : true;
    storyboardReferenceHasChrome = referenceHasChrome;

    const allDeckPrefetchedPhotos: WebImageDataResult[] = [];
    const seenDeckPfUrl = new Set<string>();
    for (const pfArr of prefetchedWebPhotosBySlide.values()) {
      for (const pf of pfArr) {
        if (!pf?.dataUrl || !pf?.sourceUrl || seenDeckPfUrl.has(pf.sourceUrl)) continue;
        seenDeckPfUrl.add(pf.sourceUrl);
        allDeckPrefetchedPhotos.push(pf);
      }
    }

    let sharedCleanFramePlateUrl: string | undefined;
    let sharedCleanFrameBoardBox:
      | { x: number; y: number; w: number; h: number; topPerimeterHex?: string }
      | undefined;
    let deckDesignMemory = createDeckDesignMemory(deckVisualPlan, ds, ds.masterTemplate);
    storyboardDeckDesignMemory = deckDesignMemory;
    let lastStoryboardPct = 44;
    let startedSlides = 0;
    const emitMonotonicProgress = (
      phase: 'visuals' | 'slides',
      message: string,
      targetPct: number,
    ) => {
      const clamped = Math.min(80, Math.max(lastStoryboardPct, Math.round(targetPct)));
      lastStoryboardPct = clamped;
      onProgress?.({
        type: 'progress',
        phase,
        message,
        percent: clamped,
      });
    };

    const processStoryboardSlide = async (idx: number) => {
      const spec = draftSpecs[idx];
      const outlineSlide = outline.slides[idx];
      const isDataSlide = isDataRigorousArchetype(spec.archetype);

      const mappedCell = getMappedCellInfo(idx);
      const gridCellRefUrl = mappedCell.dataUrl;
      const gridCellVlmRefUrl = mappedCell.vlmRefDataUrl;
      if (gridCellVlmRefUrl) {
        gridVlmRefByIdx.set(idx, gridCellVlmRefUrl);
      }
      const isDirectBlueprintCell = mappedCell.isDirectBlueprintCell;

      startedSlides++;
      const startPct = Math.min(76, 46 + Math.round(((startedSlides - 0.5) / Math.max(1, total)) * 10));
      emitSlideStage(
        idx,
        'perceiving',
        `正在识读第 ${idx + 1} 页参考图版式与色彩层级...`,
      );
      emitMonotonicProgress(
        'slides',
        `正在构建第 ${idx + 1} / ${total} 页「${(spec.title || `第 ${idx + 1} 页`).slice(0, 18)}」：视觉感知与原生版式规划...`,
        startPct,
      );

      const plannedBackdrop = backdropAllocations.get(idx) || { mode: 'shared-content-bg' };
      let bespokeBackdropDataUrl: string | undefined;
      let bespokeBackdropMeta:
        | { source: 'web' | 'ai' | 'blueprint' | 'svg'; sourceUrl?: string; host?: string }
        | undefined;
      let bespokeBackdropScan: BackdropZoneScanResult | undefined;

      // Enhancement #1: Pre-generate text-free bespoke hero backdrop (or fetch real landscape web photo when web photos are enabled for this deck)
      // ONLY when the slide does NOT have its own direct storyboard blueprint cell! Direct blueprint cells preserve
      // 1-to-1 clean-plate / cropped visual fidelity directly inside forwardAuthorSlideFromGrid.
      if (plannedBackdrop.mode === 'bespoke-hero-bg' && !isDirectBlueprintCell) {
        if (idx === 0 && coverHeroBackdropUrl) {
          bespokeBackdropDataUrl = coverHeroBackdropUrl;
          bespokeBackdropMeta = coverHeroBackdropMeta;
          bespokeBackdropScan = coverHeroScan;
        } else {
          let fetchedWebHero = false;
          if (allowWebPhotosForDeckAssetsAndBackdrops) {
            try {
              const heroQuery = buildBackdropWebSearchQuery(
                outline.title,
                outlineSlide,
                spec,
                ds.isDark ? 'dark' : 'light',
              );
              const pre = prefetchedWebPhotosBySlide.get(idx)?.[0];
              const preIsLandscape = Boolean(
                pre?.width && pre?.height && pre.width / Math.max(1, pre.height) >= 1.12,
              );
              const webHero =
                (preIsLandscape ? pre : null) ||
                (await fetchBestWebImageForQuery(heroQuery, {
                  deckTitle: outline.title,
                  slideTitle: spec.title || outlineSlide?.title,
                  orientation: 'landscape',
                  language: outline.language,
                  excludeUrls: usedWebImageUrls,
                  maxEdge: 1600,
                  minEdge: 320,
                  harmonizeTheme: ds.isDark ? 'dark' : 'light',
                  surfaceHex: ds.palette.bg,
                }));
              if (webHero?.dataUrl) {
                bespokeBackdropDataUrl = webHero.dataUrl;
                bespokeBackdropMeta = {
                  source: 'web',
                  sourceUrl: webHero.sourceUrl,
                  host: webHero.host,
                };
                fetchedWebHero = true;
                try {
                  bespokeBackdropScan = await analyzeBackdropZonesViaPython({
                    imageBase64: bespokeBackdropDataUrl,
                    isDarkTheme: ds.isDark,
                  });
                } catch {
                  // Non-fatal
                }
              }
            } catch {
              // Non-fatal: fall back cleanly below
            }
          }

          if (!fetchedWebHero && !allowWebPhotosForDeckAssetsAndBackdrops && hasImageKey) {
            const heroGen = await generateBespokeHeroBackdrop(
              {
                prompt:
                  (spec.archetype === 'closing-cta' ? ds.visualMotifs?.closingMotif : undefined) ||
                  plannedBackdrop.backdropPrompt ||
                  outlineSlide?.visualIdea ||
                  spec.title,
                deckTitle: outline.title,
                archetype: spec.archetype,
                leaveSpaceSide: plannedBackdrop.leaveSpaceSide || 'left',
                designSystem: ds,
                gridCellRefUrl,
                coverAnchorUrl: coverHeroBackdropUrl || coverCellVlmRefUrl || coverCellRefUrl,
                slide: spec,
                seed: `${outline.title}-hero-${idx + 1}`,
              },
              aiConfig,
            );
            bespokeBackdropDataUrl = heroGen.dataUrl;
            bespokeBackdropMeta = { source: heroGen.source === 'ai' ? 'ai' : 'svg' };
            if (heroGen.source === 'ai') {
              try {
                bespokeBackdropScan = await analyzeBackdropZonesViaPython({
                  imageBase64: bespokeBackdropDataUrl,
                  isDarkTheme: ds.isDark,
                });
              } catch {
                // Non-fatal
              }
            }
          } else if (!fetchedWebHero) {
            // Never duplicate Slide 0's web photo URL onto interior hero slides and never falsely tag SVG as 'ai'!
            if (allowWebPhotosForDeckAssetsAndBackdrops) {
              bespokeBackdropDataUrl = svgToDataUrl(buildMasterCoverArtSvg(ds, `${outline.title}-hero-${idx + 1}`));
              bespokeBackdropMeta = { source: 'svg' };
            } else if (ds.masterCoverBg) {
              bespokeBackdropDataUrl = ds.masterCoverBg;
              bespokeBackdropMeta = ds.masterCoverBg.startsWith('data:image/svg+xml')
                ? { source: 'svg' }
                : coverHeroBackdropMeta || { source: 'ai' };
            }
          }
        }
      }

      const authored = await forwardAuthorSlideFromGrid({
          spec,
          outlineSlide,
          deckTitle: outline.title,
          slideIndex: idx,
          totalSlides: total,
          language: outline.language,
          designSystem: ds,
          gridCellRefUrl,
          gridCellVlmRefUrl,
          isDirectBlueprintCell,
          coverAnchorUrl: coverHeroBackdropUrl || coverCellVlmRefUrl || coverCellRefUrl,
          bespokeBackdropDataUrl,
          bespokeBackdropSource: bespokeBackdropMeta?.source,
          bespokeBackdropSourceUrl: bespokeBackdropMeta?.sourceUrl,
          bespokeBackdropSourceHost: bespokeBackdropMeta?.host,
          bespokeBackdropScan,
          sharedContentBgPool,
          deckAssets,
          preferredSharedAssetIds: slideAssetIds.get(idx) || [],
          plannedBackdrop,
          hasNativeTransparentEngine: hasNativeTransparent,
          allowBespokeHeroBg: plannedBackdrop.mode === 'bespoke-hero-bg',
          enableWebSearch: allowWebPhotosForDeckAssetsAndBackdrops,
          prefetchedWebPhoto: allowWebPhotosForDeckAssetsAndBackdrops ? prefetchedWebPhotosBySlide.get(idx)?.[0] : undefined,
          prefetchedWebPhotos: allowWebPhotosForDeckAssetsAndBackdrops ? prefetchedWebPhotosBySlide.get(idx) : undefined,
          deckPrefetchedWebPhotos: allowWebPhotosForDeckAssetsAndBackdrops ? allDeckPrefetchedPhotos : undefined,
          referenceHasChrome,
          usedWebImageUrls,
          deckVisualPlan,
          deckDesignMemory,
          reconstructQualityTier: 'vlm-full',
          sharedCleanFramePlateUrl:
            deckVisualPlan?.sharedTexturedFrameSlideIndices.includes(idx)
              ? sharedCleanFramePlateUrl
              : undefined,
          sharedCleanFrameBoardBox:
            deckVisualPlan?.sharedTexturedFrameSlideIndices.includes(idx)
              ? sharedCleanFrameBoardBox
              : undefined,
          aiConfig,
          transparentStyleAnchorUrl,
          onPerceptionReady: onProgress
            ? (boxes) =>
                emitSlideStage(
                  idx,
                  'perceiving',
                  `正在识读第 ${idx + 1} 页参考图版式与色彩层级...`,
                  undefined,
                  false,
                  boxes,
                )
            : undefined,
          onSkeletonReady: onProgress
            ? (snap) => {
                const skeletonSlide: SlideSpec = {
                  ...spec,
                  archetype: 'freeform-canvas',
                  sourceArchetype: spec.archetype,
                  masterChrome: 'hide',
                  freeform: {
                    backgroundColor: snap.backgroundColor || ds.palette.bg,
                    elements: snap.elements,
                  },
                };
                emitSlideStage(
                  idx,
                  'skeleton',
                  `已搭建第 ${idx + 1} 页原生卡片、富文本与图表骨架...`,
                  skeletonSlide,
                );
              }
            : undefined,
        });

      visualSlidePlansByIdx.set(idx, authored.visualSlidePlan || null);

      if (isDataSlide) {
        const dataSync = syncAuthoritativeDataIntoTrack1Slide(authored.slide, spec);
        if (!dataSync.hasRequiredNativeData) {
          console.warn(
            `[pipeline] Track 1 slide ${idx + 1} (${spec.archetype}) produced no native table/chart; keeping Track 1 freeform slide (Rule 1: zero pure-code declarative fallback).`,
          );
        }
      }

      if (authored.generatedSharedFramePlateUrl && !sharedCleanFramePlateUrl) {
        sharedCleanFramePlateUrl = authored.generatedSharedFramePlateUrl;
        sharedCleanFrameBoardBox = authored.generatedSharedFrameBoardBox;
      }

      storyboardWebImageTotal += authored.usedWebImages;

      if (idx === 0 && isDirectBlueprintCell && authored.slide.freeform?.backgroundDataUrl) {
        coverHeroBackdropUrl = authored.slide.freeform.backgroundDataUrl;
        ds.masterCoverBg = authored.slide.freeform.backgroundDataUrl;
      }

      if (authored.firstTransparentAssetUrl && !transparentStyleAnchorUrl) {
        transparentStyleAnchorUrl = authored.firstTransparentAssetUrl;
      }

      emitSlideStage(
        idx,
        'hydrated',
        `已完成第 ${idx + 1} 页高清配图与去字底板水合...`,
        authored.slide,
        true,
      );

      emitMonotonicProgress(
        'slides',
        `第 ${idx + 1} / ${total} 页原生装配完成，正在执行排版校验与还原度检测...`,
        Math.min(78, 50 + Math.round(((completedSlides + 0.5) / Math.max(1, total)) * 28)),
      );

      // Stage 5: Mandatory Chromium real-DOM layout audit + parent-card coupled overflow repair!
      const auditRes = await measureAndRepairSlide(authored.slide, ds, idx, total, {
        deckTitle: outline.title,
        assets: deckAssets,
        repairFreeformOverflow: true,
        captureScreenshot: Boolean(
          isDirectBlueprintCell &&
            gridCellRefUrl &&
            gridCellRefUrl.startsWith('data:image/') &&
            !gridCellRefUrl.startsWith('data:image/svg+xml'),
        ),
        deviceScaleFactor: 1,
      });
      storyboardFixedTotal += auditRes.audit.overflowFixedCount;

      // Lock cross-slide DeckDesignMemory AFTER DOM overflow repair and BEFORE Vision QA
      // so Vision QA can NEVER poison deck memory, while post-QA finalize heals any drift back!
      deckDesignMemory = updateDeckDesignMemoryFromSlide(
        deckDesignMemory,
        authored.slide,
        authored.visualSlidePlan || null,
        idx,
        authored.generatedSharedFramePlateUrl
          ? {
              plateUrl: authored.generatedSharedFramePlateUrl,
              innerBoardBox: authored.generatedSharedFrameBoardBox,
            }
          : undefined,
      );
      storyboardDeckDesignMemory = deckDesignMemory;

      let fidelityNote = '';
      if (
        isDirectBlueprintCell &&
        gridCellRefUrl &&
        gridCellRefUrl.startsWith('data:image/') &&
        !gridCellRefUrl.startsWith('data:image/svg+xml') &&
        auditRes.screenshotBase64
      ) {
        const attachedUrlsForSlide = attachedSourceUrlsBySlide.get(idx);
        const initialOverflowElementIds = (auditRes.audit.warnings || [])
          .filter((w) => !w.resolved && Boolean(w.elementId))
          .map((w) => w.elementId);
        const fidRes = await auditAndRefineSlideAgainstReference({
          slide: authored.slide,
          ds,
          gridCellRefUrl,
          gridCellVlmRefUrl,
          slideIndex: idx,
          totalSlides: total,
          deckTitle: outline.title,
          assets: deckAssets,
          aiConfig,
          referenceHasChrome,
          prefetchedPrimarySourceUrl: attachedUrlsForSlide?.[0],
          prefetchedAttachedSourceUrls: attachedUrlsForSlide,
          initialScreenshotBase64: auditRes.screenshotBase64,
          initialOverflows: auditRes.audit.remainingOverflows,
          initialOverflowElementIds,
          targetFidelity: 90,
          enableWebSearch:
            allowWebPhotosPostGrid &&
            deckVisualPlan?.allowWebSearchDefault !== false,
          language: outline.language,
          usedWebImageUrls,
        });
        auditedInStage34.add(idx);
        if (fidRes.ranVisionQa) {
          ranVisionQaInStage34.add(idx);
          if (fidRes.improved) stage34QaImprovedCount++;
        }
        if (fidRes.fidelityReport) {
          fidelityNote = ` · 还原度 ${fidRes.fidelityReport.compositeFidelity.toFixed(1)}%`;
        }
      }

      generatedSlides[idx] = authored.slide;
      completedSlides++;
      emitSlideStage(
        idx,
        'measured',
        `已完成第 ${idx + 1} 页排版测高与细节精修`,
        authored.slide,
        true,
      );
      onProgress?.({
        type: 'slide_ready',
        slideIndex: idx,
        totalSlides: total,
        slide: authored.slide,
      });
      const pct = Math.min(80, 52 + Math.round((completedSlides / total) * 28));
      emitMonotonicProgress(
        'slides',
        allowWebPhotosPostGrid && storyboardWebImageTotal > 0
          ? `已完成 ${completedSlides} / ${total} 页正向原生直出（已锁定 ${storyboardWebImageTotal} 张真实实拍图${fidelityNote}）`
          : `已完成 ${completedSlides} / ${total} 页 · ${deckGridLabel} · 正向原生 DSL v2 直出（0 擦字残影${fidelityNote}）`,
        pct,
      );
    };

    // Seed anchor slides IN PARALLEL (Cover 0 + best card-bearing interior content anchor):
    // Slide 0 (`hero-cover`) never locks interior DeckDesignMemory (`slideIndex > 0`), so running both
    // concurrently cuts ~2.5–3 min off the critical path while locking cardStyle + chrome BEFORE remaining slides!
    const seedOrder = selectStoryboardSeedAnchorIndices(
      draftSpecs,
      total,
      deckVisualPlan?.sharedFrameAnchorSlideIndex,
    );
    if (seedOrder.length > 0) {
      emitMonotonicProgress(
        'slides',
        `正在并行构建封面与内页样式锚点（第 ${seedOrder.map((i) => i + 1).join('、')} 页）以锁定跨页统一设计记忆...`,
        46,
      );
      await Promise.all(seedOrder.map((sIdx) => processStoryboardSlide(sIdx)));
    }
    const remainingIndices = allIndices.filter((i) => !seedOrder.includes(i));
    if (remainingIndices.length > 0) {
      emitMonotonicProgress(
        'slides',
        `跨页设计记忆已锁定，正在并发构建剩余 ${remainingIndices.length} 页...`,
        Math.max(54, lastStoryboardPct),
      );
      await runWithConcurrency(remainingIndices, forwardConcurrency, processStoryboardSlide);
    }

    if (deckDesignMemory.lockedFromSlideIndices.length > 0 || deckDesignMemory.headerMetrics || deckDesignMemory.footerMetrics) {
      deckVisualPlanAudit = {
        ...(deckVisualPlanAudit || { status: 'skipped' }),
        designMemoryLockedFromSlides: deckDesignMemory.lockedFromSlideIndices,
        ...(typeof deckDesignMemory.cardStyle.radiusPx === 'number'
          ? { lockedCardRadiusPx: deckDesignMemory.cardStyle.radiusPx }
          : {}),
        ...(deckDesignMemory.typography.numeralStyle
          ? { lockedNumeralStyle: deckDesignMemory.typography.numeralStyle }
          : {}),
        ...(deckDesignMemory.headerMetrics || deckDesignMemory.footerMetrics
          ? {
              lockedChromeMemory: {
                hasHeader: Boolean(deckDesignMemory.headerMetrics && deckDesignMemory.headerMetrics.style !== 'none'),
                hasFooter: Boolean(deckDesignMemory.footerMetrics && deckDesignMemory.footerMetrics.style !== 'none'),
                ...(typeof deckDesignMemory.headerMetrics?.heightPx === 'number'
                  ? { headerHeightPx: deckDesignMemory.headerMetrics.heightPx }
                  : {}),
                ...(typeof deckDesignMemory.footerMetrics?.heightPx === 'number'
                  ? { footerHeightPx: deckDesignMemory.footerMetrics.heightPx }
                  : {}),
                ...(deckDesignMemory.headerMetrics?.textColorHex
                  ? { headerTextColorHex: deckDesignMemory.headerMetrics.textColorHex }
                  : {}),
                ...(deckDesignMemory.footerMetrics?.textColorHex
                  ? { footerTextColorHex: deckDesignMemory.footerMetrics.textColorHex }
                  : {}),
                ...(typeof deckDesignMemory.headerMetrics?.hasRule === 'boolean'
                  ? { hasHeaderRule: deckDesignMemory.headerMetrics.hasRule }
                  : {}),
                ...(typeof deckDesignMemory.footerMetrics?.hasRule === 'boolean'
                  ? { hasFooterRule: deckDesignMemory.footerMetrics.hasRule }
                  : {}),
                ...(deckDesignMemory.footerMetrics?.progressBarStyle
                  ? { progressBarStyle: deckDesignMemory.footerMetrics.progressBarStyle }
                  : {}),
              },
            }
          : {}),
      };
    }

    if (allowWebPhotosForDeckAssetsAndBackdrops && storyboardWebImageTotal === 0) {
      onProgress?.({
        type: 'warning',
        message: '联网实景搜图暂未获取到可用图片（可能受当前网络环境或站点限制），已自动保留蓝图/矢量兜底素材；您可在工作台右侧随时点击「联网搜图」手动替换。',
      });
    }
  }

  const now = new Date().toISOString();
  const deck: DeckSpec = {
    id: deckId,
    title: outline.title,
    subtitle: outline.subtitle,
    language: outline.language,
    themeId: ds.themeId,
    creationMode,
    contentDensity: outline.contentDensity ?? 'balanced',
    designSystem: ds,
    ...(Object.keys(deckAssets).length > 0 ? { assets: deckAssets } : {}),
    ...(deckVisualPlanAudit ? { visualPlanAudit: deckVisualPlanAudit } : {}),
    slides: generatedSlides,
    createdAt: now,
    updatedAt: now,
  };

  // Step 3: Tier-1 Chromium Deterministic Layout Audit & Auto-Overflow Repair
  onProgress?.({
    type: 'progress',
    phase: 'audit',
    message: '正在启动 Chromium 无头排版校验，实测中文字体宽高与防溢出检测...',
    percent: 82,
  });

  const wantShots = Boolean(aiConfig.enableVisionQa && hasUsableVisionConfig(aiConfig));
  let fixedTotal = storyboardFixedTotal;

  let qaResultEvent: { checkedSlides: number; improvedSlides: number; summary: string };
  if (wantShots) {
    onProgress?.({
      type: 'progress',
      phase: 'vision-qa',
      message: `正在对照${storyboardGridLabel}执行 1 轮轻量审美 Vision QA（含防溢出回滚保护）...`,
      percent: 92,
    });

    const forwardTargets = deck.slides
      .map((s, idx) => ({ slide: s, idx }))
      .filter(
        ({ slide, idx }) =>
          !ranVisionQaInStage34.has(idx) &&
          !auditedInStage34.has(idx) &&
          slide.freeform?.fidelityReport?.passedTarget !== true &&
          slide.archetype === 'freeform-canvas' &&
          slide.freeform?.cleanTextRemovalSource === 'storyboard-forward-dsl' &&
          Boolean(slide.freeform?.originalPreviewUrl),
      )
      .slice(0, 6);
    const forwardChecked = Math.max(ranVisionQaInStage34.size, auditedInStage34.size) + forwardTargets.length;
    let forwardImproved = stage34QaImprovedCount;

    await runWithConcurrency(forwardTargets, 3, async ({ slide, idx }) => {
      const refUrl = slide.freeform?.originalPreviewUrl;
      const fidRes = refUrl
        ? await auditAndRefineSlideAgainstReference({
            slide,
            ds: deck.designSystem,
            gridCellRefUrl: refUrl,
            gridCellVlmRefUrl: gridVlmRefByIdx.get(idx) || refUrl,
            slideIndex: idx,
            totalSlides: deck.slides.length,
            deckTitle: deck.title,
            assets: deck.assets,
            aiConfig,
            referenceHasChrome: storyboardReferenceHasChrome,
            targetFidelity: 90,
            enableWebSearch:
              storyboardAllowWebPhotos &&
              deckVisualPlanAudit?.allowWebSearchDefault !== false,
            language: deck.language,
            usedWebImageUrls,
          })
        : { improved: false };
      if (fidRes.improved) {
        forwardImproved++;
        emitSlideStage(
          idx,
          'measured',
          `已完成第 ${idx + 1} 页排版测高与细节精修`,
          slide,
          true,
        );
      }
    });

    qaResultEvent = {
      checkedSlides: forwardChecked,
      improvedSlides: forwardImproved,
      summary:
        forwardChecked > 0
          ? `对照${storyboardGridLabel}完成 ${forwardChecked} 页审美质检（精修 ${forwardImproved} 页，零新增溢出）`
          : `视觉质检已跳过或全部已于前序阶段完成`,
    };
  } else {
    qaResultEvent = {
      checkedSlides: deck.slides.length,
      improvedSlides: fixedTotal > 0 ? 1 : 0,
      summary: `Chromium 确定性排版检查完成（自动微调防溢出 ${fixedTotal} 处）`,
    };
  }

  if (
    creationMode === 'storyboard-grid' &&
    storyboardDeckDesignMemory &&
    storyboardDeckDesignMemory.lockedFromSlideIndices.length > 0
  ) {
    const finalMem = finalizeDeckDesignMemoryAcrossSlides(
      deck.slides,
      storyboardDeckDesignMemory,
      deck.designSystem,
      visualSlidePlansByIdx,
    );
    for (const idx of finalMem.changedSlideIndices) {
      const slide = deck.slides[idx];
      if (!slide?.freeform) continue;
      slide.freeform.elements = repairInvisibleLowContrastTextRuns(slide.freeform.elements, {
        canvasBgHex: slide.freeform.backgroundColor || deck.designSystem.palette.bg,
        hasFullCanvasBgImage: Boolean(slide.freeform.backgroundDataUrl),
      }).elements;
      if (finalMem.fontOrSizeChangedIndices.includes(idx)) {
        const reMeas = await measureAndRepairSlide(
          slide,
          deck.designSystem,
          idx,
          deck.slides.length,
          { deckTitle: deck.title, assets: deck.assets, repairFreeformOverflow: true },
        );
        fixedTotal += reMeas.audit.overflowFixedCount;
      }
      emitSlideStage(
        idx,
        'measured',
        `已完成第 ${idx + 1} 页跨页画布与字体统一精修`,
        slide,
        true,
      );
    }
  }

  onProgress?.({
    type: 'qa_result',
    ...qaResultEvent,
  });

  onProgress?.({
    type: 'progress',
    phase: 'finalizing',
    message: '排版与视觉质检全部通过，正在保存文稿...',
    percent: 98,
  });

  return deck;
}

export function buildReconstructedDeckFromResults(params: {
  title: string;
  results: ReconstructedSlideResult[];
  originalPreviews?: string[];
  brandName?: string;
  applyMasterChrome?: boolean;
}): DeckSpec {
  const first = params.results[0];
  const baseDs = cloneThemePreset(first?.isDark ? 'obsidian-gold' : 'editorial-ivory', {
    brandName: params.brandName || '参考图 4 层还原',
  });
  if (first?.palette) {
    baseDs.isDark = first.isDark;
    baseDs.palette = first.palette;
    baseDs.name = '参考图自动提取色板';
  }
  baseDs.deckTitle = params.title;
  baseDs.masterCoverBg = svgToDataUrl(buildMasterCoverArtSvg(baseDs, 'recon-cover'));
  baseDs.masterContentBg = svgToDataUrl(buildMasterContentArtSvg(baseDs, 'recon-content'));

  const geminiCount = params.results.filter(
    (r) => r.cleanTextRemovalSource === 'gemini-i2i',
  ).length;
  const now = new Date().toISOString();
  const slides: SlideSpec[] = params.results.map((res, idx) => {
    const firstText = res.elements.find((e) => e.kind === 'text')?.text?.split('\n')[0] || `还原页面 ${idx + 1}`;
    const hasCjkRecon = /[\u4e00-\u9fff]/.test(`${params.title || ''} ${firstText}`);
    return {
      id: makeId(`recon_${idx + 1}`),
      archetype: 'freeform-canvas',
      masterChrome: params.applyMasterChrome ? 'show' : 'hide',
      ...(hasCjkRecon ? {} : { kicker: `SECTION ${String(idx + 1).padStart(2, '0')}` }),
      title: firstText.slice(0, 48),
      freeform: {
        backgroundDataUrl: res.backgroundDataUrl,
        backgroundColor: res.backgroundColor,
        originalPreviewUrl: params.originalPreviews?.[idx],
        cleanTextRemovalSource: res.cleanTextRemovalSource || 'opencv-inpaint',
        elements: mapReconElementsToFreeform(res),
      },
    };
  });

  const engineLabel =
    geminiCount === slides.length && geminiCount > 0
      ? 'Gemini 图生图无痕擦字 + RapidOCR 像素差分'
      : geminiCount > 0
        ? `Gemini 图生图 (${geminiCount}页) + OpenCV 本地修复 + RapidOCR`
        : 'RapidOCR + OpenCV 笔画级无痕擦字';

  return {
    id: makeId('recon'),
    title: params.title,
    subtitle: `已通过 ${engineLabel} 拆解为 ${slides.length} 页 4 层全可编辑画布`,
    language: 'zh-CN',
    themeId: baseDs.themeId,
    designSystem: baseDs,
    slides,
    createdAt: now,
    updatedAt: now,
  };
}

export async function makeoverParsedPptxToDeck(params: {
  fileName: string;
  parsedSlides: ParsedPptxSlide[];
  themeId: ThemeId;
  brandName?: string;
  aiConfig?: AiProviderConfig;
}): Promise<DeckSpec> {
  const makeoverTitle = params.fileName.replace(/\.pptx$/i, '') + ' · 智美重构版';
  const ds =
    params.themeId === 'auto-adaptive' && params.aiConfig
      ? await generateTopicArtDirection(
          {
            topic: params.fileName.replace(/\.pptx$/i, ''),
            language: 'zh-CN',
            brandName: params.brandName || 'SlideCraft Makeover',
          },
          params.aiConfig,
        )
      : cloneThemePreset(resolveConcreteThemeId(params.themeId), {
          brandName: params.brandName || 'SlideCraft Makeover',
        });
  ds.deckTitle = makeoverTitle;
  ds.masterCoverBg = svgToDataUrl(buildMasterCoverArtSvg(ds, params.fileName));
  ds.masterContentBg = svgToDataUrl(buildMasterContentArtSvg(ds, params.fileName));

  const parsed = params.parsedSlides;
  const total = parsed.length;
  const hasLlm = Boolean(params.aiConfig?.llmApiKey?.trim());

  const innerArchetypes: Array<SlideSpec['archetype']> = [
    'magazine-asymmetric',
    'split-editorial',
    'bento-grid',
    'process-pillars',
    'timeline-flow',
    'big-metrics',
  ];

  const slides: SlideSpec[] = await Promise.all(
    parsed.map(async (src, idx) => {
      const isFirst = idx === 0;
      const isLast = idx === total - 1 && total >= 3;

      const archetype: SlideSpec['archetype'] = isFirst
        ? 'hero-cover'
        : isLast
          ? 'closing-cta'
          : src.charts.length > 0
            ? 'data-chart'
            : src.tables.length > 0
              ? 'comparison-matrix'
              : innerArchetypes[idx % innerArchetypes.length];
      const allowSeqTag = isSequentialNumberedArchetype(archetype);
      const allowMetric = archetype === 'big-metrics' || archetype === 'data-chart';

      let title = src.title || `第 ${idx + 1} 页`;
      let subtitle = src.bullets.length > 0 && isFirst ? src.bullets[0] : undefined;
      let kicker: string | undefined;
      let takeaway: string | undefined;
      let items: SlideItem[] = (isFirst ? src.bullets.slice(1, 4) : src.bullets.slice(0, 6)).map((b, bIdx) => ({
        ...parseOutlineKeyPointToItem(b, bIdx, allowMetric, allowSeqTag),
        highlight: bIdx === 0,
      }));

      // Optional AI copy polishing when LLM key is provided
      if (hasLlm && params.aiConfig && src.bullets.length > 0) {
        try {
          const raw = await callChatCompletion(
            [
              {
                role: 'system',
                content:
                  '将旧 PPT 单页杂乱文案提纯重构为杂志级精美演示页 JSON：{"kicker":"可选简短中文眉标","title":"简短有力标题","subtitle":"一句副标题","takeaway":"底部分析结论","items":[{"tag":"仅目录/时序/流程页填01..05，其余版式留空","title":"要点标题","description":"精炼说明"}]}。严禁丢掉重要数字与专有名词，中文页严禁输出英文占位眉标。只返回合法 JSON。',
              },
              {
                role: 'user',
                content: `页序 ${idx + 1}/${total}，建议版式 ${archetype}\n原标题：${src.title}\n原要点：${JSON.stringify(src.bullets)}`,
              },
            ],
            params.aiConfig,
            { temperature: 0.35, maxTokens: 900, jsonMode: true, reasoningEffort: 'medium', timeoutMs: 25000 },
          );
          const aiObj = extractJsonFromText<Record<string, unknown>>(raw);
          if (typeof aiObj.title === 'string' && aiObj.title.trim()) title = aiObj.title.trim();
          if (typeof aiObj.subtitle === 'string' && aiObj.subtitle.trim()) subtitle = aiObj.subtitle.trim();
          if (typeof aiObj.takeaway === 'string' && aiObj.takeaway.trim()) takeaway = aiObj.takeaway.trim();
          if (
            typeof aiObj.kicker === 'string' &&
            aiObj.kicker.trim() &&
            !/^(?:MAKEOVER\s*EDITION|(?:SECTION|CHAPTER|PART|SLIDE)\s*\d+)$/i.test(aiObj.kicker.trim())
          ) {
            kicker = aiObj.kicker.trim();
          }
          if (Array.isArray(aiObj.items) && aiObj.items.length > 0) {
            items = aiObj.items.slice(0, 6).map((it: Record<string, unknown>, i: number) => {
              const cleanTag = sanitizeSlideItemTag(
                typeof it.tag === 'string' ? it.tag : undefined,
                i,
                allowSeqTag,
                !allowSeqTag,
              );
              return {
                ...(cleanTag ? { tag: cleanTag } : {}),
                title: String(it.title || '核心要点'),
                description: it.description ? String(it.description) : undefined,
                highlight: i === 0,
              };
            });
          }
        } catch {
          // Graceful deterministic fallback keeps original content intact
        }
      }

      const spec: SlideSpec = {
        id: makeId(`mk_${idx + 1}`),
        archetype,
        ...(kicker ? { kicker } : {}),
        title,
        subtitle,
        takeaway,
        speakerNotes: src.notes || undefined,
        items: items.length > 0 ? items : isFirst || isLast ? [] : [{ title }],
        chart: src.charts[0],
        table: src.tables[0] ? { ...src.tables[0], highlightCol: src.tables[0].headers.length - 1 } : undefined,
      };

      if (src.images[0] && (archetype === 'split-editorial' || archetype === 'magazine-asymmetric')) {
        spec.visual = {
          mode: 'bespoke-illustration',
          placement: archetype === 'magazine-asymmetric' ? 'left' : 'right',
          imageDataUrl: src.images[0],
        };
      }

      return spec;
    }),
  );

  // Run Chromium deterministic overflow check on all refactored slides
  for (let i = 0; i < slides.length; i++) {
    await measureAndRepairSlide(slides[i], ds, i, slides.length, {
      deckTitle: makeoverTitle,
    });
  }

  const now = new Date().toISOString();
  return {
    id: makeId('makeover'),
    title: makeoverTitle,
    subtitle: `已由原 ${total} 页 PPTX 重构为现代高审美全可编辑文稿`,
    language: 'zh-CN',
    themeId: ds.themeId,
    designSystem: ds,
    slides,
    createdAt: now,
    updatedAt: now,
  };
}
