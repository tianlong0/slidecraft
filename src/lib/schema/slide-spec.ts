import { z } from 'zod';

export const ThemeIdSchema = z.enum([
  'auto-adaptive',
  'obsidian-gold',
  'editorial-ivory',
  'arctic-glass',
  'emerald-executive',
  'aurora-violet',
  'swiss-minimal',
]);

export type ThemeId = z.infer<typeof ThemeIdSchema>;

export const CreationModeSchema = z.enum([
  'fast',
  'visual-dual',
  'visual-decompile',
  'storyboard-grid',
]);
export type CreationMode = z.infer<typeof CreationModeSchema>;

export const ContentDensitySchema = z.enum(['concise', 'balanced', 'detailed']);
export type ContentDensity = z.infer<typeof ContentDensitySchema>;

export const CONTENT_DENSITY_OPTIONS: readonly ContentDensity[] = [
  'concise',
  'balanced',
  'detailed',
] as const;

export interface ContentDensityMeta {
  label: string;
  englishLabel: string;
  shortDescription: string;
  helperCaption: string;
  itemsPerSlideRange: readonly [number, number];
  maxKeyPointsPerSlide: number;
  subtitleBudgetZh: readonly [number, number];
  subtitleBudgetEnWords: readonly [number, number];
  itemBudgetZh: readonly [number, number];
  itemBudgetEnWords: readonly [number, number];
  archetypeCaps: {
    hero: number;
    interior: number;
    timeline: number;
    agenda: number;
  };
  descTruncationCeiling: number;
  subtitleTruncationCeiling: number;
  outlineMaxTokens: number;
  outlineMaxTokensLargeDeck: number;
}

export const CONTENT_DENSITY_META: Record<ContentDensity, ContentDensityMeta> = {
  concise: {
    label: '精简',
    englishLabel: 'Concise',
    shortDescription: '每页 2–3 条精炼短句，大留白强视觉，适合演讲提词',
    helperCaption: '每页 2–3 条 · 10–22 字/条 · 大留白演讲风',
    itemsPerSlideRange: [2, 3],
    maxKeyPointsPerSlide: 6,
    subtitleBudgetZh: [10, 20],
    subtitleBudgetEnWords: [6, 12],
    itemBudgetZh: [10, 22],
    itemBudgetEnWords: [6, 14],
    archetypeCaps: {
      hero: 2,
      interior: 3,
      timeline: 4,
      agenda: 4,
    },
    descTruncationCeiling: 40,
    subtitleTruncationCeiling: 40,
    outlineMaxTokens: 4096,
    outlineMaxTokensLargeDeck: 8192,
  },
  balanced: {
    label: '适中',
    englishLabel: 'Balanced',
    shortDescription: '每页 3–4 条完整论据与关键数据，兼顾阅读与展示',
    helperCaption: '每页 3–4 条 · 22–45 字/条 · 汇报演示推荐',
    itemsPerSlideRange: [3, 4],
    maxKeyPointsPerSlide: 6,
    subtitleBudgetZh: [16, 34],
    subtitleBudgetEnWords: [10, 20],
    itemBudgetZh: [22, 45],
    itemBudgetEnWords: [14, 26],
    archetypeCaps: {
      hero: 3,
      interior: 4,
      timeline: 5,
      agenda: 6,
    },
    descTruncationCeiling: 72,
    subtitleTruncationCeiling: 64,
    outlineMaxTokens: 6144,
    outlineMaxTokensLargeDeck: 8192,
  },
  detailed: {
    label: '详实',
    englishLabel: 'Detailed',
    shortDescription: '每页 4–6 条深度阐述，含事实案例与指标，适合阅读方案',
    helperCaption: '每页 4–6 条 · 40–78 字/条 · 深度方案/自读报告',
    itemsPerSlideRange: [4, 6],
    maxKeyPointsPerSlide: 8,
    subtitleBudgetZh: [24, 48],
    subtitleBudgetEnWords: [14, 28],
    itemBudgetZh: [40, 78],
    itemBudgetEnWords: [24, 45],
    archetypeCaps: {
      hero: 3,
      interior: 6,
      timeline: 6,
      agenda: 6,
    },
    descTruncationCeiling: 120,
    subtitleTruncationCeiling: 96,
    outlineMaxTokens: 8192,
    outlineMaxTokensLargeDeck: 12288,
  },
};

export const MasterChromeModeSchema = z.enum(['auto', 'show', 'hide']);
export type MasterChromeMode = z.infer<typeof MasterChromeModeSchema>;

export const MasterChromeConfigSchema = z.object({
  enabled: z.boolean().optional(),
  showHeader: z.boolean().optional(),
  showFooter: z.boolean().optional(),
  showProgressBar: z.boolean().optional(),
});

export type MasterChromeConfig = z.infer<typeof MasterChromeConfigSchema>;

export const SlideArchetypeSchema = z.enum([
  'hero-cover',
  'section-divider',
  'agenda-roadmap',
  'bento-grid',
  'split-editorial',
  'big-metrics',
  'data-chart',
  'timeline-flow',
  'comparison-matrix',
  'process-pillars',
  'quote-spotlight',
  'fullbleed-visual',
  'magazine-asymmetric',
  'freeform-canvas',
  'closing-cta',
]);

export type SlideArchetype = z.infer<typeof SlideArchetypeSchema>;

