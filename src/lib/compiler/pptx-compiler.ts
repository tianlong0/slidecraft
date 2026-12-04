import PptxGenJS from 'pptxgenjs';
import {
  measureAndRepairSlide,
  type MeasuredElement,
  type MeasuredTextElement,
} from '@/lib/compiler/layout-measurer';
import {
  extractMultiColorSvgLayers,
  extractNativeVectorFromSvgMarkup,
  extractPrimaryDesktopTypeface,
  postProcessPptxBuffer,
  resolveEastAsianDesktopTypeface,
  splitUnicodeSuperscriptSegments,
  type BorderGradientPatchSpec,
  type CustomGeomPatchSpec,
  type EffectPatchSpec,
  type GradientPatchSpec,
  type PicPatchSpec,
  type PresetGeomPatchSpec,
  type ShadowPatchSpec,
  type ShapeGroupPatchSpec,
  type SolidBorderPatchSpec,
  type TxBodyParagraphSpec,
  type TxBodyPatchSpec,
  type TxBodyRunSpec,
} from '@/lib/compiler/ooxml-postprocess';
import {
  computeCoverSrcRect,
  interpolateMasterTemplateVars,
  readRasterImageDimensions,
  resolveBottomGlowHeight,
  resolveGlassMaterial,
  resolveMasterTemplateElements,
  resolveShapeRadiusPx,
  resolveTextPadding,
  resolveTextWeight,
  shouldShowMasterChrome,
  type CropRectFractions,
} from '@/lib/renderer/slide-html';
export { computeCoverSrcRect, readRasterImageDimensions, type CropRectFractions };
import {
  computeNiceYAxisRange,
  getHarmonicChartColors,
  resolveBarDataLabelUnitPolicy,
  resolveChartGridlineHex,
  shouldShowInlineChartTitle,
} from '@/lib/renderer/svg-chart';
import {
  resolveTableColumnWidthsPct,
  type DeckAssetLibrary,
  type DeckSpec,
  type DesignSystem,
  type FreeformElement,
  type LayoutAudit,
  type ShapeKind,
  type SlideChart,
  type SlideSpec,
  type SlideTable,
} from '@/lib/schema/slide-spec';
import { rasterizeSvgDataUrlToPng } from '@/lib/visuals/rasterizer';

const CANVAS_W = 1280;
const CANVAS_H = 720;
const DPI = 96;
const CONTENT_MASTER_TITLE = 'SLIDECRAFT_CONTENT_MASTER';

function pxToIn(px: number): number {
  return Number((px / DPI).toFixed(4));
}

function pxToPt(px: number): number {
  return Number((px * 0.75).toFixed(1));
}

