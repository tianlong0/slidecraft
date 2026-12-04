import { z } from 'zod';
import { hasUsableVisionConfig, type AiProviderConfig } from '@/lib/ai/config';
import { callChatCompletion, extractJsonFromText } from '@/lib/ai/llm-provider';
import {
  buildPhotoContactSheetViaPython,
  type RawSlidePerceptionResult,
} from '@/lib/python/bridge';
import type { DesignSystem, FreeformElement, SlideSpec } from '@/lib/schema/slide-spec';

export const VisualStyleCategorySchema = z.enum([
  'editorial-photo',
  'corporate-clean',
  'stylized-illustration',
  'game-ui-textured',
  'ornate-framed',
  'dark-keynote',
]);
export type VisualStyleCategory = z.infer<typeof VisualStyleCategorySchema>;

const STANDALONE_KPI_NUMERAL_RE =
  /^[#￥$¥€+\-–−]?\d+(?:,\d{3})*(?:\.\d+)?(?:\s*[%‰]?\s*[-–~～]\s*[+\-–−]?\d+(?:,\d{3})*(?:\.\d+)?)?\s*(?:Wh\/kg|kWh|MWh|GHz|MHz|fps|kg|km|ms|GB|TB|MB|KB|kW|MW|GW|m[²³]|[%‰㎡]|分钟|小时|万元|亿元|倍|秒|天|年|万|亿|千|百|元|[kKmMbBxX×])?[+.]?$/iu;

/** Recognizes standalone index & KPI numerals (signed/decimal/CJK & SI units, excluding page counters like "02 / 03"). */
export function isStandaloneKpiNumeralText(raw?: string): boolean {
  const t = (raw || '').trim();
  if (t.length < 1 || t.length > 16) return false;
  return STANDALONE_KPI_NUMERAL_RE.test(t);
}

/** Returns true when >= `minContainmentRatio` (default 65%) of `box`'s area lies inside any native table bbox. */
export function isBoxContainedInNativeTables(
  box: { x: number; y: number; w: number; h: number } | undefined,
  tableBoxes: ReadonlyArray<{ x: number; y: number; w: number; h: number }>,
  minContainmentRatio = 0.65,
): boolean {
  if (!box || box.w <= 0 || box.h <= 0 || tableBoxes.length === 0) return false;
  const area = Math.max(1, box.w * box.h);
  for (const tbl of tableBoxes) {
    if (!tbl || tbl.w <= 0 || tbl.h <= 0) continue;
    const ix = Math.max(0, Math.min(box.x + box.w, tbl.x + tbl.w) - Math.max(box.x, tbl.x));
    const iy = Math.max(0, Math.min(box.y + box.h, tbl.y + tbl.h) - Math.max(box.y, tbl.y));
    if ((ix * iy) / area >= minContainmentRatio) return true;
  }
  return false;
}

export const SlideAssetStrategySchema = z.enum([
  'zero-i2i-native',
  'web-photo-hybrid',
  'i2i-asset-sheet',
  'clean-plate-plus-sprites',
]);
export type SlideAssetStrategy = z.infer<typeof SlideAssetStrategySchema>;

const optNullish = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === null || v === undefined ? undefined : v), schema.optional().catch(undefined));

const optString = z
  .unknown()
  .optional()
  .transform((v): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v : undefined));

const optBool = z
  .unknown()
  .optional()
  .transform((v): boolean | undefined => (typeof v === 'boolean' ? v : undefined));

const clampedOptNum = (min: number, max: number) =>
  z
    .unknown()
    .optional()
    .transform((v): number | undefined => {
      if (v === null || v === undefined || v === '') return undefined;
      const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
      if (!Number.isFinite(n)) return undefined;
      return Math.max(min, Math.min(max, n));
    });

const clampedOptInt = (min: number, max: number) =>
  z
    .unknown()
    .optional()
    .transform((v): number | undefined => {
      if (v === null || v === undefined || v === '') return undefined;
      const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
      if (!Number.isFinite(n)) return undefined;
      return Math.max(min, Math.min(max, Math.round(n)));
    });

const optEnum = <const T extends readonly [string, ...string[]]>(values: T) =>
  z
    .unknown()
    .optional()
    .transform((v): T[number] | undefined =>
      typeof v === 'string' && values.includes(v) ? (v as T[number]) : undefined,
    );

const forgivingArray = <T extends z.ZodTypeAny>(itemSchema: T) =>
  z.unknown().transform((v): Array<z.infer<T>> => {
    if (!Array.isArray(v)) return [];
    const out: Array<z.infer<T>> = [];
    for (const item of v) {
      const parsed = itemSchema.safeParse(item);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  });

const forgivingOptArray = <T extends z.ZodTypeAny>(itemSchema: T) =>
  z
    .unknown()
    .optional()
    .transform((v): Array<z.infer<T>> | undefined => {
      if (!Array.isArray(v)) return undefined;
      const out: Array<z.infer<T>> = [];
      for (const item of v) {
        const parsed = itemSchema.safeParse(item);
        if (parsed.success) out.push(parsed.data);
      }
      return out;
    });

const forgivingOptStringArray = z
  .unknown()
  .optional()
  .transform((v): string[] | undefined => {
    if (!Array.isArray(v)) return undefined;
    const out = v.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
    return out.length > 0 ? out : undefined;
  });

const forgivingOptRecord = <T extends z.ZodTypeAny>(valSchema: T) =>
  z
    .unknown()
    .optional()
    .transform((v): Record<string, z.infer<T>> | undefined => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
      const out: Record<string, z.infer<T>> = {};
      for (const [k, rawVal] of Object.entries(v as Record<string, unknown>)) {
        if (!k || rawVal === null || rawVal === undefined) continue;
        const parsed = valSchema.safeParse(rawVal);
        if (parsed.success) out[k] = parsed.data;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    });

const coercedNum = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v),
  z.number().refine((n) => Number.isFinite(n)),
);

const BoxSchema = z.object({
  x: coercedNum.transform((v) => Math.max(0, Math.min(1279, Math.round(v)))),
  y: coercedNum.transform((v) => Math.max(0, Math.min(719, Math.round(v)))),
  w: coercedNum.transform((v) => Math.max(1, Math.min(1280, Math.round(v)))),
  h: coercedNum.transform((v) => Math.max(1, Math.min(720, Math.round(v)))),
});

function normalizeHexColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const stripped = raw.trim().replace(/^#/, '');
  if (/^[0-9A-Fa-f]{6}$/.test(stripped)) {
    return `#${stripped.toUpperCase()}`;
  }
  if (/^[0-9A-Fa-f]{3}$/.test(stripped)) {
    const expanded = stripped
      .split('')
      .map((ch) => ch + ch)
      .join('')
      .toUpperCase();
    return `#${expanded}`;
  }
  return undefined;
}

const OptionalHexSchema = z
  .unknown()
  .optional()
  .transform((v): string | undefined => normalizeHexColor(v));

const RequiredHexSchema = z
  .unknown()
  .transform((v) => normalizeHexColor(v))
  .refine((v): v is string => typeof v === 'string', 'invalid hex color');

export const TypographySystemPlanSchema = z.object({
  headingStyle: optEnum(['serif', 'sans', 'display-outlined']),
  bodyStyle: optEnum(['sans', 'serif']),
  /** Explicitly controls whether standalone/leading index numerals ("01", "02", "03") inherit serif display font or sans. */
  numeralStyle: optEnum(['serif', 'sans', 'tabular']),
  kickerStyle: optEnum(['serif', 'sans', 'uppercase-tracked']),
  siblingCardConsistency: optBool,
  headingFontFamily: optString,
  bodyFontFamily: optString,
  numeralFontFamily: optString,
});
export type TypographySystemPlan = z.infer<typeof TypographySystemPlanSchema>;

export const HeaderStyleHintSchema = z.object({
  style: optEnum(['editorial-serif', 'editorial-gallery', 'minimal-clean', 'hairline', 'none']),
  fontFamily: optEnum(['serif', 'sans']),
  fontSizePx: clampedOptNum(10, 28),
  hasBrandDot: optBool,
  hasRule: optBool,
  textColorHex: OptionalHexSchema,
  ruleColorHex: OptionalHexSchema,
});
export type HeaderStyleHint = z.infer<typeof HeaderStyleHintSchema>;

export const FooterStyleHintSchema = z.object({
  style: optEnum(['minimal-hairline', 'progress-bar', 'page-counter', 'brand-strip', 'none']),
  fontFamily: optEnum(['serif', 'sans']),
  fontSizePx: clampedOptNum(9, 20),
  hasRule: optBool,
  progressBarStyle: optEnum(['wide-inline', 'center-compact', 'none']),
  textColorHex: OptionalHexSchema,
  ruleColorHex: OptionalHexSchema,
});
export type FooterStyleHint = z.infer<typeof FooterStyleHintSchema>;

export const PhotoFramingPlanSchema = z.object({
  preserveFramedMargins: optBool,
  cornerStyle: optEnum(['sharp', 'soft-rounded', 'pill']),
  hasExplicitBorder: optBool,
});
export type PhotoFramingPlan = z.infer<typeof PhotoFramingPlanSchema>;

export type DeckSlideRole =
  | 'hero-cover'
  | 'bento-grid'
  | 'timeline-flow'
  | 'magazine-asymmetric'
  | 'closing-cta'
  | 'freeform-canvas';

function normalizeDeckSlideRole(raw: unknown): DeckSlideRole | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  if (
    s === 'hero-cover' ||
    s === 'bento-grid' ||
    s === 'timeline-flow' ||
    s === 'magazine-asymmetric' ||
    s === 'closing-cta' ||
    s === 'freeform-canvas'
  ) {
    return s;
  }
  if (s === 'cover' || s === 'title' || s === 'title-slide') return 'hero-cover';
  if (s === 'closing' || s === 'thank-you' || s === 'ending') return 'closing-cta';
  if (s === 'timeline' || s === 'process-pillars' || s === 'agenda-roadmap' || s === 'steps') {
    return 'timeline-flow';
  }
  if (s === 'split-editorial' || s === 'split-hero' || s === 'fullbleed-visual' || s === 'quote-spotlight') {
    return 'magazine-asymmetric';
  }
  if (s === 'cards' || s === 'grid' || s === 'data-chart' || s === 'comparison-matrix' || s === 'big-metrics') {
    return 'bento-grid';
  }
  return undefined;
}

const DeckSlideRolesListSchema = z
  .unknown()
  .optional()
  .transform((v): DeckSlideRole[] | undefined => {
    if (!Array.isArray(v) || v.length === 0) return undefined;
    // Accept either ["hero-cover", "bento-grid", ...] OR [{ slideIndex: 0, role: "hero-cover" }, ...]
    const byIdx = new Map<number, DeckSlideRole>();
    let maxIdx = -1;
    let sequentialIdx = 0;
    for (const item of v) {
      if (typeof item === 'string') {
        const role = normalizeDeckSlideRole(item);
        if (role) {
          byIdx.set(sequentialIdx, role);
          maxIdx = Math.max(maxIdx, sequentialIdx);
        }
        sequentialIdx++;
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const role = normalizeDeckSlideRole(rec.role ?? rec.slideRole ?? rec.slide_role ?? rec.archetype);
        const rawIdx = rec.slideIndex ?? rec.slide_index ?? rec.index;
        const idx =
          typeof rawIdx === 'number' && Number.isFinite(rawIdx)
            ? Math.max(0, Math.min(40, Math.round(rawIdx)))
            : typeof rawIdx === 'string' && rawIdx.trim() !== '' && Number.isFinite(Number(rawIdx))
              ? Math.max(0, Math.min(40, Math.round(Number(rawIdx))))
              : sequentialIdx;
        if (role) {
          byIdx.set(idx, role);
          maxIdx = Math.max(maxIdx, idx);
        }
        sequentialIdx++;
      }
    }
    if (byIdx.size === 0 || maxIdx < 0) return undefined;
    const out: DeckSlideRole[] = [];
    for (let i = 0; i <= maxIdx; i++) {
      out.push(byIdx.get(i) ?? (i === 0 ? 'hero-cover' : 'bento-grid'));
    }
    return out;
  });

const SlideIndexListSchema = forgivingArray(
  coercedNum.transform((v) => Math.max(0, Math.min(40, Math.round(v)))),
);

export const DeckTokensSchema = z.object({
  primaryBgHex: OptionalHexSchema,
  cardFillHex: OptionalHexSchema,
  cardBorderHex: OptionalHexSchema,
  cardRadiusPx: clampedOptNum(0, 64),
  cardHasShadow: optBool,
  accentHex: OptionalHexSchema,
  accentAltHex: OptionalHexSchema,
  headingColorHex: OptionalHexSchema,
  bodyColorHex: OptionalHexSchema,
});
export type DeckTokens = z.infer<typeof DeckTokensSchema>;

export const DeckVisualPlanSchema = z.object({
  visualStyle: VisualStyleCategorySchema.catch('editorial-photo'),
  allowWebSearchDefault: z.boolean().catch(true),
  /** Per-slide true semantic roles decided by VLM (0-based), replacing blind i === last => closing-cta. */
  slideRoles: DeckSlideRolesListSchema,
  /** Authoritative polarity & canvas color observed on interior content slides (never hijacked by Cover Slide 0). */
  interiorCanvasPolarity: optEnum(['light', 'dark']),
  interiorBackgroundHex: OptionalHexSchema,
  /** Authoritative shared interior canvas color declared by VLM for deck-wide unification. */
  sharedInteriorCanvasHex: OptionalHexSchema,
  /** True when Cover Slide 0 intentionally keeps a distinct poster/hero canvas instead of sharing interior canvas. */
  allowDistinctCoverCanvas: optBool,
  sharedTexturedFrameSlideIndices: SlideIndexListSchema,
  sharedFrameAnchorSlideIndex: clampedOptInt(0, 40),
  sharedRepeatedMotifs: forgivingArray(
    z.object({
      id: z.string().min(1),
      description: z.string().min(1),
      slideIndices: SlideIndexListSchema,
    }),
  ),
  typographySystem: optNullish(TypographySystemPlanSchema),
  headerStyleHint: optNullish(HeaderStyleHintSchema),
  footerStyleHint: optNullish(FooterStyleHintSchema),
  deckTokens: optNullish(DeckTokensSchema),
});
export type DeckVisualPlan = z.infer<typeof DeckVisualPlanSchema>;

export const PlannedNativeVectorSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['card', 'pill', 'grid', 'polyline', 'line']),
  approxBox: BoxSchema,
  rows: clampedOptInt(1, 12),
  cols: clampedOptInt(1, 12),
  colorHint: OptionalHexSchema,
  fillHex: OptionalHexSchema,
  borderHex: OptionalHexSchema,
  borderWidthPx: clampedOptNum(0, 12),
  radiusPx: clampedOptNum(0, 64),
  opacity: clampedOptNum(0.05, 1),
  hasOutline: optBool,
  description: optString,
});
export type PlannedNativeVector = z.infer<typeof PlannedNativeVectorSchema>;

export const PlannedNativeChartSchema = z.object({
  id: z.string().min(1),
  approxBox: BoxSchema,
  chartType: z.enum(['bar', 'line', 'area', 'pie', 'doughnut']).catch('bar'),
  title: optString,
  labels: z.array(z.coerce.string()).min(1),
  series: z
    .array(
      z.object({
        name: z.coerce.string().catch('Series'),
        values: z.array(coercedNum).min(1),
      }),
    )
    .min(1),
  unit: optString,
  barDir: optEnum(['col', 'bar']),
  grouping: optEnum(['clustered', 'stacked']),
  seriesColors: z
    .unknown()
    .optional()
    .transform((v): string[] | undefined => {
      if (!Array.isArray(v)) return undefined;
      const out = v.map((item) => normalizeHexColor(item)).filter((c): c is string => Boolean(c));
      return out.length > 0 ? out : undefined;
    }),
  showLegend: optBool,
  showDataLabels: optBool,
  showUnitInDataLabels: z.preprocess((v) => (typeof v === 'boolean' ? v : undefined), z.boolean().optional()),
});
export type PlannedNativeChart = z.infer<typeof PlannedNativeChartSchema>;

export const PlannedNativeTableSchema = z
  .object({
    id: z.string().min(1),
    approxBox: BoxSchema,
    headers: z.array(z.coerce.string()).default([]),
    rows: z.array(z.array(z.coerce.string())).min(1),
    highlightCol: clampedOptInt(0, 24),
    noHeaderRow: optBool,
    allBorders: optBool,
    headerFillHex: OptionalHexSchema,
    headerTextColorHex: OptionalHexSchema,
    cellFillHex: OptionalHexSchema,
    altRowFillHex: OptionalHexSchema,
    borderHex: OptionalHexSchema,
    textColorHex: OptionalHexSchema,
    fontSizePx: clampedOptNum(8, 32),
    colAligns: forgivingOptArray(
      z.preprocess(
        (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
        z.enum(['left', 'center', 'right']),
      ),
    ),
    colWidthsPct: forgivingOptArray(z.coerce.number().finite().min(5).max(90)),
  })
  .refine((t) => t.headers.length > 0 || t.noHeaderRow === true, {
    message: 'headers must be non-empty unless noHeaderRow is true',
    path: ['headers'],
  });
export type PlannedNativeTable = z.infer<typeof PlannedNativeTableSchema>;

export const PhotoSideEdgeFadeSchema = z.object({
  mode: z.enum(['hard', 'fade']).catch('hard'),
  coveragePx: clampedOptInt(16, 480),
  colorHex: OptionalHexSchema,
});
export type PhotoSideEdgeFade = z.infer<typeof PhotoSideEdgeFadeSchema>;

export const PhotoEdgeFadeSchema = z.object({
  left: optNullish(PhotoSideEdgeFadeSchema),
  top: optNullish(PhotoSideEdgeFadeSchema),
  right: optNullish(PhotoSideEdgeFadeSchema),
  bottom: optNullish(PhotoSideEdgeFadeSchema),
});
export type PhotoEdgeFade = z.infer<typeof PhotoEdgeFadeSchema>;

export const CandidateDispositionSchema = z.object({
  tag: z.string().min(1),
  id: optString,
  action: z
    .enum([
      'keep-web-photo',
      'keep-i2i-asset',
      'convert-to-table',
      'convert-to-chart',
      'keep-native-card',
      'veto-noise',
    ])
    .catch('veto-noise'),
  reason: optString,
});
export type CandidateDisposition = z.infer<typeof CandidateDispositionSchema>;

export const PlannedScrimZoneSchema = z.object({
  id: optString,
  direction: z.enum(['left', 'right', 'top', 'bottom', 'full']).catch('bottom'),
  box: BoxSchema,
  colorHex: OptionalHexSchema,
  maxAlpha: clampedOptNum(0.08, 0.96),
  zLayer: clampedOptNum(0, 15),
  purpose: optString,
});
export type PlannedScrimZone = z.infer<typeof PlannedScrimZoneSchema>;

export const PlannedSiblingGroupSchema = z.object({
  id: optString,
  textTags: forgivingArray(z.string().min(1)),
  textIds: forgivingOptStringArray,
  headingFontWeight: clampedOptNum(100, 900),
  headingFontSizePx: clampedOptNum(10, 96),
  headingFontFamily: optEnum(['serif', 'sans', 'editorial-serif']),
  headingColorHex: OptionalHexSchema,
  trailingDash: optBool,
  bodyFontSizePx: clampedOptNum(10, 48),
  bodyFontFamily: optEnum(['serif', 'sans']),
  align: optEnum(['left', 'center', 'right']),
});
export type PlannedSiblingGroup = z.infer<typeof PlannedSiblingGroupSchema>;

export const PlannedForegroundAssetSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  kind: z.enum(['real-photo', 'illustration-cutout', 'small-icon', 'scene-panel']).catch('illustration-cutout'),
  source: z.enum(['web-photo', 'i2i-sheet', 'svg-icon']).catch('i2i-sheet'),
  approxBox: BoxSchema,
  /** Optional SoM CV candidate panel tag (e.g. "P1") accepted/refined by VLM. */
  panelTag: optString,
  panelId: optString,
  /** Explicit canvas-edge bleed contract ('none' for framed inset photos; 'full-top'/'full-bottom'/'full-left'/'full-right'/'full-canvas' for full-bleed banners & split panels). */
  bleedMode: optEnum(['none', 'full-top', 'full-bottom', 'full-left', 'full-right', 'full-canvas']),
  /** Explicit per-side edge transition ("hard" crisp crop vs "fade" seamless wash). */
  edgeFade: optNullish(PhotoEdgeFadeSchema),
  /** Optional image clipping shape (e.g. circular portrait 'ellipse', rounded photo 'roundRect', diamond/hexagon mask). */
  clipShape: optEnum(['rect', 'roundRect', 'ellipse', 'diamond', 'hexagon']),
  radiusPx: clampedOptNum(0, 360),
  cornerRadii: z
    .tuple([coercedNum, coercedNum, coercedNum, coercedNum])
    .optional()
    .catch(undefined),
  shadow: optEnum(['none', 'subtle', 'elevated']),
  parentId: optString,
  zLayer: clampedOptNum(0, 15),
  rotationDeg: clampedOptNum(-360, 360),
  opacity: clampedOptNum(0.05, 1),
  /** Explicit foreground color for Tier 2 flat SVG icons (NEVER inherits container background color). */
  colorHex: OptionalHexSchema,
  /** When true, small icon sits inside its own styled pixel/graphic square slot frame -> extract as 1 cohesive tile. */
  keepSlotFrame: optBool,
  /** Authoritative VLM border decision for photographs (Python CV NEVER fabricates a photo border unless VLM requests it). */
  hasBorder: optBool,
  borderHex: OptionalHexSchema,
  borderWidthPx: clampedOptNum(0, 12),
  /** For repeated identical small icons (e.g. row of 6 hearts), list ALL instance boxes (including the first). */
  repeatedInstances: forgivingOptArray(BoxSchema),
  webQuery: optString,
});
export type PlannedForegroundAsset = z.infer<typeof PlannedForegroundAssetSchema>;

const optFontWeightNum = z
  .unknown()
  .optional()
  .transform((v): number | undefined => {
    if (v === null || v === undefined || v === '') return undefined;
    if (typeof v === 'string') {
      const k = v.trim().toLowerCase();
      if (k === 'thin') return 100;
      if (k === 'extralight') return 200;
      if (k === 'light') return 300;
      if (k === 'normal' || k === 'regular') return 400;
      if (k === 'medium') return 500;
      if (k === 'semibold' || k === 'demibold') return 600;
      if (k === 'bold') return 700;
      if (k === 'extrabold' || k === 'ultrabold') return 800;
      if (k === 'black' || k === 'heavy') return 900;
    }
    const n = Number(v);
    if (!Number.isFinite(n)) return undefined;
    return Math.max(100, Math.min(900, Math.round(n)));
  });

const optMergeGroupFontWeight = z
  .unknown()
  .optional()
  .transform((v): 'normal' | 'bold' | 'black' | number | undefined => {
    if (v === null || v === undefined || v === '') return undefined;
    if (typeof v === 'string') {
      const k = v.trim().toLowerCase();
      if (k === 'normal' || k === 'regular') return 'normal';
      if (k === 'bold') return 'bold';
      if (k === 'black' || k === 'heavy') return 'black';
      if (k === 'thin') return 100;
      if (k === 'extralight') return 200;
      if (k === 'light') return 300;
      if (k === 'medium') return 500;
      if (k === 'semibold' || k === 'demibold') return 600;
      if (k === 'extrabold' || k === 'ultrabold') return 800;
    }
    const n = Number(v);
    if (!Number.isFinite(n)) return undefined;
    return Math.max(100, Math.min(900, Math.round(n)));
  });

export const PlannedTypographyAdjustmentSchema = z.object({
  textTag: optString,
  textId: optString,
  styleMode: z.enum(['standard', 'outlined-3d']).catch('standard'),
  /** Restores dropped leading prefix such as "- " or "• " when OCR omitted it. */
  prefixFix: optString,
  fontFamilyHint: optEnum(['serif', 'sans', 'editorial-serif', 'mono', 'calligraphy', 'display-outlined']),
  fontSizePxHint: clampedOptNum(10, 240),
  align: optEnum(['left', 'center', 'right']),
  colorHex: OptionalHexSchema,
  preserveTrailingPunctuation: optBool,
  fillHexHint: OptionalHexSchema,
  strokeHexHint: OptionalHexSchema,
  strokeWidthPx: clampedOptNum(0.5, 10),
  hasHardShadow: optBool,
  fontWeight: optFontWeightNum,
});
export type PlannedTypographyAdjustment = z.infer<typeof PlannedTypographyAdjustmentSchema>;

export const PlannedTextMergeGroupSchema = z.object({
  ids: forgivingArray(z.string().min(1)),
  role: optString,
  styleGroup: optString,
  fontFamilyStyle: optEnum(['sans', 'serif', 'calligraphy', 'display-outlined']),
  fontFamily: optString,
  fontWeight: optMergeGroupFontWeight,
  italic: optBool,
  underline: optBool,
  highlightHex: OptionalHexSchema,
  baselineShiftPct: clampedOptNum(-60, 60),
  strokeHex: OptionalHexSchema,
  strokeWidthPx: clampedOptNum(0.5, 12),
  colorHex: OptionalHexSchema,
  align: optEnum(['left', 'center', 'right']),
  valign: optEnum(['top', 'middle', 'bottom']),
  textShadow: optBool,
  lineHeightRatio: clampedOptNum(0.9, 2.4),
  letterSpacingPx: clampedOptNum(0, 32),
  rotationDeg: clampedOptNum(-360, 360),
});
export type PlannedTextMergeGroup = z.infer<typeof PlannedTextMergeGroupSchema>;

export const PlannedTextDirectivesSchema = z.object({
  mergeGroups: forgivingOptArray(PlannedTextMergeGroupSchema),
  dropIds: forgivingOptStringArray,
});
export type PlannedTextDirectives = z.infer<typeof PlannedTextDirectivesSchema>;

export const PlannedGradientStopSchema = z.object({
  pos: coercedNum.transform((v) => Math.max(0, Math.min(100, v))),
  colorHex: RequiredHexSchema,
  alpha: clampedOptNum(0, 1),
});
export type PlannedGradientStop = z.infer<typeof PlannedGradientStopSchema>;

function normalizePlannedGradientStopPositions(
  stops: PlannedGradientStop[] | undefined,
): PlannedGradientStop[] | undefined {
  if (!stops || stops.length < 2) return stops;
  const finitePos = stops.map((s) => s.pos).filter((v) => Number.isFinite(v));
  if (finitePos.length < 2) return stops;
  const maxPos = Math.max(...finitePos);
  if (maxPos > 0 && maxPos <= 1 && finitePos.every((v) => v >= 0 && v <= 1)) {
    return stops.map((s) => ({
      ...s,
      pos: Math.max(0, Math.min(100, Math.round(s.pos * 100))),
    }));
  }
  return stops;
}

export const PlannedContainerGradientSchema = z.object({
  angleDeg: clampedOptNum(0, 360),
  fromHex: RequiredHexSchema,
  toHex: RequiredHexSchema,
  stops: forgivingOptArray(PlannedGradientStopSchema).transform((stops) =>
    normalizePlannedGradientStopPositions(stops),
  ),
});
export type PlannedContainerGradient = z.infer<typeof PlannedContainerGradientSchema>;

export const PlannedAccentBarSchema = z.object({
  side: z.enum(['left', 'right', 'top', 'bottom']).catch('left'),
  widthPx: clampedOptNum(1, 32),
  colorHex: RequiredHexSchema,
});
export type PlannedAccentBar = z.infer<typeof PlannedAccentBarSchema>;

const PlannedPointSchema = z.object({
  x: coercedNum.transform((v) => Math.round(v)),
  y: coercedNum.transform((v) => Math.round(v)),
});

export const PlannedNativeContainerSchema = z.object({
  id: z.string().min(1),
  kind: z
    .enum([
      'card',
      'banner',
      'chevron',
      'homePlate',
      'pill',
      'line',
      'dashed-line',
      'frame-board',
      'ellipse',
      'circle',
      'right-arrow',
      'triangle',
      'diamond',
      'hexagon',
      'star',
      'donut',
      'callout',
      'arrow-line',
      'tab-block',
      'parallelogram',
      'trapezoid',
      'star4',
      'arc',
      'snip2SameRect',
      'connector',
    ])
    .catch('card'),
  approxBox: BoxSchema,
  parentId: optString,
  styleGroup: optString,
  zLayer: clampedOptNum(0, 15),
  cornerRadii: z
    .tuple([coercedNum, coercedNum, coercedNum, coercedNum])
    .optional()
    .catch(undefined),
  endArrow: z.enum(['none', 'triangle', 'stealth', 'oval']).optional().catch(undefined),
  startArrow: z.enum(['none', 'triangle', 'stealth', 'oval']).optional().catch(undefined),
  fillHex: OptionalHexSchema,
  fillAlpha: clampedOptNum(0, 1),
  fillGradient: optNullish(PlannedContainerGradientSchema),
  shadow: optEnum(['none', 'subtle', 'elevated', 'hard']),
  surfacePreset: optEnum(['flat', 'glass-specular', 'elevated-card']),
  borderHex: OptionalHexSchema,
  borderWidthPx: clampedOptNum(0, 12),
  borderDash: optEnum(['solid', 'dashed', 'dotted']),
  borderGradientStops: forgivingOptArray(PlannedGradientStopSchema).transform((stops) =>
    stops && stops.length >= 2 ? normalizePlannedGradientStopPositions(stops) : undefined,
  ),
  borderGradientAngle: clampedOptNum(0, 360),
  accentBar: optNullish(PlannedAccentBarSchema),
  radiusPx: clampedOptNum(0, 64),
  rotationDeg: clampedOptNum(-360, 360),
  opacity: clampedOptNum(0.05, 1),
  connectorType: optEnum(['straight', 'elbow', 'curved', 'polyline']),
  lineDirection: optEnum(['horizontal', 'vertical', 'diag-down', 'diag-up']),
  lineStyle: optEnum(['solid', 'dashed', 'dotted']),
  points: z
    .unknown()
    .optional()
    .transform((v): Array<{ x: number; y: number }> | undefined => {
      if (!Array.isArray(v)) return undefined;
      const out: Array<{ x: number; y: number }> = [];
      for (const item of v) {
        const parsed = PlannedPointSchema.safeParse(item);
        if (parsed.success) out.push(parsed.data);
      }
      return out.length >= 2 ? out : undefined;
    }),
  /** Explicit canvas-edge bleed contract for edge-to-edge strips/bars/bands ('full-width'/'full-top'/'full-bottom'/'full-left'/'full-right'/'full-canvas'). */
  bleedMode: optEnum([
    'none',
    'full-width',
    'full-top',
    'full-bottom',
    'full-left',
    'full-right',
    'full-canvas',
  ]),
  labelTextIds: forgivingOptStringArray,
  description: optString,
});
export type PlannedNativeContainer = z.infer<typeof PlannedNativeContainerSchema>;

export const PlannedTextRunSchema = z.object({
  text: z.string().min(1),
  colorHex: OptionalHexSchema,
  bold: optBool,
  italic: optBool,
  underline: optBool,
  highlightHex: OptionalHexSchema,
  fontFamily: optString,
  baselineShiftPct: clampedOptNum(-60, 60),
  valign: optEnum(['top', 'middle', 'bottom']),
  textShadow: optBool,
  fontWeight: optFontWeightNum,
  fontSizePx: clampedOptNum(8, 240),
});
export type PlannedTextRun = z.infer<typeof PlannedTextRunSchema>;

export const PlannedTextBindingSchema = z.object({
  text: optString,
  colorHex: OptionalHexSchema,
  fontSizePx: clampedOptNum(10, 240),
  fontWeight: optFontWeightNum,
  italic: optBool,
  underline: optBool,
  highlightHex: OptionalHexSchema,
  baselineShiftPct: clampedOptNum(-60, 60),
  align: optEnum(['left', 'center', 'right']),
  valign: optEnum(['top', 'middle', 'bottom']),
  textShadow: optBool,
  lineHeightRatio: clampedOptNum(0.9, 2.4),
  letterSpacingPx: clampedOptNum(0, 32),
  fontFamily: optString,
  dx: clampedOptNum(-24, 24),
  dy: clampedOptNum(-24, 24),
  rotationDeg: clampedOptNum(-360, 360),
  runs: z
    .unknown()
    .optional()
    .transform((v): PlannedTextRun[] | undefined => {
      if (!Array.isArray(v)) return undefined;
      const out: PlannedTextRun[] = [];
      for (const item of v) {
        const parsed = PlannedTextRunSchema.safeParse(item);
        if (parsed.success) out.push(parsed.data);
        if (out.length >= 12) break;
      }
      return out.length > 0 ? out : undefined;
    }),
});
export type PlannedTextBinding = z.infer<typeof PlannedTextBindingSchema>;

export const PlannedStylePatchSchema = z.object({
  id: optString,
  boxTag: optString,
  dx: clampedOptNum(-24, 24),
  dy: clampedOptNum(-24, 24),
  fillHex: OptionalHexSchema,
  borderHex: OptionalHexSchema,
  borderWidthPx: clampedOptNum(0, 8),
  radiusPx: clampedOptNum(0, 40),
  opacity: clampedOptNum(0, 1),
});
export type PlannedStylePatch = z.infer<typeof PlannedStylePatchSchema>;

export const PlannedBackdropFrameSpecSchema = z.object({
  outerFrameHex: OptionalHexSchema,
  innerCanvasHex: OptionalHexSchema,
  borderHex: OptionalHexSchema,
  borderWidthPx: clampedOptNum(0.5, 12),
  insetPx: clampedOptNum(8, 140),
  radiusPx: clampedOptNum(0, 64),
});
export type PlannedBackdropFrameSpec = z.infer<typeof PlannedBackdropFrameSpecSchema>;

const EDGE_FADE_SIDES = new Set<'top' | 'bottom' | 'left' | 'right'>(['top', 'bottom', 'left', 'right']);
const OptEdgeFadeSidesSchema = z.unknown().optional().transform((v) => {
  if (!Array.isArray(v)) return undefined;
  const sides = v
    .map((x) => (typeof x === 'string' ? x.trim().toLowerCase() : ''))
    .filter((s): s is 'top' | 'bottom' | 'left' | 'right' => EDGE_FADE_SIDES.has(s as 'top'));
  return [...new Set(sides)];
});

export const VisualSlidePlanSchema = z.object({
  visualStyle: VisualStyleCategorySchema.catch('editorial-photo'),
  /** Authoritative VLM layout structure contract so downstream layout guards never misclassify bento grids as timelines. */
  layoutPattern: optEnum([
    'freeform',
    'bento-mixed',
    'horizontal-timeline',
    'multi-column',
    'split-hero',
    'top-banner-columns',
    'data-matrix',
    'framed-showcase',
  ]),
  /** True when the reference slide itself already draws a native running header/footer chrome bar. */
  nativeChromePresent: optBool,
  assetStrategy: optNullish(SlideAssetStrategySchema),
  allowWebSearchForSlide: z.boolean().catch(true),
  backdropPlan: z
    .object({
      mode: z
        .enum(['solid', 'native-frame', 'textured-frame-plate', 'fullbleed-photo', 'fullbleed-clean-plate'])
        .catch('solid'),
      canvasPolarity: z.enum(['light', 'dark']).catch('light'),
      backgroundColorHex: OptionalHexSchema,
      /** True when this slide shares the deck interior canvas; false for intentionally distinct poster/hero slides. */
      sharesDeckCanvas: optBool,
      /** Explicit hero photo sides that genuinely feather smoothly into the canvas edge (empty/omitted for crisp edges). */
      edgeFadeSides: OptEdgeFadeSidesSchema,
      photoQuery: optString,
      frameSpec: optNullish(PlannedBackdropFrameSpecSchema),
      innerBoardBox: optNullish(
        BoxSchema.extend({
          fillHex: OptionalHexSchema,
          borderHex: OptionalHexSchema,
        }),
      ),
      topPlaqueBox: optNullish(
        BoxSchema.extend({
          fillHex: OptionalHexSchema,
          borderHex: OptionalHexSchema,
        }),
      ),
      reusesSharedDeckFrame: z.boolean().catch(false),
    })
    .catch({ mode: 'solid', canvasPolarity: 'light', reusesSharedDeckFrame: false }),
  nativeVectors: forgivingArray(PlannedNativeVectorSchema),
  /** VLM-First authoritative structural containers measured subpixel-accurately via measure_vlm_rois. */
  nativeContainers: forgivingOptArray(PlannedNativeContainerSchema),
  /** VLM-First authoritative OCR text merge/drop/typography directives referencing raw T1..Tn IDs. */
  textDirectives: optNullish(PlannedTextDirectivesSchema),
  nativeCharts: forgivingOptArray(PlannedNativeChartSchema),
  nativeTables: forgivingOptArray(PlannedNativeTableSchema),
  candidateDispositions: forgivingOptArray(CandidateDispositionSchema),
  foregroundAssets: forgivingArray(PlannedForegroundAssetSchema),
  scrimZones: forgivingOptArray(PlannedScrimZoneSchema),
  siblingGroups: forgivingOptArray(PlannedSiblingGroupSchema),
  typographyAdjustments: forgivingArray(PlannedTypographyAdjustmentSchema),
  typographySystem: optNullish(TypographySystemPlanSchema),
  photoFraming: optNullish(PhotoFramingPlanSchema),
  headerStyleHint: optNullish(HeaderStyleHintSchema),
  footerStyleHint: optNullish(FooterStyleHintSchema),
  dropTextTags: forgivingOptStringArray,
  dropTextIds: forgivingOptStringArray,
  dropBoxTags: forgivingOptStringArray,
  dropBoxIds: forgivingOptStringArray,
  dropPanelTags: forgivingOptStringArray,
  dropPanelIds: forgivingOptStringArray,
  dropContainerIds: optNullish(z.array(z.string())),
  /** Unified Director fields (formerly split into a second blueprint-refine pass). */
  textBindings: forgivingOptRecord(z.union([z.string(), PlannedTextBindingSchema])),
  stylePatches: forgivingOptArray(PlannedStylePatchSchema),
  imageQueries: forgivingOptRecord(z.string()),
  unifiedDirector: optBool,
  notes: optString,
});
export type VisualSlidePlan = z.infer<typeof VisualSlidePlanSchema>;

// ═══════════════════════════════════════════════════════════════════════════════
// Cross-Slide Deck Design Memory (Item 9)
// Carries locked visual tokens (font pairing, serif numerals, card radius/border/shadow,
// header metrics, photo framing, and shared frame plate) forward across all slides.
// ═══════════════════════════════════════════════════════════════════════════════

export interface DeckDesignMemory {
  visualStyle?: VisualStyleCategory;
  canvasPolarity?: 'light' | 'dark';
  backgroundColorHex?: string;
  /** Explicitly declared DeckVisualPlan.sharedInteriorCanvasHex (takes priority over single anchor slide drift). */
  sharedInteriorCanvasHex?: string;
  allowDistinctCoverCanvas?: boolean;
  accentHex?: string;
  typography: {
    headingFont?: string;
    bodyFont?: string;
    editorialFont?: string;
    numeralFont?: string;
    headingStyle?: 'serif' | 'sans' | 'display-outlined';
    bodyStyle?: 'sans' | 'serif';
    numeralStyle?: 'serif' | 'sans' | 'tabular';
    kickerStyle?: 'serif' | 'sans' | 'uppercase-tracked';
    siblingCardConsistency?: boolean;
    titleFontSizePx?: number;
    cardHeadingFontSizePx?: number;
    cardHeadingFontWeight?: number;
    bodyFontSizePx?: number;
  };
  cardStyle: {
    radiusPx?: number;
    fillHex?: string;
    borderHex?: string;
    borderWidthPx?: number;
    hasShadow?: boolean;
    surfacePreset?: 'flat' | 'glass-specular' | 'elevated-card';
  };
  headerMetrics?: {
    style?: 'editorial-serif' | 'editorial-gallery' | 'minimal-clean' | 'hairline' | 'none';
    fontFamily?: 'serif' | 'sans';
    fontSizePx?: number;
    fontWeight?: number;
    hasBrandDot?: boolean;
    hasRule?: boolean;
    textColorHex?: string;
    ruleColorHex?: string;
    ruleY?: number;
    ruleBorderWidthPx?: number;
    heightPx?: number;
    yPx?: number;
    brandLabel?: string;
    hasLeftMonogramPipe?: boolean;
    pageCounterFontFamily?: 'serif' | 'sans' | 'mono';
    pageCounterFontSizePx?: number;
    pageCounterFontWeight?: number;
    pageCounterColorHex?: string;
    pageCounterXPx?: number;
    pageCounterYPx?: number;
    pageCounterAlign?: 'left' | 'center' | 'right';
    pageCounterZeroPad?: boolean;
  };
  footerMetrics?: {
    style?: 'minimal-hairline' | 'progress-bar' | 'page-counter' | 'brand-strip' | 'none';
    fontFamily?: 'serif' | 'sans';
    fontSizePx?: number;
    hasRule?: boolean;
    textColorHex?: string;
    ruleColorHex?: string;
    ruleY?: number;
    ruleBorderWidthPx?: number;
    heightPx?: number;
    yPx?: number;
    progressBarStyle?: 'wide-inline' | 'center-compact' | 'none';
    progressFillHex?: string;
    progressTrackHex?: string;
    brandLabel?: string;
  };
  photoFraming?: {
    preserveFramedMargins?: boolean;
    cornerStyle?: 'sharp' | 'soft-rounded' | 'pill';
    hasExplicitBorder?: boolean;
  };
  sharedFramePlate?: {
    plateUrl?: string;
    innerBoardBox?: {
      x: number;
      y: number;
      w: number;
      h: number;
      fillHex?: string;
      borderHex?: string;
      topPerimeterHex?: string;
    };
    topPlaqueBox?: {
      x: number;
      y: number;
      w: number;
      h: number;
      fillHex?: string;
      borderHex?: string;
    };
  };
  sharedNativeFrame?: {
    x: number;
    y: number;
    w: number;
    h: number;
    fillHex?: string;
    borderHex?: string;
    borderWidthPx?: number;
    radiusPx?: number;
    shapeKind?: 'rect' | 'roundRect';
  };
  sharedPageHeading?: {
    fontSizePx: number;
    fontWeight: number;
    colorHex: string;
    fontFamily?: string;
    align?: 'left' | 'center' | 'right';
  };
  /** True once real native running-header text/counter metrics have been captured from an interior slide. */
  headerMetricsLockedFromSlide?: boolean;
  /** True when headerMetrics typography was seeded solely from MasterTemplate defaults (not a real slide or explicit DeckVisualPlan spec). */
  headerMetricsFromMasterSeedOnly?: boolean;
  lockedFromSlideIndices: number[];
}

const CANONICAL_SANS_STACK = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';
const CANONICAL_SERIF_STACK = '"Noto Serif SC", "Songti SC", "STSong", "SimSun", serif';

export type CanonicalTextRole =
  | 'primary-title' | 'subtitle' | 'card-title' | 'card-body' | 'bullet'
  | 'kpi-number' | 'kpi-label' | 'header' | 'footer' | 'badge' | 'caption' | 'watermark';

const CANONICAL_TEXT_ROLES = new Set<string>([
  'primary-title', 'subtitle', 'card-title', 'card-body', 'bullet',
  'kpi-number', 'kpi-label', 'header', 'footer', 'badge', 'caption', 'watermark',
]);
const TEXT_ROLE_ALIASES: Record<string, CanonicalTextRole> = {
  title: 'primary-title', 'page-title': 'primary-title', 'slide-title': 'primary-title',
  heading: 'card-title', 'card-heading': 'card-title', 'section-heading': 'card-title',
  body: 'card-body', paragraph: 'card-body', text: 'card-body',
  'list-item': 'bullet',
  kicker: 'badge', eyebrow: 'badge',
  numeral: 'kpi-number', kpi: 'kpi-number', metric: 'kpi-number', 'index-numeral': 'kpi-number',
  'running-header': 'header', 'running-footer': 'footer',
};

export function normalizeSemanticTextRole(raw?: string): CanonicalTextRole | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const r = raw.trim().toLowerCase().replace(/[_\s]+/g, '-');
  return CANONICAL_TEXT_ROLES.has(r) ? (r as CanonicalTextRole) : TEXT_ROLE_ALIASES[r];
}

function isCalligraphyFamilyName(fontFamily?: string): boolean {
  return Boolean(fontFamily && /kaiti|stkaiti|楷/i.test(fontFamily));
}

function isSerifFamilyName(fontFamily?: string): boolean {
  return Boolean(
    fontFamily &&
      /(?<!sans-)\bserif\b|song|宋体|明体|仿宋|楷|georgia|garamond|playfair|times|didot|bodoni/i.test(fontFamily),
  );
}

function isMonoFamilyName(fontFamily?: string): boolean {
  return Boolean(
    fontFamily && /mono|consolas|courier|menlo|fira\s*code|jetbrains/i.test(fontFamily),
  );
}

function estimateSingleLineWidthPx(line: string, fs: number): number {
  let units = 0;
  for (const ch of line) {
    if (/[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f\u2018-\u201f\u2014\u2026]/.test(ch)) units += 1.04;
    else if (/[A-Z]/.test(ch)) units += 0.68;
    else if (/[a-z0-9]/.test(ch)) units += 0.56;
    else units += 0.44;
  }
  return units * fs;
}

function getElementPlainTrimmedText(el: FreeformElement): string {
  return (
    el.paragraphs && el.paragraphs.length > 0
      ? el.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join('\n')
      : el.text || ''
  ).trim();
}

function isTopRunningHeaderBarShape(c: FreeformElement): boolean {
  return (
    c.kind === 'shape' &&
    !c.id.startsWith('scrim_') &&
    !c.id.startsWith('bp_frame_') &&
    !c.id.startsWith('bp_offline_') &&
    c.y <= 36 &&
    c.y + c.h <= 104 &&
    c.h <= 76 &&
    c.w >= 600
  );
}

function isTopRunningHeaderBarGroup(elements: FreeformElement[], groupId?: string): boolean {
  if (!groupId) return false;
  return elements.some((c) => c.groupId === groupId && isTopRunningHeaderBarShape(c));
}

function isExplicitPageNumberRole(rawRole?: string): boolean {
  if (!rawRole || typeof rawRole !== 'string') return false;
  const norm = rawRole.trim().toLowerCase().replace(/[_\s]+/g, '-');
  return norm === 'page-number' || norm === 'page-counter';
}

function isTopBandPageCounterEl(t: FreeformElement, effFs: number, plain?: string): boolean {
  if (t.y < 4 || t.y > 92 || t.h > 66 || effFs < 8 || effFs > 48) return false;
  if (isExplicitPageNumberRole(t.textRole)) return true;
  const txt = (plain ?? getElementPlainTrimmedText(t)).trim();
  return /^\d{1,2}\s*[/|｜]\s*\d{1,2}$/.test(txt);
}

function isFullHeightSplitBackdropGroup(
  elements: FreeformElement[],
  groupId: string | undefined,
  canvasLum: number | null,
): boolean {
  if (!groupId) return false;
  return elements.some((c) => {
    if (
      c.groupId !== groupId ||
      c.kind !== 'shape' ||
      c.id.startsWith('scrim_') ||
      c.id.startsWith('bp_frame_') ||
      c.id.startsWith('bp_offline_')
    ) {
      return false;
    }
    if (c.y <= 4 && c.h >= 680) {
      if (!c.fillHex || canvasLum === null) return true;
      const pLum = parseHexLumaPlanner(c.fillHex);
      return pLum === null || Math.abs(pLum - canvasLum) < 60;
    }
    return false;
  });
}

function hasDistinctMultiHueColors(hexes: string[], maxRgbDist = 26, maxHueDeltaDeg = 15): boolean {
  const parsed: Array<{ rgb: [number, number, number]; hsv: { h: number; s: number; v: number } }> = [];
  for (const hex of hexes) {
    const rgb = parseRgbHexPlanner(hex);
    if (!rgb) continue;
    parsed.push({ rgb, hsv: rgbToHsvPlanner(rgb[0], rgb[1], rgb[2]) });
  }
  if (parsed.length < 2) return false;
  for (let i = 0; i < parsed.length; i++) {
    for (let j = i + 1; j < parsed.length; j++) {
      const a = parsed[i];
      const b = parsed[j];
      const rgbDist = Math.hypot(a.rgb[0] - b.rgb[0], a.rgb[1] - b.rgb[1], a.rgb[2] - b.rgb[2]);
      if (rgbDist > maxRgbDist) return true;
      if (a.hsv.s >= 0.08 && b.hsv.s >= 0.08) {
        const rawDelta = Math.abs(a.hsv.h - b.hsv.h);
        const hueDelta = Math.min(rawDelta, 360 - rawDelta);
        if (hueDelta > maxHueDeltaDeg) return true;
      }
    }
  }
  return false;
}

/**
 * Normalizes unspaced/half-spaced pipe separators (`A|B`, `A |B`, `A| B`, `A｜B`) in running chrome text
 * to uniform `"A | B"` across both `el.text` and multi-run `el.paragraphs`, preserving per-run colors/weights.
 */
function normalizeRunningChromePipeSpacing(
  el: FreeformElement,
  allElements: FreeformElement[],
  effFs: number,
): boolean {
  const plain = getElementPlainTrimmedText(el);
  if (!plain || plain.includes('\n') || !/[|｜]/.test(plain)) return false;
  const normalized = plain.replace(/([^\s|｜])[ \t]*[|｜][ \t]*([^\s|｜])/g, '$1 | $2');
  if (normalized === plain) return false;
  el.text = normalized;
  if (el.paragraphs && el.paragraphs.length === 1) {
    const runs = el.paragraphs[0].runs;
    if (runs.length === 1) {
      runs[0].text = normalized;
    } else if (runs.length > 1) {
      for (const r of runs) {
        if (/[|｜]/.test(r.text)) {
          r.text = r.text.replace(/([^\s|｜])[ \t]*[|｜][ \t]*([^\s|｜])/g, '$1 | $2');
        }
      }
      for (let i = 0; i < runs.length; i++) {
        const cur = runs[i].text;
        const trimmed = cur.trim();
        if (trimmed === '|' || trimmed === '｜') {
          runs[i].text = ' | ';
          if (i > 0) runs[i - 1].text = runs[i - 1].text.replace(/[ \t]+$/, '');
          if (i + 1 < runs.length) runs[i + 1].text = runs[i + 1].text.replace(/^[ \t]+/, '');
        } else {
          if (i + 1 < runs.length && /[|｜][ \t]*$/.test(cur)) {
            runs[i].text = cur.replace(/[ \t]*[|｜][ \t]*$/, ' | ');
            runs[i + 1].text = runs[i + 1].text.replace(/^[ \t]+/, '');
          }
          if (i > 0 && /^[ \t]*[|｜]/.test(runs[i].text)) {
            runs[i - 1].text = runs[i - 1].text.replace(/[ \t]+$/, '');
            runs[i].text = runs[i].text.replace(/^[ \t]*[|｜][ \t]*/, ' | ');
          }
        }
      }
    }
  }
  if (effFs > 0) {
    const neededW = Math.ceil(estimateSingleLineWidthPx(normalized, effFs) + Math.max(16, effFs * 0.45));
    if (neededW > el.w) {
      const maxAvailRight = allElements
        .filter(
          (o) =>
            o !== el &&
            o.kind === 'text' &&
            Math.abs(o.y - el.y) <= 24 &&
            o.x > el.x + el.w - 8,
        )
        .reduce((minX, o) => Math.min(minX, o.x - 12), 1268);
      const nextW = Math.min(neededW, Math.max(el.w, maxAvailRight - el.x));
      if (nextW > el.w) el.w = Math.round(nextW);
    }
  }
  return true;
}

/**
 * Normalizes page counter text (`"02/09"` -> `"02 / 09"`, `"02|09"` -> `"02 | 09"`) cleanly.
 * Right-band counters (`x >= 880`) anchor expansion by their right edge (`align = 'right'` and
 * shifting `x` left by the width delta) so `el.x + el.w` stays flush with the OCR right edge / header rule.
 */
function normalizePageCounterSpacing(
  el: FreeformElement,
  effFs: number,
  options?: {
    zeroPad?: boolean;
    lockedXPx?: number;
    lockedAlign?: 'left' | 'center' | 'right';
  },
): boolean {
  const plain = getElementPlainTrimmedText(el);
  const cm = plain.match(/^(\d{1,2})\s*([/|｜])\s*(\d{1,2})$/);
  if (!cm) return false;
  const sep = cm[2] === '/' ? ' / ' : ' | ';
  const pad = options?.zeroPad !== false;
  const p1 = pad ? cm[1].padStart(2, '0') : cm[1];
  const p2 = pad ? cm[3].padStart(2, '0') : cm[3];
  const normalizedCounter = `${p1}${sep}${p2}`;
  if (normalizedCounter === plain) return false;
  el.text = normalizedCounter;
  if (el.paragraphs && el.paragraphs.length === 1) {
    const p0 = el.paragraphs[0];
    if (p0.runs.length === 1) {
      p0.runs[0].text = normalizedCounter;
    } else if (p0.runs.length > 1) {
      for (const r of p0.runs) {
        if (/[\/|｜]/.test(r.text)) {
          r.text = r.text.replace(/\s*([/|｜])\s*/g, (_, s) => (s === '/' ? ' / ' : ' | '));
        }
      }
    }
  }
  const isRightBand = el.x >= 880;
  const xWasLockedToMemory =
    typeof options?.lockedXPx === 'number' && Math.abs(el.x - options.lockedXPx) <= 2;
  const effAlign = options?.lockedAlign || (isRightBand ? 'right' : el.align || 'left');
  if (isRightBand && effAlign === 'right' && el.align !== 'right') {
    el.align = 'right';
    el.paragraphs?.forEach((p) => {
      p.align = 'right';
    });
  }
  const neededCtrW = Math.ceil(estimateSingleLineWidthPx(normalizedCounter, Math.max(12, effFs)) + 16);
  if (neededCtrW > el.w) {
    if ((isRightBand || effAlign === 'right') && !xWasLockedToMemory && el.x + el.w - neededCtrW >= 800) {
      el.x = Math.round(el.x + el.w - neededCtrW);
      el.w = neededCtrW;
    } else if (el.x + neededCtrW <= 1272) {
      el.w = neededCtrW;
    } else if (1272 - neededCtrW >= 800) {
      el.x = Math.round(1272 - neededCtrW);
      el.w = neededCtrW;
    } else {
      el.w = Math.max(el.w, 1272 - el.x);
    }
  }
  if (el.x + el.w > 1272 && el.x >= 800) {
    const nextX = Math.max(800, Math.round(1272 - el.w));
    if (nextX < el.x) el.x = nextX;
  }
  return true;
}

function seedChromeMemoryFromMaster(
  master: DesignSystem['masterTemplate'] | undefined,
  headerHint?: HeaderStyleHint | null,
  footerHint?: FooterStyleHint | null,
): Pick<DeckDesignMemory, 'headerMetrics' | 'footerMetrics'> {
  const headerMetrics: NonNullable<DeckDesignMemory['headerMetrics']> = {
    ...(headerHint ? { ...headerHint } : {}),
  };
  const footerMetrics: NonNullable<DeckDesignMemory['footerMetrics']> = {
    ...(footerHint ? { ...footerHint } : {}),
  };

  if (master) {
    const allChromeEls = [...(master.staticElements || []), ...(master.dynamicElements || [])];
    const hdrText = allChromeEls.find((e) => e.kind === 'text' && e.y <= Math.max(66, (master.headerHeightPx || 48) + 14));
    const hdrRule = allChromeEls.find(
      (e) =>
        (e.kind === 'shape' || e.kind === 'line') &&
        e.y >= 24 &&
        e.y <= Math.max(76, (master.headerHeightPx || 48) + 18) &&
        e.w >= 480 &&
        e.h <= 4,
    );
    const ftrText = allChromeEls.find((e) => e.kind === 'text' && e.y >= 648);
    const ftrRule = allChromeEls.find(
      (e) =>
        (e.kind === 'shape' || e.kind === 'line') &&
        e.y >= 640 &&
        e.y <= 700 &&
        e.w >= 480 &&
        e.h <= 4,
    );
    const progTrack = allChromeEls.find((e) => e.id === 'mt_progress_track');
    const progFill = allChromeEls.find((e) => e.id === 'mt_progress_fill');

    if (master.headerHeightPx && !headerMetrics.heightPx) {
      headerMetrics.heightPx = master.headerHeightPx;
    }
    if (hdrText) {
      if (!headerMetrics.fontFamily && hdrText.fontFamily) {
        headerMetrics.fontFamily = isSerifFamilyName(hdrText.fontFamily) ? 'serif' : 'sans';
      }
      if (!headerMetrics.fontSizePx && hdrText.fontSizePx) {
        headerMetrics.fontSizePx = Math.round(hdrText.fontSizePx);
      }
      if (!headerMetrics.textColorHex && hdrText.colorHex) {
        headerMetrics.textColorHex = hdrText.colorHex.toUpperCase();
      }
      if (headerMetrics.yPx === undefined) {
        headerMetrics.yPx = Math.round(hdrText.y);
      }
      if (!headerMetrics.brandLabel && hdrText.text && !hdrText.text.includes('{{')) {
        headerMetrics.brandLabel = hdrText.text.trim().slice(0, 32);
      }
    }
    if (hdrRule) {
      headerMetrics.hasRule = true;
      if (!headerMetrics.ruleColorHex && (hdrRule.fillHex || hdrRule.borderHex)) {
        headerMetrics.ruleColorHex = (hdrRule.fillHex || hdrRule.borderHex)!.toUpperCase();
      }
      if (headerMetrics.ruleY === undefined) {
        headerMetrics.ruleY = Math.round(hdrRule.y);
      }
    } else if (headerMetrics.hasRule === undefined) {
      headerMetrics.hasRule = false;
    }
    if (allChromeEls.some((e) => e.id === 'mt_header_index' || e.id === 'mt_brand_pipe')) {
      headerMetrics.hasLeftMonogramPipe = true;
    }

    if (master.footerHeightPx && !footerMetrics.heightPx) {
      footerMetrics.heightPx = master.footerHeightPx;
    }
    if (ftrText) {
      if (!footerMetrics.fontFamily && ftrText.fontFamily) {
        footerMetrics.fontFamily = isSerifFamilyName(ftrText.fontFamily) ? 'serif' : 'sans';
      }
      if (!footerMetrics.fontSizePx && ftrText.fontSizePx) {
        footerMetrics.fontSizePx = Math.round(ftrText.fontSizePx);
      }
      if (!footerMetrics.textColorHex && ftrText.colorHex) {
        footerMetrics.textColorHex = ftrText.colorHex.toUpperCase();
      }
      if (footerMetrics.yPx === undefined) {
        footerMetrics.yPx = Math.round(ftrText.y);
      }
      if (!footerMetrics.brandLabel && ftrText.text && !ftrText.text.includes('{{')) {
        footerMetrics.brandLabel = ftrText.text.trim().slice(0, 32);
      }
    }
    if (ftrRule) {
      footerMetrics.hasRule = true;
      if (!footerMetrics.ruleColorHex && (ftrRule.fillHex || ftrRule.borderHex)) {
        footerMetrics.ruleColorHex = (ftrRule.fillHex || ftrRule.borderHex)!.toUpperCase();
      }
      if (footerMetrics.ruleY === undefined) {
        footerMetrics.ruleY = Math.round(ftrRule.y);
      }
    } else if (footerMetrics.hasRule === undefined) {
      footerMetrics.hasRule = false;
    }
    // Primary source: real MasterTemplateSpec.progressBar (as emitted by extractMasterTemplateFromGrid);
    // secondary fallback: legacy element IDs mt_progress_track / mt_progress_fill.
    if (master.progressBar) {
      footerMetrics.progressBarStyle = master.progressBar.w >= 360 ? 'wide-inline' : 'center-compact';
      if (master.progressBar.trackColorHex) {
        footerMetrics.progressTrackHex = master.progressBar.trackColorHex.toUpperCase();
      }
      if (master.progressBar.fillColorHex) {
        footerMetrics.progressFillHex = master.progressBar.fillColorHex.toUpperCase();
      }
      if (!footerMetrics.style) footerMetrics.style = 'progress-bar';
    } else if (progTrack) {
      footerMetrics.progressBarStyle = progTrack.w >= 360 ? 'wide-inline' : 'center-compact';
      if (progTrack.fillHex) footerMetrics.progressTrackHex = progTrack.fillHex.toUpperCase();
      if (progFill?.fillHex) footerMetrics.progressFillHex = progFill.fillHex.toUpperCase();
      if (!footerMetrics.style) footerMetrics.style = 'progress-bar';
    } else if (ftrRule && !footerMetrics.style) {
      footerMetrics.style = 'minimal-hairline';
      if (!footerMetrics.progressBarStyle) footerMetrics.progressBarStyle = 'none';
    } else if (ftrText && !footerMetrics.style) {
      footerMetrics.style = 'page-counter';
      if (!footerMetrics.progressBarStyle) footerMetrics.progressBarStyle = 'none';
    }
  }

  return {
    ...(Object.keys(headerMetrics).length > 0 ? { headerMetrics } : {}),
    ...(Object.keys(footerMetrics).length > 0 ? { footerMetrics } : {}),
  };
}

function parseHexLumaPlanner(hex?: string): number | null {
  if (!hex || typeof hex !== 'string') return null;
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  return (
    0.299 * parseInt(clean.slice(0, 2), 16) +
    0.587 * parseInt(clean.slice(2, 4), 16) +
    0.114 * parseInt(clean.slice(4, 6), 16)
  );
}

function parseRgbHexPlanner(hex?: string): [number, number, number] | null {
  if (!hex || typeof hex !== 'string') return null;
  const clean = hex.trim().replace(/^#/, '');
  const m = /^[0-9a-f]{3}$/i.test(clean)
    ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
    : clean;
  if (!/^[0-9a-f]{6}$/i.test(m)) return null;
  return [parseInt(m.slice(0, 2), 16), parseInt(m.slice(2, 4), 16), parseInt(m.slice(4, 6), 16)];
}

function rgbToHsvPlanner(r: number, g: number, b: number): { h: number; s: number; v: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  const s = max === 0 ? 0 : d / max;
  let h = 0;
  if (d > 1e-6) {
    if (max === rn) h = 60 * (((gn - bn) / d) % 6);
    else if (max === gn) h = 60 * ((bn - rn) / d + 2);
    else h = 60 * ((rn - gn) / d + 4);
    if (h < 0) h += 360;
  }
  return { h, s, v: max };
}

export function createDeckDesignMemory(
  deckPlan?: DeckVisualPlan | null,
  ds?: DesignSystem,
  masterTemplate?: DesignSystem['masterTemplate'],
): DeckDesignMemory {
  const seededChrome = seedChromeMemoryFromMaster(
    masterTemplate || ds?.masterTemplate,
    deckPlan?.headerStyleHint,
    deckPlan?.footerStyleHint,
  );
  // NEVER pre-lock backgroundColorHex or canvasPolarity from cover Slide 0!
  // Only honor explicit deckPlan interior overrides or an explicit interior MasterTemplate argument;
  // the first true interior slide ALWAYS takes authoritative ownership on updateDeckDesignMemoryFromSlide.
  const initialPolarity: 'light' | 'dark' | undefined =
    deckPlan?.interiorCanvasPolarity ??
    (masterTemplate && ds ? (ds.isDark ? 'dark' : 'light') : undefined);
  const initialBgHex: string | undefined =
    deckPlan?.sharedInteriorCanvasHex ?? deckPlan?.interiorBackgroundHex ?? deckPlan?.deckTokens?.primaryBgHex;
  const initialAccentHex: string | undefined =
    deckPlan?.deckTokens?.accentHex ?? ds?.palette.accent;
  const hasExplicitDeckHeaderSpec =
    typeof deckPlan?.headerStyleHint?.fontSizePx === 'number' ||
    Boolean(deckPlan?.headerStyleHint?.textColorHex);
  const deckHeadingFont = deckPlan?.typographySystem?.headingFontFamily || ds?.typography.headingFont;
  const deckBodyFont = deckPlan?.typographySystem?.bodyFontFamily || ds?.typography.bodyFont;
  const deckNumeralFont = deckPlan?.typographySystem?.numeralFontFamily;
  return {
    ...(deckPlan?.visualStyle ? { visualStyle: deckPlan.visualStyle } : {}),
    ...(initialPolarity ? { canvasPolarity: initialPolarity } : {}),
    ...(initialBgHex ? { backgroundColorHex: initialBgHex } : {}),
    ...(deckPlan?.sharedInteriorCanvasHex ? { sharedInteriorCanvasHex: deckPlan.sharedInteriorCanvasHex } : {}),
    ...(deckPlan?.allowDistinctCoverCanvas !== undefined
      ? { allowDistinctCoverCanvas: deckPlan.allowDistinctCoverCanvas }
      : {}),
    ...(initialAccentHex ? { accentHex: initialAccentHex } : {}),
    typography: {
      ...(deckHeadingFont ? { headingFont: deckHeadingFont } : {}),
      ...(deckBodyFont ? { bodyFont: deckBodyFont } : {}),
      ...(ds?.typography.editorialFont ? { editorialFont: ds.typography.editorialFont } : {}),
      ...(deckNumeralFont ? { numeralFont: deckNumeralFont } : {}),
      ...(deckPlan?.typographySystem?.headingStyle ? { headingStyle: deckPlan.typographySystem.headingStyle } : {}),
      ...(deckPlan?.typographySystem?.bodyStyle ? { bodyStyle: deckPlan.typographySystem.bodyStyle } : {}),
      ...(deckPlan?.typographySystem?.numeralStyle ? { numeralStyle: deckPlan.typographySystem.numeralStyle } : {}),
      ...(deckPlan?.typographySystem?.kickerStyle ? { kickerStyle: deckPlan.typographySystem.kickerStyle } : {}),
      ...(deckPlan?.typographySystem?.siblingCardConsistency !== undefined
        ? { siblingCardConsistency: deckPlan.typographySystem.siblingCardConsistency }
        : {}),
    },
    cardStyle: {},
    ...seededChrome,
    ...(seededChrome.headerMetrics && !hasExplicitDeckHeaderSpec
      ? { headerMetricsFromMasterSeedOnly: true }
      : {}),
    lockedFromSlideIndices: [],
  };
}

function medianNum(vals: number[]): number | undefined {
  if (vals.length === 0) return undefined;
  const sorted = [...vals].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function parseWcagRelLumPlanner(hex?: string): number | null {
  if (!hex) return null;
  const clean = hex.trim().replace(/^#/, '');
  const m = /^[0-9a-f]{3}$/i.test(clean)
    ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
    : clean;
  if (!/^[0-9a-f]{6}$/i.test(m)) return null;
  const toLin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return (
    0.2126 * toLin(parseInt(m.slice(0, 2), 16)) +
    0.7152 * toLin(parseInt(m.slice(2, 4), 16)) +
    0.0722 * toLin(parseInt(m.slice(4, 6), 16))
  );
}

export function computeWcagContrastRatio(fgHex?: string, bgHex?: string): number | null {
  const l1 = parseWcagRelLumPlanner(fgHex);
  const l2 = parseWcagRelLumPlanner(bgHex);
  if (l1 === null || l2 === null) return null;
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/**
 * WCAG 2.1 AA contrast gate (`>= 4.5:1`) for running header/footer/page-counter chrome colors
 * against their local backdrop hex (rejects faint muted grays like `#9CA3AF` on `#F1F2F4` at 2.27:1).
 */
export function isSafeChromeColorForBg(targetHex: string, localBackdropHex?: string): boolean {
  const ratio = computeWcagContrastRatio(targetHex, localBackdropHex);
  if (ratio === null) return true;
  return ratio >= 4.5;
}

export function updateDeckDesignMemoryFromSlide(
  memory: DeckDesignMemory,
  slide: SlideSpec,
  plan: VisualSlidePlan | null,
  slideIndex: number,
  sharedFrame?: {
    plateUrl?: string;
    innerBoardBox?: {
      x: number;
      y: number;
      w: number;
      h: number;
      fillHex?: string;
      borderHex?: string;
      topPerimeterHex?: string;
    };
    topPlaqueBox?: {
      x: number;
      y: number;
      w: number;
      h: number;
      fillHex?: string;
      borderHex?: string;
    };
  },
): DeckDesignMemory {
  const next: DeckDesignMemory = {
    ...memory,
    typography: { ...memory.typography },
    cardStyle: { ...memory.cardStyle },
    ...(memory.headerMetrics ? { headerMetrics: { ...memory.headerMetrics } } : {}),
    ...(memory.footerMetrics ? { footerMetrics: { ...memory.footerMetrics } } : {}),
    ...(memory.photoFraming ? { photoFraming: { ...memory.photoFraming } } : {}),
    ...(memory.sharedFramePlate ? { sharedFramePlate: { ...memory.sharedFramePlate } } : {}),
    ...(memory.sharedNativeFrame ? { sharedNativeFrame: { ...memory.sharedNativeFrame } } : {}),
    ...(memory.sharedPageHeading ? { sharedPageHeading: { ...memory.sharedPageHeading } } : {}),
    lockedFromSlideIndices: [...memory.lockedFromSlideIndices],
  };

  const effectiveArch = slide.sourceArchetype || slide.archetype;
  const isInteriorSlide =
    slideIndex > 0 &&
    effectiveArch !== 'hero-cover' &&
    effectiveArch !== 'closing-cta' &&
    effectiveArch !== 'section-divider' &&
    plan?.backdropPlan?.mode !== 'fullbleed-photo';
  const isFirstInteriorLock = isInteriorSlide && next.lockedFromSlideIndices.length === 0;
  if (plan) {
    if (!next.visualStyle && isInteriorSlide) next.visualStyle = plan.visualStyle;
    else if (!next.visualStyle) next.visualStyle = plan.visualStyle;
    // Preserve DeckVisualPlan.interiorCanvasPolarity when already set — an exceptional single light-sky
    // interior slide (e.g. Minecraft S2) must NOT overwrite a dark deck's interiorCanvasPolarity!
    if (isInteriorSlide && !next.canvasPolarity) {
      next.canvasPolarity = plan.backdropPlan.canvasPolarity;
    }
    if (plan.typographySystem) {
      if (!next.typography.headingStyle && plan.typographySystem.headingStyle) {
        next.typography.headingStyle = plan.typographySystem.headingStyle;
      }
      if (!next.typography.bodyStyle && plan.typographySystem.bodyStyle) {
        next.typography.bodyStyle = plan.typographySystem.bodyStyle;
      }
      if (!next.typography.numeralStyle && plan.typographySystem.numeralStyle) {
        next.typography.numeralStyle = plan.typographySystem.numeralStyle;
      }
      if (!next.typography.kickerStyle && plan.typographySystem.kickerStyle) {
        next.typography.kickerStyle = plan.typographySystem.kickerStyle;
      }
      if (next.typography.siblingCardConsistency === undefined && plan.typographySystem.siblingCardConsistency !== undefined) {
        next.typography.siblingCardConsistency = plan.typographySystem.siblingCardConsistency;
      }
      if (!next.typography.numeralFont && plan.typographySystem.numeralFontFamily) {
        next.typography.numeralFont = plan.typographySystem.numeralFontFamily;
      }
    }
    if (isInteriorSlide && plan.headerStyleHint && (!next.headerMetrics || next.headerMetrics.fontSizePx === undefined)) {
      next.headerMetrics = {
        ...next.headerMetrics,
        ...plan.headerStyleHint,
      };
    }
    if (isInteriorSlide && plan.footerStyleHint && (!next.footerMetrics || next.footerMetrics.fontSizePx === undefined)) {
      next.footerMetrics = {
        ...next.footerMetrics,
        ...plan.footerStyleHint,
      };
    }
    if (isInteriorSlide && plan.photoFraming && !next.photoFraming) {
      next.photoFraming = { ...plan.photoFraming };
    }
  }

  const els = slide.freeform?.elements || [];
  if (isInteriorSlide && slide.freeform?.backgroundColor && plan?.backdropPlan?.sharesDeckCanvas !== false) {
    const bgLum = parseHexLumaPlanner(slide.freeform.backgroundColor);
    const slideBgPolarity: 'light' | 'dark' | undefined =
      plan?.backdropPlan?.canvasPolarity ?? (bgLum !== null ? (bgLum < 125 ? 'dark' : 'light') : undefined);
    const matchesLockedPolarity =
      !next.canvasPolarity || !slideBgPolarity || next.canvasPolarity === slideBgPolarity;
    const explicitSharedHex = next.sharedInteriorCanvasHex?.trim();
    const explicitSharedLum = parseHexLumaPlanner(explicitSharedHex);
    const explicitSharedPolarity: 'light' | 'dark' | undefined =
      explicitSharedLum !== null ? (explicitSharedLum < 125 ? 'dark' : 'light') : undefined;
    const hasMatchingExplicitSharedCanvas = Boolean(
      explicitSharedHex &&
        explicitSharedPolarity &&
        (!next.canvasPolarity || next.canvasPolarity === explicitSharedPolarity),
    );
    if (hasMatchingExplicitSharedCanvas) {
      next.backgroundColorHex = explicitSharedHex;
    } else if (!next.backgroundColorHex || (isFirstInteriorLock && matchesLockedPolarity)) {
      next.backgroundColorHex = slide.freeform.backgroundColor;
    }
    if (!plan && !next.canvasPolarity && bgLum !== null) {
      next.canvasPolarity = bgLum < 125 ? 'dark' : 'light';
    }
  }

  const getEffFontSize = (e: FreeformElement): number =>
    e.fontSizePx ?? e.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
  const getEffFontFamily = (e: FreeformElement): string | undefined =>
    e.fontFamily || e.paragraphs?.[0]?.runs?.[0]?.fontFamily;
  const getEffColorHex = (e: FreeformElement): string | undefined =>
    e.colorHex || e.paragraphs?.[0]?.runs?.[0]?.colorHex;
  const getEffFontWeight = (e: FreeformElement): number | undefined => {
    const rawW = e.fontWeight ?? e.paragraphs?.[0]?.runs?.[0]?.fontWeight;
    if (typeof rawW === 'number' && Number.isFinite(rawW)) return Math.round(rawW / 100) * 100;
    const rawB = e.bold ?? e.paragraphs?.[0]?.runs?.[0]?.bold;
    if (typeof rawB === 'boolean') return rawB ? 700 : 400;
    return undefined;
  };
  const slideBgLum = parseHexLumaPlanner(slide.freeform?.backgroundColor);
  const chromeGuardCards = els.filter((c) => {
    if (
      c.kind !== 'shape' ||
      c.id.startsWith('scrim_') ||
      c.id.startsWith('bp_frame_') ||
      c.id.startsWith('bp_offline_') ||
      isTopRunningHeaderBarShape(c) ||
      c.w < 140 ||
      c.h < 64 ||
      (c.opacity ?? 1) < 0.4
    ) {
      return false;
    }
    // Full-height same-polarity background split panels (e.g. light sage right split `y=0..720`)
    // are Layer-1 canvas backdrops, NOT foreground cards protecting top running chrome.
    if (c.y <= 4 && c.h >= 680 && c.fillHex && slideBgLum !== null) {
      const pLum = parseHexLumaPlanner(c.fillHex);
      if (pLum !== null && Math.abs(pLum - slideBgLum) < 60) return false;
    }
    return true;
  });
  const chromeGuardPhotos = els.filter(
    (im) => im.kind === 'image' && !im.transparentAsset && im.w >= 120 && im.h >= 80,
  );
  const isInsideCardOrPhoto = (t: FreeformElement): boolean => {
    const plainT = (t.text || t.paragraphs?.[0]?.runs?.map((r) => r.text).join('') || '').trim();
    const effFsT = getEffFontSize(t);
    // Top-band page counters (`textRole === 'page-number'` or `0N / MM` at `y <= 92`) are NEVER
    // blocked by a split background panel group (`right_split_panel` / `right_bg_panel`) or photo.
    if (isTopBandPageCounterEl(t, effFsT, plainT)) {
      return false;
    }
    if (
      (t.groupId?.startsWith('card_grp_') || t.groupId?.startsWith('vlm_grp_')) &&
      !isTopRunningHeaderBarGroup(els, t.groupId) &&
      !isFullHeightSplitBackdropGroup(els, t.groupId, slideBgLum)
    ) {
      return true;
    }
    const cx = t.x + t.w * 0.5;
    const cy = t.y + t.h * 0.5;
    if (
      chromeGuardCards.some(
        (c) =>
          (c.zIndex ?? 0) < (t.zIndex ?? 10) &&
          cx >= c.x &&
          cx <= c.x + c.w &&
          cy >= c.y &&
          cy <= c.y + c.h,
      )
    ) {
      return true;
    }
    const isTopRunningBrandHeader =
      t.y >= 4 &&
      t.y <= 92 &&
      t.h <= 66 &&
      effFsT >= 8 &&
      effFsT <= 36 &&
      plainT.length >= 2 &&
      !plainT.includes('\n');
    if (isTopRunningBrandHeader) {
      return false;
    }
    return chromeGuardPhotos.some(
      (im) =>
        (im.zIndex ?? 0) < (t.zIndex ?? 10) &&
        cx >= im.x &&
        cx <= im.x + im.w &&
        cy >= im.y &&
        cy <= im.y + im.h,
    );
  };

  // Lock running header & footer chrome tokens from interior slides so header/footer typography, colors,
  // hairline rules, page counters, and vertical positions stay strictly consistent across the entire deck!
  // Bounds aligned with Rule 3 (header: y <= 92, h <= 66, fs <= 36 [page counter fs <= 48];
  // footer: y >= 636, h <= 66, fs <= 30 [page counter fs <= 40]).
  if (isInteriorSlide) {
    const getPlainTrimmed = (e: FreeformElement): string =>
      (e.text || e.paragraphs?.[0]?.runs?.map((r) => r.text).join('') || '').trim();
    const isPageCounterText = (txt: string): boolean => /^\d{1,2}\s*[/|｜]\s*\d{1,2}$/.test(txt);
    const resolveLocalBgHexForSlideEl = (t: FreeformElement): string | undefined => {
      const cx = t.x + t.w * 0.5;
      const cy = t.y + t.h * 0.5;
      let best: FreeformElement | undefined;
      let bestArea = Infinity;
      for (const s of els) {
        if (
          s.kind !== 'shape' ||
          s.id.startsWith('scrim_') ||
          !s.fillHex ||
          s.fill?.type === 'none' ||
          (s.opacity ?? 1) < 0.65 ||
          (s.zIndex ?? 0) >= (t.zIndex ?? 10)
        ) {
          continue;
        }
        if (cx >= s.x && cx <= s.x + s.w && cy >= s.y && cy <= s.y + s.h) {
          const area = s.w * s.h;
          if (area < bestArea) {
            bestArea = area;
            best = s;
          }
        }
      }
      return best?.fillHex || slide.freeform?.backgroundColor || next.backgroundColorHex;
    };
    const resolvePrimaryChromeRunStyle = (
      e: FreeformElement,
      isCounter: boolean,
    ): {
      fontFamily?: string;
      fontWeight?: number;
      colorHex?: string;
    } => {
      const localBgHex = resolveLocalBgHexForSlideEl(e);
      const nonEmptyRuns = (e.paragraphs || [])
        .flatMap((p) => p.runs || [])
        .filter((r) => (r.text || '').trim().length > 0);
      const fallbackFam = getEffFontFamily(e);
      const fallbackFw = getEffFontWeight(e);
      const fallbackCol = getEffColorHex(e)?.toUpperCase();
      if (nonEmptyRuns.length >= 2) {
        const scored = nonEmptyRuns.map((r, idx) => {
          const col = (r.colorHex || fallbackCol || '').toUpperCase();
          const ratio = col ? computeWcagContrastRatio(col, localBgHex) : null;
          const safe = col ? isSafeChromeColorForBg(col, localBgHex) : false;
          const fw =
            typeof r.fontWeight === 'number' && Number.isFinite(r.fontWeight)
              ? Math.round(r.fontWeight / 100) * 100
              : typeof r.bold === 'boolean'
                ? r.bold
                  ? 700
                  : 400
                : fallbackFw;
          const fam = r.fontFamily || fallbackFam;
          const isLeadingNum = /^\d{1,2}(?:\s*[/|｜]\s*)?$/.test((r.text || '').trim());
          return { r, idx, col, ratio: ratio ?? 0, safe, fw, fam, isLeadingNum };
        });
        const safeRuns = scored.filter((s) => s.safe && s.col);
        const picked =
          (isCounter ? safeRuns.find((s) => s.isLeadingNum) : undefined) ??
          [...safeRuns].sort(
            (a, b) =>
              b.ratio - a.ratio ||
              (b.fw ?? 400) - (a.fw ?? 400) ||
              (b.r.text || '').trim().length - (a.r.text || '').trim().length ||
              a.idx - b.idx,
          )[0] ??
          (isCounter ? scored.find((s) => s.isLeadingNum) ?? scored[0] : undefined);
        if (picked) {
          return {
            fontFamily: picked.fam,
            fontWeight: picked.fw,
            colorHex: picked.safe ? picked.col : undefined,
          };
        }
      }
      return {
        fontFamily: fallbackFam,
        fontWeight: fallbackFw,
        colorHex:
          fallbackCol && isSafeChromeColorForBg(fallbackCol, localBgHex) ? fallbackCol : undefined,
      };
    };

    const isPageCounterEl = (e: FreeformElement): boolean =>
      isExplicitPageNumberRole(e.textRole) || isPageCounterText(getPlainTrimmed(e));
    const hdrCandidates = els.filter((e) => {
      if (e.kind !== 'text' || e.verticalText || e.textStroke || e.y < 4 || e.y > 92 || e.h > 66) return false;
      const plain = getPlainTrimmed(e);
      const isCnt = isPageCounterEl(e);
      if (plain.length < 2 && !isCnt) return false;
      const fs = getEffFontSize(e);
      const maxFs = isCnt ? 48 : 36;
      if (fs < 8 || fs > maxFs) return false;
      if (isInsideCardOrPhoto(e)) return false;
      return true;
    });
    const hdrTextCand = [...hdrCandidates].sort((a, b) => {
      // Prefer running header brand/kicker text over top-right page counter ("02 / 09")
      const aCounter = isPageCounterEl(a) ? 1 : 0;
      const bCounter = isPageCounterEl(b) ? 1 : 0;
      if (aCounter !== bCounter) return aCounter - bCounter;
      return a.y - b.y || a.x - b.x;
    })[0];
    const hdrCounterCand = hdrCandidates
      .filter((e) => isPageCounterEl(e))
      .sort((a, b) => b.x - a.x || a.y - b.y)[0];
    const hdrRuleCand = els.find(
      (e) =>
        (e.kind === 'line' || (e.kind === 'shape' && e.h <= 2.5)) &&
        e.y >= 24 &&
        e.y <= 98 &&
        e.w >= 460 &&
        !e.id.startsWith('scrim_') &&
        !e.id.includes('progress'),
    );
    if (hdrTextCand || hdrCounterCand || hdrRuleCand) {
      const hm = { ...(next.headerMetrics || {}) };
      const hasLockedNativeHeader = Boolean(next.headerMetricsLockedFromSlide);
      const canLockHeader = isFirstInteriorLock || !hasLockedNativeHeader;
      if (canLockHeader && (hdrTextCand || hdrCounterCand) && !hdrRuleCand && !hasLockedNativeHeader) {
        // Clear stale MasterTemplate rule defaults when the first real interior slide uses a rule-free/banner header
        delete hm.ruleY;
        delete hm.ruleColorHex;
        delete hm.ruleBorderWidthPx;
        hm.hasRule = false;
      }
      if (hdrTextCand) {
        const isOnlyCounter = isPageCounterText(getPlainTrimmed(hdrTextCand));
        const primaryHdrStyle = resolvePrimaryChromeRunStyle(hdrTextCand, isOnlyCounter);
        const fam = primaryHdrStyle.fontFamily;
        const fs = getEffFontSize(hdrTextCand);
        const fw = primaryHdrStyle.fontWeight;
        const col = primaryHdrStyle.colorHex;
        if (!isOnlyCounter) {
          // Normalize unspaced/half-spaced pipe separators ("A|B" -> "A | B") directly on the anchor slide too!
          normalizeRunningChromePipeSpacing(hdrTextCand, els, fs);
          if ((canLockHeader || !hm.fontFamily) && fam) {
            hm.fontFamily = isSerifFamilyName(fam) ? 'serif' : 'sans';
          }
          if ((canLockHeader || hm.fontSizePx === undefined) && fs > 0) {
            hm.fontSizePx = Math.round(fs);
          }
          if ((canLockHeader || hm.fontWeight === undefined) && fw !== undefined) {
            hm.fontWeight = fw;
          }
          if ((canLockHeader || !hm.textColorHex) && col) {
            hm.textColorHex = col.toUpperCase();
          } else if (canLockHeader && !hasLockedNativeHeader && next.headerMetricsFromMasterSeedOnly && !col) {
            delete hm.textColorHex;
          }
          if (canLockHeader || hm.yPx === undefined) {
            hm.yPx = Math.round(hdrTextCand.y);
          }
        } else {
          if (canLockHeader && !hasLockedNativeHeader && next.headerMetricsFromMasterSeedOnly) {
            delete hm.fontFamily;
            delete hm.fontSizePx;
            delete hm.fontWeight;
            delete hm.textColorHex;
            delete hm.yPx;
          }
          if (hm.yPx === undefined) hm.yPx = Math.round(hdrTextCand.y);
          if (!hm.textColorHex && col) hm.textColorHex = col.toUpperCase();
        }
      }
      if (hdrCounterCand) {
        const canLockCounter = isFirstInteriorLock || !hasLockedNativeHeader || hm.pageCounterFontSizePx === undefined;
        const primaryCounterStyle = resolvePrimaryChromeRunStyle(hdrCounterCand, true);
        const cFam = primaryCounterStyle.fontFamily;
        const cFs = getEffFontSize(hdrCounterCand);
        const cFw = primaryCounterStyle.fontWeight;
        const cCol = primaryCounterStyle.colorHex;
        const cTxt = getPlainTrimmed(hdrCounterCand);
        const cm = cTxt.match(/^(\d{1,2})\s*([/|｜])\s*(\d{1,2})$/);
        const inferredZeroPad = cm ? cm[1].length >= 2 || cm[3].length >= 2 : true;
        if (canLockCounter || hm.pageCounterZeroPad === undefined) {
          hm.pageCounterZeroPad = inferredZeroPad;
        }
        // Normalize "02/09" -> "02 / 09" cleanly on the first interior anchor slide BEFORE locking pageCounterXPx!
        normalizePageCounterSpacing(hdrCounterCand, cFs, {
          zeroPad: hm.pageCounterZeroPad !== false,
        });
        if (hdrCounterCand.x + hdrCounterCand.w > 1272 && hdrCounterCand.x >= 800) {
          hdrCounterCand.x = Math.max(800, Math.round(1272 - hdrCounterCand.w));
        }
        if ((canLockCounter || !hm.pageCounterFontFamily) && cFam) {
          hm.pageCounterFontFamily = isMonoFamilyName(cFam)
            ? 'mono'
            : isSerifFamilyName(cFam)
              ? 'serif'
              : 'sans';
        }
        if ((canLockCounter || hm.pageCounterFontSizePx === undefined) && cFs > 0) {
          hm.pageCounterFontSizePx = Math.round(cFs);
        }
        if ((canLockCounter || hm.pageCounterFontWeight === undefined) && cFw !== undefined) {
          hm.pageCounterFontWeight = cFw;
        }
        if ((canLockCounter || !hm.pageCounterColorHex) && cCol) {
          hm.pageCounterColorHex = cCol.toUpperCase();
        } else if (canLockCounter && !hasLockedNativeHeader && next.headerMetricsFromMasterSeedOnly && !cCol) {
          delete hm.pageCounterColorHex;
        }
        if (canLockCounter || hm.pageCounterXPx === undefined) {
          hm.pageCounterXPx = Math.round(hdrCounterCand.x);
        }
        if (canLockCounter || hm.pageCounterYPx === undefined) {
          hm.pageCounterYPx = Math.round(hdrCounterCand.y);
        }
        if (canLockCounter || !hm.pageCounterAlign) {
          hm.pageCounterAlign = hdrCounterCand.align || 'left';
        }
      }
      if (
        typeof hm.fontSizePx === 'number' &&
        typeof hm.pageCounterFontSizePx === 'number' &&
        hm.fontSizePx > 0 &&
        hm.pageCounterFontSizePx > 0 &&
        hm.pageCounterFontSizePx !== hm.fontSizePx &&
        (typeof hm.yPx !== 'number' ||
          typeof hm.pageCounterYPx !== 'number' ||
          Math.abs(hm.yPx - hm.pageCounterYPx) <= 24) &&
        Math.abs(hm.fontSizePx - hm.pageCounterFontSizePx) <= 3
      ) {
        hm.pageCounterFontSizePx = hm.fontSizePx;
      }
      if (hdrRuleCand) {
        hm.hasRule = true;
        if (isFirstInteriorLock || hm.ruleY === undefined) hm.ruleY = Math.round(hdrRuleCand.y);
        const rHex = hdrRuleCand.borderHex || hdrRuleCand.fillHex;
        if ((isFirstInteriorLock || !hm.ruleColorHex) && rHex) hm.ruleColorHex = rHex.toUpperCase();
        const rBw =
          hdrRuleCand.kind === 'line'
            ? hdrRuleCand.borderWidthPx
            : hdrRuleCand.h > 0 && hdrRuleCand.h <= 4
              ? hdrRuleCand.h
              : undefined;
        if (
          (isFirstInteriorLock || hm.ruleBorderWidthPx === undefined) &&
          typeof rBw === 'number' &&
          Number.isFinite(rBw) &&
          rBw >= 0.5
        ) {
          hm.ruleBorderWidthPx = Number(Math.min(4, rBw).toFixed(1));
        }
        if (isFirstInteriorLock || hm.heightPx === undefined) hm.heightPx = Math.round(hdrRuleCand.y);
      }
      if (hdrTextCand || hdrCounterCand) {
        next.headerMetricsLockedFromSlide = true;
        next.headerMetricsFromMasterSeedOnly = false;
      }
      if (Object.keys(hm).length > 0) {
        next.headerMetrics = hm;
      }
    }

    const ftrTextCand = els
      .filter((e) => {
        if (e.kind !== 'text' || e.verticalText || e.textStroke || e.y < 636 || e.y > 714 || e.h > 66) return false;
        const plain = getPlainTrimmed(e);
        if (plain.length < 2) return false;
        const fs = getEffFontSize(e);
        const maxFs = isPageCounterText(plain) ? 40 : 30;
        if (fs < 8 || fs > maxFs) return false;
        if (isInsideCardOrPhoto(e)) return false;
        return true;
      })
      .sort((a, b) => a.y - b.y || a.x - b.x)[0];
    const ftrRuleCand = els.find(
      (e) =>
        (e.kind === 'line' || (e.kind === 'shape' && e.h <= 2.5)) &&
        e.y >= 628 &&
        e.y <= 700 &&
        e.w >= 460 &&
        !e.id.startsWith('scrim_') &&
        !e.id.includes('progress'),
    );
    if (ftrTextCand || ftrRuleCand) {
      const fm = { ...(next.footerMetrics || {}) };
      if (ftrTextCand) {
        const fTxt = getPlainTrimmed(ftrTextCand);
        const primaryFtrStyle = resolvePrimaryChromeRunStyle(ftrTextCand, isPageCounterText(fTxt));
        const fam = primaryFtrStyle.fontFamily;
        const fs = getEffFontSize(ftrTextCand);
        const col = primaryFtrStyle.colorHex;
        if ((isFirstInteriorLock || !fm.fontFamily) && fam) {
          fm.fontFamily = isSerifFamilyName(fam) ? 'serif' : 'sans';
        }
        if ((isFirstInteriorLock || fm.fontSizePx === undefined) && fs > 0) {
          fm.fontSizePx = Math.round(fs);
        }
        if ((isFirstInteriorLock || !fm.textColorHex) && col) {
          fm.textColorHex = col.toUpperCase();
        }
        if (isFirstInteriorLock || fm.yPx === undefined) {
          fm.yPx = Math.round(ftrTextCand.y);
        }
        if (!fm.brandLabel && fTxt && !isPageCounterText(fTxt)) {
          fm.brandLabel = fTxt.slice(0, 32);
        }
      }
      if (ftrRuleCand) {
        fm.hasRule = true;
        if (isFirstInteriorLock || fm.ruleY === undefined) fm.ruleY = Math.round(ftrRuleCand.y);
        const rHex = ftrRuleCand.borderHex || ftrRuleCand.fillHex;
        if ((isFirstInteriorLock || !fm.ruleColorHex) && rHex) fm.ruleColorHex = rHex.toUpperCase();
        const fBw =
          ftrRuleCand.kind === 'line'
            ? ftrRuleCand.borderWidthPx
            : ftrRuleCand.h > 0 && ftrRuleCand.h <= 4
              ? ftrRuleCand.h
              : undefined;
        if (
          (isFirstInteriorLock || fm.ruleBorderWidthPx === undefined) &&
          typeof fBw === 'number' &&
          Number.isFinite(fBw) &&
          fBw >= 0.5
        ) {
          fm.ruleBorderWidthPx = Number(Math.min(4, fBw).toFixed(1));
        }
        if (isFirstInteriorLock || fm.heightPx === undefined) fm.heightPx = Math.max(24, Math.round(720 - ftrRuleCand.y));
      }
      if (Object.keys(fm).length > 0) {
        next.footerMetrics = fm;
      }
    }
  }

  // Lock interior card tokens (radius, border, fill, shadow) from the first content slide with cards
  if (isInteriorSlide && next.cardStyle.radiusPx === undefined) {
    const cards = els.filter(
      (e) =>
        e.kind === 'shape' &&
        !e.id.startsWith('scrim_') &&
        !e.id.startsWith('bp_offline_') &&
        !e.id.startsWith('bp_frame_') &&
        e.w >= 160 &&
        e.h >= 72 &&
        e.w <= 660 &&
        (e.opacity ?? 1) >= 0.4,
    );
    if (cards.length >= 2) {
      const medR = medianNum(cards.map((c) => c.radiusPx ?? 0));
      const medBw = medianNum(cards.map((c) => c.borderWidthPx ?? 0));
      if (medR !== undefined) next.cardStyle.radiusPx = Math.round(medR);
      if (medBw !== undefined) next.cardStyle.borderWidthPx = Number(medBw.toFixed(1));
      const cardFills = cards.map((c) => c.fillHex?.trim()).filter((h): h is string => Boolean(h));
      const cardBorders = cards
        .filter((c) => c.borderHex && (c.borderWidthPx ?? 0) > 0)
        .map((c) => c.borderHex!.trim());
      // Only lock a single shared card fill/border when sibling cards share one uniform surface
      // (NEVER flatten intentionally multi-hue/contrast card palettes with RGB dist > 26 or hue delta > 15°!)
      if (cardFills.length > 0 && !hasDistinctMultiHueColors(cardFills, 26, 15)) {
        next.cardStyle.fillHex = cardFills[0].toUpperCase();
      } else if (hasDistinctMultiHueColors(cardFills, 26, 15)) {
        delete next.cardStyle.fillHex;
      }
      if (cardBorders.length > 0 && !hasDistinctMultiHueColors(cardBorders, 26, 15)) {
        next.cardStyle.borderHex = cardBorders[0].toUpperCase();
      } else if (hasDistinctMultiHueColors(cardBorders, 26, 15)) {
        delete next.cardStyle.borderHex;
      }
      next.cardStyle.hasShadow = cards.some((c) => Boolean(c.shadow));
      const firstPreset = cards.find((c) => c.surfacePreset)?.surfacePreset;
      if (firstPreset) next.cardStyle.surfacePreset = firstPreset;

      // Also lock card heading font weight & size from children inside cards
      const cardHeadWeights: number[] = [];
      const cardHeadSizes: number[] = [];
      for (const c of cards) {
        const kids = els
          .filter(
            (t) =>
              t.kind === 'text' &&
              !t.verticalText &&
              t.x >= c.x - 6 &&
              t.x + t.w <= c.x + c.w + 16 &&
              t.y >= c.y - 6 &&
              t.y + t.h <= c.y + c.h + 16 &&
              !/^#?0?\d{1,2}\.?$/.test((t.text || '').trim()),
          )
          .sort((a, b) => a.y - b.y || a.x - b.x);
        if (kids[0]) {
          const w0 = kids[0].fontWeight ?? (kids[0].bold ? 700 : 400);
          const s0 = kids[0].fontSizePx ?? kids[0].paragraphs?.[0]?.runs?.[0]?.fontSizePx;
          cardHeadWeights.push(w0);
          if (typeof s0 === 'number') cardHeadSizes.push(s0);
        }
      }
      const medW = medianNum(cardHeadWeights);
      const medS = medianNum(cardHeadSizes);
      if (medW !== undefined) next.typography.cardHeadingFontWeight = Math.round(medW / 100) * 100;
      if (medS !== undefined) next.typography.cardHeadingFontSizePx = Math.round(medS);
    }
  }

  // Lock interior headline, sharedPageHeading, body font metrics & symmetric sharedNativeFrame from anchor interior slide
  if (isInteriorSlide) {
    // 1) Symmetric native geometric outer frame lock (A2): symmetrize minor <=36px margin drift
    // and write back onto the anchor slide itself so all interior slides share bit-identical centered frames!
    // Only lock when `plan` is null or `plan.backdropPlan.reusesSharedDeckFrame !== false`, and recognize
    // offline `bp_offline_inner_board` alongside `bp_frame_inner_canvas*`.
    const allowSharedNativeFrameLock = !plan || plan.backdropPlan.reusesSharedDeckFrame !== false;
    if (!next.sharedNativeFrame && allowSharedNativeFrameLock) {
      const frameEl = els.find(
        (e) =>
          e.kind === 'shape' &&
          (e.id.startsWith('bp_frame_inner_canvas') || e.id === 'bp_offline_inner_board') &&
          e.w >= 900 &&
          e.h >= 500,
      );
      if (frameEl) {
        let fx = Math.round(frameEl.x);
        let fy = Math.round(frameEl.y);
        let fw = Math.round(frameEl.w);
        let fh = Math.round(frameEl.h);
        const insideAnchorContent = els.filter(
          (c) =>
            c !== frameEl &&
            !c.id.startsWith('scrim_') &&
            !c.id.startsWith('bp_frame_') &&
            !c.id.startsWith('bp_offline_') &&
            !(c.kind === 'shape' && c.w >= 900 && c.h >= 500) &&
            c.x >= frameEl.x - 4 &&
            c.x + c.w <= frameEl.x + frameEl.w + 4 &&
            c.y >= frameEl.y - 4 &&
            c.y + c.h <= frameEl.y + frameEl.h + 4,
        );
        const leftMargin = fx;
        const rightMargin = 1280 - (fx + fw);
        if (leftMargin >= 0 && rightMargin >= 0 && Math.abs(leftMargin - rightMargin) <= 36) {
          const insetX = Math.max(0, Math.round((leftMargin + rightMargin) / 2));
          const candX = insetX;
          const candW = 1280 - 2 * insetX;
          const clipsX = insideAnchorContent.some(
            (c) =>
              (c.x < candX - 2 && c.x >= frameEl.x - 2) ||
              (c.x + c.w > candX + candW + 2 && c.x + c.w <= frameEl.x + frameEl.w + 2),
          );
          if (!clipsX) {
            fx = candX;
            fw = candW;
          }
        }
        const topMargin = fy;
        const bottomMargin = 720 - (fy + fh);
        if (topMargin >= 0 && bottomMargin >= 0 && Math.abs(topMargin - bottomMargin) <= 36) {
          const insetY = Math.max(0, Math.round((topMargin + bottomMargin) / 2));
          const candY = insetY;
          const candH = 720 - 2 * insetY;
          const clipsY = insideAnchorContent.some(
            (c) =>
              (c.y < candY - 2 && c.y >= frameEl.y - 2) ||
              (c.y + c.h > candY + candH + 2 && c.y + c.h <= frameEl.y + frameEl.h + 2),
          );
          if (!clipsY) {
            fy = candY;
            fh = candH;
          }
        }
        const shapeKind: 'rect' | 'roundRect' =
          frameEl.shapeKind === 'roundRect' || (frameEl.radiusPx ?? 0) > 2 ? 'roundRect' : 'rect';
        const radiusPx = shapeKind === 'roundRect' ? Math.max(0, Math.round(frameEl.radiusPx ?? 0)) : 0;
        const borderWidthPx =
          typeof frameEl.borderWidthPx === 'number' && frameEl.borderWidthPx > 0
            ? Number(frameEl.borderWidthPx.toFixed(1))
            : undefined;
        const fillHex = frameEl.fillHex ? frameEl.fillHex.toUpperCase() : undefined;
        const borderHex = frameEl.borderHex ? frameEl.borderHex.toUpperCase() : undefined;

        next.sharedNativeFrame = {
          x: fx,
          y: fy,
          w: fw,
          h: fh,
          ...(fillHex ? { fillHex } : {}),
          ...(borderHex ? { borderHex } : {}),
          ...(borderWidthPx !== undefined ? { borderWidthPx } : {}),
          radiusPx,
          shapeKind,
        };

        // Write symmetrized frame back onto anchor slide so anchor itself is perfectly centered
        frameEl.x = fx;
        frameEl.y = fy;
        frameEl.w = fw;
        frameEl.h = fh;
        frameEl.shapeKind = shapeKind;
        delete frameEl.svgPath;
        frameEl.radiusPx = radiusPx;
        if (fillHex) {
          frameEl.fillHex = fillHex;
          if (frameEl.fill && frameEl.fill.type === 'solid') {
            frameEl.fill = { ...frameEl.fill, colorHex: fillHex };
          }
        }
        if (borderHex) frameEl.borderHex = borderHex;
        if (borderWidthPx !== undefined) frameEl.borderWidthPx = borderWidthPx;
      }
    }

    const expectsSerifHeading =
      next.typography.headingStyle === 'serif' ||
      plan?.typographySystem?.headingStyle === 'serif' ||
      slide.freeform?.vlmAudit?.typographySystem?.headingStyle === 'serif';
    const serifHeadingFallback =
      (next.typography.editorialFont?.includes(',') &&
      isSerifFamilyName(next.typography.editorialFont) &&
      !isCalligraphyFamilyName(next.typography.editorialFont)
        ? next.typography.editorialFont
        : undefined) ||
      (next.typography.headingFont?.includes(',') &&
      isSerifFamilyName(next.typography.headingFont) &&
      !isCalligraphyFamilyName(next.typography.headingFont)
        ? next.typography.headingFont
        : undefined) ||
      CANONICAL_SERIF_STACK;
    const isBareSansOverride = (fam?: string): boolean =>
      Boolean(fam && /^['"]?\s*(?:microsoft\s+yahei|微软雅黑)\s*['"]?$/i.test(fam.trim()));

    const texts = els.filter((e) => e.kind === 'text' && !e.verticalText && getEffFontSize(e) > 0);
    const anchorTopTitle =
      texts.length > 0
        ? [...texts]
            .filter((t) => t.y <= 210 && getEffFontSize(t) >= 28)
            .sort((a, b) => getEffFontSize(b) - getEffFontSize(a))[0]
        : undefined;
    if (next.typography.titleFontSizePx === undefined && anchorTopTitle) {
      const effTitleFs = getEffFontSize(anchorTopTitle);
      if (effTitleFs > 0) {
        next.typography.titleFontSizePx = Math.round(effTitleFs);
        const fam = getEffFontFamily(anchorTopTitle);
        if (fam && !(expectsSerifHeading && (!isSerifFamilyName(fam) || isBareSansOverride(fam)))) {
          next.typography.headingFont = fam;
        }
      }
    }

    // 2) Interior top page heading lock (A2): locks fontSizePx / fontWeight / colorHex / fontFamily / align
    // Excludes standalone decorative numerals ("01") and headings inside large body cards (h > 120),
    // while keeping headings inside top header pills/banners (h <= 120, e.g. "01 | 游戏核心玩法").
    let anchorTopHeading: FreeformElement | undefined;
    if (texts.length > 0) {
      const largeContentCards = els.filter(
        (s) =>
          s.kind === 'shape' &&
          !s.id.startsWith('scrim_') &&
          !s.id.startsWith('bp_frame_') &&
          !s.id.startsWith('bp_offline_') &&
          !s.id.startsWith('vlm_cont_pill_') &&
          !s.id.startsWith('vlm_cont_banner_') &&
          s.shapeKind !== 'pill' &&
          s.w >= 160 &&
          s.h > 120 &&
          (s.opacity ?? 1) >= 0.4,
      );
      const isEligiblePageHeading = (t: FreeformElement): boolean => {
        if (t.y > 160 || getEffFontSize(t) < 36 || t.textStroke) return false;
        const plain = getElementPlainTrimmedText(t);
        if (!plain || /^#?0?\d{1,3}[./|]?$/.test(plain) || isStandaloneKpiNumeralText(plain)) return false;
        const cx = t.x + t.w * 0.5;
        const cy = t.y + t.h * 0.5;
        const inLargeCard = largeContentCards.some(
          (c) =>
            (c.zIndex ?? 0) < (t.zIndex ?? 10) &&
            cx >= c.x &&
            cx <= c.x + c.w &&
            cy >= c.y &&
            cy <= c.y + c.h,
        );
        return !inLargeCard;
      };
      const explicitAnchorTitles = texts.filter(
        (t) => !t.textStroke && normalizeSemanticTextRole(t.textRole) === 'primary-title',
      );
      anchorTopHeading = (
        explicitAnchorTitles.length > 0
          ? explicitAnchorTitles
          : texts.filter((t) => !normalizeSemanticTextRole(t.textRole) && isEligiblePageHeading(t))
      ).sort((a, b) => getEffFontSize(b) - getEffFontSize(a) || a.y - b.y)[0];
      if (!next.sharedPageHeading && anchorTopHeading) {
        const hFs = Math.round(getEffFontSize(anchorTopHeading));
        const hFw = anchorTopHeading.fontWeight ?? (anchorTopHeading.bold ? 700 : 400);
        // For multi-run headings (e.g. colored "01 |" + main title), extract color from the longest run
        let hCol = getEffColorHex(anchorTopHeading)?.toUpperCase();
        const allRuns = anchorTopHeading.paragraphs?.flatMap((p) => p.runs) || [];
        if (allRuns.length >= 2) {
          const dominantRun = [...allRuns]
            .filter((r) => Boolean(r.colorHex && (r.text || '').trim().length > 0))
            .sort((a, b) => (b.text || '').trim().length - (a.text || '').trim().length)[0];
          if (dominantRun?.colorHex) hCol = dominantRun.colorHex.toUpperCase();
        }
        const rawHFam = getEffFontFamily(anchorTopHeading);
        // Protect deck/slide-locked Serif display headings from bare 'Microsoft YaHei' / sans QA corruption!
        const hFam =
          expectsSerifHeading && (!rawHFam || !isSerifFamilyName(rawHFam) || isBareSansOverride(rawHFam))
            ? serifHeadingFallback
            : rawHFam;
        if (hFs >= 36 && hCol) {
          next.sharedPageHeading = {
            fontSizePx: hFs,
            fontWeight: hFw,
            colorHex: hCol,
            ...(hFam ? { fontFamily: hFam } : {}),
            ...(anchorTopHeading.align ? { align: anchorTopHeading.align } : {}),
          };
        }
      }
    }

    if (next.typography.bodyFontSizePx === undefined && texts.length >= 2) {
      const bodySizes = texts
        .filter((t) => getEffFontSize(t) >= 12 && getEffFontSize(t) <= 22)
        .map((t) => getEffFontSize(t));
      const medB = medianNum(bodySizes);
      if (medB !== undefined) next.typography.bodyFontSizePx = Math.round(medB);
    }

    // 3) Infer & lock headingStyle / bodyStyle / numeralStyle from anchor interior slide when VLM omitted subfields
    const classifyExplicitFontStyle = (fam?: string): 'serif' | 'sans' | undefined => {
      const trimmed = fam?.trim();
      if (!trimmed || isCalligraphyFamilyName(trimmed) || isMonoFamilyName(trimmed)) return undefined;
      return isSerifFamilyName(trimmed) ? 'serif' : 'sans';
    };
    const getDominantRunFam = (e: FreeformElement): string | undefined => {
      const runs = (e.paragraphs || [])
        .flatMap((p) => p.runs || [])
        .filter((r) => (r.text || '').trim().length > 0);
      if (runs.length >= 2) {
        const dom = [...runs].sort((a, b) => (b.text || '').trim().length - (a.text || '').trim().length)[0];
        if (dom?.fontFamily) return dom.fontFamily;
      }
      return getEffFontFamily(e);
    };
    if (!next.typography.headingStyle) {
      const headFam =
        next.sharedPageHeading?.fontFamily ||
        (anchorTopHeading ? getDominantRunFam(anchorTopHeading) : undefined) ||
        (anchorTopTitle && anchorTopTitle.y > 92 ? getDominantRunFam(anchorTopTitle) : undefined);
      const inferredHead = classifyExplicitFontStyle(headFam);
      if (inferredHead) next.typography.headingStyle = inferredHead;
    }
    if (!next.typography.bodyStyle && texts.length > 0) {
      let bodySerif = 0;
      let bodySans = 0;
      for (const t of texts) {
        if (t === anchorTopHeading || t.textStroke) continue;
        const fs = getEffFontSize(t);
        if (fs < 12 || fs > 32 || t.y <= 92 || t.y >= 636) continue;
        const plain = getElementPlainTrimmedText(t);
        if (!plain || /^#?0?\d{1,3}[./|]?$/.test(plain) || isStandaloneKpiNumeralText(plain)) continue;
        const st = classifyExplicitFontStyle(getDominantRunFam(t));
        if (st === 'serif') bodySerif++;
        else if (st === 'sans') bodySans++;
      }
      if (bodySerif + bodySans > 0) {
        next.typography.bodyStyle = bodySerif > bodySans ? 'serif' : 'sans';
      }
    }
    if (!next.typography.numeralStyle && texts.length > 0) {
      let numSerif = 0;
      let numSans = 0;
      for (const t of texts) {
        if (t.textStroke || t.y <= 92 || t.y >= 636) continue;
        const fs = getEffFontSize(t);
        const plain = getElementPlainTrimmedText(t);
        if (
          (isStandaloneKpiNumeralText(plain) && fs >= 18) ||
          (/^([•·]\s*)?0?\d{1,2}[.、]?$/.test(plain) && fs >= 16)
        ) {
          const st = classifyExplicitFontStyle(getEffFontFamily(t));
          if (st === 'serif') numSerif++;
          else if (st === 'sans') numSans++;
        } else if (t.paragraphs) {
          for (const p of t.paragraphs) {
            if (p.runs.length >= 2 && /^([•·]\s*)?0?\d{1,2}[.、]?\s*$/.test(p.runs[0].text || '')) {
              const st = classifyExplicitFontStyle(p.runs[0].fontFamily || t.fontFamily);
              if (st === 'serif') numSerif++;
              else if (st === 'sans') numSans++;
            }
          }
        }
      }
      if (numSerif + numSans > 0) {
        next.typography.numeralStyle = numSerif > numSans ? 'serif' : 'sans';
      }
    }
  }

  // Lock shared Layer-0 frame plate if generated
  if (sharedFrame?.plateUrl && !next.sharedFramePlate?.plateUrl) {
    next.sharedFramePlate = {
      plateUrl: sharedFrame.plateUrl,
      ...(sharedFrame.innerBoardBox ? { innerBoardBox: { ...sharedFrame.innerBoardBox } } : {}),
      ...(sharedFrame.topPlaqueBox ? { topPlaqueBox: { ...sharedFrame.topPlaqueBox } } : {}),
    };
  }

  // NEVER push cover (0), closing-cta, or section-divider into lockedFromSlideIndices —
  // ONLY genuine interior content slides lock interior deck memory!
  if (isInteriorSlide && !next.lockedFromSlideIndices.includes(slideIndex)) {
    next.lockedFromSlideIndices.push(slideIndex);
  }
  return next;
}

export function summarizeDeckDesignMemoryForPrompt(memory?: DeckDesignMemory | null): string {
  if (
    !memory ||
    (memory.lockedFromSlideIndices.length === 0 &&
      !memory.headerMetrics &&
      !memory.footerMetrics &&
      !memory.sharedNativeFrame &&
      !memory.sharedPageHeading)
  ) {
    return '';
  }
  const summary = {
    visualStyle: memory.visualStyle,
    canvasPolarity: memory.canvasPolarity,
    backgroundColorHex: memory.backgroundColorHex,
    ...(memory.sharedInteriorCanvasHex ? { sharedInteriorCanvasHex: memory.sharedInteriorCanvasHex } : {}),
    ...(memory.allowDistinctCoverCanvas !== undefined
      ? { allowDistinctCoverCanvas: memory.allowDistinctCoverCanvas }
      : {}),
    accentHex: memory.accentHex,
    typography: {
      ...(memory.typography.headingFont ? { headingFont: memory.typography.headingFont } : {}),
      ...(memory.typography.bodyFont ? { bodyFont: memory.typography.bodyFont } : {}),
      ...(memory.typography.editorialFont ? { editorialFont: memory.typography.editorialFont } : {}),
      ...(memory.typography.numeralFont ? { numeralFont: memory.typography.numeralFont } : {}),
      headingStyle: memory.typography.headingStyle,
      bodyStyle: memory.typography.bodyStyle,
      numeralStyle: memory.typography.numeralStyle,
      kickerStyle: memory.typography.kickerStyle,
      titleFontSizePx: memory.typography.titleFontSizePx,
      cardHeadingFontWeight: memory.typography.cardHeadingFontWeight,
    },
    cardStyle: memory.cardStyle,
    headerMetrics: memory.headerMetrics,
    footerMetrics: memory.footerMetrics,
    photoFraming: memory.photoFraming,
    ...(memory.sharedNativeFrame ? { sharedNativeFrame: memory.sharedNativeFrame } : {}),
    ...(memory.sharedPageHeading ? { sharedPageHeading: memory.sharedPageHeading } : {}),
    hasSharedFramePlate: Boolean(memory.sharedFramePlate?.plateUrl),
    lockedFromSlideIndices: memory.lockedFromSlideIndices,
  };
  return `Locked Cross-Slide Deck Design Memory (MAINTAIN STRICT CONSISTENCY across slides for shared canvas, sharedNativeFrame, sharedPageHeading, header/footer chrome & typography; preserve slide-specific multi-hue/contrast card fills & accent borders visible in Image 1): ${JSON.stringify(summary)}`;
}

export function applyDeckDesignMemoryToSlide(
  elements: FreeformElement[],
  memory: DeckDesignMemory | null | undefined,
  isContentSlide: boolean,
  ds: DesignSystem,
  options?: {
    ocrLocalBgHexById?: Record<string, string>;
    preserveCoverSerifHeading?: boolean;
  },
): { elements: FreeformElement[]; harmonizedCount: number } {
  if (
    !memory ||
    (memory.lockedFromSlideIndices.length === 0 &&
      !memory.headerMetrics &&
      !memory.footerMetrics &&
      !memory.sharedNativeFrame &&
      !memory.sharedPageHeading)
  ) {
    return { elements, harmonizedCount: 0 };
  }
  let harmonizedCount = 0;
  const pickCanonicalSerifStack = (cands: Array<string | undefined>): string => {
    for (const raw of cands) {
      const t = raw?.trim();
      if (t && t.includes(',') && isSerifFamilyName(t) && !isCalligraphyFamilyName(t)) return t;
    }
    return CANONICAL_SERIF_STACK;
  };
  const pickCanonicalSansStack = (cands: Array<string | undefined>): string => {
    for (const raw of cands) {
      const t = raw?.trim();
      if (t && t.includes(',') && !isSerifFamilyName(t) && !isCalligraphyFamilyName(t) && !isMonoFamilyName(t)) return t;
    }
    return CANONICAL_SANS_STACK;
  };
  const serifStack = pickCanonicalSerifStack([
    memory.typography.editorialFont,
    memory.typography.headingFont,
    ds.typography.editorialFont,
  ]);
  const sansStack = pickCanonicalSansStack([memory.typography.bodyFont, ds.typography.bodyFont]);
  const parseHexLumSimple = (hex?: string): number | null => parseHexLumaPlanner(hex);
  const hasAuthoritativeHeaderMetrics = Boolean(
    memory.lockedFromSlideIndices.length > 0 &&
      memory.headerMetrics &&
      memory.headerMetrics.style !== 'none' &&
      (memory.headerMetricsLockedFromSlide || !memory.headerMetricsFromMasterSeedOnly),
  );
  const canvasLum = parseHexLumSimple(ds.palette.bg);
  const chromeGuardCards = elements.filter((c) => {
    if (
      c.kind !== 'shape' ||
      c.id.startsWith('scrim_') ||
      c.id.startsWith('bp_frame_') ||
      c.id.startsWith('bp_offline_') ||
      isTopRunningHeaderBarShape(c) ||
      c.w < 140 ||
      c.h < 64 ||
      (c.opacity ?? 1) < 0.4
    ) {
      return false;
    }
    if (c.y <= 4 && c.h >= 680 && c.fillHex && canvasLum !== null) {
      const pLum = parseHexLumSimple(c.fillHex);
      if (pLum !== null && Math.abs(pLum - canvasLum) < 60) return false;
    }
    return true;
  });
  const chromeGuardPhotos = elements.filter(
    (im) => im.kind === 'image' && !im.transparentAsset && im.w >= 120 && im.h >= 80,
  );
  const isTextProtectedFromChrome = (t: FreeformElement): boolean => {
    const plainT = getElementPlainTrimmedText(t);
    const effFsT = t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
    // Exempt top-band page counters (`textRole === 'page-number'` or `0N / MM` at `y <= 92`)
    // BEFORE groupId/card/photo guards so counters grouped inside a split background panel
    // (`right_split_panel` / `right_bg_panel`) align cleanly with the left header!
    if (isTopBandPageCounterEl(t, effFsT, plainT)) {
      return false;
    }
    if (
      (t.groupId?.startsWith('card_grp_') || t.groupId?.startsWith('vlm_grp_')) &&
      !isTopRunningHeaderBarGroup(elements, t.groupId) &&
      !isFullHeightSplitBackdropGroup(elements, t.groupId, canvasLum)
    ) {
      return true;
    }
    const cx = t.x + t.w * 0.5;
    const cy = t.y + t.h * 0.5;
    if (
      chromeGuardCards.some(
        (c) =>
          (c.zIndex ?? 0) < (t.zIndex ?? 10) &&
          cx >= c.x &&
          cx <= c.x + c.w &&
          cy >= c.y &&
          cy <= c.y + c.h,
      )
    ) {
      return true;
    }
    const isTopRunningBrandHeader =
      t.y >= 4 &&
      t.y <= 92 &&
      t.h <= 66 &&
      effFsT >= 8 &&
      effFsT <= 36 &&
      t !== primaryPageHeadingEl &&
      plainT.length >= 2 &&
      !plainT.includes('\n') &&
      (!hasAuthoritativeHeaderMetrics ||
        memory.headerMetrics?.yPx === undefined ||
        Math.abs(t.y - memory.headerMetrics.yPx) <= 24);
    if (isTopRunningBrandHeader) {
      return false;
    }
    return chromeGuardPhotos.some(
      (im) =>
        (im.zIndex ?? 0) < (t.zIndex ?? 10) &&
        cx >= im.x &&
        cx <= im.x + im.w &&
        cy >= im.y &&
        cy <= im.y + im.h,
    );
  };
  const currentPolarity: 'light' | 'dark' =
    canvasLum !== null ? (canvasLum < 125 ? 'dark' : 'light') : ds.isDark ? 'dark' : 'light';
  const samePolarityAsMemory = !memory.canvasPolarity || memory.canvasPolarity === currentPolarity;
  const parseRgbSimple = parseRgbHexPlanner;
  const rgbToHsvSimple = rgbToHsvPlanner;
  const parseWcagRelLum = (hex?: string): number | null => parseWcagRelLumPlanner(hex);
  const wcagContrastFromRelLum = (l1: number, l2: number): number =>
    (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  const resolveLocalBackdropHex = (t: FreeformElement): string | undefined => {
    const cx = t.x + t.w * 0.5;
    const cy = t.y + t.h * 0.5;
    let best: FreeformElement | undefined;
    let bestArea = Infinity;
    for (const s of elements) {
      if (
        s.kind !== 'shape' ||
        s.id.startsWith('scrim_') ||
        !s.fillHex ||
        s.fill?.type === 'none' ||
        (s.opacity ?? 1) < 0.65 ||
        (s.zIndex ?? 0) >= (t.zIndex ?? 10)
      ) {
        continue;
      }
      if (cx >= s.x && cx <= s.x + s.w && cy >= s.y && cy <= s.y + s.h) {
        const area = s.w * s.h;
        if (area < bestArea) {
          bestArea = area;
          best = s;
        }
      }
    }
    return best?.fillHex || ds.palette.bg;
  };
  const resolveLocalBackdropLum = (t: FreeformElement): number | null =>
    parseHexLumSimple(resolveLocalBackdropHex(t));
  const isSafeChromeColorForEl = (t: FreeformElement, targetHex: string): boolean => {
    const localBgHex = resolveLocalBackdropHex(t);
    return isSafeChromeColorForBg(targetHex, localBgHex);
  };
  const harmonizeChromeTextColor = (t: FreeformElement, targetHex: string): boolean => {
    const targetUpper = targetHex.toUpperCase();
    const nonEmptyRuns = (t.paragraphs || [])
      .flatMap((p) => p.runs || [])
      .filter((r) => (r.text || '').trim().length > 0);
    const distinctColors = [
      ...new Set(
        nonEmptyRuns
          .map((r) => (r.colorHex || t.colorHex || '').toUpperCase())
          .filter(Boolean),
      ),
    ];
    if (distinctColors.length >= 2) {
      // Multi-color header/counter/footer (e.g. cyan brand + white section title, or cyan "03" + white " / 03"):
      // NEVER flatten secondary contrast runs; only harmonize the single matching-hue run group closest to targetHex.
      if (distinctColors.includes(targetUpper)) return false;
      const targetRgb = parseRgbSimple(targetUpper);
      if (!targetRgb) return false;
      const ranked = distinctColors
        .map((hex) => {
          const rgb = parseRgbSimple(hex);
          const dist = rgb
            ? Math.hypot(rgb[0] - targetRgb[0], rgb[1] - targetRgb[1], rgb[2] - targetRgb[2])
            : 999;
          return { hex, dist };
        })
        .sort((a, b) => a.dist - b.dist);
      const closest = ranked[0];
      const second = ranked[1];
      if (!closest || closest.dist <= 0 || closest.dist > 90 || (second && second.dist <= 75)) {
        return false;
      }
      if ((t.colorHex || '').toUpperCase() === closest.hex) {
        t.colorHex = targetHex;
      }
      t.paragraphs?.forEach((p) =>
        p.runs.forEach((r) => {
          if ((r.colorHex || '').toUpperCase() === closest.hex) {
            r.colorHex = targetHex;
          }
        }),
      );
      return true;
    }
    t.colorHex = targetHex;
    t.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.colorHex = targetHex; }));
    return true;
  };

  const largeContentCardsForHeadingGuard = elements.filter(
    (s) =>
      s.kind === 'shape' &&
      !s.id.startsWith('scrim_') &&
      !s.id.startsWith('bp_frame_') &&
      !s.id.startsWith('bp_offline_') &&
      !s.id.startsWith('vlm_cont_pill_') &&
      !s.id.startsWith('vlm_cont_banner_') &&
      s.shapeKind !== 'pill' &&
      s.w >= 160 &&
      s.h > 120 &&
      (s.opacity ?? 1) >= 0.4,
  );
  const topHeaderPillsForHeadingGuard = elements.filter(
    (s) =>
      s.kind === 'shape' &&
      !s.id.startsWith('scrim_') &&
      !s.id.startsWith('bp_frame_') &&
      !s.id.startsWith('bp_offline_') &&
      (s.shapeKind === 'pill' ||
        s.id.startsWith('vlm_cont_pill_') ||
        s.id.startsWith('vlm_cont_banner_')) &&
      s.h <= 120 &&
      s.y <= 160,
  );
  const getTextFs = (t: FreeformElement): number => t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
  const explicitPrimaryTitles = elements.filter(
    (t) => t.kind === 'text' && !t.verticalText && !t.textStroke && normalizeSemanticTextRole(t.textRole) === 'primary-title',
  );
  const detectedInteriorHeadingEl = isContentSlide
    ? (explicitPrimaryTitles.length > 0
        ? explicitPrimaryTitles
        : elements.filter((t) => {
            if (t.kind !== 'text' || t.verticalText || t.textStroke || t.y > 160 || normalizeSemanticTextRole(t.textRole)) return false;
            if (getTextFs(t) < 36) return false;
            const plain = getElementPlainTrimmedText(t);
            if (!plain || isStandaloneKpiNumeralText(plain)) return false;
            const cx = t.x + t.w * 0.5;
            const cy = t.y + t.h * 0.5;
            return !largeContentCardsForHeadingGuard.some(
              (c) => (c.zIndex ?? 0) < (t.zIndex ?? 10) && cx >= c.x && cx <= c.x + c.w && cy >= c.y && cy <= c.y + c.h,
            );
          })
      ).sort((a, b) => getTextFs(b) - getTextFs(a) || a.y - b.y)[0]
    : undefined;
  const primaryPageHeadingEl =
    isContentSlide && samePolarityAsMemory && memory.sharedPageHeading ? detectedInteriorHeadingEl : undefined;
  const targetHeadingStyle: 'serif' | 'sans' =
    memory.typography.headingStyle === 'serif' ||
    (!memory.typography.headingStyle &&
      isSerifFamilyName(memory.typography.headingFont || ds.typography.headingFont) &&
      !isCalligraphyFamilyName(memory.typography.headingFont || ds.typography.headingFont))
      ? 'serif'
      : 'sans';
  const targetHeadingStack = targetHeadingStyle === 'serif' ? serifStack : sansStack;
  const targetBodyStyle: 'serif' | 'sans' = memory.typography.bodyStyle === 'serif' ? 'serif' : 'sans';
  const targetBodyStack = targetBodyStyle === 'serif' ? serifStack : sansStack;
  const targetNumeralStyle: 'serif' | 'sans' | undefined =
    memory.typography.numeralStyle === 'serif' || memory.typography.numeralStyle === 'sans'
      ? memory.typography.numeralStyle
      : memory.typography.numeralFont && !isCalligraphyFamilyName(memory.typography.numeralFont) && !isMonoFamilyName(memory.typography.numeralFont)
        ? (isSerifFamilyName(memory.typography.numeralFont) ? 'serif' : 'sans')
        : undefined;
  const targetNumeralStack = targetNumeralStyle === 'serif' ? serifStack : targetNumeralStyle === 'sans' ? sansStack : undefined;
  const dsDefaultBodyStyle: 'serif' | 'sans' =
    isSerifFamilyName(ds.typography.bodyFont) && !isCalligraphyFamilyName(ds.typography.bodyFont) ? 'serif' : 'sans';
  const coverPrimaryTitleSet = new Set<FreeformElement>();
  if (!isContentSlide && memory.lockedFromSlideIndices.length > 0) {
    if (explicitPrimaryTitles.length > 0) {
      for (const t of explicitPrimaryTitles) coverPrimaryTitleSet.add(t);
    } else {
      const displayCandidates = elements.filter((t) => {
        if (t.kind !== 'text' || t.verticalText || t.textStroke || normalizeSemanticTextRole(t.textRole)) return false;
        if (t.y <= 60 || t.y >= 636 || getTextFs(t) < 38) return false;
        const plain = getElementPlainTrimmedText(t);
        return Boolean(plain && !isStandaloneKpiNumeralText(plain));
      });
      if (displayCandidates.length > 0) {
        const maxDisplayFs = Math.max(...displayCandidates.map(getTextFs));
        for (const t of displayCandidates) {
          if (maxDisplayFs - getTextFs(t) <= 12) coverPrimaryTitleSet.add(t);
        }
      }
    }
  }
  const harmonizeElementFontFamily = (
    el: FreeformElement,
    targetStack: string,
    targetStyle: 'serif' | 'sans',
    leadingNumStack?: string,
    leadingNumStyle?: 'serif' | 'sans',
  ): boolean => {
    if (isCalligraphyFamilyName(el.fontFamily) || isMonoFamilyName(el.fontFamily)) return false;
    let changed = false;
    let anyRunTouched = false;
    if (el.paragraphs && el.paragraphs.length > 0) {
      for (const p of el.paragraphs) {
        for (let ri = 0; ri < p.runs.length; ri++) {
          const r = p.runs[ri];
          if (!(r.text || '').length) continue;
          if (isCalligraphyFamilyName(r.fontFamily) || isMonoFamilyName(r.fontFamily)) continue;
          const isLeadingNum =
            Boolean(leadingNumStack && leadingNumStyle) &&
            ri === 0 &&
            p.runs.length >= 2 &&
            /^([•·]\s*)?0?\d{1,2}[.、]?\s*$/.test(r.text || '');
          const wantStack = isLeadingNum ? leadingNumStack! : targetStack;
          const wantStyle = isLeadingNum ? leadingNumStyle! : targetStyle;
          const effRunFam = r.fontFamily ?? el.fontFamily;
          const needsFix = effRunFam ? effRunFam !== wantStack : wantStyle !== dsDefaultBodyStyle;
          if (needsFix) {
            r.fontFamily = wantStack;
            anyRunTouched = true;
            changed = true;
          }
        }
      }
    }
    const needsElFix = el.fontFamily
      ? el.fontFamily !== targetStack
      : targetStyle !== dsDefaultBodyStyle || anyRunTouched;
    if (needsElFix && el.fontFamily !== targetStack) {
      el.fontFamily = targetStack;
      changed = true;
    }
    return changed;
  };
  const estHeadingLineW = (line: string, fs: number): number => {
    let units = 0;
    for (const ch of line) {
      if (/[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f\u2018-\u201f\u2014\u2026]/.test(ch)) units += 1.04;
      else if (/[A-Z]/.test(ch)) units += 0.68;
      else if (/[a-z0-9]/.test(ch)) units += 0.56;
      else units += 0.44;
    }
    return units * fs;
  };

  // Harmonize top running header/counter chrome (`y <= 92`) on ANY non-cover slide that carries
  // native running chrome (including `closing-cta` when `totalSlides >= 3` and chrome-bearing dividers),
  // while leaving cover slides (`01 / MM` or chrome-free covers) untouched.
  const canHarmonizeTopHeaderChrome = (() => {
    if (isContentSlide) return true;
    let hasCoverTopCounter = false;
    let hasNonCoverTopCounter = false;
    let hasTopHeaderRule = false;
    let hasDelimitedTopBrandHeader = false;
    const lockedHdrY = hasAuthoritativeHeaderMetrics ? memory.headerMetrics?.yPx : undefined;
    for (const el of elements) {
      if (
        (el.kind === 'line' || (el.kind === 'shape' && el.h <= 2.5)) &&
        el.y >= 24 &&
        el.y <= 98 &&
        el.w >= 460 &&
        !el.id.startsWith('scrim_') &&
        !el.id.includes('progress')
      ) {
        hasTopHeaderRule = true;
        continue;
      }
      if (
        el.kind !== 'text' ||
        el.verticalText ||
        el.textStroke ||
        el === primaryPageHeadingEl ||
        el.y < 4 ||
        el.y > 92 ||
        el.h > 66 ||
        isTextProtectedFromChrome(el)
      ) {
        continue;
      }
      const plain = getElementPlainTrimmedText(el);
      const effFs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
      const cm = plain.match(/^0*(\d{1,2})\s*[/|｜]\s*0*(\d{1,2})$/);
      const numOnlyMatch = isExplicitPageNumberRole(el.textRole) ? plain.match(/^0*(\d{1,2})$/) : null;
      if (cm && effFs >= 8 && effFs <= 48) {
        const curNum = parseInt(cm[1], 10);
        const totNum = parseInt(cm[2], 10);
        if (curNum === 1) hasCoverTopCounter = true;
        else if (curNum >= 2 && totNum >= 3) hasNonCoverTopCounter = true;
      } else if (numOnlyMatch && effFs >= 8 && effFs <= 48) {
        const curNum = parseInt(numOnlyMatch[1], 10);
        if (curNum === 1) hasCoverTopCounter = true;
        else if (curNum >= 2) hasNonCoverTopCounter = true;
      } else if (
        effFs >= 8 &&
        effFs <= 36 &&
        !plain.includes('\n') &&
        /[|｜]/.test(plain) &&
        (lockedHdrY === undefined || Math.abs(el.y - lockedHdrY) <= 24)
      ) {
        hasDelimitedTopBrandHeader = true;
      }
    }
    return !hasCoverTopCounter && (hasNonCoverTopCounter || hasTopHeaderRule || hasDelimitedTopBrandHeader);
  })();

  for (const el of elements) {
    const elTextRole = el.kind === 'text' ? normalizeSemanticTextRole(el.textRole) : undefined;
    // 1) Harmonize standalone & leading index/KPI numerals ("01", "96%", "1.6㎡", "-72%", "6分钟") to locked numeralStyle
    if (el.kind === 'text' && !el.verticalText && !el.textStroke && targetNumeralStack) {
      const targetNumFam = targetNumeralStack;
      const plain = getElementPlainTrimmedText(el);
      const effFs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
      const isKpiNumeralEl =
        elTextRole === 'kpi-number' || (!elTextRole && isStandaloneKpiNumeralText(plain) && effFs >= 22);
      if (isKpiNumeralEl && !isCalligraphyFamilyName(el.fontFamily) && !isMonoFamilyName(el.fontFamily)) {
        const hasDriftedRun = Boolean(
          el.paragraphs?.some((p) => p.runs.some((r) => r.fontFamily !== targetNumFam)),
        );
        if (el.fontFamily !== targetNumFam || hasDriftedRun) {
          el.fontFamily = targetNumFam;
          el.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.fontFamily = targetNumFam; }));
          harmonizedCount++;
        }
      } else if (
        el.paragraphs &&
        elTextRole !== 'header' &&
        elTextRole !== 'footer' &&
        elTextRole !== 'watermark'
      ) {
        for (const p of el.paragraphs) {
          if (p.runs.length >= 2 && /^([•·]\s*)?0?\d{1,2}[.、]?\s*$/.test(p.runs[0].text || '')) {
            if (
              !isCalligraphyFamilyName(p.runs[0].fontFamily) &&
              !isMonoFamilyName(p.runs[0].fontFamily) &&
              p.runs[0].fontFamily !== targetNumFam
            ) {
              p.runs[0].fontFamily = targetNumFam;
              harmonizedCount++;
            }
          }
        }
      }
    }

    // 2) Harmonize running header chrome & page counters (VLM textRole === 'header' first; minimal top-band fallback)
    // Strictly require authoritative interior-slide header metrics (NEVER pre-seeded MasterTemplate-only defaults)
    // so synthetic master defaults (e.g. 20px/#FFFFFF/y=30) NEVER shrink or recolor native reconstructed chrome!
    if (
      canHarmonizeTopHeaderChrome &&
      !hasAuthoritativeHeaderMetrics &&
      el.kind === 'text' &&
      !el.verticalText &&
      !el.textStroke &&
      el !== primaryPageHeadingEl &&
      el.y >= 4 &&
      el.y <= (elTextRole === 'header' ? 110 : 92) &&
      el.h <= 66 &&
      !isTextProtectedFromChrome(el)
    ) {
      // Pre-lock or unverified master-seed header: NEVER override font/size/color/y from seeded defaults,
      // but still normalize unspaced running chrome separators ("02/09" -> "02 / 09", "A|B" -> "A | B")!
      const plainPre = getElementPlainTrimmedText(el);
      const effPreFs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
      const isPreCounter = isExplicitPageNumberRole(el.textRole) || /^\d{1,2}\s*[/|｜]\s*\d{1,2}$/.test(plainPre);
      if (elTextRole === 'header' || !elTextRole || isPreCounter) {
        if (isPreCounter && effPreFs >= 8 && effPreFs <= 48) {
          if (normalizePageCounterSpacing(el, effPreFs)) harmonizedCount++;
        } else if (!isPreCounter && effPreFs >= 8 && effPreFs <= 36) {
          if (normalizeRunningChromePipeSpacing(el, elements, effPreFs)) harmonizedCount++;
        }
      }
    } else if (
      canHarmonizeTopHeaderChrome &&
      hasAuthoritativeHeaderMetrics &&
      memory.headerMetrics
    ) {
      const hm = memory.headerMetrics;
      const monoStack = '"JetBrains Mono", "Consolas", monospace';
      const plainHdrEl = getElementPlainTrimmedText(el);
      const isCounterEl = isExplicitPageNumberRole(el.textRole) || /^\d{1,2}\s*[/|｜]\s*\d{1,2}$/.test(plainHdrEl);
      const effHdrFs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
      const effHdrFam = el.fontFamily ?? el.paragraphs?.[0]?.runs?.[0]?.fontFamily;
      const effHdrColor = el.colorHex ?? el.paragraphs?.[0]?.runs?.[0]?.colorHex;
      const effHdrWeight =
        el.fontWeight ??
        el.paragraphs?.[0]?.runs?.[0]?.fontWeight ??
        (el.bold ?? el.paragraphs?.[0]?.runs?.[0]?.bold ? 700 : 400);
      const maxHdrFs = isCounterEl ? 48 : 36;
      const aboveHeaderRule = typeof hm.ruleY !== 'number' || el.y < hm.ruleY + 2;
      const targetHdrYRef = isCounterEl ? (hm.pageCounterYPx ?? hm.yPx) : hm.yPx;
      const nearLockedHeaderY = typeof targetHdrYRef !== 'number' || Math.abs(el.y - targetHdrYRef) <= 24;
      const isHeaderRoleMatch = elTextRole === 'header' || !elTextRole || isCounterEl;
      if (
        el.kind === 'text' &&
        !el.verticalText &&
        !el.textStroke &&
        el !== primaryPageHeadingEl &&
        isHeaderRoleMatch &&
        el.y >= 4 &&
        el.y <= (elTextRole === 'header' ? 110 : 92) &&
        effHdrFs >= 8 &&
        effHdrFs <= maxHdrFs &&
        el.h <= 66 &&
        aboveHeaderRule &&
        nearLockedHeaderY &&
        !isTextProtectedFromChrome(el)
      ) {
        const targetFamKind = isCounterEl
          ? (hm.pageCounterFontFamily ?? (isMonoFamilyName(effHdrFam) ? 'mono' : hm.fontFamily))
          : hm.fontFamily;
        if (targetFamKind) {
          const targetHdrFam =
            targetFamKind === 'mono'
              ? monoStack
              : targetFamKind === 'serif'
                ? serifStack
                : sansStack;
          const isCurSerif = isSerifFamilyName(effHdrFam);
          const isCurMono = isMonoFamilyName(effHdrFam);
          if (
            (targetFamKind === 'mono' && !isCurMono) ||
            (targetFamKind === 'serif' && (!isCurSerif || isCurMono)) ||
            (targetFamKind === 'sans' && (isCurSerif || isCurMono))
          ) {
            el.fontFamily = targetHdrFam;
            el.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.fontFamily = targetHdrFam; }));
            harmonizedCount++;
          }
        }
        const targetHdrFs = isCounterEl ? (hm.pageCounterFontSizePx ?? hm.fontSizePx) : hm.fontSizePx;
        const maxFsDelta = isCounterEl ? 18 : 10;
        let finalHdrFs = effHdrFs;
        let hdrNeedsCushion = false;
        if (
          typeof targetHdrFs === 'number' &&
          effHdrFs > 0 &&
          Math.abs(effHdrFs - targetHdrFs) >= 1 &&
          Math.abs(effHdrFs - targetHdrFs) <= maxFsDelta
        ) {
          const prevHdrFs = effHdrFs;
          finalHdrFs = targetHdrFs;
          el.fontSizePx = targetHdrFs;
          el.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.fontSizePx = targetHdrFs; }));
          if (targetHdrFs > prevHdrFs) {
            hdrNeedsCushion = true;
            if (plainHdrEl && !plainHdrEl.includes('\n')) {
              const neededHdrW = Math.ceil(estHeadingLineW(plainHdrEl, targetHdrFs) + Math.max(16, targetHdrFs * 0.45));
              if (neededHdrW > el.w) {
                const maxAvailRight = elements
                  .filter(
                    (o) =>
                      o !== el &&
                      o.kind === 'text' &&
                      o.y <= 92 &&
                      Math.abs(o.y - el.y) <= 24 &&
                      o.x > el.x + el.w - 8,
                  )
                  .reduce((minX, o) => Math.min(minX, o.x - 12), 1272);
                const nextW = Math.min(neededHdrW, Math.max(el.w, maxAvailRight - el.x));
                if (nextW > el.w) el.w = Math.round(nextW);
              }
            }
          }
          harmonizedCount++;
        }
        const targetHdrWeight = isCounterEl
          ? (hm.pageCounterFontWeight ?? hm.fontWeight)
          : hm.fontWeight;
        if (typeof targetHdrWeight === 'number' && targetHdrWeight > 0) {
          const p0Runs = el.paragraphs?.[0]?.runs || [];
          const hasMixedHdrWeights =
            p0Runs.length >= 2 &&
            p0Runs.some((r) => (r.fontWeight ?? (r.bold ? 700 : 400)) >= 600) &&
            p0Runs.some((r) => (r.fontWeight ?? (r.bold ? 700 : 400)) < 600);
          if (!hasMixedHdrWeights && effHdrWeight !== targetHdrWeight) {
            if (effHdrWeight < 600 && targetHdrWeight >= 600) {
              hdrNeedsCushion = true;
            }
            el.fontWeight = targetHdrWeight;
            el.bold = targetHdrWeight >= 600;
            el.paragraphs?.forEach((p) =>
              p.runs.forEach((r) => {
                r.fontWeight = targetHdrWeight;
                r.bold = targetHdrWeight >= 600;
              }),
            );
            harmonizedCount++;
          }
        }
        const targetHdrColor = isCounterEl
          ? (hm.pageCounterColorHex ?? hm.textColorHex)
          : hm.textColorHex;
        // When a top-right page counter ("03 / 03") intersects an unscrimmed photo (`chromeGuardPhotos`),
        // harmonize its geometry/font/size cleanly, while keeping its bright native OCR ink whenever the locked
        // header/counter color has < 4.5:1 WCAG contrast against local photo luminance!
        let preservePhotoBackedCounterInk = false;
        if (isCounterEl && targetHdrColor && effHdrColor) {
          const cxEl = el.x + el.w * 0.5;
          const cyEl = el.y + el.h * 0.5;
          const overlappingPhoto = chromeGuardPhotos.find(
            (im) =>
              (im.zIndex ?? 0) < (el.zIndex ?? 10) &&
              cxEl >= im.x &&
              cxEl <= im.x + im.w &&
              cyEl >= im.y &&
              cyEl <= im.y + im.h,
          );
          if (overlappingPhoto) {
            const isShieldedByOpaqueScrim = elements.some((sc) => {
              if (
                sc.kind !== 'shape' ||
                !sc.id.startsWith('scrim_') ||
                (sc.zIndex ?? 0) <= (overlappingPhoto.zIndex ?? 0) ||
                (sc.zIndex ?? 0) >= (el.zIndex ?? 10)
              ) {
                return false;
              }
              if (cxEl < sc.x || cxEl > sc.x + sc.w || cyEl < sc.y || cyEl > sc.y + sc.h) {
                return false;
              }
              const stops = sc.fill?.type === 'linear' ? sc.fill.stops : sc.gradientStops;
              if (!stops || stops.length === 0) {
                return (sc.opacity ?? 1) * (sc.fillAlpha ?? 1) >= 0.75;
              }
              const ang = ((sc.fill?.type === 'linear' ? sc.fill.angleDeg : sc.gradientAngle) ?? 90) % 360;
              const normAng = ang < 0 ? ang + 360 : ang;
              let t = 0.5;
              if (normAng >= 45 && normAng < 135) t = (cxEl - sc.x) / Math.max(1, sc.w);
              else if (normAng >= 225 && normAng < 315) t = (sc.x + sc.w - cxEl) / Math.max(1, sc.w);
              else if (normAng >= 135 && normAng < 225) t = (cyEl - sc.y) / Math.max(1, sc.h);
              else t = (sc.y + sc.h - cyEl) / Math.max(1, sc.h);
              const pct = Math.max(0, Math.min(100, t * 100));
              const sorted = [...stops].sort((a, b) => a.pos - b.pos);
              let alpha = sorted[0].alpha ?? 1;
              for (let i = 0; i < sorted.length - 1; i++) {
                if (pct >= sorted[i].pos && pct <= sorted[i + 1].pos) {
                  const span = Math.max(1e-6, sorted[i + 1].pos - sorted[i].pos);
                  const frac = (pct - sorted[i].pos) / span;
                  alpha = (sorted[i].alpha ?? 1) * (1 - frac) + (sorted[i + 1].alpha ?? 1) * frac;
                  break;
                }
                if (pct > sorted[i + 1].pos) alpha = sorted[i + 1].alpha ?? 1;
              }
              return alpha * (sc.opacity ?? 1) >= 0.75;
            });
            if (!isShieldedByOpaqueScrim) {
              const targetRelLum = parseWcagRelLum(targetHdrColor);
              const curRelLum = parseWcagRelLum(effHdrColor);
              const explicitLocalHex = options?.ocrLocalBgHexById?.[el.id];
              const localPhotoRelLum = parseWcagRelLum(explicitLocalHex) ?? 0.16;
              if (targetRelLum !== null && curRelLum !== null) {
                const targetContrast = wcagContrastFromRelLum(targetRelLum, localPhotoRelLum);
                const curContrast = wcagContrastFromRelLum(curRelLum, localPhotoRelLum);
                if (targetContrast < 4.5 && curContrast > targetContrast + 0.5) {
                  preservePhotoBackedCounterInk = true;
                }
              }
            }
          }
        }
        const isSingleRunChrome = (() => {
          const nonEmpty = (el.paragraphs || [])
            .flatMap((p) => p.runs || [])
            .filter((r) => (r.text || '').trim().length > 0);
          const uniqCols = new Set(
            nonEmpty.map((r) => (r.colorHex || el.colorHex || '').toUpperCase()).filter(Boolean),
          );
          return uniqCols.size <= 1;
        })();
        const localBgHexForGuard = resolveLocalBackdropHex(el);
        const curChromeRatio = computeWcagContrastRatio(effHdrColor, localBgHexForGuard);
        const targetChromeRatio = computeWcagContrastRatio(targetHdrColor, localBgHexForGuard);
        const targetRgbForGuard = parseRgbSimple(targetHdrColor);
        const targetHsvForGuard = targetRgbForGuard
          ? rgbToHsvSimple(targetRgbForGuard[0], targetRgbForGuard[1], targetRgbForGuard[2])
          : null;
        const isMutedGrayDowngrade = Boolean(
          isSingleRunChrome &&
            curChromeRatio !== null &&
            targetChromeRatio !== null &&
            curChromeRatio >= 8.0 &&
            targetChromeRatio < curChromeRatio * 0.6 &&
            targetChromeRatio < 5.5 &&
            targetHsvForGuard &&
            targetHsvForGuard.s <= 0.25,
        );
        if (
          !preservePhotoBackedCounterInk &&
          !isMutedGrayDowngrade &&
          targetHdrColor &&
          effHdrColor &&
          effHdrColor.toUpperCase() !== targetHdrColor.toUpperCase() &&
          isSafeChromeColorForEl(el, targetHdrColor)
        ) {
          if (effHdrFs <= maxHdrFs) {
            if (harmonizeChromeTextColor(el, targetHdrColor)) {
              harmonizedCount++;
            }
          }
        }
        if (
          typeof targetHdrYRef === 'number' &&
          Math.abs(el.y - targetHdrYRef) >= 2 &&
          Math.abs(el.y - targetHdrYRef) <= 24
        ) {
          el.y = targetHdrYRef;
          harmonizedCount++;
        }
        // Normalize running header pipe spacing ("A|B" -> "A | B") and page counter alignment/position/spacing ("07/09" -> "07 / 09")
        if (!isCounterEl) {
          if (normalizeRunningChromePipeSpacing(el, elements, finalHdrFs)) {
            harmonizedCount++;
          }
        } else {
          if (hm.pageCounterAlign && (el.align || 'left') !== hm.pageCounterAlign) {
            el.align = hm.pageCounterAlign;
            el.paragraphs?.forEach((p) => { p.align = hm.pageCounterAlign; });
            harmonizedCount++;
          }
          if (
            typeof hm.pageCounterXPx === 'number' &&
            Math.abs(el.x - hm.pageCounterXPx) >= 2 &&
            Math.abs(el.x - hm.pageCounterXPx) <= 72
          ) {
            el.x = hm.pageCounterXPx;
            harmonizedCount++;
          }
          if (
            normalizePageCounterSpacing(el, finalHdrFs, {
              zeroPad: hm.pageCounterZeroPad !== false,
              lockedXPx: hm.pageCounterXPx,
              lockedAlign: hm.pageCounterAlign,
            })
          ) {
            harmonizedCount++;
          }
          if (el.x + el.w > 1272 && el.x >= 800) {
            const nextX = Math.max(800, Math.round(1272 - el.w));
            if (nextX < el.x) {
              el.x = nextX;
              harmonizedCount++;
            }
          }
        }
        // Add vertical (+6px) and single-line horizontal (+8%) cushion after upward size/weight bump
        // so Chromium DOM measurement never reports tiny +4..6px overflows on harmonized headers/counters.
        if (hdrNeedsCushion) {
          el.h = Math.min(720 - el.y, el.h + 6);
          if (plainHdrEl && !plainHdrEl.includes('\n')) {
            const cushionedW = Math.ceil(el.w * 1.08);
            const maxAvailRight = elements
              .filter(
                (o) =>
                  o !== el &&
                  o.kind === 'text' &&
                  o.y <= 92 &&
                  Math.abs(o.y - el.y) <= 24 &&
                  o.x > el.x + el.w - 8,
              )
              .reduce((minX, o) => Math.min(minX, o.x - 10), 1272);
            if (
              el.align === 'right' &&
              ((isCounterEl && el.x >= 880) || (el.x + cushionedW > maxAvailRight && typeof hm.pageCounterXPx !== 'number'))
            ) {
              const oldRight = Math.min(maxAvailRight, el.x + el.w);
              const nextW = Math.min(cushionedW, Math.max(el.w, oldRight - (isCounterEl ? 800 : 16)));
              el.x = Math.max(isCounterEl ? 800 : 16, Math.round(oldRight - nextW));
              el.w = Math.round(nextW);
            } else {
              const nextW = Math.min(cushionedW, Math.max(el.w, maxAvailRight - el.x));
              if (nextW > el.w) el.w = Math.round(nextW);
            }
          }
        }
      } else if (
        (el.kind === 'line' || (el.kind === 'shape' && el.h <= 2.5)) &&
        el.y >= 24 &&
        el.y <= (typeof hm.ruleY === 'number' ? Math.max(98, Math.min(122, hm.ruleY + 24)) : 98) &&
        el.w >= 460 &&
        !el.id.startsWith('scrim_') &&
        !el.id.includes('progress')
      ) {
        if (
          typeof hm.ruleY === 'number' &&
          Math.abs(el.y - hm.ruleY) >= 2 &&
          Math.abs(el.y - hm.ruleY) <= 24
        ) {
          el.y = hm.ruleY;
          harmonizedCount++;
        }
        if (hm.ruleColorHex) {
          if (el.kind === 'line' && el.borderHex?.toUpperCase() !== hm.ruleColorHex.toUpperCase()) {
            el.borderHex = hm.ruleColorHex;
            harmonizedCount++;
          } else if (el.kind === 'shape' && el.fillHex?.toUpperCase() !== hm.ruleColorHex.toUpperCase()) {
            el.fillHex = hm.ruleColorHex;
            harmonizedCount++;
          }
        }
        if (
          typeof hm.ruleBorderWidthPx === 'number' &&
          Number.isFinite(hm.ruleBorderWidthPx) &&
          hm.ruleBorderWidthPx >= 0.5
        ) {
          if (el.kind === 'line' && el.borderWidthPx !== hm.ruleBorderWidthPx) {
            el.borderWidthPx = hm.ruleBorderWidthPx;
            if (el.lineDirection !== 'vertical') {
              el.h = Math.max(1, Math.round(hm.ruleBorderWidthPx));
            }
            harmonizedCount++;
          } else if (el.kind === 'shape' && el.h <= 4 && Math.abs(el.h - hm.ruleBorderWidthPx) >= 0.5) {
            el.h = hm.ruleBorderWidthPx;
            harmonizedCount++;
          }
        }
      }
    }

    // 5) Harmonize running footer chrome (bottom band y >= 636, h <= 66, fs <= 30 [counter fs <= 40]) across interior content slides
    // Strictly require >= 1 locked interior anchor slide so pre-seeded defaults NEVER shrink/recolor
    // the first interior slide's true native OCR footer!
    if (
      isContentSlide &&
      memory.lockedFromSlideIndices.length > 0 &&
      memory.footerMetrics &&
      memory.footerMetrics.style !== 'none'
    ) {
      const fm = memory.footerMetrics;
      const plainFtrEl = (
        el.paragraphs && el.paragraphs.length > 0
          ? el.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join('\n')
          : el.text || ''
      ).trim();
      const isFtrCounter = /^\d{1,2}\s*[/|]\s*\d{1,2}$/.test(plainFtrEl);
      const effFtrFs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
      const effFtrFam = el.fontFamily ?? el.paragraphs?.[0]?.runs?.[0]?.fontFamily;
      const effFtrColor = el.colorHex ?? el.paragraphs?.[0]?.runs?.[0]?.colorHex;
      const belowFooterRule = typeof fm.ruleY !== 'number' || el.y >= fm.ruleY - 4;
      const nearLockedFooterY = typeof fm.yPx !== 'number' || Math.abs(el.y - fm.yPx) <= 24;
      const isFooterRoleMatch = elTextRole === 'footer' || !elTextRole || isFtrCounter;
      if (
        el.kind === 'text' &&
        !el.verticalText &&
        !el.textStroke &&
        isFooterRoleMatch &&
        el.y >= (elTextRole === 'footer' ? 620 : 636) &&
        el.y <= 714 &&
        effFtrFs >= 8 &&
        effFtrFs <= (isFtrCounter ? 40 : 30) &&
        el.h <= 66 &&
        belowFooterRule &&
        nearLockedFooterY &&
        !isTextProtectedFromChrome(el)
      ) {
        if (fm.fontFamily) {
          const targetFtrFam = fm.fontFamily === 'serif' ? serifStack : sansStack;
          const isCurSerif = isSerifFamilyName(effFtrFam);
          const isCurMono = Boolean(effFtrFam && /mono|consolas|courier/i.test(effFtrFam));
          if (
            (fm.fontFamily === 'serif' && !isCurSerif) ||
            (fm.fontFamily === 'sans' && (isCurSerif || isCurMono))
          ) {
            el.fontFamily = targetFtrFam;
            el.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.fontFamily = targetFtrFam; }));
            harmonizedCount++;
          }
        }
        if (
          typeof fm.fontSizePx === 'number' &&
          effFtrFs > 0 &&
          Math.abs(effFtrFs - fm.fontSizePx) >= 2 &&
          Math.abs(effFtrFs - fm.fontSizePx) <= 8
        ) {
          const prevFtrFs = effFtrFs;
          el.fontSizePx = fm.fontSizePx;
          el.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.fontSizePx = fm.fontSizePx!; }));
          if (fm.fontSizePx > prevFtrFs) {
            el.h = Math.min(720 - el.y, el.h + 6);
            if (plainFtrEl && !plainFtrEl.includes('\n')) {
              const cushionedFtrW = Math.ceil(el.w * 1.08);
              const maxFtrRight = elements
                .filter(
                  (o) =>
                    o !== el &&
                    o.kind === 'text' &&
                    o.y >= 636 &&
                    Math.abs(o.y - el.y) <= 24 &&
                    o.x > el.x + el.w - 8,
                )
                .reduce((minX, o) => Math.min(minX, o.x - 10), 1272);
              const nextFtrW = Math.min(cushionedFtrW, Math.max(el.w, maxFtrRight - el.x));
              if (nextFtrW > el.w) el.w = Math.round(nextFtrW);
            }
          }
          harmonizedCount++;
        }
        const localFtrBgHex = resolveLocalBackdropHex(el);
        const curFtrRatio = computeWcagContrastRatio(effFtrColor, localFtrBgHex);
        const targetFtrRatio = computeWcagContrastRatio(fm.textColorHex, localFtrBgHex);
        const safeFooterColor =
          Boolean(fm.textColorHex) &&
          (isSafeChromeColorForEl(el, fm.textColorHex!) ||
            (curFtrRatio !== null &&
              targetFtrRatio !== null &&
              curFtrRatio < 4.5 &&
              targetFtrRatio >= 4.0 &&
              targetFtrRatio > curFtrRatio + 0.5));
        if (
          fm.textColorHex &&
          effFtrColor &&
          effFtrColor.toUpperCase() !== fm.textColorHex.toUpperCase() &&
          safeFooterColor
        ) {
          if (harmonizeChromeTextColor(el, fm.textColorHex)) {
            harmonizedCount++;
          }
        }
        if (
          typeof fm.yPx === 'number' &&
          Math.abs(el.y - fm.yPx) >= 2 &&
          Math.abs(el.y - fm.yPx) <= 24
        ) {
          el.y = fm.yPx;
          harmonizedCount++;
        }
      } else if (
        (el.kind === 'line' || (el.kind === 'shape' && el.h <= 2.5)) &&
        el.y >= (typeof fm.ruleY === 'number' ? Math.min(628, Math.max(604, fm.ruleY - 24)) : 628) &&
        el.y <= 700 &&
        el.w >= 460 &&
        !el.id.startsWith('scrim_') &&
        !el.id.includes('progress')
      ) {
        if (
          typeof fm.ruleY === 'number' &&
          Math.abs(el.y - fm.ruleY) >= 2 &&
          Math.abs(el.y - fm.ruleY) <= 24
        ) {
          el.y = fm.ruleY;
          harmonizedCount++;
        }
        if (fm.ruleColorHex) {
          if (el.kind === 'line' && el.borderHex?.toUpperCase() !== fm.ruleColorHex.toUpperCase()) {
            el.borderHex = fm.ruleColorHex;
            harmonizedCount++;
          } else if (el.kind === 'shape' && el.fillHex?.toUpperCase() !== fm.ruleColorHex.toUpperCase()) {
            el.fillHex = fm.ruleColorHex;
            harmonizedCount++;
          }
        }
        if (
          typeof fm.ruleBorderWidthPx === 'number' &&
          Number.isFinite(fm.ruleBorderWidthPx) &&
          fm.ruleBorderWidthPx >= 0.5
        ) {
          if (el.kind === 'line' && el.borderWidthPx !== fm.ruleBorderWidthPx) {
            el.borderWidthPx = fm.ruleBorderWidthPx;
            if (el.lineDirection !== 'vertical') {
              el.h = Math.max(1, Math.round(fm.ruleBorderWidthPx));
            }
            harmonizedCount++;
          } else if (el.kind === 'shape' && el.h <= 4 && Math.abs(el.h - fm.ruleBorderWidthPx) >= 0.5) {
            el.h = fm.ruleBorderWidthPx;
            harmonizedCount++;
          }
        }
      }
    }

    // 6) Shared Native Geometric Frame Hard Lock (A2): guarantee pixel-identical centered frame across matching interior slides
    // Recognizes both `bp_frame_inner_canvas*` and offline `bp_offline_inner_board`, while enforcing tight geometric
    // tolerance and zero content clipping so distinct slide-specific frames (e.g. wider HUD canvas) are never clipped!
    if (
      isContentSlide &&
      memory.sharedNativeFrame &&
      el.kind === 'shape' &&
      (el.id.startsWith('bp_frame_inner_canvas') || el.id === 'bp_offline_inner_board') &&
      el.w >= 900 &&
      el.h >= 500
    ) {
      const sf = memory.sharedNativeFrame;
      const withinFrameTolerance =
        Math.abs(el.x - sf.x) <= 36 &&
        Math.abs(el.y - sf.y) <= 36 &&
        Math.abs(el.w - sf.w) <= 48 &&
        Math.abs(el.h - sf.h) <= 48;
      const wouldClipSlideContent = elements.some((c) => {
        if (
          c === el ||
          c.id.startsWith('scrim_') ||
          c.id.startsWith('bp_frame_') ||
          c.id.startsWith('bp_offline_') ||
          (c.kind === 'shape' && c.w >= 900 && c.h >= 500)
        ) {
          return false;
        }
        const insideOrig =
          c.x >= el.x - 4 &&
          c.x + c.w <= el.x + el.w + 4 &&
          c.y >= el.y - 4 &&
          c.y + c.h <= el.y + el.h + 4;
        if (!insideOrig) return false;
        return (
          (c.x < sf.x - 2 && sf.x > el.x) ||
          (c.x + c.w > sf.x + sf.w + 2 && sf.x + sf.w < el.x + el.w) ||
          (c.y < sf.y - 2 && sf.y > el.y) ||
          (c.y + c.h > sf.y + sf.h + 2 && sf.y + sf.h < el.y + el.h)
        );
      });
      if (withinFrameTolerance && !wouldClipSlideContent) {
        let changed = false;
        if (el.x !== sf.x || el.y !== sf.y || el.w !== sf.w || el.h !== sf.h) {
          el.x = sf.x;
          el.y = sf.y;
          el.w = sf.w;
          el.h = sf.h;
          changed = true;
        }
        if (sf.shapeKind && el.shapeKind !== sf.shapeKind) {
          el.shapeKind = sf.shapeKind;
          delete el.svgPath;
          changed = true;
        }
        if (typeof sf.radiusPx === 'number' && el.radiusPx !== sf.radiusPx) {
          el.radiusPx = sf.radiusPx;
          changed = true;
        }
        if (sf.borderHex && samePolarityAsMemory && el.borderHex?.toUpperCase() !== sf.borderHex.toUpperCase()) {
          el.borderHex = sf.borderHex.toUpperCase();
          changed = true;
        }
        if (typeof sf.borderWidthPx === 'number' && el.borderWidthPx !== sf.borderWidthPx) {
          el.borderWidthPx = sf.borderWidthPx;
          if (sf.borderWidthPx > 0) el.borderAlpha = el.borderAlpha ?? 0.95;
          changed = true;
        }
        if (sf.fillHex && samePolarityAsMemory) {
          const targetFill = sf.fillHex.toUpperCase();
          if (el.fillHex?.toUpperCase() !== targetFill) {
            el.fillHex = targetFill;
            changed = true;
          }
          if (el.fill && el.fill.type === 'solid' && el.fill.colorHex?.toUpperCase() !== targetFill) {
            el.fill = { ...el.fill, colorHex: targetFill };
            changed = true;
          }
        }
        if (changed) harmonizedCount++;
      }
    }

    // 7) Interior Top Page Heading Baseline Alignment (A2): lock fontSizePx, fontWeight & colorHex on the single
    // primary top page heading of same-polarity interior slides (never clobbering card headings or standalone numerals)
    if (primaryPageHeadingEl && el === primaryPageHeadingEl && memory.sharedPageHeading) {
      const sh = memory.sharedPageHeading;
      const effFs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
      if (effFs >= (elTextRole === 'primary-title' ? 24 : 36)) {
        let headingChanged = false;
        let headingNeedsCushion = false;
        const plainHeadingText = (
          el.paragraphs && el.paragraphs.length > 0
            ? el.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join('\n')
            : el.text || ''
        ).trim();
        if (Math.abs(effFs - sh.fontSizePx) > 0 && Math.abs(effFs - sh.fontSizePx) <= 12) {
          const prevFs = effFs;
          el.fontSizePx = sh.fontSizePx;
          el.paragraphs?.forEach((p) =>
            p.runs.forEach((r) => {
              const rFs = r.fontSizePx ?? prevFs;
              r.fontSizePx = Math.abs(rFs - prevFs) <= 2 ? sh.fontSizePx : Math.max(12, Math.round((rFs * sh.fontSizePx) / Math.max(1, prevFs)));
            }),
          );
          // Prevent single-line heading from wrapping when fontSizePx increases (and symmetrically widen enclosing header pill if present)
          const lines = plainHeadingText.split('\n');
          if (sh.fontSizePx > prevFs) {
            headingNeedsCushion = true;
            if (lines.length === 1 && lines[0].length > 0) {
              const padSlack = Math.min(48, Math.max(18, Math.round(sh.fontSizePx * 0.45)));
              const neededW = Math.ceil(estHeadingLineW(lines[0], sh.fontSizePx) + padSlack);
              if (neededW > el.w) {
                const tCx = el.x + el.w * 0.5;
                const tCy = el.y + el.h * 0.5;
                const hostPill = topHeaderPillsForHeadingGuard.find(
                  (p) => tCx >= p.x - 4 && tCx <= p.x + p.w + 4 && tCy >= p.y - 4 && tCy <= p.y + p.h + 4,
                );
                if (hostPill && neededW + 16 > hostPill.w) {
                  const grow = Math.min(96, neededW + 16 - hostPill.w);
                  const pCx = hostPill.x + hostPill.w * 0.5;
                  const nextPillW = Math.min(1180, hostPill.w + grow);
                  hostPill.x = Math.max(16, Math.min(1280 - nextPillW - 16, Math.round(pCx - nextPillW * 0.5)));
                  hostPill.w = nextPillW;
                }
                const minL = hostPill ? Math.max(12, hostPill.x + 6) : 16;
                const maxR = hostPill ? Math.min(1268, hostPill.x + hostPill.w - 6) : 1264;
                const nextW = Math.min(neededW, Math.max(el.w, maxR - minL));
                if (el.align === 'center') {
                  const cx = hostPill ? hostPill.x + hostPill.w * 0.5 : tCx;
                  el.x = Math.max(minL, Math.min(Math.max(minL, maxR - nextW), Math.round(cx - nextW * 0.5)));
                }
                el.w = Math.max(16, Math.min(1280 - el.x, Math.round(nextW)));
              }
            }
          } else if (sh.fontSizePx < prevFs && lines.length === 1 && lines[0].length > 0) {
            // Trim excessive stale trailing box whitespace when a single-line heading shrinks so empty right/left
            // margins never graze an adjacent contrasting card and trip 3-point contrast checks!
            const p0Runs = el.paragraphs?.[0]?.runs;
            const rawW =
              p0Runs && p0Runs.length >= 2
                ? p0Runs.reduce((sum, r) => sum + estHeadingLineW(r.text || '', r.fontSizePx ?? sh.fontSizePx), 0)
                : estHeadingLineW(lines[0], sh.fontSizePx);
            const lsExtra = (el.letterSpacingPx ?? 0) * Math.max(0, lines[0].length - 1);
            const padSlack = Math.min(36, Math.max(18, Math.round(sh.fontSizePx * 0.35)));
            const compactW = Math.max(48, Math.ceil(rawW + lsExtra + padSlack));
            if (compactW < el.w) {
              if (el.align === 'center') {
                el.x = Math.max(0, Math.min(1280 - compactW, Math.round(el.x + (el.w - compactW) * 0.5)));
              } else if (el.align === 'right') {
                el.x = Math.max(0, Math.min(1280 - compactW, Math.round(el.x + (el.w - compactW))));
              }
              el.w = Math.min(1280 - el.x, compactW);
            }
          }
          headingChanged = true;
        }
        const allRunsForHeading = el.paragraphs?.flatMap((p) => p.runs) || [];
        if (sh.fontFamily) {
          const deckExpectsSerifHeading = memory.typography.headingStyle === 'serif';
          const curHeadingFam = el.fontFamily || allRunsForHeading[0]?.fontFamily;
          const isBareYaHeiSh = /^['"]?\s*(?:microsoft\s+yahei|微软雅黑)\s*['"]?$/i.test(sh.fontFamily.trim());
          const wouldCorruptSerifHeading =
            (deckExpectsSerifHeading && (!isSerifFamilyName(sh.fontFamily) || isBareYaHeiSh)) ||
            (!memory.typography.headingStyle && isSerifFamilyName(curHeadingFam) && isBareYaHeiSh);
          const runFamilies = new Set(
            allRunsForHeading.map((r) => (r.fontFamily || '').trim()).filter(Boolean),
          );
          if (wouldCorruptSerifHeading) {
            if (deckExpectsSerifHeading && !isSerifFamilyName(curHeadingFam) && runFamilies.size <= 1) {
              el.fontFamily = serifStack;
              for (const r of allRunsForHeading) r.fontFamily = serifStack;
              headingChanged = true;
            }
          } else if (runFamilies.size <= 1) {
            const canonicalShFam =
              sh.fontFamily.includes(',') ||
              isCalligraphyFamilyName(sh.fontFamily) ||
              isMonoFamilyName(sh.fontFamily)
                ? sh.fontFamily
                : isSerifFamilyName(sh.fontFamily)
                  ? serifStack
                  : sansStack;
            if (el.fontFamily !== canonicalShFam) {
              el.fontFamily = canonicalShFam;
              for (const r of allRunsForHeading) r.fontFamily = canonicalShFam;
              headingChanged = true;
            }
          }
        }
        const hasMixedHeadingWeights =
          allRunsForHeading.length >= 2 &&
          allRunsForHeading.some((r) => (r.fontWeight ?? (r.bold ? 700 : 400)) >= 600) &&
          allRunsForHeading.some((r) => (r.fontWeight ?? (r.bold ? 700 : 400)) < 600);
        const curFw = el.fontWeight ?? (el.bold ? 700 : 400);
        if (!hasMixedHeadingWeights && curFw !== sh.fontWeight) {
          if (curFw < 600 && sh.fontWeight >= 600) {
            headingNeedsCushion = true;
          }
          el.fontWeight = sh.fontWeight;
          el.bold = sh.fontWeight >= 600;
          el.paragraphs?.forEach((p) =>
            p.runs.forEach((r) => {
              r.fontWeight = sh.fontWeight;
              r.bold = sh.fontWeight >= 600;
            }),
          );
          headingChanged = true;
        }
        // Add vertical (+6px) and single-line horizontal (+8%) cushion when heading size or weight bumped upward
        // so Chromium DOM measurement never reports tiny +4..6px overflows.
        if (headingNeedsCushion) {
          el.h = Math.min(720 - el.y, el.h + 6);
          if (plainHeadingText && !plainHeadingText.includes('\n')) {
            const cushionedW = Math.ceil(el.w * 1.08);
            const tCx = el.x + el.w * 0.5;
            const tCy = el.y + el.h * 0.5;
            const hostPill = topHeaderPillsForHeadingGuard.find(
              (p) => tCx >= p.x - 4 && tCx <= p.x + p.w + 4 && tCy >= p.y - 4 && tCy <= p.y + p.h + 4,
            );
            if (hostPill && cushionedW + 16 > hostPill.w) {
              const grow = Math.min(96, cushionedW + 16 - hostPill.w);
              const pCx = hostPill.x + hostPill.w * 0.5;
              const nextPillW = Math.min(1180, hostPill.w + grow);
              hostPill.x = Math.max(16, Math.min(1280 - nextPillW - 16, Math.round(pCx - nextPillW * 0.5)));
              hostPill.w = nextPillW;
            }
            const minL = hostPill ? Math.max(12, hostPill.x + 6) : 16;
            const maxSiblingRight = elements
              .filter(
                (o) =>
                  o !== el &&
                  o.kind === 'text' &&
                  Math.min(o.y + o.h, el.y + el.h) > Math.max(o.y, el.y) + 6 &&
                  o.x > el.x + el.w - 8,
              )
              .reduce((minX, o) => Math.min(minX, o.x - 10), 1264);
            const maxR = hostPill ? Math.min(1268, hostPill.x + hostPill.w - 6) : maxSiblingRight;
            const nextW = Math.min(cushionedW, Math.max(el.w, maxR - minL));
            if (nextW > el.w) {
              if (el.align === 'center') {
                const cx = hostPill ? hostPill.x + hostPill.w * 0.5 : tCx;
                el.x = Math.max(minL, Math.min(Math.max(minL, maxR - nextW), Math.round(cx - nextW * 0.5)));
              } else if (el.align === 'right') {
                const oldRight = Math.min(maxR, el.x + el.w);
                el.x = Math.max(minL, Math.round(oldRight - nextW));
              }
              el.w = Math.max(16, Math.min(1280 - el.x, Math.round(nextW)));
            }
          }
        }
        // Align colorHex ONLY for close neutral drift (rgbDist <= 45) or bleached-to-white rescue
        // (protects intentional per-slide distinct-hue headings & multi-run colored accents)
        const targetLum = parseHexLumSimple(sh.colorHex);
        const localBgLum = resolveLocalBackdropLum(el);
        const contrastSafe = targetLum === null || localBgLum === null || Math.abs(targetLum - localBgLum) >= 55;
        const targetRgb = parseRgbSimple(sh.colorHex);
        if (contrastSafe && targetRgb) {
          const targetHsv = rgbToHsvSimple(targetRgb[0], targetRgb[1], targetRgb[2]);
          const shouldHarmonizeRunColor = (curHex?: string): boolean => {
            if (!curHex) return true;
            if (curHex.toUpperCase() === sh.colorHex.toUpperCase()) return false;
            const rgb = parseRgbSimple(curHex);
            if (!rgb) return true;
            const hsv = rgbToHsvSimple(rgb[0], rgb[1], rgb[2]);
            const rgbDist = Math.hypot(rgb[0] - targetRgb[0], rgb[1] - targetRgb[1], rgb[2] - targetRgb[2]);
            if (rgbDist <= 45) return true;
            // Bleached/near-neutral heading (e.g. #FFF7EF when locked heading is warm gold #FFD295)
            if (hsv.s <= 0.16 && Math.abs(hsv.v - targetHsv.v) <= 0.30) return true;
            return false;
          };

          const allRuns = allRunsForHeading;
          if (allRuns.length >= 2) {
            const distinctColors = new Set(
              allRuns.map((r) => (r.colorHex || el.colorHex || '').toUpperCase()).filter(Boolean),
            );
            if (distinctColors.size >= 2) {
              // Multi-color heading (e.g. green "01/" + dark title): NEVER touch accent runs; only harmonize dominant main run on close/bleached drift
              const dominantRun = [...allRuns]
                .filter((r) => (r.text || '').trim().length > 0)
                .sort((a, b) => (b.text || '').trim().length - (a.text || '').trim().length)[0];
              const domHex = (dominantRun?.colorHex || el.colorHex || '').toUpperCase();
              if (shouldHarmonizeRunColor(domHex)) {
                el.colorHex = sh.colorHex.toUpperCase();
                for (const r of allRuns) {
                  if ((r.colorHex || '').toUpperCase() === domHex) {
                    r.colorHex = sh.colorHex.toUpperCase();
                    headingChanged = true;
                  }
                }
              }
            } else if (shouldHarmonizeRunColor(el.colorHex || allRuns[0]?.colorHex)) {
              el.colorHex = sh.colorHex.toUpperCase();
              for (const r of allRuns) r.colorHex = sh.colorHex.toUpperCase();
              headingChanged = true;
            }
          } else if (shouldHarmonizeRunColor(el.colorHex || allRuns[0]?.colorHex)) {
            el.colorHex = sh.colorHex.toUpperCase();
            el.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.colorHex = sh.colorHex.toUpperCase(); }));
            headingChanged = true;
          }
        }
        if (headingChanged) harmonizedCount++;
      }
    }

    // 8) All-Role Font Stack Unification (VLM-authored textRole first; minimal fallback when absent)
    if (
      memory.lockedFromSlideIndices.length > 0 &&
      el.kind === 'text' &&
      !el.verticalText &&
      !el.textStroke
    ) {
      const effFs8 = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 0;
      const isFallbackHeading8 =
        el === primaryPageHeadingEl ||
        (isContentSlide && el === detectedInteriorHeadingEl) ||
        coverPrimaryTitleSet.has(el);
      const isPrimaryHeading8 = elTextRole === 'primary-title' || (!elTextRole && isFallbackHeading8);
      const isChromeRole8 =
        elTextRole === 'header' ||
        elTextRole === 'footer' ||
        (!elTextRole && ((el.y <= 92 && effFs8 <= 48 && !isPrimaryHeading8) || (el.y >= 636 && effFs8 <= 40)));
      if (!isChromeRole8 && elTextRole !== 'watermark') {
        if (isPrimaryHeading8) {
          const curPrimaryFam8 = el.fontFamily || el.paragraphs?.[0]?.runs?.[0]?.fontFamily;
          const preserveCoverSerif8 = Boolean(
            !isContentSlide &&
              options?.preserveCoverSerifHeading &&
              targetHeadingStyle === 'sans' &&
              (isSerifFamilyName(curPrimaryFam8) || elTextRole === 'primary-title'),
          );
          if (preserveCoverSerif8) {
            if (!curPrimaryFam8 || !curPrimaryFam8.includes(',') || !isSerifFamilyName(curPrimaryFam8)) {
              if (harmonizeElementFontFamily(el, serifStack, 'serif')) {
                harmonizedCount++;
              }
            }
          } else {
            const shFam8 = memory.sharedPageHeading?.fontFamily?.trim();
            const effectiveHeadingStack =
              shFam8 &&
              shFam8.includes(',') &&
              !isCalligraphyFamilyName(shFam8) &&
              !isMonoFamilyName(shFam8) &&
              isSerifFamilyName(shFam8) === (targetHeadingStyle === 'serif')
                ? shFam8
                : targetHeadingStack;
            if (harmonizeElementFontFamily(el, effectiveHeadingStack, targetHeadingStyle)) {
              harmonizedCount++;
            }
          }
        } else {
          const isKpiNumeral8 =
            elTextRole === 'kpi-number' ||
            (!elTextRole && isStandaloneKpiNumeralText(getElementPlainTrimmedText(el)) && effFs8 >= 22);
          if (isKpiNumeral8 && targetNumeralStack && targetNumeralStyle) {
            if (harmonizeElementFontFamily(el, targetNumeralStack, targetNumeralStyle)) {
              harmonizedCount++;
            }
          } else if (
            harmonizeElementFontFamily(
              el,
              targetBodyStack,
              targetBodyStyle,
              targetNumeralStack,
              targetNumeralStyle,
            )
          ) {
            harmonizedCount++;
          }
        }
      }
    }
  }

  return { elements, harmonizedCount };
}

export function harmonizeSlideCanvasBackgroundWithMemory(
  slide: SlideSpec,
  memory: DeckDesignMemory | null | undefined,
  ds: DesignSystem,
  slidePlan?: VisualSlidePlan | null,
): { changed: boolean; prevBgHex?: string; nextBgHex?: string; scrimsSynced: number } {
  if (!memory?.backgroundColorHex || memory.lockedFromSlideIndices.length === 0 || !slide.freeform) {
    return { changed: false, scrimsSynced: 0 };
  }
  if (slide.freeform.backgroundDataUrl) {
    return { changed: false, scrimsSynced: 0 };
  }
  if (slidePlan?.backdropPlan?.sharesDeckCanvas === false) {
    return { changed: false, scrimsSynced: 0 };
  }
  const effArch = slide.sourceArchetype || slide.archetype;
  if (
    slidePlan?.backdropPlan?.sharesDeckCanvas !== true &&
    memory.allowDistinctCoverCanvas === true &&
    effArch === 'hero-cover'
  ) {
    return { changed: false, scrimsSynced: 0 };
  }
  const backdropMode = slidePlan?.backdropPlan?.mode || slide.freeform.vlmAudit?.backdropMode;
  if (
    backdropMode === 'fullbleed-photo' ||
    backdropMode === 'fullbleed-clean-plate' ||
    backdropMode === 'textured-frame-plate'
  ) {
    return { changed: false, scrimsSynced: 0 };
  }
  const elements = slide.freeform.elements || [];
  const hasFullCanvasOpaqueImage = elements.some(
    (el) => el.kind === 'image' && !el.transparentAsset && el.w >= 1150 && el.h >= 640,
  );
  if (hasFullCanvasOpaqueImage) {
    return { changed: false, scrimsSynced: 0 };
  }

  const curBgRaw = (slide.freeform.backgroundColor || ds.palette.bg || '').trim();
  const targetBg = memory.backgroundColorHex.trim().toUpperCase();
  const curRgb = parseRgbHexPlanner(curBgRaw);
  const targetRgb = parseRgbHexPlanner(targetBg);
  if (!curRgb || !targetRgb) {
    return { changed: false, scrimsSynced: 0 };
  }
  const curLum = 0.299 * curRgb[0] + 0.587 * curRgb[1] + 0.114 * curRgb[2];
  const targetLum = 0.299 * targetRgb[0] + 0.587 * targetRgb[1] + 0.114 * targetRgb[2];
  if ((curLum < 125) !== (targetLum < 125)) {
    return { changed: false, scrimsSynced: 0 };
  }

  const prevBgHex = curBgRaw.toUpperCase();
  if (prevBgHex === targetBg) {
    return { changed: false, scrimsSynced: 0 };
  }

  slide.freeform.backgroundColor = targetBg;
  const dsBgRgb = parseRgbHexPlanner(ds.palette.bg);
  const isNearPrevBg = (hex?: string): boolean => {
    const rgb = parseRgbHexPlanner(hex);
    if (!rgb) return false;
    if (Math.hypot(rgb[0] - curRgb[0], rgb[1] - curRgb[1], rgb[2] - curRgb[2]) <= 28) return true;
    if (dsBgRgb && Math.hypot(rgb[0] - dsBgRgb[0], rgb[1] - dsBgRgb[1], rgb[2] - dsBgRgb[2]) <= 28) {
      return true;
    }
    return false;
  };

  let scrimsSynced = 0;
  for (const el of elements) {
    if (el.kind !== 'shape' || !el.id.startsWith('scrim_')) continue;
    let synced = false;
    if (el.fillHex && isNearPrevBg(el.fillHex) && el.fillHex.toUpperCase() !== targetBg) {
      el.fillHex = targetBg;
      synced = true;
    }
    if (el.gradientFrom && isNearPrevBg(el.gradientFrom) && el.gradientFrom.toUpperCase() !== targetBg) {
      el.gradientFrom = targetBg;
      synced = true;
    }
    if (el.gradientTo && isNearPrevBg(el.gradientTo) && el.gradientTo.toUpperCase() !== targetBg) {
      el.gradientTo = targetBg;
      synced = true;
    }
    if (el.gradientStops) {
      for (const st of el.gradientStops) {
        if (st.colorHex && isNearPrevBg(st.colorHex) && st.colorHex.toUpperCase() !== targetBg) {
          st.colorHex = targetBg;
          synced = true;
        }
      }
    }
    if (el.fill) {
      if (el.fill.type === 'solid' && isNearPrevBg(el.fill.colorHex) && el.fill.colorHex.toUpperCase() !== targetBg) {
        el.fill = { ...el.fill, colorHex: targetBg };
        synced = true;
      } else if (el.fill.type === 'linear' || el.fill.type === 'radial') {
        let stopChanged = false;
        const nextStops = el.fill.stops.map((st) => {
          if (st.colorHex && isNearPrevBg(st.colorHex) && st.colorHex.toUpperCase() !== targetBg) {
            stopChanged = true;
            return { ...st, colorHex: targetBg };
          }
          return st;
        });
        if (stopChanged) {
          el.fill = { ...el.fill, stops: nextStops };
          synced = true;
        }
      }
    }
    if (synced) scrimsSynced++;
  }

  return { changed: true, prevBgHex, nextBgHex: targetBg, scrimsSynced };
}

export function finalizeDeckDesignMemoryAcrossSlides(
  slides: SlideSpec[],
  memory: DeckDesignMemory | null | undefined,
  ds: DesignSystem,
  slidePlansByIndex?: Map<number, VisualSlidePlan | null>,
): { changedSlideIndices: number[]; fontOrSizeChangedIndices: number[]; totalHarmonized: number } {
  const changedSlideIndices: number[] = [];
  const fontOrSizeChangedIndices: number[] = [];
  let totalHarmonized = 0;
  if (!memory || memory.lockedFromSlideIndices.length === 0) {
    return { changedSlideIndices, fontOrSizeChangedIndices, totalHarmonized };
  }

  const origDsSnapshot: DesignSystem = { ...ds, palette: { ...ds.palette } };
  if (memory.backgroundColorHex) {
    const targetLum = parseHexLumaPlanner(memory.backgroundColorHex);
    if (targetLum !== null && (targetLum < 125) === Boolean(ds.isDark)) {
      ds.palette.bg = memory.backgroundColorHex.trim().toUpperCase();
    }
  }

  for (let idx = 0; idx < slides.length; idx++) {
    const slide = slides[idx];
    if (!slide || slide.archetype !== 'freeform-canvas' || !slide.freeform) continue;
    const slidePlan = slidePlansByIndex?.get(idx);
    const bgRes = harmonizeSlideCanvasBackgroundWithMemory(
      slide,
      memory,
      origDsSnapshot,
      slidePlan,
    );
    const effectiveArch = slide.sourceArchetype || slide.archetype;
    const isContentSlide =
      idx > 0 &&
      effectiveArch !== 'hero-cover' &&
      effectiveArch !== 'closing-cta' &&
      effectiveArch !== 'section-divider';
    const coverOwnHeadingStyle =
      slidePlan?.typographySystem?.headingStyle || slide.freeform.vlmAudit?.typographySystem?.headingStyle;
    const preserveCoverSerifHeading = idx === 0 && !isContentSlide && coverOwnHeadingStyle === 'serif';
    const slideDs: DesignSystem = {
      ...ds,
      palette: { ...ds.palette, bg: slide.freeform.backgroundColor || ds.palette.bg },
    };
    const memRes = applyDeckDesignMemoryToSlide(
      slide.freeform.elements,
      memory,
      isContentSlide,
      slideDs,
      preserveCoverSerifHeading ? { preserveCoverSerifHeading: true } : undefined,
    );
    slide.freeform.elements = memRes.elements;
    if (bgRes.changed || memRes.harmonizedCount > 0) {
      changedSlideIndices.push(idx);
    }
    if (memRes.harmonizedCount > 0) {
      fontOrSizeChangedIndices.push(idx);
    }
    totalHarmonized += memRes.harmonizedCount + (bgRes.changed ? 1 : 0);
  }

  return { changedSlideIndices, fontOrSizeChangedIndices, totalHarmonized };
}

function hasVisionApiKey(config: AiProviderConfig): boolean {
  return hasUsableVisionConfig(config);
}

function buildVisionFallbackConfig(aiConfig: AiProviderConfig): AiProviderConfig | null {
  const normUrl = (u?: string) => (u || '').trim().replace(/\/+$/, '');
  const hasDistinctLlm =
    Boolean(aiConfig.llmApiKey?.trim()) &&
    Boolean(aiConfig.llmModel?.trim()) &&
    (normUrl(aiConfig.visionBaseUrl || aiConfig.llmBaseUrl) !== normUrl(aiConfig.llmBaseUrl) ||
      (aiConfig.visionModel || aiConfig.llmModel) !== aiConfig.llmModel);
  if (!hasDistinctLlm) return null;
  const candidate: AiProviderConfig = {
    ...aiConfig,
    visionBaseUrl: aiConfig.llmBaseUrl,
    visionApiKey: aiConfig.llmApiKey,
    visionModel: aiConfig.llmModel,
    visionThinkingLevel: aiConfig.visionThinkingLevel,
  };
  // Never fall back from a failed vision model to a known pure-text model (e.g. deepseek-chat)
  if (!hasUsableVisionConfig({ ...candidate, visionModel: '' })) {
    return null;
  }
  return candidate;
}

function describeObservedTopKeys(rawObj: unknown): string {
  if (rawObj === null) return 'null';
  if (Array.isArray(rawObj)) {
    const item0 = rawObj[0];
    if (item0 && typeof item0 === 'object' && !Array.isArray(item0)) {
      const innerKeys = Object.keys(item0 as Record<string, unknown>).slice(0, 8).join(',');
      return `Array(${rawObj.length})[${innerKeys || 'empty'}]`;
    }
    return `Array(${rawObj.length})`;
  }
  if (rawObj && typeof rawObj === 'object') {
    const keys = Object.keys(rawObj as Record<string, unknown>).slice(0, 10);
    return keys.length > 0 ? keys.join(',') : 'empty';
  }
  return typeof rawObj;
}

function normalizeKeyAliases(
  rec: Record<string, unknown>,
  aliasMap: ReadonlyArray<readonly [string, ReadonlyArray<string>]>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rec };
  for (const [target, aliases] of aliasMap) {
    if (out[target] !== undefined) continue;
    for (const alias of aliases) {
      if (out[alias] !== undefined) {
        out[target] = out[alias];
        break;
      }
    }
  }
  return out;
}

function normalizeTypographySystemObj(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  return normalizeKeyAliases(raw as Record<string, unknown>, [
    ['headingStyle', ['heading_style']],
    ['bodyStyle', ['body_style']],
    ['numeralStyle', ['numeral_style']],
    ['kickerStyle', ['kicker_style']],
    ['siblingCardConsistency', ['sibling_card_consistency']],
    ['headingFontFamily', ['heading_font_family', 'headingFont', 'heading_font']],
    ['bodyFontFamily', ['body_font_family', 'bodyFont', 'body_font']],
    ['numeralFontFamily', ['numeral_font_family', 'numeralFont', 'numeral_font']],
  ]);
}

function normalizeHeaderOrFooterHintObj(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  return normalizeKeyAliases(raw as Record<string, unknown>, [
    ['fontFamily', ['font_family']],
    ['fontSizePx', ['font_size_px']],
    ['hasBrandDot', ['has_brand_dot']],
    ['hasRule', ['has_rule']],
    ['progressBarStyle', ['progress_bar_style']],
    ['textColorHex', ['text_color_hex']],
    ['ruleColorHex', ['rule_color_hex']],
  ]);
}

const DECK_PLAN_WRAPPER_KEYS = [
  'deckPlan',
  'deck_plan',
  'visualDeckPlan',
  'visual_deck_plan',
  'plan',
  'data',
  'result',
  'output',
  'response',
] as const;

const DECK_PLAN_ALIAS_MAP: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ['visualStyle', ['visual_style']],
  ['allowWebSearchDefault', ['allow_web_search_default']],
  ['slideRoles', ['slide_roles']],
  ['interiorCanvasPolarity', ['interior_canvas_polarity']],
  ['interiorBackgroundHex', ['interior_background_hex']],
  ['sharedInteriorCanvasHex', ['shared_interior_canvas_hex']],
  ['allowDistinctCoverCanvas', ['allow_distinct_cover_canvas']],
  ['sharedTexturedFrameSlideIndices', ['shared_textured_frame_slide_indices']],
  ['sharedFrameAnchorSlideIndex', ['shared_frame_anchor_slide_index']],
  ['sharedRepeatedMotifs', ['shared_repeated_motifs']],
  ['typographySystem', ['typography_system']],
  ['headerStyleHint', ['header_style_hint']],
  ['footerStyleHint', ['footer_style_hint']],
  ['deckTokens', ['deck_tokens', 'tokens']],
];

function normalizeDeckTokensObj(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  return normalizeKeyAliases(raw as Record<string, unknown>, [
    ['primaryBgHex', ['primary_bg_hex', 'bg_hex', 'background_hex']],
    ['cardFillHex', ['card_fill_hex']],
    ['cardBorderHex', ['card_border_hex']],
    ['cardRadiusPx', ['card_radius_px']],
    ['cardHasShadow', ['card_has_shadow']],
    ['accentHex', ['accent_hex']],
    ['accentAltHex', ['accent_alt_hex']],
    ['headingColorHex', ['heading_color_hex']],
    ['bodyColorHex', ['body_color_hex']],
  ]);
}

function normalizeDeckPlanObjectKeys(rec: Record<string, unknown>): Record<string, unknown> {
  const out = normalizeKeyAliases(rec, DECK_PLAN_ALIAS_MAP);
  if (Array.isArray(out.sharedRepeatedMotifs)) {
    out.sharedRepeatedMotifs = out.sharedRepeatedMotifs.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? normalizeKeyAliases(item as Record<string, unknown>, [['slideIndices', ['slide_indices']]])
        : item,
    );
  }
  if (out.typographySystem && typeof out.typographySystem === 'object') {
    out.typographySystem = normalizeTypographySystemObj(out.typographySystem);
  }
  if (out.headerStyleHint && typeof out.headerStyleHint === 'object') {
    out.headerStyleHint = normalizeHeaderOrFooterHintObj(out.headerStyleHint);
  }
  if (out.footerStyleHint && typeof out.footerStyleHint === 'object') {
    out.footerStyleHint = normalizeHeaderOrFooterHintObj(out.footerStyleHint);
  }
  if (out.deckTokens && typeof out.deckTokens === 'object') {
    out.deckTokens = normalizeDeckTokensObj(out.deckTokens);
  }
  return out;
}

/**
 * Unwraps single-element arrays and common outer wrapper objects (e.g. `{ deckPlan: {...} }`, `{ data: {...} }`),
 * and losslessly maps common `snake_case` top-level keys to canonical camelCase `DeckVisualPlan` fields.
 * Strictly preserves empty/off-schema rejection via `hasDeckPlanSignalKeys`.
 */
export function unwrapAndNormalizeDeckPlanPayload(rawObj: unknown, depth = 0): unknown {
  let cur: unknown = rawObj;
  for (let i = 0; i < 2; i++) {
    if (Array.isArray(cur) && cur.length === 1 && cur[0] && typeof cur[0] === 'object') {
      cur = cur[0];
    } else {
      break;
    }
  }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return rawObj;
  const normalized = normalizeDeckPlanObjectKeys(cur as Record<string, unknown>);
  if (hasDeckPlanSignalKeys(normalized)) return normalized;
  if (depth < 2) {
    for (const wk of DECK_PLAN_WRAPPER_KEYS) {
      const inner = (cur as Record<string, unknown>)[wk];
      if (!inner || typeof inner !== 'object') continue;
      const unwrapped = unwrapAndNormalizeDeckPlanPayload(inner, depth + 1);
      if (hasDeckPlanSignalKeys(unwrapped)) return unwrapped;
    }
  }
  return normalized;
}

/**
 * Verifies a parsed VLM JSON payload contains genuine DeckVisualPlan signal keys
 * (rejecting empty `{}` or off-schema JSON that forgiving `.catch()` schemas would otherwise accept).
 */
export function hasDeckPlanSignalKeys(rawObj: unknown): boolean {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return false;
  const rec = rawObj as Record<string, unknown>;
  return (
    typeof rec.visualStyle === 'string' ||
    typeof rec.allowWebSearchDefault === 'boolean' ||
    Array.isArray(rec.slideRoles) ||
    typeof rec.interiorCanvasPolarity === 'string' ||
    typeof rec.interiorBackgroundHex === 'string' ||
    typeof rec.sharedInteriorCanvasHex === 'string' ||
    Array.isArray(rec.sharedTexturedFrameSlideIndices) ||
    Boolean(rec.typographySystem && typeof rec.typographySystem === 'object')
  );
}

function isRasterUrl(url?: string): boolean {
  return Boolean(url && /^data:image\/(?:png|jpeg|jpg|webp);base64,/i.test(url.slice(0, 64).trimStart()));
}

// ═══════════════════════════════════════════════════════════════════════════════
// VLM Visual Photo Curator — 2x3 Contact-Sheet Picker (Item 5)
// ═══════════════════════════════════════════════════════════════════════════════

export interface WebPhotoCuratorCandidate {
  dataUrl: string;
  title?: string;
  host?: string;
  width?: number;
  height?: number;
  /** Non-empty text snippets detected inside the photo by offline RapidOCR (strong hint for HUD/UI/watermark overlays). */
  ocrSnippets?: string[];
}

export interface WebPhotoCuratorDecision {
  decision: 'selected' | 'none' | 'skipped';
  /** 0-based index into the input candidates array when decision === 'selected'. */
  selectedIndex?: number;
  reason?: string;
  contactSheetDataUrl?: string;
  /** Optional VLM-recommended text color (`#RRGGBB`) for text overlaid on the chosen photo. */
  recommendedTextColorHex?: string;
  /** Optional VLM-recommended text shadow flag for legibility over the chosen photo. */
  recommendedTextShadow?: boolean;
}
export type VlmWebPhotoCuratorResult = WebPhotoCuratorDecision;

export type WebPhotoCuratorOverride = (params: {
  candidates: WebPhotoCuratorCandidate[];
  contactSheetDataUrl: string;
  slotMap: Array<{ slot: number; originalIndex: number }>;
  query: string;
  deckTitle?: string;
  slideTitle?: string;
  referenceImageDataUrl?: string;
  harmonizeTheme?: 'none' | 'dark' | 'light';
  overlaidTextHint?: string;
}) => Promise<{
  selectedIndex: number | 'NONE';
  reason?: string;
  recommendedTextColorHex?: string;
  recommendedTextShadow?: boolean;
}>;

/**
 * Stitches up to 6 candidate web photos into a numbered 2x3 letterboxed contact sheet and runs
 * 1 fast VLM visual curation call to choose the cleanest, watermark-free, subtitle-free,
 * topic-accurate photograph — or return "NONE" to cleanly fall back to 2K I2I!
 */
export async function curateWebPhotoCandidatesViaVlm(params: {
  candidates: WebPhotoCuratorCandidate[];
  query: string;
  deckTitle?: string;
  slideTitle?: string;
  referenceImageDataUrl?: string;
  orientation?: 'landscape' | 'portrait' | 'square' | 'any';
  harmonizeTheme?: 'none' | 'dark' | 'light';
  overlaidTextHint?: string;
  aiConfig?: AiProviderConfig;
  curatorOverride?: WebPhotoCuratorOverride;
  onError?: (reason: string) => void;
}): Promise<WebPhotoCuratorDecision> {
  const inputSlice = (params.candidates || []).slice(0, 6);
  const usableEntries = inputSlice
    .map((candidate, inputIndex) => ({ candidate, inputIndex }))
    .filter(({ candidate }) => Boolean(candidate?.dataUrl && isRasterUrl(candidate.dataUrl)));
  if (usableEntries.length === 0) {
    return { decision: 'skipped', reason: 'no raster candidates' };
  }
  const hasVision = Boolean(params.aiConfig && hasVisionApiKey(params.aiConfig));
  if (!hasVision && !params.curatorOverride) {
    return { decision: 'skipped', reason: 'no vision key' };
  }

  let sheetUrl = '';
  let slotMap: Array<{ slot: number; originalIndex: number }> = [];
  try {
    const contactSheetReq = {
      images: usableEntries.map((u) => u.candidate.dataUrl),
      cols: 3,
      rows: 2,
      tileW: 640,
      tileH: 400,
      quality: 88,
    };
    const sheet = await buildPhotoContactSheetViaPython(contactSheetReq);
    sheetUrl = sheet.dataUrl;
    // Remap Python's usable-array index back to the exact 0-based index in params.candidates!
    slotMap = (sheet.slotMap || [])
      .filter((sm) => sm.originalIndex >= 0 && sm.originalIndex < usableEntries.length)
      .map((sm) => ({
        slot: sm.slot,
        originalIndex: usableEntries[sm.originalIndex].inputIndex,
      }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    params.onError?.(`contact sheet build failed: ${msg}`);
    return { decision: 'skipped', reason: msg };
  }
  if (!sheetUrl || slotMap.length === 0) {
    return { decision: 'skipped', reason: 'empty contact sheet' };
  }

  if (params.curatorOverride) {
    try {
      const ov = await params.curatorOverride({
        candidates: inputSlice,
        contactSheetDataUrl: sheetUrl,
        slotMap,
        query: params.query,
        deckTitle: params.deckTitle,
        slideTitle: params.slideTitle,
        referenceImageDataUrl: params.referenceImageDataUrl,
        harmonizeTheme: params.harmonizeTheme,
        overlaidTextHint: params.overlaidTextHint,
      });
      if (ov.selectedIndex === 'NONE' || ov.selectedIndex === 0) {
        return { decision: 'none', reason: ov.reason || 'curator rejected all candidates', contactSheetDataUrl: sheetUrl };
      }
      const mapped = slotMap.find((s) => s.slot === ov.selectedIndex);
      if (mapped && mapped.originalIndex >= 0 && mapped.originalIndex < inputSlice.length) {
        const recColor = normalizeHexColor(ov.recommendedTextColorHex);
        return {
          decision: 'selected',
          selectedIndex: mapped.originalIndex,
          reason: ov.reason,
          contactSheetDataUrl: sheetUrl,
          ...(recColor ? { recommendedTextColorHex: recColor } : {}),
          ...(typeof ov.recommendedTextShadow === 'boolean'
            ? { recommendedTextShadow: ov.recommendedTextShadow }
            : {}),
        };
      }
      return { decision: 'none', reason: 'invalid override index', contactSheetDataUrl: sheetUrl };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      params.onError?.(msg);
      return { decision: 'skipped', reason: msg, contactSheetDataUrl: sheetUrl };
    }
  }

  const slotMeta = slotMap.map((sm) => {
    const c = inputSlice[sm.originalIndex];
    const cleanOcr = Array.isArray(c?.ocrSnippets)
      ? c.ocrSnippets.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 8)
      : [];
    return {
      slot: sm.slot,
      title: (c?.title || '').slice(0, 60),
      host: c?.host || '',
      size: c?.width && c?.height ? `${c.width}x${c.height}` : undefined,
      ...(cleanOcr.length > 0 ? { ocrSnippets: cleanOcr } : {}),
    };
  });

  const hasRef = Boolean(params.referenceImageDataUrl && isRasterUrl(params.referenceImageDataUrl));
  const queryWantsNight = /(?:夜景|夜游|夜色|灯光|灯光秀|灯火|夜晚|不夜城|夜市|华灯|黄昏|日落|夕阳|晚霞|暮色|\b(?:dusk|night|nightscape|nighttime|twilight|sunset|lanterns?|evening)\b)/i.test(
    `${params.query} ${params.slideTitle || ''} ${params.deckTitle || ''}`,
  );
  const queryWantsDaylight = /(?:白天|晴天|蓝天|白云|阳光明媚|日光|\b(?:daylight|sunny|midday|morning)\b)/i.test(
    `${params.query} ${params.slideTitle || ''}`,
  );
  const lightCanvasHarmonyNote =
    params.harmonizeTheme === 'light' && !queryWantsNight
      ? ' LIGHT-CANVAS HARMONY: prefer bright daylight or naturally well-lit scenes over dark black-sky night/neon shots. When the reference shows an airy bright environmental/architectural scene, reject dark studio backdrops, severely underexposed dark interiors, and tight posed studio headshots in favor of bright natural-light scenes matching the reference framing.'
      : '';
  const darkCanvasHarmonyNote =
    (params.harmonizeTheme === 'dark' || queryWantsNight) && !queryWantsDaylight
      ? ' DARK/TWILIGHT MOOD HARMONY: reject glaring daylight or flat overcast snapshots that clash with dark/twilight slides, and reject bright warm-glare/overexposed/blurry candidates when the reference panel is a cool dark-key architectural/industrial/tech hero; prefer sharp low-key, dusk, or night lighting matching the reference mood (return "NONE" if none fit).'
      : hasRef
        ? ' MOOD HARMONY: when Image 2 shows a dark, twilight, or golden-hour mood, reject clashing bright overcast daylight photos.'
        : '';
  const cleanOverlaidTextHint = params.overlaidTextHint?.trim();
  const overlaidTextNote = cleanOverlaidTextHint
    ? ` For overlaid text zones (${cleanOverlaidTextHint}), prefer candidates whose aspect ratio and local zone luminance/clutter stay clean, and ensure "recommendedTextColorHex" ("#RRGGBB") and "recommendedTextShadow" (true|false) deliver crisp >=4.5:1 contrast against EVERY spatial zone listed in overlaidTextHint.`
    : ' When overlaidTextHint spatial zones are present, ensure "recommendedTextColorHex" and "recommendedTextShadow" deliver crisp >=4.5:1 contrast across every listed zone.';
  const curatorJsonExample = cleanOverlaidTextHint
    ? `{ "selectedIndex": 1, "reason": "concise reason", "recommendedTextColorHex": "#RRGGBB", "recommendedTextShadow": true, "rejectedReasons": { "2": "watermark" } }`
    : `{ "selectedIndex": 1, "reason": "concise reason", "rejectedReasons": { "2": "watermark" } }`;
  const curatorPrompt = `You are an Editorial Photo Director curating web photography for a presentation slide.
Image 1 is a numbered contact sheet of uncropped candidates [1]..[${slotMap.length}].${hasRef ? '\nImage 2 is the Reference Slide showing target mood, subject, and framing.' : ''}

Query: "${params.query}"${params.deckTitle ? ` | Deck: "${params.deckTitle}"` : ''}${params.slideTitle ? ` | Slide: "${params.slideTitle}"` : ''}${params.orientation ? ` | Orientation: ${params.orientation}` : ''}${params.harmonizeTheme && params.harmonizeTheme !== 'none' ? ` | Canvas: ${params.harmonizeTheme}` : ''}
Metadata ("ocrSnippets" = offline OCR found inside the image; treat non-empty text as a strong red flag): ${JSON.stringify(slotMeta)}

EVALUATION CRITERIA (inspect all corners and edges):
1. Watermarks & Third-Party Brands: REJECT stock watermarks, corner media stamps, QR codes, URLs, or prominent third-party corporate/equipment brand logos printed on hero subjects (unless the query explicitly requests that brand).
2. Baked-In Text, UI/HUD & Signage: REJECT subtitles, caption banners, UI/dashboard screenshots, multi-panel collages, floating sci-fi HUDs, garbled AI text, tourist crowd-control stanchions/barrier ribbons, or dominant foreground propaganda/LED/archway/museum text signboards (check image + ocrSnippets).
3. Dark-Corner, Lower-Edge & Spatial-Zone Contrast Audit: Inspect dark corners and lower edges carefully for tiny venue signage (e.g. exit signs "安全出口", EXIT), subtle watermarks, HUD overlays, or foreground audience silhouettes/seating rows — REJECT any contaminated candidate.${overlaidTextNote}
4. Exact Subject & Subcategory Fidelity: REJECT off-topic, wrong-subcategory subjects/equipment, blurry low-res, or awkwardly cropped shots.
5. Lighting Polarity & Aesthetic Harmony: Among clean on-topic photos, pick the single sharpest, best-composed slot (1..${slotMap.length}).${lightCanvasHarmonyNote}${darkCanvasHarmonyNote} If NO candidate satisfies all criteria, return "selectedIndex": "NONE" so AI generation takes over cleanly.

Return ONLY valid JSON:
${curatorJsonExample}`;

  const contentParts: Array<
    { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
  > = [
    { type: 'text', text: curatorPrompt },
    { type: 'image_url', image_url: { url: sheetUrl } },
  ];
  if (hasRef && params.referenceImageDataUrl) {
    contentParts.push({ type: 'image_url', image_url: { url: params.referenceImageDataUrl } });
  }

  const runCuratorCall = (cfg: AiProviderConfig) =>
    callChatCompletion([{ role: 'user', content: contentParts }], cfg, {
      useVision: true,
      temperature: 0.05,
      jsonMode: true,
      maxTokens: 512,
      reasoningEffort: 'medium',
      timeoutMs: 32000,
    });

  try {
    let raw: string;
    try {
      raw = await runCuratorCall(params.aiConfig!);
    } catch (firstErr) {
      const fbCfg = buildVisionFallbackConfig(params.aiConfig!);
      if (!fbCfg) throw firstErr;
      raw = await runCuratorCall(fbCfg);
    }
    const parsed = extractJsonFromText<{
      selectedIndex?: number | string;
      reason?: string;
      recommendedTextColorHex?: unknown;
      recommended_text_color_hex?: unknown;
      recommendedTextShadow?: unknown;
      recommended_text_shadow?: unknown;
    }>(raw);
    const rawIdx = parsed?.selectedIndex;
    if (rawIdx === undefined) {
      return {
        decision: 'skipped',
        reason: 'malformed curator response (missing selectedIndex)',
        contactSheetDataUrl: sheetUrl,
      };
    }
    if (
      rawIdx === 'NONE' ||
      rawIdx === 'none' ||
      rawIdx === null ||
      rawIdx === 0 ||
      (typeof rawIdx === 'string' && rawIdx.trim().toUpperCase() === 'NONE')
    ) {
      return {
        decision: 'none',
        reason: typeof parsed?.reason === 'string' ? parsed.reason : 'all web candidates visually rejected',
        contactSheetDataUrl: sheetUrl,
      };
    }
    const isNumericCandidate =
      (typeof rawIdx === 'number' && Number.isFinite(rawIdx)) ||
      (typeof rawIdx === 'string' && /^\s*-?\d+\s*$/.test(rawIdx));
    if (!isNumericCandidate) {
      return {
        decision: 'skipped',
        reason: `malformed curator response (non-numeric selectedIndex: ${String(rawIdx)})`,
        contactSheetDataUrl: sheetUrl,
      };
    }
    const slotNum = typeof rawIdx === 'number' ? Math.round(rawIdx) : parseInt(rawIdx.trim(), 10);
    const matched = slotMap.find((s) => s.slot === slotNum);
    if (matched && matched.originalIndex >= 0 && matched.originalIndex < inputSlice.length) {
      const recommendedTextColorHex = normalizeHexColor(
        parsed?.recommendedTextColorHex ?? parsed?.recommended_text_color_hex,
      );
      const rawShadow = parsed?.recommendedTextShadow ?? parsed?.recommended_text_shadow;
      const recommendedTextShadow = typeof rawShadow === 'boolean' ? rawShadow : undefined;
      return {
        decision: 'selected',
        selectedIndex: matched.originalIndex,
        reason: typeof parsed?.reason === 'string' ? parsed.reason : undefined,
        contactSheetDataUrl: sheetUrl,
        ...(recommendedTextColorHex ? { recommendedTextColorHex } : {}),
        ...(recommendedTextShadow !== undefined ? { recommendedTextShadow } : {}),
      };
    }
    return { decision: 'none', reason: `unmapped curator index: ${String(rawIdx)}`, contactSheetDataUrl: sheetUrl };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[visual-planner:photo-curator]', msg);
    params.onError?.(msg);
    return { decision: 'skipped', reason: msg, contactSheetDataUrl: sheetUrl };
  }
}

/**
 * Optional Deck-Level Visual Strategy Planner (1 fast VLM call on the full multi-slide storyboard grid).
 * Detects global visual style, whether web photo search fits the deck, and which content slides share
 * an identical textured perimeter frame so ONE clean Layer-0 frame plate can be reused across them.
 */
export async function planDeckVisualStrategyViaVlm(params: {
  gridImageDataUrl: string;
  slideCount: number;
  deckTitle?: string;
  aiConfig: AiProviderConfig;
  onError?: (reason: string) => void;
}): Promise<DeckVisualPlan | null> {
  if (!hasVisionApiKey(params.aiConfig) || !isRasterUrl(params.gridImageDataUrl)) {
    return null;
  }

  const prompt = `You are a Principal Presentation Reconstruction Strategist analyzing a multi-slide PPT storyboard grid (${params.slideCount} slides, 0-based indices 0..${Math.max(0, params.slideCount - 1)}${params.deckTitle ? `, topic: "${params.deckTitle}"` : ''}).
Inspect all slides in reading order (left-to-right, top-to-bottom) and return a concise JSON plan:
1. "visualStyle": "editorial-photo" | "corporate-clean" | "stylized-illustration" | "game-ui-textured" | "ornate-framed" | "dark-keynote".
2. "allowWebSearchDefault": true ONLY when slides contain real-world photographs; false for stylized illustration, pixel art, cartoon, flat vector icons, or textured game UI.
3. "slideRoles": array of EXACTLY ${params.slideCount} roles ("hero-cover" | "bento-grid" | "timeline-flow" | "magazine-asymmetric" | "closing-cta" | "freeform-canvas"); use "closing-cta" ONLY for genuine thank-you/closing slides, never for numbered content/chapter slides.
4. "interiorCanvasPolarity" ("light"|"dark"), "interiorBackgroundHex" & "sharedInteriorCanvasHex": observed on INTERIOR content slides (1..${Math.max(1, params.slideCount - 1)}), ignoring a distinct Cover Slide 0 ("allowDistinctCoverCanvas": true when Slide 0 intentionally differs).
5. "sharedTexturedFrameSlideIndices" & "sharedFrameAnchorSlideIndex": 0-based indices of content slides sharing the exact same illustrated/textured outer frame + inner board ([] for non-framed decks), plus the cleanest anchor slide index.
6. "sharedRepeatedMotifs": recurring decorative graphics/icons across slides ([] if none).
7. "typographySystem": { "headingStyle": "serif"|"sans"|"display-outlined", "bodyStyle": "sans"|"serif", "numeralStyle": "serif"|"sans"|"tabular", "kickerStyle": "serif"|"sans"|"uppercase-tracked", "siblingCardConsistency": boolean, "headingFontFamily"?, "bodyFontFamily"?, "numeralFontFamily"? }.
8. "headerStyleHint" & "footerStyleHint" (omit or style="none" if absent on interior slides; omit fontSizePx unless clearly measurable in 1280x720 px):
   - headerStyleHint: { "style": "editorial-serif"|"editorial-gallery"|"minimal-clean"|"hairline"|"none", "fontFamily": "serif"|"sans", "fontSizePx"?, "hasBrandDot": boolean, "hasRule": boolean, "textColorHex"?, "ruleColorHex"? }
   - footerStyleHint: { "style": "minimal-hairline"|"progress-bar"|"page-counter"|"brand-strip"|"none", "fontFamily": "serif"|"sans", "fontSizePx"?, "hasRule": boolean, "progressBarStyle": "wide-inline"|"center-compact"|"none", "textColorHex"?, "ruleColorHex"? }
9. "deckTokens": interior tokens sampled directly from the image: { "primaryBgHex"?, "cardFillHex"?, "cardBorderHex"?, "cardRadiusPx"?, "cardHasShadow"?, "accentHex"?, "accentAltHex"?, "headingColorHex"?, "bodyColorHex"? }.

Return ONLY valid JSON (sample real storyboard "#RRGGBB" colors; omit unobserved optional fields):
{
  "visualStyle": "editorial-photo",
  "allowWebSearchDefault": true,
  "slideRoles": ["hero-cover", "bento-grid"],
  "interiorCanvasPolarity": "light",
  "interiorBackgroundHex": "#RRGGBB",
  "sharedInteriorCanvasHex": "#RRGGBB",
  "allowDistinctCoverCanvas": true,
  "sharedTexturedFrameSlideIndices": [],
  "sharedRepeatedMotifs": [],
  "typographySystem": { "headingStyle": "sans", "bodyStyle": "sans", "numeralStyle": "tabular", "kickerStyle": "sans", "siblingCardConsistency": true, "headingFontFamily": "Microsoft YaHei", "bodyFontFamily": "Microsoft YaHei", "numeralFontFamily": "Microsoft YaHei" },
  "headerStyleHint": { "style": "minimal-clean", "fontFamily": "sans", "hasBrandDot": false, "hasRule": true },
  "footerStyleHint": { "style": "minimal-hairline", "fontFamily": "sans", "hasRule": true, "progressBarStyle": "none" },
  "deckTokens": { "primaryBgHex": "#RRGGBB", "cardFillHex": "#RRGGBB", "accentHex": "#RRGGBB", "accentAltHex": "#RRGGBB", "headingColorHex": "#RRGGBB", "bodyColorHex": "#RRGGBB" }
}`;

  const runCall = (cfg: AiProviderConfig, correctionSuffix?: string, temp = 0.1) =>
    callChatCompletion(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: correctionSuffix ? `${prompt}\n\n${correctionSuffix}` : prompt },
            { type: 'image_url', image_url: { url: params.gridImageDataUrl } },
          ],
        },
      ],
      cfg,
      { useVision: true, temperature: temp, jsonMode: true, maxTokens: 2048, reasoningEffort: 'medium', timeoutMs: 75000 },
    );

  const parseDeckAttempt = (
    rawText: string,
  ): { plan: DeckVisualPlan | null; observedKeys: string; failureReason?: string } => {
    let extractedDeck: unknown;
    try {
      extractedDeck = extractJsonFromText<unknown>(rawText);
    } catch (parseErr) {
      return {
        plan: null,
        observedKeys: 'non-json',
        failureReason: parseErr instanceof Error ? parseErr.message : 'invalid JSON',
      };
    }
    const obsKeys = describeObservedTopKeys(extractedDeck);
    const normalizedDeck = unwrapAndNormalizeDeckPlanPayload(extractedDeck);
    if (!hasDeckPlanSignalKeys(normalizedDeck)) {
      return {
        plan: null,
        observedKeys: obsKeys,
        failureReason: `deck visual plan missing valid signal keys (off-schema/empty JSON rejected, keys=[${obsKeys}])`,
      };
    }
    const parsed = DeckVisualPlanSchema.safeParse(normalizedDeck);
    if (!parsed.success) {
      const issueDetails = parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ');
      return {
        plan: null,
        observedKeys: obsKeys,
        failureReason: `schema validation failed: ${issueDetails} (keys=[${obsKeys}])`,
      };
    }
    return { plan: parsed.data, observedKeys: obsKeys };
  };

  try {
    let activeCfg = params.aiConfig;
    let raw: string;
    try {
      raw = await runCall(activeCfg);
    } catch (firstErr) {
      const fbCfg = buildVisionFallbackConfig(params.aiConfig);
      if (!fbCfg) throw firstErr;
      activeCfg = fbCfg;
      raw = await runCall(activeCfg);
    }
    let attempt = parseDeckAttempt(raw);
    if (!attempt.plan) {
      const firstKeys = attempt.observedKeys;
      const failureHint = attempt.failureReason ? ` Validation error: ${attempt.failureReason}.` : '';
      const correction = `CRITICAL FORMAT CORRECTION: Your previous deck strategy JSON was rejected (observed top-level keys: [${firstKeys}]).${failureHint} Fix the invalid field(s) and return ONE FLAT JSON object with exact camelCase keys ("visualStyle", "allowWebSearchDefault", "slideRoles", "interiorCanvasPolarity", "interiorBackgroundHex", "sharedTexturedFrameSlideIndices", "typographySystem", "deckTokens").`;
      try {
        const retryRaw = await runCall(activeCfg, correction, 0);
        const retryAttempt = parseDeckAttempt(retryRaw);
        if (retryAttempt.plan) {
          attempt = retryAttempt;
        } else {
          const msg = `${retryAttempt.failureReason || 'deck plan invalid'} [firstKeys=[${firstKeys}]]`;
          console.warn('[visual-planner:deck]', msg);
          params.onError?.(msg);
          return null;
        }
      } catch (retryErr) {
        const retryErrMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        const msg = `${attempt.failureReason || 'deck plan invalid'} (retry failed: ${retryErrMsg})`;
        console.warn('[visual-planner:deck]', msg);
        params.onError?.(msg);
        return null;
      }
    }
    if (!attempt.plan) return null;
    const plan = attempt.plan;
    if (
      plan.sharedTexturedFrameSlideIndices.length >= 2 &&
      plan.sharedFrameAnchorSlideIndex === undefined
    ) {
      plan.sharedFrameAnchorSlideIndex = plan.sharedTexturedFrameSlideIndices[0];
    }
    return plan;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[visual-planner:deck]', msg);
    params.onError?.(msg);
    return null;
  }
}

function boxIouPlanner(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  if (inter <= 0) return 0;
  return inter / Math.max(1, a.w * a.h + b.w * b.h - inter);
}

const SLIDE_PLAN_WRAPPER_KEYS = [
  'slidePlan',
  'slide_plan',
  'visualSlidePlan',
  'visual_slide_plan',
  'plan',
  'slide',
  'slides',
  'data',
  'result',
  'output',
  'response',
] as const;

const SLIDE_PLAN_ALIAS_MAP: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ['backdropPlan', ['backdrop_plan', 'backdrop']],
  ['textDirectives', ['text_directives', 'textPlan', 'text_plan']],
  ['nativeContainers', ['native_containers', 'containers']],
  ['nativeVectors', ['native_vectors', 'vectors']],
  ['nativeCharts', ['native_charts', 'charts']],
  ['nativeTables', ['native_tables', 'tables']],
  ['foregroundAssets', ['foreground_assets', 'assets']],
  ['scrimZones', ['scrim_zones', 'scrims']],
  ['siblingGroups', ['sibling_groups']],
  ['candidateDispositions', ['candidate_dispositions']],
  ['visualStyle', ['visual_style']],
  ['layoutPattern', ['layout_pattern']],
  ['nativeChromePresent', ['native_chrome_present']],
  ['assetStrategy', ['asset_strategy']],
  ['allowWebSearchForSlide', ['allow_web_search_for_slide']],
  ['typographySystem', ['typography_system']],
  ['typographyAdjustments', ['typography_adjustments']],
  ['textBindings', ['text_bindings']],
  ['imageQueries', ['image_queries']],
  ['photoFraming', ['photo_framing']],
  ['dropBoxTags', ['drop_box_tags']],
  ['dropPanelTags', ['drop_panel_tags']],
  ['dropTextTags', ['drop_text_tags']],
  ['dropContainerIds', ['drop_container_ids']],
  ['headerStyleHint', ['header_style_hint']],
  ['footerStyleHint', ['footer_style_hint']],
];

function normalizeSlidePlanObjectKeys(rec: Record<string, unknown>): Record<string, unknown> {
  const out = normalizeKeyAliases(rec, SLIDE_PLAN_ALIAS_MAP);

  if (out.assetStrategy && typeof out.assetStrategy === 'object' && !Array.isArray(out.assetStrategy)) {
    const asRec = out.assetStrategy as Record<string, unknown>;
    const unwrapped = asRec.mode ?? asRec.strategy ?? asRec.type ?? asRec.value;
    if (typeof unwrapped === 'string') {
      out.assetStrategy = unwrapped;
    }
  }
  if (typeof out.assetStrategy === 'string') {
    const asNorm = out.assetStrategy
      .trim()
      .toLowerCase()
      .replace(/[\s_+/]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    const WEB_HYBRID_ALIASES = new Set(['web-photo', 'web-photos', 'photo', 'photos', 'photo-hybrid', 'real-photo', 'real-photo-hybrid', 'web-photo-only', 'web-hybrid', 'hybrid', 'mixed', 'editorial-photo', 'photo-web', 'web-search', 'web-photo-native', 'web-photo-and-native', 'web-photo-plus-native', 'web-photo-with-native', 'photo-native', 'photo-and-native', 'photo-plus-native', 'native-and-web-photo', 'native-with-web-photo', 'native-plus-web-photo']);
    const I2I_SHEET_ALIASES = new Set(['i2i', 'sprites', 'asset-sheet', 'i2i-sheet', 'illustration', 'illustrations', 'stylized', 'ai-sprites', 'bitmap-sheet', 'i2i-native', 'i2i-and-native', 'i2i-plus-native', 'native-plus-i2i']);
    const CLEAN_PLATE_ALIASES = new Set(['clean-plate', 'fullbleed', 'fullbleed-clean-plate', 'clean-plate-sprites', 'clean-plate-and-sprites', 'clean-plate-with-sprites', 'backdrop-plus-sprites', 'fullbleed-plus-sprites']);
    const NATIVE_ONLY_ALIASES = new Set(['native', 'vector', 'native-only', 'zero-i2i', 'native-vector', 'native-shapes', 'pure-native', 'svg-native']);
    if (asNorm === 'zero-i2i-native' || asNorm === 'web-photo-hybrid' || asNorm === 'i2i-asset-sheet' || asNorm === 'clean-plate-plus-sprites') {
      out.assetStrategy = asNorm;
    } else if (WEB_HYBRID_ALIASES.has(asNorm)) {
      out.assetStrategy = 'web-photo-hybrid';
    } else if (I2I_SHEET_ALIASES.has(asNorm)) {
      out.assetStrategy = 'i2i-asset-sheet';
    } else if (CLEAN_PLATE_ALIASES.has(asNorm)) {
      out.assetStrategy = 'clean-plate-plus-sprites';
    } else if (NATIVE_ONLY_ALIASES.has(asNorm)) {
      out.assetStrategy = 'zero-i2i-native';
    }
  }

  if (out.backdropPlan && typeof out.backdropPlan === 'object' && !Array.isArray(out.backdropPlan)) {
    const bp = normalizeKeyAliases(out.backdropPlan as Record<string, unknown>, [
      ['canvasPolarity', ['canvas_polarity']],
      ['backgroundColorHex', ['background_color_hex', 'background_hex']],
      ['sharesDeckCanvas', ['shares_deck_canvas']],
      ['edgeFadeSides', ['edge_fade_sides']],
      ['reusesSharedDeckFrame', ['reuses_shared_deck_frame']],
      ['photoQuery', ['photo_query']],
      ['frameSpec', ['frame_spec']],
      ['innerBoardBox', ['inner_board_box']],
      ['topPlaqueBox', ['top_plaque_box']],
    ]);
    if (bp.frameSpec && typeof bp.frameSpec === 'object' && !Array.isArray(bp.frameSpec)) {
      bp.frameSpec = normalizeKeyAliases(bp.frameSpec as Record<string, unknown>, [
        ['outerFrameHex', ['outer_frame_hex']],
        ['innerCanvasHex', ['inner_canvas_hex']],
        ['borderHex', ['border_hex']],
        ['borderWidthPx', ['border_width_px']],
        ['insetPx', ['inset_px']],
        ['radiusPx', ['radius_px']],
      ]);
    }
    out.backdropPlan = bp;
  }

  // Synthesize textDirectives if model placed mergeGroups / dropIds directly at top level
  if (
    out.textDirectives === undefined &&
    (Array.isArray(out.mergeGroups) ||
      Array.isArray(out.merge_groups) ||
      Array.isArray(out.dropIds) ||
      Array.isArray(out.drop_ids))
  ) {
    out.textDirectives = {
      ...(out.mergeGroups !== undefined
        ? { mergeGroups: out.mergeGroups }
        : out.merge_groups !== undefined
          ? { merge_groups: out.merge_groups }
          : {}),
      ...(out.dropIds !== undefined
        ? { dropIds: out.dropIds }
        : out.drop_ids !== undefined
          ? { drop_ids: out.drop_ids }
          : {}),
    };
  }

  const rawDropContSources: unknown[] = [];
  let sawDropContArray = false;
  if (Array.isArray(out.dropContainerIds)) {
    sawDropContArray = true;
    rawDropContSources.push(...out.dropContainerIds);
  }

  if (out.textDirectives && typeof out.textDirectives === 'object' && !Array.isArray(out.textDirectives)) {
    const td = normalizeKeyAliases(out.textDirectives as Record<string, unknown>, [
      ['mergeGroups', ['merge_groups']],
      ['dropIds', ['drop_ids']],
      ['dropContainerIds', ['drop_container_ids']],
    ]);
    if (Array.isArray(td.dropContainerIds)) {
      sawDropContArray = true;
      rawDropContSources.push(...td.dropContainerIds);
    }
    delete td.dropContainerIds;
    if (Array.isArray(td.mergeGroups)) {
      td.mergeGroups = td.mergeGroups.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const mg = normalizeKeyAliases(item as Record<string, unknown>, [
          ['styleGroup', ['style_group']],
          ['fontFamilyStyle', ['font_family_style']],
          ['fontFamily', ['font_family']],
          ['fontWeight', ['font_weight']],
          ['highlightHex', ['highlight_hex']],
          ['baselineShiftPct', ['baseline_shift_pct']],
          ['strokeHex', ['stroke_hex']],
          ['strokeWidthPx', ['stroke_width_px']],
          ['colorHex', ['color_hex']],
          ['valign', ['v_align', 'vertical_align', 'verticalAlign']],
          ['textShadow', ['text_shadow']],
          ['lineHeightRatio', ['line_height_ratio']],
          ['letterSpacingPx', ['letter_spacing_px']],
          ['rotationDeg', ['rotation_deg', 'rotation', 'rotate']],
        ]);
        if (typeof mg.role === 'string') {
          const canonicalRole = normalizeSemanticTextRole(mg.role);
          if (canonicalRole) mg.role = canonicalRole;
        }
        return mg;
      });
    }
    out.textDirectives = td;
  }
  if (sawDropContArray) {
    out.dropContainerIds = Array.from(
      new Set(
        rawDropContSources
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => s.trim()),
      ),
    );
  } else if (out.dropContainerIds !== undefined) {
    delete out.dropContainerIds;
  }

  if (Array.isArray(out.nativeContainers)) {
    out.nativeContainers = out.nativeContainers.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const nc = normalizeKeyAliases(item as Record<string, unknown>, [
        ['styleGroup', ['style_group']],
        ['approxBox', ['approx_box', 'box']],
        ['parentId', ['parent_id']],
        ['zLayer', ['z_layer']],
        ['cornerRadii', ['corner_radii']],
        ['endArrow', ['end_arrow']],
        ['startArrow', ['start_arrow']],
        ['fillHex', ['fill_hex']],
        ['fillAlpha', ['fill_alpha']],
        ['fillGradient', ['fill_gradient', 'gradient']],
        ['surfacePreset', ['surface_preset']],
        ['borderHex', ['border_hex']],
        ['borderWidthPx', ['border_width_px']],
        ['borderDash', ['border_dash']],
        ['borderGradientStops', ['border_gradient_stops']],
        ['borderGradientAngle', ['border_gradient_angle']],
        ['accentBar', ['accent_bar']],
        ['radiusPx', ['radius_px']],
        ['rotationDeg', ['rotation_deg', 'rotation', 'rotate']],
        ['connectorType', ['connector_type']],
        ['lineDirection', ['line_direction']],
        ['lineStyle', ['line_style']],
        ['bleedMode', ['bleed_mode']],
        ['labelTextIds', ['label_text_ids']],
      ]);
      if (typeof nc.kind === 'string') {
        const k = nc.kind.trim().toLowerCase().replace(/[\s_]+/g, '-');
        if (k === 'snip2samerect' || k === 'snip-2-same-rect' || k === 'snip-rect') nc.kind = 'snip2SameRect';
        else if (k === 'homeplate' || k === 'home-plate' || k === 'pentagon-arrow') nc.kind = 'homePlate';
        else if (k === 'star-4' || k === '4-point-star') nc.kind = 'star4';
        else if (k === 'polyline' || k === 'elbow-connector' || k === 'curved-connector') {
          nc.kind = 'connector';
          if (!nc.connectorType) {
            nc.connectorType = k === 'polyline' ? 'polyline' : k === 'elbow-connector' ? 'elbow' : 'curved';
          }
        }
      }
      if (typeof nc.shadow === 'boolean') {
        nc.shadow = nc.shadow ? 'subtle' : 'none';
      }
      const normalizeStopList = (rawStops: unknown[]): unknown[] => {
        const mapped = rawStops.map((st) =>
          st && typeof st === 'object' && !Array.isArray(st)
            ? normalizeKeyAliases(st as Record<string, unknown>, [
                ['colorHex', ['color_hex', 'color']],
                ['pos', ['position', 'offset']],
              ])
            : st,
        );
        const numericPos = mapped
          .map((st) =>
            st && typeof st === 'object' && !Array.isArray(st)
              ? Number((st as Record<string, unknown>).pos)
              : NaN,
          )
          .filter((v) => Number.isFinite(v));
        if (
          numericPos.length >= 2 &&
          numericPos.every((v) => v >= 0 && v <= 1) &&
          numericPos.some((v) => v > 0 && v <= 1)
        ) {
          return mapped.map((st) => {
            if (!st || typeof st !== 'object' || Array.isArray(st)) return st;
            const rec = st as Record<string, unknown>;
            const p = Number(rec.pos);
            return Number.isFinite(p) ? { ...rec, pos: Math.round(p * 100) } : rec;
          });
        }
        return mapped;
      };
      if (nc.fillGradient && typeof nc.fillGradient === 'object' && !Array.isArray(nc.fillGradient)) {
        const fg = normalizeKeyAliases(nc.fillGradient as Record<string, unknown>, [
          ['angleDeg', ['angle_deg', 'angle']],
          ['fromHex', ['from_hex', 'from', 'startHex', 'start_hex']],
          ['toHex', ['to_hex', 'to', 'endHex', 'end_hex']],
        ]);
        if (Array.isArray(fg.stops)) {
          const normStops = normalizeStopList(fg.stops);
          fg.stops = normStops;
          if (!fg.fromHex && normStops.length >= 1 && normStops[0] && typeof normStops[0] === 'object') {
            fg.fromHex = (normStops[0] as Record<string, unknown>).colorHex;
          }
          if (!fg.toHex && normStops.length >= 2) {
            const last = normStops[normStops.length - 1];
            if (last && typeof last === 'object') {
              fg.toHex = (last as Record<string, unknown>).colorHex;
            }
          }
        }
        nc.fillGradient = fg;
      }
      if (Array.isArray(nc.borderGradientStops)) {
        nc.borderGradientStops = normalizeStopList(nc.borderGradientStops);
      } else {
        const rawBorderGrad = nc.borderGradient ?? nc.border_gradient;
        if (rawBorderGrad && typeof rawBorderGrad === 'object' && !Array.isArray(rawBorderGrad)) {
          const bgObj = normalizeKeyAliases(rawBorderGrad as Record<string, unknown>, [
            ['angleDeg', ['angle_deg', 'angle']],
            ['fromHex', ['from_hex', 'from', 'startHex', 'start_hex']],
            ['toHex', ['to_hex', 'to', 'endHex', 'end_hex']],
          ]);
          if (Array.isArray(bgObj.stops) && bgObj.stops.length >= 2) {
            nc.borderGradientStops = normalizeStopList(bgObj.stops);
          } else if (typeof bgObj.fromHex === 'string' && typeof bgObj.toHex === 'string') {
            nc.borderGradientStops = [
              { pos: 0, colorHex: bgObj.fromHex, alpha: 1 },
              { pos: 100, colorHex: bgObj.toHex, alpha: 1 },
            ];
          }
          if (nc.borderGradientAngle === undefined && bgObj.angleDeg !== undefined) {
            nc.borderGradientAngle = bgObj.angleDeg;
          }
        }
      }
      if (nc.accentBar && typeof nc.accentBar === 'object' && !Array.isArray(nc.accentBar)) {
        nc.accentBar = normalizeKeyAliases(nc.accentBar as Record<string, unknown>, [
          ['widthPx', ['width_px', 'width']],
          ['colorHex', ['color_hex', 'color']],
        ]);
      }
      if (Array.isArray(nc.points)) {
        nc.points = nc.points.map((pt) =>
          Array.isArray(pt) && pt.length >= 2 ? { x: pt[0], y: pt[1] } : pt,
        );
      }
      if (typeof nc.bleedMode === 'string') {
        const bm = nc.bleedMode.trim().toLowerCase().replace(/[\s_]+/g, '-');
        if (bm === 'right-bleed' || bm === 'right' || bm === 'full-right') nc.bleedMode = 'full-right';
        else if (bm === 'left-bleed' || bm === 'left' || bm === 'full-left') nc.bleedMode = 'full-left';
        else if (bm === 'top-bleed' || bm === 'top' || bm === 'full-top') nc.bleedMode = 'full-top';
        else if (bm === 'bottom-bleed' || bm === 'bottom' || bm === 'full-bottom') nc.bleedMode = 'full-bottom';
        else if (bm === 'full-width' || bm === 'edge-to-edge' || bm === 'horizontal-bleed') nc.bleedMode = 'full-width';
        else if (bm === 'full' || bm === 'full-bleed' || bm === 'full-canvas') nc.bleedMode = 'full-canvas';
        else if (bm === 'none') nc.bleedMode = 'none';
      }
      if (typeof nc.id !== 'string' || !nc.id.trim()) {
        nc.id = `cont_${idx + 1}`;
      }
      return nc;
    });
  }

  if (Array.isArray(out.nativeVectors)) {
    out.nativeVectors = out.nativeVectors.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const nv = normalizeKeyAliases(item as Record<string, unknown>, [
        ['approxBox', ['approx_box', 'box']],
        ['colorHint', ['color_hint']],
        ['fillHex', ['fill_hex']],
        ['borderHex', ['border_hex']],
        ['borderWidthPx', ['border_width_px']],
        ['radiusPx', ['radius_px']],
        ['hasOutline', ['has_outline']],
      ]);
      if (typeof nv.id !== 'string' || !nv.id.trim()) {
        nv.id = `vec_${idx + 1}`;
      }
      return nv;
    });
  }

  if (Array.isArray(out.nativeCharts)) {
    out.nativeCharts = out.nativeCharts.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const ch = normalizeKeyAliases(item as Record<string, unknown>, [
        ['approxBox', ['approx_box', 'box']],
        ['chartType', ['chart_type', 'type']],
        ['labels', ['categories', 'xLabels', 'x_labels', 'categoryLabels', 'category_labels']],
        ['series', ['datasets', 'data']],
        ['barDir', ['bar_dir', 'direction', 'orientation']],
        ['grouping', ['barGrouping', 'bar_grouping', 'stackMode', 'stack_mode']],
        ['seriesColors', ['series_colors', 'colors', 'palette']],
        ['showLegend', ['show_legend']],
        ['showDataLabels', ['show_data_labels', 'showValues', 'show_values']],
        ['showUnitInDataLabels', ['show_unit_in_data_labels', 'repeatUnitInDataLabels', 'repeat_unit_in_data_labels']],
      ]);
      if (typeof ch.chartType === 'string') {
        const ct = ch.chartType.trim().toLowerCase().replace(/[\s_]+/g, '-');
        if (ct === 'horizontal-bar' || ct === 'hbar' || ct === 'bar-horizontal') {
          ch.chartType = 'bar';
          if (ch.barDir === undefined) ch.barDir = 'bar';
        } else if (ct === 'column' || ct === 'col' || ct === 'vertical-bar') {
          ch.chartType = 'bar';
          if (ch.barDir === undefined) ch.barDir = 'col';
        } else if (ct === 'stacked-bar' || ct === 'stacked-column') {
          ch.chartType = 'bar';
          if (ch.grouping === undefined) ch.grouping = 'stacked';
        } else if (ct === 'stacked-horizontal-bar') {
          ch.chartType = 'bar';
          if (ch.barDir === undefined) ch.barDir = 'bar';
          if (ch.grouping === undefined) ch.grouping = 'stacked';
        } else if (ct === 'stacked-area') {
          ch.chartType = 'area';
          if (ch.grouping === undefined) ch.grouping = 'stacked';
        } else if (ct === 'donut') {
          ch.chartType = 'doughnut';
        } else if (ct === 'bar' || ct === 'line' || ct === 'area' || ct === 'pie' || ct === 'doughnut') {
          ch.chartType = ct;
        }
      }
      if (typeof ch.barDir === 'string') {
        const bd = ch.barDir.trim().toLowerCase();
        if (bd === 'horizontal' || bd === 'row' || bd === 'bar') ch.barDir = 'bar';
        else if (bd === 'vertical' || bd === 'column' || bd === 'col') ch.barDir = 'col';
      }
      if (typeof ch.grouping === 'string') {
        const grp = ch.grouping.trim().toLowerCase();
        if (grp === 'stacked' || grp === 'stack' || grp === 'percentstacked') ch.grouping = 'stacked';
        else if (grp === 'clustered' || grp === 'cluster' || grp === 'grouped' || grp === 'standard') {
          ch.grouping = 'clustered';
        }
      }
      if (Array.isArray(ch.series)) {
        if (ch.series.length > 0 && ch.series.every((v) => typeof v === 'number' || typeof v === 'string')) {
          ch.series = [{ name: typeof ch.title === 'string' && ch.title.trim() ? ch.title.trim() : 'Series 1', values: ch.series }];
        } else {
          ch.series = ch.series.map((s) =>
            s && typeof s === 'object' && !Array.isArray(s)
              ? normalizeKeyAliases(s as Record<string, unknown>, [
                  ['name', ['label', 'title']],
                  ['values', ['data', 'vals']],
                ])
              : s,
          );
        }
      }
      if (typeof ch.id !== 'string' || !ch.id.trim()) {
        ch.id = `chart_${idx + 1}`;
      }
      return ch;
    });
  }

  if (Array.isArray(out.nativeTables)) {
    out.nativeTables = out.nativeTables.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const tb = normalizeKeyAliases(item as Record<string, unknown>, [
        ['approxBox', ['approx_box', 'box']],
        ['highlightCol', ['highlight_col']],
        ['noHeaderRow', ['no_header_row']],
        ['allBorders', ['all_borders']],
        ['headerFillHex', ['header_fill_hex']],
        ['headerTextColorHex', ['header_text_color_hex', 'headerColorHex', 'header_color_hex']],
        ['cellFillHex', ['cell_fill_hex']],
        ['altRowFillHex', ['alt_row_fill_hex']],
        ['borderHex', ['border_hex']],
        ['textColorHex', ['text_color_hex']],
        ['fontSizePx', ['font_size_px']],
        ['colAligns', ['col_aligns', 'columnAligns', 'column_aligns']],
        ['colWidthsPct', ['col_widths_pct', 'columnWidthsPct', 'column_widths_pct']],
      ]);
      if (tb.noHeaderRow === true && tb.headers === undefined) {
        tb.headers = [];
      } else if (Array.isArray(tb.headers) && tb.headers.length === 0 && tb.noHeaderRow === undefined) {
        tb.noHeaderRow = true;
      }
      if (typeof tb.id !== 'string' || !tb.id.trim()) {
        tb.id = `table_${idx + 1}`;
      }
      return tb;
    });
  }

  if (Array.isArray(out.foregroundAssets)) {
    out.foregroundAssets = out.foregroundAssets.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const fa = normalizeKeyAliases(item as Record<string, unknown>, [
        ['approxBox', ['approx_box', 'box']],
        ['panelId', ['panel_id']],
        ['panelTag', ['panel_tag']],
        ['webQuery', ['web_query', 'query']],
        ['bleedMode', ['bleed_mode']],
        ['edgeFade', ['edge_fade']],
        ['clipShape', ['clip_shape', 'shapeMask', 'shape_mask']],
        ['radiusPx', ['radius_px']],
        ['cornerRadii', ['corner_radii']],
        ['parentId', ['parent_id']],
        ['zLayer', ['z_layer']],
        ['rotationDeg', ['rotation_deg', 'rotation', 'rotate']],
        ['colorHex', ['color_hex']],
        ['repeatedInstances', ['repeated_instances']],
        ['keepSlotFrame', ['keep_slot_frame']],
        ['hasBorder', ['has_border']],
        ['borderHex', ['border_hex']],
        ['borderWidthPx', ['border_width_px']],
        ['svgPrompt', ['svg_prompt']],
        ['i2iPrompt', ['i2i_prompt']],
        ['description', ['desc', 'label', 'title', 'webQuery', 'web_query', 'id']],
      ]);
      if (typeof fa.clipShape === 'string') {
        const cs = fa.clipShape.trim().toLowerCase().replace(/[\s_]+/g, '-');
        if (cs === 'circle' || cs === 'oval' || cs === 'ellipse') fa.clipShape = 'ellipse';
        else if (cs === 'round-rect' || cs === 'roundrect' || cs === 'rounded') fa.clipShape = 'roundRect';
        else if (cs === 'rect' || cs === 'square' || cs === 'rectangle') fa.clipShape = 'rect';
        else if (cs === 'diamond' || cs === 'hexagon') fa.clipShape = cs;
      }
      if (typeof fa.shadow === 'boolean') {
        fa.shadow = fa.shadow ? 'subtle' : 'none';
      } else if (fa.shadow === 'hard') {
        fa.shadow = 'elevated';
      }
      if (typeof fa.id !== 'string' || !fa.id.trim()) {
        fa.id = `asset_${idx + 1}`;
      }
      if (typeof fa.description !== 'string' || !fa.description.trim()) {
        fa.description = String(fa.webQuery || fa.id);
      }
      if (typeof fa.kind === 'string') {
        const k = fa.kind.trim().toLowerCase();
        if (k === 'photo' || k === 'photograph' || k === 'image' || k === 'real_photo') fa.kind = 'real-photo';
        else if (k === 'icon' || k === 'svg' || k === 'vector-icon' || k === 'small_icon') fa.kind = 'small-icon';
        else if (k === 'cutout' || k === 'illustration' || k === 'sprite' || k === 'illustration_cutout') {
          fa.kind = 'illustration-cutout';
        } else if (k === 'scene' || k === 'banner' || k === 'panel' || k === 'scene_panel') {
          fa.kind = 'scene-panel';
        }
      }
      if (typeof fa.source === 'string') {
        const s = fa.source.trim().toLowerCase();
        if (s === 'web' || s === 'web_photo' || s === 'search' || s === 'photo') fa.source = 'web-photo';
        else if (s === 'i2i' || s === 'i2i_sheet' || s === 'ai' || s === 'generate') fa.source = 'i2i-sheet';
        else if (s === 'svg' || s === 'svg_icon' || s === 'icon' || s === 'vector') fa.source = 'svg-icon';
      }
      if (typeof fa.bleedMode === 'string') {
        const bm = fa.bleedMode.trim().toLowerCase();
        if (bm === 'right-bleed' || bm === 'right' || bm === 'full_right') fa.bleedMode = 'full-right';
        else if (bm === 'left-bleed' || bm === 'left' || bm === 'full_left') fa.bleedMode = 'full-left';
        else if (bm === 'top-bleed' || bm === 'top' || bm === 'full_top') fa.bleedMode = 'full-top';
        else if (bm === 'bottom-bleed' || bm === 'bottom' || bm === 'full_bottom') fa.bleedMode = 'full-bottom';
        else if (bm === 'full' || bm === 'full-bleed' || bm === 'full_canvas') fa.bleedMode = 'full-canvas';
      }
      if (fa.edgeFade && typeof fa.edgeFade === 'object' && !Array.isArray(fa.edgeFade)) {
        const efRec: Record<string, unknown> = { ...(fa.edgeFade as Record<string, unknown>) };
        for (const side of ['left', 'top', 'right', 'bottom'] as const) {
          const sv = efRec[side];
          if (sv === 'fade' || sv === 'hard') {
            efRec[side] = { mode: sv };
          } else if (typeof sv === 'boolean') {
            efRec[side] = { mode: sv ? 'fade' : 'hard' };
          } else if (sv && typeof sv === 'object' && !Array.isArray(sv)) {
            efRec[side] = normalizeKeyAliases(sv as Record<string, unknown>, [
              ['coveragePx', ['coverage_px']],
              ['colorHex', ['color_hex']],
            ]);
          }
        }
        fa.edgeFade = efRec;
      }
      return fa;
    });
  }

  if (Array.isArray(out.scrimZones)) {
    out.scrimZones = out.scrimZones.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? normalizeKeyAliases(item as Record<string, unknown>, [
            ['box', ['approxBox', 'approx_box']],
            ['colorHex', ['color_hex']],
            ['maxAlpha', ['max_alpha']],
            ['zLayer', ['z_layer']],
          ])
        : item,
    );
  }

  if (Array.isArray(out.siblingGroups)) {
    out.siblingGroups = out.siblingGroups.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? normalizeKeyAliases(item as Record<string, unknown>, [
            ['textTags', ['text_tags']],
            ['textIds', ['text_ids']],
            ['headingFontWeight', ['heading_font_weight']],
            ['headingFontSizePx', ['heading_font_size_px']],
            ['headingFontFamily', ['heading_font_family']],
            ['headingColorHex', ['heading_color_hex']],
            ['trailingDash', ['trailing_dash']],
            ['bodyFontSizePx', ['body_font_size_px']],
            ['bodyFontFamily', ['body_font_family']],
          ])
        : item,
    );
  }

  if (Array.isArray(out.typographyAdjustments)) {
    out.typographyAdjustments = out.typographyAdjustments.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? normalizeKeyAliases(item as Record<string, unknown>, [
            ['textTag', ['text_tag']],
            ['textId', ['text_id']],
            ['styleMode', ['style_mode']],
            ['prefixFix', ['prefix_fix']],
            ['fontFamilyHint', ['font_family_hint']],
            ['fontSizePxHint', ['font_size_px_hint']],
            ['colorHex', ['color_hex']],
            ['preserveTrailingPunctuation', ['preserve_trailing_punctuation']],
            ['fillHexHint', ['fill_hex_hint']],
            ['strokeHexHint', ['stroke_hex_hint']],
            ['strokeWidthPx', ['stroke_width_px']],
            ['hasHardShadow', ['has_hard_shadow']],
            ['fontWeight', ['font_weight']],
          ])
        : item,
    );
  }

  if (Array.isArray(out.stylePatches)) {
    out.stylePatches = out.stylePatches.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? normalizeKeyAliases(item as Record<string, unknown>, [
            ['boxTag', ['box_tag']],
            ['fillHex', ['fill_hex']],
            ['borderHex', ['border_hex']],
            ['borderWidthPx', ['border_width_px']],
            ['radiusPx', ['radius_px']],
          ])
        : item,
    );
  }

  if (out.typographySystem && typeof out.typographySystem === 'object') {
    out.typographySystem = normalizeTypographySystemObj(out.typographySystem);
  }
  if (out.headerStyleHint && typeof out.headerStyleHint === 'object') {
    out.headerStyleHint = normalizeHeaderOrFooterHintObj(out.headerStyleHint);
  }
  if (out.footerStyleHint && typeof out.footerStyleHint === 'object') {
    out.footerStyleHint = normalizeHeaderOrFooterHintObj(out.footerStyleHint);
  }
  if (out.photoFraming && typeof out.photoFraming === 'object' && !Array.isArray(out.photoFraming)) {
    out.photoFraming = normalizeKeyAliases(out.photoFraming as Record<string, unknown>, [
      ['preserveFramedMargins', ['preserve_framed_margins']],
      ['cornerStyle', ['corner_style']],
      ['hasExplicitBorder', ['has_explicit_border']],
    ]);
  }
  if (out.textBindings && typeof out.textBindings === 'object' && !Array.isArray(out.textBindings)) {
    const nextBindings: Record<string, unknown> = {};
    for (const [bk, bv] of Object.entries(out.textBindings as Record<string, unknown>)) {
      if (typeof bv === 'string') {
        nextBindings[bk] = bv;
      } else if (bv && typeof bv === 'object' && !Array.isArray(bv)) {
        const nb = normalizeKeyAliases(bv as Record<string, unknown>, [
          ['colorHex', ['color_hex']],
          ['fontSizePx', ['font_size_px']],
          ['fontWeight', ['font_weight']],
          ['highlightHex', ['highlight_hex']],
          ['baselineShiftPct', ['baseline_shift_pct']],
          ['valign', ['v_align', 'vertical_align', 'verticalAlign']],
          ['textShadow', ['text_shadow']],
          ['lineHeightRatio', ['line_height_ratio']],
          ['letterSpacingPx', ['letter_spacing_px']],
          ['fontFamily', ['font_family']],
          ['rotationDeg', ['rotation_deg', 'rotation', 'rotate']],
        ]);
        if (Array.isArray(nb.runs)) {
          nb.runs = nb.runs.map((r) =>
            r && typeof r === 'object' && !Array.isArray(r)
              ? normalizeKeyAliases(r as Record<string, unknown>, [
                  ['colorHex', ['color_hex']],
                  ['fontWeight', ['font_weight']],
                  ['fontSizePx', ['font_size_px']],
                  ['highlightHex', ['highlight_hex']],
                  ['fontFamily', ['font_family']],
                  ['baselineShiftPct', ['baseline_shift_pct']],
                  ['valign', ['v_align', 'vertical_align', 'verticalAlign']],
                  ['textShadow', ['text_shadow']],
                ])
              : r,
          );
        }
        nextBindings[bk] = nb;
      }
    }
    out.textBindings = nextBindings;
  }

  return out;
}

/**
 * Unwraps single-element arrays `[{ ... }]` and common outer wrapper objects
 * (`slidePlan`, `visualSlidePlan`, `plan`, `slide`, `data`, `result`, `output`, `response`),
 * and losslessly maps common `snake_case` / alias keys into canonical `VisualSlidePlan` camelCase fields.
 * Strictly preserves empty/off-schema rejection via `hasSlidePlanSignalKeys`.
 */
export function unwrapAndNormalizeSlidePlanPayload(rawObj: unknown, depth = 0): unknown {
  let cur: unknown = rawObj;
  for (let i = 0; i < 2; i++) {
    if (Array.isArray(cur) && cur.length === 1 && cur[0] && typeof cur[0] === 'object') {
      cur = cur[0];
    } else {
      break;
    }
  }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return rawObj;
  const normalized = normalizeSlidePlanObjectKeys(cur as Record<string, unknown>);
  if (hasSlidePlanSignalKeys(normalized)) return normalized;
  if (depth < 2) {
    for (const wk of SLIDE_PLAN_WRAPPER_KEYS) {
      const inner = (cur as Record<string, unknown>)[wk];
      if (!inner || typeof inner !== 'object') continue;
      const unwrapped = unwrapAndNormalizeSlidePlanPayload(inner, depth + 1);
      if (hasSlidePlanSignalKeys(unwrapped)) return unwrapped;
    }
  }
  return normalized;
}

/**
 * Verifies a parsed VLM JSON payload contains at least one genuine per-slide VisualSlidePlan
 * structural field (rejecting off-schema JSON, error payloads, or DeckVisualPlan responses that
 * would otherwise silently parse as an empty default plan due to forgiving `.catch()` schemas).
 */
export function hasSlidePlanSignalKeys(rawObj: unknown): boolean {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return false;
  const rec = rawObj as Record<string, unknown>;
  const hasBackdropObj = Boolean(
    rec.backdropPlan && typeof rec.backdropPlan === 'object' && !Array.isArray(rec.backdropPlan),
  );
  const hasTextDirectivesObj = Boolean(
    rec.textDirectives && typeof rec.textDirectives === 'object' && !Array.isArray(rec.textDirectives),
  );
  const hasPerSlideArrays =
    Array.isArray(rec.nativeContainers) ||
    Array.isArray(rec.foregroundAssets) ||
    Array.isArray(rec.nativeVectors) ||
    Array.isArray(rec.candidateDispositions) ||
    Array.isArray(rec.nativeCharts) ||
    Array.isArray(rec.nativeTables) ||
    Array.isArray(rec.dropContainerIds);
  return hasBackdropObj || hasTextDirectivesObj || hasPerSlideArrays;
}

export interface SlidePlanCoordDriftRepairResult {
  payload: unknown;
  repaired: boolean;
  scaleX: number;
  scaleY: number;
  reason?: string;
}

interface RawNumBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

function parseRawPlanBox(raw: unknown): RawNumBox | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const toNum = (v: unknown): number =>
    typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  const x = toNum(r.x);
  const y = toNum(r.y);
  const w = toNum(r.w);
  const h = toNum(r.h);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
    return null;
  }
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function medianOfNumbers(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function scaleRawBox(b: RawNumBox, sx: number, sy: number): RawNumBox {
  return {
    x: Math.max(0, Math.round(b.x * sx)),
    y: Math.max(0, Math.round(b.y * sy)),
    w: Math.max(1, Math.round(b.w * sx)),
    h: Math.max(1, Math.round(b.h * sy)),
  };
}

function boxContainFracPlanner(inner: RawNumBox, outer: RawNumBox): number {
  const ix = Math.max(0, Math.min(inner.x + inner.w, outer.x + outer.w) - Math.max(inner.x, outer.x));
  const iy = Math.max(0, Math.min(inner.y + inner.h, outer.y + outer.h) - Math.max(inner.y, outer.y));
  return (ix * iy) / Math.max(1, inner.w * inner.h);
}

function parseHexRgbPlanner(hex?: unknown): [number, number, number] | null {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim().replace(/^#/, '');
  const full =
    clean.length === 3 && /^[0-9a-f]{3}$/i.test(clean)
      ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
      : clean.length === 6 && /^[0-9a-f]{6}$/i.test(clean)
        ? clean
        : null;
  if (!full) return null;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function hexRgbDistPlanner(hexA?: unknown, hexB?: unknown): number {
  const a = parseHexRgbPlanner(hexA);
  const b = parseHexRgbPlanner(hexB);
  if (!a || !b) return Infinity;
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function writeRawPlanBox(raw: unknown, nextBox: RawNumBox): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  return {
    ...(raw as Record<string, unknown>),
    x: Math.max(0, Math.min(1279, Math.round(nextBox.x))),
    y: Math.max(0, Math.min(719, Math.round(nextBox.y))),
    w: Math.max(1, Math.min(1280, Math.round(nextBox.w))),
    h: Math.max(1, Math.min(720, Math.round(nextBox.h))),
  };
}

function setItemPlanBox(item: Record<string, unknown>, nextBox: RawNumBox): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...item };
  if (obj.approxBox !== undefined) obj.approxBox = writeRawPlanBox(obj.approxBox, nextBox);
  else if (obj.approx_box !== undefined) obj.approx_box = writeRawPlanBox(obj.approx_box, nextBox);
  else if (obj.box !== undefined) obj.box = writeRawPlanBox(obj.box, nextBox);
  return obj;
}

/**
 * Pre-Clamp `0..1000` Normalized Coordinate Drift Detector & Repair for Track 1 `VisualSlidePlan` payloads!
 * MUST run BEFORE `VisualSlidePlanSchema.safeParse()` (so `BoxSchema` NEVER silently clamps drifted
 * `y > 716` boxes into collapsed bottom strips before rescaling).
 *
 * Uses lossless `rawPerception.ocrBoxes` (`T#`) and `layoutRegions` (`R#`) as true `1280×720` pixel anchors
 * (plus unclamped `y + h > 740` extent evidence) to detect:
 *  1. Systematic `~1000/720` (`1.28..1.50x`) Y-scale or `~1000/1280` (`0.68..0.86x`) X-scale global drift
 *  2. Secondary per-element / per-cluster mixed-scale `0..1000` drift when a fast VLM mixes `1280×720` pixels
 *     and `0..1000` normalized boxes inside the same JSON (even when `labelTextIds` is omitted!).
 */
export function repairSlidePlanNormalizedCoordDrift(
  normalizedPayload: unknown,
  rawPerception?: (Pick<RawSlidePerceptionResult, 'ocrBoxes' | 'layoutRegions'> &
    Partial<Pick<RawSlidePerceptionResult, 'canvasPalette' | 'dominantBgHex'>>) | null,
): SlidePlanCoordDriftRepairResult {
  if (!normalizedPayload || typeof normalizedPayload !== 'object' || Array.isArray(normalizedPayload)) {
    return { payload: normalizedPayload, repaired: false, scaleX: 1, scaleY: 1 };
  }
  const rec = normalizedPayload as Record<string, unknown>;
  const rawBoxes: RawNumBox[] = [];
  const collectBox = (raw: unknown) => {
    const b = parseRawPlanBox(raw);
    if (b) rawBoxes.push(b);
  };
  const extractItemBox = (item: Record<string, unknown>): RawNumBox | null =>
    parseRawPlanBox(item.approxBox ?? item.approx_box ?? item.box);

  const containers = Array.isArray(rec.nativeContainers) ? rec.nativeContainers : [];
  const vectors = Array.isArray(rec.nativeVectors) ? rec.nativeVectors : [];
  const charts = Array.isArray(rec.nativeCharts) ? rec.nativeCharts : [];
  const tables = Array.isArray(rec.nativeTables) ? rec.nativeTables : [];
  const assets = Array.isArray(rec.foregroundAssets) ? rec.foregroundAssets : [];
  const scrimZones = Array.isArray(rec.scrimZones) ? rec.scrimZones : [];
  const backdropObj =
    rec.backdropPlan && typeof rec.backdropPlan === 'object' && !Array.isArray(rec.backdropPlan)
      ? (rec.backdropPlan as Record<string, unknown>)
      : null;

  const LINE_DRIFT_KINDS = new Set(['line', 'dashed-line', 'arrow-line']);
  const isLineContainerItem = (item: unknown): boolean => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const kind = (item as Record<string, unknown>).kind;
    return typeof kind === 'string' && LINE_DRIFT_KINDS.has(kind.trim().toLowerCase());
  };
  let nonLineBoxCount = 0;
  let nonLineOverflowYCount = 0;
  const trackNonLineBox = (b: RawNumBox) => {
    nonLineBoxCount++;
    if (b.y + b.h > 740) nonLineOverflowYCount++;
  };

  for (const item of [...containers, ...vectors, ...charts, ...tables]) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const b = extractItemBox(item as Record<string, unknown>);
      if (b) {
        rawBoxes.push(b);
        if (!isLineContainerItem(item)) trackNonLineBox(b);
      }
    }
  }
  for (const item of assets) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const aRec = item as Record<string, unknown>;
      const b = extractItemBox(aRec);
      if (b) {
        rawBoxes.push(b);
        trackNonLineBox(b);
      }
      const reps = Array.isArray(aRec.repeatedInstances)
        ? aRec.repeatedInstances
        : Array.isArray(aRec.repeated_instances)
          ? aRec.repeated_instances
          : [];
      for (const rb of reps) {
        const parsedRb = parseRawPlanBox(rb);
        if (parsedRb) {
          rawBoxes.push(parsedRb);
          trackNonLineBox(parsedRb);
        }
      }
    }
  }
  for (const sz of scrimZones) {
    if (sz && typeof sz === 'object' && !Array.isArray(sz)) {
      const sRec = sz as Record<string, unknown>;
      collectBox(sRec.box ?? sRec.approxBox ?? sRec.approx_box);
    }
  }
  if (backdropObj) {
    collectBox(backdropObj.innerBoardBox ?? backdropObj.inner_board_box);
    collectBox(backdropObj.topPlaqueBox ?? backdropObj.top_plaque_box);
  }

  if (rawBoxes.length === 0) {
    return { payload: normalizedPayload, repaired: false, scaleX: 1, scaleY: 1 };
  }

  const maxYBottom = Math.max(...rawBoxes.map((b) => b.y + b.h));
  const maxXRight = Math.max(...rawBoxes.map((b) => b.x + b.w));
  const overflowYCount = rawBoxes.filter((b) => b.y + b.h > 740).length;
  const severeOverflowYCount = rawBoxes.filter((b) => b.y > 720 || b.y + b.h > 760).length;
  const isNormalizedYRange = maxYBottom <= 1050;

  const ocrBoxes = rawPerception?.ocrBoxes || [];
  const layoutRegions = rawPerception?.layoutRegions || [];
  const ocrById = new Map<string, RawNumBox>();
  for (const t of ocrBoxes) {
    ocrById.set(t.id.trim().toUpperCase(), { x: t.x, y: t.y, w: t.w, h: t.h });
  }
  let imageRegions: RawNumBox[] = layoutRegions
    .filter((r) => /image|figure|photo|picture|chart|table|graphic|diagram/i.test(r.label) && r.w >= 80 && r.h >= 60)
    .map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }));
  if (imageRegions.length === 0) {
    imageRegions = layoutRegions
      .filter((r) => r.w >= 140 && r.h >= 100 && !/text|title|header|footer|paragraph/i.test(r.label))
      .map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }));
  }

  const yRatios: number[] = [];
  const xRatios: number[] = [];
  const labelAnchorPairs: Array<{ rawBox: RawNumBox; targetBox: RawNumBox }> = [];
  const regionCheckBoxes: RawNumBox[] = [];
  const unlabeledContainerBoxes: RawNumBox[] = [];

  for (const item of containers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const cRec = item as Record<string, unknown>;
    const cb = extractItemBox(cRec);
    if (!cb) continue;
    const rawLabelIds = Array.isArray(cRec.labelTextIds)
      ? cRec.labelTextIds
      : Array.isArray(cRec.label_text_ids)
        ? cRec.label_text_ids
        : [];
    const lblBoxes = rawLabelIds
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map((id) => ocrById.get(id.trim().toUpperCase()))
      .filter((b): b is RawNumBox => Boolean(b));
    if (lblBoxes.length > 0) {
      const minX = Math.min(...lblBoxes.map((b) => b.x));
      const minY = Math.min(...lblBoxes.map((b) => b.y));
      const maxX = Math.max(...lblBoxes.map((b) => b.x + b.w));
      const maxY = Math.max(...lblBoxes.map((b) => b.y + b.h));
      const tBox: RawNumBox = { x: minX, y: minY, w: Math.max(4, maxX - minX), h: Math.max(4, maxY - minY) };
      labelAnchorPairs.push({ rawBox: cb, targetBox: tBox });

      const tCy = tBox.y + tBox.h * 0.5;
      const cCy = cb.y + cb.h * 0.5;
      if (tCy >= 70 && cb.y >= 16 && cb.y + cb.h <= 1050 && cb.h <= Math.max(220, tBox.h * 2.8)) {
        const ry = cCy / tCy;
        if (ry >= 0.72 && ry <= 1.85) yRatios.push(ry);
      }
      const tCx = tBox.x + tBox.w * 0.5;
      const cCx = cb.x + cb.w * 0.5;
      if (tCx >= 100 && cb.x >= 8 && cb.x + cb.w <= 1040 && cb.w <= Math.max(420, tBox.w * 2.6)) {
        const rx = cCx / tCx;
        if (rx >= 0.55 && rx <= 1.35) xRatios.push(rx);
      }
    } else if (cb.w >= 110 && cb.h >= 36 && cb.h <= 320 && cRec.kind !== 'line' && cRec.kind !== 'dashed-line' && cRec.kind !== 'arrow-line') {
      unlabeledContainerBoxes.push(cb);
    }
  }

  for (const item of [...assets, ...charts, ...tables]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const aRec = item as Record<string, unknown>;
    const fb = extractItemBox(aRec);
    if (!fb || fb.w < 70 || fb.h < 50) continue;
    if (aRec.source === 'svg-icon' && fb.w < 96 && fb.h < 96) continue;
    regionCheckBoxes.push(fb);
    if (imageRegions.length > 0) {
      let bestRegion: RawNumBox | null = null;
      let bestIou = 0;
      const candTransforms: ReadonlyArray<readonly [number, number]> = [
        [1, 1],
        [1, 720 / 1000],
        [1280 / 1000, 720 / 1000],
        [1280 / 1000, 1],
      ];
      for (const r of imageRegions) {
        for (const [sx, sy] of candTransforms) {
          const iou = boxIouPlanner(scaleRawBox(fb, sx, sy), r);
          if (iou > bestIou) {
            bestIou = iou;
            bestRegion = r;
          }
        }
      }
      if (bestRegion && bestIou >= 0.38) {
        if (bestRegion.y >= 60 && fb.y > 0 && fb.y <= 1040) {
          const ryTop = fb.y / bestRegion.y;
          if (ryTop >= 0.72 && ryTop <= 1.85) yRatios.push(ryTop);
        }
        const rCy = bestRegion.y + bestRegion.h * 0.5;
        const fCy = fb.y + fb.h * 0.5;
        if (rCy >= 80 && fb.y + fb.h <= 1050) {
          const ryMid = fCy / rCy;
          if (ryMid >= 0.72 && ryMid <= 1.85) yRatios.push(ryMid);
        }
        const rCx = bestRegion.x + bestRegion.w * 0.5;
        const fCx = fb.x + fb.w * 0.5;
        if (rCx >= 100 && fb.x + fb.w <= 1040) {
          const rxMid = fCx / rCx;
          if (rxMid >= 0.55 && rxMid <= 1.35) xRatios.push(rxMid);
        }
      }
    }
  }

  const scoreTransform = (sx: number, sy: number): { totalScore: number; anchorCount: number } => {
    let totalScore = 0;
    let anchorCount = 0;
    for (const pair of labelAnchorPairs) {
      const sb = scaleRawBox(pair.rawBox, sx, sy);
      const contain = boxContainFracPlanner(pair.targetBox, sb);
      const sCy = sb.y + sb.h * 0.5;
      const tCy = pair.targetBox.y + pair.targetBox.h * 0.5;
      const sCx = sb.x + sb.w * 0.5;
      const tCx = pair.targetBox.x + pair.targetBox.w * 0.5;
      const proxY = Math.max(0, 1 - Math.abs(sCy - tCy) / Math.max(48, sb.h));
      const proxX = Math.max(0, 1 - Math.abs(sCx - tCx) / Math.max(72, sb.w));
      totalScore += contain + 0.35 * proxY + 0.25 * proxX;
      anchorCount++;
    }
    if (imageRegions.length > 0) {
      for (const fb of regionCheckBoxes) {
        const sb = scaleRawBox(fb, sx, sy);
        const bestR = Math.max(0, ...imageRegions.map((r) => boxIouPlanner(sb, r)));
        totalScore += bestR * 1.4;
        anchorCount++;
      }
    }
    return { totalScore, anchorCount };
  };

  const scoreUnlabeledContainerOcrFit = (sx: number, sy: number): number => {
    if (unlabeledContainerBoxes.length === 0 || ocrBoxes.length === 0) return 0;
    let fit = 0;
    for (const cb of unlabeledContainerBoxes) {
      const sb = scaleRawBox(cb, sx, sy);
      if (sb.y + sb.h > 728 || sb.x + sb.w > 1288) continue;
      const enclosed = ocrBoxes.filter((t) => boxContainFracPlanner(t, sb) >= 0.78).length;
      if (enclosed > 0) fit += 1;
    }
    return fit;
  };

  let scaleY = 1;
  let scaleX = 1;
  const reasons: string[] = [];

  const idEval = scoreTransform(1, 1);
  const y072Eval = scoreTransform(1, 720 / 1000);
  const xy1000Eval = maxXRight <= 1035 ? scoreTransform(1280 / 1000, 720 / 1000) : null;
  const bestY072Score = xy1000Eval ? Math.max(y072Eval.totalScore, xy1000Eval.totalScore) : y072Eval.totalScore;

  // 1) Detect systematic 0..1000 Y-scale drift (~1.389x true 720px canvas)
  if (isNormalizedYRange) {
    if (yRatios.length >= 2) {
      const medY = medianOfNumbers(yRatios);
      const inliersY = yRatios.filter((r) => Math.abs(r - medY) <= 0.16).length;
      if (
        medY >= 1.28 &&
        medY <= 1.50 &&
        inliersY >= Math.max(2, Math.ceil(yRatios.length * 0.6)) &&
        (idEval.anchorCount === 0 || bestY072Score >= idEval.totalScore - 0.05)
      ) {
        scaleY = Math.abs(medY - 1000 / 720) <= 0.08 ? 720 / 1000 : 1 / medY;
        reasons.push(`anchorY med=${medY.toFixed(3)} (n=${yRatios.length})`);
      }
    }

    if (scaleY === 1 && overflowYCount >= 1) {
      if (
        idEval.anchorCount >= 1 &&
        bestY072Score >= idEval.totalScore + 0.15 * Math.min(idEval.anchorCount, 4)
      ) {
        scaleY = 720 / 1000;
        reasons.push(`overflowY=${overflowYCount} + anchor gain ${idEval.totalScore.toFixed(2)}->${bestY072Score.toFixed(2)}`);
      } else if (
        idEval.anchorCount === 0 &&
        (nonLineBoxCount === 0 || nonLineOverflowYCount > 0) &&
        (severeOverflowYCount >= 2 ||
          (overflowYCount >= 2 && maxYBottom >= 780) ||
          maxYBottom >= 820 ||
          (ocrBoxes.length >= 2 &&
            scoreUnlabeledContainerOcrFit(1, 720 / 1000) > scoreUnlabeledContainerOcrFit(1, 1)))
      ) {
        scaleY = 720 / 1000;
        reasons.push(`unclamped overflowY=${overflowYCount} maxY=${Math.round(maxYBottom)}`);
      }
    }

    if (
      scaleY === 1 &&
      idEval.anchorCount >= 2 &&
      bestY072Score >= idEval.totalScore + 0.35 * idEval.anchorCount
    ) {
      scaleY = 720 / 1000;
      reasons.push(`strong anchorY jump ${idEval.totalScore.toFixed(2)}->${bestY072Score.toFixed(2)}`);
    }
  }

  // 2) Detect systematic 0..1000 X-scale drift (~0.781x true 1280px canvas; NEVER triggers if any box > 1035px!)
  if (maxXRight <= 1035) {
    const baseAtScaleY = scoreTransform(1, scaleY);
    const x128AtScaleY = scoreTransform(1280 / 1000, scaleY);
    if (xRatios.length >= 2) {
      const medX = medianOfNumbers(xRatios);
      const inliersX = xRatios.filter((r) => Math.abs(r - medX) <= 0.12).length;
      if (
        medX >= 0.68 &&
        medX <= 0.86 &&
        inliersX >= Math.max(2, Math.ceil(xRatios.length * 0.6)) &&
        (baseAtScaleY.anchorCount === 0 || x128AtScaleY.totalScore >= baseAtScaleY.totalScore + 0.08)
      ) {
        scaleX = Math.abs(medX - 1000 / 1280) <= 0.06 ? 1280 / 1000 : 1 / medX;
        reasons.push(`anchorX med=${medX.toFixed(3)} (n=${xRatios.length})`);
      }
    }
    if (scaleX === 1 && scaleY !== 1) {
      if (
        baseAtScaleY.anchorCount >= 1 &&
        x128AtScaleY.totalScore >= baseAtScaleY.totalScore + 0.2 * Math.min(baseAtScaleY.anchorCount, 4)
      ) {
        scaleX = 1280 / 1000;
        reasons.push(`joint 0..1000 X gain ${baseAtScaleY.totalScore.toFixed(2)}->${x128AtScaleY.totalScore.toFixed(2)}`);
      } else if (baseAtScaleY.anchorCount === 0 && maxXRight >= 920 && maxXRight <= 1008) {
        const maxOcrX = ocrBoxes.length > 0 ? Math.max(...ocrBoxes.map((t) => t.x + t.w)) : 0;
        if (maxOcrX > 1060) {
          scaleX = 1280 / 1000;
          reasons.push(`joint 0..1000 maxX=${Math.round(maxXRight)} vs ocrMaxX=${Math.round(maxOcrX)}`);
        }
      }
    }
  }

  if (scaleX === 1 && scaleY === 1) {
    // Secondary Mixed-Scale 0..1000 Drift Repair Pass:
    // Handles fast-VLM payloads that mix 1280x720 pixels (e.g. a right hero photo or bottom bar) with
    // 0..1000 normalized boxes (e.g. an inset photo's x=596 or a row of cards/badges at y=435/468)
    // inside the SAME JSON, even when `labelTextIds` is omitted!
    let mixedRepaired = false;
    let mixedScaleX = 1;
    let mixedScaleY = 1;
    const mixedReasons: string[] = [];
    const mixedObj: Record<string, unknown> = { ...rec };
    const boxInterAreaPlanner = (a: RawNumBox, b: RawNumBox): number =>
      Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
      Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    const repairedAssetIndices = new Set<number>();

    // (a) Per-element foreground asset vs high-confidence visual R# (score >= 0.75)
    const highConfRegions = layoutRegions
      .filter(
        (r) =>
          (r.score ?? 0) >= 0.75 &&
          /image|figure|photo|picture|chart|table|graphic|diagram/i.test(r.label) &&
          r.w >= 80 &&
          r.h >= 60,
      )
      .map((r) => ({ id: r.id, x: r.x, y: r.y, w: r.w, h: r.h, score: r.score }));

    if (highConfRegions.length > 0 && Array.isArray(rec.foregroundAssets) && rec.foregroundAssets.length > 0) {
      let anyAssetFixed = false;
      const nextAssets = rec.foregroundAssets.map((item, assetIdx) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const aRec = item as Record<string, unknown>;
        const fb = extractItemBox(aRec);
        if (!fb || fb.w < 70 || fb.h < 50) return item;
        if (aRec.source === 'svg-icon' && fb.w < 96 && fb.h < 96) return item;

        const bestRawIou = Math.max(0, ...highConfRegions.map((r) => boxIouPlanner(fb, r)));
        if (bestRawIou >= 0.82) return item;

        const ef = aRec.edgeFade ?? aRec.edge_fade;
        const efObj = ef && typeof ef === 'object' && !Array.isArray(ef) ? (ef as Record<string, unknown>) : null;
        const hasLeftFade = Boolean(
          efObj?.left &&
            typeof efObj.left === 'object' &&
            (efObj.left as Record<string, unknown>).mode === 'fade',
        );
        const hasRightFade = Boolean(
          efObj?.right &&
            typeof efObj.right === 'object' &&
            (efObj.right as Record<string, unknown>).mode === 'fade',
        );
        const isFullHeightFeatheredSplit =
          fb.h >= 660 && ((hasLeftFade && fb.x + fb.w >= 1264) || (hasRightFade && fb.x <= 16));

        const x128 = Math.round(fb.x * 1.28);
        const y072 = Math.round(fb.y * 0.72);
        const w128 = Math.max(1, Math.round(fb.w * 1.28));
        const h072 = Math.max(1, Math.round(fb.h * 0.72));
        const keepRightW = Math.round(fb.x + fb.w - x128);
        const keepBottomH = Math.round(fb.y + fb.h - y072);

        const candList: Array<{ label: string; box: RawNumBox; fixedX: boolean; fixedY: boolean }> = [];
        if (x128 + fb.w <= 1300) {
          candList.push({ label: 'x*1.28', box: { x: x128, y: fb.y, w: fb.w, h: fb.h }, fixedX: true, fixedY: false });
        }
        if (fb.x >= 40 && keepRightW >= 40) {
          candList.push({
            label: 'x*1.28(keepRight)',
            box: { x: x128, y: fb.y, w: keepRightW, h: fb.h },
            fixedX: true,
            fixedY: false,
          });
        }
        if (x128 + w128 <= 1300) {
          candList.push({ label: 'xw*1.28', box: { x: x128, y: fb.y, w: w128, h: fb.h }, fixedX: true, fixedY: false });
        }
        candList.push({ label: 'y*0.72', box: { x: fb.x, y: y072, w: fb.w, h: fb.h }, fixedX: false, fixedY: true });
        if (fb.y >= 40 && keepBottomH >= 40) {
          candList.push({
            label: 'y*0.72(keepBottom)',
            box: { x: fb.x, y: y072, w: fb.w, h: keepBottomH },
            fixedX: false,
            fixedY: true,
          });
        }
        candList.push({ label: 'yh*0.72', box: { x: fb.x, y: y072, w: fb.w, h: h072 }, fixedX: false, fixedY: true });
        if (x128 + fb.w <= 1300) {
          candList.push({ label: 'xy', box: { x: x128, y: y072, w: fb.w, h: fb.h }, fixedX: true, fixedY: true });
        }
        if (fb.x >= 40 && keepRightW >= 40 && fb.y >= 40 && keepBottomH >= 40) {
          candList.push({
            label: 'xy(keepRB)',
            box: { x: x128, y: y072, w: keepRightW, h: keepBottomH },
            fixedX: true,
            fixedY: true,
          });
        }
        if (x128 + w128 <= 1300) {
          candList.push({ label: 'xywh', box: { x: x128, y: y072, w: w128, h: h072 }, fixedX: true, fixedY: true });
        }

        let bestCand: (typeof candList)[number] | null = null;
        let bestRegion: (typeof highConfRegions)[number] | null = null;
        let bestCandIou = 0;
        for (const cand of candList) {
          for (const r of highConfRegions) {
            const iou = boxIouPlanner(cand.box, r);
            if (iou > bestCandIou) {
              bestCandIou = iou;
              bestCand = cand;
              bestRegion = r;
            }
          }
        }

        const passPoorIou = bestRawIou < 0.45 && bestCandIou >= 0.65 && bestCandIou >= bestRawIou + 0.2;
        const passPartialEdge =
          !isFullHeightFeatheredSplit &&
          bestRawIou >= 0.45 &&
          bestRawIou < 0.82 &&
          bestCandIou >= 0.85 &&
          bestCandIou >= bestRawIou + 0.16;

        if (bestCand && bestRegion && (passPoorIou || passPartialEdge)) {
          const clampedBox: RawNumBox = {
            x: Math.max(0, Math.min(1279, bestCand.box.x)),
            y: Math.max(0, Math.min(719, bestCand.box.y)),
            w: Math.max(1, Math.min(1280 - Math.max(0, bestCand.box.x), bestCand.box.w)),
            h: Math.max(1, Math.min(720 - Math.max(0, bestCand.box.y), bestCand.box.h)),
          };
          const updated = setItemPlanBox(aRec, clampedBox);
          // Clear false edge-bleed flag when repaired inset photo & matched R# clearly sit well inside the canvas
          const bm = updated.bleedMode ?? updated.bleed_mode;
          if (
            (bm === 'full-right' && clampedBox.x + clampedBox.w < 1255 && bestRegion.x + bestRegion.w < 1255) ||
            (bm === 'full-left' && clampedBox.x > 25 && bestRegion.x > 25) ||
            (bm === 'full-top' && clampedBox.y > 25 && bestRegion.y > 25) ||
            (bm === 'full-bottom' && clampedBox.y + clampedBox.h < 695 && bestRegion.y + bestRegion.h < 695)
          ) {
            if (updated.bleedMode !== undefined) updated.bleedMode = 'none';
            if (updated.bleed_mode !== undefined) updated.bleed_mode = 'none';
          }
          anyAssetFixed = true;
          repairedAssetIndices.add(assetIdx);
          mixedRepaired = true;
          if (bestCand.fixedX) mixedScaleX = 1280 / 1000;
          if (bestCand.fixedY) mixedScaleY = 720 / 1000;
          mixedReasons.push(
            `asset[${String(aRec.id || '?')}] ${bestCand.label} vs ${bestRegion.id} IoU ${bestRawIou.toFixed(2)}->${bestCandIou.toFixed(2)}`,
          );
          return updated;
        }
        return item;
      });
      if (anyAssetFixed) {
        mixedObj.foregroundAssets = nextAssets;
      }
    }

    // (a2) Overlapping collage foreground-photo 0..1000 X-drift repair (when PP-DocLayout merged sibling photos into one R#)
    const activeAssets = Array.isArray(mixedObj.foregroundAssets) ? mixedObj.foregroundAssets : [];
    if (activeAssets.length >= 2) {
      const parsedAssets = activeAssets.map((item, idx) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const aRec = item as Record<string, unknown>;
        const box = extractItemBox(aRec);
        if (!box || box.w < 120 || box.h < 80) return null;
        const source = typeof aRec.source === 'string' ? aRec.source.trim().toLowerCase() : '';
        const kind = typeof aRec.kind === 'string' ? aRec.kind.trim().toLowerCase() : '';
        if (source === 'svg-icon' || kind === 'small-icon') return null;
        const zRaw = aRec.zLayer ?? aRec.z_layer;
        const zLayer = typeof zRaw === 'number' && Number.isFinite(zRaw) ? zRaw : 7;
        const bmRaw = aRec.bleedMode ?? aRec.bleed_mode;
        const bleedMode = typeof bmRaw === 'string' ? bmRaw.trim().toLowerCase() : 'none';
        const ef = aRec.edgeFade ?? aRec.edge_fade;
        const efObj = ef && typeof ef === 'object' && !Array.isArray(ef) ? (ef as Record<string, unknown>) : null;
        const hasLeftFade = Boolean(
          efObj?.left && typeof efObj.left === 'object' && (efObj.left as Record<string, unknown>).mode === 'fade',
        );
        const isFullHeightFeatheredSplit = box.h >= 660 && hasLeftFade && box.x + box.w >= 1264;
        const bestRawIou =
          highConfRegions.length > 0 ? Math.max(0, ...highConfRegions.map((r) => boxIouPlanner(box, r))) : 0;
        return { idx, aRec, box, zLayer, bleedMode, isFullHeightFeatheredSplit, bestRawIou };
      });
      const nextAssets = [...activeAssets];
      let anyOverlapPhotoFixed = false;
      for (const cand of parsedAssets) {
        if (!cand || repairedAssetIndices.has(cand.idx) || cand.isFullHeightFeatheredSplit || cand.bestRawIou >= 0.82) continue;
        if (cand.box.x <= 400) continue;
        const isRightBleed =
          cand.bleedMode === 'full-right' || cand.bleedMode === 'right' || cand.box.x + cand.box.w >= 1260;
        const newX = Math.round(cand.box.x * (1280 / 1000));
        const newW = isRightBleed ? 1280 - newX : Math.min(1280 - newX, cand.box.w);
        if (newX <= cand.box.x + 20 || newW < 200 || newW / Math.max(1, cand.box.h) < 0.45) continue;
        const rescaledBox: RawNumBox = { x: newX, y: cand.box.y, w: newW, h: cand.box.h };

        let bestBuried: { id: string; rawFrac: number; newFrac: number } | null = null;
        for (const sib of parsedAssets) {
          if (!sib || sib.idx === cand.idx || cand.zLayer < sib.zLayer) continue;
          if (!isRightBleed && cand.zLayer <= sib.zLayer) continue;
          if (sib.box.x + 24 >= cand.box.x || sib.box.x + sib.box.w >= cand.box.x + cand.box.w - 24) continue;
          const sibArea = Math.max(1, sib.box.w * sib.box.h);
          const rawInter = boxInterAreaPlanner(cand.box, sib.box);
          const rawFrac = rawInter / sibArea;
          if (rawFrac <= 0.45) continue;
          const newInter = boxInterAreaPlanner(rescaledBox, sib.box);
          const newFrac = newInter / sibArea;
          if (newInter > rawInter * 0.5 || newFrac > 0.3) continue;
          if (!bestBuried || rawFrac > bestBuried.rawFrac) {
            bestBuried = { id: String(sib.aRec.id || sib.idx), rawFrac, newFrac };
          }
        }
        if (!bestBuried) continue;
        if (
          parsedAssets.some(
            (other) =>
              other &&
              other.idx !== cand.idx &&
              boxInterAreaPlanner(rescaledBox, other.box) > boxInterAreaPlanner(cand.box, other.box) + 100,
          )
        ) {
          continue;
        }
        if (
          !isRightBleed &&
          ocrBoxes.some((t) => boxInterAreaPlanner(rescaledBox, t) > boxInterAreaPlanner(cand.box, t) + 100)
        ) {
          continue;
        }

        const origX = cand.box.x;
        nextAssets[cand.idx] = setItemPlanBox(cand.aRec, rescaledBox);
        cand.box = rescaledBox;
        anyOverlapPhotoFixed = true;
        mixedRepaired = true;
        mixedScaleX = 1280 / 1000;
        mixedReasons.push(
          `asset[${String(cand.aRec.id || '?')}] x*1.28 (${origX}->${newX}, w=${newW}) unburies ${bestBuried.id} ${(bestBuried.rawFrac * 100).toFixed(0)}%->${(bestBuried.newFrac * 100).toFixed(0)}%`,
        );
      }
      if (anyOverlapPhotoFixed) {
        mixedObj.foregroundAssets = nextAssets;
      }
    }

    const NON_BOX_KINDS = new Set(['line', 'dashed-line', 'arrow-line', 'connector', 'frame-board']);
    const repairedContIndices = new Set<number>();

    // (b) Per-cluster container repair via OCR `localBgHex` anchors (works even when `labelTextIds` is omitted!)
    if (Array.isArray(rec.nativeContainers) && rec.nativeContainers.length >= 2 && ocrBoxes.length >= 2) {
      // Resolve canvas bg hex from backdropPlan, rawPerception.canvasPalette, or OCR localBgHex mode
      let canvasBgHex: string | undefined =
        typeof backdropObj?.backgroundColorHex === 'string' && parseHexRgbPlanner(backdropObj.backgroundColorHex)
          ? backdropObj.backgroundColorHex
          : typeof backdropObj?.background_color_hex === 'string' && parseHexRgbPlanner(backdropObj.background_color_hex)
            ? backdropObj.background_color_hex
            : rawPerception?.canvasPalette?.dominantBgHex || rawPerception?.dominantBgHex;
      if (!parseHexRgbPlanner(canvasBgHex)) {
        const bgFreq = new Map<string, number>();
        for (const t of ocrBoxes) {
          if (parseHexRgbPlanner(t.localBgHex)) {
            const k = t.localBgHex.trim().toUpperCase();
            bgFreq.set(k, (bgFreq.get(k) || 0) + 1);
          }
        }
        let topCnt = 0;
        for (const [k, cnt] of bgFreq.entries()) {
          if (cnt > topCnt) {
            topCnt = cnt;
            canvasBgHex = k;
          }
        }
      }

      const parsedConts = rec.nativeContainers.map((item, idx) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const cRec = item as Record<string, unknown>;
        const cb = extractItemBox(cRec);
        if (!cb) return null;
        const kind = typeof cRec.kind === 'string' ? cRec.kind.trim().toLowerCase() : 'card';
        const fillHex = typeof cRec.fillHex === 'string' ? cRec.fillHex : typeof cRec.fill_hex === 'string' ? cRec.fill_hex : undefined;
        const fillAlphaRaw = cRec.fillAlpha ?? cRec.fill_alpha;
        const fillAlpha = typeof fillAlphaRaw === 'number' ? fillAlphaRaw : 1;
        const id = typeof cRec.id === 'string' && cRec.id.trim() ? cRec.id.trim() : `c_${idx}`;
        return { idx, cRec, box: cb, kind, fillHex, fillAlpha, id };
      });

      const coloredOcrs = ocrBoxes.filter(
        (t) => Boolean(parseHexRgbPlanner(t.localBgHex)) && hexRgbDistPlanner(t.localBgHex, canvasBgHex) > 40,
      );

      // Mark colored OCR boxes already covered by an un-drifted matching-color container (e.g. bottom-bar badge)
      const claimedOcrIds = new Set<string>();
      const unDriftedContIndices = new Set<number>();
      for (const pc of parsedConts) {
        if (!pc || NON_BOX_KINDS.has(pc.kind) || pc.fillAlpha <= 0.08 || !pc.fillHex) continue;
        if (hexRgbDistPlanner(pc.fillHex, canvasBgHex) <= 40) continue;
        for (const t of coloredOcrs) {
          if (hexRgbDistPlanner(pc.fillHex, t.localBgHex) > 45) continue;
          if (boxIouPlanner(pc.box, t) >= 0.1 || boxContainFracPlanner(t, pc.box) >= 0.5) {
            claimedOcrIds.add(t.id.trim().toUpperCase());
            unDriftedContIndices.add(pc.idx);
          }
        }
      }

      const candidateBadges = parsedConts.filter(
        (pc): pc is NonNullable<typeof pc> =>
          Boolean(
            pc &&
              !unDriftedContIndices.has(pc.idx) &&
              !NON_BOX_KINDS.has(pc.kind) &&
              pc.fillAlpha > 0.08 &&
              pc.fillHex &&
              hexRgbDistPlanner(pc.fillHex, canvasBgHex) > 40 &&
              pc.box.w <= 360 &&
              pc.box.h <= 140,
          ),
      );
      const unclaimedColoredOcrs = coloredOcrs.filter((t) => !claimedOcrIds.has(t.id.trim().toUpperCase()));

      if (candidateBadges.length >= 2 && unclaimedColoredOcrs.length >= 2) {
        interface BadgeAnchorMatch {
          badge: NonNullable<(typeof parsedConts)[number]>;
          ocr: RawSlidePerceptionResult['ocrBoxes'][number];
          yErr: number;
          xCxErr: number;
          scaledX: number;
          scaledY: number;
          scaledW: number;
          effH: number;
        }
        const modes: ReadonlyArray<{ sx: number; hScale: number }> = [
          { sx: 1, hScale: 1 },
          { sx: 1, hScale: 720 / 1000 },
          { sx: 1280 / 1000, hScale: 1 },
          { sx: 1280 / 1000, hScale: 720 / 1000 },
        ];
        let bestMode: { sx: number; hScale: number } | null = null;
        let bestMatches: BadgeAnchorMatch[] = [];
        let bestMeanCost = Infinity;

        for (const mode of modes) {
          const pairs: Array<BadgeAnchorMatch & { cost: number }> = [];
          for (const badge of candidateBadges) {
            const scaledX = Math.round(badge.box.x * mode.sx);
            const scaledY = Math.round(badge.box.y * (720 / 1000));
            const scaledW = Math.max(12, Math.round(badge.box.w * mode.sx));
            const effH = Math.max(12, Math.round(badge.box.h * mode.hScale));
            for (const t of unclaimedColoredOcrs) {
              if (hexRgbDistPlanner(badge.fillHex, t.localBgHex) > 45) continue;
              const yTopErr = Math.abs(scaledY - t.y);
              const yCyErr = Math.abs(scaledY + effH * 0.5 - (t.y + t.h * 0.5));
              const yErr = Math.min(yTopErr, yCyErr);
              if (yErr > 22) continue;
              if (scaledY > t.y + 18 || scaledY + effH < t.y + t.h - 22) continue;
              const xGap = Math.max(0, t.x - (scaledX + scaledW), scaledX - (t.x + t.w));
              const xCxErr = Math.abs(scaledX + scaledW * 0.5 - (t.x + t.w * 0.5));
              if (xGap > 90 || xCxErr > Math.max(110, Math.max(scaledW, t.w) * 1.5)) continue;
              pairs.push({
                badge,
                ocr: t,
                yErr,
                xCxErr,
                scaledX,
                scaledY,
                scaledW,
                effH,
                cost: yErr + 0.45 * xCxErr + 0.25 * xGap,
              });
            }
          }
          pairs.sort((a, b) => a.cost - b.cost);
          const usedB = new Set<number>();
          const usedO = new Set<string>();
          const matched: BadgeAnchorMatch[] = [];
          let totalCost = 0;
          for (const p of pairs) {
            const ok = p.ocr.id.trim().toUpperCase();
            if (usedB.has(p.badge.idx) || usedO.has(ok)) continue;
            usedB.add(p.badge.idx);
            usedO.add(ok);
            matched.push(p);
            totalCost += p.cost;
          }
          if (matched.length >= 2) {
            const meanCost = totalCost / matched.length;
            const preferThis =
              matched.length > bestMatches.length ||
              (matched.length === bestMatches.length && meanCost + 0.5 < bestMeanCost);
            if (preferThis) {
              bestMode = mode;
              bestMatches = matched;
              bestMeanCost = meanCost;
            }
          }
        }

        if (bestMode && bestMatches.length >= 2) {
          const nextContainers = [...rec.nativeContainers];
          const repairedBadgeInfo = new Map<
            number,
            {
              badge: NonNullable<(typeof parsedConts)[number]>;
              ocr: RawSlidePerceptionResult['ocrBoxes'][number];
              newBox: RawNumBox;
            }
          >();
          const matchedBadgeIdxSet = new Set<number>();

          for (const m of bestMatches) {
            const t = m.ocr;
            const newY = Math.max(0, Math.min(m.scaledY, Math.round(t.y - 6)));
            const newH = Math.max(m.effH, Math.round(t.y + t.h + 6 - newY));
            const horizOverlap = Math.min(m.scaledX + m.scaledW, t.x + t.w) > Math.max(m.scaledX, t.x);
            let newX: number;
            let newW: number;
            if (!horizOverlap || t.x - m.scaledX > 28) {
              // Stale squeezed X left of or disjoint from OCR -> anchor tightly around OCR badge text
              newX = Math.max(0, Math.round(t.x - 20));
              newW = Math.min(1280 - newX, Math.max(Math.min(m.scaledW, Math.round(t.w + 48)), Math.round(t.w + 36)));
            } else {
              newX = Math.max(0, Math.min(m.scaledX, Math.round(t.x - 6)));
              const newRight = Math.min(1280, Math.max(m.scaledX + m.scaledW, Math.round(t.x + t.w + 6)));
              newW = Math.max(16, newRight - newX);
            }
            const newBox: RawNumBox = { x: newX, y: newY, w: newW, h: newH };
            const existingLbls = Array.isArray(m.badge.cRec.labelTextIds)
              ? m.badge.cRec.labelTextIds.filter((v): v is string => typeof v === 'string')
              : Array.isArray(m.badge.cRec.label_text_ids)
                ? m.badge.cRec.label_text_ids.filter((v): v is string => typeof v === 'string')
                : [];
            const nextLbls = existingLbls.some((id) => id.trim().toUpperCase() === t.id.trim().toUpperCase())
              ? existingLbls
              : [...existingLbls, t.id];
            const updatedBadge = setItemPlanBox(m.badge.cRec, newBox);
            updatedBadge.labelTextIds = nextLbls;
            delete updatedBadge.label_text_ids;
            nextContainers[m.badge.idx] = updatedBadge;
            repairedBadgeInfo.set(m.badge.idx, { badge: m.badge, ocr: t, newBox });
            matchedBadgeIdxSet.add(m.badge.idx);
          }

          // Un-normalize sibling/enclosing cards in the SAME drifted Y band and auto-link badge parentId!
          const driftedCards = parsedConts.filter((pc): pc is NonNullable<typeof pc> => {
            if (!pc || matchedBadgeIdxSet.has(pc.idx) || unDriftedContIndices.has(pc.idx)) return false;
            if (NON_BOX_KINDS.has(pc.kind)) return false;
            if (pc.box.w < 90 || pc.box.h < 60) return false;
            return bestMatches.some((m) => {
              const dy = Math.abs(pc.box.y - m.badge.box.y);
              if (dy > 60) return false;
              const rawOverlapX =
                Math.min(pc.box.x + pc.box.w, m.badge.box.x + m.badge.box.w) -
                Math.max(pc.box.x, m.badge.box.x);
              return rawOverlapX > 0 || dy <= 45;
            });
          });

          // Pair each drifted card 1-to-1 with its matching repaired badge (prefer explicit parentId, else raw X proximity)
          const badgeEntries = Array.from(repairedBadgeInfo.values());
          const pairedCols: Array<{
            card: NonNullable<(typeof parsedConts)[number]>;
            badgeEntry: (typeof badgeEntries)[number];
          }> = [];
          const usedBadgeForCard = new Set<number>();
          const usedCardIdx = new Set<number>();

          for (const card of driftedCards) {
            const explicitBadge = badgeEntries.find(
              (be) =>
                !usedBadgeForCard.has(be.badge.idx) &&
                (be.badge.cRec.parentId === card.id || be.badge.cRec.parent_id === card.id),
            );
            if (explicitBadge) {
              usedBadgeForCard.add(explicitBadge.badge.idx);
              usedCardIdx.add(card.idx);
              pairedCols.push({ card, badgeEntry: explicitBadge });
            }
          }
          for (const card of driftedCards) {
            if (usedCardIdx.has(card.idx)) continue;
            let bestBe: (typeof badgeEntries)[number] | null = null;
            let bestScore = Infinity;
            for (const be of badgeEntries) {
              if (usedBadgeForCard.has(be.badge.idx)) continue;
              const overlapX = Math.max(
                0,
                Math.min(card.box.x + card.box.w, be.badge.box.x + be.badge.box.w) -
                  Math.max(card.box.x, be.badge.box.x),
              );
              const dx = Math.abs(card.box.x - be.badge.box.x);
              const score = overlapX > 0 ? dx - overlapX * 0.5 : dx + 400;
              if (score < bestScore) {
                bestScore = score;
                bestBe = be;
              }
            }
            if (bestBe && bestScore < 360) {
              usedBadgeForCard.add(bestBe.badge.idx);
              usedCardIdx.add(card.idx);
              pairedCols.push({ card, badgeEntry: bestBe });
            }
          }

          if (pairedCols.length > 0) {
            pairedCols.sort((a, b) => a.badgeEntry.ocr.x - b.badgeEntry.ocr.x);
            const steps: number[] = [];
            for (let k = 0; k < pairedCols.length - 1; k++) {
              const d = pairedCols[k + 1].badgeEntry.ocr.x - pairedCols[k].badgeEntry.ocr.x;
              if (d > 40) steps.push(d);
            }
            const colStep =
              steps.length > 0
                ? medianOfNumbers(steps)
                : Math.max(180, Math.round(pairedCols[0].card.box.w * bestMode.sx));

            const minCardScaledY = Math.min(
              ...pairedCols.map((pc) =>
                Math.min(Math.round(pc.card.box.y * (720 / 1000)), pc.badgeEntry.newBox.y - 8),
              ),
            );
            const maxCardRawBottom = Math.max(...pairedCols.map((pc) => pc.card.box.y + pc.card.box.h));

            // Floor above any non-drifted container sitting directly below these cards (e.g. Slide 3 bottom bar)
            const lowerNonDriftedY = parsedConts
              .filter(
                (pc): pc is NonNullable<typeof pc> =>
                  Boolean(
                    pc &&
                      !matchedBadgeIdxSet.has(pc.idx) &&
                      !usedCardIdx.has(pc.idx) &&
                      !NON_BOX_KINDS.has(pc.kind) &&
                      pc.box.y > minCardScaledY + 120 &&
                      pc.box.y >= maxCardRawBottom - 20,
                  ),
              )
              .map((pc) => pc.box.y);
            const rowFloorY = lowerNonDriftedY.length > 0 ? Math.min(...lowerNonDriftedY) - 6 : 716;

            // Collect OCR boxes claimed by non-drifted containers so we never pull bottom-bar text into cards
            const nonDriftedOcrIds = new Set<string>(claimedOcrIds);
            for (const pc of parsedConts) {
              if (!pc || matchedBadgeIdxSet.has(pc.idx) || usedCardIdx.has(pc.idx) || NON_BOX_KINDS.has(pc.kind)) continue;
              if (pc.box.y >= rowFloorY) {
                for (const o of ocrBoxes) {
                  if (boxContainFracPlanner(o, pc.box) >= 0.5) {
                    nonDriftedOcrIds.add(o.id.trim().toUpperCase());
                  }
                }
              }
            }

            // Assign column OCR texts to each paired card column
            const colOcrLists: Array<Array<RawSlidePerceptionResult['ocrBoxes'][number]>> = pairedCols.map((pc) => [
              pc.badgeEntry.ocr,
            ]);
            const badgeOcrIdSet = new Set(pairedCols.map((pc) => pc.badgeEntry.ocr.id.trim().toUpperCase()));
            for (const o of ocrBoxes) {
              const oid = o.id.trim().toUpperCase();
              if (badgeOcrIdSet.has(oid) || nonDriftedOcrIds.has(oid)) continue;
              if (o.y < minCardScaledY - 10 || o.y + o.h > rowFloorY + 6) continue;
              if (o.w > colStep * 1.45) continue;
              const oCx = o.x + o.w * 0.5;
              let bestK = -1;
              let bestDist = Infinity;
              for (let k = 0; k < pairedCols.length; k++) {
                const bt = pairedCols[k].badgeEntry.ocr;
                const btCx = bt.x + bt.w * 0.5;
                const d = Math.min(Math.abs(o.x - bt.x), Math.abs(oCx - btCx));
                if (d < bestDist) {
                  bestDist = d;
                  bestK = k;
                }
              }
              if (bestK >= 0 && bestDist <= colStep * 0.58) {
                colOcrLists[bestK].push(o);
              }
            }

            const cardRects: Array<{ x: number; y: number; right: number; bottom: number }> = pairedCols.map((pc, k) => {
              const colOcrs = colOcrLists[k];
              const cardY = Math.max(
                0,
                Math.min(Math.round(pc.card.box.y * (720 / 1000)), pc.badgeEntry.newBox.y - 8),
              );
              const minOcrX = Math.min(pc.badgeEntry.newBox.x, ...colOcrs.map((o) => o.x));
              const maxOcrR = Math.max(
                pc.badgeEntry.newBox.x + pc.badgeEntry.newBox.w,
                ...colOcrs.map((o) => o.x + o.w),
              );
              const maxOcrB = Math.max(
                pc.badgeEntry.newBox.y + pc.badgeEntry.newBox.h,
                ...colOcrs.map((o) => o.y + o.h),
              );
              const baseX = Math.round(pc.card.box.x * bestMode!.sx);
              const baseW = Math.round(pc.card.box.w * bestMode!.sx);
              let x = baseX;
              let right = baseX + baseW;
              if (baseX > minOcrX - 6 || baseX + baseW < maxOcrR + 6) {
                x = Math.max(0, Math.round(minOcrX - 16));
                right = Math.min(1280, Math.round(maxOcrR + 16));
              }
              x = Math.min(x, pc.badgeEntry.newBox.x);
              right = Math.max(right, pc.badgeEntry.newBox.x + pc.badgeEntry.newBox.w);
              const bottom = Math.min(
                rowFloorY,
                Math.max(cardY + pc.card.box.h, Math.round(maxOcrB + 14)),
              );
              return { x, y: cardY, right, bottom };
            });

            // Keep adjacent sibling cards strictly separated without overlapping
            for (let k = 0; k < cardRects.length - 1; k++) {
              if (cardRects[k].right > cardRects[k + 1].x - 8) {
                const mid = Math.round((cardRects[k].right + cardRects[k + 1].x) * 0.5);
                cardRects[k].right = Math.max(
                  pairedCols[k].badgeEntry.newBox.x + pairedCols[k].badgeEntry.newBox.w,
                  mid - 4,
                );
                cardRects[k + 1].x = Math.min(pairedCols[k + 1].badgeEntry.newBox.x, mid + 4);
              }
            }

            for (let k = 0; k < pairedCols.length; k++) {
              const { card, badgeEntry } = pairedCols[k];
              const cr = cardRects[k];
              const nextCardBox: RawNumBox = {
                x: cr.x,
                y: cr.y,
                w: Math.max(48, cr.right - cr.x),
                h: Math.max(48, cr.bottom - cr.y),
              };
              const updatedCard = setItemPlanBox(card.cRec, nextCardBox);
              const existingCardLbls = Array.isArray(updatedCard.labelTextIds)
                ? updatedCard.labelTextIds.filter((v): v is string => typeof v === 'string')
                : Array.isArray(updatedCard.label_text_ids)
                  ? updatedCard.label_text_ids.filter((v): v is string => typeof v === 'string')
                  : [];
              if (existingCardLbls.length === 0) {
                const nonBadgeIds = colOcrLists[k]
                  .filter((o) => o.id.trim().toUpperCase() !== badgeEntry.ocr.id.trim().toUpperCase())
                  .map((o) => o.id);
                if (nonBadgeIds.length > 0) {
                  updatedCard.labelTextIds = nonBadgeIds;
                  delete updatedCard.label_text_ids;
                }
              }
              nextContainers[card.idx] = updatedCard;

              // Auto-link parentId on the matched badge so card + badge + texts share one vlm_grp_*!
              const bObj = nextContainers[badgeEntry.badge.idx] as Record<string, unknown>;
              if (bObj && !bObj.parentId && !bObj.parent_id) {
                bObj.parentId = card.id;
              }
            }
          }

          mixedObj.nativeContainers = nextContainers;
          for (const idx of matchedBadgeIdxSet) repairedContIndices.add(idx);
          for (const idx of usedCardIdx) repairedContIndices.add(idx);
          mixedRepaired = true;
          mixedScaleY = 720 / 1000;
          if (bestMode.sx !== 1) mixedScaleX = bestMode.sx;
          mixedReasons.push(
            `mixed-cluster ${bestMatches.length} badges + ${pairedCols.length} cards (sx=${bestMode.sx.toFixed(2)}, sy=0.72)`,
          );
        }
      }
    }

    // (b2) Single small textless decorative shape (w<=48 && h<=48) 0..1000 X-drift repair when raw X collides with OCR text
    const activeConts = Array.isArray(mixedObj.nativeContainers) ? mixedObj.nativeContainers : [];
    if (activeConts.length >= 1 && ocrBoxes.length >= 1) {
      const parsedShapes = activeConts.map((item, idx) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const cRec = item as Record<string, unknown>;
        const box = extractItemBox(cRec);
        if (!box) return null;
        const kind = typeof cRec.kind === 'string' ? cRec.kind.trim().toLowerCase() : 'card';
        const fillAlphaRaw = cRec.fillAlpha ?? cRec.fill_alpha;
        const fillAlpha = typeof fillAlphaRaw === 'number' && Number.isFinite(fillAlphaRaw) ? fillAlphaRaw : 1;
        const zRaw = cRec.zLayer ?? cRec.z_layer;
        const zLayer = typeof zRaw === 'number' && Number.isFinite(zRaw) ? zRaw : 2;
        const borderW = Number(cRec.borderWidthPx ?? cRec.border_width_px ?? 0);
        const hasVisibleStroke =
          (typeof cRec.borderHex === 'string' || typeof cRec.border_hex === 'string') &&
          Number.isFinite(borderW) &&
          borderW > 0;
        const rawLbls = Array.isArray(cRec.labelTextIds)
          ? cRec.labelTextIds
          : Array.isArray(cRec.label_text_ids)
            ? cRec.label_text_ids
            : [];
        const hasLabelIds = rawLbls.some((v) => typeof v === 'string' && v.trim().length > 0);
        const id = typeof cRec.id === 'string' && cRec.id.trim() ? cRec.id.trim() : `c_${idx}`;
        const parentId =
          typeof cRec.parentId === 'string' && cRec.parentId.trim()
            ? cRec.parentId.trim()
            : typeof cRec.parent_id === 'string' && cRec.parent_id.trim()
              ? cRec.parent_id.trim()
              : undefined;
        return { idx, cRec, box, kind, fillAlpha, zLayer, hasVisibleStroke, hasLabelIds, id, parentId };
      });
      const nextContainers = [...activeConts];
      let anySmallShapeFixed = false;
      for (const pc of parsedShapes) {
        if (!pc || repairedContIndices.has(pc.idx) || NON_BOX_KINDS.has(pc.kind)) continue;
        if (pc.hasLabelIds || pc.zLayer <= 1 || (pc.fillAlpha < 0.45 && !pc.hasVisibleStroke)) continue;
        if (pc.box.w < 8 || pc.box.h < 8 || pc.box.w > 48 || pc.box.h > 48 || pc.box.x < 40) continue;
        if (ocrBoxes.some((t) => boxContainFracPlanner(t, pc.box) >= 0.65 && t.w <= pc.box.w + 8 && t.h <= pc.box.h + 8)) {
          continue;
        }
        const pcArea = Math.max(1, pc.box.w * pc.box.h);
        const collidingOcrs = ocrBoxes.filter((t) => {
          if (boxInterAreaPlanner(pc.box, t) < pcArea * 0.15) return false;
          if (t.w < Math.max(pc.box.w * 1.5, 52)) return false;
          const vOv = Math.min(pc.box.y + pc.box.h, t.y + t.h) - Math.max(pc.box.y, t.y);
          return vOv >= Math.min(pc.box.h, t.h) * 0.35;
        });
        if (collidingOcrs.length === 0) continue;

        let parentCont = pc.parentId
          ? parsedShapes.find((p) => p && p.idx !== pc.idx && !NON_BOX_KINDS.has(p.kind) && p.id === pc.parentId) || null
          : null;
        if (!parentCont) {
          let bestArea = Infinity;
          for (const p of parsedShapes) {
            if (!p || p.idx === pc.idx || NON_BOX_KINDS.has(p.kind)) continue;
            if (p.box.w < pc.box.w * 2.2 || p.box.h > 116 || p.box.h < pc.box.h - 4) continue;
            if (boxContainFracPlanner(pc.box, p.box) < 0.65) continue;
            if (!collidingOcrs.some((t) => boxContainFracPlanner(t, p.box) >= 0.55)) continue;
            const area = p.box.w * p.box.h;
            if (area < bestArea) {
              bestArea = area;
              parentCont = p;
            }
          }
        }
        const isHorizontalPillParent = Boolean(
          parentCont && parentCont.box.h <= 116 && parentCont.box.w >= pc.box.w * 2.2,
        );

        const x128 = Math.round(pc.box.x * (1280 / 1000));
        const w128 = Math.max(pc.box.w, Math.round(pc.box.w * (1280 / 1000)));
        const preserveSquareW =
          pc.kind === 'circle' || (isHorizontalPillParent && Math.abs(pc.box.w - pc.box.h) <= 3 && pc.box.w >= 24);
        const candWidths = preserveSquareW ? [pc.box.w] : w128 !== pc.box.w ? [w128, pc.box.w] : [pc.box.w];

        let chosenBox: RawNumBox | null = null;
        let pillNewRight: number | null = null;
        for (const candW of candWidths) {
          let candX = x128;
          let neededPillRight: number | null = null;
          if (isHorizontalPillParent && parentCont) {
            const curPillRight = parentCont.box.x + parentCont.box.w;
            if (x128 > curPillRight + Math.max(48, candW + 16)) continue;
            const parentOcrs = ocrBoxes.filter((t) => boxContainFracPlanner(t, parentCont!.box) >= 0.55);
            const maxParentOcrRight = Math.max(
              ...collidingOcrs.map((t) => t.x + t.w),
              ...parentOcrs.map((t) => t.x + t.w),
            );
            if (x128 < maxParentOcrRight - 4) continue;
            const rightInset = Math.max(3, Math.min(10, Math.round((parentCont.box.h - pc.box.h) * 0.5)));
            if (candX + candW + rightInset <= curPillRight && candX >= maxParentOcrRight) {
              // Fits cleanly inside parent pill right flank as-is
            } else if (curPillRight - rightInset - candW >= maxParentOcrRight + 4) {
              candX = curPillRight - rightInset - candW;
            } else {
              candX = Math.max(x128, Math.round(maxParentOcrRight + 4));
              neededPillRight = candX + candW + rightInset;
              if (neededPillRight > 1272) continue;
              const extBox: RawNumBox = {
                x: curPillRight,
                y: parentCont.box.y,
                w: Math.max(1, neededPillRight - curPillRight),
                h: parentCont.box.h,
              };
              const parentOcrIds = new Set([...parentOcrs, ...collidingOcrs].map((t) => t.id));
              if (ocrBoxes.some((t) => !parentOcrIds.has(t.id) && boxInterAreaPlanner(extBox, t) > 0)) continue;
            }
          } else if (parentCont) {
            if (candX + candW > parentCont.box.x + parentCont.box.w + 8) continue;
          }

          if (candX < 0 || candX + candW > 1276) continue;
          const testBox: RawNumBox = { x: candX, y: pc.box.y, w: candW, h: pc.box.h };
          if (ocrBoxes.some((t) => boxInterAreaPlanner(testBox, t) > 0)) continue;
          chosenBox = testBox;
          pillNewRight = neededPillRight;
          break;
        }

        if (!chosenBox) continue;
        const origX = pc.box.x;
        const origW = pc.box.w;
        nextContainers[pc.idx] = setItemPlanBox(pc.cRec, chosenBox);
        pc.box = chosenBox;
        if (pillNewRight !== null && parentCont) {
          const nextParentBox: RawNumBox = {
            x: parentCont.box.x,
            y: parentCont.box.y,
            w: Math.max(parentCont.box.w, pillNewRight - parentCont.box.x),
            h: parentCont.box.h,
          };
          nextContainers[parentCont.idx] = setItemPlanBox(parentCont.cRec, nextParentBox);
          parentCont.box = nextParentBox;
        }
        anySmallShapeFixed = true;
        mixedRepaired = true;
        mixedScaleX = 1280 / 1000;
        mixedReasons.push(`small-shape[${pc.id}] x*1.28 (${origX}->${chosenBox.x}, w=${origW}->${chosenBox.w})`);
      }
      if (anySmallShapeFixed) {
        mixedObj.nativeContainers = nextContainers;
      }
    }

    // (c) Per-line 0..1000 Y-scale drift repair: NON_BOX_KINDS skips lines in (b), so lines emitted on
    //     a 0..1000 Y grid (720 < y <= 1005, e.g. y=920 -> 662) would otherwise clamp blindly to y=719!
    if (Array.isArray(mixedObj.nativeContainers) && mixedObj.nativeContainers.length > 0) {
      let lineFixedCount = 0;
      const nextContainers = mixedObj.nativeContainers.map((item) => {
        if (!isLineContainerItem(item)) return item;
        const cRec = item as Record<string, unknown>;
        const cb = extractItemBox(cRec);
        if (!cb || !(cb.y > 720 && cb.y <= 1005)) return item;
        const nextY = Math.max(0, Math.min(719, Math.round(cb.y * (720 / 1000))));
        const isVerticalLine = cb.h > cb.w && cb.y + cb.h > 725;
        const rawNextH = isVerticalLine ? Math.max(1, Math.round(cb.h * (720 / 1000))) : cb.h;
        const nextH = Math.max(1, Math.min(720 - nextY, rawNextH));
        lineFixedCount++;
        return setItemPlanBox(cRec, { x: cb.x, y: nextY, w: cb.w, h: nextH });
      });
      if (lineFixedCount > 0) {
        mixedObj.nativeContainers = nextContainers;
        mixedRepaired = true;
        mixedScaleY = 720 / 1000;
        mixedReasons.push(`drifted-lines=${lineFixedCount} (y*0.72)`);
      }
    }

    if (mixedRepaired) {
      const reason = `mixed-scale: ${mixedReasons.join('; ')}`;
      console.warn(`[visual-planner:coord-drift] repaired ${reason}`);
      return { payload: mixedObj, repaired: true, scaleX: mixedScaleX, scaleY: mixedScaleY, reason };
    }
    return { payload: normalizedPayload, repaired: false, scaleX: 1, scaleY: 1 };
  }

  const rescaleBoxObj = (raw: unknown): unknown => {
    const b = parseRawPlanBox(raw);
    if (!b || !raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const scaled = scaleRawBox(b, scaleX, scaleY);
    return {
      ...(raw as Record<string, unknown>),
      x: scaled.x,
      y: scaled.y,
      w: scaled.w,
      h: scaled.h,
    };
  };

  const rescaleItemWithApproxBox = (item: unknown): unknown => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const obj = { ...(item as Record<string, unknown>) };
    if (obj.approxBox !== undefined) obj.approxBox = rescaleBoxObj(obj.approxBox);
    else if (obj.approx_box !== undefined) obj.approx_box = rescaleBoxObj(obj.approx_box);
    else if (obj.box !== undefined) obj.box = rescaleBoxObj(obj.box);
    if (Array.isArray(obj.repeatedInstances)) {
      obj.repeatedInstances = obj.repeatedInstances.map(rescaleBoxObj);
    } else if (Array.isArray(obj.repeated_instances)) {
      obj.repeated_instances = obj.repeated_instances.map(rescaleBoxObj);
    }
    return obj;
  };

  const repairedObj: Record<string, unknown> = { ...rec };
  if (Array.isArray(repairedObj.nativeContainers)) {
    repairedObj.nativeContainers = repairedObj.nativeContainers.map(rescaleItemWithApproxBox);
  }
  if (Array.isArray(repairedObj.nativeVectors)) {
    repairedObj.nativeVectors = repairedObj.nativeVectors.map(rescaleItemWithApproxBox);
  }
  if (Array.isArray(repairedObj.nativeCharts)) {
    repairedObj.nativeCharts = repairedObj.nativeCharts.map(rescaleItemWithApproxBox);
  }
  if (Array.isArray(repairedObj.nativeTables)) {
    repairedObj.nativeTables = repairedObj.nativeTables.map(rescaleItemWithApproxBox);
  }
  if (Array.isArray(repairedObj.foregroundAssets)) {
    repairedObj.foregroundAssets = repairedObj.foregroundAssets.map(rescaleItemWithApproxBox);
  }
  if (Array.isArray(repairedObj.scrimZones)) {
    repairedObj.scrimZones = repairedObj.scrimZones.map((sz) => {
      if (!sz || typeof sz !== 'object' || Array.isArray(sz)) return sz;
      const sRec = { ...(sz as Record<string, unknown>) };
      if (sRec.box !== undefined) sRec.box = rescaleBoxObj(sRec.box);
      else if (sRec.approxBox !== undefined) sRec.approxBox = rescaleBoxObj(sRec.approxBox);
      else if (sRec.approx_box !== undefined) sRec.approx_box = rescaleBoxObj(sRec.approx_box);
      return sRec;
    });
  }
  if (backdropObj) {
    const nextBp: Record<string, unknown> = { ...backdropObj };
    if (nextBp.innerBoardBox !== undefined) nextBp.innerBoardBox = rescaleBoxObj(nextBp.innerBoardBox);
    if (nextBp.topPlaqueBox !== undefined) nextBp.topPlaqueBox = rescaleBoxObj(nextBp.topPlaqueBox);
    repairedObj.backdropPlan = nextBp;
  }

  const reason = reasons.join('; ');
  console.warn(
    `[visual-planner:coord-drift] repaired pre-clamp 0..1000 VLM coordinate drift (scaleX=${scaleX.toFixed(3)}, scaleY=${scaleY.toFixed(3)}; ${reason})`,
  );
  return { payload: repairedObj, repaired: true, scaleX, scaleY, reason };
}

function summarizeFirstDroppedItemIssue(rawItems: unknown[], itemSchema: z.ZodTypeAny): string {
  for (let i = 0; i < rawItems.length; i++) {
    const res = itemSchema.safeParse(rawItems[i]);
    if (!res.success) {
      const firstIssue = res.error.issues[0];
      const fieldPath = firstIssue?.path?.join('.') || '(item)';
      return `[${i}].${fieldPath}: ${firstIssue?.message || 'invalid'}`;
    }
  }
  return 'invalid item';
}

export function parseNormalizedSlidePlanResponse(
  raw: string,
  rawPerception?: (Pick<RawSlidePerceptionResult, 'ocrBoxes' | 'layoutRegions'> &
    Partial<Pick<RawSlidePerceptionResult, 'canvasPalette' | 'dominantBgHex'>>) | null,
): {
  plan: VisualSlidePlan | null;
  observedKeys: string;
  failureReason?: string;
} {
  let extracted: unknown;
  try {
    extracted = extractJsonFromText<unknown>(raw);
  } catch (err) {
    return {
      plan: null,
      observedKeys: 'non-json',
      failureReason: err instanceof Error ? err.message : 'invalid JSON',
    };
  }
  const observedKeys = describeObservedTopKeys(extracted);
  const normalized = unwrapAndNormalizeSlidePlanPayload(extracted);
  if (!hasSlidePlanSignalKeys(normalized)) {
    return {
      plan: null,
      observedKeys,
      failureReason: `missing valid VisualSlidePlan fields (off-schema JSON rejected, keys=[${observedKeys}])`,
    };
  }
  // Run Pre-Clamp 0..1000 Normalized Coordinate Drift Guard BEFORE VisualSlidePlanSchema.safeParse()
  // so BoxSchema never silently clamps y > 716 before systematic rescaling!
  const coordFixed = repairSlidePlanNormalizedCoordDrift(normalized, rawPerception);
  const parsed = VisualSlidePlanSchema.safeParse(coordFixed.payload);
  if (!parsed.success) {
    const issueDetails = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    return {
      plan: null,
      observedKeys,
      failureReason: `schema validation failed: ${issueDetails} (keys=[${observedKeys}])`,
    };
  }

  // Anti-Silent-Drop Diagnostics: detect malformed items silently dropped from core structural arrays
  // so the 1x temperature=0 retry repairs them instead of silently vanishing charts/tables/containers/assets!
  const srcRec = coordFixed.payload as Record<string, unknown>;
  const arrayAudits: Array<{
    name: 'nativeCharts' | 'nativeTables' | 'nativeContainers' | 'foregroundAssets' | 'scrimZones';
    rawArr: unknown[];
    parsedLen: number;
    itemSchema: z.ZodTypeAny;
  }> = [
    {
      name: 'nativeCharts',
      rawArr: Array.isArray(srcRec.nativeCharts) ? srcRec.nativeCharts : [],
      parsedLen: parsed.data.nativeCharts?.length ?? 0,
      itemSchema: PlannedNativeChartSchema,
    },
    {
      name: 'nativeTables',
      rawArr: Array.isArray(srcRec.nativeTables) ? srcRec.nativeTables : [],
      parsedLen: parsed.data.nativeTables?.length ?? 0,
      itemSchema: PlannedNativeTableSchema,
    },
    {
      name: 'nativeContainers',
      rawArr: Array.isArray(srcRec.nativeContainers) ? srcRec.nativeContainers : [],
      parsedLen: parsed.data.nativeContainers?.length ?? 0,
      itemSchema: PlannedNativeContainerSchema,
    },
    {
      name: 'foregroundAssets',
      rawArr: Array.isArray(srcRec.foregroundAssets) ? srcRec.foregroundAssets : [],
      parsedLen: parsed.data.foregroundAssets.length,
      itemSchema: PlannedForegroundAssetSchema,
    },
    {
      name: 'scrimZones',
      rawArr: Array.isArray(srcRec.scrimZones) ? srcRec.scrimZones : [],
      parsedLen: parsed.data.scrimZones?.length ?? 0,
      itemSchema: PlannedScrimZoneSchema,
    },
  ];

  let totalRaw = 0;
  let totalDropped = 0;
  const dropSummaries: string[] = [];
  let fatalChartOrTableDrop = false;
  for (const audit of arrayAudits) {
    const rawLen = audit.rawArr.length;
    if (rawLen === 0) continue;
    totalRaw += rawLen;
    const dropped = Math.max(0, rawLen - audit.parsedLen);
    if (dropped > 0) {
      totalDropped += dropped;
      const issue = summarizeFirstDroppedItemIssue(audit.rawArr, audit.itemSchema);
      dropSummaries.push(`${audit.name} dropped ${dropped}/${rawLen} (${issue})`);
      if (
        (audit.name === 'nativeCharts' || audit.name === 'nativeTables') &&
        (audit.parsedLen === 0 || dropped / rawLen > 0.5)
      ) {
        fatalChartOrTableDrop = true;
      }
    }
  }
  if (dropSummaries.length > 0) {
    const summaryStr = dropSummaries.join('; ');
    console.warn(`[visual-planner:anti-silent-drop] ${summaryStr}`);
    if (fatalChartOrTableDrop || (totalRaw > 0 && totalDropped / totalRaw > 0.5)) {
      return {
        plan: null,
        observedKeys,
        failureReason: `structural array items dropped during validation: ${summaryStr} (keys=[${observedKeys}])`,
      };
    }
  }

  return { plan: parsed.data, observedKeys };
}

/**
 * Resolves SoM tags (`T#`/`B#`/`P#`) inside a parsed `VisualSlidePlan` into concrete blueprint IDs,
 * enforces `candidateDispositions` (including `keep-web-photo`, `keep-i2i-asset`, `keep-native-card`,
 * `convert-to-table`/`convert-to-chart`, `veto-noise`, and `B#` photo promotions without duplicates
 * or sticky drops), and safely infers `zero-i2i-native` ONLY after dispositions settle and no unvetoed
 * visual panels remain.
 */
export function resolveVisualSlidePlanTags(params: {
  plan: VisualSlidePlan;
  textIndex: Array<{ tag: string; id: string; text: string; x: number; y: number; w: number; h: number }>;
  boxIndex: Array<{ tag: string; id: string; x: number; y: number; w: number; h: number; fillHex?: string }>;
  panelIndex: Array<{ tag: string; id: string; kind: string; x: number; y: number; w: number; h: number }>;
  slideTitle?: string;
  deckTitle?: string;
  deckPlan?: DeckVisualPlan | null;
}): VisualSlidePlan {
  const { plan, textIndex, boxIndex, panelIndex } = params;

  const textTagToId = new Map<string, string>();
  for (const ti of textIndex) {
    textTagToId.set(ti.tag.toUpperCase(), ti.id);
    textTagToId.set(ti.id.toUpperCase(), ti.id);
  }
  const boxTagToId = new Map<string, string>();
  for (const bi of boxIndex) {
    boxTagToId.set(bi.tag.toUpperCase(), bi.id);
    boxTagToId.set(bi.id.toUpperCase(), bi.id);
  }
  const panelTagToId = new Map<string, string>();
  for (const pi of panelIndex) {
    panelTagToId.set(pi.tag.toUpperCase(), pi.id);
    panelTagToId.set(pi.id.toUpperCase(), pi.id);
  }

  // Resolve T# -> exact OCR anchor textId ("TXT_1")
  for (const adj of plan.typographyAdjustments) {
    if (!adj.textId && adj.textTag) {
      const mapped = textTagToId.get(adj.textTag.trim().toUpperCase());
      if (mapped) adj.textId = mapped;
    }
  }
  if (plan.dropTextTags && plan.dropTextTags.length > 0) {
    const resolvedDrops = new Set<string>(plan.dropTextIds || []);
    for (const dt of plan.dropTextTags) {
      const mapped = textTagToId.get(dt.trim().toUpperCase());
      if (mapped) resolvedDrops.add(mapped);
    }
    if (resolvedDrops.size > 0) {
      plan.dropTextIds = Array.from(resolvedDrops);
    }
  }
  if (plan.textBindings) {
    const resolvedBindings: Record<string, string | PlannedTextBinding> = {};
    for (const [k, v] of Object.entries(plan.textBindings)) {
      const mapped = textTagToId.get(k.trim().toUpperCase()) || k.trim();
      resolvedBindings[mapped] = v;
    }
    plan.textBindings = resolvedBindings;
  }

  // Resolve B# -> exact CV cardBox ID ("BOX_1")
  if (plan.dropBoxTags && plan.dropBoxTags.length > 0) {
    const resolvedBoxDrops = new Set<string>(plan.dropBoxIds || []);
    for (const db of plan.dropBoxTags) {
      const mapped = boxTagToId.get(db.trim().toUpperCase());
      if (mapped) resolvedBoxDrops.add(mapped);
    }
    if (resolvedBoxDrops.size > 0) {
      plan.dropBoxIds = Array.from(resolvedBoxDrops);
    }
  }
  if (plan.stylePatches) {
    for (const sp of plan.stylePatches) {
      if (!sp.id && sp.boxTag) {
        const mapped = boxTagToId.get(sp.boxTag.trim().toUpperCase());
        if (mapped) sp.id = mapped;
      }
    }
  }

  // Resolve P# -> exact CV visualPanel ID
  if (plan.dropPanelTags && plan.dropPanelTags.length > 0) {
    const resolvedPanelDrops = new Set<string>(plan.dropPanelIds || []);
    for (const dp of plan.dropPanelTags) {
      const mapped = panelTagToId.get(dp.trim().toUpperCase());
      if (mapped) resolvedPanelDrops.add(mapped);
    }
    if (resolvedPanelDrops.size > 0) {
      plan.dropPanelIds = Array.from(resolvedPanelDrops);
    }
  }
  for (const fa of plan.foregroundAssets) {
    if (!fa.panelId && fa.panelTag) {
      const mapped = panelTagToId.get(fa.panelTag.trim().toUpperCase());
      if (mapped) fa.panelId = mapped;
    }
  }
  if (plan.imageQueries) {
    const resolvedQueries: Record<string, string> = {};
    for (const [k, v] of Object.entries(plan.imageQueries)) {
      if (typeof v !== 'string' || !v.trim()) continue;
      const mapped = panelTagToId.get(k.trim().toUpperCase()) || boxTagToId.get(k.trim().toUpperCase()) || k.trim();
      resolvedQueries[mapped] = v.trim();
    }
    plan.imageQueries = resolvedQueries;
  }

  // Resolve candidateDispositions (P#/B# -> concrete IDs), propagate vetoes cleanly (no sticky drops!),
  // deduplicate overlapping foregroundAssets, and honor B# -> photo/asset promotions.
  if (plan.candidateDispositions && plan.candidateDispositions.length > 0) {
    const resolvedPanelDrops = new Set<string>(plan.dropPanelIds || []);
    const resolvedBoxDrops = new Set<string>(plan.dropBoxIds || []);
    const existingAssetPanelIds = new Set<string>(
      plan.foregroundAssets.map((a) => a.panelId).filter((id): id is string => Boolean(id)),
    );
    const nativeTableBoxes = [
      ...(plan.nativeTables || []).map((t) => t.approxBox),
      ...plan.nativeVectors.filter((v) => v.kind === 'grid').map((v) => v.approxBox),
    ];
    const nativeChartBoxes = (plan.nativeCharts || []).map((c) => c.approxBox);

    for (const disp of plan.candidateDispositions) {
      const tagU = disp.tag.trim().toUpperCase();
      const mappedPanel = panelTagToId.get(tagU);
      const mappedBox = boxTagToId.get(tagU);
      if (!disp.id) {
        disp.id = mappedPanel || mappedBox || disp.tag.trim();
      }
      if (disp.action === 'veto-noise') {
        if (mappedPanel) resolvedPanelDrops.add(mappedPanel);
        if (mappedBox) resolvedBoxDrops.add(mappedBox);
      } else if (disp.action === 'convert-to-table' || disp.action === 'convert-to-chart') {
        if (mappedBox) resolvedBoxDrops.add(mappedBox);
        if (mappedPanel) {
          const pInfo = panelIndex.find((pi) => pi.id === mappedPanel);
          const targetBoxes = disp.action === 'convert-to-table' ? nativeTableBoxes : nativeChartBoxes;
          const hasReplacement =
            !pInfo || targetBoxes.some((tb) => boxIouPlanner(pInfo, tb) >= 0.2);
          if (hasReplacement) {
            resolvedPanelDrops.add(mappedPanel);
          }
        }
      } else if (disp.action === 'keep-native-card') {
        if (mappedBox) resolvedBoxDrops.delete(mappedBox);
      } else if (disp.action === 'keep-web-photo' || disp.action === 'keep-i2i-asset') {
        if (mappedPanel) {
          resolvedPanelDrops.delete(mappedPanel);
          const pInfo = panelIndex.find((pi) => pi.id === mappedPanel);
          if (pInfo && !existingAssetPanelIds.has(mappedPanel)) {
            const overlappingExisting = plan.foregroundAssets.find(
              (a) => boxIouPlanner(a.approxBox, pInfo) >= 0.35,
            );
            if (overlappingExisting) {
              if (!overlappingExisting.panelId) overlappingExisting.panelId = mappedPanel;
              if (!overlappingExisting.panelTag) overlappingExisting.panelTag = pInfo.tag;
              existingAssetPanelIds.add(mappedPanel);
            } else {
              const qHint =
                plan.imageQueries?.[mappedPanel] ||
                params.slideTitle ||
                params.deckTitle ||
                'editorial photograph';
              plan.foregroundAssets.push({
                id: `asset_${mappedPanel}`,
                description: disp.reason || qHint,
                kind: disp.action === 'keep-web-photo' ? 'real-photo' : 'scene-panel',
                source: disp.action === 'keep-web-photo' ? 'web-photo' : 'i2i-sheet',
                approxBox: { x: pInfo.x, y: pInfo.y, w: pInfo.w, h: pInfo.h },
                panelTag: pInfo.tag,
                panelId: mappedPanel,
                ...(disp.action === 'keep-web-photo' ? { webQuery: qHint } : {}),
              });
              existingAssetPanelIds.add(mappedPanel);
            }
          }
        } else if (mappedBox) {
          // CV misclassified a photo/illustration as a box B# -> drop fake box & materialize asset!
          resolvedBoxDrops.add(mappedBox);
          const bInfo = boxIndex.find((bi) => bi.id === mappedBox);
          if (bInfo && !plan.foregroundAssets.some((a) => boxIouPlanner(a.approxBox, bInfo) >= 0.35)) {
            const qHint =
              plan.imageQueries?.[mappedBox] ||
              params.slideTitle ||
              params.deckTitle ||
              'editorial photograph';
            plan.foregroundAssets.push({
              id: `asset_${mappedBox}`,
              description: disp.reason || qHint,
              kind: disp.action === 'keep-web-photo' ? 'real-photo' : 'scene-panel',
              source: disp.action === 'keep-web-photo' ? 'web-photo' : 'i2i-sheet',
              approxBox: { x: bInfo.x, y: bInfo.y, w: bInfo.w, h: bInfo.h },
              ...(disp.action === 'keep-web-photo' ? { webQuery: qHint } : {}),
            });
          }
        }
      }
    }
    plan.dropPanelIds = resolvedPanelDrops.size > 0 ? Array.from(resolvedPanelDrops) : undefined;
    plan.dropBoxIds = resolvedBoxDrops.size > 0 ? Array.from(resolvedBoxDrops) : undefined;
  }

  // Deterministically prune any foregroundAsset contained >= 65% inside a nativeTable so inset photos never bury <a:tbl> cells
  if (plan.nativeTables && plan.nativeTables.length > 0 && plan.foregroundAssets.length > 0) {
    const validTableBoxes = plan.nativeTables
      .filter((t) => Array.isArray(t.rows) && t.rows.length > 0)
      .map((t) => t.approxBox);
    if (validTableBoxes.length > 0) {
      plan.foregroundAssets = plan.foregroundAssets.filter(
        (fa) => !isBoxContainedInNativeTables(fa.approxBox, validTableBoxes, 0.65),
      );
    }
  }

  // Resolve textDirectives & nativeContainers T# references cleanly
  if (plan.textDirectives) {
    if (plan.textDirectives.mergeGroups && plan.textDirectives.mergeGroups.length > 0) {
      for (const mg of plan.textDirectives.mergeGroups) {
        mg.ids = mg.ids.map((rawId) => textTagToId.get(rawId.trim().toUpperCase()) || rawId.trim());
      }
    }
    if (plan.textDirectives.dropIds && plan.textDirectives.dropIds.length > 0) {
      const mergedDrops = new Set<string>(plan.dropTextIds || []);
      plan.textDirectives.dropIds = plan.textDirectives.dropIds.map((rawId) => {
        const mapped = textTagToId.get(rawId.trim().toUpperCase()) || rawId.trim();
        mergedDrops.add(mapped);
        return mapped;
      });
      if (mergedDrops.size > 0) {
        plan.dropTextIds = Array.from(mergedDrops);
      }
    }
  }
  if (plan.nativeContainers && plan.nativeContainers.length > 0) {
    for (const nc of plan.nativeContainers) {
      if (nc.labelTextIds && nc.labelTextIds.length > 0) {
        nc.labelTextIds = nc.labelTextIds.map((rawId) => textTagToId.get(rawId.trim().toUpperCase()) || rawId.trim());
      }
    }
  }

  // Resolve siblingGroups textTags (T#) -> exact OCR anchor textIds ("TXT_1")
  if (plan.siblingGroups && plan.siblingGroups.length > 0) {
    for (const sg of plan.siblingGroups) {
      const ids = new Set<string>(sg.textIds || []);
      for (const tag of sg.textTags || []) {
        const mapped = textTagToId.get(tag.trim().toUpperCase());
        if (mapped) ids.add(mapped);
      }
      if (ids.size > 0) {
        sg.textIds = Array.from(ids);
      }
    }
  }

  // Enforce style-aware web search firewall AFTER candidateDispositions materialize any kept photos
  if (params.deckPlan?.allowWebSearchDefault === false) {
    plan.allowWebSearchForSlide = false;
  } else if (plan.visualStyle === 'game-ui-textured' || plan.visualStyle === 'stylized-illustration') {
    const hasExplicitRealPhoto = plan.foregroundAssets.some(
      (a) => a.kind === 'real-photo' && a.source === 'web-photo',
    );
    if (!hasExplicitRealPhoto) {
      plan.allowWebSearchForSlide = false;
    }
  }

  // Auto-infer zero-i2i-native ONLY AFTER dispositions settle AND when NO unvetoed visual panels exist!
  const finalDropPanelSet = new Set(plan.dropPanelIds || []);
  const hasUnvetoedVisualPanels = panelIndex.some((pi) => !finalDropPanelSet.has(pi.id));
  if (
    !plan.assetStrategy &&
    plan.visualStyle === 'corporate-clean' &&
    (plan.backdropPlan.mode === 'solid' || plan.backdropPlan.mode === 'native-frame') &&
    !hasUnvetoedVisualPanels &&
    plan.foregroundAssets.every((a) => a.source === 'svg-icon')
  ) {
    plan.assetStrategy = 'zero-i2i-native';
  }

  return plan;
}

/**
 * VLM-First Authoritative Per-Slide Semantic Planner (Raw Perception -> VisualSlidePlan).
 * Feeds BOTH the clean original slide image AND the lossless `T1..Tn / R1..Rm` SoM overlay
 * generated by `extractRawPerceptionViaPython` so the VLM acts as the sole semantic brain:
 *  - Decides `textDirectives` (which T# spans merge into one paragraph/title, which photo-signboard T#s drop,
 *    and authoritative font family style / weight / outline stroke)
 *  - Declares ALL `nativeContainers` (cards, banners, step chevrons, pills, lines, dashed-lines, frame-boards)
 *    for 1-pixel Sobel caliper snapping via `measureVlmRoisViaPython`
 *  - Routes `foregroundAssets` across native `<svg>` (`svg-icon`), batched I2I sprites (`i2i-sheet`),
 *    and VLM-curated real photography (`web-photo`).
 */
export async function planSlideFromRawPerceptionViaVlm(params: {
  referenceImageDataUrl: string;
  rawPerception: RawSlidePerceptionResult;
  slideIndex: number;
  totalSlides: number;
  deckTitle?: string;
  slideTitle?: string;
  slideRole?: DeckSlideRole;
  slideSpec?: Partial<SlideSpec>;
  deckPlan?: DeckVisualPlan | null;
  deckDesignMemory?: DeckDesignMemory | null;
  groundTruthCopy?: Record<string, unknown>;
  enableWebSearch?: boolean;
  aiConfig: AiProviderConfig;
  onError?: (reason: string) => void;
}): Promise<VisualSlidePlan | null> {
  if (!hasVisionApiKey(params.aiConfig) || !isRasterUrl(params.referenceImageDataUrl)) {
    return null;
  }

  const { rawPerception } = params;
  const MAX_OCR_BOXES = 120;
  const MAX_LAYOUT_REGIONS = 40;
  const compactTexts = rawPerception.ocrBoxes.slice(0, MAX_OCR_BOXES).map((t) => ({
    id: t.id,
    text: t.text,
    x: Math.round(t.x),
    y: Math.round(t.y),
    w: Math.round(t.w),
    h: Math.round(t.h),
    fs: Math.round(t.fontSizePx),
    ink: t.inkHex,
    bg: t.localBgHex,
    ...(typeof t.strokeRatio === 'number' && Number.isFinite(t.strokeRatio)
      ? { sr: Number(t.strokeRatio.toFixed(2)) }
      : {}),
    ...(typeof t.score === 'number' && Number.isFinite(t.score) && t.score < 0.88
      ? { sc: Number(t.score.toFixed(2)) }
      : {}),
    ...(t.textStroke
      ? { stroke: { colorHex: t.textStroke.colorHex, widthPx: Number(t.textStroke.widthPx.toFixed(1)) } }
      : {}),
    ...(t.isVertical ? { vertical: true } : {}),
  }));
  const compactRegions = rawPerception.layoutRegions.slice(0, MAX_LAYOUT_REGIONS).map((r) => ({
    id: r.id,
    label: r.label,
    score: Number(r.score.toFixed(2)),
    x: Math.round(r.x),
    y: Math.round(r.y),
    w: Math.round(r.w),
    h: Math.round(r.h),
    ...(typeof r.readingOrder === 'number' ? { ro: r.readingOrder } : {}),
    ...(typeof r.maskFillRatio === 'number' ? { mfr: Number(r.maskFillRatio.toFixed(2)) } : {}),
  }));
  const compactSoftHeroes = (rawPerception.softHeroCandidates || []).slice(0, 12).map((s, idx) => ({
    id: s.id || `S${idx + 1}`,
    ...(s.label ? { label: s.label } : {}),
    ...(typeof s.score === 'number' ? { score: Number(s.score.toFixed(2)) } : {}),
    x: Math.round(s.x),
    y: Math.round(s.y),
    w: Math.round(s.w),
    h: Math.round(s.h),
  }));
  const ocrCapNote =
    rawPerception.ocrBoxes.length > MAX_OCR_BOXES
      ? ` (truncated ${MAX_OCR_BOXES}/${rawPerception.ocrBoxes.length})`
      : '';
  const softHeroLine =
    compactSoftHeroes.length > 0
      ? `\nSoft Hero/Portrait Candidates (S1..Sk, dashed amber in SoM): ${JSON.stringify(compactSoftHeroes)}`
      : '';

  const deckHint = params.deckPlan
    ? `Deck strategy: ${JSON.stringify({
        visualStyle: params.deckPlan.visualStyle,
        allowWebSearchDefault: params.deckPlan.allowWebSearchDefault,
        slideRole: params.slideRole || params.deckPlan.slideRoles?.[params.slideIndex] || 'auto',
        interiorCanvasPolarity: params.deckPlan.interiorCanvasPolarity,
        interiorBackgroundHex: params.deckPlan.interiorBackgroundHex,
        ...(params.deckPlan.sharedInteriorCanvasHex ? { sharedInteriorCanvasHex: params.deckPlan.sharedInteriorCanvasHex } : {}),
        ...(params.deckPlan.allowDistinctCoverCanvas !== undefined ? { allowDistinctCoverCanvas: params.deckPlan.allowDistinctCoverCanvas } : {}),
        sharedFrameSlides: params.deckPlan.sharedTexturedFrameSlideIndices,
        ...(params.deckPlan.typographySystem ? { typographySystem: params.deckPlan.typographySystem } : {}),
        ...(params.deckPlan.headerStyleHint ? { headerStyleHint: params.deckPlan.headerStyleHint } : {}),
        ...(params.deckPlan.footerStyleHint ? { footerStyleHint: params.deckPlan.footerStyleHint } : {}),
        ...(params.deckPlan.deckTokens ? { deckTokens: params.deckPlan.deckTokens } : {}),
      })}`
    : params.slideRole
      ? `Slide semantic role: "${params.slideRole}".`
      : '';
  const memoryHint = summarizeDeckDesignMemoryForPrompt(params.deckDesignMemory);
  const gtObj =
    params.groundTruthCopy && typeof params.groundTruthCopy === 'object'
      ? (params.groundTruthCopy as Record<string, unknown>)
      : undefined;
  const authoritativeTable =
    params.slideSpec?.table ??
    (gtObj?.table && typeof gtObj.table === 'object' ? (gtObj.table as Record<string, unknown>) : undefined);
  const authoritativeChart =
    params.slideSpec?.chart ??
    (gtObj?.chart && typeof gtObj.chart === 'object' ? (gtObj.chart as Record<string, unknown>) : undefined);
  const slideArchetypeHint = String(
    params.slideSpec?.archetype ?? params.slideSpec?.sourceArchetype ?? gtObj?.archetype ?? '',
  ).trim().toLowerCase();
  const hasAuthoritativeTable = Boolean(authoritativeTable) || slideArchetypeHint === 'comparison-matrix';
  const hasAuthoritativeChart = Boolean(authoritativeChart) || slideArchetypeHint === 'data-chart';

  const gtItems = Array.isArray(gtObj?.items) ? gtObj.items : [];
  const hasAuthoritativeOutlineCopy = Boolean(
    gtObj &&
      (gtItems.length > 0 ||
        (typeof gtObj.title === 'string' && gtObj.title.trim().length > 0) ||
        (typeof gtObj.subtitle === 'string' && gtObj.subtitle.trim().length > 0) ||
        (typeof gtObj.kicker === 'string' && gtObj.kicker.trim().length > 0) ||
        (typeof gtObj.takeaway === 'string' && gtObj.takeaway.trim().length > 0)),
  );
  // Strip synthetic outline `highlightCol` so Image 1 visuals govern column highlighting
  const sanitizeTableCopyForPrompt = (tbl: Record<string, unknown>): Record<string, unknown> => {
    const { highlightCol: _omitHighlight, ...copyOnly } = tbl;
    return copyOnly;
  };
  const promptGroundTruthCopy =
    gtObj && gtObj.table && typeof gtObj.table === 'object'
      ? { ...gtObj, table: sanitizeTableCopyForPrompt(gtObj.table as Record<string, unknown>) }
      : params.groundTruthCopy;
  const promptAuthoritativeTable = authoritativeTable
    ? sanitizeTableCopyForPrompt(authoritativeTable as Record<string, unknown>)
    : undefined;

  const groundTruthBlock = hasAuthoritativeOutlineCopy
    ? `\nAUTHORITATIVE OUTLINE COPY (SSoT for wording — Image 1 governs layout/colors/geometry/typography; this JSON governs 100% of wording):\n- T# boxes are spatially fixed in Image 2: bind verbatim Outline wording for title/subtitle/kicker and each items[k] in-place on its own card's T# (NEVER move an item onto another card's T#, pack peer T#s from different cards into one mergeGroups entry, or drop all T#s in a visible card). Merge T#s ONLY when they form ONE physical text box inside the same card (e.g. wrapped lines or inline badge+title).\n- If Image 1 invented an extra/duplicate item block beyond the ${gtItems.length || 'N'} outline items, or added ungrounded item descriptions absent from Outline, list those extra T# IDs in textDirectives.dropIds (and omit extra cards/badges from nativeContainers).\n${JSON.stringify(promptGroundTruthCopy)}`
    : '';
  const authoritativeDataBindingBlock = [
    promptAuthoritativeTable
      ? `\nAUTHORITATIVE TABLE DATA (emit nativeTables[] matching Image 1's bbox & styling with 100% exact headers/rows; drop overlapping table-cell T# IDs in dropIds):\n${JSON.stringify(promptAuthoritativeTable)}`
      : '',
    authoritativeChart
      ? `\nAUTHORITATIVE CHART DATA (emit nativeCharts[] matching Image 1's bbox, chartType/barDir & observed seriesColors with 100% exact labels/values/unit; drop overlapping chart-label T# IDs in dropIds):\n${JSON.stringify(authoritativeChart)}`
      : '',
  ]
    .filter(Boolean)
    .join('');
  const hasSom = Boolean(rawPerception.somOverlayDataUrl && isRasterUrl(rawPerception.somOverlayDataUrl));

  // Dynamic Stage-0 Prompt Slimming: only expand heavy optional schemas (`nativeCharts`, `nativeTables`,
  // `textured-frame-plate`/`frameSpec`) when Stage-0 regions, palette, authoritative slide data, or deck cues indicate them!
  const hasChartRegion = rawPerception.layoutRegions.some((r) =>
    /chart|plot|graph|bar_chart|pie_chart|line_chart|histogram|scatter|figure_chart/i.test(r.label),
  );
  const numericTickCount = rawPerception.ocrBoxes.filter((t) =>
    /^(?:\d+(?:\.\d+)?%?|0|\d{4}年?|\d+[kKmMbB万亿]?)$/.test(t.text.trim()),
  ).length;
  const hasChartTextCues =
    (numericTickCount >= 5 &&
      rawPerception.ocrBoxes.some((t) => /%|％|同比|环比|占比|增长率|趋势|分布|均值|Q[1-4]|FY\d{2}/i.test(t.text))) ||
    (numericTickCount >= 4 &&
      rawPerception.layoutRegions.some((r) => /figure|image/i.test(r.label)) &&
      rawPerception.ocrBoxes.some((t) => /柱状图|折线图|饼图|环形图|面积图|趋势图|对比图|chart|graph/i.test(t.text)));
  const includeFullChartsSchema = hasChartRegion || hasChartTextCues || hasAuthoritativeChart;

  const hasTableRegion = rawPerception.layoutRegions.some((r) => /table/i.test(r.label));
  const includeFullTablesSchema = hasTableRegion || hasAuthoritativeTable;

  const edgeVsInteriorBgDist = hexRgbDistPlanner(
    rawPerception.canvasPalette?.edgeMedianHex,
    rawPerception.canvasPalette?.interiorMedianHex,
  );
  const includeFullFrameSchema = Boolean(
    rawPerception.canvasPalette?.hasTexturedPerimeterEstimate ||
      (Number.isFinite(edgeVsInteriorBgDist) && edgeVsInteriorBgDist >= 45) ||
      params.deckPlan?.visualStyle === 'ornate-framed' ||
      params.deckPlan?.visualStyle === 'game-ui-textured' ||
      (params.deckPlan?.sharedTexturedFrameSlideIndices &&
        params.deckPlan.sharedTexturedFrameSlideIndices.length > 0) ||
      params.deckDesignMemory?.sharedFramePlate ||
      params.deckDesignMemory?.sharedNativeFrame ||
      params.deckDesignMemory?.visualStyle === 'ornate-framed' ||
      params.deckDesignMemory?.visualStyle === 'game-ui-textured',
  );

  const backdropSchemaBlock = includeFullFrameSchema
    ? `   - backdropPlan: { "mode": "solid"|"native-frame"|"textured-frame-plate"|"fullbleed-photo"|"fullbleed-clean-plate", "canvasPolarity": "light"|"dark", "backgroundColorHex": "#RRGGBB", "sharesDeckCanvas"?: true|false, "edgeFadeSides"?: ["left"|"right"|"top"|"bottom"], "photoQuery"?: "...", "reusesSharedDeckFrame": false, "frameSpec"?: { "outerFrameHex", "innerCanvasHex", "borderHex", "borderWidthPx": 2, "insetPx": 28, "radiusPx"?: 0 }, "innerBoardBox"?: {x,y,w,h,"fillHex","borderHex"}, "topPlaqueBox"?: {x,y,w,h,"fillHex","borderHex"} }
     * Set sharesDeckCanvas=true when this slide shares the deck interior canvas, or false for an intentionally distinct poster/hero canvas; emit edgeFadeSides ONLY for sides where a hero photo genuinely feathers smoothly into the canvas edge (leave empty/omitted for crisp hard-edged or card-inset photos).
     * Use frameSpec for geometric borders ("native-frame"); innerBoardBox (+ topPlaqueBox only if a real plaque straddles the top border) for "textured-frame-plate". Do NOT duplicate a "fullbleed-photo" backdrop in foregroundAssets.`
    : `   - backdropPlan: { "mode": "solid"|"native-frame"|"textured-frame-plate"|"fullbleed-photo"|"fullbleed-clean-plate", "canvasPolarity": "light"|"dark", "backgroundColorHex": "#RRGGBB", "sharesDeckCanvas"?: true|false, "edgeFadeSides"?: ["left"|"right"|"top"|"bottom"], "photoQuery"?: "...", "reusesSharedDeckFrame": false }
     * Set sharesDeckCanvas=true when this slide shares the deck interior canvas, or false for an intentionally distinct poster/hero canvas; emit edgeFadeSides ONLY for sides where a hero photo genuinely feathers smoothly into the canvas edge (leave empty/omitted for crisp hard-edged or card-inset photos). Never duplicate a "fullbleed-photo" backdrop in foregroundAssets.`;

  const chartsSchemaBlock = includeFullChartsSchema
    ? `   - nativeCharts (MANDATORY for statistical charts — never use svg-icon):
     { "id": "ch1", "approxBox": {x,y,w,h}, "chartType": "bar"|"line"|"area"|"pie"|"doughnut", "barDir"?: "col"|"bar", "grouping"?: "clustered"|"stacked", "title"?: "...", "labels": [...], "series": [{ "name": "S1", "values": [...] }], "seriesColors"?: ["#RRGGBB",...], "unit"?: "%", "showLegend"?: false, "showDataLabels"?: true, "showUnitInDataLabels"?: false }
     * Set barDir="bar" for horizontal bars, grouping="stacked" for stacked charts. On bar charts, set showUnitInDataLabels=false when the unit is already shown in the chart title/subtitle/axis or when multi-character units would crowd bars; set true only for compact symbols ("%", "x") or sparse bars without a unit header. For single-series bar/column charts with distinct per-bar colors, emit ALL per-bar hexes in order inside seriesColors[]. For pie/doughnut, set showLegend=false unless Image 1 displays a separate legend box.${authoritativeChart ? ' Bind exact AUTHORITATIVE CHART DATA.' : ''}`
    : `   - nativeCharts: [] (populate only if a true statistical bar/line/area/pie/doughnut chart exists; on bar charts set showUnitInDataLabels=false when unit is in chart title/subtitle/axis or multi-char units crowd bars, true only for compact "%"/"x" or sparse bars without a unit header; never fake as svg-icon).`;

  const tablesSchemaBlock = includeFullTablesSchema
    ? `   - nativeTables (MANDATORY for structured data tables; noHeaderRow=true & headers=[] for headerless grids; omit foregroundAssets inside nativeTables):
     { "id": "tb1", "approxBox": {x,y,w,h}, "headers": [...], "rows": [[...]], "noHeaderRow"?: false, "allBorders"?: true, "highlightCol"?: 1, "headerFillHex"?: "#RRGGBB", "headerTextColorHex"?: "#RRGGBB", "cellFillHex"?: "#RRGGBB", "altRowFillHex"?: "#RRGGBB", "borderHex"?: "#RRGGBB", "textColorHex"?: "#RRGGBB", "colAligns"?: ["center","center"], "colWidthsPct"?: [18,34,16,32] }
     * Emit headerTextColorHex when header ink differs from body (e.g. accent cyan/gold), colAligns/colWidthsPct to match Image 1's alignment & column proportions, and highlightCol (0-based) ONLY when Image 1 visually highlights one column with a distinct contrasting header/column fill (omit when headers are uniform).${authoritativeTable ? ' Bind exact AUTHORITATIVE TABLE DATA.' : ''}`
    : `   - nativeTables: [] (populate only if a structured data table exists; omit foregroundAssets inside nativeTables).`;

  const prompt = `You are the Authoritative VLM-First Slide Architect for Slide ${params.slideIndex + 1}/${params.totalSlides}${params.deckTitle ? ` ("${params.deckTitle}")` : ''} on a 1280x720 canvas.
Image 1: original reference slide.${hasSom ? '\nImage 2: SoM overlay labeling OCR boxes (T1..Tn) and layout regions (R1..Rm, optional S1..Sk soft hero candidates).' : ''}
Canvas probe (measurement only — YOU decide polarity & bg): ${JSON.stringify(rawPerception.canvasPalette)}
OCR boxes (sr=strokeRatio, sc=low conf, stroke=outline)${ocrCapNote}: ${JSON.stringify(compactTexts)}
Layout regions: ${JSON.stringify(compactRegions)}${softHeroLine}
${deckHint}
${memoryHint}${groundTruthBlock}${authoritativeDataBindingBlock}

YOU are the sole semantic & visual authority (Python only snaps 1px edges and never overrides explicit styles). Plan a 100% native editable PPT reconstruction:

0. COORDINATES & Z-LAYERS:
   - Use raw 1280x720 pixels (x:0..1280, y:0..720) aligned to T#/R# (never 0..1000 or mixed scales; copy matching R# boxes).
   - zLayer: 0=backdrop/split-panel bg, 1=scrim, 2-5=cards/tabs/lines/connectors, 6-8=photos/charts/tables/icons, 9-10=overlay badges, 12-15=text.

1. BACKDROP & STYLE:
   - visualStyle: "editorial-photo"|"corporate-clean"|"stylized-illustration"|"game-ui-textured"|"ornate-framed"|"dark-keynote"
   - layoutPattern: "bento-mixed"|"horizontal-timeline"|"multi-column"|"split-hero"|"top-banner-columns"|"data-matrix"|"framed-showcase"|"freeform"
   - nativeChromePresent: true only if this slide draws its own running header/footer bar.
   - assetStrategy: "zero-i2i-native"|"web-photo-hybrid"|"i2i-asset-sheet"|"clean-plate-plus-sprites".
     * Atmospheric / scenic hero routing: when a cover, closing, or visual slide has an atmospheric, misty, gradient-lit, or continuous scenic visual spanning >= 50% of the canvas where typography sits over soft mist, sky, or negative space inside the artwork, choose assetStrategy="clean-plate-plus-sprites" with backdropPlan.mode="fullbleed-clean-plate" — "fullbleed-clean-plate" erases text 1:1 in-place and preserves original mist/sky luminance behind text, whereas "i2i-asset-sheet" re-renders opaque panels on #FFFFFF and loses natural negative-space mist.
   - allowWebSearchForSlide: true only for genuine real-world photography (false for vectors/illustrations/pixel/cartoon/ornate frames).
${backdropSchemaBlock}

2. TYPOGRAPHY, TEXT DIRECTIVES & RUNS:
   - typographySystem: { "headingStyle": "sans"|"serif"|"display-outlined", "bodyStyle": "sans"|"serif", "numeralStyle": "serif"|"sans"|"tabular", "kickerStyle": "serif"|"sans"|"uppercase-tracked", "siblingCardConsistency": true }.
   - textDirectives:
     * mergeGroups: { "ids": ["T1","T2"], "role": "primary-title"|"subtitle"|"card-title"|"card-body"|"bullet"|"kpi-number"|"kpi-label"|"header"|"footer"|"badge"|"caption"|"watermark", "styleGroup"?, "fontFamilyStyle"?: "sans"|"serif"|"calligraphy"|"display-outlined", "fontFamily"?, "fontWeight"?: "normal"|"bold"|"black"|400|600|700, "italic"?, "underline"?, "highlightHex"?, "baselineShiftPct"?, "colorHex"?, "strokeHex"?, "strokeWidthPx"?, "align"?: "left"|"center"|"right", "valign"?: "top"|"middle"|"bottom", "textShadow"?, "lineHeightRatio"?, "letterSpacingPx"?, "rotationDeg"? }
     * Each mergeGroups[].ids entry merges OCR boxes belonging to ONE single physical text box on the canvas (e.g. wrapped lines of one paragraph or inline badge+title inside one card). When styling multiple separate cards/columns/plaques (e.g. T5, T6, T7 in 3 separate cards), emit SEPARATE entries ({"ids":["T5"],"role":"card-title","styleGroup":"card_t"}, {"ids":["T6"],"role":"card-title","styleGroup":"card_t"}, ...) — NEVER pack distinct cards' T# IDs into one "ids" array! Set "valign":"middle" (and "align":"center" when centered) on single-line card/plaque titles (including when a secondary line in that card is dropped via dropIds), and set high-contrast "colorHex" ("textShadow": true when needed) over dark or scenic photography.
     * dropIds & dropContainerIds: compare perceived OCR & top/bottom edge bars against the Authoritative Slide Copy; if the reference accidentally contains any ungrounded contact-sheet caption, English archetype tag (e.g. "COMPARISON MATRIX", "CELL 1"), stray outer-margin label bar absent from the authoritative copy, misread decorative glyph, baked-in photo signboard/watermark, leaked raw #RRGGBB code, or duplicate/phantom block, list those OCR IDs in textDirectives.dropIds and omit (or list in top-level dropContainerIds) their host banner/line container (never drop genuine authoritative headings, labels, badges, or running deck chrome).
   - textBindings["T#"]: optional overrides { "text"?, "colorHex"?, "fontSizePx"?, "fontWeight"?, "italic"?, "underline"?, "highlightHex"?, "baselineShiftPct"?, "align"?, "valign"?, "textShadow"?, "lineHeightRatio"?, "letterSpacingPx"?, "dx"?, "dy"?, "rotationDeg"?, "runs"?: [{ "text", "colorHex"?, "bold": true|false, "italic"?, "underline"?, "highlightHex"?, "fontFamily"?, "fontSizePx"?, "baselineShiftPct"? }] }
     * Stage-0 OCR "fs" and "ink" are measured in 1280x720 pixels — omit fontSizePx/colorHex when accurate (never guess pt scale or flatten distinct per-card accent title colors to monochrome white); override only when OCR mis-sampled hue or needs explicit fontWeight/rotationDeg.
     * Emit ordered "runs[]" with explicit "colorHex" and "bold" ONLY when a single T# visibly changes color, weight, italic, underline, or highlight mid-line in Image 1 (keep monochrome reference headers/counters single-run OCR ink; split "Brand | Kicker" or "0N / MM" only when visibly two-tone).
   - siblingGroups (optional): [{ "id": "badge_digits", "textTags": ["T5","T6"], "align"?: "center" }] for repeating peer series/centered index digits; use identical "styleGroup" across peer headings/cards while preserving per-card accent hues.

3. TIER 1 NATIVE GEOMETRY, CHARTS & TABLES:
   - nativeContainers: { "id", "kind": "card"|"tab-block"|"banner"|"chevron"|"homePlate"|"pill"|"line"|"dashed-line"|"arrow-line"|"connector"|"frame-board"|"circle"|"ellipse"|"right-arrow"|"triangle"|"diamond"|"hexagon"|"star"|"star4"|"donut"|"callout"|"parallelogram"|"trapezoid"|"arc"|"snip2SameRect", "approxBox": {x,y,w,h}, "parentId"?, "styleGroup"?, "zLayer"?: 2, "fillHex"?, "fillAlpha"?: 1, "fillGradient"?: { "angleDeg", "fromHex", "toHex", "stops"?: [{ "pos", "colorHex", "alpha" }] }, "shadow"?: "none"|"subtle"|"elevated"|"hard", "surfacePreset"?: "flat"|"glass-specular"|"elevated-card", "borderHex"?, "borderWidthPx"?, "borderDash"?: "solid"|"dashed"|"dotted", "borderGradientStops"?: [{ "pos": 0, "colorHex": "#RRGGBB", "alpha": 1 }, ...], "borderGradientAngle"?: 90, "accentBar"?: { "side", "widthPx", "colorHex" }, "radiusPx"?, "cornerRadii"?: [tl,tr,br,bl], "rotationDeg"?, "opacity"?, "bleedMode"?: "none"|"full-width"|"full-top"|"full-bottom"|"full-left"|"full-right"|"full-canvas", "connectorType"?: "straight"|"elbow"|"curved"|"polyline", "lineDirection"?: "horizontal"|"vertical"|"diag-down"|"diag-up", "lineStyle"?: "solid"|"dashed"|"dotted", "points"?: [{x,y}], "startArrow"?, "endArrow"?, "labelTextIds"?: ["T3"] }
     * Bind "labelTextIds" on every card/pill/tab-block/banner/badge containing text, and set "parentId" on child badges/tabs/nested caps inside a parent card. Use kind="circle" for 1:1 round badges, kind="banner" for full-width top header bars, and place header underline rules strictly below header text (y > headerBottom).
     * Surface & borders: use surfacePreset="glass-specular" ONLY for translucent panels over a photo (fillAlpha 0.68..0.84, strictly <0.90, or fading fillGradient); use surfacePreset="flat" for opaque solid cards. Gradient angleDeg (CSS deg: 90=left-to-right, 180=top-to-bottom). Emit borderGradientStops + borderGradientAngle for gradient borders, fillAlpha=0 for hollow outlines, borderWidthPx=0 for borderless cards, and preserve each card's distinct contrast fillHex or active highlight borderHex within a styleGroup.
     * Edge geometry & split backdrops: set bleedMode + radiusPx=0 on edge-flush bands; omit textless solid edge-bleed banners over "scene-panel"/"i2i-sheet" illustrations (as with "fullbleed-photo"); place full-width dividers adjacent to split photos at zLayer >= 7; keep split-panel/photo backdrop blocks aligned to the visible color seam at zLayer=0 (when foreground cards overlap a split-panel photo, extend the photo approxBox behind the cards to the edge visible in inter-card gaps) without binding unrelated running chrome to labelTextIds. Represent thin corner brackets as "connector" (polyline/elbow), never chunky arrows. Pair adjacent photo frames under a shared "styleGroup".
${chartsSchemaBlock}
${tablesSchemaBlock}

4. TIER 2 & TIER 3 FOREGROUND ASSETS & SCRIMS:
   - foregroundAssets: { "id", "description", "kind": "real-photo"|"illustration-cutout"|"small-icon"|"scene-panel", "source": "web-photo"|"i2i-sheet"|"svg-icon", "approxBox": {x,y,w,h}, "clipShape"?: "rect"|"roundRect"|"ellipse"|"diamond"|"hexagon", "radiusPx"?, "cornerRadii"?, "shadow"?, "parentId"?, "zLayer"?: 7, "rotationDeg"?, "opacity"?, "colorHex"?, "bleedMode"?, "edgeFade"?: { "left"|"top"|"right"|"bottom"?: {"mode":"fade"|"hard","coveragePx"?:180,"colorHex"?:"#RRGGBB"} }, "hasBorder"?: false, "borderHex"?, "borderWidthPx"?, "keepSlotFrame"?: false, "repeatedInstances"?: [{x,y,w,h}], "webQuery"? }
     * Tier boundaries: "svg-icon" ONLY for flat geometric icons/emblems (set colorHex; never portraits/photos/3D/charts); "web-photo" for real-world photos (concrete deck-language webQuery, bleedMode, edgeFade, explicit hasBorder=true/false, clipShape="ellipse" for round portraits; split abutting diptych/multi-panel photos into separate foregroundAssets[] slots rather than merging into one wide box); "i2i-sheet" for stylized illustrations, non-photo portraits, 3D/pixel props/scenes (repeatedInstances for duplicates; keepSlotFrame=true for framed tiles).
   - scrimZones (optional): { "id"?, "direction": "left"|"right"|"top"|"bottom"|"full", "box": {x,y,w,h}, "colorHex"?, "maxAlpha"?: 0.85, "zLayer"?: 1, "purpose"? } — wherever text overlaps or borders a photo, fullbleed-clean-plate, or foreground panel without solid card backing, emit scrimZones (and/or foreground edgeFade coveragePx) extending cleanly past overlaid headlines/subtitles for >=4.5:1 WCAG legibility; on full-bleed or panoramic backdrops, top/bottom atmospheric mist/veil bands (direction="top"|"bottom") must span full slide width (x:0, w:1280) rather than hugging only text width (preventing mid-photo vertical seams), and left/right bands span full host height (<=50% photo width).

Return ONLY one flat valid JSON object:
{
  "visualStyle": "corporate-clean",
  "layoutPattern": "bento-mixed",
  "nativeChromePresent": false,
  "assetStrategy": "zero-i2i-native",
  "allowWebSearchForSlide": false,
  "backdropPlan": { "mode": "solid", "canvasPolarity": "light", "backgroundColorHex": "#RRGGBB", "sharesDeckCanvas": true, "edgeFadeSides": [], "reusesSharedDeckFrame": false },
  "textDirectives": { "mergeGroups": [], "dropIds": [] },
  "dropContainerIds": [],
  "textBindings": {},
  "siblingGroups": [],
  "nativeContainers": [],
  "nativeCharts": [],
  "nativeTables": [],
  "foregroundAssets": [],
  "scrimZones": [],
  "typographySystem": { "headingStyle": "sans", "bodyStyle": "sans", "numeralStyle": "tabular", "kickerStyle": "sans", "siblingCardConsistency": true }
}`;

  const buildContentParts = (
    textPrompt: string,
  ): Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> => {
    const parts: Array<
      { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
    > = [
      { type: 'text', text: textPrompt },
      { type: 'image_url', image_url: { url: params.referenceImageDataUrl } },
    ];
    if (hasSom) {
      parts.push({ type: 'image_url', image_url: { url: rawPerception.somOverlayDataUrl } });
    }
    return parts;
  };

  const runCall = (cfg: AiProviderConfig, correctionSuffix?: string, temp = 0.1) =>
    callChatCompletion(
      [{ role: 'user', content: buildContentParts(correctionSuffix ? `${prompt}\n\n${correctionSuffix}` : prompt) }],
      cfg,
      {
        useVision: true,
        temperature: temp,
        jsonMode: true,
        maxTokens: 6144,
        reasoningEffort: 'medium',
        timeoutMs: 90000,
      },
    );

  try {
    let activeCfg = params.aiConfig;
    let raw: string;
    try {
      raw = await runCall(activeCfg);
    } catch (firstErr) {
      const fbCfg = buildVisionFallbackConfig(params.aiConfig);
      if (!fbCfg) throw firstErr;
      activeCfg = fbCfg;
      raw = await runCall(activeCfg);
    }
    let attempt = parseNormalizedSlidePlanResponse(raw, rawPerception);
    if (!attempt.plan) {
      const firstKeys = attempt.observedKeys;
      const failureHint = attempt.failureReason ? ` Validation error: ${attempt.failureReason}.` : '';
      const correction = `CRITICAL FORMAT CORRECTION: Your previous JSON response was rejected (observed top-level keys: [${firstKeys}]).${failureHint} Fix the exact invalid field(s) above and return ONE FLAT top-level JSON object (NO outer wrapper object, NO outer array) using exact camelCase keys including at minimum "backdropPlan", "textDirectives", "nativeContainers", and "foregroundAssets" (with "assetStrategy" strictly one of "zero-i2i-native"|"web-photo-hybrid"|"i2i-asset-sheet"|"clean-plate-plus-sprites").`;
      try {
        const retryRaw = await runCall(activeCfg, correction, 0);
        const retryAttempt = parseNormalizedSlidePlanResponse(retryRaw, rawPerception);
        if (retryAttempt.plan) {
          attempt = retryAttempt;
        } else {
          const msg = `raw-perception response ${retryAttempt.failureReason || 'invalid'} [firstKeys=[${firstKeys}]]`;
          console.warn('[visual-planner:raw-slide]', msg);
          params.onError?.(msg);
          return null;
        }
      } catch (retryErr) {
        const retryErrMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        const msg = `raw-perception response ${attempt.failureReason || 'invalid'} (retry failed: ${retryErrMsg})`;
        console.warn('[visual-planner:raw-slide]', msg);
        params.onError?.(msg);
        return null;
      }
    }
    if (!attempt.plan) return null;
    const plan = attempt.plan;
    plan.unifiedDirector = true;

    const textIndex = rawPerception.ocrBoxes.map((t) => ({
      tag: t.id,
      id: t.id,
      text: t.text,
      x: Math.round(t.x),
      y: Math.round(t.y),
      w: Math.round(t.w),
      h: Math.round(t.h),
    }));
    resolveVisualSlidePlanTags({
      plan,
      textIndex,
      boxIndex: [],
      panelIndex: [],
      slideTitle: params.slideTitle,
      deckTitle: params.deckTitle,
      deckPlan: params.deckPlan,
    });

    const fallbackTypo = params.deckPlan?.typographySystem || params.deckDesignMemory?.typography;
    if (fallbackTypo) {
      // Preserve any explicit per-slide typographySystem field (e.g. interior slide headingStyle='sans' over cover 'serif')
      // while cleanly inheriting omitted subfields from deckPlan / deckDesignMemory.
      const deckTypoPlan = params.deckPlan?.typographySystem;
      const slideTypo = plan.typographySystem;
      plan.typographySystem = {
        ...(slideTypo?.headingStyle || fallbackTypo.headingStyle ? { headingStyle: slideTypo?.headingStyle || fallbackTypo.headingStyle } : {}),
        ...(slideTypo?.bodyStyle || fallbackTypo.bodyStyle ? { bodyStyle: slideTypo?.bodyStyle || fallbackTypo.bodyStyle } : {}),
        ...(slideTypo?.numeralStyle || fallbackTypo.numeralStyle ? { numeralStyle: slideTypo?.numeralStyle || fallbackTypo.numeralStyle } : {}),
        ...(slideTypo?.kickerStyle || fallbackTypo.kickerStyle ? { kickerStyle: slideTypo?.kickerStyle || fallbackTypo.kickerStyle } : {}),
        ...(slideTypo?.siblingCardConsistency !== undefined
          ? { siblingCardConsistency: slideTypo.siblingCardConsistency }
          : fallbackTypo.siblingCardConsistency !== undefined
            ? { siblingCardConsistency: fallbackTypo.siblingCardConsistency }
            : {}),
        ...(slideTypo?.headingFontFamily || deckTypoPlan?.headingFontFamily ? { headingFontFamily: slideTypo?.headingFontFamily || deckTypoPlan?.headingFontFamily } : {}),
        ...(slideTypo?.bodyFontFamily || deckTypoPlan?.bodyFontFamily ? { bodyFontFamily: slideTypo?.bodyFontFamily || deckTypoPlan?.bodyFontFamily } : {}),
        ...(slideTypo?.numeralFontFamily || deckTypoPlan?.numeralFontFamily ? { numeralFontFamily: slideTypo?.numeralFontFamily || deckTypoPlan?.numeralFontFamily } : {}),
      };
    }
    if (params.deckPlan?.headerStyleHint && !plan.headerStyleHint) {
      plan.headerStyleHint = { ...params.deckPlan.headerStyleHint };
    }
    if (params.deckPlan?.footerStyleHint && !plan.footerStyleHint) {
      plan.footerStyleHint = { ...params.deckPlan.footerStyleHint };
    }
    if (params.deckDesignMemory?.photoFraming && !plan.photoFraming) {
      plan.photoFraming = { ...params.deckDesignMemory.photoFraming };
    }
    if (
      params.deckPlan &&
      params.deckPlan.sharedTexturedFrameSlideIndices.includes(params.slideIndex) &&
      (plan.backdropPlan.mode === 'textured-frame-plate' || plan.backdropPlan.mode === 'native-frame')
    ) {
      plan.backdropPlan.reusesSharedDeckFrame = true;
    }

    return plan;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[visual-planner:raw-slide]', msg);
    params.onError?.(msg);
    return null;
  }
}