export const ARCHETYPE_META: Record<
  SlideArchetype,
  {
    label: string;
    englishName: string;
    description: string;
    idealItems: string;
  }
> = {
  'hero-cover': {
    label: '电影级封面页',
    englishName: 'Hero Cover',
    description: '全幅光影背景搭配无边框底部要点带，拉开电影感开篇',
    idealItems: '2–3 个核心亮点标签',
  },
  'section-divider': {
    label: '章节过渡页',
    englishName: 'Section Divider',
    description: '大字号篇章编号、核心章节标题与氛围插画，拉开全篇节奏',
    idealItems: '1–2 个章节要点',
  },
  'agenda-roadmap': {
    label: '杂志目录页',
    englishName: 'Agenda Roadmap',
    description: '大留白、极细分割线与醒目编号的无框杂志目录排版',
    idealItems: '4–6 个章节项',
  },
  'bento-grid': {
    label: 'Bento 便当盒布局',
    englishName: 'Bento Grid',
    description: '主次分明的不对称现代网格卡片，适合产品矩阵、核心优势与架构总览',
    idealItems: '3–5 个卡片（首卡可设为高亮主卡）',
  },
  'split-editorial': {
    label: '无边框图文双栏',
    englishName: 'Split Editorial',
    description: '高留白无硬边框杂志排版 + 出血视觉主图，适合深度洞察与理念阐释',
    idealItems: '2–4 个洞察要点 + 定制视觉主图',
  },
  'big-metrics': {
    label: '破框大数字冲击页',
    englishName: 'Big Metrics',
    description: '无边框纵列 KPI 大数字配合极细竖线分割与趋势徽章',
    idealItems: '3–4 个核心指标',
  },
  'data-chart': {
    label: '原生数据图表页',
    englishName: 'Data Chart',
    description: '左侧结构化洞察 + 右侧真正可在 WPS 中编辑数据的原生图表',
    idealItems: '2–3 条核心洞察 + 1 组图表数据',
  },
  'timeline-flow': {
    label: '演进路线图',
    englishName: 'Timeline Flow',
    description: '横向阶段轨道与里程碑节点，清晰表达发展历程与实施规划',
    idealItems: '3–5 个里程碑节点',
  },
  'comparison-matrix': {
    label: '原生对比表格页',
    englishName: 'Comparison Matrix',
    description: '导出后可在 WPS 中直接编辑单元格与样式的原生高颜值对比矩阵',
    idealItems: '原生表格 + 可选底部结论栏',
  },
  'process-pillars': {
    label: '极简能力支柱',
    englishName: 'Process Pillars',
    description: '去边框建筑立柱结构呈现方法论、服务体系或核心能力支柱',
    idealItems: '3–4 个核心支柱（可含子要点）',
  },
  'quote-spotlight': {
    label: '金句/观点聚光灯',
    englishName: 'Quote Spotlight',
    description: '大留白、强情绪与衬线引言风格，突出愿景声明、客户证言或关键洞察',
    idealItems: '主金句 + 来源/背景说明',
  },
  'fullbleed-visual': {
    label: '全幅破框视觉页',
    englishName: 'Fullbleed Visual',
    description: '全屏高质感底图压暗渐变遮罩 + 巨型杂志标题 + 底部浮层指标',
    idealItems: '2–3 个浮层亮点数据',
  },
  'magazine-asymmetric': {
    label: '画报非对称版面',
    englishName: 'Magazine Asymmetric',
    description: '超大章节数字 + 44/56 黄金画报分栏 + 极细分割线排版',
    idealItems: '2–3 条深度观点 + 视觉主图',
  },
  'freeform-canvas': {
    label: '自由多层画布',
    englishName: 'Freeform Canvas',
    description: '支持参考图 4 层逆向还原与全图层自由拖拽、缩放和直接改字',
    idealItems: '自由编排图层',
  },
  'closing-cta': {
    label: '收尾行动号召页',
    englishName: 'Closing CTA',
    description: '优雅收官页面，凝聚核心结论与下一步合作/行动指引',
    idealItems: '2–3 个合作/联系行动项',
  },
};

export const PaletteSchema = z.object({
  bg: z.string(),
  surface: z.string(),
  surfaceAlt: z.string(),
  textPrimary: z.string(),
  textSecondary: z.string(),
  textMuted: z.string(),
  accent: z.string(),
  accentSoft: z.string(),
  accentAlt: z.string(),
  border: z.string(),
  gradientFrom: z.string(),
  gradientTo: z.string(),
});

export type Palette = z.infer<typeof PaletteSchema>;

export const SlideItemSchema = z.object({
  title: z.string(),
  value: z.string().optional(),
  unit: z.string().optional(),
  delta: z.string().optional(),
  description: z.string().optional(),
  tag: z.string().optional(),
  icon: z.string().optional(),
  highlight: z.boolean().optional(),
  bullets: z.array(z.string()).optional(),
});

export type SlideItem = z.infer<typeof SlideItemSchema>;

/**
 * Formats a SlideItem back into a lossless Outline keyPoint (`title：description`),
 * preserving non-redundant metric (`value`+`unit`/`delta`) or bullets when description is absent,
 * and returning bare `title` only when truly no detail exists.
 */
