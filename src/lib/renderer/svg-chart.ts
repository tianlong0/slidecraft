import type { DesignSystem, SlideChart } from '@/lib/schema/slide-spec';
import { buildCssFontStack } from '@/lib/renderer/slide-html';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pickNiceStepFactor(norm: number): number {
  if (norm <= 1) return 1;
  if (norm <= 1.5) return 1.5;
  if (norm <= 2) return 2;
  if (norm <= 2.5) return 2.5;
  if (norm <= 3) return 3;
  if (norm <= 5) return 5;
  if (norm <= 6) return 6;
  return 10;
}

export function computeNiceYAxis(
  rawMaxInput: number,
  targetTicks = 4,
): { maxVal: number; step: number; ticks: number[] } {
  const safeMax = Number.isFinite(rawMaxInput) && rawMaxInput > 0 ? rawMaxInput : 10;
  const roughStep = safeMax / Math.max(2, targetTicks);
  const mag = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const norm = roughStep / mag;
  const niceFactor = pickNiceStepFactor(norm);
  const step = niceFactor * mag;
  const tickCount = Math.max(2, Math.ceil(safeMax / step));
  const maxVal = Number((step * tickCount).toFixed(10));
  const ticks = Array.from({ length: tickCount + 1 }, (_, i) =>
    Number((step * i).toFixed(10)),
  );
  return { maxVal, step, ticks };
}

export function computeNiceYAxisRange(
  rawMinInput: number,
  rawMaxInput: number,
  targetTicks = 4,
): { minVal: number; maxVal: number; step: number; ticks: number[] } {
  const safeMin = Number.isFinite(rawMinInput) ? rawMinInput : 0;
  const safeMax = Number.isFinite(rawMaxInput) ? rawMaxInput : 10;
  if (safeMin >= 0) {
    const pos = computeNiceYAxis(safeMax > 0 ? safeMax : 10, targetTicks);
    return { minVal: 0, ...pos };
  }
  const upper = Math.max(0, safeMax);
  const rawSpan = Math.max(1e-6, upper - safeMin);
  const roughStep = rawSpan / Math.max(2, targetTicks);
  const mag = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const norm = roughStep / mag;
  const niceFactor = pickNiceStepFactor(norm);
  const step = niceFactor * mag;
  const minIdx = Math.floor(safeMin / step);
  const maxIdx = Math.max(0, Math.ceil(upper / step));
  const minVal = Number((step * minIdx).toFixed(10));
  const maxVal = Number((step * maxIdx).toFixed(10));
  const ticks: number[] = [];
  for (let k = minIdx; k <= maxIdx; k++) {
    ticks.push(Number((step * k).toFixed(10)));
  }
  return { minVal, maxVal, step, ticks };
}

function formatTickLabel(val: number): string {
  if (!Number.isFinite(val)) return '0';
  if (Math.abs(val) < 1e-9) return '0';
  return Number(val.toFixed(6)).toString();
}

function parseRgbChannels(hex: string): [number, number, number] | null {
  const norm = normalizeChartHex(hex);
  if (!norm) return null;
  return [
    parseInt(norm.slice(1, 3), 16),
    parseInt(norm.slice(3, 5), 16),
    parseInt(norm.slice(5, 7), 16),
  ];
}

function mixChartHex(hexA: string, hexB: string, ratioB: number): string {
  const a = parseRgbChannels(hexA);
  const b = parseRgbChannels(hexB);
  if (!a || !b) return normalizeChartHex(hexA) || '#64748B';
  const t = Math.max(0, Math.min(1, ratioB));
  const r = Math.round(a[0] * (1 - t) + b[0] * t);
  const g = Math.round(a[1] * (1 - t) + b[1] * t);
  const bl = Math.round(a[2] * (1 - t) + b[2] * t);
  return `#${[r, g, bl].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

function rgbDist(hexA: string, hexB: string): number {
  const a = parseRgbChannels(hexA);
  const b = parseRgbChannels(hexB);
  if (!a || !b) return 999;
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function getHarmonicChartColors(ds: DesignSystem): string[] {
  const accent = normalizeChartHex(ds.palette.accent) || '#2563EB';
  const accentAlt = normalizeChartHex(ds.palette.accentAlt) || '#0EA5E9';
  const gradientTo = normalizeChartHex(ds.palette.gradientTo) || accentAlt;
  const surface = normalizeChartHex(ds.palette.surface) || (ds.isDark ? '#111827' : '#FFFFFF');
  const textPrimary =
    normalizeChartHex(ds.palette.textPrimary) || (ds.isDark ? '#F8FAFC' : '#111827');
  const textMuted =
    normalizeChartHex(ds.palette.textMuted) || (ds.isDark ? '#94A3B8' : '#64748B');

  let fourth = textMuted;
  if (rgbDist(fourth, surface) < 75) {
    fourth = mixChartHex(fourth, textPrimary, 0.4);
  }
  if (
    rgbDist(fourth, accent) < 42 ||
    rgbDist(fourth, accentAlt) < 42 ||
    rgbDist(fourth, gradientTo) < 42
  ) {
    fourth = mixChartHex(textMuted, surface, ds.isDark ? 0.25 : 0.2);
  }

  const tintAnchor = ds.isDark ? '#FFFFFF' : surface;
  let fifth = mixChartHex(accent, tintAnchor, ds.isDark ? 0.36 : 0.42);
  if (rgbDist(fifth, accent) < 55 || rgbDist(fifth, surface) < 55) {
    fifth = mixChartHex(accentAlt, tintAnchor, ds.isDark ? 0.36 : 0.42);
  }

  return [accent, accentAlt, gradientTo, fourth, fifth];
}

function getSeriesColors(ds: DesignSystem): string[] {
  return getHarmonicChartColors(ds);
}

function normalizeChartHex(raw: string): string | null {
  const stripped = String(raw || '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{6}$/i.test(stripped)) return `#${stripped.toUpperCase()}`;
  if (/^[0-9a-f]{3}$/i.test(stripped)) {
    return `#${stripped
      .split('')
      .map((c) => c + c)
      .join('')
      .toUpperCase()}`;
  }
  return null;
}

function resolveSeriesColors(chart: SlideChart, ds: DesignSystem): string[] {
  const fallback = getSeriesColors(ds);
  if (!chart.seriesColors || chart.seriesColors.length === 0) return fallback;
  const custom = chart.seriesColors
    .map((c) => normalizeChartHex(c))
    .filter((c): c is string => Boolean(c));
  return custom.length > 0 ? [...custom, ...fallback] : fallback;
}

function pickContrastLabelHex(bgHex: string): string {
  const norm = normalizeChartHex(bgHex);
  if (!norm) return '#FFFFFF';
  const cWhite = wcagContrastRatioHex('#FFFFFF', norm);
  const cDark = wcagContrastRatioHex('#0B0F17', norm);
  if (cWhite >= cDark && cWhite >= 4.5) return '#FFFFFF';
  if (cDark >= 4.5) return '#0B0F17';
  return wcagContrastRatioHex('#FFFFFF', norm) >= wcagContrastRatioHex('#000000', norm)
    ? '#FFFFFF'
    : '#000000';
}

function relativeLuminanceHex(hex: string): number | null {
  const rgb = parseRgbChannels(hex);
  if (!rgb) return null;
  const toLinear = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
}

function wcagContrastRatioHex(hexA: string, hexB: string): number {
  const lA = relativeLuminanceHex(hexA);
  const lB = relativeLuminanceHex(hexB);
  if (lA === null || lB === null) return 1;
  const hi = Math.max(lA, lB);
  const lo = Math.min(lA, lB);
  return (hi + 0.05) / (lo + 0.05);
}

function resolveAccessibleChartInk(
  preferredHex: string,
  ds: DesignSystem,
  surfaceBgHex?: string,
): string {
  const bg =
    normalizeChartHex(surfaceBgHex || '') ||
    normalizeChartHex(ds.palette.surface) ||
    normalizeChartHex(ds.palette.bg) ||
    (ds.isDark ? '#111827' : '#FFFFFF');
  const candidates = [
    normalizeChartHex(preferredHex),
    normalizeChartHex(ds.palette.textSecondary),
    normalizeChartHex(ds.palette.textPrimary),
  ].filter((c): c is string => Boolean(c));
  for (const cand of candidates) {
    if (wcagContrastRatioHex(cand, bg) >= 4.5) return cand;
  }
  return wcagContrastRatioHex('#FFFFFF', bg) >= wcagContrastRatioHex('#111827', bg)
    ? '#FFFFFF'
    : '#111827';
}

/**
 * Resolves a subtle yet clearly visible chart gridline hex against the actual enclosing card/surface
 * fill (shared between HTML SVG and native OOXML `<c:majorGridlines>` for 1:1 parity).
 * When `borderHex` is too close to `surfaceBgHex` (`rgbDist < 32` or contrast `< 1.35:1`),
 * synthesizes a hue-preserving lightened (dark surface) or darkened (light surface) stroke hex.
 */