function cleanHex(hex: string | undefined, fallback = 'FFFFFF'): string {
  if (!hex) return fallback;
  const stripped = hex.replace(/^#/, '').trim().toUpperCase();
  if (/^[0-9A-F]{6}$/.test(stripped)) return stripped;
  if (/^[0-9A-F]{3}$/.test(stripped)) {
    return stripped
      .split('')
      .map((c) => c + c)
      .join('');
  }
  return fallback;
}

function alphaToTransparency(alpha: number): number {
  const clamped = Math.max(0, Math.min(1, alpha));
  return Math.round((1 - clamped) * 100);
}

function resolveRasterPictureGeometry(
  dataUrl: string,
  box: { x: number; y: number; w: number; h: number },
  fit: 'cover' | 'contain',
  existingCrop?: CropRectFractions,
): {
  x: number;
  y: number;
  w: number;
  h: number;
  cropRect?: CropRectFractions;
} {
  const safeW = Math.max(4, box.w);
  const safeH = Math.max(4, box.h);
  const dims = readRasterImageDimensions(dataUrl);
  const hasExplicitCrop = Boolean(
    existingCrop &&
      (existingCrop.left > 0.001 ||
        existingCrop.top > 0.001 ||
        existingCrop.right > 0.001 ||
        existingCrop.bottom > 0.001),
  );

  if (!dims) {
    return {
      x: box.x,
      y: box.y,
      w: safeW,
      h: safeH,
      cropRect: hasExplicitCrop ? existingCrop : undefined,
    };
  }

  if (fit === 'contain' && !hasExplicitCrop) {
    const imgAr = dims.width / Math.max(1, dims.height);
    const boxAr = safeW / Math.max(1, safeH);
    let outW = safeW;
    let outH = safeH;
    if (imgAr > boxAr) {
      outH = Math.max(4, safeW / imgAr);
    } else {
      outW = Math.max(4, safeH * imgAr);
    }
    return {
      x: box.x + (safeW - outW) / 2,
      y: box.y + (safeH - outH) / 2,
      w: outW,
      h: outH,
    };
  }

  // CSS `object-fit: cover` (or explicit cropRect) -> preserve exact box frame & emit exact <a:srcRect>
  const coverCrop = computeCoverSrcRect(
    dims.width,
    dims.height,
    safeW,
    safeH,
    hasExplicitCrop ? existingCrop : undefined,
  );
  return {
    x: box.x,
    y: box.y,
    w: safeW,
    h: safeH,
    cropRect: coverCrop,
  };
}

/**
 * Normalizes any rotation degree into canonical non-negative [0..359] for ECMA-376 <a:xfrm rot="..."/>.
 */
function normalizePptxRotate(deg?: number): number | undefined {
  if (typeof deg !== 'number' || !Number.isFinite(deg) || Math.abs(deg) < 0.05) {
    return undefined;
  }
  const norm = ((Math.round(deg) % 360) + 360) % 360;
  return norm === 0 ? undefined : norm;
}

function mapBorderDashToOoxml(
  dash?: FreeformElement['borderDash'],
): 'solid' | 'dashed' | 'dotted' {
  if (dash === 'dashed') return 'dashed';
  if (dash === 'dotted') return 'dotted';
  return 'solid';
}

function mapPresetShapeToPptx(
  pres: PptxGenJS,
  sKind: ShapeKind,
): { shapeType: PptxGenJS.SHAPE_NAME; presetPrst?: string } {
  switch (sKind) {
    case 'ellipse':
      return { shapeType: pres.ShapeType.ellipse };
    case 'chevron':
      return { shapeType: pres.ShapeType.chevron };
    case 'homePlate':
      return { shapeType: pres.ShapeType.homePlate, presetPrst: 'homePlate' };
    case 'diamond':
      return { shapeType: pres.ShapeType.diamond };
    case 'pill':
    case 'roundRect':
      return { shapeType: pres.ShapeType.roundRect };
    case 'triangle':
      return { shapeType: pres.ShapeType.triangle, presetPrst: 'triangle' };
    case 'parallelogram':
      return { shapeType: pres.ShapeType.parallelogram, presetPrst: 'parallelogram' };
    case 'trapezoid':
      return { shapeType: pres.ShapeType.trapezoid, presetPrst: 'trapezoid' };
    case 'hexagon':
      return { shapeType: pres.ShapeType.hexagon, presetPrst: 'hexagon' };
    case 'star4':
      return { shapeType: pres.ShapeType.star4, presetPrst: 'star4' };
    case 'star5':
      return { shapeType: pres.ShapeType.star5, presetPrst: 'star5' };
    case 'donut':
      return { shapeType: pres.ShapeType.donut, presetPrst: 'donut' };
    case 'arc':
      return { shapeType: pres.ShapeType.arc, presetPrst: 'arc' };
    case 'snip2SameRect':
      return { shapeType: pres.ShapeType.snip2SameRect, presetPrst: 'snip2SameRect' };
    case 'rightArrow':
      return { shapeType: pres.ShapeType.rightArrow, presetPrst: 'rightArrow' };
    case 'calloutRoundRect':
      return {
        shapeType: pres.ShapeType.wedgeRoundRectCallout,
        presetPrst: 'wedgeRoundRectCallout',
      };
    default:
      return { shapeType: pres.ShapeType.rect };
  }
}

function computeRoundRectAdj(rPx: number, w: number, h: number): number {
  const minDim = Math.max(1, Math.min(w, h));
  return Math.round(Math.max(0, Math.min(0.5, rPx / minDim)) * 100000);
}

function getChartColors(ds: DesignSystem): string[] {
  return getHarmonicChartColors(ds).map((hex) => cleanHex(hex));
}

function srgbRelativeLuminance6(hex6: string): number | null {
  const c = cleanHex(hex6, '');
  if (c.length !== 6) return null;
  const toLinear = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const r = toLinear(parseInt(c.slice(0, 2), 16));
  const g = toLinear(parseInt(c.slice(2, 4), 16));
  const b = toLinear(parseInt(c.slice(4, 6), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function wcagContrastRatio6(hexA: string, hexB: string): number {
  const lA = srgbRelativeLuminance6(hexA);
  const lB = srgbRelativeLuminance6(hexB);
  if (lA === null || lB === null) return 1;
  const hi = Math.max(lA, lB);
  const lo = Math.min(lA, lB);
  return (hi + 0.05) / (lo + 0.05);
}

/** Guarantee crisp WCAG 2.1 readability when cell/header fills contrast with theme or explicit body textColorHex. */
function ensureContrastHex6(
  preferredHex6: string,
  bgHex6: string,
  isHeader = false,
): string {
  const pref = cleanHex(preferredHex6);
  const bg = cleanHex(bgHex6);
  const cPref = wcagContrastRatio6(pref, bg);
  const cWhite = wcagContrastRatio6('FFFFFF', bg);
  const cDark = wcagContrastRatio6('111827', bg);
  // For table headers on dark/saturated fills (e.g. #CB3625 crimson, #2563EB royal blue),
  // strongly prefer #FFFFFF whenever white outperforms dark ink (blocking muddy black-on-red).
  if (isHeader && cWhite > cDark && cWhite >= 3.0) {
    const prefLum = srgbRelativeLuminance6(pref);
    if (prefLum !== null && prefLum >= 0.5 && cPref >= 4.5) return pref;
    return 'FFFFFF';
  }
  if (cPref >= 4.5) return pref;
  return cWhite >= cDark ? 'FFFFFF' : '111827';
}

function resolveDesktopCjkFont(rawFont?: string): string {
  const font = rawFont || 'Microsoft YaHei';
  return resolveEastAsianDesktopTypeface(font, extractPrimaryDesktopTypeface(font)).eaFace;
}

function addNativeChart(
  pptxSlide: PptxGenJS.Slide,
  box: { x: number; y: number; w: number; h: number },
  chart: SlideChart,
  ds: DesignSystem,
  showTitle = false,
  surfaceBgHexOverride?: string,
) {
  const fallbackColors = getChartColors(ds);
  const customColors = (chart.seriesColors || [])
    .map((c) => cleanHex(c, ''))
    .filter((c) => /^[0-9A-F]{6}$/.test(c));
  const baseColors = customColors.length > 0 ? [...customColors, ...fallbackColors] : fallbackColors;
  const cjkFont = resolveDesktopCjkFont(ds.typography.bodyFont);
  const titleFontFace = resolveDesktopCjkFont(ds.typography.headingFont || ds.typography.bodyFont);
  const surfaceBgHex = surfaceBgHexOverride || ds.palette.surface || ds.palette.bg;
  const chartBgHex = cleanHex(surfaceBgHex);
  const labelHex = ensureContrastHex6(cleanHex(ds.palette.textSecondary), chartBgHex);
  const preferredValAxisHex = ds.isDark
    ? cleanHex(ds.palette.textSecondary)
    : cleanHex(ds.palette.textMuted);
  const valAxisLabelHex =
    wcagContrastRatio6(preferredValAxisHex, chartBgHex) >= 4.5
      ? preferredValAxisHex
      : ensureContrastHex6(cleanHex(ds.palette.textSecondary), chartBgHex);
  const dataLabelHex = ensureContrastHex6(cleanHex(ds.palette.textPrimary), chartBgHex);
  const gridHex = cleanHex(resolveChartGridlineHex(ds.palette.border, surfaceBgHex, ds.isDark));
  const labels = (chart.labels || []).map((l) => String(l ?? ''));
  if (labels.length === 0 || !chart.series || chart.series.length === 0) return;

  const isRadial = chart.type === 'pie' || chart.type === 'doughnut';
  const effectiveSeries = isRadial ? chart.series.slice(0, 1) : chart.series;
  const showLegend = chart.showLegend ?? true;
  const showDataLabels = chart.showDataLabels ?? true;
  const isStacked = chart.grouping === 'stacked';
  const isCompactChart = box.w <= 320 || box.h <= 210;

  // Normalize every series' values to exact labels.length so OOXML <c:cat> and <c:val> NEVER mismatch!
  const chartData = effectiveSeries.map((s) => ({
    name: s.name || 'Series',
    labels,
    values: Array.from({ length: labels.length }, (_, idx) => {
      const rawV = s.values?.[idx];
      const v = typeof rawV === 'number' && Number.isFinite(rawV) ? rawV : 0;
      return isRadial ? Math.max(0, v) : v;
    }),
  }));

  const chartTypeMap: Record<SlideChart['type'], PptxGenJS.CHART_NAME> = {
    bar: 'bar',
    line: 'line',
    area: 'area',
    pie: 'pie',
    doughnut: 'doughnut',
  };

  // Single-series bar/column charts with >1 custom seriesColors apply per-bar <c:dPt> colors (+ varyColors=1 in OOXML postprocess)
  const isMultiColorSingleSeriesBar =
    chart.type === 'bar' && chartData.length === 1 && customColors.length > 1;
  const colorCount = isRadial || isMultiColorSingleSeriesBar ? labels.length : chartData.length;
  const colorSource = isMultiColorSingleSeriesBar ? customColors : baseColors;
  const chartColors = Array.from(
    { length: Math.max(1, colorCount) },
    (_, i) => colorSource[i % colorSource.length],
  );

  const dataLabelPositionProp = !showDataLabels
    ? {}
    : chart.type === 'bar'
      ? { dataLabelPosition: (isStacked ? 'ctr' : 'outEnd') as 'ctr' | 'outEnd' }
      : chart.type === 'line'
        ? { dataLabelPosition: 't' as const }
        : chart.type === 'pie'
          ? { dataLabelPosition: 'bestFit' as const }
          : {};

  const unitTrimmed = (chart.unit || '').trim();
  const isPercentUnit = unitTrimmed === '%' || unitTrimmed === '％';
  const titleAlreadyShowsUnit = Boolean(
    unitTrimmed && chart.title && chart.title.toLowerCase().includes(unitTrimmed.toLowerCase()),
  );
  const { appendUnitToBarDataLabel, effectiveUnitStr } = resolveBarDataLabelUnitPolicy(chart);
  const showBarUnitOnLabels = chart.type === 'bar' && appendUnitToBarDataLabel && Boolean(effectiveUnitStr);
  const safeNumFmtUnit = (effectiveUnitStr === '％' ? '%' : effectiveUnitStr).replace(/"/g, '');
  const barUnitFmtSuffix =
    showBarUnitOnLabels && safeNumFmtUnit
      ? /^(?:%|x|X|×|倍|°|℃|°C)$/.test(safeNumFmtUnit)
        ? `"${safeNumFmtUnit}"`
        : `" ${safeNumFmtUnit}"`
      : '';
  const hasDecimalValues =
    !isRadial &&
    chartData.some((s) =>
      s.values.some(
        (v) =>
          typeof v === 'number' &&
          Number.isFinite(v) &&
          !Number.isInteger(v) &&
          Math.abs(v - Math.round(v)) > 1e-9,
      ),
    );
  const nonRadialDataLabelFormatCode =
    chart.type === 'bar'
      ? hasDecimalValues
        ? `0.##${barUnitFmtSuffix}`
        : barUnitFmtSuffix === '"%"'
          ? '0"%"'
          : `#,##0${barUnitFmtSuffix}`
      : hasDecimalValues
        ? isPercentUnit
          ? '0.##"%"'
          : '0.##'
        : isPercentUnit
          ? '0"%"'
          : '#,##0';

  const rawLegendPos = (
    chart as SlideChart & { legendPos?: 'top' | 'bottom' | 'left' | 'right' | 't' | 'b' | 'l' | 'r' }
  ).legendPos;
  const useBottomRadialLegend =
    isRadial &&
    showLegend &&
    (rawLegendPos === 'bottom' ||
      rawLegendPos === 'b' ||
      box.w / Math.max(1, box.h) <= 1.28);
  const resolvedLegendPos: 't' | 'b' | 'l' | 'r' = isRadial
    ? useBottomRadialLegend
      ? 'b'
      : 'r'
    : 't';

  const titleText = showTitle && chart.title ? chart.title.trim() : '';
  const renderChartTitle = titleText.length > 0;
  const showRadialCatLabels = isRadial && !showLegend && showDataLabels;
  const opts: PptxGenJS.IChartOpts = {
    x: pxToIn(box.x),
    y: pxToIn(box.y),
    w: pxToIn(box.w),
    h: pxToIn(box.h),
    chartColors,
    showTitle: renderChartTitle,
    ...(renderChartTitle
      ? {
          title: titleText,
          titleColor: dataLabelHex,
          titleFontFace,
          titleFontSize: isCompactChart ? 10 : 13,
          titleBold: true,
        }
      : {}),
    showLegend,
    legendPos: resolvedLegendPos,
    legendFontFace: cjkFont,
    legendFontSize: 10,
    legendColor: labelHex,
    // For radial (pie/doughnut) charts, NEVER enable both showValue & showPercent together:
    // PptxGenJS sets formatCode="0%" whenever showPercent=true, which formats raw 34 as "3400%, 34%"!
    showValue: isRadial ? false : showDataLabels,
    showLabel: showRadialCatLabels,
    showLeaderLines: showRadialCatLabels,
    ...(isRadial ? { dataBorder: { pt: 1, color: chartBgHex } } : {}),
    dataLabelColor: dataLabelHex,
    dataLabelFontFace: cjkFont,
    dataLabelFontSize: isCompactChart ? 10 : 12,
    dataLabelFontBold: true,
    // ECMA-376 valid dLblPos per chart type (bar=outEnd/ctr, line=t, pie=bestFit; area & doughnut omit dLblPos!)
    ...dataLabelPositionProp,
    showPercent: isRadial && showDataLabels,
    dataLabelFormatCode: isRadial ? '0%' : nonRadialDataLabelFormatCode,
    catAxisLabelColor: labelHex,
    catAxisLabelFontFace: cjkFont,
    catAxisLabelFontSize: isCompactChart ? 10 : 12,
    catAxisLineShow: false,
    valAxisLabelColor: valAxisLabelHex,
    valAxisLabelFontFace: cjkFont,
    valAxisLabelFontSize: isCompactChart ? 9 : 10,
    valAxisLineShow: false,
    ...(!isRadial && isPercentUnit
      ? { valAxisLabelFormatCode: hasDecimalValues ? '0.##"%"' : '0"%"' }
      : {}),
    ...(!isRadial &&
    unitTrimmed &&
    !isPercentUnit &&
    !(showBarUnitOnLabels && showDataLabels) &&
    !titleAlreadyShowsUnit &&
    box.w >= 340 &&
    box.h >= 220
      ? {
          showValAxisTitle: true,
          valAxisTitle: unitTrimmed,
          valAxisTitleColor: valAxisLabelHex,
          valAxisTitleFontFace: cjkFont,
          valAxisTitleFontSize: 10,
        }
      : {}),
    valGridLine: { color: gridHex, style: 'dash', size: 0.5 },
    catGridLine: { style: 'none' },
    plotArea: { fill: { color: chartBgHex, transparency: 100 } },
    chartArea: { fill: { color: chartBgHex, transparency: 100 } },
  };

  if (chart.type === 'bar' || chart.type === 'line' || chart.type === 'area') {
    let rawMin: number | null = null;
    let rawMax: number | null = null;
    if (isStacked) {
      for (let i = 0; i < labels.length; i++) {
        let posSum = 0;
        let negSum = 0;
        for (const s of chartData) {
          const v = s.values[i] ?? 0;
          if (!Number.isFinite(v)) continue;
          if (v >= 0) posSum += v;
          else negSum += v;
        }
        rawMin = rawMin === null ? negSum : Math.min(rawMin, negSum);
        rawMax = rawMax === null ? posSum : Math.max(rawMax, posSum);
      }
    } else {
      const allVals = chartData
        .flatMap((s) => s.values)
        .filter((v) => typeof v === 'number' && Number.isFinite(v));
      if (allVals.length > 0) {
        rawMin = Math.min(...allVals);
        rawMax = Math.max(...allVals);
      }
    }
    if (rawMin !== null && rawMax !== null) {
      const yAxis = computeNiceYAxisRange(rawMin, rawMax, 4);
      opts.valAxisMinVal = yAxis.minVal;
      opts.valAxisMaxVal = yAxis.maxVal;
      opts.valAxisMajorUnit = yAxis.step;
    }
  }

  if (chart.type === 'bar') {
    opts.barDir = chart.barDir === 'bar' ? 'bar' : 'col';
    opts.barGrouping = isStacked ? 'stacked' : 'clustered';
    opts.barGapWidthPct =
      isStacked || (chart.barDir === 'bar' && effectiveSeries.length === 1) ? 55 : 85;
  } else if (chart.type === 'area') {
    opts.barGrouping = isStacked ? 'stacked' : 'standard';
    opts.chartColorsOpacity = isStacked ? 75 : 55;
  } else if (chart.type === 'line') {
    opts.lineSize = 2.5;
    opts.lineSmooth = true;
    opts.lineDataSymbol = 'circle';
    opts.lineDataSymbolSize = 6;
  } else if (chart.type === 'doughnut') {
    opts.holeSize = 55;
  }

  pptxSlide.addChart(chartTypeMap[chart.type], chartData, opts);
}

function addNativeTable(
  pptxSlide: PptxGenJS.Slide,
  box: { x: number; y: number; w: number; h: number },
  table: SlideTable,
  ds: DesignSystem,
) {
  const st = table.style;
  const cjkFont = resolveDesktopCjkFont(ds.typography.bodyFont);
  const headers = Array.isArray(table.headers) ? table.headers : [];
  const rows = Array.isArray(table.rows) ? table.rows : [];
  const effectiveNoHeaderRow = Boolean(st?.noHeaderRow || headers.length === 0);
  const colCount =
    headers.length > 0
      ? headers.length
      : Math.max(1, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)));
  const totalW = pxToIn(box.w);
  const colWidthsPct = resolveTableColumnWidthsPct(table);
  const colW = colWidthsPct.map((pct) => Number(((totalW * pct) / 100).toFixed(4)));
  const colWSum = colW.reduce((a, b) => a + b, 0);
  const colWResidual = Number((totalW - colWSum).toFixed(4));
  if (Math.abs(colWResidual) > 0 && colW.length > 0) {
    let maxIdx = 0;
    for (let i = 1; i < colW.length; i++) {
      if (colW[i] > colW[maxIdx]) maxIdx = i;
    }
    colW[maxIdx] = Number((colW[maxIdx] + colWResidual).toFixed(4));
  }
  const resolveColAlign = (cIdx: number): 'left' | 'center' | 'right' => {
    const explicit = st?.colAligns?.[cIdx];
    if (explicit === 'left' || explicit === 'center' || explicit === 'right') return explicit;
    return effectiveNoHeaderRow ? 'center' : cIdx === 0 ? 'left' : 'center';
  };

  const rawBodyRows = effectiveNoHeaderRow
    ? headers.length > 0
      ? [headers, ...rows]
      : rows
    : rows;
  // Normalize EVERY row to exact colCount so OOXML <a:tr> cell count ALWAYS matches <a:tblGrid> (zero ragged tables!)
  const allBodyRows = rawBodyRows.map((row) =>
    Array.from({ length: colCount }, (_, ci) => String(row?.[ci] ?? '')),
  );
  const rowCount = effectiveNoHeaderRow ? allBodyRows.length : 1 + allBodyRows.length;
  if (rowCount === 0) return;
  const rowH = Number((pxToIn(box.h) / Math.max(1, rowCount)).toFixed(4));

  const borderColor = cleanHex(st?.borderHex || ds.palette.border);
  const borderPt = Number(Math.max(0.5, (st?.borderWidthPx ?? 1) * 0.75).toFixed(2));
  const accentHex = cleanHex(ds.palette.accent);
  const accentSoftHex = cleanHex(ds.palette.accentSoft);
  const surfaceHex = cleanHex(st?.cellFillHex || ds.palette.surface);
  const surfaceAltHex = cleanHex(
    st?.altRowFillHex || (st?.cellFillHex ? st.cellFillHex : ds.palette.surfaceAlt),
  );
  const headerBgHex = cleanHex(st?.headerFillHex || ds.palette.surfaceAlt);
  const primaryTxt = cleanHex(st?.textColorHex || ds.palette.textPrimary);
  const secondaryTxt = cleanHex(st?.textColorHex || ds.palette.textSecondary);
  const onAccentTxt = ensureContrastHex6(ds.isDark ? '0B0D12' : 'FFFFFF', accentHex, true);
  const headerTxt = st?.headerTextColorHex
    ? ensureContrastHex6(cleanHex(st.headerTextColorHex), headerBgHex, false)
    : ensureContrastHex6(primaryTxt, headerBgHex, true);
  const rowHPx = box.h / Math.max(2, rowCount);
  const avgColWPx = box.w / Math.max(1, colCount);
  const padVPx =
    st?.cellPaddingPx !== undefined
      ? st.cellPaddingPx
      : Math.max(4, Math.min(12, Math.round(rowHPx * 0.14)));
  const padHPx =
    st?.cellPaddingPx !== undefined
      ? st.cellPaddingPx
      : Math.max(8, Math.min(18, Math.round(avgColWPx * 0.045)));
  let inferredBodyFsPx =
    rowHPx >= 48
      ? Math.round(Math.max(16, Math.min(22, rowHPx * 0.24)))
      : Math.round(Math.max(12, Math.min(16, rowHPx * 0.34)));
  if (!st?.fontSizePx) {
    const availH = Math.max(16, rowHPx - padVPx * 2);
    const cellEntries: Array<{ txt: string; ci: number }> = [
      ...(effectiveNoHeaderRow
        ? []
        : headers.map((h, ci) => ({ txt: String(h ?? ''), ci }))),
      ...allBodyRows.flatMap((r) => r.map((c, ci) => ({ txt: c, ci }))),
    ];
    while (inferredBodyFsPx > 12) {
      let overflows = false;
      for (const { txt, ci } of cellEntries) {
        const thisColWPx = (box.w * (colWidthsPct[ci] ?? 100 / colCount)) / 100;
        const availW = Math.max(48, thisColWPx - padHPx * 2);
        let units = 0;
        for (const ch of txt) {
          units += /[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f]/.test(ch) ? 1.02 : 0.58;
        }
        const lines = Math.max(1, Math.ceil((units * inferredBodyFsPx) / availW));
        if (lines * inferredBodyFsPx * 1.38 > availH) {
          overflows = true;
          break;
        }
      }
      if (!overflows) break;
      inferredBodyFsPx--;
    }
  }
  const effectiveBodyFsPx = st?.fontSizePx ?? inferredBodyFsPx;
  const headerFsPx = Math.min(28, effectiveBodyFsPx + (effectiveBodyFsPx >= 18 ? 2 : 1));
  const cellFontPt = Number(Math.max(7, effectiveBodyFsPx * 0.75).toFixed(1));
  const headerFontPt = Number(Math.min(24, Math.max(7.5, headerFsPx * 0.75)).toFixed(1));
  const padVPt = Number(Math.max(2, padVPx * 0.75).toFixed(2));
  const padHPt = Number(Math.max(2, padHPx * 0.75).toFixed(2));
  const cellMargin: [number, number, number, number] = [padVPt, padHPt, padVPt, padHPt];
  const buildCellText = (
    rawText: string,
    runOpts: { bold: boolean; fontFace: string; fontSize: number; color: string },
  ): string | PptxGenJS.TextProps[] => {
    const segs = splitUnicodeSuperscriptSegments(rawText);
    if (segs.length <= 1 && !segs[0]?.superscript) return rawText;
    return segs.map((seg) => ({
      text: seg.text,
      options: seg.superscript ? { ...runOpts, superscript: true } : { ...runOpts },
    }));
  };
  const makeBorder = (
    isHeader: boolean,
  ): [
    PptxGenJS.BorderProps,
    PptxGenJS.BorderProps,
    PptxGenJS.BorderProps,
    PptxGenJS.BorderProps,
  ] =>
    st?.allBorders
      ? [
          { pt: borderPt, color: borderColor },
          { pt: borderPt, color: borderColor },
          { pt: borderPt, color: borderColor },
          { pt: borderPt, color: borderColor },
        ]
      : [
          { pt: 0, color: borderColor },
          { pt: 0, color: borderColor },
          { pt: isHeader ? Math.max(1.5, borderPt) : borderPt, color: borderColor },
          { pt: 0, color: borderColor },
        ];

  const tableRows: PptxGenJS.TableRow[] = [];

  if (!effectiveNoHeaderRow) {
    const normalizedHeaders = Array.from({ length: colCount }, (_, cIdx) => String(headers[cIdx] ?? ''));
    tableRows.push(
      normalizedHeaders.map((h, cIdx) => {
        const isHi = table.highlightCol === cIdx;
        const hdrColor = isHi ? onAccentTxt : headerTxt;
        return {
          text: buildCellText(h, {
            bold: true,
            fontFace: cjkFont,
            fontSize: headerFontPt,
            color: hdrColor,
          }),
          options: {
            bold: true,
            fontFace: cjkFont,
            fontSize: headerFontPt,
            color: hdrColor,
            fill: { color: isHi ? accentHex : headerBgHex },
            align: resolveColAlign(cIdx),
            valign: 'middle',
            margin: cellMargin,
            border: makeBorder(true),
          },
        };
      }),
    );
  }

  allBodyRows.forEach((row, rIdx) => {
    const baseBg = rIdx % 2 === 1 ? surfaceAltHex : surfaceHex;
    tableRows.push(
      row.map((cell, cIdx) => {
        const isHi = table.highlightCol === cIdx;
        const cellBg = isHi ? accentSoftHex : baseBg;
        const rawCellColor = cIdx === 0 || isHi ? primaryTxt : secondaryTxt;
        const resolvedColor = ensureContrastHex6(rawCellColor, cellBg);
        const isBoldCell = !effectiveNoHeaderRow && (cIdx === 0 || isHi);
        return {
          text: buildCellText(cell, {
            bold: isBoldCell,
            fontFace: cjkFont,
            fontSize: cellFontPt,
            color: resolvedColor,
          }),
          options: {
            bold: isBoldCell,
            fontFace: cjkFont,
            fontSize: cellFontPt,
            color: resolvedColor,
            fill: { color: cellBg },
            align: resolveColAlign(cIdx),
            valign: 'middle',
            margin: cellMargin,
            border: makeBorder(false),
          },
        };
      }),
    );
  });

  pptxSlide.addTable(tableRows, {
    x: pxToIn(box.x),
    y: pxToIn(box.y),
    w: totalW,
    h: pxToIn(box.h),
    colW,
    rowH,
    autoPage: false,
  });
}

interface CompilePatchContext {
  pres: PptxGenJS;
  cjkFont: string;
  ds: DesignSystem;
  assets?: DeckAssetLibrary;
  gradientMap: Map<string, GradientPatchSpec>;
  borderGradientMap: Map<string, BorderGradientPatchSpec>;
  solidBorderMap: Map<string, SolidBorderPatchSpec>;
  shadowMap: Map<string, ShadowPatchSpec>;
  effectMap: Map<string, EffectPatchSpec>;
  customGeomMap: Map<string, CustomGeomPatchSpec>;
  presetGeomMap: Map<string, PresetGeomPatchSpec>;
  noFillSet: Set<string>;
  txBodyMap: Map<string, TxBodyPatchSpec>;
  picPatchMap: Map<string, PicPatchSpec>;
  cutoutPicNames: Set<string>;
  shapeGroups: ShapeGroupPatchSpec[];
  toEmbeddablePng: (src: string, wPx: number, hPx: number, assetRef?: string) => Promise<string>;
  nextSvgVecId: () => number;
  nextTxtId: () => number;
  nextPicId: () => number;
  nextLineId: () => number;
}

function buildTxBodyFromMeasuredText(
  shapeName: string,
  el: MeasuredTextElement,
  cjkFont: string,
): TxBodyPatchSpec {
  const defaultFont = el.fontFamily || cjkFont;
  const paragraphs: TxBodyParagraphSpec[] = [];
  let currentRuns: TxBodyRunSpec[] = [];

  const pushRun = (
    text: string,
    fontSizePx: number,
    bold: boolean,
    colorHex: string,
    alpha?: number,
  ) => {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    lines.forEach((seg, idx) => {
      if (idx > 0) {
        paragraphs.push({ runs: currentRuns });
        currentRuns = [];
      }
      if (seg.length > 0 || lines.length === 1) {
        currentRuns.push({
          text: seg,
          fontFamily: defaultFont,
          fontSizePx,
          bold,
          fontWeight: bold ? 700 : 400,
          colorHex: cleanHex(colorHex),
          alpha: alpha !== undefined && alpha < 0.995 ? alpha : undefined,
        });
      }
    });
  };

  if (el.runs.length > 0) {
    for (const r of el.runs) {
      pushRun(r.text, r.fontSizePx, r.bold, r.colorHex, el.alpha);
    }
  } else {
    pushRun(el.plainText || '', el.fontSizePx, el.bold, el.colorHex, el.alpha);
  }
  paragraphs.push({ runs: currentRuns });

  return {
    shapeName,
    defaultFontFamily: defaultFont,
    defaultAlign: el.align,
    valign: el.valign,
    defaultLineHeightRatio: el.lineHeightRatio,
    lang: 'zh-CN',
    paragraphs,
  };
}

function buildTxBodyFromFreeformText(
  shapeName: string,
  el: FreeformElement,
  ds: DesignSystem,
  cjkFont: string,
): TxBodyPatchSpec {
  const defaultFont = el.fontFamily || cjkFont;
  const defaultFs = el.fontSizePx ?? 18;
  const defaultWeight = resolveTextWeight(el);
  const defaultColor = cleanHex(el.colorHex || ds.palette.textPrimary);
  const elemOpacity = Math.max(0, Math.min(1, el.opacity ?? 1));
  const pad = resolveTextPadding(el.paddingPx);

  const paragraphs: TxBodyParagraphSpec[] = [];

  const convertBullet = (
    b?: 'none' | 'disc' | 'dash' | 'number',
  ): 'none' | 'disc' | 'dash' | 'number' | undefined => {
    if (!b || b === 'none') return 'none';
    return b;
  };

  if (el.paragraphs && el.paragraphs.length > 0) {
    for (const para of el.paragraphs) {
      const subParas: TxBodyRunSpec[][] = [[]];
      for (const run of para.runs) {
        const segs = (run.text ?? '').replace(/\r\n/g, '\n').split('\n');
        segs.forEach((seg, sIdx) => {
          if (sIdx > 0) subParas.push([]);
          const runWeight = resolveTextWeight({
            fontWeight:
              run.fontWeight ??
              (run.bold !== undefined ? (run.bold ? 700 : 400) : el.fontWeight),
            bold: run.bold ?? el.bold,
          });
          const combinedAlpha = Number(((run.alpha ?? 1) * elemOpacity).toFixed(4));
          const grad = run.gradient ?? el.textGradient;
          const stroke = run.textStroke ?? el.textStroke;
          const shadow = run.shadow ?? el.textShadow;
          const glow = run.glow ?? el.textGlow;
          subParas[subParas.length - 1].push({
            text: seg,
            fontFamily: run.fontFamily || defaultFont,
            fontSizePx: run.fontSizePx ?? defaultFs,
            fontWeight: runWeight,
            bold: runWeight >= 600,
            italic: run.italic ?? el.italic,
            underline: run.underline ?? el.underline,
            strike: run.strike ?? el.strike,
            colorHex: cleanHex(run.colorHex || el.colorHex || ds.palette.textPrimary),
            alpha: combinedAlpha < 0.995 ? combinedAlpha : undefined,
            letterSpacingPx: run.letterSpacingPx ?? el.letterSpacingPx,
            baselineShiftPct: run.baselineShiftPct ?? el.baselineShiftPct,
            highlightHex: run.highlightHex ?? el.highlightHex,
            gradient:
              grad && grad.stops.length >= 2
                ? {
                    angleDeg: grad.angleDeg ?? 180,
                    stops: grad.stops.map((s) => ({
                      pos: s.pos,
                      hex: cleanHex(s.colorHex),
                      alpha:
                        s.alpha !== undefined
                          ? Number((s.alpha * elemOpacity).toFixed(4))
                          : elemOpacity < 0.995
                            ? elemOpacity
                            : undefined,
                    })),
                  }
                : undefined,
            textStroke: stroke
              ? {
                  colorHex: cleanHex(stroke.colorHex),
                  widthPx: stroke.widthPx,
                  alpha: stroke.alpha,
                }
              : undefined,
            shadow: shadow
              ? {
                  colorHex: cleanHex(shadow.colorHex, '000000'),
                  alpha: shadow.alpha,
                  blurPx: shadow.blurPx,
                  offsetX: shadow.offsetX,
                  offsetY: shadow.offsetY,
                }
              : undefined,
            glow: glow
              ? {
                  colorHex: cleanHex(glow.colorHex),
                  alpha: glow.alpha,
                  radiusPx: glow.radiusPx,
                }
              : undefined,
          });
        });
      }
      subParas.forEach((runs, idx) => {
        paragraphs.push({
          align: para.align ?? el.align ?? 'left',
          lineHeightRatio: para.lineHeightRatio ?? el.lineHeightRatio ?? 1.32,
          spaceBeforePx: idx === 0 ? para.spaceBeforePx : undefined,
          spaceAfterPx: idx === subParas.length - 1 ? para.spaceAfterPx : undefined,
          ...(para.indentLeftPx && para.indentLeftPx > 0 ? { indentLeftPx: para.indentLeftPx } : {}),
          bullet: idx === 0 ? convertBullet(para.bullet) : 'none',
          runs,
        });
      });
    }
  } else {
    const rawLines = (el.text || '').replace(/\r\n/g, '\n').split('\n');
    for (const line of rawLines) {
      paragraphs.push({
        align: el.align || 'left',
        lineHeightRatio: el.lineHeightRatio ?? 1.32,
        runs: [
          {
            text: line,
            fontFamily: defaultFont,
            fontSizePx: defaultFs,
            fontWeight: defaultWeight,
            bold: defaultWeight >= 600,
            italic: el.italic,
            underline: el.underline,
            strike: el.strike,
            colorHex: defaultColor,
            alpha: elemOpacity < 0.995 ? elemOpacity : undefined,
            letterSpacingPx: el.letterSpacingPx,
            baselineShiftPct: el.baselineShiftPct,
            highlightHex: el.highlightHex,
            gradient:
              el.textGradient && el.textGradient.stops.length >= 2
                ? {
                    angleDeg: el.textGradient.angleDeg ?? 180,
                    stops: el.textGradient.stops.map((s) => ({
                      pos: s.pos,
                      hex: cleanHex(s.colorHex),
                      alpha:
                        s.alpha !== undefined
                          ? Number((s.alpha * elemOpacity).toFixed(4))
                          : elemOpacity < 0.995
                            ? elemOpacity
                            : undefined,
                    })),
                  }
                : undefined,
            textStroke: el.textStroke
              ? {
                  colorHex: cleanHex(el.textStroke.colorHex),
                  widthPx: el.textStroke.widthPx,
                  alpha: el.textStroke.alpha,
                }
              : undefined,
            shadow: el.textShadow
              ? {
                  colorHex: cleanHex(el.textShadow.colorHex, '000000'),
                  alpha: el.textShadow.alpha,
                  blurPx: el.textShadow.blurPx,
                  offsetX: el.textShadow.offsetX,
                  offsetY: el.textShadow.offsetY,
                }
              : undefined,
            glow: el.textGlow
              ? {
                  colorHex: cleanHex(el.textGlow.colorHex),
                  alpha: el.textGlow.alpha,
                  radiusPx: el.textGlow.radiusPx,
                }
              : undefined,
          },
        ],
      });
    }
  }

  return {
    shapeName,
    defaultFontFamily: defaultFont,
    defaultAlign: el.align || 'left',
    valign: el.valign || 'top',
    defaultLineHeightRatio: el.lineHeightRatio ?? 1.32,
    verticalText: Boolean(el.verticalText),
    paddingPx: pad,
    lang: 'zh-CN',
    paragraphs,
  };
}

function isNeutralGlassColorHex(hex: string | undefined, ds: DesignSystem): boolean {
  const norm = cleanHex(hex, '');
  if (!norm) return true;
  const neutrals = new Set([
    'FFFFFF',
    '000000',
    cleanHex(ds.palette.bg, ''),
    cleanHex(ds.palette.surface, ''),
    cleanHex(ds.palette.surfaceAlt, ''),
    cleanHex(ds.palette.border, ''),
  ]);
  if (neutrals.has(norm)) return true;
  const r = parseInt(norm.slice(0, 2), 16);
  const g = parseInt(norm.slice(2, 4), 16);
  const b = parseInt(norm.slice(4, 6), 16);
  return Math.max(r, g, b) - Math.min(r, g, b) < 20;
}

function emitBottomGlowShape(
  pptxSlide: PptxGenJS.Slide,
  ctx: CompilePatchContext,
  glowName: string,
  box: { x: number; y: number; w: number; h: number },
  glowHexRaw: string,
  rawGlowAlphaInput: number,
  elemOpacity: number,
  rotationDeg?: number,
): boolean {
  if (box.w < 40 || box.h < 28) return false;
  const glowW = Math.max(24, box.w * 0.72);
  const glowH = resolveBottomGlowHeight(box.h);
  const glowX = box.x + (box.w - glowW) / 2;
  const glowY = Math.min(CANVAS_H - glowH, box.y + box.h - glowH * 0.62);
  const glowHex = cleanHex(glowHexRaw);
  const rawGlowAlpha = Math.max(0.08, Math.min(0.95, rawGlowAlphaInput));
  const glowAlpha = Number(Math.max(0.01, rawGlowAlpha * elemOpacity).toFixed(4));

  // P0 #3: Smooth radial attenuation finishing at pos=66% (<=68%) + native <a:softEdge> to prevent hard clip!
  ctx.gradientMap.set(glowName, {
    shapeName: glowName,
    fromHex: glowHex,
    toHex: glowHex,
    angleDeg: 0,
    type: 'radial',
    fillToRect: { l: 50000, t: 50000, r: 50000, b: 50000 },
    stops: [
      { pos: 0, hex: glowHex, alpha: glowAlpha },
      { pos: 36, hex: glowHex, alpha: Number((glowAlpha * 0.34).toFixed(4)) },
      { pos: 66, hex: glowHex, alpha: 0 },
      { pos: 100, hex: glowHex, alpha: 0 },
    ],
  });
  ctx.effectMap.set(glowName, {
    shapeName: glowName,
    softEdgePx: 6,
  });

  pptxSlide.addShape(ctx.pres.ShapeType.ellipse, {
    objectName: glowName,
    x: pxToIn(glowX),
    y: pxToIn(glowY),
    w: pxToIn(glowW),
    h: pxToIn(glowH),
    rotate: normalizePptxRotate(rotationDeg),
    fill: { color: glowHex, transparency: alphaToTransparency(glowAlpha) },
    line: { type: 'none' },
  });
  return true;
}

function emitNativeSvgMarkupLayers(
  pptxSlide: PptxGenJS.Slide,
  ctx: CompilePatchContext,
  slideIdx: number,
  svgMarkup: string,
  box: {
    x: number;
    y: number;
    w: number;
    h: number;
    opacity?: number;
    rotationDeg?: number;
    flipH?: boolean;
    flipV?: boolean;
  },
): string | null {
  const layers = extractMultiColorSvgLayers(svgMarkup);
  if (layers && layers.length >= 1) {
    const baseVecName = `sc_svgvec_${slideIdx}_${ctx.nextSvgVecId()}`;
    const elemAlpha = Math.max(0, Math.min(1, box.opacity ?? 1));
    const memberNames: string[] = [];
    layers.forEach((layer, lIdx) => {
      const layerName = layers.length === 1 ? baseVecName : `${baseVecName}_l${lIdx}`;
      const isStrokeOnly = !layer.fillHex && Boolean(layer.strokeHex);
      ctx.customGeomMap.set(layerName, {
        shapeName: layerName,
        svgPath: layer.svgPath,
        fillNone: isStrokeOnly,
      });
      const fillAlpha = Number(((layer.fillAlpha ?? 1) * elemAlpha).toFixed(4));
      const strokeAlpha = Number(((layer.strokeAlpha ?? 1) * elemAlpha).toFixed(4));
      const vbScale =
        layer.vbW && layer.vbH && layer.vbW > 0 && layer.vbH > 0
          ? Math.sqrt((Math.max(4, box.w) * Math.max(4, box.h)) / (layer.vbW * layer.vbH))
          : 1;
      const strokeWidthPt = Number(
        Math.max(0.5, Math.min(14, (layer.strokeWidthPx ?? 1.5) * vbScale * 0.75)).toFixed(2),
      );
      if (layer.strokeHex && strokeAlpha < 0.995) {
        ctx.solidBorderMap.set(layerName, {
          shapeName: layerName,
          colorHex: cleanHex(layer.strokeHex),
          widthPt: strokeWidthPt,
          alpha: strokeAlpha,
        });
      }
      pptxSlide.addShape(ctx.pres.ShapeType.rect, {
        objectName: layerName,
        x: pxToIn(box.x),
        y: pxToIn(box.y),
        w: pxToIn(Math.max(4, box.w)),
        h: pxToIn(Math.max(4, box.h)),
        rotate: normalizePptxRotate(box.rotationDeg),
        flipH: box.flipH || undefined,
        flipV: box.flipV || undefined,
        fill: layer.fillHex
          ? { color: cleanHex(layer.fillHex), transparency: alphaToTransparency(fillAlpha) }
          : { type: 'none' },
        line: layer.strokeHex
          ? {
              color: cleanHex(layer.strokeHex),
              width: strokeWidthPt,
            }
          : { type: 'none' },
      });
      if (!layer.fillHex) ctx.noFillSet.add(layerName);
      memberNames.push(layerName);
    });
    if (memberNames.length === 1) {
      return memberNames[0];
    }
    const grpName = `${baseVecName}_vec_group`;
    ctx.shapeGroups.push({
      groupName: grpName,
      memberShapeNames: memberNames,
    });
    return grpName;
  }

  const single = extractNativeVectorFromSvgMarkup(svgMarkup);
  if (single) {
    const vecName = `sc_svgvec_${slideIdx}_${ctx.nextSvgVecId()}`;
    const isStrokeOnly = !single.fillHex && Boolean(single.strokeHex);
    const elemAlpha = Math.max(0, Math.min(1, box.opacity ?? 1));
    ctx.customGeomMap.set(vecName, {
      shapeName: vecName,
      svgPath: single.svgPath,
      fillNone: isStrokeOnly,
    });
    pptxSlide.addShape(ctx.pres.ShapeType.rect, {
      objectName: vecName,
      x: pxToIn(box.x),
      y: pxToIn(box.y),
      w: pxToIn(Math.max(4, box.w)),
      h: pxToIn(Math.max(4, box.h)),
      rotate: normalizePptxRotate(box.rotationDeg),
      flipH: box.flipH || undefined,
      flipV: box.flipV || undefined,
      fill: single.fillHex
        ? { color: cleanHex(single.fillHex), transparency: alphaToTransparency(elemAlpha) }
        : { type: 'none' },
      line: single.strokeHex
        ? {
            color: cleanHex(single.strokeHex),
            width: Number(Math.max(0.75, (single.strokeWidthPx ?? 1.5) * 0.75).toFixed(2)),
          }
        : { type: 'none' },
    });
    if (!single.fillHex) ctx.noFillSet.add(vecName);
    return vecName;
  }
  return null;
}

async function emitFreeformElementDirect(
  pptxSlide: PptxGenJS.Slide,
  el: FreeformElement,
  slideIdx: number,
  ctx: CompilePatchContext,
  shapeCounterRef: { value: number },
  allElements?: FreeformElement[],
): Promise<string | null> {
  if (el.hidden) return null;
  const ds = ctx.ds;
  const elemOpacity = Math.max(0, Math.min(1, el.opacity ?? 1));

  if (el.kind === 'image') {
    const asset = el.assetRef && ctx.assets ? ctx.assets[el.assetRef] : undefined;
    const svgMarkup = el.svgMarkup || asset?.svgMarkup;
    const src = el.src || asset?.src;

    if (svgMarkup) {
      const vecRoot = emitNativeSvgMarkupLayers(pptxSlide, ctx, slideIdx, svgMarkup, {
        x: el.x,
        y: el.y,
        w: el.w,
        h: el.h,
        opacity: elemOpacity,
        rotationDeg: el.rotationDeg,
        flipH: el.flipH,
        flipV: el.flipV,
      });
      if (vecRoot) return vecRoot;
    }

    if (!src) return null;
    const pngData = await ctx.toEmbeddablePng(src, el.w, el.h, el.assetRef);
    const picName = `sc_pic_${slideIdx}_${ctx.nextPicId()}`;
    if (el.transparentAsset) {
      ctx.cutoutPicNames.add(picName);
    }
    const fitMode: 'cover' | 'contain' = el.fit === 'contain' ? 'contain' : 'cover';
    const picGeom = resolveRasterPictureGeometry(
      pngData,
      { x: el.x, y: el.y, w: Math.max(4, el.w), h: Math.max(4, el.h) },
      fitMode,
      el.cropRect,
    );
    const imgOpts: PptxGenJS.ImageProps & { objectName?: string } = {
      objectName: picName,
      data: pngData,
      x: pxToIn(picGeom.x),
      y: pxToIn(picGeom.y),
      w: pxToIn(picGeom.w),
      h: pxToIn(picGeom.h),
      rotate: normalizePptxRotate(el.rotationDeg),
      flipH: el.flipH || undefined,
      flipV: el.flipV || undefined,
    };
    pptxSlide.addImage(imgOpts);

    const rPx = el.radiusPx ?? 0;
    const minDim = Math.max(1, Math.min(picGeom.w, picGeom.h));
    const clipPrst =
      el.clipShape === 'ellipse'
        ? 'ellipse'
        : el.clipShape === 'diamond'
          ? 'diamond'
          : el.clipShape === 'hexagon'
            ? 'hexagon'
            : el.clipShape === 'roundRect' || (el.clipShape !== 'rect' && rPx > 0)
              ? 'roundRect'
              : undefined;
    const effectiveRoundRadiusPx =
      clipPrst === 'roundRect' ? (rPx > 0 ? rPx : el.clipShape === 'roundRect' ? 12 : 0) : 0;
    const clipRadiusAdj =
      clipPrst === 'roundRect' && effectiveRoundRadiusPx > 0
        ? Math.round(Math.min(0.5, effectiveRoundRadiusPx / minDim) * 100000)
        : undefined;
    const hasCrop = Boolean(picGeom.cropRect);
    const hasBorder = Boolean(el.borderHex && (el.borderWidthPx ?? 1) > 0);
    const hasEffect = Boolean(el.shadow || el.innerShadow || el.glow || el.softEdgePx);

    if (
      clipPrst ||
      elemOpacity < 0.995 ||
      hasCrop ||
      hasBorder ||
      hasEffect
    ) {
      ctx.picPatchMap.set(picName, {
        picName,
        clipPrst,
        clipRadiusAdj,
        opacity: elemOpacity < 0.995 ? elemOpacity : undefined,
        cropRect: hasCrop ? picGeom.cropRect : undefined,
        border: hasBorder
          ? {
              colorHex: cleanHex(el.borderHex),
              widthPt: Number(Math.max(0.5, (el.borderWidthPx ?? 1) * 0.75).toFixed(2)),
              alpha:
                el.borderAlpha !== undefined
                  ? Number((el.borderAlpha * elemOpacity).toFixed(4))
                  : elemOpacity < 0.995
                    ? elemOpacity
                    : undefined,
              dash: mapBorderDashToOoxml(el.borderDash),
            }
          : undefined,
        effect: hasEffect
          ? {
              glow: el.glow
                ? {
                    colorHex: cleanHex(el.glow.colorHex),
                    alpha: el.glow.alpha,
                    radiusPx: el.glow.radiusPx,
                  }
                : undefined,
              innerShadow: el.innerShadow
                ? {
                    colorHex: cleanHex(el.innerShadow.colorHex, '000000'),
                    alpha: el.innerShadow.alpha,
                    blurPx: el.innerShadow.blurPx,
                    offsetX: el.innerShadow.offsetX,
                    offsetY: el.innerShadow.offsetY,
                  }
                : undefined,
              outerShadow: el.shadow
                ? {
                    colorHex: cleanHex(el.shadow.colorHex, '000000'),
                    alpha: el.shadow.alpha,
                    blurPx: el.shadow.blurPx,
                    offsetX: el.shadow.offsetX,
                    offsetY: el.shadow.offsetY,
                  }
                : undefined,
              softEdgePx: el.softEdgePx,
            }
          : undefined,
      });
    }

    return picName;
  }

  if (el.kind === 'shape') {
    const asset = el.assetRef && ctx.assets ? ctx.assets[el.assetRef] : undefined;
    const resolvedSvg = el.svgMarkup || asset?.svgMarkup;
    const mat = resolveGlassMaterial(el, ds);

    // Pure SVG markup vector shape (single or multi-color!) when no explicit shape fill/glass override
    if (!el.svgPath && resolvedSvg && !el.fillHex && !el.fill && !mat.isGlass) {
      const vecRoot = emitNativeSvgMarkupLayers(pptxSlide, ctx, slideIdx, resolvedSvg, {
        x: el.x,
        y: el.y,
        w: el.w,
        h: el.h,
        opacity: elemOpacity,
        rotationDeg: el.rotationDeg,
        flipH: el.flipH,
        flipV: el.flipV,
      });
      if (vecRoot) return vecRoot;
    }

    const shapeIndex = ++shapeCounterRef.value;
    const shapeName = `sc_v3_${slideIdx}_shape_${shapeIndex}`;
    const extractedShapeVec =
      !el.svgPath && resolvedSvg ? extractNativeVectorFromSvgMarkup(resolvedSvg) : null;

    const sKind: ShapeKind = extractedShapeVec
      ? 'svgPath'
      : el.shapeKind || ((el.radiusPx ?? 0) > 0 ? 'roundRect' : 'rect');
    const effectiveSvgPath =
      sKind === 'svgPath' ? el.svgPath || extractedShapeVec?.svgPath : undefined;

    const isHollow = el.fill?.type === 'none' || sKind === 'arc';
    const isBackdropSlice = el.fill?.type === 'backdrop-blur-slice';
    const isStrokeOnlyVec = Boolean(
      isHollow || (extractedShapeVec && !extractedShapeVec.fillHex && extractedShapeVec.strokeHex),
    );

    const mappedShape = mapPresetShapeToPptx(ctx.pres, sKind);
    const shapeType = mappedShape.shapeType;

    const rPx = resolveShapeRadiusPx(sKind, el.w, el.h, el.radiusPx);
    const clampedRadiusIn = pxToIn(rPx);

    // Match slide-html.ts glass-specular parity:
    // 1) Read chromatic el.borderHex BEFORE falling back to ds.palette.accent.
    // 2) When a glass-specular card carries explicit solid borderHex (no borderGradientStops)
    //    or explicit solid fill (el.fill.type === 'solid' / el.fillHex + el.fillAlpha),
    //    preserve its crisp solid fill & border and do NOT inject unrequested synthetic
    //    theme-accent bottom glow or diagonal specular stripes.
    const hasExplicitBorderGradient = Boolean(
      el.borderGradientStops && el.borderGradientStops.length >= 2,
    );
    const hasExplicitFillGradient = Boolean(
      (el.gradientStops && el.gradientStops.length >= 2) ||
        (el.fill?.type === 'linear' && el.fill.stops.length >= 2) ||
        (el.fill?.type === 'radial' && el.fill.stops.length >= 2) ||
        (el.gradientFrom && el.gradientTo),
    );
    const hasExplicitSolidBorder = Boolean(
      el.borderHex && !hasExplicitBorderGradient && (el.borderWidthPx ?? 1) > 0,
    );
    const hasExplicitSolidFill = Boolean(
      !hasExplicitFillGradient &&
        (el.fill?.type === 'solid' ||
          (el.fillHex && typeof el.fillAlpha === 'number')),
    );
    const preserveExplicitSolidGlassSurface = Boolean(
      mat.isGlass && (hasExplicitSolidBorder || hasExplicitSolidFill),
    );

    const effectiveBorderGradientStops = hasExplicitBorderGradient
      ? mat.borderGradientStops
      : preserveExplicitSolidGlassSurface && hasExplicitSolidBorder
        ? undefined
        : mat.borderGradientStops;
    const effectiveFillGradientStops = hasExplicitFillGradient
      ? mat.gradientStops
      : preserveExplicitSolidGlassSurface && hasExplicitSolidFill
        ? undefined
        : mat.gradientStops;
    const effectiveBorderWidthPx =
      el.borderWidthPx ??
      mat.borderWidthPx ??
      (effectiveBorderGradientStops ? 1.5 : el.borderHex ? 1 : undefined);
    const effectiveSpecularHighlight =
      el.specularHighlight !== undefined
        ? Boolean(el.specularHighlight)
        : preserveExplicitSolidGlassSurface
          ? false
          : mat.specularHighlight;

    let effectiveBottomGlowHex: string | undefined;
    if (el.bottomGlowHex) {
      effectiveBottomGlowHex = el.bottomGlowHex;
    } else if (preserveExplicitSolidGlassSurface) {
      effectiveBottomGlowHex = undefined;
    } else if (mat.bottomGlowHex) {
      effectiveBottomGlowHex =
        el.borderHex &&
        !isNeutralGlassColorHex(el.borderHex, ds) &&
        cleanHex(mat.bottomGlowHex) === cleanHex(ds.palette.accent)
          ? el.borderHex
          : mat.bottomGlowHex;
    }

    const groupMembers: string[] = [];

    // 1. P0 #3: Emit bottomGlow FIRST (underneath card, slice, border & specular!)
    if (effectiveBottomGlowHex && !isStrokeOnlyVec) {
      const glowName = `${shapeName}_glow`;
      if (
        emitBottomGlowShape(
          pptxSlide,
          ctx,
          glowName,
          { x: el.x, y: el.y, w: el.w, h: el.h },
          effectiveBottomGlowHex,
          mat.bottomGlowAlpha,
          elemOpacity,
          el.rotationDeg,
        )
      ) {
        groupMembers.push(glowName);
      }
    }

    // 2. Optional backdrop-blur-slice (only for high-texture photographic cards lap_var >= 150)
    if (isBackdropSlice && el.fill?.type === 'backdrop-blur-slice' && el.fill.sliceDataUrl) {
      const slicePicName = `${shapeName}_blur_slice`;
      const slicePng = await ctx.toEmbeddablePng(el.fill.sliceDataUrl, el.w, el.h);
      const sliceGeom = resolveRasterPictureGeometry(
        slicePng,
        { x: el.x, y: el.y, w: Math.max(4, el.w), h: Math.max(4, el.h) },
        'cover',
      );
      const sliceOpts: PptxGenJS.ImageProps & { objectName?: string } = {
        objectName: slicePicName,
        data: slicePng,
        x: pxToIn(sliceGeom.x),
        y: pxToIn(sliceGeom.y),
        w: pxToIn(sliceGeom.w),
        h: pxToIn(sliceGeom.h),
        rotate: normalizePptxRotate(el.rotationDeg),
      };
      pptxSlide.addImage(sliceOpts);
      ctx.picPatchMap.set(slicePicName, {
        picName: slicePicName,
        clipPrst: sKind === 'ellipse' ? 'ellipse' : rPx > 0 ? 'roundRect' : undefined,
        clipRadiusAdj: sKind !== 'ellipse' && rPx > 0 ? computeRoundRectAdj(rPx, el.w, el.h) : undefined,
        opacity: elemOpacity < 0.995 ? elemOpacity : undefined,
        cropRect: sliceGeom.cropRect,
      });
      groupMembers.push(slicePicName);
    }

    // 3. Main shape fill
    const resolvedFillHex =
      el.fill?.type === 'solid'
        ? el.fill.colorHex
        : el.fill?.type === 'backdrop-blur-slice'
          ? el.fill.tintHex || ds.palette.surface
          : extractedShapeVec?.fillHex || el.fillHex || ds.palette.surface;

    const baseSolidAlpha =
      el.fill?.type === 'solid'
        ? (el.fill.alpha ?? el.fillAlpha ?? 1) * elemOpacity
        : el.fill?.type === 'backdrop-blur-slice'
          ? (el.fill.tintAlpha ?? 0.22) * elemOpacity
          : (el.fillAlpha ?? 1) * elemOpacity;

    const usesNoFill = Boolean(
      isHollow ||
        isStrokeOnlyVec ||
        (isBackdropSlice && el.fill?.type === 'backdrop-blur-slice' && !el.fill.tintHex),
    );
    if (usesNoFill) {
      ctx.noFillSet.add(shapeName);
    }

    const shapeOpts: PptxGenJS.ShapeProps = {
      objectName: shapeName,
      x: pxToIn(el.x),
      y: pxToIn(el.y),
      w: pxToIn(Math.max(2, el.w)),
      h: pxToIn(Math.max(2, el.h)),
      rotate: normalizePptxRotate(el.rotationDeg),
      flipH: el.flipH || undefined,
      flipV: el.flipV || undefined,
      fill: usesNoFill
        ? { type: 'none' }
        : {
            color: cleanHex(resolvedFillHex),
            transparency: alphaToTransparency(baseSolidAlpha),
          },
    };

    if ((sKind === 'roundRect' || sKind === 'pill') && clampedRadiusIn > 0) {
      shapeOpts.rectRadius = clampedRadiusIn;
    }

    // Border configuration
    const hasBorderGradient = Boolean(
      effectiveBorderGradientStops && effectiveBorderGradientStops.length >= 2,
    );
    const resolvedBorderWidthPt = Number(
      Math.max(0.5, (effectiveBorderWidthPx ?? (hasBorderGradient ? 1.5 : 1)) * 0.75).toFixed(2),
    );
    const borderDashOoxml = mapBorderDashToOoxml(el.borderDash);

    if (hasBorderGradient && effectiveBorderGradientStops) {
      shapeOpts.line = {
        color: cleanHex(effectiveBorderGradientStops[0].colorHex),
        width: resolvedBorderWidthPt,
      };
      ctx.borderGradientMap.set(shapeName, {
        shapeName,
        widthPt: resolvedBorderWidthPt,
        angleDeg: mat.borderGradientAngle,
        dash: borderDashOoxml,
        stops: effectiveBorderGradientStops.map((st) => {
          const combinedAlpha = Number(((st.alpha ?? 1) * elemOpacity).toFixed(4));
          return {
            pos: st.pos,
            hex: cleanHex(st.colorHex),
            alpha: combinedAlpha < 0.995 ? combinedAlpha : undefined,
          };
        }),
      });
    } else if (el.borderHex && (effectiveBorderWidthPx ?? 0) > 0) {
      const solidBorderAlpha = Number(((el.borderAlpha ?? 1) * elemOpacity).toFixed(4));
      shapeOpts.line = {
        color: cleanHex(el.borderHex),
        width: resolvedBorderWidthPt,
      };
      if (solidBorderAlpha < 0.995 || borderDashOoxml !== 'solid') {
        ctx.solidBorderMap.set(shapeName, {
          shapeName,
          colorHex: cleanHex(el.borderHex),
          widthPt: resolvedBorderWidthPt,
          alpha: solidBorderAlpha,
          dash: borderDashOoxml,
        });
      }
    } else if (extractedShapeVec?.strokeHex) {
      shapeOpts.line = {
        color: cleanHex(extractedShapeVec.strokeHex),
        width: Number(
          Math.max(0.75, (extractedShapeVec.strokeWidthPx ?? 1.5) * 0.75).toFixed(2),
        ),
      };
    } else if (sKind === 'arc') {
      shapeOpts.line = {
        color: cleanHex(el.fillHex || ds.palette.accent),
        width: Number(Math.max(1.5, (el.borderWidthPx ?? 3) * 0.75).toFixed(2)),
      };
    } else {
      shapeOpts.line = { type: 'none' };
    }

    // Fill gradients (DSL v2 fill.linear / fill.radial / legacy gradientStops / gradientFrom-To)
    if (!isHollow && !isBackdropSlice && !isStrokeOnlyVec) {
      if (el.fill?.type === 'radial' && el.fill.stops.length >= 2) {
        const cx = Math.round(Math.max(0, Math.min(1, el.fill.centerX ?? 0.5)) * 100000);
        const cy = Math.round(Math.max(0, Math.min(1, el.fill.centerY ?? 0.5)) * 100000);
        ctx.gradientMap.set(shapeName, {
          shapeName,
          fromHex: cleanHex(el.fill.stops[0].colorHex),
          toHex: cleanHex(el.fill.stops[el.fill.stops.length - 1].colorHex),
          angleDeg: 0,
          type: 'radial',
          fillToRect: { l: cx, t: cy, r: 100000 - cx, b: 100000 - cy },
          stops: el.fill.stops.map((st) => {
            const combinedAlpha = Number(((st.alpha ?? 1) * elemOpacity).toFixed(4));
            return {
              pos: st.pos,
              hex: cleanHex(st.colorHex),
              alpha: combinedAlpha < 0.995 ? combinedAlpha : undefined,
            };
          }),
        });
      } else if (el.fill?.type === 'linear' && el.fill.stops.length >= 2) {
        ctx.gradientMap.set(shapeName, {
          shapeName,
          fromHex: cleanHex(el.fill.stops[0].colorHex),
          toHex: cleanHex(el.fill.stops[el.fill.stops.length - 1].colorHex),
          angleDeg: el.fill.angleDeg ?? el.gradientAngle ?? 135,
          stops: el.fill.stops.map((st) => {
            const combinedAlpha = Number(((st.alpha ?? 1) * elemOpacity).toFixed(4));
            return {
              pos: st.pos,
              hex: cleanHex(st.colorHex),
              alpha: combinedAlpha < 0.995 ? combinedAlpha : undefined,
            };
          }),
        });
      } else if (effectiveFillGradientStops && effectiveFillGradientStops.length >= 2) {
        ctx.gradientMap.set(shapeName, {
          shapeName,
          fromHex: cleanHex(effectiveFillGradientStops[0].colorHex),
          toHex: cleanHex(effectiveFillGradientStops[effectiveFillGradientStops.length - 1].colorHex),
          angleDeg: mat.gradientAngle,
          stops: effectiveFillGradientStops.map((st) => {
            const combinedAlpha = Number(((st.alpha ?? 1) * elemOpacity).toFixed(4));
            return {
              pos: st.pos,
              hex: cleanHex(st.colorHex),
              alpha: combinedAlpha < 0.995 ? combinedAlpha : undefined,
            };
          }),
        });
      } else if (el.gradientFrom && el.gradientTo) {
        ctx.gradientMap.set(shapeName, {
          shapeName,
          fromHex: cleanHex(el.gradientFrom),
          toHex: cleanHex(el.gradientTo),
          angleDeg: el.gradientAngle ?? 90,
          ...(elemOpacity < 0.995
            ? {
                stops: [
                  { pos: 0, hex: cleanHex(el.gradientFrom), alpha: elemOpacity },
                  { pos: 100, hex: cleanHex(el.gradientTo), alpha: elemOpacity },
                ],
              }
            : {}),
        });
      }
    }

    // Geometry patches
    if (sKind === 'svgPath' && effectiveSvgPath) {
      ctx.customGeomMap.set(shapeName, {
        shapeName,
        svgPath: effectiveSvgPath,
        fillNone: isStrokeOnlyVec,
      });
    } else if (mappedShape.presetPrst) {
      ctx.presetGeomMap.set(shapeName, {
        shapeName,
        prst: mappedShape.presetPrst,
      });
    } else if ((sKind === 'roundRect' || sKind === 'pill') && rPx > 0) {
      ctx.presetGeomMap.set(shapeName, {
        shapeName,
        prst: 'roundRect',
        avLst: [{ name: 'adj', val: computeRoundRectAdj(rPx, el.w, el.h) }],
      });
    }

    // Strict ECMA-376 effects (glow -> innerShdw -> outerShdw -> softEdge)
    const outerShdw = el.shadow || mat.shadow;
    if (el.glow || el.innerShadow || outerShdw || el.softEdgePx) {
      ctx.effectMap.set(shapeName, {
        shapeName,
        glow: el.glow
          ? {
              colorHex: cleanHex(el.glow.colorHex),
              alpha: el.glow.alpha,
              radiusPx: el.glow.radiusPx,
            }
          : undefined,
        innerShadow: el.innerShadow
          ? {
              colorHex: cleanHex(el.innerShadow.colorHex, '000000'),
              alpha: el.innerShadow.alpha,
              blurPx: el.innerShadow.blurPx,
              offsetX: el.innerShadow.offsetX,
              offsetY: el.innerShadow.offsetY,
            }
          : undefined,
        outerShadow: outerShdw
          ? {
              colorHex: cleanHex(outerShdw.colorHex, '000000'),
              alpha: outerShdw.alpha,
              blurPx: outerShdw.blurPx,
              offsetX: outerShdw.offsetX,
              offsetY: outerShdw.offsetY,
            }
          : undefined,
        softEdgePx: el.softEdgePx,
      });
    }

    pptxSlide.addShape(shapeType, shapeOpts);
    groupMembers.push(shapeName);

    // 4. Optional 45° diagonal glass specular sheen layer (ON TOP of card body)
    if (effectiveSpecularHighlight && !isHollow && !isStrokeOnlyVec && el.w >= 36 && el.h >= 24) {
      const specName = `${shapeName}_spec`;
      const inset = 1;
      const specOpts: PptxGenJS.ShapeProps = {
        objectName: specName,
        x: pxToIn(el.x + inset),
        y: pxToIn(el.y + inset),
        w: pxToIn(Math.max(4, el.w - inset * 2)),
        h: pxToIn(Math.max(4, el.h - inset * 2)),
        rotate: normalizePptxRotate(el.rotationDeg),
        flipH: el.flipH || undefined,
        flipV: el.flipV || undefined,
        fill: { color: 'FFFFFF', transparency: 90 },
        line: { type: 'none' },
      };
      if ((sKind === 'roundRect' || sKind === 'pill') && clampedRadiusIn > 0) {
        specOpts.rectRadius = clampedRadiusIn;
      }
      if (sKind === 'svgPath' && effectiveSvgPath) {
        ctx.customGeomMap.set(specName, {
          shapeName: specName,
          svgPath: effectiveSvgPath,
        });
      } else if (mappedShape.presetPrst) {
        ctx.presetGeomMap.set(specName, {
          shapeName: specName,
          prst: mappedShape.presetPrst,
        });
      }
      const specPeakAlpha = Number((0.2 * elemOpacity).toFixed(4));
      const specMidAlpha = Number((0.06 * elemOpacity).toFixed(4));
      ctx.gradientMap.set(specName, {
        shapeName: specName,
        fromHex: 'FFFFFF',
        toHex: 'FFFFFF',
        angleDeg: 135,
        type: 'linear',
        stops: [
          { pos: 0, hex: 'FFFFFF', alpha: 0 },
          { pos: 32, hex: 'FFFFFF', alpha: 0 },
          { pos: 47, hex: 'FFFFFF', alpha: specPeakAlpha },
          { pos: 58, hex: 'FFFFFF', alpha: specMidAlpha },
          { pos: 72, hex: 'FFFFFF', alpha: 0 },
          { pos: 100, hex: 'FFFFFF', alpha: 0 },
        ],
      });
      pptxSlide.addShape(shapeType, specOpts);
      groupMembers.push(specName);
    }

    // 5. Optional accentBar (left/top/right/bottom card strip)
    if (el.accentBar) {
      const ab = el.accentBar;
      const abName = `${shapeName}_accent`;
      const inset = ab.insetPx ?? 0;
      const abX = ab.side === 'right' ? el.x + el.w - ab.widthPx - inset : el.x + inset;
      const abY = ab.side === 'bottom' ? el.y + el.h - ab.widthPx - inset : el.y + inset;
      const abW =
        ab.side === 'left' || ab.side === 'right' ? ab.widthPx : Math.max(2, el.w - inset * 2);
      const abH =
        ab.side === 'top' || ab.side === 'bottom' ? ab.widthPx : Math.max(2, el.h - inset * 2);
      if (ab.gradientTo) {
        ctx.gradientMap.set(abName, {
          shapeName: abName,
          fromHex: cleanHex(ab.colorHex),
          toHex: cleanHex(ab.gradientTo),
          angleDeg: ab.side === 'left' || ab.side === 'right' ? 180 : 90,
        });
      }
      pptxSlide.addShape(
        (ab.radiusPx ?? 0) > 0 ? ctx.pres.ShapeType.roundRect : ctx.pres.ShapeType.rect,
        {
          objectName: abName,
          x: pxToIn(abX),
          y: pxToIn(abY),
          w: pxToIn(Math.max(2, abW)),
          h: pxToIn(Math.max(2, abH)),
          rotate: normalizePptxRotate(el.rotationDeg),
          rectRadius: (ab.radiusPx ?? 0) > 0 ? pxToIn(ab.radiusPx ?? 0) : undefined,
          fill: { color: cleanHex(ab.colorHex), transparency: alphaToTransparency(elemOpacity) },
          line: { type: 'none' },
        },
      );
      groupMembers.push(abName);
    }

    if (groupMembers.length >= 2) {
      const grpName = `${shapeName}_glass_group`;
      ctx.shapeGroups.push({
        groupName: grpName,
        memberShapeNames: groupMembers,
      });
      return grpName;
    }
    return shapeName;
  }

  if (el.kind === 'line' || el.kind === 'connector') {
    const lineName = `sc_line_${slideIdx}_${ctx.nextLineId()}`;
    const dashMap: Record<'solid' | 'dashed' | 'dotted', 'solid' | 'dash' | 'sysDot'> = {
      solid: 'solid',
      dashed: 'dash',
      dotted: 'sysDot',
    };
    const lStyle = el.lineStyle || 'solid';
    const hasPoints = Boolean(el.points && el.points.length >= 2);
    const startArrow = el.startArrow || 'none';
    const endArrow = el.endArrow || (el.kind === 'connector' && !hasPoints ? 'triangle' : 'none');
    const isNeutralThinDivider =
      el.kind === 'line' &&
      !hasPoints &&
      ((el.w <= 4 && el.h >= 32) || (el.h <= 4 && el.w >= 120));
    const lineColor = cleanHex(
      el.borderHex ||
        el.colorHex ||
        el.fillHex ||
        (isNeutralThinDivider ? ds.palette.border : ds.palette.accent),
    );
    const lineWidthPt = Number(
      Math.max(0.75, (el.borderWidthPx ?? (isNeutralThinDivider ? 1 : 2)) * 0.75).toFixed(2),
    );

    // Native multi-segment polyline / custom circuit path -> genuine DrawingML <a:custGeom> with fill="none"!
    if (hasPoints && el.points) {
      const safeW = Math.max(2, el.w);
      const safeH = Math.max(2, el.h);
      const normPath = el.points
        .map((pt, idx) => {
          const nx = Number(Math.max(0, Math.min(100, (pt.x / safeW) * 100)).toFixed(2));
          const ny = Number(Math.max(0, Math.min(100, (pt.y / safeH) * 100)).toFixed(2));
          return `${idx === 0 ? 'M' : 'L'} ${nx} ${ny}`;
        })
        .join(' ');
      ctx.customGeomMap.set(lineName, {
        shapeName: lineName,
        svgPath: normPath,
        fillNone: true,
      });
      ctx.noFillSet.add(lineName);
      pptxSlide.addShape(ctx.pres.ShapeType.rect, {
        objectName: lineName,
        x: pxToIn(el.x),
        y: pxToIn(el.y),
        w: pxToIn(safeW),
        h: pxToIn(safeH),
        fill: { type: 'none' },
        rotate: normalizePptxRotate(el.rotationDeg),
        flipH: el.flipH || undefined,
        flipV: el.flipV || undefined,
        line: {
          color: lineColor,
          width: lineWidthPt,
          dashType: dashMap[lStyle],
          ...(startArrow !== 'none' ? { beginArrowType: startArrow } : {}),
          ...(endArrow !== 'none' ? { endArrowType: endArrow } : {}),
          transparency: alphaToTransparency(elemOpacity),
        },
      });
      return lineName;
    }

    const isBentOrCurved = el.connectorType === 'elbow' || el.connectorType === 'curved';
    const dir =
      el.lineDirection ||
      (isBentOrCurved && el.w >= 12 && el.h >= 12
        ? 'diag-down'
        : el.h > el.w * 2
          ? 'vertical'
          : 'horizontal');
    const isHoriz = !isBentOrCurved && dir === 'horizontal';
    const isVert = !isBentOrCurved && dir === 'vertical';
    const lx = isVert ? el.x + el.w / 2 : el.x;
    const ly = isHoriz ? el.y + el.h / 2 : el.y;
    const lw = isVert ? 0 : Math.max(4, el.w);
    const lh = isHoriz ? 0 : Math.max(4, el.h);

    if (el.connectorType === 'elbow') {
      ctx.presetGeomMap.set(lineName, { shapeName: lineName, prst: 'bentConnector3' });
    } else if (el.connectorType === 'curved') {
      ctx.presetGeomMap.set(lineName, { shapeName: lineName, prst: 'curvedConnector3' });
    }

    pptxSlide.addShape(ctx.pres.ShapeType.line, {
      objectName: lineName,
      x: pxToIn(lx),
      y: pxToIn(ly),
      w: pxToIn(lw),
      h: pxToIn(lh),
      flipV: dir === 'diag-up' || el.flipV || undefined,
      flipH: el.flipH || undefined,
      rotate: normalizePptxRotate(el.rotationDeg),
      line: {
        color: lineColor,
        width: lineWidthPt,
        dashType: dashMap[lStyle],
        ...(startArrow !== 'none' ? { beginArrowType: startArrow } : {}),
        ...(endArrow !== 'none' ? { endArrowType: endArrow } : {}),
        transparency: alphaToTransparency(elemOpacity),
      },
    });
    return lineName;
  }

  if (el.kind === 'chart' && el.chart) {
    const enclosingCard = allElements
      ?.filter(
        (c) =>
          c.kind === 'shape' &&
          !c.hidden &&
          c.fill?.type !== 'none' &&
          Boolean(c.fill?.type === 'solid' ? c.fill.colorHex : c.fillHex) &&
          (c.fill?.type === 'solid' ? (c.fill.alpha ?? 1) : (c.fillAlpha ?? 1)) >= 0.5 &&
          c.x <= el.x + 8 &&
          c.x + c.w >= el.x + el.w - 8 &&
          c.y <= el.y + 8 &&
          c.y + c.h >= el.y + el.h - 8 &&
          (c.zIndex ?? 0) <= (el.zIndex ?? 6),
      )
      .sort((a, b) => a.w * a.h - b.w * b.h)[0];
    const enclosingSurfaceHex = enclosingCard
      ? enclosingCard.fill?.type === 'solid'
        ? enclosingCard.fill.colorHex
        : enclosingCard.fillHex
      : undefined;
    addNativeChart(
      pptxSlide,
      el,
      el.chart,
      ds,
      shouldShowInlineChartTitle(el, allElements),
      enclosingSurfaceHex,
    );
    return null;
  }

  if (el.kind === 'table' && el.table) {
    addNativeTable(pptxSlide, el, el.table, ds);
    return null;
  }

  // Text element — Direct ECMA-376 <p:txBody> serialization via txBodyMap (P0 #1 + Rich Text V2)
  const txtName = `sc_txt_${slideIdx}_${ctx.nextTxtId()}`;
  const align = el.align || 'left';
  const fs = el.fontSizePx ?? 18;
  const widthPadPx = align === 'left' ? Math.min(18, el.w * 0.03) : 6;
  // Clamp OOXML font-metric padding on grouped text boxes so they never protrude past their
  // parent `<p:grpSp>` container shape and widen the group bounding box outside the card/badge,
  // and never push exported text boxes past x + w = 1264px (preserving >= 16px right canvas margin).
  const groupedParentContainer =
    el.groupId && allElements && allElements.length > 0
      ? allElements
          .filter(
            (c) =>
              c.kind === 'shape' &&
              !c.hidden &&
              c.groupId === el.groupId &&
              c.w >= Math.max(24, el.w * 0.5) &&
              c.x <= el.x + 4 &&
              c.x + c.w >= el.x + el.w - 4 &&
              c.y <= el.y + 8 &&
              c.y + c.h >= el.y + el.h - 8,
          )
          .sort((a, b) => a.w * a.h - b.w * b.h)[0]
      : undefined;
  const minLeftPx = groupedParentContainer
    ? Math.max(0, Math.min(el.x, groupedParentContainer.x + 2))
    : 0;
  const maxRightPx = groupedParentContainer
    ? Math.min(
        CANVAS_W,
        Math.max(el.x + el.w, groupedParentContainer.x + groupedParentContainer.w - 2),
      )
    : CANVAS_W;
  const safeBufferRightPx = Math.min(maxRightPx, Math.max(el.x + el.w, 1264));
  let xPx: number;
  let wPx: number;
  if (align === 'right') {
    xPx = Math.max(minLeftPx, el.x - widthPadPx);
    wPx = Math.min(maxRightPx - xPx, el.x + el.w - xPx);
  } else if (align === 'center') {
    const halfPad = Math.min(
      widthPadPx / 2,
      Math.max(0, el.x - minLeftPx),
      Math.max(0, safeBufferRightPx - (el.x + el.w)),
    );
    xPx = Math.max(minLeftPx, el.x - halfPad);
    wPx = Math.min(safeBufferRightPx - xPx, el.w + halfPad * 2);
  } else {
    xPx = el.x;
    wPx = Math.max(4, Math.min(safeBufferRightPx - xPx, el.w + widthPadPx));
  }
  const hPx = Math.max(el.h, fs * 1.3);

  ctx.txBodyMap.set(txtName, buildTxBodyFromFreeformText(txtName, el, ds, ctx.cjkFont));

  pptxSlide.addText(' ', {
    objectName: txtName,
    x: pxToIn(xPx),
    y: pxToIn(el.y),
    w: pxToIn(wPx),
    h: pxToIn(hPx),
    align,
    valign: el.valign || 'top',
    margin: 0,
    wrap: true,
    rotate: normalizePptxRotate(el.rotationDeg),
    flipH: el.flipH || undefined,
    flipV: el.flipV || undefined,
    fontFace: extractPrimaryDesktopTypeface(el.fontFamily || ctx.cjkFont),
    fontSize: pxToPt(fs),
    color: cleanHex(el.colorHex || ds.palette.textPrimary),
  });

  return txtName;
}

async function buildContentSlideMaster(
  deck: DeckSpec,
  ctx: CompilePatchContext,
): Promise<boolean> {
  const mt = deck.designSystem.masterTemplate;
  if (!mt || ((!mt.staticElements || mt.staticElements.length === 0) && !mt.progressBar)) {
    return false;
  }

  const ds = deck.designSystem;
  const showHeader = ds.masterChrome?.showHeader !== false;
  const showFooter = ds.masterChrome?.showFooter !== false;
  const showProgressBar = ds.masterChrome?.showProgressBar !== false;
  const headerCut = mt.headerHeightPx + 12;
  const footerCut = CANVAS_H - mt.footerHeightPx - 12;

  const staticVars = {
    slideIndex: '1',
    slideIndexPadded: '01',
    totalSlides: String(Math.max(1, deck.slides.length)),
    totalSlidesPadded: String(Math.max(1, deck.slides.length)).padStart(2, '0'),
    kicker: '',
    deckTitle: deck.title || ds.deckTitle || '',
    headerRight: deck.title || ds.deckTitle || '',
    brandName: ds.brandName || deck.title || 'SlideCraft AI',
    pageNumber: `01 / ${String(Math.max(1, deck.slides.length)).padStart(2, '0')}`,
    progressRatio: '0.000',
  };

  const staticList: FreeformElement[] = [...(mt.staticElements || [])]
    .filter((e) => {
      if (e.hidden) return false;
      const cy = e.y + e.h / 2;
      if (!showHeader && cy <= headerCut) return false;
      if (!showFooter && cy >= footerCut) return false;
      return true;
    })
    .map((el) => {
      const copy: FreeformElement = { ...el };
      if (typeof copy.text === 'string' && copy.text.includes('{{')) {
        copy.text = interpolateMasterTemplateVars(copy.text, staticVars);
      }
      if (copy.paragraphs && copy.paragraphs.length > 0) {
        copy.paragraphs = copy.paragraphs.map((p) => ({
          ...p,
          runs: p.runs.map((r) => ({
            ...r,
            text: r.text.includes('{{') ? interpolateMasterTemplateVars(r.text, staticVars) : r.text,
          })),
        }));
      }
      return copy;
    });

  // Include static progress-bar track inside SLIDECRAFT_CONTENT_MASTER so it is never dropped when
  // per-slide compilation emits only dynamicElements!
  if (mt.progressBar && showFooter && showProgressBar) {
    const pb = mt.progressBar;
    staticList.push({
      id: 'mt_pb_track',
      kind: 'shape',
      shapeKind: (pb.radiusPx ?? 2) > 0 ? 'roundRect' : 'rect',
      x: pb.x,
      y: pb.y,
      w: pb.w,
      h: pb.h,
      zIndex: 801,
      opacity: pb.trackAlpha ?? 0.65,
      fillHex: pb.trackColorHex,
      radiusPx: pb.radiusPx ?? 2,
    });
  }

  const masterObjects: PptxGenJS.SlideMasterProps['objects'] = [];
  const sortedStatic = staticList.sort((a, b) => (a.zIndex ?? 1) - (b.zIndex ?? 1));

  for (let idx = 0; idx < sortedStatic.length; idx++) {
    const el = sortedStatic[idx];
    const elemOpacity = Math.max(0, Math.min(1, el.opacity ?? 1));
    const objName = `sc_master_el_${idx}`;

    if (el.kind === 'image') {
      const asset = el.assetRef && deck.assets ? deck.assets[el.assetRef] : undefined;
      const src = el.src || asset?.src;
      if (!src) continue;
      const pngData = await ctx.toEmbeddablePng(src, el.w, el.h, el.assetRef);
      const fitMode: 'cover' | 'contain' = el.fit === 'contain' ? 'contain' : 'cover';
      const picGeom = resolveRasterPictureGeometry(
        pngData,
        { x: el.x, y: el.y, w: Math.max(4, el.w), h: Math.max(4, el.h) },
        fitMode,
        el.cropRect,
      );
      masterObjects.push({
        image: {
          data: pngData,
          x: pxToIn(picGeom.x),
          y: pxToIn(picGeom.y),
          w: pxToIn(picGeom.w),
          h: pxToIn(picGeom.h),
          ...({ objectName: objName } as Record<string, unknown>),
        } as PptxGenJS.ImageProps,
      });
      const rPx = el.radiusPx ?? 0;
      const minDim = Math.max(1, Math.min(picGeom.w, picGeom.h));
      const clipPrst =
        el.clipShape === 'ellipse'
          ? 'ellipse'
          : el.clipShape === 'diamond'
            ? 'diamond'
            : el.clipShape === 'hexagon'
              ? 'hexagon'
              : el.clipShape === 'roundRect' || (el.clipShape !== 'rect' && rPx > 0)
                ? 'roundRect'
                : undefined;
      if (clipPrst || elemOpacity < 0.995 || el.rotationDeg || picGeom.cropRect) {
        const effectiveRoundRadiusPx =
          clipPrst === 'roundRect' ? (rPx > 0 ? rPx : el.clipShape === 'roundRect' ? 12 : 0) : 0;
        ctx.picPatchMap.set(objName, {
          picName: objName,
          clipPrst,
          clipRadiusAdj:
            clipPrst === 'roundRect' && effectiveRoundRadiusPx > 0
              ? Math.round(Math.min(0.5, effectiveRoundRadiusPx / minDim) * 100000)
              : undefined,
          opacity: elemOpacity < 0.995 ? elemOpacity : undefined,
          cropRect: picGeom.cropRect,
          rotationDeg: el.rotationDeg,
        });
      }
      continue;
    }

    if (el.kind === 'line' || el.kind === 'connector') {
      const dir = el.lineDirection || (el.h > el.w * 2 ? 'vertical' : 'horizontal');
      const isHoriz = dir === 'horizontal';
      const isVert = dir === 'vertical';
      masterObjects.push({
        line: {
          x: pxToIn(isVert ? el.x + el.w / 2 : el.x),
          y: pxToIn(isHoriz ? el.y + el.h / 2 : el.y),
          w: pxToIn(isVert ? 0 : Math.max(4, el.w)),
          h: pxToIn(isHoriz ? 0 : Math.max(4, el.h)),
          line: {
            color: cleanHex(el.borderHex || el.colorHex || el.fillHex || ds.palette.border),
            width: Number(Math.max(0.75, (el.borderWidthPx ?? 1) * 0.75).toFixed(2)),
            transparency: alphaToTransparency(elemOpacity),
          },
          ...({ objectName: objName } as Record<string, unknown>),
        } as PptxGenJS.ShapeProps,
      });
      continue;
    }

    if (el.kind === 'text') {
      const textElForMaster: FreeformElement = { ...el, valign: el.valign || 'middle' };
      ctx.txBodyMap.set(
        objName,
        buildTxBodyFromFreeformText(objName, textElForMaster, ds, ctx.cjkFont),
      );
      masterObjects.push({
        text: {
          text: textElForMaster.text || ' ',
          options: {
            objectName: objName,
            x: pxToIn(el.x),
            y: pxToIn(el.y),
            w: pxToIn(Math.max(20, el.w)),
            h: pxToIn(Math.max(12, el.h)),
            align: el.align || 'left',
            valign: textElForMaster.valign,
            margin: 0,
            fontFace: extractPrimaryDesktopTypeface(el.fontFamily || ctx.cjkFont),
            fontSize: pxToPt(el.fontSizePx ?? 11),
            color: cleanHex(el.colorHex || ds.palette.textMuted),
          },
        },
      });
      continue;
    }

    if (el.kind === 'shape') {
      const isHollow = el.fill?.type === 'none';
      const fillHex =
        el.fill?.type === 'solid'
          ? el.fill.colorHex
          : el.fillHex || ds.palette.surface;
      const fillAlpha =
        el.fill?.type === 'solid'
          ? (el.fill.alpha ?? el.fillAlpha ?? 1) * elemOpacity
          : (el.fillAlpha ?? 1) * elemOpacity;
      const rPx = resolveShapeRadiusPx(el.shapeKind, el.w, el.h, el.radiusPx);

      if (isHollow) {
        ctx.noFillSet.add(objName);
      }

      if (!isHollow && el.fill?.type === 'linear' && el.fill.stops.length >= 2) {
        ctx.gradientMap.set(objName, {
          shapeName: objName,
          fromHex: cleanHex(el.fill.stops[0].colorHex),
          toHex: cleanHex(el.fill.stops[el.fill.stops.length - 1].colorHex),
          angleDeg: el.fill.angleDeg ?? el.gradientAngle ?? 90,
          stops: el.fill.stops.map((st) => ({
            pos: st.pos,
            hex: cleanHex(st.colorHex),
            alpha:
              st.alpha !== undefined
                ? Number((st.alpha * elemOpacity).toFixed(4))
                : elemOpacity < 0.995
                  ? elemOpacity
                  : undefined,
          })),
        });
      } else if (!isHollow && el.gradientStops && el.gradientStops.length >= 2) {
        ctx.gradientMap.set(objName, {
          shapeName: objName,
          fromHex: cleanHex(el.gradientStops[0].colorHex),
          toHex: cleanHex(el.gradientStops[el.gradientStops.length - 1].colorHex),
          angleDeg: el.gradientAngle ?? 90,
          stops: el.gradientStops.map((st) => ({
            pos: st.pos,
            hex: cleanHex(st.colorHex),
            alpha:
              st.alpha !== undefined
                ? Number((st.alpha * elemOpacity).toFixed(4))
                : elemOpacity < 0.995
                  ? elemOpacity
                  : undefined,
          })),
        });
      } else if (!isHollow && el.gradientFrom && el.gradientTo) {
        ctx.gradientMap.set(objName, {
          shapeName: objName,
          fromHex: cleanHex(el.gradientFrom),
          toHex: cleanHex(el.gradientTo),
          angleDeg: el.gradientAngle ?? 90,
        });
      }

      // Patch genuine ECMA-376 <a:prstGeom> on master shapes (never emit illegal adj on prst="rect"!)
      if (el.shapeKind === 'svgPath' && el.svgPath) {
        ctx.customGeomMap.set(objName, {
          shapeName: objName,
          svgPath: el.svgPath,
          fillNone: isHollow,
        });
      } else if (el.shapeKind && el.shapeKind !== 'rect' && el.shapeKind !== 'roundRect' && el.shapeKind !== 'pill') {
        const mapped = mapPresetShapeToPptx(ctx.pres, el.shapeKind);
        if (mapped.presetPrst) {
          ctx.presetGeomMap.set(objName, { shapeName: objName, prst: mapped.presetPrst });
        } else if (el.shapeKind === 'ellipse') {
          ctx.presetGeomMap.set(objName, { shapeName: objName, prst: 'ellipse' });
        }
      } else if (el.shapeKind === 'roundRect' || el.shapeKind === 'pill' || rPx > 0) {
        ctx.presetGeomMap.set(objName, {
          shapeName: objName,
          prst: 'roundRect',
          avLst: [{ name: 'adj', val: computeRoundRectAdj(rPx, el.w, el.h) }],
        });
      }

      const bWidthPt = Number(Math.max(0.5, (el.borderWidthPx ?? 1) * 0.75).toFixed(2));
      const bDash = mapBorderDashToOoxml(el.borderDash);
      if (el.borderHex && (el.borderWidthPx ?? 1) > 0) {
        const bAlpha = Number(((el.borderAlpha ?? 1) * elemOpacity).toFixed(4));
        if (bAlpha < 0.995 || bDash !== 'solid') {
          ctx.solidBorderMap.set(objName, {
            shapeName: objName,
            colorHex: cleanHex(el.borderHex),
            widthPt: bWidthPt,
            alpha: bAlpha,
            dash: bDash,
          });
        }
      }

      const rectObj: PptxGenJS.ShapeProps = {
        objectName: objName,
        x: pxToIn(el.x),
        y: pxToIn(el.y),
        w: pxToIn(Math.max(2, el.w)),
        h: pxToIn(Math.max(1, el.h)),
        rotate: normalizePptxRotate(el.rotationDeg),
        fill: isHollow
          ? { type: 'none' }
          : { color: cleanHex(fillHex), transparency: alphaToTransparency(fillAlpha) },
        line:
          el.borderHex && (el.borderWidthPx ?? 1) > 0
            ? {
                color: cleanHex(el.borderHex),
                width: bWidthPt,
              }
            : { type: 'none' },
      };
      masterObjects.push({ rect: rectObj });
    }
  }

  if (masterObjects.length === 0) return false;

  ctx.pres.defineSlideMaster({
    title: CONTENT_MASTER_TITLE,
    background: { color: cleanHex(ds.palette.bg) },
    objects: masterObjects,
  });
  return true;
}

function hexRgbDist6(hexA: string, hexB: string): number {
  const a = cleanHex(hexA, '');
  const b = cleanHex(hexB, '');
  if (a.length !== 6 || b.length !== 6) return 999;
  const dr = parseInt(a.slice(0, 2), 16) - parseInt(b.slice(0, 2), 16);
  const dg = parseInt(a.slice(2, 4), 16) - parseInt(b.slice(2, 4), 16);
  const db = parseInt(a.slice(4, 6), 16) - parseInt(b.slice(4, 6), 16);
  return Math.hypot(dr, dg, db);
}

/**
 * Eliminates the WPS PDF 1px dark-fringe vertical/horizontal hairline seam along the interior
 * opaque start edge of directional canvas-bg-matching `<a:gradFill>` scrims (`scrim_feather_*` / `scrim_plan_*`):
 * WPS pads `col 0 = [0,0,0], A=0` on interior gradient bitmaps (`x > 0`), whereas extending the opaque
 * start edge flush to the slide boundary (`x=0` / `y=0` / `1280` / `720`) with a solid stop `0..startPct`
 * makes WPS clip flush (`col 0 = bg, A=255`) with zero hairline.
 * Strictly skips whenever an obstructing photo/chart/table or photo-overlapping panel occupies the strip,
 * and safely lifts non-overlapping earlier cards above the solid canvas extension so painter order stays exact.
 */
function extendDirectionalCanvasScrimsForOoxml(
  sortedElements: FreeformElement[],
  slideBgHex: string,
  hasRasterBackground: boolean,
): { elements: FreeformElement[]; extendedScrimIds: Set<string> } {
  const extendedScrimIds = new Set<string>();
  if (hasRasterBackground || !slideBgHex || sortedElements.length === 0) {
    return { elements: sortedElements, extendedScrimIds };
  }

  const rectsOverlap = (
    a: { x: number; y: number; w: number; h: number },
    b: { x: number; y: number; w: number; h: number },
  ): boolean =>
    a.x < b.x + b.w - 0.5 &&
    b.x < a.x + a.w - 0.5 &&
    a.y < b.y + b.h - 0.5 &&
    b.y < a.y + a.h - 0.5;

  let work: FreeformElement[] = sortedElements.map((e) => ({ ...e }));
  const candidateIds = sortedElements
    .filter((el) => el.kind === 'shape' && !el.hidden && !el.groupId)
    .map((el) => el.id);

  for (const candId of candidateIds) {
    const sIdx = work.findIndex((e) => e.id === candId);
    if (sIdx < 0) continue;
    const el = work[sIdx];
    if (el.kind !== 'shape' || el.hidden || el.groupId) continue;
    if (el.text?.trim() || (el.paragraphs && el.paragraphs.length > 0)) continue;
    if (el.shapeKind && el.shapeKind !== 'rect') continue;
    if ((el.radiusPx ?? 0) > 0) continue;
    if (el.borderHex || (el.borderGradientStops && el.borderGradientStops.length >= 2)) continue;
    if (el.shadow || el.innerShadow || el.glow || el.softEdgePx || el.accentBar) continue;
    if ((el.rotationDeg && Math.abs(el.rotationDeg) > 0.05) || el.flipH || el.flipV) continue;
    if ((el.opacity ?? 1) < 0.99 || el.w < 8 || el.h < 8) continue;

    let rawStops: Array<{ pos: number; colorHex: string; alpha?: number }> | undefined;
    let rawAngle: number;
    if (el.fill?.type === 'linear' && el.fill.stops.length >= 2) {
      rawStops = el.fill.stops;
      rawAngle = el.fill.angleDeg ?? el.gradientAngle ?? 135;
    } else if (!el.fill && el.gradientStops && el.gradientStops.length >= 2) {
      rawStops = el.gradientStops;
      rawAngle = el.gradientAngle ?? 90;
    } else {
      continue;
    }

    const normCssAngle = ((Math.round(rawAngle) % 360) + 360) % 360;
    if (normCssAngle !== 0 && normCssAngle !== 90 && normCssAngle !== 180 && normCssAngle !== 270) {
      continue;
    }
    if (!rawStops.every((st) => hexRgbDist6(st.colorHex, slideBgHex) <= 4)) {
      continue;
    }

    const sortedStops = [...rawStops].sort((a, b) => a.pos - b.pos);
    const firstAlpha = sortedStops[0].alpha ?? 1;
    const lastAlpha = sortedStops[sortedStops.length - 1].alpha ?? 1;

    let canonAngle: number;
    let canonStops: Array<{ pos: number; colorHex: string; alpha: number }>;
    if (firstAlpha >= 0.88 && lastAlpha <= 0.08) {
      canonAngle = normCssAngle;
      canonStops = sortedStops.map((st) => ({
        pos: Math.max(0, Math.min(100, st.pos)),
        colorHex: `#${slideBgHex}`,
        alpha: Math.max(0, Math.min(1, st.alpha ?? 1)),
      }));
    } else if (lastAlpha >= 0.88 && firstAlpha <= 0.08) {
      canonAngle = (normCssAngle + 180) % 360;
      canonStops = [...sortedStops].reverse().map((st) => ({
        pos: Math.max(0, Math.min(100, 100 - st.pos)),
        colorHex: `#${slideBgHex}`,
        alpha: Math.max(0, Math.min(1, st.alpha ?? 1)),
      }));
    } else {
      continue;
    }

    // Extend BOTH the opaque start edge AND the two perpendicular edges flush to the slide boundary
    // so zero interior alpha>0 edges remain (WPS pads every interior opaque/semi-opaque edge of a
    // <a:gradFill> bitmap with col0/row0=[0,0,0],A=0, producing 1px gray vertical or horizontal hairlines!).
    const addedStrips: Array<{ x: number; y: number; w: number; h: number }> = [];
    let extLen: number;
    let newX = 0;
    let newY = 0;
    let newW = CANVAS_W;
    let newH = CANVAS_H;
    let newSpan: number;

    if (canonAngle === 90) {
      if (el.x <= 0.5 && el.y <= 0.5 && el.y + el.h >= CANVAS_H - 0.5) continue;
      extLen = Math.max(0, el.x);
      newX = 0;
      newY = 0;
      newW = el.x + el.w;
      newH = CANVAS_H;
      newSpan = newW;
      if (el.x > 0.5) addedStrips.push({ x: 0, y: 0, w: el.x, h: CANVAS_H });
      if (el.y > 0.5) addedStrips.push({ x: el.x, y: 0, w: el.w, h: el.y });
      if (el.y + el.h < CANVAS_H - 0.5) {
        addedStrips.push({ x: el.x, y: el.y + el.h, w: el.w, h: CANVAS_H - (el.y + el.h) });
      }
    } else if (canonAngle === 270) {
      const rightEdge = el.x + el.w;
      if (rightEdge >= CANVAS_W - 0.5 && el.y <= 0.5 && el.y + el.h >= CANVAS_H - 0.5) continue;
      extLen = Math.max(0, CANVAS_W - rightEdge);
      newX = el.x;
      newY = 0;
      newW = CANVAS_W - el.x;
      newH = CANVAS_H;
      newSpan = newW;
      if (extLen > 0.5) addedStrips.push({ x: rightEdge, y: 0, w: extLen, h: CANVAS_H });
      if (el.y > 0.5) addedStrips.push({ x: el.x, y: 0, w: el.w, h: el.y });
      if (el.y + el.h < CANVAS_H - 0.5) {
        addedStrips.push({ x: el.x, y: el.y + el.h, w: el.w, h: CANVAS_H - (el.y + el.h) });
      }
    } else if (canonAngle === 180) {
      if (el.y <= 0.5 && el.x <= 0.5 && el.x + el.w >= CANVAS_W - 0.5) continue;
      extLen = Math.max(0, el.y);
      newX = 0;
      newY = 0;
      newW = CANVAS_W;
      newH = el.y + el.h;
      newSpan = newH;
      if (el.y > 0.5) addedStrips.push({ x: 0, y: 0, w: CANVAS_W, h: el.y });
      if (el.x > 0.5) addedStrips.push({ x: 0, y: el.y, w: el.x, h: el.h });
      if (el.x + el.w < CANVAS_W - 0.5) {
        addedStrips.push({ x: el.x + el.w, y: el.y, w: CANVAS_W - (el.x + el.w), h: el.h });
      }
    } else {
      const botEdge = el.y + el.h;
      if (botEdge >= CANVAS_H - 0.5 && el.x <= 0.5 && el.x + el.w >= CANVAS_W - 0.5) continue;
      extLen = Math.max(0, CANVAS_H - botEdge);
      newX = 0;
      newY = el.y;
      newW = CANVAS_W;
      newH = CANVAS_H - el.y;
      newSpan = newH;
      if (extLen > 0.5) addedStrips.push({ x: 0, y: botEdge, w: CANVAS_W, h: extLen });
      if (el.x > 0.5) addedStrips.push({ x: 0, y: el.y, w: el.x, h: el.h });
      if (el.x + el.w < CANVAS_W - 0.5) {
        addedStrips.push({ x: el.x + el.w, y: el.y, w: CANVAS_W - (el.x + el.w), h: el.h });
      }
    }
    if (addedStrips.length === 0) continue;

    const overlapsAnyAddedStrip = (rect: { x: number; y: number; w: number; h: number }): boolean =>
      addedStrips.some((strip) => rectsOverlap(rect, strip));

    const earlierFixedBlockers: FreeformElement[] = [];
    const toLiftSet = new Set<number>();
    let blocked = false;

    for (let j = 0; j < sIdx; j++) {
      const prev = work[j];
      if (prev.hidden) continue;
      const isFixedKind =
        prev.kind === 'image' ||
        prev.kind === 'chart' ||
        prev.kind === 'table' ||
        extendedScrimIds.has(prev.id) ||
        /^scrim_/i.test(prev.id);
      if (isFixedKind) {
        earlierFixedBlockers.push(prev);
        if (overlapsAnyAddedStrip(prev)) {
          blocked = true;
          break;
        }
      } else if (overlapsAnyAddedStrip(prev)) {
        toLiftSet.add(j);
      }
    }
    if (blocked) continue;

    if (toLiftSet.size > 0) {
      // Pull in any earlier members sharing groupId with a lifted shape so groups never split
      const liftedGids = new Set<string>();
      for (const idx of toLiftSet) {
        const gid = work[idx].groupId;
        if (gid) liftedGids.add(gid);
      }
      if (liftedGids.size > 0) {
        for (let j = 0; j < sIdx; j++) {
          const prev = work[j];
          if (!prev.hidden && prev.groupId && liftedGids.has(prev.groupId)) {
            toLiftSet.add(j);
          }
        }
      }

      for (const idx of toLiftSet) {
        const item = work[idx];
        const isFixedKind =
          item.kind === 'image' ||
          item.kind === 'chart' ||
          item.kind === 'table' ||
          extendedScrimIds.has(item.id) ||
          /^scrim_/i.test(item.id);
        if (
          isFixedKind ||
          rectsOverlap(item, el) ||
          earlierFixedBlockers.some((fb) => rectsOverlap(item, fb))
        ) {
          blocked = true;
          break;
        }
        // Ensure no unmoved element originally drawn AFTER `item` (and before `el`) overlaps `item`
        for (let k = idx + 1; k < sIdx; k++) {
          if (toLiftSet.has(k) || work[k].hidden) continue;
          if (rectsOverlap(item, work[k])) {
            blocked = true;
            break;
          }
        }
        if (blocked) break;
      }
      if (blocked) continue;
    }

    const startPct = Number(((extLen / Math.max(1, newSpan)) * 100).toFixed(3));
    const remappedStops: Array<{ pos: number; colorHex: string; alpha: number }> =
      startPct > 0.001 ? [{ pos: 0, colorHex: `#${slideBgHex}`, alpha: 1 }] : [];
    for (const st of canonStops) {
      const mappedPos = Number(
        Math.min(100, startPct + (st.pos / 100) * (100 - startPct)).toFixed(3),
      );
      if (st.pos <= 0.001) {
        remappedStops.push({
          pos: startPct,
          colorHex: `#${slideBgHex}`,
          alpha: st.alpha >= 0.98 ? 1 : st.alpha,
        });
      } else {
        remappedStops.push({
          pos: mappedPos,
          colorHex: `#${slideBgHex}`,
          alpha: st.alpha,
        });
      }
    }

    el.x = newX;
    el.y = newY;
    el.w = newW;
    el.h = newH;
    el.gradientAngle = canonAngle;
    el.gradientStops = remappedStops;
    if (el.fill?.type === 'linear') {
      el.fill = { type: 'linear', angleDeg: canonAngle, stops: remappedStops };
    }
    extendedScrimIds.add(el.id);

    if (toLiftSet.size > 0) {
      const beforeKept: FreeformElement[] = [];
      const lifted: FreeformElement[] = [];
      for (let j = 0; j < sIdx; j++) {
        if (toLiftSet.has(j)) lifted.push(work[j]);
        else beforeKept.push(work[j]);
      }
      work = [...beforeKept, el, ...lifted, ...work.slice(sIdx + 1)];
    }
  }

  return { elements: work, extendedScrimIds };
}

export async function compileDeckToPptx(
  deck: DeckSpec,
): Promise<{ buffer: Buffer; audits: LayoutAudit[] }> {
  const pres = new PptxGenJS();
  const cjkFont = resolveDesktopCjkFont(deck.designSystem.typography.bodyFont);

  pres.defineLayout({
    name: 'HD_16_9',
    width: pxToIn(CANVAS_W),
    height: pxToIn(CANVAS_H),
  });
  pres.layout = 'HD_16_9';
  pres.title = deck.title;
  pres.subject = deck.subtitle || deck.title;
  pres.author = deck.designSystem.brandName || 'SlideCraft AI';

  const totalSlides = deck.slides.length;
  const audits: LayoutAudit[] = [];
  const gradientMap = new Map<string, GradientPatchSpec>();
  const borderGradientMap = new Map<string, BorderGradientPatchSpec>();
  const solidBorderMap = new Map<string, SolidBorderPatchSpec>();
  const shadowMap = new Map<string, ShadowPatchSpec>();
  const effectMap = new Map<string, EffectPatchSpec>();
  const customGeomMap = new Map<string, CustomGeomPatchSpec>();
  const presetGeomMap = new Map<string, PresetGeomPatchSpec>();
  const noFillSet = new Set<string>();
  const txBodyMap = new Map<string, TxBodyPatchSpec>();
  const picPatchMap = new Map<string, PicPatchSpec>();
  const cutoutPicNames = new Set<string>();
  const slideBgCropMap = new Map<number, CropRectFractions>();
  const shapeGroups: ShapeGroupPatchSpec[] = [];
  const rasterizedImageCache = new Map<string, string>();
  let svgVecCounter = 0;
  let txtCounter = 0;
  let picCounter = 0;
  let lineCounter = 0;

  const toEmbeddablePng = async (
    src: string,
    wPx: number,
    hPx: number,
    assetRef?: string,
  ): Promise<string> => {
    if (!src.startsWith('data:image/svg+xml')) {
      return src;
    }
    if (assetRef) {
      const assetKey = `asset:${assetRef}`;
      const cachedAsset = rasterizedImageCache.get(assetKey);
      if (cachedAsset) return cachedAsset;
      const aspect = Math.max(0.25, Math.min(4, wPx / Math.max(1, hPx)));
      const baseMax = Math.max(512, Math.min(1024, Math.round(Math.max(wPx, hPx) * 2)));
      const targetW = aspect >= 1 ? baseMax : Math.max(128, Math.round(baseMax * aspect));
      const targetH = aspect >= 1 ? Math.max(128, Math.round(baseMax / aspect)) : baseMax;
      const pngUrl = await rasterizeSvgDataUrlToPng(src, targetW, targetH);
      rasterizedImageCache.set(assetKey, pngUrl);
      return pngUrl;
    }
    const targetW = Math.max(64, Math.min(1920, Math.round(wPx)));
    const targetH = Math.max(64, Math.min(1080, Math.round(hPx)));
    const key = `${targetW}x${targetH}:${src.length}:${src.slice(-40)}`;
    const existing = rasterizedImageCache.get(key);
    if (existing) return existing;
    const pngUrl = await rasterizeSvgDataUrlToPng(src, targetW, targetH);
    rasterizedImageCache.set(key, pngUrl);
    return pngUrl;
  };

  const ctx: CompilePatchContext = {
    pres,
    cjkFont,
    ds: deck.designSystem,
    assets: deck.assets,
    gradientMap,
    borderGradientMap,
    solidBorderMap,
    shadowMap,
    effectMap,
    customGeomMap,
    presetGeomMap,
    noFillSet,
    txBodyMap,
    picPatchMap,
    cutoutPicNames,
    shapeGroups,
    toEmbeddablePng,
    nextSvgVecId: () => ++svgVecCounter,
    nextTxtId: () => ++txtCounter,
    nextPicId: () => ++picCounter,
    nextLineId: () => ++lineCounter,
  };

  // Register real OOXML Slide Master/Layout when MasterTemplateSpec is defined
  const hasCustomMasterLayout = await buildContentSlideMaster(deck, ctx);

  for (let i = 0; i < totalSlides; i++) {
    const slideSpec = deck.slides[i];
    const showMaster = shouldShowMasterChrome(slideSpec, deck.designSystem);
    const useCustomMasterOnSlide = Boolean(hasCustomMasterLayout && showMaster);

    const pptxSlide = useCustomMasterOnSlide
      ? pres.addSlide({ masterName: CONTENT_MASTER_TITLE })
      : pres.addSlide();

    // =========================================================================
    // P0 #2: Direct OOXML compilation path for `freeform-canvas` (DSL v2)
    // Bypasses lossy HTML -> Chromium DOM scraping completely!
    // =========================================================================
    if (slideSpec.archetype === 'freeform-canvas') {
      audits.push({
        slideId: slideSpec.id,
        slideIndex: i,
        overflowFixedCount: 0,
        remainingOverflows: 0,
        warnings: [],
      });

      const ff = slideSpec.freeform || {
        backgroundColor: deck.designSystem.palette.bg,
        elements: [],
      };

      if (ff.backgroundDataUrl) {
        const bgPng = await toEmbeddablePng(ff.backgroundDataUrl, CANVAS_W, CANVAS_H);
        pptxSlide.background = { data: bgPng };
        const bgDims = readRasterImageDimensions(bgPng);
        if (bgDims) {
          const bgCrop = computeCoverSrcRect(bgDims.width, bgDims.height, CANVAS_W, CANVAS_H);
          if (bgCrop) {
            slideBgCropMap.set(i + 1, bgCrop);
          }
        }
      } else {
        pptxSlide.background = {
          color: cleanHex(ff.backgroundColor || deck.designSystem.palette.bg),
        };
      }

      const shapeCounterRef = { value: 0 };
      const rawSortedElements = [...(ff.elements || [])].sort(
        (a, b) => (a.zIndex ?? 1) - (b.zIndex ?? 1),
      );
      const slideSolidBgHex = cleanHex(ff.backgroundColor || deck.designSystem.palette.bg);
      const { elements: sortedElements, extendedScrimIds } = extendDirectionalCanvasScrimsForOoxml(
        rawSortedElements,
        slideSolidBgHex,
        Boolean(ff.backgroundDataUrl),
      );

      // Collect user-defined groupId memberships (grouped after composite sub-groups!)
      type EmittedGroupMember = { idx: number; el: FreeformElement; rootName: string };
      const userGroupMembers = new Map<string, EmittedGroupMember[]>();
      const ungroupedShapes: EmittedGroupMember[] = [];
      const emittedGraphicFrames: Array<{ idx: number; el: FreeformElement }> = [];
      const freeformRectsOverlap = (a: FreeformElement, b: FreeformElement) =>
        a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      const isScrimOverlayShape = (el: FreeformElement): boolean => {
        if (el.kind !== 'shape' || el.hidden) return false;
        if (el.text?.trim() || (el.paragraphs && el.paragraphs.length > 0)) return false;
        if (/^scrim_/i.test(el.id)) return true;
        if (el.shapeKind && el.shapeKind !== 'rect' && el.shapeKind !== 'roundRect') return false;
        return Boolean(
          (el.opacity !== undefined && el.opacity < 0.99) ||
            (el.fillAlpha !== undefined && el.fillAlpha < 0.99) ||
            el.gradientStops?.some((s) => (s.alpha ?? 1) < 0.99) ||
            (el.fill?.type === 'solid' && (el.fill.alpha ?? 1) < 0.99) ||
            ((el.fill?.type === 'linear' || el.fill?.type === 'radial') &&
              el.fill.stops.some((s) => (s.alpha ?? 1) < 0.99)),
        );
      };

      for (let elIdx = 0; elIdx < sortedElements.length; elIdx++) {
        const el = sortedElements[elIdx];
        const rootName = await emitFreeformElementDirect(
          pptxSlide,
          el,
          i,
          ctx,
          shapeCounterRef,
          sortedElements,
        );
        if (
          !el.hidden &&
          ((el.kind === 'chart' &&
            Boolean(el.chart && el.chart.labels?.length && el.chart.series?.length)) ||
            (el.kind === 'table' && Boolean(el.table)))
        ) {
          emittedGraphicFrames.push({ idx: elIdx, el });
        }
        if (rootName && el.groupId) {
          // Never let a backing <p:grpSp> (e.g. chart card z=2) absorb a higher-z <p:pic> (z=7)
          // when an ungrouped <p:graphicFrame> (z=6) sits between them (cardZ < chartZ < picZ):
          // lifting <p:graphicFrame> after <p:grpSp> would invert Z-order and draw the chart ON TOP of the photo!
          const earlierInGroup = userGroupMembers.get(el.groupId) || [];
          const sitsAboveInterveningGraphicFrame =
            el.kind === 'image' &&
            emittedGraphicFrames.some(
              (gf) =>
                gf.idx < elIdx &&
                earlierInGroup.some(
                  (prev) =>
                    prev.idx < gf.idx &&
                    (prev.el.groupId === gf.el.groupId || freeformRectsOverlap(prev.el, gf.el)),
                ),
            );
          if (!sitsAboveInterveningGraphicFrame) {
            earlierInGroup.push({ idx: elIdx, el, rootName });
            userGroupMembers.set(el.groupId, earlierInGroup);
          }
        } else if (rootName && !el.groupId && !extendedScrimIds.has(el.id) && isScrimOverlayShape(el)) {
          ungroupedShapes.push({ idx: elIdx, el, rootName });
        }
      }

      // Absorb ungrouped scrim shapes whose zIndex sits strictly between a <p:grpSp>'s min-z and max-z
      // AND whose bbox is physically contained (>= 70% area) in that group, so hoisting <p:grpSp>
      // never buries a card scrim behind its card backing & photo.
      if (ungroupedShapes.length > 0 && userGroupMembers.size > 0) {
        const groupMeta = Array.from(userGroupMembers.entries())
          .filter(([, members]) => members.length >= 2)
          .map(([gid, members]) => {
            const x0 = Math.min(...members.map((m) => m.el.x));
            const y0 = Math.min(...members.map((m) => m.el.y));
            const x1 = Math.max(...members.map((m) => m.el.x + m.el.w));
            const y1 = Math.max(...members.map((m) => m.el.y + m.el.h));
            const minZ = Math.min(...members.map((m) => m.el.zIndex ?? 1));
            const maxZ = Math.max(...members.map((m) => m.el.zIndex ?? 1));
            return { gid, members, x0, y0, x1, y1, area: Math.max(1, (x1 - x0) * (y1 - y0)), minZ, maxZ };
          });

        for (const scrim of ungroupedShapes) {
          const scrimArea = scrim.el.w * scrim.el.h;
          if (scrimArea <= 0) continue;
          const sz = scrim.el.zIndex ?? 1;
          let best: { meta: (typeof groupMeta)[number]; ratio: number } | null = null;
          for (const meta of groupMeta) {
            if (!(sz > meta.minZ && sz < meta.maxZ)) continue;
            const ix = Math.max(0, Math.min(scrim.el.x + scrim.el.w, meta.x1) - Math.max(scrim.el.x, meta.x0));
            const iy = Math.max(0, Math.min(scrim.el.y + scrim.el.h, meta.y1) - Math.max(scrim.el.y, meta.y0));
            const ratio = (ix * iy) / scrimArea;
            if (ratio < 0.7) continue;
            // Preserve <p:graphicFrame> invariant: never absorb a scrim that sits above an overlapping chart/table backed by this group
            const sitsAboveInterveningGf = emittedGraphicFrames.some(
              (gf) =>
                gf.idx < scrim.idx &&
                freeformRectsOverlap(scrim.el, gf.el) &&
                meta.members.some(
                  (prev) =>
                    prev.idx < gf.idx &&
                    (prev.el.groupId === gf.el.groupId || freeformRectsOverlap(prev.el, gf.el)),
                ),
            );
            if (sitsAboveInterveningGf) continue;
            if (
              !best ||
              ratio > best.ratio + 1e-6 ||
              (Math.abs(ratio - best.ratio) <= 1e-6 && meta.area < best.meta.area)
            ) {
              best = { meta, ratio };
            }
          }
          if (best) {
            best.meta.members.push(scrim);
          }
        }
      }

      // Append master chrome elements directly (static elements already live on SLIDECRAFT_CONTENT_MASTER!)
      if (showMaster) {
        const resolvedMaster = resolveMasterTemplateElements(
          slideSpec,
          deck.designSystem,
          i,
          totalSlides,
          deck.title,
        );
        const chromeToEmit = useCustomMasterOnSlide
          ? resolvedMaster.dynamicElements
          : resolvedMaster.allElements;
        const sortedChrome = [...chromeToEmit].sort(
          (a, b) => (a.zIndex ?? 800) - (b.zIndex ?? 800),
        );
        for (const cel of sortedChrome) {
          await emitFreeformElementDirect(pptxSlide, cel, i, ctx, shapeCounterRef);
        }
      }

      // Emit user groupId <p:grpSp> containers (supports nesting composite glass/SVG sub-groups)
      let ugIdx = 0;
      for (const [gid, members] of userGroupMembers.entries()) {
        if (members.length >= 2) {
          const orderedNames = [...members]
            .sort((a, b) => a.idx - b.idx)
            .map((m) => m.rootName);
          const safeGid = gid.replace(/[^a-zA-Z0-9_-]/g, '_');
          shapeGroups.push({
            groupName: `sc_usergrp_${i}_${++ugIdx}_${safeGid}`,
            memberShapeNames: orderedNames,
          });
        }
      }

      if (slideSpec.speakerNotes) {
        pptxSlide.addNotes(slideSpec.speakerNotes);
      }
      continue;
    }

    // =========================================================================
    // Declarative archetypes: Chromium layout measurement & overflow repair
    // =========================================================================
    const measured = await measureAndRepairSlide(slideSpec, deck.designSystem, i, totalSlides, {
      deckTitle: deck.title,
      assets: deck.assets,
      omitMasterStatic: useCustomMasterOnSlide,
    });
    audits.push(measured.audit);

    pptxSlide.background = {
      color: cleanHex(deck.designSystem.palette.bg),
    };

    const resolveMeasuredChart = (): SlideChart | undefined => slideSpec.chart;
    const resolveMeasuredTable = (): SlideTable | undefined => slideSpec.table;

    for (const el of measured.elements) {
      if (el.type === 'image') {
        // Priority 1: Clean inline SVG icons -> native DrawingML <a:custGeom> (or multi-color <p:grpSp>)
        if (el.role !== 'bg' && el.svgMarkup) {
          const vecRoot = emitNativeSvgMarkupLayers(pptxSlide, ctx, i, el.svgMarkup, {
            x: el.x,
            y: el.y,
            w: el.w,
            h: el.h,
          });
          if (vecRoot) continue;
        }

        const wPx = el.role === 'bg' ? CANVAS_W : el.w;
        const hPx = el.role === 'bg' ? CANVAS_H : el.h;
        const pngData = await toEmbeddablePng(el.src, wPx, hPx, el.assetRef);

        if (el.role === 'bg' && useCustomMasterOnSlide) {
          // Use true OOXML <p:bg> so SLIDECRAFT_CONTENT_MASTER static chrome stays cleanly on top!
          pptxSlide.background = { data: pngData };
          const bgDims = readRasterImageDimensions(pngData);
          if (bgDims) {
            const bgCrop = computeCoverSrcRect(bgDims.width, bgDims.height, CANVAS_W, CANVAS_H);
            if (bgCrop) {
              slideBgCropMap.set(i + 1, bgCrop);
            }
          }
          continue;
        }

        const picName = `sc_pic_${i}_${ctx.nextPicId()}`;
        const fitMode: 'cover' | 'contain' = el.role === 'bg' ? 'cover' : el.fit === 'contain' ? 'contain' : 'cover';
        const picGeom = resolveRasterPictureGeometry(
          pngData,
          { x: el.role === 'bg' ? 0 : el.x, y: el.role === 'bg' ? 0 : el.y, w: wPx, h: hPx },
          fitMode,
        );
        const imgOpts: PptxGenJS.ImageProps & { objectName?: string } = {
          objectName: picName,
          data: pngData,
          x: pxToIn(picGeom.x),
          y: pxToIn(picGeom.y),
          w: pxToIn(picGeom.w),
          h: pxToIn(picGeom.h),
        };

        const needsClip = el.role !== 'bg' && el.radiusPx > 0;
        if (needsClip || picGeom.cropRect) {
          const minDim = Math.max(1, Math.min(picGeom.w, picGeom.h));
          picPatchMap.set(picName, {
            picName,
            ...(needsClip
              ? {
                  clipPrst: 'roundRect',
                  clipRadiusAdj: Math.round(Math.min(0.5, el.radiusPx / minDim) * 100000),
                }
              : {}),
            ...(picGeom.cropRect ? { cropRect: picGeom.cropRect } : {}),
          });
        }

        pptxSlide.addImage(imgOpts);
      } else if (el.type === 'shape') {
        const extractedShapeVec =
          !el.svgPath && el.svgMarkup ? extractNativeVectorFromSvgMarkup(el.svgMarkup) : null;
        const sKind = (
          extractedShapeVec
            ? 'svgPath'
            : el.shapeKind || (el.radiusPx > 0 ? 'roundRect' : 'rect')
        ) as ShapeKind;
        const effectiveSvgPath =
          sKind === 'svgPath' ? el.svgPath || extractedShapeVec?.svgPath : undefined;
        const mappedShape = mapPresetShapeToPptx(pres, sKind);
        const shapeType = mappedShape.shapeType;

        const rPx = resolveShapeRadiusPx(sKind, el.w, el.h, el.radiusPx);
        const clampedRadiusIn = pxToIn(rPx);

        const resolvedFillHex = extractedShapeVec?.fillHex || el.fillHex;
        const isStrokeOnlyVec = Boolean(
          extractedShapeVec && !extractedShapeVec.fillHex && extractedShapeVec.strokeHex,
        );

        const elemOpacity = Math.max(0, Math.min(1, el.fillAlpha));
        const shapeName = `sc_v3_${i}_${el.shapeId}`;
        const hasBottomGlow = Boolean(el.bottomGlowHex && !isStrokeOnlyVec);
        const groupMembers: string[] = [];

        // P0 #3: Emit bottomGlow FIRST (underneath card & border)
        if (hasBottomGlow && el.bottomGlowHex) {
          const glowName = `${shapeName}_glow`;
          if (
            emitBottomGlowShape(
              pptxSlide,
              ctx,
              glowName,
              { x: el.x, y: el.y, w: el.w, h: el.h },
              el.bottomGlowHex,
              el.bottomGlowAlpha ?? 0.52,
              elemOpacity,
            )
          ) {
            groupMembers.push(glowName);
          }
        }

        const shapeOpts: PptxGenJS.ShapeProps = {
          x: pxToIn(el.x),
          y: pxToIn(el.y),
          w: pxToIn(el.w),
          h: pxToIn(el.h),
          fill: isStrokeOnlyVec
            ? { type: 'none' }
            : {
                color: cleanHex(resolvedFillHex),
                transparency: alphaToTransparency(el.fillAlpha),
              },
        };

        if ((sKind === 'roundRect' || sKind === 'pill') && clampedRadiusIn > 0) {
          shapeOpts.rectRadius = clampedRadiusIn;
        }

        const hasBorderGradient = Boolean(
          el.borderGradientStops && el.borderGradientStops.length >= 2,
        );
        const resolvedBorderWidthPt = Number(
          Math.max(0.5, (el.borderWidthPx ?? (hasBorderGradient ? 1.5 : 1)) * 0.75).toFixed(2),
        );

        if (hasBorderGradient && el.borderGradientStops) {
          shapeOpts.line = {
            color: cleanHex(el.borderGradientStops[0].colorHex),
            width: resolvedBorderWidthPt,
          };
        } else if (el.borderHex && el.borderWidthPx && el.borderWidthPx > 0) {
          shapeOpts.line = {
            color: cleanHex(el.borderHex),
            width: resolvedBorderWidthPt,
          };
        } else if (extractedShapeVec?.strokeHex) {
          shapeOpts.line = {
            color: cleanHex(extractedShapeVec.strokeHex),
            width: Number(Math.max(0.75, (extractedShapeVec.strokeWidthPx ?? 1.5) * 0.75).toFixed(2)),
          };
        } else {
          shapeOpts.line = { type: 'none' };
        }

        const hasMultiStops = Boolean(el.gradientStops && el.gradientStops.length >= 2);
        const hasTwoStop = Boolean(el.gradientFrom && el.gradientTo);
        const hasShadow = Boolean(el.shadow);
        const hasCustGeom = Boolean(sKind === 'svgPath' && effectiveSvgPath);
        const hasSpecular = Boolean(el.specularHighlight && !isStrokeOnlyVec);
        const needsPatchName =
          hasMultiStops ||
          hasTwoStop ||
          hasBorderGradient ||
          hasShadow ||
          hasCustGeom ||
          hasSpecular ||
          hasBottomGlow ||
          isStrokeOnlyVec ||
          Boolean(mappedShape.presetPrst) ||
          ((sKind === 'roundRect' || sKind === 'pill') && rPx > 0);

        if (needsPatchName) {
          shapeOpts.objectName = shapeName;
          if (isStrokeOnlyVec) {
            noFillSet.add(shapeName);
          }

          if (hasMultiStops && el.gradientStops) {
            const firstStop = el.gradientStops[0];
            const lastStop = el.gradientStops[el.gradientStops.length - 1];
            gradientMap.set(shapeName, {
              shapeName,
              fromHex: cleanHex(firstStop.colorHex),
              toHex: cleanHex(lastStop.colorHex),
              angleDeg: el.gradientAngle ?? 90,
              stops: el.gradientStops.map((st) => {
                const rawAlpha = st.alpha ?? 1;
                const combinedAlpha = Number((rawAlpha * elemOpacity).toFixed(4));
                return {
                  pos: st.pos,
                  hex: cleanHex(st.colorHex),
                  alpha: combinedAlpha < 0.995 ? combinedAlpha : undefined,
                };
              }),
            });
          } else if (hasTwoStop) {
            gradientMap.set(shapeName, {
              shapeName,
              fromHex: cleanHex(el.gradientFrom),
              toHex: cleanHex(el.gradientTo),
              angleDeg: el.gradientAngle ?? 90,
              ...(elemOpacity < 0.995
                ? {
                    stops: [
                      { pos: 0, hex: cleanHex(el.gradientFrom), alpha: elemOpacity },
                      { pos: 100, hex: cleanHex(el.gradientTo), alpha: elemOpacity },
                    ],
                  }
                : {}),
            });
          }

          if (hasBorderGradient && el.borderGradientStops) {
            borderGradientMap.set(shapeName, {
              shapeName,
              widthPt: resolvedBorderWidthPt,
              angleDeg: el.borderGradientAngle ?? 135,
              stops: el.borderGradientStops.map((st) => {
                const rawAlpha = st.alpha ?? 1;
                const combinedAlpha = Number((rawAlpha * elemOpacity).toFixed(4));
                return {
                  pos: st.pos,
                  hex: cleanHex(st.colorHex),
                  alpha: combinedAlpha < 0.995 ? combinedAlpha : undefined,
                };
              }),
            });
          }

          if (hasShadow && el.shadow) {
            shadowMap.set(shapeName, {
              shapeName,
              colorHex: cleanHex(el.shadow.colorHex, '000000'),
              alpha: el.shadow.alpha,
              blurPx: el.shadow.blurPx,
              offsetX: el.shadow.offsetX,
              offsetY: el.shadow.offsetY,
            });
          }

          if (hasCustGeom && effectiveSvgPath) {
            customGeomMap.set(shapeName, {
              shapeName,
              svgPath: effectiveSvgPath,
              fillNone: isStrokeOnlyVec,
            });
          } else if (mappedShape.presetPrst) {
            presetGeomMap.set(shapeName, {
              shapeName,
              prst: mappedShape.presetPrst,
            });
          } else if ((sKind === 'roundRect' || sKind === 'pill') && rPx > 0) {
            presetGeomMap.set(shapeName, {
              shapeName,
              prst: 'roundRect',
              avLst: [{ name: 'adj', val: computeRoundRectAdj(rPx, el.w, el.h) }],
            });
          }
        }

        pptxSlide.addShape(shapeType, shapeOpts);
        groupMembers.push(shapeName);

        if (hasSpecular && el.w >= 36 && el.h >= 24) {
          const specName = `${shapeName}_spec`;
          const inset = 1;
          const specOpts: PptxGenJS.ShapeProps = {
            objectName: specName,
            x: pxToIn(el.x + inset),
            y: pxToIn(el.y + inset),
            w: pxToIn(Math.max(4, el.w - inset * 2)),
            h: pxToIn(Math.max(4, el.h - inset * 2)),
            fill: { color: 'FFFFFF', transparency: 90 },
            line: { type: 'none' },
          };
          if ((sKind === 'roundRect' || sKind === 'pill') && clampedRadiusIn > 0) {
            specOpts.rectRadius = clampedRadiusIn;
          }
          if (hasCustGeom && effectiveSvgPath) {
            customGeomMap.set(specName, {
              shapeName: specName,
              svgPath: effectiveSvgPath,
            });
          }
          const specPeakAlpha = Number((0.2 * elemOpacity).toFixed(4));
          const specMidAlpha = Number((0.06 * elemOpacity).toFixed(4));
          gradientMap.set(specName, {
            shapeName: specName,
            fromHex: 'FFFFFF',
            toHex: 'FFFFFF',
            angleDeg: 135,
            type: 'linear',
            stops: [
              { pos: 0, hex: 'FFFFFF', alpha: 0 },
              { pos: 32, hex: 'FFFFFF', alpha: 0 },
              { pos: 47, hex: 'FFFFFF', alpha: specPeakAlpha },
              { pos: 58, hex: 'FFFFFF', alpha: specMidAlpha },
              { pos: 72, hex: 'FFFFFF', alpha: 0 },
              { pos: 100, hex: 'FFFFFF', alpha: 0 },
            ],
          });
          pptxSlide.addShape(shapeType, specOpts);
          groupMembers.push(specName);
        }

        if (groupMembers.length >= 2) {
          shapeGroups.push({
            groupName: `${shapeName}_glass_group`,
            memberShapeNames: groupMembers,
          });
        }
      } else if (el.type === 'line') {
        const dashMap: Record<'solid' | 'dashed' | 'dotted', 'solid' | 'dash' | 'sysDot'> = {
          solid: 'solid',
          dashed: 'dash',
          dotted: 'sysDot',
        };
        const isHoriz = el.lineDirection === 'horizontal';
        const isVert = el.lineDirection === 'vertical';
        const lx = isVert ? el.x + el.w / 2 : el.x;
        const ly = isHoriz ? el.y + el.h / 2 : el.y;
        const lw = isVert ? 0 : Math.max(4, el.w);
        const lh = isHoriz ? 0 : Math.max(4, el.h);

        pptxSlide.addShape(pres.ShapeType.line, {
          x: pxToIn(lx),
          y: pxToIn(ly),
          w: pxToIn(lw),
          h: pxToIn(lh),
          flipV: el.lineDirection === 'diag-up',
          line: {
            color: cleanHex(el.strokeHex),
            width: Number(Math.max(0.75, el.strokeWidthPx * 0.75).toFixed(2)),
            dashType: dashMap[el.lineStyle || 'solid'],
            ...(el.startArrow !== 'none' ? { beginArrowType: el.startArrow } : {}),
            ...(el.endArrow !== 'none' ? { endArrowType: el.endArrow } : {}),
            transparency: alphaToTransparency(el.alpha),
          },
        });
      } else if (el.type === 'chart') {
        const chartData = resolveMeasuredChart();
        if (chartData) {
          const enclosingCard = measured.elements
            .filter(
              (c): c is Extract<(typeof measured.elements)[number], { type: 'shape' }> =>
                c.type === 'shape' &&
                Boolean(c.fillHex) &&
                (c.fillAlpha ?? 1) >= 0.5 &&
                c.x <= el.x + 8 &&
                c.x + c.w >= el.x + el.w - 8 &&
                c.y <= el.y + 8 &&
                c.y + c.h >= el.y + el.h - 8,
            )
            .sort((a, b) => a.w * a.h - b.w * b.h)[0];
          addNativeChart(
            pptxSlide,
            el,
            chartData,
            deck.designSystem,
            shouldShowInlineChartTitle(
              { x: el.x, y: el.y, w: el.w, h: el.h, chart: chartData },
              measured.elements,
            ),
            enclosingCard?.fillHex,
          );
        }
      } else if (el.type === 'table') {
        const tableData = resolveMeasuredTable();
        if (tableData) {
          addNativeTable(pptxSlide, el, tableData, deck.designSystem);
        }
      } else if (el.type === 'text') {
        // P0 #1: Emit valid ECMA-376 <p:txBody> via txBodyMap (eliminating pptxgenjs multi-run <a:pPr> bug!)
        const txtName = `sc_txt_${i}_${ctx.nextTxtId()}`;
        const widthPadPx = el.align === 'left' ? Math.min(18, el.w * 0.03) : 6;
        const safeBufferRightPx = Math.min(CANVAS_W, Math.max(el.x + el.w, 1264));
        let xPx: number;
        let wPx: number;
        if (el.align === 'right') {
          xPx = Math.max(0, el.x - widthPadPx);
          wPx = Math.min(CANVAS_W - xPx, el.x + el.w - xPx);
        } else if (el.align === 'center') {
          const halfPad = Math.min(
            widthPadPx / 2,
            Math.max(0, el.x),
            Math.max(0, safeBufferRightPx - (el.x + el.w)),
          );
          xPx = Math.max(0, el.x - halfPad);
          wPx = Math.min(safeBufferRightPx - xPx, el.w + halfPad * 2);
        } else {
          xPx = el.x;
          wPx = Math.max(4, Math.min(safeBufferRightPx - xPx, el.w + widthPadPx));
        }

        txBodyMap.set(txtName, buildTxBodyFromMeasuredText(txtName, el, cjkFont));

        pptxSlide.addText(' ', {
          objectName: txtName,
          x: pxToIn(xPx),
          y: pxToIn(el.y),
          w: pxToIn(wPx),
          h: pxToIn(Math.max(el.h, el.fontSizePx * 1.3)),
          align: el.align,
          valign: el.valign,
          margin: 0,
          wrap: true,
          fontFace: extractPrimaryDesktopTypeface(el.fontFamily || cjkFont),
          fontSize: pxToPt(el.fontSizePx),
          color: cleanHex(el.colorHex),
        });
      }
    }

    if (slideSpec.speakerNotes) {
      pptxSlide.addNotes(slideSpec.speakerNotes);
    }
  }

  const rawOutput = (await pres.write({ outputType: 'nodebuffer' })) as Buffer;
  const finalBuffer = await postProcessPptxBuffer(Buffer.from(rawOutput), {
    cjkFont,
    defaultChartSurfaceHex: cleanHex(deck.designSystem.palette.surface || deck.designSystem.palette.bg),
    gradientMap,
    borderGradientMap,
    solidBorderMap,
    shadowMap,
    effectMap,
    customGeomMap,
    presetGeomMap,
    noFillSet,
    txBodyMap,
    picPatchMap,
    cutoutPicNames,
    slideBgCropMap,
    shapeGroups,
    deduplicateMedia: true,
  });

  return { buffer: finalBuffer, audits };
}