export function formatSlideItemToOutlineKeyPoint(
  item: Pick<SlideItem, 'title' | 'value' | 'unit' | 'delta' | 'description' | 'bullets'>,
): string {
  const title = (item.title || '').trim().replace(/[：:]\s*$/, '');
  const rawDesc = (item.description || '').trim();
  const bulletText = (item.bullets || [])
    .map((b) => b.trim())
    .filter(Boolean)
    .join('；');
  const detailBase = rawDesc || bulletText;

  const value = (item.value || '').trim();
  const unit = (item.unit || '').trim();
  const delta = (item.delta || '').trim();
  const metricCore = value
    ? unit
      ? /^[a-zA-Z]{2,}\s/.test(unit) && /[0-9a-zA-Z]$/.test(value)
        ? `${value} ${unit}`
        : `${value}${unit}`
      : value
    : '';

  const existingNorm = `${title} ${detailBase}`.toLowerCase().replace(/\s+/g, '').replace(/％/g, '%');
  const hasToken = (tok: string): boolean => {
    const norm = tok.toLowerCase().replace(/\s+/g, '').replace(/％/g, '%');
    if (!norm) return true;
    const escaped = norm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<!\\d)${escaped}(?!\\d)`).test(existingNorm);
  };

  const metricParts: string[] = [];
  if (metricCore && !hasToken(value) && !hasToken(metricCore)) {
    metricParts.push(metricCore);
  }
  if (delta && !hasToken(delta)) {
    metricParts.push(delta);
  }
  const metricPrefix = metricParts.join(' ');
  const sep = /[\u4e00-\u9fff]/.test(`${title}${detailBase}${metricPrefix}`) ? '：' : ': ';
  const comma = sep === '：' ? '，' : ', ';
  const detail = [metricPrefix, detailBase].filter(Boolean).join(comma);

  if (title && detail) return `${title}${sep}${detail}`;
  return title || detail;
}

export const SlideChartSchema = z.object({
  type: z.enum(['bar', 'line', 'area', 'pie', 'doughnut']),
  title: z.string().optional(),
  labels: z.array(z.string()).min(1),
  series: z
    .array(
      z.object({
        name: z.string(),
        values: z.array(z.number()),
      }),
    )
    .min(1),
  unit: z.string().optional(),
  barDir: z.enum(['col', 'bar']).optional(),
  grouping: z.enum(['clustered', 'stacked']).optional(),
  seriesColors: z.array(z.string()).optional(),
  showLegend: z.boolean().optional(),
  showDataLabels: z.boolean().optional(),
  showUnitInDataLabels: z.boolean().optional(),
});

export type SlideChart = z.infer<typeof SlideChartSchema>;

export const SlideTableColAlignSchema = z.enum(['left', 'center', 'right']);
export type SlideTableColAlign = z.infer<typeof SlideTableColAlignSchema>;

export const SlideTableStyleSchema = z.object({
  noHeaderRow: z.boolean().optional(),
  uniformCols: z.boolean().optional(),
  allBorders: z.boolean().optional(),
  cellFillHex: z.string().optional(),
  altRowFillHex: z.string().optional(),
  headerFillHex: z.string().optional(),
  headerTextColorHex: z.string().optional(),
  borderHex: z.string().optional(),
  borderWidthPx: z.number().min(0.5).max(8).optional(),
  textColorHex: z.string().optional(),
  fontSizePx: z.number().min(8).max(36).optional(),
  cellPaddingPx: z.number().min(0).max(24).optional(),
  colAligns: z.array(SlideTableColAlignSchema).optional(),
  colWidthsPct: z.array(z.number().min(5).max(90)).optional(),
});

export type SlideTableStyle = z.infer<typeof SlideTableStyleSchema>;

export const SlideTableSchema = z.object({
  headers: z.array(z.string()),
  rows: z.array(z.array(z.string())).min(1),
  highlightCol: z.number().int().min(0).optional(),
  style: SlideTableStyleSchema.optional(),
});

export type SlideTable = z.infer<typeof SlideTableSchema>;

function measureTableCellVisualUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f]/.test(ch)) {
      units += 1.02;
    } else if (ch === ' ') {
      units += 0.34;
    } else {
      units += 0.58;
    }
  }
  return units;
}

/**
 * Shared deterministic column-width percentages (HTML & PPTX 1:1 parity).
 * Honors explicit `style.colWidthsPct` or `style.uniformCols`; otherwise computes proportional
 * content-weighted widths from max visual text width per column, clamped to `[14%..42%]`
 * (auto-relaxed when infeasible for `colCount < 3` or `colCount > 7`) and normalized to 100%.
 */
export function resolveTableColumnWidthsPct(
  table: Pick<SlideTable, 'headers' | 'rows' | 'style'>,
): number[] {
  const headers = Array.isArray(table.headers) ? table.headers : [];
  const rows = Array.isArray(table.rows) ? table.rows : [];
  const st = table.style;
  const effectiveNoHeaderRow = Boolean(st?.noHeaderRow || headers.length === 0);
  const colCount =
    headers.length > 0
      ? headers.length
      : Math.max(1, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)));
  if (colCount <= 1) return [100];

  const normalizeTo100 = (raw: number[]): number[] => {
    const sum = raw.reduce((a, b) => a + b, 0) || 1;
    const rounded = raw.map((v) => Number(((v / sum) * 100).toFixed(2)));
    const roundedSum = rounded.reduce((a, b) => a + b, 0);
    const diff = Number((100 - roundedSum).toFixed(2));
    if (Math.abs(diff) > 0) {
      let maxIdx = 0;
      for (let i = 1; i < rounded.length; i++) {
        if (rounded[i] > rounded[maxIdx]) maxIdx = i;
      }
      rounded[maxIdx] = Number((rounded[maxIdx] + diff).toFixed(2));
    }
    return rounded;
  };

  if (
    Array.isArray(st?.colWidthsPct) &&
    st.colWidthsPct.length === colCount &&
    st.colWidthsPct.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
  ) {
    return normalizeTo100(st.colWidthsPct);
  }

  if (st?.uniformCols) {
    return normalizeTo100(Array.from({ length: colCount }, () => 1));
  }

  const weights = Array.from({ length: colCount }, (_, ci) => {
    let maxUnits = 0;
    if (headers[ci] !== undefined) {
      const hdrUnits = measureTableCellVisualUnits(String(headers[ci] ?? ''));
      maxUnits = Math.max(maxUnits, effectiveNoHeaderRow ? hdrUnits : hdrUnits * 1.08);
    }
    for (const row of rows) {
      if (Array.isArray(row) && row[ci] !== undefined) {
        maxUnits = Math.max(maxUnits, measureTableCellVisualUnits(String(row[ci] ?? '')));
      }
    }
    return Math.max(2.5, maxUnits);
  });

  const minPct = Math.min(14, Number(((100 / colCount) * 0.65).toFixed(2)));
  const maxPct = Math.max(42, Number(((100 / colCount) * 1.45).toFixed(2)));
  // Exact monotonic simplex projection: find scale s >= 0 s.t. sum_i clamp(w_i * s, minPct, maxPct) === 100
  let lo = 0;
  let hi = 100 / Math.max(0.01, Math.min(...weights));
  for (let iter = 0; iter < 36; iter++) {
    const mid = (lo + hi) * 0.5;
    let sum = 0;
    for (let i = 0; i < colCount; i++) {
      sum += Math.max(minPct, Math.min(maxPct, weights[i] * mid));
    }
    if (sum < 100) lo = mid;
    else hi = mid;
  }
  const s = (lo + hi) * 0.5;
  const clamped = weights.map((w) => Math.max(minPct, Math.min(maxPct, w * s)));
  return normalizeTo100(clamped);
}

export const SlideVisualSchema = z.object({
  mode: z.enum(['master', 'custom-bg', 'bespoke-illustration', 'none']).default('master'),
  prompt: z.string().optional(),
  imageDataUrl: z.string().optional(),
  caption: z.string().optional(),
  composition: z.string().optional(),
  placement: z.enum(['full-bleed', 'right', 'left']).optional(),
});

export type SlideVisual = z.infer<typeof SlideVisualSchema>;

export const ShapeKindSchema = z.enum([
  'rect',
  'roundRect',
  'ellipse',
  'pill',
  'chevron',
  'homePlate',
  'diamond',
  'triangle',
  'parallelogram',
  'trapezoid',
  'hexagon',
  'star4',
  'star5',
  'donut',
  'arc',
  'snip2SameRect',
  'rightArrow',
  'calloutRoundRect',
  'svgPath',
]);
export type ShapeKind = z.infer<typeof ShapeKindSchema>;

export const GradientStopSchema = z.object({
  pos: z.number().min(0).max(100),
  colorHex: z.string(),
  alpha: z.number().min(0).max(1).optional(),
});
export type GradientStop = z.infer<typeof GradientStopSchema>;

export const ElementShadowSchema = z.object({
  colorHex: z.string().default('#000000'),
  alpha: z.number().min(0).max(1).default(0.24),
  blurPx: z.number().min(0).max(60).default(16),
  offsetX: z.number().default(0),
  offsetY: z.number().default(6),
});
export type ElementShadow = z.infer<typeof ElementShadowSchema>;

export const ElementGlowSchema = z.object({
  colorHex: z.string().default('#E2B866'),
  alpha: z.number().min(0).max(1).default(0.45),
  radiusPx: z.number().min(0).max(60).default(12),
});
export type ElementGlow = z.infer<typeof ElementGlowSchema>;

export const TextStrokeSchema = z.object({
  colorHex: z.string(),
  widthPx: z.number().min(0.25).max(20).default(1),
  alpha: z.number().min(0).max(1).optional(),
});
export type TextStroke = z.infer<typeof TextStrokeSchema>;

export const TextGradientSchema = z.object({
  angleDeg: z.number().default(180),
  stops: z.array(GradientStopSchema).min(2),
});
export type TextGradient = z.infer<typeof TextGradientSchema>;

export const RichTextRunSchema = z.object({
  text: z.string(),
  fontFamily: z.string().optional(),
  fontSizePx: z.number().optional(),
  fontWeight: z.number().min(100).max(900).optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
  colorHex: z.string().optional(),
  alpha: z.number().min(0).max(1).optional(),
  gradient: TextGradientSchema.optional(),
  letterSpacingPx: z.number().optional(),
  baselineShiftPct: z.number().min(-60).max(60).optional(),
  highlightHex: z.string().optional(),
  textStroke: TextStrokeSchema.optional(),
  shadow: ElementShadowSchema.optional(),
  glow: ElementGlowSchema.optional(),
});
export type RichTextRun = z.infer<typeof RichTextRunSchema>;

export const RichTextParagraphSchema = z.object({
  align: z.enum(['left', 'center', 'right']).optional(),
  lineHeightRatio: z.number().min(0.8).max(3).optional(),
  spaceBeforePx: z.number().min(0).max(60).optional(),
  spaceAfterPx: z.number().min(0).max(60).optional(),
  indentLeftPx: z.number().min(0).max(240).optional(),
  bullet: z.enum(['none', 'disc', 'dash', 'number']).optional(),
  runs: z.array(RichTextRunSchema).min(1),
});
export type RichTextParagraph = z.infer<typeof RichTextParagraphSchema>;

export const ShapeFillSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({
    type: z.literal('solid'),
    colorHex: z.string(),
    alpha: z.number().min(0).max(1).optional(),
  }),
  z.object({
    type: z.literal('linear'),
    angleDeg: z.number().default(135),
    stops: z.array(GradientStopSchema).min(2),
  }),
  z.object({
    type: z.literal('radial'),
    centerX: z.number().min(0).max(1).optional(),
    centerY: z.number().min(0).max(1).optional(),
    stops: z.array(GradientStopSchema).min(2),
  }),
  z.object({
    type: z.literal('backdrop-blur-slice'),
    sliceDataUrl: z.string().optional(),
    blurPx: z.number().min(0).max(40).optional(),
    tintHex: z.string().optional(),
    tintAlpha: z.number().min(0).max(1).optional(),
  }),
]);
export type ShapeFill = z.infer<typeof ShapeFillSchema>;

export const AccentBarSchema = z.object({
  side: z.enum(['left', 'top', 'right', 'bottom']).default('left'),
  widthPx: z.number().min(1).max(32).default(4),
  colorHex: z.string(),
  gradientTo: z.string().optional(),
  insetPx: z.number().min(0).max(40).optional(),
  radiusPx: z.number().min(0).max(16).optional(),
});
export type AccentBar = z.infer<typeof AccentBarSchema>;

export const CropRectSchema = z.object({
  left: z.number().min(0).max(0.9).default(0),
  top: z.number().min(0).max(0.9).default(0),
  right: z.number().min(0).max(0.9).default(0),
  bottom: z.number().min(0).max(0.9).default(0),
});
export type CropRect = z.infer<typeof CropRectSchema>;

export const TextPaddingSchema = z.union([
  z.number().min(0).max(80),
  z.object({
    top: z.number().min(0).max(80).optional(),
    right: z.number().min(0).max(80).optional(),
    bottom: z.number().min(0).max(80).optional(),
    left: z.number().min(0).max(80).optional(),
  }),
]);
export type TextPadding = z.infer<typeof TextPaddingSchema>;

export const ArrowKindSchema = z.enum(['none', 'triangle', 'oval', 'stealth']);
export type ArrowKind = z.infer<typeof ArrowKindSchema>;

export const SurfacePresetSchema = z.enum(['flat', 'glass-specular', 'elevated-card']);
export type SurfacePreset = z.infer<typeof SurfacePresetSchema>;

export const DeckAssetKindSchema = z.enum(['transparent-png', 'image', 'svg']);
export type DeckAssetKind = z.infer<typeof DeckAssetKindSchema>;

export const DeckAssetSchema = z.object({
  id: z.string(),
  kind: DeckAssetKindSchema,
  src: z.string().optional(),
  svgMarkup: z.string().optional(),
  label: z.string(),
  prompt: z.string().optional(),
});
export type DeckAsset = z.infer<typeof DeckAssetSchema>;
export type DeckAssetLibrary = Record<string, DeckAsset>;

export const ElementLayoutRoleSchema = z.enum([
  'fullbleed-banner',
  'split-panel',
  'framed-photo',
  'cutout-asset',
  'card-container',
  'item-title',
  'item-body',
  'chrome-header',
  'chrome-footer',
  'ornament',
  'scrim',
]);
export type ElementLayoutRole = z.infer<typeof ElementLayoutRoleSchema>;

export const ElementBleedModeSchema = z.enum([
  'none',
  'full-top',
  'full-bottom',
  'full-left',
  'full-right',
  'full-canvas',
]);
export type ElementBleedMode = z.infer<typeof ElementBleedModeSchema>;

export const FreeformElementSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  kind: z.enum(['shape', 'image', 'text', 'chart', 'table', 'line', 'connector']),
  /** Explicit semantic layout role assigned by VLM planner / blueprint builder (eliminates fragile prefix heuristics). */
  layoutRole: ElementLayoutRoleSchema.optional(),
  /** VLM-authored semantic text role: primary-title | subtitle | card-title | card-body | bullet | kpi-number | kpi-label | header | footer | badge | caption | watermark. */
  textRole: z.string().optional(),
  /** Explicit canvas-edge bleed contract ('none' stays in safeRect; non-'none' extends cleanly to slide edges). */
  bleedMode: ElementBleedModeSchema.optional(),
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
  zIndex: z.number().default(1),
  opacity: z.number().min(0).max(1).default(1),
  rotationDeg: z.number().min(-360).max(360).optional(),
  flipH: z.boolean().optional(),
  flipV: z.boolean().optional(),
  hidden: z.boolean().optional(),
  locked: z.boolean().optional(),
  groupId: z.string().optional(),
  assetRef: z.string().optional(),
  // Shape / vector / material properties (DSL v1 + v2)
  shapeKind: ShapeKindSchema.optional(),
  svgPath: z.string().optional(),
  svgMarkup: z.string().optional(),
  fill: ShapeFillSchema.optional(),
  fillHex: z.string().optional(),
  fillAlpha: z.number().min(0).max(1).optional(),
  borderHex: z.string().optional(),
  borderAlpha: z.number().min(0).max(1).optional(),
  borderWidthPx: z.number().optional(),
  borderDash: z.enum(['solid', 'dashed', 'dotted']).optional(),
  radiusPx: z.number().optional(),
  gradientFrom: z.string().optional(),
  gradientTo: z.string().optional(),
  gradientAngle: z.number().optional(),
  gradientStops: z.array(GradientStopSchema).optional(),
  shadow: ElementShadowSchema.optional(),
  innerShadow: ElementShadowSchema.optional(),
  glow: ElementGlowSchema.optional(),
  softEdgePx: z.number().min(0).max(40).optional(),
  accentBar: AccentBarSchema.optional(),
  // High-craft glass / surface material properties
  surfacePreset: SurfacePresetSchema.optional(),
  borderGradientStops: z.array(GradientStopSchema).optional(),
  borderGradientAngle: z.number().optional(),
  specularHighlight: z.boolean().optional(),
  bottomGlowHex: z.string().optional(),
  bottomGlowAlpha: z.number().min(0).max(1).optional(),
  // Line / connector properties (DSL v1 + v2)
  connectorType: z.enum(['straight', 'elbow', 'curved', 'polyline']).optional(),
  lineStyle: z.enum(['solid', 'dashed', 'dotted']).optional(),
  startArrow: ArrowKindSchema.optional(),
  endArrow: ArrowKindSchema.optional(),
  lineDirection: z.enum(['horizontal', 'vertical', 'diag-down', 'diag-up']).optional(),
  /** Local pixel polyline vertices relative to (x, y) inside (w, h) for multi-segment polylines/elbow circuits. */
  points: z.array(z.object({ x: z.number(), y: z.number() })).min(2).optional(),
  // Image / transparent slot properties (DSL v1 + v2)
  src: z.string().optional(),
  fit: z.enum(['cover', 'contain']).optional(),
  clipShape: z.enum(['rect', 'roundRect', 'ellipse', 'diamond', 'hexagon']).optional(),
  cropRect: CropRectSchema.optional(),
  imageSlotPrompt: z.string().optional(),
  transparentAsset: z.boolean().optional(),
  imageSource: z.enum(['web', 'ai', 'blueprint', 'svg', 'upload']).optional(),
  sourceUrl: z.string().optional(),
  sourceHost: z.string().optional(),
  sourceTitle: z.string().optional(),
  // Text properties (DSL v1 + Rich Text v2)
  text: z.string().optional(),
  verticalText: z.boolean().optional(),
  paragraphs: z.array(RichTextParagraphSchema).optional(),
  fontFamily: z.string().optional(),
  fontSizePx: z.number().optional(),
  fontWeight: z.number().min(100).max(900).optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
  colorHex: z.string().optional(),
  letterSpacingPx: z.number().optional(),
  baselineShiftPct: z.number().min(-60).max(60).optional(),
  highlightHex: z.string().optional(),
  textGradient: TextGradientSchema.optional(),
  textStroke: TextStrokeSchema.optional(),
  textShadow: ElementShadowSchema.optional(),
  textGlow: ElementGlowSchema.optional(),
  paddingPx: TextPaddingSchema.optional(),
  align: z.enum(['left', 'center', 'right']).optional(),
  valign: z.enum(['top', 'middle', 'bottom']).optional(),
  lineHeightRatio: z.number().optional(),
  // Embedded chart/table specs (for unlocked or data slides)
  chart: SlideChartSchema.optional(),
  table: SlideTableSchema.optional(),
});

export type FreeformElement = z.infer<typeof FreeformElementSchema>;

export const MasterProgressBarSpecSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
  trackColorHex: z.string(),
  trackAlpha: z.number().min(0).max(1).optional(),
  fillColorHex: z.string(),
  fillGradientTo: z.string().optional(),
  radiusPx: z.number().optional(),
});
export type MasterProgressBarSpec = z.infer<typeof MasterProgressBarSpecSchema>;

export const MasterTemplateSpecSchema = z.object({
  id: z.string().default('master_default'),
  name: z.string().optional(),
  headerHeightPx: z.number().min(20).max(110).default(44),
  footerHeightPx: z.number().min(20).max(90).default(38),
  showOnArchetypes: z.array(SlideArchetypeSchema).optional(),
  hideOnArchetypes: z.array(SlideArchetypeSchema).optional(),
  staticElements: z.array(FreeformElementSchema).default([]),
  dynamicElements: z.array(FreeformElementSchema).default([]),
  progressBar: MasterProgressBarSpecSchema.optional(),
});
export type MasterTemplateSpec = z.infer<typeof MasterTemplateSpecSchema>;

export const VisualMotifsSchema = z.object({
  coverMotif: z.string().optional(),
  closingMotif: z.string().optional(),
  accentMotifs: z.array(z.string()).optional(),
});
export type VisualMotifs = z.infer<typeof VisualMotifsSchema>;

export const DesignSystemSchema = z.object({
  themeId: ThemeIdSchema,
  name: z.string(),
  tagline: z.string().optional(),
  isDark: z.boolean(),
  palette: PaletteSchema,
  typography: z.object({
    headingFont: z.string().default('Microsoft YaHei'),
    bodyFont: z.string().default('Microsoft YaHei'),
    editorialFont: z.string().optional(),
  }),
  brandName: z.string().optional(),
  brandLogoDataUrl: z.string().optional(),
  deckTitle: z.string().optional(),
  masterCoverBg: z.string().optional(),
  masterContentBg: z.string().optional(),
  masterStyleAnchorUrl: z.string().optional(),
  masterContentAnchorUrl: z.string().optional(),
  masterContentBgVariants: z.array(z.string()).optional(),
  storyboardGridUrl: z.string().optional(),
  storyboardGridUrls: z.array(z.string()).optional(),
  masterChrome: MasterChromeConfigSchema.optional(),
  masterTemplate: MasterTemplateSpecSchema.optional(),
  visualMood: z.string(),
  customStylePrompt: z.string().optional(),
  visualMotifs: VisualMotifsSchema.optional(),
});

export type DesignSystem = z.infer<typeof DesignSystemSchema>;

export const FidelityReportSchema = z.object({
  compositeFidelity: z.number(),
  globalSsim: z.number(),
  structuralSsim: z.number(),
  nonPhotoSsim: z.number().optional(),
  edgeStructureScore: z.number().optional(),
  paletteHarmonyScore: z.number().optional(),
  globalDeltaE: z.number(),
  passedTarget: z.boolean(),
  repairRounds: z.number().int().min(0),
  photoLockedMode: z.enum(['exact-web', 'swapped-web', 'zero-crop-native', 'blueprint']).optional(),
});
export type FidelityReport = z.infer<typeof FidelityReportSchema>;

export const SlideVlmAuditSchema = z.object({
  plannerStatus: z.enum(['ok', 'override', 'failed', 'skipped']),
  authoritativeMode: z.enum(['vlm-director', 'cv-offline-fallback']).optional(),
  /** New decks strictly emit `'vlm-full' | 'vlm-failed'`; `'offline-skeleton'` is retained solely for reading legacy persisted JSONs. */
  qualityTier: z.enum(['vlm-full', 'vlm-failed', 'offline-skeleton']).optional(),
  usedVlmFirstEngine: z.boolean().optional(),
  visionModelUsed: z.string().optional(),
  i2iEnabled: z.boolean().optional(),
  assetStrategy: z
    .enum(['zero-i2i-native', 'web-photo-hybrid', 'i2i-asset-sheet', 'clean-plate-plus-sprites'])
    .optional(),
  visualStyle: z.string().optional(),
  backdropMode: z.string().optional(),
  allowWebSearch: z.boolean().optional(),
  plannedAssetCount: z.number().int().min(0).optional(),
  snappedAssetCount: z.number().int().min(0).optional(),
  vetoedBoxCount: z.number().int().min(0).optional(),
  vetoedPanelCount: z.number().int().min(0).optional(),
  nativeChartCount: z.number().int().min(0).optional(),
  nativeTableCount: z.number().int().min(0).optional(),
  curatedWebPhotoCount: z.number().int().min(0).optional(),
  curatedWebRejectedCount: z.number().int().min(0).optional(),
  designMemoryHarmonizedCount: z.number().int().min(0).optional(),
  plannedTypographyCount: z.number().int().min(0).optional(),
  typographySystem: z
    .object({
      headingStyle: z.string().optional(),
      bodyStyle: z.string().optional(),
      numeralStyle: z.string().optional(),
      kickerStyle: z.string().optional(),
    })
    .optional(),
  plannerError: z.string().optional(),
  refineStatus: z.enum(['ok', 'unified', 'failed', 'skipped']).optional(),
  refineDroppedCount: z.number().int().min(0).optional(),
  refineError: z.string().optional(),
  visionQaStatus: z.enum(['applied', 'passed', 'rolled-back', 'failed', 'skipped']).optional(),
  visionQaRounds: z.number().int().min(0).optional(),
  visionQaScore: z.number().optional(),
  visionQaPatches: z.number().int().min(0).optional(),
  visionQaDropped: z.number().int().min(0).optional(),
  visionQaAdded: z.number().int().min(0).optional(),
  visionQaReextracted: z.number().int().min(0).optional(),
  visionQaImageModeFixes: z.number().int().min(0).optional(),
  visionQaRollbackReason: z.string().optional(),
  visionQaError: z.string().optional(),
  visualSlidePlanSummary: z
    .object({
      layoutPattern: z.string().optional(),
      visualStyle: z.string().optional(),
      assetStrategy: z.string().optional(),
      backdropMode: z.string().optional(),
      backgroundColorHex: z.string().optional(),
      nativeChromePresent: z.boolean().optional(),
      foregroundAssetCount: z.number().int().min(0).optional(),
      nativeVectorCount: z.number().int().min(0).optional(),
      scrimZoneCount: z.number().int().min(0).optional(),
      dropBoxTags: z.array(z.string()).optional(),
      dropPanelTags: z.array(z.string()).optional(),
    })
    .optional(),
});
export type SlideVlmAudit = z.infer<typeof SlideVlmAuditSchema>;

export const DeckVisualPlanAuditSchema = z.object({
  status: z.enum(['ok', 'failed', 'skipped']),
  /** New decks strictly emit `'vlm-full' | 'vlm-failed'`; `'offline-skeleton'` is retained solely for reading legacy persisted JSONs. */
  qualityTier: z.enum(['vlm-full', 'vlm-failed', 'offline-skeleton']).optional(),
  visionModelUsed: z.string().optional(),
  visualStyle: z.string().optional(),
  allowWebSearchDefault: z.boolean().optional(),
  sharedFrameSlideIndices: z.array(z.number().int()).optional(),
  headerFontFamily: z.string().optional(),
  headerFontSizePx: z.number().optional(),
  designMemoryLockedFromSlides: z.array(z.number().int()).optional(),
  lockedCardRadiusPx: z.number().optional(),
  lockedNumeralStyle: z.string().optional(),
  lockedChromeMemory: z
    .object({
      hasHeader: z.boolean().optional(),
      hasFooter: z.boolean().optional(),
      headerHeightPx: z.number().optional(),
      footerHeightPx: z.number().optional(),
      headerTextColorHex: z.string().optional(),
      footerTextColorHex: z.string().optional(),
      hasHeaderRule: z.boolean().optional(),
      hasFooterRule: z.boolean().optional(),
      progressBarStyle: z.string().optional(),
    })
    .optional(),
  error: z.string().optional(),
});
export type DeckVisualPlanAudit = z.infer<typeof DeckVisualPlanAuditSchema>;

export const FreeformCanvasSpecSchema = z.object({
  backgroundDataUrl: z.string().optional(),
  backgroundColor: z.string().optional(),
  backgroundSource: z.enum(['web', 'ai', 'blueprint', 'svg', 'upload']).optional(),
  backgroundSourceUrl: z.string().optional(),
  backgroundSourceHost: z.string().optional(),
  originalPreviewUrl: z.string().optional(),
  fidelityReport: FidelityReportSchema.optional(),
  vlmAudit: SlideVlmAuditSchema.optional(),
  cleanTextRemovalSource: z
    .enum([
      'gemini-i2i',
      'opencv-inpaint',
      'declarative-unlock',
      'vlm-decompile',
      'anchor-fallback',
      'storyboard-grid-slice',
      'storyboard-forward-dsl',
      'hybrid-v2',
    ])
    .optional(),
  elements: z.array(FreeformElementSchema),
});

export type FreeformCanvasSpec = z.infer<typeof FreeformCanvasSpecSchema>;

export const SlideSpecSchema = z.object({
  id: z.string(),
  archetype: SlideArchetypeSchema,
  sourceArchetype: SlideArchetypeSchema.optional(),
  generationMode: CreationModeSchema.optional(),
  masterChrome: MasterChromeModeSchema.optional(),
  kicker: z.string().optional(),
  headerRight: z.string().optional(),
  pageNumberLabel: z.string().optional(),
  title: z.string(),
  subtitle: z.string().optional(),
  takeaway: z.string().optional(),
  speakerNotes: z.string().optional(),
  items: z.array(SlideItemSchema).optional(),
  chart: SlideChartSchema.optional(),
  table: SlideTableSchema.optional(),
  visual: SlideVisualSchema.optional(),
  freeform: FreeformCanvasSpecSchema.optional(),
  fontScale: z.number().min(0.7).max(1.3).optional(),
});

export type SlideSpec = z.infer<typeof SlideSpecSchema>;

export const OutlineSlideSchema = z.object({
  id: z.string(),
  order: z.number().int().min(1),
  archetype: SlideArchetypeSchema,
  title: z.string(),
  purpose: z.string(),
  keyPoints: z.array(z.string()),
  needsVisual: z.boolean().default(false),
  visualIdea: z.string().optional(),
  needsChart: z.boolean().optional(),
  needsTable: z.boolean().optional(),
});

export type OutlineSlide = z.infer<typeof OutlineSlideSchema>;

export const DeckOutlineSchema = z.object({
  title: z.string(),
  subtitle: z.string().optional(),
  audience: z.string().optional(),
  language: z.enum(['zh-CN', 'en-US']).default('zh-CN'),
  themeId: ThemeIdSchema.default('auto-adaptive'),
  contentDensity: ContentDensitySchema.optional(),
  customStylePrompt: z.string().optional(),
  artDirection: DesignSystemSchema.optional(),
  slides: z.array(OutlineSlideSchema).min(1),
});

export type DeckOutline = z.infer<typeof DeckOutlineSchema>;

export const DeckSpecSchema = z.object({
  id: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  language: z.enum(['zh-CN', 'en-US']).default('zh-CN'),
  themeId: ThemeIdSchema,
  creationMode: CreationModeSchema.optional(),
  contentDensity: ContentDensitySchema.optional(),
  designSystem: DesignSystemSchema,
  assets: z.record(DeckAssetSchema).optional(),
  visualPlanAudit: DeckVisualPlanAuditSchema.optional(),
  slides: z.array(SlideSpecSchema).min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type DeckSpec = z.infer<typeof DeckSpecSchema>;

export interface LayoutAuditWarning {
  elementId: string;
  issue: string;
  resolved: boolean;
}

export interface LayoutAudit {
  slideId: string;
  slideIndex: number;
  overflowFixedCount: number;
  remainingOverflows: number;
  warnings: LayoutAuditWarning[];
}