export function resolveChartGridlineHex(
  borderHex: string | undefined,
  surfaceBgHex: string | undefined,
  isDarkHint?: boolean,
): string {
  const surface =
    normalizeChartHex(surfaceBgHex || '') || (isDarkHint ? '#111827' : '#FFFFFF');
  const border = normalizeChartHex(borderHex || '');
  if (
    border &&
    rgbDist(border, surface) >= 32 &&
    wcagContrastRatioHex(border, surface) >= 1.35
  ) {
    return border;
  }
  const lum = relativeLuminanceHex(surface);
  const isDarkSurface = lum !== null ? lum < 0.25 : Boolean(isDarkHint);
  const target = isDarkSurface ? '#FFFFFF' : '#000000';
  let best = mixChartHex(surface, target, isDarkSurface ? 0.16 : 0.18);
  for (let t = isDarkSurface ? 0.16 : 0.18; t <= 0.44; t += 0.04) {
    const cand = mixChartHex(surface, target, t);
    best = cand;
    if (rgbDist(cand, surface) >= 40 && wcagContrastRatioHex(cand, surface) >= 1.48) {
      break;
    }
  }
  return best;
}

function estimateLabelUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f]/.test(ch)) units += 1.02;
    else if (/[A-Z]/.test(ch)) units += 0.66;
    else units += 0.56;
  }
  return units;
}

function wrapRadialCategoryLabel(raw: string, maxSingleUnits: number): string[] {
  const text = String(raw || '').trim();
  if (!text) return [];
  const totalUnits = estimateLabelUnits(text);
  if (totalUnits <= maxSingleUnits || text.length <= 4) {
    return [text];
  }
  const chars = Array.from(text);
  const len = chars.length;
  const targetUnits = totalUnits * 0.52;
  let bestSplit = -1;
  let bestScore = Infinity;
  let accUnits = 0;
  for (let i = 0; i < len - 1; i++) {
    accUnits += estimateLabelUnits(chars[i]);
    if (i < 1 || i > len - 3) continue;
    const ch = chars[i];
    const nextCh = chars[i + 1];
    const dist = Math.abs(accUnits - targetUnits);
    if (/[\s/／·•・、,，\-–—]/.test(ch)) {
      const score = dist * 0.45;
      if (score < bestScore) {
        bestScore = score;
        bestSplit = i + 1;
      }
    } else if (/[与及和的]/.test(ch) && i >= 2 && len - (i + 1) >= 2) {
      const score = dist * 0.55;
      if (score < bestScore) {
        bestScore = score;
        bestSplit = i + 1;
      }
    } else if (nextCh === '(' || nextCh === '（') {
      const score = dist * 0.6;
      if (score < bestScore) {
        bestScore = score;
        bestSplit = i + 1;
      }
    }
  }
  if (bestSplit < 0) {
    let running = 0;
    bestSplit = Math.ceil(len / 2);
    for (let i = 0; i < len - 1; i++) {
      running += estimateLabelUnits(chars[i]);
      if (running >= targetUnits) {
        bestSplit = Math.max(2, Math.min(len - 2, i + 1));
        break;
      }
    }
  }
  const line1 = chars.slice(0, bestSplit).join('').trim();
  const line2 = chars.slice(bestSplit).join('').trim();
  return line1 && line2 ? [line1, line2] : [text];
}

