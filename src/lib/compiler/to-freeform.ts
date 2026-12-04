import { measureAndRepairSlide } from '@/lib/compiler/layout-measurer';
import type {
  DeckAssetLibrary,
  DesignSystem,
  FreeformElement,
  SlideSpec,
} from '@/lib/schema/slide-spec';

export async function convertSlideToFreeform(
  slide: SlideSpec,
  ds: DesignSystem,
  slideIndex: number,
  totalSlides: number,
  options?: { deckTitle?: string; assets?: DeckAssetLibrary },
): Promise<SlideSpec> {
  if (slide.archetype === 'freeform-canvas' && slide.freeform) {
    return slide;
  }

  const measured = await measureAndRepairSlide(slide, ds, slideIndex, totalSlides, {
    deckTitle: options?.deckTitle,
    assets: options?.assets,
  });
  let backgroundDataUrl: string | undefined;
  const elements: FreeformElement[] = [];
  let z = 1;

  for (const el of measured.elements) {
    if (el.type === 'image' && el.role === 'bg' && !backgroundDataUrl) {
      backgroundDataUrl = el.src;
      continue;
    }

    if (el.type === 'image') {
      elements.push({
        id: `ff_img_${z}`,
        kind: 'image',
        x: Math.round(el.x),
        y: Math.round(el.y),
        w: Math.round(el.w),
        h: Math.round(el.h),
        zIndex: z++,
        opacity: 1,
        src: el.src,
        fit: el.fit,
        radiusPx: el.radiusPx,
        ...(el.assetRef ? { assetRef: el.assetRef } : {}),
        ...(el.svgMarkup ? { svgMarkup: el.svgMarkup } : {}),
      });
    } else if (el.type === 'shape') {
      const isHollowShape = el.fillAlpha <= 0.01 && Boolean(el.borderHex);
      elements.push({
        id: `ff_shp_${z}`,
        kind: 'shape',
        shapeKind: el.shapeKind,
        svgPath: el.svgPath,
        svgMarkup: el.svgMarkup,
        x: Math.round(el.x),
        y: Math.round(el.y),
        w: Math.round(el.w),
        h: Math.round(el.h),
        zIndex: z++,
        opacity: isHollowShape ? 1 : el.fillAlpha,
        ...(isHollowShape ? { fill: { type: 'none' } } : {}),
        fillHex: `#${el.fillHex}`,
        borderHex: el.borderHex ? `#${el.borderHex}` : undefined,
        borderWidthPx: el.borderWidthPx,
        radiusPx: el.radiusPx,
        gradientFrom: el.gradientFrom ? `#${el.gradientFrom}` : undefined,
        gradientTo: el.gradientTo ? `#${el.gradientTo}` : undefined,
        gradientAngle: el.gradientAngle,
        gradientStops: el.gradientStops,
        surfacePreset: el.surfacePreset,
        borderGradientStops: el.borderGradientStops,
        borderGradientAngle: el.borderGradientAngle,
        specularHighlight: el.specularHighlight,
        bottomGlowHex: el.bottomGlowHex ? `#${el.bottomGlowHex}` : undefined,
        bottomGlowAlpha: el.bottomGlowAlpha,
        shadow: el.shadow,
      });
    } else if (el.type === 'line') {
      const hasArrows =
        (el.startArrow && el.startArrow !== 'none') ||
        (el.endArrow && el.endArrow !== 'none');
      elements.push({
        id: `ff_line_${z}`,
        kind: hasArrows ? 'connector' : 'line',
        x: Math.round(el.x),
        y: Math.round(el.y),
        w: Math.max(2, Math.round(el.w)),
        h: Math.max(2, Math.round(el.h)),
        zIndex: z++,
        opacity: el.alpha,
        colorHex: `#${el.strokeHex}`,
        borderHex: `#${el.strokeHex}`,
        borderWidthPx: el.strokeWidthPx,
        lineStyle: el.lineStyle,
        lineDirection: el.lineDirection,
        startArrow: el.startArrow,
        endArrow: el.endArrow,
      });
    } else if (el.type === 'chart' && slide.chart) {
      elements.push({
        id: `ff_chart_${z}`,
        kind: 'chart',
        x: Math.round(el.x),
        y: Math.round(el.y),
        w: Math.round(el.w),
        h: Math.round(el.h),
        zIndex: z++,
        opacity: 1,
        chart: slide.chart,
      });
    } else if (el.type === 'table' && slide.table) {
      elements.push({
        id: `ff_table_${z}`,
        kind: 'table',
        x: Math.round(el.x),
        y: Math.round(el.y),
        w: Math.round(el.w),
        h: Math.round(el.h),
        zIndex: z++,
        opacity: 1,
        table: slide.table,
      });
    } else if (el.type === 'text') {
      const hasMultiStyleRuns =
        el.runs.length > 1 &&
        el.runs.some(
          (r) =>
            r.colorHex !== el.colorHex ||
            r.bold !== el.bold ||
            Math.abs(r.fontSizePx - el.fontSizePx) >= 1,
        );
      elements.push({
        id: `ff_txt_${z}`,
        kind: 'text',
        x: Math.round(el.x),
        y: Math.round(el.y),
        w: Math.round(el.w + 8),
        h: Math.round(Math.max(el.h, el.fontSizePx * 1.4)),
        zIndex: z++,
        opacity: el.alpha,
        text: el.plainText,
        ...(el.fontFamily ? { fontFamily: el.fontFamily } : {}),
        fontSizePx: Math.round(el.fontSizePx),
        bold: el.bold,
        colorHex: `#${el.colorHex}`,
        align: el.align,
        valign: el.valign,
        lineHeightRatio: Number(el.lineHeightRatio.toFixed(2)),
        ...(hasMultiStyleRuns
          ? {
              paragraphs: [
                {
                  align: el.align,
                  lineHeightRatio: Number(el.lineHeightRatio.toFixed(2)),
                  runs: el.runs.map((r) => ({
                    text: r.text,
                    fontSizePx: Math.round(r.fontSizePx),
                    bold: r.bold,
                    colorHex: `#${r.colorHex}`,
                    ...(el.fontFamily ? { fontFamily: el.fontFamily } : {}),
                  })),
                },
              ],
            }
          : {}),
      });
    }
  }

  return {
    ...slide,
    archetype: 'freeform-canvas',
    sourceArchetype: slide.archetype,
    // Master header/footer shapes & texts were already materialized into editable freeform elements above.
    masterChrome: 'hide',
    freeform: {
      backgroundDataUrl,
      backgroundColor: ds.palette.bg,
      cleanTextRemovalSource: 'declarative-unlock',
      elements,
    },
  };
}