export interface ChartTitleCheckTextLike {
  id?: string;
  kind?: string;
  type?: string;
  hidden?: boolean;
  text?: string;
  plainText?: string;
  paragraphs?: Array<{ runs?: Array<{ text?: string }> }>;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

const COMPACT_BAR_LABEL_UNIT_TOKENS = new Set(['%', '％', 'x', 'X', '×', '倍', '°', '℃', '°C']);

/**
 * Shared HTML SVG <-> OOXML bar data-label unit policy.
 * Pure deterministic execution of Stage-1 VLM's `chart.showUnitInDataLabels`
 * (defaulting when unset to compact suffix symbols only; multi-char verbose word units belong in chart title/axis).
 */
export function resolveBarDataLabelUnitPolicy(
  chart: Pick<SlideChart, 'unit' | 'barDir' | 'showUnitInDataLabels'>,
): { appendUnitToBarDataLabel: boolean; effectiveUnitStr: string } {
  const unit = (chart.unit || '').trim();
  if (!unit) {
    return { appendUnitToBarDataLabel: false, effectiveUnitStr: '' };
  }
  if (typeof chart.showUnitInDataLabels === 'boolean') {
    return {
      appendUnitToBarDataLabel: chart.showUnitInDataLabels,
      effectiveUnitStr: chart.showUnitInDataLabels ? unit : '',
    };
  }
  const isCompactDefault =
    COMPACT_BAR_LABEL_UNIT_TOKENS.has(unit) ||
    (chart.barDir === 'bar' && unit.length <= 6) ||
    (!/[\u4e00-\u9fff]/.test(unit) && unit.length <= 4);
  return {
    appendUnitToBarDataLabel: isCompactDefault,
    effectiveUnitStr: isCompactDefault ? unit : '',
  };
}

function normalizeChartTitleKey(raw: string, stripTrailingUnit = true): string {
  let s = String(raw || '').trim();
  if (stripTrailingUnit) {
    s = s.replace(/[（(][^）)]{1,12}[）)]\s*$/g, '');
  }
  return s
    .replace(/[\s·•・—\-–―─━:：,，、;；.。!！?？"'“”‘’()（）【】[\]「」『』《》|｜/／%％]+/g, '')
    .toLowerCase();
}

/**
 * Returns true if any separate text element on the slide already displays `chartEl.chart.title`
 * (normalized exact or bounded substring match, ignoring trailing unit parentheses like "（%）"/"（GWh）").
 */
export function hasSeparateChartTitleText(
  elements: ReadonlyArray<ChartTitleCheckTextLike> | undefined,
  chartEl: { id?: string; x: number; y: number; w: number; h: number; chart?: SlideChart },
): boolean {
  const rawTitle = chartEl.chart?.title?.trim();
  if (!rawTitle || !elements || elements.length === 0) return false;
  const normTitle = normalizeChartTitleKey(rawTitle, true);
  const normTitleFull = normalizeChartTitleKey(rawTitle, false);
  const matchTitle = normTitle.length >= 2 ? normTitle : normTitleFull;
  if (matchTitle.length < 2) return false;

  for (const el of elements) {
    if (el.id && chartEl.id && el.id === chartEl.id) continue;
    const isText = el.kind === 'text' || el.type === 'text';
    if (!isText) continue;
    const plain = (
      el.paragraphs && el.paragraphs.length > 0
        ? el.paragraphs
            .map((p) => (p.runs || []).map((r) => r.text || '').join(''))
            .join(' ')
        : el.text || ''
    ).trim();
    if (!plain) continue;
    const normText = normalizeChartTitleKey(plain, true);
    const normTextFull = normalizeChartTitleKey(plain, false);
    if (!normText && !normTextFull) continue;

    if (
      normText === matchTitle ||
      normTextFull === normTitleFull ||
      (normTitle.length >= 2 && normTextFull === normTitle)
    ) {
      return true;
    }
    if (
      matchTitle.length >= 4 &&
      normText.includes(matchTitle) &&
      normText.length <= Math.max(40, Math.round(matchTitle.length * 2.2))
    ) {
      return true;
    }
    if (
      normText.length >= 4 &&
      matchTitle.includes(normText) &&
      normText.length >= Math.round(matchTitle.length * 0.65)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Decides whether a native chart element should render its own inline `chart.title`:
 * requires non-empty title, non-tiny chart box (>= 240x180), and no duplicate separate text box on the slide.
 */
export function shouldShowInlineChartTitle(
  chartEl: { id?: string; x: number; y: number; w: number; h: number; chart?: SlideChart },
  elements?: ReadonlyArray<ChartTitleCheckTextLike>,
): boolean {
  const rawTitle = chartEl.chart?.title?.trim();
  if (!rawTitle) return false;
  if (chartEl.w < 240 || chartEl.h < 180) return false;
  return !hasSeparateChartTitleText(elements, chartEl);
}

export function renderSvgChartPreview(
  chart: SlideChart,
  ds: DesignSystem,
  width = 680,
  height = 410,
  options?: { showTitle?: boolean; surfaceBgHex?: string },
): string {
  const colors = resolveSeriesColors(chart, ds);
  const labels = chart.labels || [];
  const series = chart.series || [];
  if (labels.length === 0 || series.length === 0) {
    return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg"></svg>`;
  }

  const effectiveSurfaceBg =
    normalizeChartHex(options?.surfaceBgHex || '') ||
    normalizeChartHex(ds.palette.surface) ||
    normalizeChartHex(ds.palette.bg) ||
    (ds.isDark ? '#111827' : '#FFFFFF');
  const gridStrokeHex = resolveChartGridlineHex(ds.palette.border, effectiveSurfaceBg, ds.isDark);
  const legendInk = resolveAccessibleChartInk(ds.palette.textSecondary, ds, effectiveSurfaceBg);
  const toSafeSvgFontFamily = (rawFont: string | undefined): string =>
    buildCssFontStack(rawFont || ds.typography.bodyFont || 'Microsoft YaHei', ds)
      .replace(/&quot;/g, "'")
      .replace(/"/g, "'");
  const bodyChartFontStack = toSafeSvgFontFamily(ds.typography.bodyFont);
  const titleChartFontStack = toSafeSvgFontFamily(
    ds.typography.headingFont || ds.typography.bodyFont,
  );

  const showLegend = chart.showLegend ?? true;
  const showDataLabels = chart.showDataLabels ?? true;
  const isCompact = width <= 320 || height <= 210;
  const titleText = options?.showTitle && chart.title ? chart.title.trim() : '';
  const renderTitle = titleText.length > 0;
  const baseTitleFs = isCompact ? 12.5 : width >= 480 ? 16 : 15;
  const availTitleW = Math.max(80, width - (isCompact ? 16 : 28));
  const estTitleW = renderTitle ? estimateLabelUnits(titleText) * baseTitleFs : 0;
  const titleFs =
    renderTitle && estTitleW > availTitleW
      ? Math.max(11, Number(((availTitleW / Math.max(1, estTitleW)) * baseTitleFs).toFixed(1)))
      : baseTitleFs;
  const titleFill = renderTitle
    ? resolveAccessibleChartInk(ds.palette.textPrimary, ds, effectiveSurfaceBg)
    : '';
  const titleY = isCompact ? 16 : 23;
  const titleReserveH = renderTitle ? (isCompact ? 24 : 36) : 0;
  const titleSvg = renderTitle
    ? `<text x="${(width * 0.5).toFixed(1)}" y="${titleY}" text-anchor="middle" fill="${titleFill}" font-size="${titleFs}" font-weight="700" font-family="${titleChartFontStack}">${escapeXml(titleText)}</text>`
    : '';

  const padTop = isCompact ? 32 : 36;
  const padRight = isCompact ? 10 : 24;
  const padBottom = isCompact ? 24 : 58;
  const padLeft = isCompact ? 30 : 56;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = Math.max(40, height - padTop - titleReserveH - padBottom);

  const buildTopLegend = (startX: number, availW: number): string => {
    if (!showLegend) return '';
    const legendStepX = isCompact
      ? Math.max(58, Math.min(86, Math.floor(availW / Math.max(1, series.length))))
      : Math.max(96, Math.min(145, Math.floor(availW / Math.max(1, series.length))));
    return series
      .map((s, idx) => {
        const color = colors[idx % colors.length];
        const lx = startX + idx * legendStepX;
        return `
        <rect x="${lx}" y="${titleReserveH + (isCompact ? 4 : 10)}" width="${isCompact ? 7 : 10}" height="${isCompact ? 7 : 10}" rx="2" fill="${color}"/>
        <text x="${lx + (isCompact ? 10 : 16)}" y="${titleReserveH + (isCompact ? 11 : 19)}" fill="${legendInk}" font-size="${isCompact ? 9.5 : 12}" font-family="${bodyChartFontStack}">${escapeXml(s.name)}</text>
      `;
      })
      .join('');
  };

  if (chart.type === 'pie' || chart.type === 'doughnut') {
    const rawVals = series[0]?.values || [];
    const values = Array.from({ length: labels.length }, (_, i) => {
      const rv = rawVals[i];
      return typeof rv === 'number' && Number.isFinite(rv) ? Math.max(0, rv) : 0;
    });
    const total = values.reduce((a, b) => a + b, 0) || 1;
    const rawLegendPos = (
      chart as SlideChart & { legendPos?: 'top' | 'bottom' | 'left' | 'right' | 't' | 'b' | 'l' | 'r' }
    ).legendPos;
    const useBottomLegend =
      showLegend &&
      (rawLegendPos === 'bottom' ||
        rawLegendPos === 'b' ||
        width / Math.max(1, height) <= 1.28);
    const useRightLegend = showLegend && !useBottomLegend;

    const unitTrimmed = (chart.unit || '').trim();
    const isPercentUnit = unitTrimmed === '%' || unitTrimmed === '％';

    const topOff = titleReserveH;
    const effRadialH = Math.max(80, height - topOff);
    const useRadialCalloutLabels = !showLegend && showDataLabels;
    let cx: number;
    let cy: number;
    let r: number;
    if (!showLegend) {
      cx = width * 0.5;
      cy = topOff + effRadialH * 0.5;
      if (showDataLabels) {
        const sideMargin = isCompact
          ? Math.min(68, width * 0.25)
          : Math.min(118, Math.max(84, width * 0.215));
        const vertMargin = isCompact
          ? Math.min(36, effRadialH * 0.2)
          : Math.min(62, Math.max(46, effRadialH * 0.165));
        r = Math.max(32, Math.min(width * 0.5 - sideMargin, effRadialH * 0.5 - vertMargin));
      } else {
        r = Math.min(Math.max(40, width - 28), Math.max(40, effRadialH - 28)) * 0.44;
      }
    } else if (useBottomLegend) {
      cx = width * 0.5;
      cy = topOff + (effRadialH - 48) * 0.5;
      const availW = Math.max(40, width - (showDataLabels ? (isCompact ? 56 : 76) : 28));
      const availH = Math.max(40, effRadialH - 48 - (showDataLabels ? (isCompact ? 32 : 44) : 20));
      r = Math.min(availW, availH) * 0.44;
    } else {
      cx = width * 0.36;
      cy = topOff + effRadialH * 0.53;
      r = Math.min(plotW, plotH) * 0.42;
    }
    const innerR = chart.type === 'doughnut' ? r * 0.56 : 0;
    const ringW = innerR > 0 ? r - innerR : r * 0.65;
    const midR = innerR > 0 ? (r + innerR) * 0.5 : r * 0.62;
    const outsideInk = resolveAccessibleChartInk(ds.palette.textPrimary, ds, effectiveSurfaceBg);

    interface RadialOutsideCallout {
      fill: string;
      cosA: number;
      sinA: number;
      lines: string[];
      zone: 'top' | 'bottom' | 'left' | 'right';
      tx0: number;
      ty0: number;
      tx1: number;
      ty1: number;
      y: number;
      fs: number;
      lineH: number;
      blockW: number;
      blockH: number;
    }
    const radialCallouts: RadialOutsideCallout[] = [];
    const baseCalloutLabelFs = isCompact ? 10 : 12;
    const pctInsideFs = isCompact ? 10 : Math.min(13.5, Math.max(10.5, Number((ringW * 0.25).toFixed(1))));

    let currentAngle = -Math.PI / 2;
    const sliceLabels: string[] = [];
    const calloutFs = isCompact ? 10 : 12.5;
    const slices = values
      .map((v, i) => {
        if (v <= 0) return '';
        const fill = colors[i % colors.length];
        const angle = (v / total) * Math.PI * 2;
        const pct = Math.round((v / total) * 100);
        const rawValText = !unitTrimmed || isPercentUnit ? `${pct}%` : `${v}${unitTrimmed}`;
        const calloutText = escapeXml(rawValText);
        const rawCatLabel = String(labels[i] || '').trim();
        if (angle >= Math.PI * 1.999) {
          currentAngle += angle;
          if (!useRightLegend && showDataLabels) {
            const singleY = innerR > 0 ? Math.max(topOff + 14, cy - r - 8) : cy + 4;
            const singleFill = innerR > 0 ? outsideInk : pickContrastLabelHex(fill);
            const singleText =
              useRadialCalloutLabels && rawCatLabel
                ? `${escapeXml(rawCatLabel)} ${calloutText}`
                : calloutText;
            sliceLabels.push(
              `<text x="${cx.toFixed(1)}" y="${singleY.toFixed(1)}" text-anchor="middle" fill="${singleFill}" font-size="${calloutFs}" font-weight="700" font-family="${bodyChartFontStack}">${singleText}</text>`,
            );
          }
          if (innerR > 0) {
            const ringPath = `M ${cx - r} ${cy} A ${r} ${r} 0 1 0 ${cx + r} ${cy} A ${r} ${r} 0 1 0 ${cx - r} ${cy} Z M ${cx - innerR} ${cy} A ${innerR} ${innerR} 0 1 1 ${cx + innerR} ${cy} A ${innerR} ${innerR} 0 1 1 ${cx - innerR} ${cy} Z`;
            return `<path d="${ringPath}" fill="${fill}" fill-rule="evenodd" stroke="${effectiveSurfaceBg}" stroke-width="2"/>`;
          }
          return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="${effectiveSurfaceBg}" stroke-width="2"/>`;
        }
        const endAngle = currentAngle + angle;
        const midAngle = currentAngle + angle * 0.5;
        const largeArc = angle > Math.PI ? 1 : 0;
        const x1 = cx + r * Math.cos(currentAngle);
        const y1 = cy + r * Math.sin(currentAngle);
        const x2 = cx + r * Math.cos(endAngle);
        const y2 = cy + r * Math.sin(endAngle);

        let d: string;
        if (innerR > 0) {
          const ix1 = cx + innerR * Math.cos(endAngle);
          const iy1 = cy + innerR * Math.sin(endAngle);
          const ix2 = cx + innerR * Math.cos(currentAngle);
          const iy2 = cy + innerR * Math.sin(currentAngle);
          d = `M ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} L ${ix1} ${iy1} A ${innerR} ${innerR} 0 ${largeArc} 0 ${ix2} ${iy2} Z`;
        } else {
          d = `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} Z`;
        }
        if (useRadialCalloutLabels) {
          const cosA = Math.cos(midAngle);
          const sinA = Math.sin(midAngle);
          const arcLen = angle * midR;
          const pctEstW = estimateLabelUnits(rawValText) * pctInsideFs;
          const canPlacePctInside =
            ringW >= 28 && pct >= 7 && arcLen >= pctEstW + 8 && ringW >= pctInsideFs + 10;
          if (canPlacePctInside) {
            const px = cx + midR * cosA;
            const py = cy + midR * sinA;
            const pctInk = pickContrastLabelHex(fill);
            sliceLabels.push(
              `<text x="${px.toFixed(1)}" y="${py.toFixed(1)}" text-anchor="middle" dominant-baseline="central" fill="${pctInk}" font-size="${pctInsideFs}" font-weight="700" font-family="${bodyChartFontStack}">${calloutText}</text>`,
            );
          }
          const outsideText = canPlacePctInside
            ? rawCatLabel
            : rawCatLabel
              ? `${rawCatLabel} ${rawValText}`
              : rawValText;
          if (outsideText) {
            const isPole = Math.abs(cosA) < 0.22;
            const zone: RadialOutsideCallout['zone'] = isPole
              ? sinA > 0
                ? 'bottom'
                : 'top'
              : cosA >= 0
                ? 'right'
                : 'left';
            const maxSingleUnits = isPole
              ? isCompact
                ? 5.5
                : 7.0
              : Math.abs(sinA) >= 0.85
                ? isCompact
                  ? 6.0
                  : 7.6
                : isCompact
                  ? 5.0
                  : 6.2;
            const lines = wrapRadialCategoryLabel(outsideText, maxSingleUnits);
            const elbowOff = isPole ? (isCompact ? 7 : 10) : isCompact ? 9 : 13;
            const tx0 = cx + (r + 3) * cosA;
            const ty0 = cy + (r + 3) * sinA;
            const tx1 = cx + (r + elbowOff) * cosA;
            const ty1 = cy + (r + elbowOff) * sinA;
            const lineH = Math.round(baseCalloutLabelFs * 1.28);
            const blockW = Math.max(...lines.map((ln) => estimateLabelUnits(ln) * baseCalloutLabelFs));
            const blockH = lines.length * lineH;
            radialCallouts.push({
              fill,
              cosA,
              sinA,
              lines,
              zone,
              tx0,
              ty0,
              tx1,
              ty1,
              y: ty1,
              fs: baseCalloutLabelFs,
              lineH,
              blockW,
              blockH,
            });
          }
        } else if (!useRightLegend && showDataLabels && angle >= 0.14) {
          const cosA = Math.cos(midAngle);
          const sinA = Math.sin(midAngle);
          const tickStartR = r + 3;
          const tickEndR = r + (isCompact ? 8 : 10);
          const labelDist = r + (Math.abs(cosA) > 0.25 ? (isCompact ? 11 : 14) : (isCompact ? 13 : 16));
          const anchor = cosA > 0.25 ? 'start' : cosA < -0.25 ? 'end' : 'middle';
          const tx0 = cx + tickStartR * cosA;
          const ty0 = cy + tickStartR * sinA;
          const tx1 = cx + tickEndR * cosA;
          const ty1 = cy + tickEndR * sinA;
          const rawLx = cx + labelDist * cosA;
          const rawLy = cy + labelDist * sinA + (sinA > 0.35 ? 6 : sinA < -0.35 ? 1 : 4);
          const maxCalloutY = useBottomLegend ? height - 48 : height - 6;
          const lx = Math.max(6, Math.min(width - 6, rawLx));
          const ly = Math.max(topOff + 13, Math.min(maxCalloutY, rawLy));
          sliceLabels.push(
            `<line x1="${tx0.toFixed(1)}" y1="${ty0.toFixed(1)}" x2="${tx1.toFixed(1)}" y2="${ty1.toFixed(1)}" stroke="${fill}" stroke-opacity="0.7" stroke-width="1.4"/>` +
              `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" fill="${ds.palette.textPrimary}" font-size="${calloutFs}" font-weight="700" font-family="${bodyChartFontStack}">${calloutText}</text>`,
          );
        }
        currentAngle = endAngle;
        return `<path d="${d}" fill="${fill}" stroke="${effectiveSurfaceBg}" stroke-width="2"/>`;
      })
      .join('');

    if (useRadialCalloutLabels && radialCallouts.length > 0) {
      // Reserve at most one pole item each for top and bottom (closest to vertical axis); route extras to left/right for Y-spread
      for (const pole of ['top', 'bottom'] as const) {
        const poleItems = radialCallouts
          .filter((c) => c.zone === pole)
          .sort((a, b) => Math.abs(a.cosA) - Math.abs(b.cosA));
        for (let k = 1; k < poleItems.length; k++) {
          poleItems[k].zone = poleItems[k].cosA >= 0 ? 'right' : 'left';
        }
      }

      const renderWrappedTextSvg = (
        lx: number,
        centerY: number,
        anchor: 'start' | 'end' | 'middle',
        item: RadialOutsideCallout,
      ): string => {
        const y0 = centerY - ((item.lines.length - 1) * item.lineH) * 0.5 + item.fs * 0.35;
        const tspans = item.lines
          .map(
            (ln, idx) =>
              `<tspan x="${lx.toFixed(1)}" y="${(y0 + idx * item.lineH).toFixed(1)}">${escapeXml(ln)}</tspan>`,
          )
          .join('');
        return `<text x="${lx.toFixed(1)}" y="${y0.toFixed(1)}" text-anchor="${anchor}" fill="${outsideInk}" font-size="${item.fs}" font-weight="600" font-family="${bodyChartFontStack}">${tspans}</text>`;
      };

      const yMin = topOff + 4;
      const yMax = height - 4;
      const minGap = 6;

      for (const item of radialCallouts.filter((c) => c.zone === 'top' || c.zone === 'bottom')) {
        const availW = Math.max(40, width - 12);
        if (item.blockW > availW) {
          item.fs = Math.max(9.5, Number(((availW / item.blockW) * item.fs).toFixed(1)));
          item.lineH = Math.round(item.fs * 1.28);
          item.blockW = Math.max(...item.lines.map((ln) => estimateLabelUnits(ln) * item.fs));
          item.blockH = item.lines.length * item.lineH;
        }
        const lx = Math.max(item.blockW * 0.5 + 6, Math.min(width - item.blockW * 0.5 - 6, item.tx1));
        const ly =
          item.zone === 'bottom'
            ? Math.min(yMax - item.blockH * 0.5, item.ty1 + 4 + item.blockH * 0.5)
            : Math.max(yMin + item.blockH * 0.5, item.ty1 - 4 - item.blockH * 0.5);
        sliceLabels.push(
          `<line x1="${item.tx0.toFixed(1)}" y1="${item.ty0.toFixed(1)}" x2="${item.tx1.toFixed(1)}" y2="${item.ty1.toFixed(1)}" stroke="${item.fill}" stroke-opacity="0.72" stroke-width="1.3"/>` +
            renderWrappedTextSvg(lx, ly, 'middle', item),
        );
      }

      for (const side of ['left', 'right'] as const) {
        const sideItems = radialCallouts
          .filter((c) => c.zone === side)
          .sort((a, b) => a.y - b.y);
        if (sideItems.length === 0) continue;

        // Forward pass (top -> bottom)
        sideItems[0].y = Math.max(yMin + sideItems[0].blockH * 0.5, sideItems[0].y);
        for (let k = 1; k < sideItems.length; k++) {
          const prev = sideItems[k - 1];
          const curr = sideItems[k];
          const minCenterY = prev.y + prev.blockH * 0.5 + minGap + curr.blockH * 0.5;
          if (curr.y < minCenterY) curr.y = minCenterY;
        }
        // Backward pass (bottom -> top)
        const last = sideItems[sideItems.length - 1];
        last.y = Math.min(yMax - last.blockH * 0.5, last.y);
        for (let k = sideItems.length - 2; k >= 0; k--) {
          const next = sideItems[k + 1];
          const curr = sideItems[k];
          const maxCenterY = next.y - next.blockH * 0.5 - minGap - curr.blockH * 0.5;
          if (curr.y > maxCenterY) curr.y = maxCenterY;
        }
        // Final top clamp
        sideItems[0].y = Math.max(yMin + sideItems[0].blockH * 0.5, sideItems[0].y);
        for (let k = 1; k < sideItems.length; k++) {
          const prev = sideItems[k - 1];
          const curr = sideItems[k];
          const minCenterY = prev.y + prev.blockH * 0.5 + minGap + curr.blockH * 0.5;
          if (curr.y < minCenterY) curr.y = Math.min(yMax - curr.blockH * 0.5, minCenterY);
        }

        for (const item of sideItems) {
          const dy = Math.abs(item.y - cy);
          const ringXClear = dy < r + 6 ? Math.sqrt(Math.max(0, (r + 6) * (r + 6) - dy * dy)) : 0;
          const isRight = side === 'right';
          let lx = isRight
            ? Math.max(item.tx1 + 5, cx + ringXClear + 8)
            : Math.min(item.tx1 - 5, cx - ringXClear - 8);
          const availW = Math.max(36, isRight ? width - 6 - lx : lx - 6);
          if (item.blockW > availW) {
            item.fs = Math.max(9.5, Number(((availW / item.blockW) * item.fs).toFixed(1)));
            item.lineH = Math.round(item.fs * 1.28);
            item.blockW = Math.max(...item.lines.map((ln) => estimateLabelUnits(ln) * item.fs));
            item.blockH = item.lines.length * item.lineH;
          }
          if (isRight) {
            lx = Math.max(cx + ringXClear + 4, Math.min(lx, width - 6 - item.blockW));
          } else {
            lx = Math.min(cx - ringXClear - 4, Math.max(lx, 6 + item.blockW));
          }
          const isStraight = Math.abs(item.y - item.ty1) <= 3 && Math.abs(lx - item.tx1) <= 10;
          let leaderSvg: string;
          if (isStraight) {
            leaderSvg = `<line x1="${item.tx0.toFixed(1)}" y1="${item.ty0.toFixed(1)}" x2="${item.tx1.toFixed(1)}" y2="${item.ty1.toFixed(1)}" stroke="${item.fill}" stroke-opacity="0.72" stroke-width="1.3"/>`;
          } else {
            const endX = isRight ? lx - 3 : lx + 3;
            const elbowX = isRight
              ? Math.min(endX, Math.max(item.tx1, cx + ringXClear + 4))
              : Math.max(endX, Math.min(item.tx1, cx - ringXClear - 4));
            leaderSvg = `<polyline points="${item.tx0.toFixed(1)},${item.ty0.toFixed(1)} ${elbowX.toFixed(1)},${item.y.toFixed(1)} ${endX.toFixed(1)},${item.y.toFixed(1)}" fill="none" stroke="${item.fill}" stroke-opacity="0.72" stroke-width="1.3"/>`;
          }
          sliceLabels.push(leaderSvg + renderWrappedTextSvg(lx, item.y, isRight ? 'start' : 'end', item));
        }
      }
    }

    let legendSvg = '';
    if (useBottomLegend) {
      const legFs = isCompact ? 10 : 11.5;
      const swatch = isCompact ? 8 : 10;
      const itemsMeta = labels.map((lbl, i) => {
        const val = values[i] ?? 0;
        const pct = Math.round((val / total) * 100);
        const valSuffix = showDataLabels
          ? isPercentUnit
            ? ` ${val}%`
            : ` ${val}${chart.unit || ''} (${pct}%)`
          : '';
        const text = `${lbl}${valSuffix}`;
        const itemW = swatch + 6 + Math.ceil(estimateLabelUnits(text) * legFs) + 14;
        return { text, color: colors[i % colors.length], itemW };
      });
      const totalSingleRowW = itemsMeta.reduce((sum, it) => sum + it.itemW, 0) - 14;
      const rows: typeof itemsMeta[] = [];
      if (totalSingleRowW <= width - 16 || itemsMeta.length <= 2) {
        rows.push(itemsMeta);
      } else {
        const splitAt = Math.ceil(itemsMeta.length / 2);
        rows.push(itemsMeta.slice(0, splitAt), itemsMeta.slice(splitAt));
      }
      const rowYs = rows.length === 1 ? [height - 18] : [height - 32, height - 11];
      legendSvg = rows
        .map((rowItems, rIdx) => {
          const ry = rowYs[rIdx];
          const rowTotalW = rowItems.reduce((sum, it) => sum + it.itemW, 0) - 14;
          let curX = Math.max(8, Math.round((width - rowTotalW) * 0.5));
          return rowItems
            .map((it) => {
              const x0 = curX;
              curX += it.itemW;
              return `
                <rect x="${x0}" y="${ry - swatch + 1}" width="${swatch}" height="${swatch}" rx="2.5" fill="${it.color}"/>
                <text x="${x0 + swatch + 5}" y="${ry}" fill="${ds.palette.textPrimary}" font-size="${legFs}" font-weight="600" font-family="${bodyChartFontStack}">${escapeXml(it.text)}</text>
              `;
            })
            .join('');
        })
        .join('');
    } else if (useRightLegend) {
      const legendStep = Math.min(40, Math.max(24, Math.floor((effRadialH - 36) / Math.max(1, labels.length))));
      const legendBlockH = Math.max(24, (labels.length - 1) * legendStep + 22);
      const legendStartY = Math.max(topOff + 24, topOff + Math.round((effRadialH - legendBlockH) * 0.5) + 10);
      legendSvg = labels
        .map((lbl, i) => {
          const val = values[i] ?? 0;
          const pct = Math.round((val / total) * 100);
          const ly = legendStartY + i * legendStep;
          const legendValLabel = isPercentUnit
            ? `${val}%`
            : `${val}${escapeXml(chart.unit || '')} · ${pct}%`;
          const valLine = showDataLabels
            ? `<text x="${width * 0.66 + 20}" y="${ly + 14}" fill="${ds.palette.textMuted}" font-size="11.5" font-family="${bodyChartFontStack}">${legendValLabel}</text>`
            : '';
          return `
          <rect x="${width * 0.66}" y="${ly - 10}" width="12" height="12" rx="3" fill="${colors[i % colors.length]}"/>
          <text x="${width * 0.66 + 20}" y="${ly}" fill="${ds.palette.textPrimary}" font-size="13" font-weight="600" font-family="${bodyChartFontStack}">${escapeXml(lbl)}</text>
          ${valLine}
        `;
        })
        .join('');
    }

    return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg">
      ${titleSvg}
      ${slices}
      ${sliceLabels.join('')}
      ${legendSvg}
    </svg>`;
  }

  const isStacked = chart.grouping === 'stacked';
  const dataLabelFs = isCompact ? 8.5 : width >= 400 ? 13 : 11.5;
  const customSeriesColors = (chart.seriesColors || [])
    .map((c) => normalizeChartHex(c))
    .filter((c): c is string => Boolean(c));
  const isMultiColorSingleSeriesBar =
    chart.type === 'bar' && series.length === 1 && customSeriesColors.length > 1;
  const resolveBarColor = (barIdx: number, sIdx: number): string =>
    isMultiColorSingleSeriesBar
      ? customSeriesColors[barIdx % customSeriesColors.length]
      : colors[sIdx % colors.length];
  const axisTickFill = resolveAccessibleChartInk(
    ds.isDark ? ds.palette.textSecondary : ds.palette.textMuted,
    ds,
    effectiveSurfaceBg,
  );
  const catLabelFill = resolveAccessibleChartInk(ds.palette.textSecondary, ds, effectiveSurfaceBg);
  const barDataLabelFill = resolveAccessibleChartInk(ds.palette.textPrimary, ds, effectiveSurfaceBg);
  const unitTrimmed = (chart.unit || '').trim();
  const isPercentUnit = unitTrimmed === '%' || unitTrimmed === '％';
  const titleAlreadyShowsUnit = Boolean(
    unitTrimmed && chart.title && chart.title.toLowerCase().includes(unitTrimmed.toLowerCase()),
  );
  const { appendUnitToBarDataLabel, effectiveUnitStr } = resolveBarDataLabelUnitPolicy(chart);
  const showBarUnitOnLabels = chart.type === 'bar' && appendUnitToBarDataLabel && Boolean(effectiveUnitStr);
  const hasCjk = (s: string) => /[\u4e00-\u9fff]/.test(s);
  const chartUsesCjk =
    hasCjk(unitTrimmed) ||
    hasCjk(chart.title || '') ||
    labels.some((l) => hasCjk(String(l))) ||
    series.some((s) => hasCjk(String(s.name || '')));
  const unitHeaderText =
    !unitTrimmed ||
    isPercentUnit ||
    (showBarUnitOnLabels && showDataLabels) ||
    titleAlreadyShowsUnit
      ? ''
      : /^(单位|unit)\s*[:：]/i.test(unitTrimmed)
        ? unitTrimmed
        : chartUsesCjk
          ? `单位：${unitTrimmed}`
          : `Unit: ${unitTrimmed}`;
  const unitHeaderFs = isCompact ? 9 : 11.5;
  const unitHeaderReserveW = unitHeaderText
    ? Math.ceil(estimateLabelUnits(unitHeaderText) * unitHeaderFs) + 12
    : 0;
  const buildUnitHeader = (leftX: number, rightX: number): string => {
    if (!unitHeaderText) return '';
    const uy = titleReserveH + (isCompact ? 10 : 16);
    if (!showLegend) {
      return `<text x="${leftX}" y="${uy}" text-anchor="start" fill="${catLabelFill}" font-size="${unitHeaderFs}" font-weight="600" font-family="${bodyChartFontStack}">${escapeXml(unitHeaderText)}</text>`;
    }
    return `<text x="${rightX}" y="${uy}" text-anchor="end" fill="${axisTickFill}" font-size="${unitHeaderFs}" font-weight="600" font-family="${bodyChartFontStack}">${escapeXml(unitHeaderText)}</text>`;
  };
  const formatAxisVal = (val: number): string =>
    isPercentUnit ? `${formatTickLabel(val)}%` : formatTickLabel(val);
  const formatDataVal = (val: number): string => {
    const base = formatTickLabel(val);
    if (chart.type === 'bar') {
      if (!appendUnitToBarDataLabel || !effectiveUnitStr) return base;
      const normU = effectiveUnitStr === '％' ? '%' : effectiveUnitStr;
      return COMPACT_BAR_LABEL_UNIT_TOKENS.has(effectiveUnitStr) ? `${base}${normU}` : `${base} ${normU}`;
    }
    if (isPercentUnit) return `${base}%`;
    return base;
  };

  // Horizontal Bar Chart (`barDir: 'bar'`, clustered or stacked)
  if (chart.type === 'bar' && chart.barDir === 'bar') {
    const catFs = isCompact ? 10 : 13;
    const hDataLabelFs = isCompact ? 9 : 12;
    const hPadTop = (!showLegend && !unitHeaderText ? (isCompact ? 10 : 14) : padTop) + titleReserveH;
    const maxLblUnits = Math.max(2, ...labels.map((l) => estimateLabelUnits(String(l))));
    const hPadLeft = Math.min(
      Math.round(width * 0.36),
      Math.max(isCompact ? 46 : 72, Math.ceil(maxLblUnits * catFs + (isCompact ? 12 : 22))),
    );
    const maxDataLabelUnits = showDataLabels
      ? Math.max(
          2,
          ...series.flatMap((s) =>
            s.values
              .filter((v) => Number.isFinite(v))
              .map((v) => estimateLabelUnits(formatDataVal(v))),
          ),
        )
      : 0;
    const hPadRight = showDataLabels
      ? Math.min(
          Math.round(width * 0.3),
          Math.max(
            isCompact ? 34 : 52,
            Math.ceil(maxDataLabelUnits * hDataLabelFs + (isCompact ? 10 : 18)),
          ),
        )
      : isCompact
        ? 12
        : 20;
    const hPadBottom = isCompact ? 22 : 34;
    const hPlotW = Math.max(40, width - hPadLeft - hPadRight);
    const hPlotH = Math.max(40, height - hPadTop - hPadBottom);

    let rawMin = 0;
    let rawMax = 0;
    if (isStacked) {
      for (let i = 0; i < labels.length; i++) {
        let posSum = 0;
        let negSum = 0;
        for (const s of series) {
          const v = s.values[i] ?? 0;
          if (!Number.isFinite(v)) continue;
          if (v >= 0) posSum += v;
          else negSum += v;
        }
        rawMax = Math.max(rawMax, posSum);
        rawMin = Math.min(rawMin, negSum);
      }
    } else {
      const allVals = series.flatMap((s) => s.values).filter((v) => Number.isFinite(v));
      rawMin = allVals.length > 0 ? Math.min(0, ...allVals) : 0;
      rawMax = allVals.length > 0 ? Math.max(0, ...allVals) : 10;
    }
    const { minVal, maxVal, ticks: niceTicks } = computeNiceYAxisRange(
      rawMin,
      rawMax > 0 || rawMin < 0 ? rawMax : 10,
      4,
    );
    const valSpan = Math.max(1e-9, maxVal - minVal);
    const valToX = (v: number) => hPadLeft + ((v - minVal) / valSpan) * hPlotW;
    const zeroX = valToX(0);

    const hLegendAvailW = Math.max(60, Math.max(hPlotW, width - 64) - (showLegend ? unitHeaderReserveW : 0));
    const legendItems = buildTopLegend(Math.min(hPadLeft, isCompact ? 14 : 56), hLegendAvailW);
    const unitHeaderSvg = buildUnitHeader(Math.min(hPadLeft, isCompact ? 14 : 56), width - hPadRight);

    const xTickFs = isCompact ? 9 : 11;
    const vGridLines = niceTicks
      .map((val) => {
        const x = valToX(val);
        const isZero = Math.abs(val) < 1e-9;
        return `
        <line x1="${x}" y1="${hPadTop}" x2="${x}" y2="${hPadTop + hPlotH}" stroke="${gridStrokeHex}" stroke-dasharray="${isZero ? '' : '4 4'}" stroke-width="${isZero ? '1.25' : '1'}"/>
        <text x="${x}" y="${hPadTop + hPlotH + (isCompact ? 14 : 20)}" text-anchor="middle" fill="${axisTickFill}" font-size="${xTickFs}" font-family="${bodyChartFontStack}">${formatAxisVal(val)}</text>
      `;
      })
      .join('');

    const rowH = hPlotH / labels.length;
    const catLabels = labels
      .map((lbl, i) => {
        const cy = hPadTop + rowH * (i + 0.5) + catFs * 0.35;
        return `<text x="${hPadLeft - (isCompact ? 6 : 12)}" y="${cy}" text-anchor="end" fill="${catLabelFill}" font-size="${catFs}" font-family="${bodyChartFontStack}">${escapeXml(lbl)}</text>`;
      })
      .join('');

    let barsSvg = '';
    if (isStacked) {
      const barH = Math.min(
        series.length === 1 && !isCompact ? 38 : 28,
        Math.max(8, rowH * 0.64),
      );
      barsSvg = labels
        .map((_, i) => {
          const by = hPadTop + rowH * (i + 0.5) - barH / 2;
          let posAcc = 0;
          let negAcc = 0;
          let segs = '';
          let drewInnerLabel = false;
          series.forEach((s, sIdx) => {
            const val = s.values[i] ?? 0;
            if (!Number.isFinite(val) || Math.abs(val) < 1e-9) return;
            const color = resolveBarColor(i, sIdx);
            let bx: number;
            let bw: number;
            if (val >= 0) {
              const x0 = valToX(posAcc);
              posAcc += val;
              const x1 = valToX(posAcc);
              bx = x0;
              bw = Math.max(2, x1 - x0);
            } else {
              const x1 = valToX(negAcc);
              negAcc += val;
              const x0 = valToX(negAcc);
              bx = x0;
              bw = Math.max(2, x1 - x0);
            }
            segs += `<rect x="${bx}" y="${by}" width="${bw}" height="${barH}" rx="${isCompact ? 2 : 3}" fill="${color}"/>`;
            if (showDataLabels && bw >= (isCompact ? 20 : 28)) {
              drewInnerLabel = true;
              segs += `<text x="${bx + bw / 2}" y="${by + barH / 2 + hDataLabelFs * 0.35}" text-anchor="middle" fill="${pickContrastLabelHex(color)}" font-size="${hDataLabelFs}" font-weight="700" font-family="${bodyChartFontStack}">${escapeXml(formatDataVal(val))}</text>`;
            }
          });
          if (showDataLabels && posAcc > 0 && (!drewInnerLabel || series.length === 1)) {
            segs += `<text x="${valToX(posAcc) + (isCompact ? 4 : 8)}" y="${by + barH / 2 + hDataLabelFs * 0.35}" text-anchor="start" fill="${barDataLabelFill}" font-size="${hDataLabelFs}" font-weight="700" font-family="${bodyChartFontStack}">${escapeXml(formatDataVal(posAcc))}</text>`;
          }
          return segs;
        })
        .join('');
    } else {
      const barCount = series.length;
      const barGap = isCompact && barCount >= 2 ? 2 : 4;
      const maxBarCap = barCount === 1 ? (isCompact ? 28 : 38) : 26;
      const maxBarH = Math.min(maxBarCap, Math.max(6, (rowH * 0.68 - (barCount - 1) * barGap) / barCount));
      const totalGroupH = barCount * maxBarH + (barCount - 1) * barGap;
      barsSvg = labels
        .map((_, i) => {
          const groupTop = hPadTop + rowH * (i + 0.5) - totalGroupH / 2;
          return series
            .map((s, sIdx) => {
              const val = s.values[i] ?? 0;
              const by = groupTop + sIdx * (maxBarH + barGap);
              const color = resolveBarColor(i, sIdx);
              if (val < 0) {
                const leftX = valToX(val);
                const bw = Math.max(2, zeroX - leftX);
                const lbl = showDataLabels
                  ? `<text x="${leftX - (isCompact ? 4 : 8)}" y="${by + maxBarH / 2 + hDataLabelFs * 0.35}" text-anchor="end" fill="${barDataLabelFill}" font-size="${hDataLabelFs}" font-weight="700" font-family="${bodyChartFontStack}">${escapeXml(formatDataVal(val))}</text>`
                  : '';
                return `<rect x="${leftX}" y="${by}" width="${bw}" height="${maxBarH}" rx="${isCompact ? 2.5 : 4}" fill="${color}"/>${lbl}`;
              }
              const rightX = valToX(val);
              const bw = Math.max(2, rightX - zeroX);
              const lbl = showDataLabels
                ? `<text x="${zeroX + bw + (isCompact ? 4 : 8)}" y="${by + maxBarH / 2 + hDataLabelFs * 0.35}" text-anchor="start" fill="${barDataLabelFill}" font-size="${hDataLabelFs}" font-weight="700" font-family="${bodyChartFontStack}">${escapeXml(formatDataVal(val))}</text>`
                : '';
              return `<rect x="${zeroX}" y="${by}" width="${bw}" height="${maxBarH}" rx="${isCompact ? 2.5 : 4}" fill="${color}"/>${lbl}`;
            })
            .join('');
        })
        .join('');
    }

    return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg">
      ${titleSvg}
      ${legendItems}
      ${unitHeaderSvg}
      ${vGridLines}
      ${catLabels}
      ${barsSvg}
    </svg>`;
  }

  // Vertical Bar / Line / Area Charts
  const lineAboveOff = isCompact ? 8 : 12;
  const lineTopChromeBottom =
    titleReserveH + (showLegend || unitHeaderText ? (isCompact ? 14 : 22) : isCompact ? 4 : 6);
  const lineLabelYMin = lineTopChromeBottom + (isCompact ? 3 : 4) + Math.ceil(dataLabelFs * 0.85);
  const vPadTop =
    (chart.type === 'line' || chart.type === 'area') && showDataLabels
      ? Math.max(padTop + titleReserveH, lineLabelYMin + lineAboveOff)
      : padTop + titleReserveH;
  const vLegendAvailW = Math.max(60, plotW - (showLegend ? unitHeaderReserveW : 0));
  const legendItems = buildTopLegend(padLeft, vLegendAvailW);
  const unitHeaderSvg = buildUnitHeader(Math.max(8, padLeft - (isCompact ? 10 : 18)), width - padRight);

  let rawMin = 0;
  let rawMax = 0;
  if (isStacked && (chart.type === 'bar' || chart.type === 'area' || chart.type === 'line')) {
    for (let i = 0; i < labels.length; i++) {
      let posSum = 0;
      let negSum = 0;
      for (const s of series) {
        const v = s.values[i] ?? 0;
        if (!Number.isFinite(v)) continue;
        if (v >= 0) posSum += v;
        else negSum += v;
      }
      rawMax = Math.max(rawMax, posSum);
      rawMin = Math.min(rawMin, negSum);
    }
  } else {
    const allVals = series.flatMap((s) => s.values).filter((v) => Number.isFinite(v));
    rawMin = allVals.length > 0 ? Math.min(0, ...allVals) : 0;
    rawMax = allVals.length > 0 ? Math.max(0, ...allVals) : 10;
  }

  const { minVal, maxVal, ticks: niceTicks } = computeNiceYAxisRange(
    rawMin,
    rawMax > 0 || rawMin < 0 ? rawMax : 10,
    4,
  );
  const hasNegatives = minVal < 0;
  const effPadBottom = hasNegatives ? 66 : padBottom;
  const effPlotH = Math.max(40, height - vPadTop - effPadBottom);
  const valSpan = Math.max(1e-9, maxVal - minVal);
  const valToY = (v: number) => vPadTop + effPlotH - ((v - minVal) / valSpan) * effPlotH;
  const zeroY = valToY(0);

  // Gridlines & Y labels (Nice Numbers: e.g. 72 -> 0, 20, 40, 60, 80; negatives supported cleanly)
  const yLabelFs = isCompact ? 9 : 11;
  const yLabelOffset = isCompact ? 6 : 10;
  const gridLines = niceTicks
    .map((val) => {
      const y = valToY(val);
      const isZero = Math.abs(val) < 1e-9;
      const labelStr = formatAxisVal(val);
      return `
      <line x1="${padLeft}" y1="${y}" x2="${width - padRight}" y2="${y}" stroke="${gridStrokeHex}" stroke-dasharray="${isZero ? '' : '4 4'}" stroke-width="${isZero ? '1.25' : '1'}"/>
      <text x="${padLeft - yLabelOffset}" y="${y + (isCompact ? 3 : 4)}" text-anchor="end" fill="${axisTickFill}" font-size="${yLabelFs}" font-family="${bodyChartFontStack}">${labelStr}</text>
    `;
    })
    .join('');

  // X labels (scale cleanly on full-size charts width >= 400 without colliding or clipping edges)
  const groupW = plotW / labels.length;
  const baseXLabelFs = isCompact ? 9.5 : width >= 400 ? 15 : 12;
  const maxCatUnits = Math.max(1, ...labels.map((l) => estimateLabelUnits(String(l))));
  const firstCx = padLeft + groupW * 0.5;
  const lastCx = padLeft + groupW * (labels.length - 0.5);
  const edgeSafeW = Math.max(36, 2 * Math.min(firstCx - 4, width - 4 - lastCx));
  const safeCatSlotW = Math.max(36, Math.min(groupW - 8, edgeSafeW));
  const xLabelFs =
    maxCatUnits * baseXLabelFs > safeCatSlotW
      ? Math.max(isCompact ? 8 : 9.5, Number((safeCatSlotW / maxCatUnits).toFixed(1)))
      : baseXLabelFs;
  const xLabelY =
    vPadTop +
    effPlotH +
    (hasNegatives ? (isCompact ? 22 : 30) : isCompact ? 16 : xLabelFs >= 14 ? 26 : 24);
  const xLabels = labels
    .map((lbl, i) => {
      const cx = padLeft + groupW * (i + 0.5);
      return `<text x="${cx}" y="${xLabelY}" text-anchor="middle" fill="${catLabelFill}" font-size="${xLabelFs}" font-family="${bodyChartFontStack}">${escapeXml(lbl)}</text>`;
    })
    .join('');

  let dataLayer = '';
  if (chart.type === 'line' || chart.type === 'area') {
    const isArea = chart.type === 'area';
    const markerR = isCompact ? 3.5 : 4.5;
    const prevCum = Array.from({ length: labels.length }, () => 0);

    interface LineChartPoint {
      sIdx: number;
      catIdx: number;
      x: number;
      y: number;
      baseY: number;
      val: number;
      topVal: number;
      color: string;
    }

    const allSeriesPts: LineChartPoint[][] = series.map((s, sIdx) => {
      const color = colors[sIdx % colors.length];
      return labels.map((_, i) => {
        const rawVal = s.values[i] ?? 0;
        const baseVal = isStacked ? prevCum[i] : 0;
        const topVal = isStacked ? baseVal + rawVal : rawVal;
        if (isStacked) prevCum[i] = topVal;
        const x = padLeft + groupW * (i + 0.5);
        const y = valToY(topVal);
        const baseY = isStacked ? valToY(baseVal) : zeroY;
        return { sIdx, catIdx: i, x, y, baseY, val: rawVal, topVal, color };
      });
    });

    // Layer 1: Area fills (ONLY for chart.type === 'area'; never paint muddy stacked polygons on 'line') + crisp polylines
    const strokesAndAreas = allSeriesPts
      .map((pts, sIdx) => {
        const color = colors[sIdx % colors.length];
        const polyline = pts.map((p) => `${p.x},${p.y}`).join(' ');
        let areaSvg = '';
        if (isArea) {
          let areaPath: string;
          if (pts.length === 1) {
            const halfW = Math.min(18, groupW * 0.25);
            areaPath = `M ${pts[0].x - halfW},${pts[0].baseY} L ${pts[0].x - halfW},${pts[0].y} L ${pts[0].x + halfW},${pts[0].y} L ${pts[0].x + halfW},${pts[0].baseY} Z`;
          } else if (isStacked) {
            const topEdge = pts.map((p) => `${p.x},${p.y}`).join(' L ');
            const botEdge = [...pts].reverse().map((p) => `${p.x},${p.baseY}`).join(' L ');
            areaPath = `M ${topEdge} L ${botEdge} Z`;
          } else {
            areaPath = `M ${pts[0].x},${zeroY} L ${pts.map((p) => `${p.x},${p.y}`).join(' L ')} L ${pts[pts.length - 1].x},${zeroY} Z`;
          }
          const areaOpacity = isStacked ? '0.52' : '0.36';
          areaSvg = `<path d="${areaPath}" fill="${color}" fill-opacity="${areaOpacity}"/>`;
        }
        return `
          ${areaSvg}
          <polyline points="${polyline}" fill="none" stroke="${color}" stroke-width="${isCompact ? 2.4 : 3}" stroke-linecap="round" stroke-linejoin="round"/>
        `;
      })
      .join('');

    // Layer 2: Markers on top of all polylines
    const markersSvg = allSeriesPts
      .map((pts) =>
        pts
          .map(
            (p) =>
              `<circle cx="${p.x}" cy="${p.y}" r="${markerR}" fill="${effectiveSurfaceBg}" stroke="${p.color}" stroke-width="${isCompact ? 2 : 2.5}"/>`,
          )
          .join(''),
      )
      .join('');

    // Layer 3: Data labels above all polylines & markers with deterministic marker- & multi-series collision solver
    let labelsSvg = '';
    if (showDataLabels) {
      const aboveOff = lineAboveOff;
      // Visually symmetric with aboveOff: digit cap-height (~0.72 * fs) + marker outer radius + air
      const belowOff = isCompact ? 15 : 21;
      const dotHalf = markerR + 1.5;
      const minGap = isCompact ? 11 : 15;
      const yMin = lineLabelYMin;
      const yMax = vPadTop + effPlotH - 3;
      const clampPlotY = (v: number) => Math.max(yMin, Math.min(yMax, v));

      const haloAttrs =
        series.length >= 2
          ? ` paint-order="stroke" stroke="${effectiveSurfaceBg}" stroke-width="3" stroke-linejoin="round"`
          : '';

      const labelEls: string[] = [];
      const solveVerticalGroup = (items: Array<{ ly: number }>) => {
        if (items.length === 0) return;
        items.sort((a, b) => a.ly - b.ly);
        items[0].ly = Math.max(yMin, items[0].ly);
        for (let k = 1; k < items.length; k++) {
          if (items[k].ly < items[k - 1].ly + minGap) {
            items[k].ly = items[k - 1].ly + minGap;
          }
        }
        const last = items[items.length - 1];
        if (last.ly > yMax) last.ly = yMax;
        for (let k = items.length - 2; k >= 0; k--) {
          if (items[k].ly > items[k + 1].ly - minGap) {
            items[k].ly = items[k + 1].ly - minGap;
          }
        }
        items[0].ly = Math.max(yMin, items[0].ly);
        for (let k = 1; k < items.length; k++) {
          if (items[k].ly < items[k - 1].ly + minGap) {
            items[k].ly = Math.min(yMax, items[k - 1].ly + minGap);
          }
        }
      };

      for (let i = 0; i < labels.length; i++) {
        const colPts = allSeriesPts
          .map((pts) => pts[i])
          .filter((p): p is LineChartPoint => Boolean(p))
          .sort((a, b) => a.y - b.y || a.sIdx - b.sIdx);
        if (colPts.length === 0) continue;

        const hitsAnyMarker = (baselineY: number): boolean => {
          const top = baselineY - dataLabelFs * 0.92;
          const bot = baselineY + dataLabelFs * 0.2;
          return colPts.some((m) => bot > m.y - dotHalf && top < m.y + dotHalf);
        };

        interface PlacedLabel {
          p: LineChartPoint;
          text: string;
          lx: number;
          ly: number;
          anchor: 'middle' | 'start' | 'end';
        }

        const centerLabels: PlacedLabel[] = [];
        const leftLabels: PlacedLabel[] = [];
        const rightLabels: PlacedLabel[] = [];
        let sideAltCount = 0;

        const placeAtSide = (p: LineChartPoint, text: string) => {
          const estW = estimateLabelUnits(text) * dataLabelFs;
          const sideOff = markerR + 5;
          const canLeft = p.x - sideOff - estW >= padLeft + 2;
          const canRight = p.x + sideOff + estW <= width - padRight - 2;
          let useLeft: boolean;
          if (i === 0 && canLeft && sideAltCount % 2 === 0) {
            useLeft = true;
          } else if (i === labels.length - 1 && canLeft && !canRight) {
            useLeft = true;
          } else if (sideAltCount % 2 === 0) {
            useLeft = !canRight && canLeft;
          } else {
            useLeft = canLeft;
          }
          sideAltCount++;
          const entry: PlacedLabel = {
            p,
            text,
            lx: useLeft ? p.x - sideOff : p.x + sideOff,
            ly: clampPlotY(p.y + dataLabelFs * 0.35),
            anchor: useLeft ? 'end' : 'start',
          };
          if (useLeft) leftLabels.push(entry);
          else rightLabels.push(entry);
        };

        const n = colPts.length;
        for (let k = 0; k < n; k++) {
          const p = colPts[k];
          const text = formatDataVal(p.val);
          const gapUp = k > 0 ? p.y - colPts[k - 1].y : Infinity;
          const gapDown = k < n - 1 ? colPts[k + 1].y - p.y : Infinity;
          const yAbove = clampPlotY(p.y - aboveOff);
          const yBelow = clampPlotY(p.y + belowOff);

          if (k === 0) {
            // Topmost (or single) series sits cleanly above unless negative with open space below
            const preferBelow = p.topVal < 0 && gapDown >= 24 && !hitsAnyMarker(yBelow);
            const primaryY = preferBelow ? yBelow : yAbove;
            const altY = preferBelow ? yAbove : yBelow;
            if (!hitsAnyMarker(primaryY)) {
              centerLabels.push({ p, text, lx: p.x, ly: primaryY, anchor: 'middle' });
            } else if (!hitsAnyMarker(altY)) {
              centerLabels.push({ p, text, lx: p.x, ly: altY, anchor: 'middle' });
            } else {
              placeAtSide(p, text);
            }
          } else if (k === n - 1) {
            // Lowest series sits cleanly below when close (< 24px) to upper neighbor, negative,
            // or when middle neighbor above it is tightly pinched against its upper neighbor
            const upperPinched =
              k >= 2 && colPts[k - 1].y - colPts[k - 2].y < 24 && gapUp < 36;
            const preferBelow = gapUp < 24 || p.topVal < 0 || upperPinched;
            if (preferBelow && !hitsAnyMarker(yBelow)) {
              centerLabels.push({ p, text, lx: p.x, ly: yBelow, anchor: 'middle' });
            } else if (!preferBelow && !hitsAnyMarker(yAbove)) {
              centerLabels.push({ p, text, lx: p.x, ly: yAbove, anchor: 'middle' });
            } else if (!hitsAnyMarker(yBelow)) {
              centerLabels.push({ p, text, lx: p.x, ly: yBelow, anchor: 'middle' });
            } else {
              placeAtSide(p, text);
            }
          } else {
            // Middle series: prefer above if clear of all markers, else below if clear, else side-step
            if (p.topVal >= 0 && !hitsAnyMarker(yAbove)) {
              centerLabels.push({ p, text, lx: p.x, ly: yAbove, anchor: 'middle' });
            } else if (!hitsAnyMarker(yBelow)) {
              centerLabels.push({ p, text, lx: p.x, ly: yBelow, anchor: 'middle' });
            } else {
              placeAtSide(p, text);
            }
          }
        }

        solveVerticalGroup(centerLabels);

        // If vertical spreading pushed any center label onto a marker circle, demote it cleanly to the side
        const cleanCenter: PlacedLabel[] = [];
        for (const lbl of centerLabels) {
          if (hitsAnyMarker(lbl.ly)) {
            placeAtSide(lbl.p, lbl.text);
          } else {
            cleanCenter.push(lbl);
          }
        }
        if (cleanCenter.length !== centerLabels.length) {
          solveVerticalGroup(cleanCenter);
        }
        solveVerticalGroup(leftLabels);
        solveVerticalGroup(rightLabels);

        for (const lbl of [...cleanCenter, ...leftLabels, ...rightLabels]) {
          labelEls.push(
            `<text x="${lbl.lx.toFixed(1)}" y="${lbl.ly.toFixed(1)}" text-anchor="${lbl.anchor}" fill="${barDataLabelFill}" font-size="${dataLabelFs}" font-weight="600" font-family="${bodyChartFontStack}"${haloAttrs}>${escapeXml(lbl.text)}</text>`,
          );
        }
      }
      labelsSvg = labelEls.join('');
    }

    dataLayer = `${strokesAndAreas}${markersSvg}${labelsSvg}`;
  } else if (isStacked) {
    // Vertical Stacked Column Chart
    const barW = Math.min(44, Math.max(12, groupW * 0.56));
    dataLayer = labels
      .map((_, i) => {
        const bx = padLeft + groupW * (i + 0.5) - barW / 2;
        let posAcc = 0;
        let negAcc = 0;
        let segs = '';
        let drewInner = false;
        series.forEach((s, sIdx) => {
          const val = s.values[i] ?? 0;
          if (!Number.isFinite(val) || Math.abs(val) < 1e-9) return;
          const color = resolveBarColor(i, sIdx);
          let by: number;
          let bh: number;
          if (val >= 0) {
            const y0 = valToY(posAcc);
            posAcc += val;
            const y1 = valToY(posAcc);
            by = y1;
            bh = Math.max(2, y0 - y1);
          } else {
            const y0 = valToY(negAcc);
            negAcc += val;
            const y1 = valToY(negAcc);
            by = y0;
            bh = Math.max(2, y1 - y0);
          }
          segs += `<rect x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="${isCompact ? 2 : 3}" fill="${color}"/>`;
          if (showDataLabels && bh >= (isCompact ? 13 : 16)) {
            drewInner = true;
            segs += `<text x="${bx + barW / 2}" y="${by + bh / 2 + dataLabelFs * 0.35}" text-anchor="middle" fill="${pickContrastLabelHex(color)}" font-size="${dataLabelFs}" font-weight="700" font-family="${bodyChartFontStack}">${escapeXml(formatDataVal(val))}</text>`;
          }
        });
        if (showDataLabels && posAcc > 0 && (!drewInner || series.length === 1)) {
          segs += `<text x="${bx + barW / 2}" y="${valToY(posAcc) - (isCompact ? 4 : 7)}" text-anchor="middle" fill="${barDataLabelFill}" font-size="${dataLabelFs}" font-weight="700" font-family="${bodyChartFontStack}">${escapeXml(formatDataVal(posAcc))}</text>`;
        }
        return segs;
      })
      .join('');
  } else {
    // Vertical Clustered Bar Chart
    const barCount = series.length;
    const barGap = isCompact && barCount >= 2 ? 3 : 6;
    const maxBarW = Math.min(barCount === 1 ? 84 : 44, (groupW * 0.58) / barCount);
    const totalGroupBarW = barCount * maxBarW + (barCount - 1) * barGap;
    const baseBarDataLabelFs = isCompact
      ? 8.5
      : width >= 400
        ? barCount === 1 && labels.length <= 5
          ? 15.5
          : 13.5
        : 11.5;
    const maxDataUnits = showDataLabels
      ? Math.max(
          1,
          ...series.flatMap((s) =>
            s.values
              .filter((v) => Number.isFinite(v))
              .map((v) => estimateLabelUnits(formatDataVal(v))),
          ),
        )
      : 1;
    const barLabelSlotW = Math.max(
      24,
      barCount === 1 ? groupW * 0.9 : (maxBarW + barGap) * 0.95,
    );
    const vBarDataLabelFs =
      maxDataUnits * baseBarDataLabelFs > barLabelSlotW
        ? Math.max(
            isCompact ? 8 : 9.5,
            Number((barLabelSlotW / maxDataUnits).toFixed(1)),
          )
        : baseBarDataLabelFs;

    dataLayer = labels
      .map((_, i) => {
        const groupLeft = padLeft + groupW * (i + 0.5) - totalGroupBarW / 2;
        return series
          .map((s, sIdx) => {
            const val = s.values[i] ?? 0;
            const x = groupLeft + sIdx * (maxBarW + barGap);
            const color = resolveBarColor(i, sIdx);
            if (val < 0) {
              const botY = valToY(val);
              const barH = Math.max(2, botY - zeroY);
              const labelY = Math.min(xLabelY - (isCompact ? 10 : 13), zeroY + barH + (isCompact ? 10 : 13));
              const lbl = showDataLabels
                ? `<text x="${x + maxBarW / 2}" y="${labelY}" text-anchor="middle" fill="${barDataLabelFill}" font-size="${vBarDataLabelFs}" font-weight="700" font-family="${bodyChartFontStack}">${escapeXml(formatDataVal(val))}</text>`
                : '';
              return `
                <rect x="${x}" y="${zeroY}" width="${maxBarW}" height="${barH}" rx="${isCompact ? 3 : 5}" fill="${color}"/>
                ${lbl}
              `;
            }
            const topY = valToY(val);
            const barH = Math.max(2, zeroY - topY);
            const y = zeroY - barH;
            const lbl = showDataLabels
              ? `<text x="${x + maxBarW / 2}" y="${y - (isCompact ? 4 : vBarDataLabelFs >= 14 ? 9 : 7)}" text-anchor="middle" fill="${barDataLabelFill}" font-size="${vBarDataLabelFs}" font-weight="700" font-family="${bodyChartFontStack}">${escapeXml(formatDataVal(val))}</text>`
              : '';
            return `
              <rect x="${x}" y="${y}" width="${maxBarW}" height="${barH}" rx="${isCompact ? 3 : 5}" fill="${color}"/>
              ${lbl}
            `;
          })
          .join('');
      })
      .join('');
  }

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg">
    ${titleSvg}
    ${legendItems}
    ${unitHeaderSvg}
    ${gridLines}
    ${xLabels}
    ${dataLayer}
  </svg>`;
}
