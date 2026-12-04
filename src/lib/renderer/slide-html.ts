import {
  resolveTableColumnWidthsPct,
  type DeckAssetLibrary,
  type DesignSystem,
  type ElementShadow,
  type FreeformElement,
  type GradientStop,
  type MasterTemplateSpec,
  type RichTextParagraph,
  type RichTextRun,
  type ShapeKind,
  type SlideItem,
  type SlideSpec,
  type TextPadding,
} from '@/lib/schema/slide-spec';
export { resolveTableColumnWidthsPct };
import { renderSvgChartPreview, shouldShowInlineChartTitle } from '@/lib/renderer/svg-chart';
import {
  buildEditorialIllustrationSvg,
  buildMasterContentArtSvg,
  buildMasterCoverArtSvg,
  svgToDataUrl,
} from '@/lib/visuals/svg-art';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTextHtml(text: string): string {
  return escapeHtml(text).replace(/\n/g, '<br/>');
}

function resolveCoverBg(ds: DesignSystem, slide: SlideSpec): string {
  if (slide.visual?.mode === 'custom-bg' && slide.visual.imageDataUrl) {
    return slide.visual.imageDataUrl;
  }
  if (ds.masterCoverBg) return ds.masterCoverBg;
  return svgToDataUrl(buildMasterCoverArtSvg(ds, slide.id || 'cover'));
}

function resolveContentBg(ds: DesignSystem, slide: SlideSpec, slideIndex = 0): string {
  if (slide.visual?.mode === 'custom-bg' && slide.visual.imageDataUrl) {
    return slide.visual.imageDataUrl;
  }
  const variants = ds.masterContentBgVariants;
  if (variants && variants.length > 0) {
    if (slide.archetype === 'data-chart' || slide.archetype === 'comparison-matrix') {
      return variants[0];
    }
    if (
      variants.length >= 3 &&
      (slide.archetype === 'big-metrics' ||
        slide.archetype === 'quote-spotlight' ||
        slide.archetype === 'fullbleed-visual')
    ) {
      return variants[2];
    }
    if (
      variants.length >= 2 &&
      (slide.archetype === 'split-editorial' ||
        slide.archetype === 'magazine-asymmetric' ||
        slide.archetype === 'timeline-flow')
    ) {
      return variants[1];
    }
    return variants[Math.abs(slideIndex) % Math.min(2, variants.length)];
  }
  if (ds.masterContentBg) return ds.masterContentBg;
  return svgToDataUrl(buildMasterContentArtSvg(ds, slide.id || 'content'));
}

function resolveIllustration(
  ds: DesignSystem,
  slide: SlideSpec,
  slideIndex: number,
): string {
  if (slide.visual?.imageDataUrl) {
    return slide.visual.imageDataUrl;
  }
  return svgToDataUrl(
    buildEditorialIllustrationSvg(ds, slide.visual?.prompt || slide.title, slideIndex),
  );
}

function truncateLabel(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function shouldShowMasterChrome(slide: SlideSpec, ds: DesignSystem): boolean {
  if (ds.masterChrome?.enabled === false) return false;
  if (slide.masterChrome === 'hide') return false;
  if (slide.masterChrome === 'show') return true;
  const effectiveArch =
    slide.archetype === 'freeform-canvas' && slide.sourceArchetype
      ? slide.sourceArchetype
      : slide.archetype;

  const tmpl = ds.masterTemplate;
  if (tmpl?.hideOnArchetypes && tmpl.hideOnArchetypes.includes(effectiveArch)) {
    return false;
  }
  if (tmpl?.showOnArchetypes && tmpl.showOnArchetypes.length > 0) {
    return tmpl.showOnArchetypes.includes(effectiveArch);
  }

  if (
    slide.archetype === 'hero-cover' ||
    slide.archetype === 'section-divider' ||
    (slide.archetype === 'closing-cta' && slide.visual?.mode === 'custom-bg')
  ) {
    return false;
  }
  if (slide.archetype === 'freeform-canvas') {
    if (slide.sourceArchetype) {
      return (
        slide.sourceArchetype !== 'hero-cover' &&
        slide.sourceArchetype !== 'section-divider'
      );
    }
    return false;
  }
  return true;
}

export interface MasterChromeColors {
  accent: string;
  accentAlt: string;
  textMuted: string;
  border: string;
  gradientFrom: string;
  gradientTo: string;
}

export interface MasterChromeData {
  showHeader: boolean;
  showFooter: boolean;
  showProgressBar: boolean;
  kickerText: string;
  deckTitleText: string;
  brandText: string;
  pageNumberText: string;
  progressWidthPx: number;
  progressRatio: number;
  colors: MasterChromeColors;
}

export interface MasterTemplateVarMap {
  slideIndex: string;
  slideIndexPadded: string;
  totalSlides: string;
  totalSlidesPadded: string;
  kicker: string;
  deckTitle: string;
  headerRight?: string;
  brandName: string;
  pageNumber?: string;
  progressRatio: string;
}

export function interpolateMasterTemplateVars(
  raw: string,
  vars: MasterTemplateVarMap,
): string {
  const pageNum = vars.pageNumber || `${vars.slideIndexPadded} / ${vars.totalSlidesPadded}`;
  const hdrRight = vars.headerRight ?? vars.deckTitle;
  return raw
    .replace(/\{\{\s*pageNumber\s*\}\}/g, pageNum)
    .replace(/\{\{\s*headerRight\s*\}\}/g, hdrRight)
    .replace(/\{\{\s*slideIndexPadded\s*\}\}/g, vars.slideIndexPadded)
    .replace(/\{\{\s*totalSlidesPadded\s*\}\}/g, vars.totalSlidesPadded)
    .replace(/\{\{\s*slideIndex\s*\}\}/g, vars.slideIndex)
    .replace(/\{\{\s*totalSlides\s*\}\}/g, vars.totalSlides)
    .replace(/\{\{\s*kicker\s*\}\}/g, vars.kicker)
    .replace(/\{\{\s*deckTitle\s*\}\}/g, vars.deckTitle)
    .replace(/\{\{\s*brandName\s*\}\}/g, vars.brandName)
    .replace(/\{\{\s*progressRatio\s*\}\}/g, vars.progressRatio);
}

function interpolateMasterElement(
  el: FreeformElement,
  vars: MasterTemplateVarMap,
): FreeformElement {
  const copy: FreeformElement = { ...el };
  if (typeof copy.text === 'string' && copy.text.includes('{{')) {
    copy.text = interpolateMasterTemplateVars(copy.text, vars);
  }
  if (copy.paragraphs && copy.paragraphs.length > 0) {
    copy.paragraphs = copy.paragraphs.map((p) => ({
      ...p,
      runs: p.runs.map((r) => ({
        ...r,
        text: r.text.includes('{{') ? interpolateMasterTemplateVars(r.text, vars) : r.text,
      })),
    }));
  }
  return copy;
}

export function resolveMasterTemplateElements(
  slide: SlideSpec,
  ds: DesignSystem,
  slideIndex: number,
  totalSlides: number,
  deckTitle?: string,
): {
  usesCustomTemplate: boolean;
  staticElements: FreeformElement[];
  dynamicElements: FreeformElement[];
  allElements: FreeformElement[];
} {
  const chrome = buildMasterChromeData(slide, ds, slideIndex, totalSlides, deckTitle);
  const safeTotal = Math.max(1, totalSlides);
  const safeIdx = Math.max(0, Math.min(safeTotal - 1, slideIndex));
  const vars: MasterTemplateVarMap = {
    slideIndex: String(safeIdx + 1),
    slideIndexPadded: String(safeIdx + 1).padStart(2, '0'),
    totalSlides: String(safeTotal),
    totalSlidesPadded: String(safeTotal).padStart(2, '0'),
    kicker: chrome.kickerText,
    deckTitle: chrome.deckTitleText,
    headerRight: chrome.deckTitleText,
    brandName: chrome.brandText,
    pageNumber: chrome.pageNumberText,
    progressRatio: chrome.progressRatio.toFixed(3),
  };

  const tmpl: MasterTemplateSpec | undefined = ds.masterTemplate;
  if (tmpl && (tmpl.staticElements.length > 0 || tmpl.dynamicElements.length > 0 || tmpl.progressBar)) {
    const headerCut = tmpl.headerHeightPx + 12;
    const footerCut = 720 - tmpl.footerHeightPx - 12;
    const filterByBand = (el: FreeformElement) => {
      if (el.hidden) return false;
      const cy = el.y + el.h / 2;
      if (!chrome.showHeader && cy <= headerCut) return false;
      if (!chrome.showFooter && cy >= footerCut) return false;
      return true;
    };

    const hexLuminance = (hex?: string): number | null => {
      if (!hex) return null;
      const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
      if (!m) return null;
      const n = parseInt(m[1], 16);
      return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
    };
    const ensureBandTextContrast = (el: FreeformElement): FreeformElement => {
      if (el.kind !== 'text') return el;
      const cy = el.y + el.h / 2;
      const band = (slide.freeform?.elements || []).find(
        (b) =>
          (b.id === 'bp_band_top' || b.id === 'bp_band_bot') &&
          b.kind === 'shape' &&
          cy >= b.y - 2 &&
          cy <= b.y + b.h + 2,
      );
      const bandLum = hexLuminance(band?.fillHex);
      if (bandLum === null || bandLum >= 95) return el;
      const textLum = hexLuminance(el.colorHex);
      const lightHex = '#E8EAEE';
      const nextColor = textLum !== null && textLum < 160 ? lightHex : el.colorHex;
      const nextParagraphs = el.paragraphs?.map((p) => ({
        ...p,
        runs: p.runs.map((r) => {
          const rLum = hexLuminance(r.colorHex || el.colorHex);
          return rLum !== null && rLum < 160 ? { ...r, colorHex: lightHex } : r;
        }),
      }));
      return {
        ...el,
        ...(nextColor ? { colorHex: nextColor } : {}),
        ...(nextParagraphs ? { paragraphs: nextParagraphs } : {}),
      };
    };

    const staticEls = tmpl.staticElements
      .filter(filterByBand)
      .map((el, idx) =>
        ensureBandTextContrast({
          ...interpolateMasterElement(el, vars),
          id: el.id || `mt_static_${idx}`,
          ...(el.kind === 'text' ? { valign: el.valign || 'middle' } : {}),
          zIndex: Math.max(800, el.zIndex ?? 801),
        }),
      );

    const dynamicEls = tmpl.dynamicElements
      .filter(filterByBand)
      .map((el, idx) => {
        const interpolated = interpolateMasterElement(el, vars);
        // Seamlessly reflect per-slide custom pageNumberLabel / headerRight even on legacy or custom master templates
        if (
          slide.pageNumberLabel !== undefined &&
          (el.id === 'mt_footer_page_num' || el.id === 'mc_ftr_page' || el.id === 'mt_header_index') &&
          typeof el.text === 'string' &&
          !el.text.includes('pageNumber')
        ) {
          const customPage = slide.pageNumberLabel.trim();
          interpolated.text = customPage;
          if (interpolated.paragraphs && interpolated.paragraphs.length === 1 && interpolated.paragraphs[0].runs.length === 1) {
            interpolated.paragraphs = [
              {
                ...interpolated.paragraphs[0],
                runs: [{ ...interpolated.paragraphs[0].runs[0], text: customPage }],
              },
            ];
          }
        }
        if (
          slide.headerRight !== undefined &&
          (el.id === 'mt_header_deck_title' || el.id === 'mt_header_right' || el.id === 'mc_hdr_title') &&
          typeof el.text === 'string' &&
          !el.text.includes('headerRight') &&
          !el.text.includes('deckTitle')
        ) {
          const customRight = slide.headerRight.trim();
          interpolated.text = customRight;
          if (interpolated.paragraphs && interpolated.paragraphs.length === 1 && interpolated.paragraphs[0].runs.length === 1) {
            interpolated.paragraphs = [
              {
                ...interpolated.paragraphs[0],
                runs: [{ ...interpolated.paragraphs[0].runs[0], text: customRight }],
              },
            ];
          }
        }
        return ensureBandTextContrast({
          ...interpolated,
          id: el.id || `mt_dyn_${idx}`,
          ...(el.kind === 'text' ? { valign: el.valign || 'middle' } : {}),
          zIndex: Math.max(802, el.zIndex ?? 802),
        });
      });

    if (tmpl.progressBar && chrome.showFooter && chrome.showProgressBar) {
      const pb = tmpl.progressBar;
      const fillW = Math.max(8, Math.min(pb.w, Math.round(pb.w * chrome.progressRatio)));
      staticEls.push({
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
      dynamicEls.push({
        id: 'mt_pb_fill',
        kind: 'shape',
        shapeKind: (pb.radiusPx ?? 2) > 0 ? 'roundRect' : 'rect',
        x: pb.x,
        y: pb.y,
        w: fillW,
        h: pb.h,
        zIndex: 803,
        opacity: 0.96,
        fillHex: pb.fillColorHex,
        ...(pb.fillGradientTo
          ? {
              gradientFrom: pb.fillColorHex,
              gradientTo: pb.fillGradientTo,
              gradientAngle: 90,
            }
          : {}),
        radiusPx: pb.radiusPx ?? 2,
      });
    }

    return {
      usesCustomTemplate: true,
      staticElements: staticEls,
      dynamicElements: dynamicEls,
      allElements: [...staticEls, ...dynamicEls],
    };
  }

  // Default programmatic Master Chrome materialized as FreeformElement[] (used by direct OOXML freeform compiler!)
  const c = chrome.colors;
  const staticEls: FreeformElement[] = [];
  const dynamicEls: FreeformElement[] = [];

  if (chrome.showHeader) {
    if (ds.brandLogoDataUrl) {
      staticEls.push({
        id: 'mc_brand_logo',
        kind: 'image',
        x: 54,
        y: 14,
        w: 18,
        h: 18,
        zIndex: 801,
        opacity: 1,
        src: ds.brandLogoDataUrl,
        assetRef: 'asset_brand_logo',
        fit: 'contain',
      });
    } else {
      staticEls.push(
        {
          id: 'mc_hdr_dot1',
          kind: 'shape',
          shapeKind: 'roundRect',
          x: 54,
          y: 18,
          w: 10,
          h: 10,
          zIndex: 801,
          opacity: 0.95,
          fillHex: c.accent,
          gradientFrom: c.gradientFrom,
          gradientTo: c.gradientTo,
          gradientAngle: 135,
          radiusPx: 2.5,
        },
        {
          id: 'mc_hdr_dot2',
          kind: 'shape',
          shapeKind: 'roundRect',
          x: 67,
          y: 18,
          w: 4,
          h: 10,
          zIndex: 801,
          opacity: 0.78,
          fillHex: c.accentAlt,
          radiusPx: 1.5,
        },
      );
    }

    staticEls.push(
      {
        id: 'mc_hdr_rule',
        kind: 'shape',
        shapeKind: 'rect',
        x: 54,
        y: 43,
        w: 1172,
        h: 1,
        zIndex: 801,
        opacity: 0.72,
        fillHex: c.border,
        radiusPx: 0,
      },
      {
        id: 'mc_hdr_accent',
        kind: 'shape',
        shapeKind: 'roundRect',
        x: 54,
        y: 42,
        w: 38,
        h: 2,
        zIndex: 802,
        opacity: 0.95,
        fillHex: c.accent,
        gradientFrom: c.gradientFrom,
        gradientTo: c.gradientTo,
        gradientAngle: 90,
        radiusPx: 1,
      },
    );

    dynamicEls.push(
      {
        id: 'mc_hdr_kicker',
        kind: 'text',
        x: 80,
        y: 14,
        w: 520,
        h: 18,
        zIndex: 802,
        opacity: 1,
        text: chrome.kickerText,
        fontSizePx: 11,
        fontWeight: 700,
        bold: true,
        letterSpacingPx: 1.25,
        colorHex: c.accent,
        align: 'left',
        valign: 'middle',
        lineHeightRatio: 1.2,
      },
      {
        id: 'mc_hdr_title',
        kind: 'text',
        x: 646,
        y: 14,
        w: 580,
        h: 18,
        zIndex: 802,
        opacity: 1,
        text: chrome.deckTitleText,
        fontSizePx: 11,
        fontWeight: 500,
        bold: false,
        colorHex: c.textMuted,
        align: 'right',
        valign: 'middle',
        lineHeightRatio: 1.2,
      },
    );
  }

  if (chrome.showFooter) {
    staticEls.push({
      id: 'mc_ftr_rule',
      kind: 'shape',
      shapeKind: 'rect',
      x: 54,
      y: 682,
      w: 1172,
      h: 1,
      zIndex: 801,
      opacity: 0.65,
      fillHex: c.border,
      radiusPx: 0,
    });
    dynamicEls.push({
      id: 'mc_ftr_brand',
      kind: 'text',
      x: 54,
      y: 691,
      w: 420,
      h: 18,
      zIndex: 802,
      opacity: 1,
      text: chrome.brandText,
      fontSizePx: 11,
      fontWeight: 500,
      bold: false,
      colorHex: c.textMuted,
      align: 'left',
      valign: 'middle',
      lineHeightRatio: 1.2,
    });
    if (chrome.showProgressBar) {
      staticEls.push({
        id: 'mc_ftr_pb_track',
        kind: 'shape',
        shapeKind: 'roundRect',
        x: 540,
        y: 698,
        w: 200,
        h: 3,
        zIndex: 801,
        opacity: 0.7,
        fillHex: c.border,
        radiusPx: 2,
      });
      dynamicEls.push({
        id: 'mc_ftr_pb_fill',
        kind: 'shape',
        shapeKind: 'roundRect',
        x: 540,
        y: 698,
        w: chrome.progressWidthPx,
        h: 3,
        zIndex: 802,
        opacity: 0.95,
        fillHex: c.accent,
        gradientFrom: c.gradientFrom,
        gradientTo: c.gradientTo,
        gradientAngle: 90,
        radiusPx: 2,
      });
    }
    dynamicEls.push({
      id: 'mc_ftr_page',
      kind: 'text',
      x: 1106,
      y: 691,
      w: 120,
      h: 18,
      zIndex: 802,
      opacity: 1,
      text: chrome.pageNumberText,
      fontSizePx: 11,
      fontWeight: 600,
      bold: true,
      colorHex: c.textMuted,
      align: 'right',
      valign: 'middle',
      lineHeightRatio: 1.2,
    });
  }

  return {
    usesCustomTemplate: false,
    staticElements: staticEls,
    dynamicElements: dynamicEls,
    allElements: [...staticEls, ...dynamicEls],
  };
}

function parseHexLuminance(hex?: string): number | null {
  if (!hex) return null;
  const clean = hex.replace(/^#/, '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.length === 6
        ? clean
        : null;
  if (!full || !/^[0-9a-fA-F]{6}$/.test(full)) return null;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function resolveMasterChromeColors(slide: SlideSpec, ds: DesignSystem): MasterChromeColors {
  const { palette } = ds;
  if (slide.archetype === 'freeform-canvas' && slide.freeform?.backgroundColor) {
    const lum = parseHexLuminance(slide.freeform.backgroundColor);
    if (lum !== null) {
      const slideIsDark = lum < 128;
      if (slideIsDark !== ds.isDark) {
        if (slideIsDark) {
          return {
            accent: palette.accent,
            accentAlt: palette.accentAlt,
            textMuted: '#A1A7B8',
            border: '#2E3548',
            gradientFrom: palette.gradientFrom,
            gradientTo: palette.gradientTo,
          };
        }
        // Light slide inside a dark-themed deck: ensure dark crisp typography & hairline
        const accentLum = parseHexLuminance(palette.accent) ?? 120;
        const safeAccent = accentLum > 165 ? '#B45309' : palette.accent;
        return {
          accent: safeAccent,
          accentAlt: '#0E7490',
          textMuted: '#4B5563',
          border: '#D1D5DB',
          gradientFrom: safeAccent,
          gradientTo: accentLum > 165 ? '#D97706' : palette.gradientTo,
        };
      }
    }
  }
  return {
    accent: palette.accent,
    accentAlt: palette.accentAlt,
    textMuted: palette.textMuted,
    border: palette.border,
    gradientFrom: palette.gradientFrom,
    gradientTo: palette.gradientTo,
  };
}

export function materializeDefaultMasterTemplate(
  slide: SlideSpec,
  ds: DesignSystem,
  deckTitle?: string,
): MasterTemplateSpec {
  const c = resolveMasterChromeColors(slide, ds);
  const rawBrand = ds.brandName?.trim() || 'SlideCraft AI Studio';
  const staticElements: FreeformElement[] = [];

  if (ds.brandLogoDataUrl) {
    staticElements.push({
      id: 'mc_brand_logo',
      kind: 'image',
      x: 54,
      y: 14,
      w: 18,
      h: 18,
      zIndex: 801,
      opacity: 1,
      src: ds.brandLogoDataUrl,
      assetRef: 'asset_brand_logo',
      fit: 'contain',
    });
  } else {
    staticElements.push(
      {
        id: 'mc_hdr_dot1',
        kind: 'shape',
        shapeKind: 'roundRect',
        x: 54,
        y: 18,
        w: 10,
        h: 10,
        zIndex: 801,
        opacity: 0.95,
        fillHex: c.accent,
        gradientFrom: c.gradientFrom,
        gradientTo: c.gradientTo,
        gradientAngle: 135,
        radiusPx: 2.5,
      },
      {
        id: 'mc_hdr_dot2',
        kind: 'shape',
        shapeKind: 'roundRect',
        x: 67,
        y: 18,
        w: 4,
        h: 10,
        zIndex: 801,
        opacity: 0.78,
        fillHex: c.accentAlt,
        radiusPx: 1.5,
      },
    );
  }

  staticElements.push(
    {
      id: 'mc_hdr_rule',
      kind: 'shape',
      shapeKind: 'rect',
      x: 54,
      y: 43,
      w: 1172,
      h: 1,
      zIndex: 801,
      opacity: 0.72,
      fillHex: c.border,
      radiusPx: 0,
    },
    {
      id: 'mc_hdr_accent',
      kind: 'shape',
      shapeKind: 'roundRect',
      x: 54,
      y: 42,
      w: 38,
      h: 2,
      zIndex: 802,
      opacity: 0.95,
      fillHex: c.accent,
      gradientFrom: c.gradientFrom,
      gradientTo: c.gradientTo,
      gradientAngle: 90,
      radiusPx: 1,
    },
    {
      id: 'mc_ftr_rule',
      kind: 'shape',
      shapeKind: 'rect',
      x: 54,
      y: 682,
      w: 1172,
      h: 1,
      zIndex: 801,
      opacity: 0.65,
      fillHex: c.border,
      radiusPx: 0,
    },
    {
      id: 'mc_ftr_brand',
      kind: 'text',
      x: 54,
      y: 691,
      w: 420,
      h: 18,
      zIndex: 802,
      opacity: 1,
      text: truncateLabel(rawBrand, 32),
      fontSizePx: 11,
      fontWeight: 500,
      bold: false,
      colorHex: c.textMuted,
      align: 'left',
      valign: 'middle',
      lineHeightRatio: 1.2,
    },
  );

  const dynamicElements: FreeformElement[] = [
    {
      id: 'mc_hdr_kicker',
      kind: 'text',
      x: 80,
      y: 14,
      w: 520,
      h: 18,
      zIndex: 803,
      opacity: 1,
      text: '{{kicker}}',
      fontSizePx: 11,
      fontWeight: 700,
      bold: true,
      letterSpacingPx: 1.25,
      colorHex: c.accent,
      align: 'left',
      valign: 'middle',
      lineHeightRatio: 1.2,
    },
    {
      id: 'mc_hdr_title',
      kind: 'text',
      x: 646,
      y: 14,
      w: 580,
      h: 18,
      zIndex: 803,
      opacity: 1,
      text: '{{headerRight}}',
      fontSizePx: 11,
      fontWeight: 500,
      bold: false,
      colorHex: c.textMuted,
      align: 'right',
      valign: 'middle',
      lineHeightRatio: 1.2,
    },
    {
      id: 'mc_ftr_page',
      kind: 'text',
      x: 1106,
      y: 691,
      w: 120,
      h: 18,
      zIndex: 803,
      opacity: 1,
      text: '{{pageNumber}}',
      fontSizePx: 11,
      fontWeight: 600,
      bold: true,
      colorHex: c.textMuted,
      align: 'right',
      valign: 'middle',
      lineHeightRatio: 1.2,
    },
  ];

  return {
    id: `master_mat_${Date.now().toString(36)}`,
    name: `${ds.name || deckTitle || 'SlideCraft'} · 可编辑母版`,
    headerHeightPx: 46,
    footerHeightPx: 40,
    hideOnArchetypes: ['hero-cover', 'section-divider', 'closing-cta'],
    staticElements,
    dynamicElements,
    progressBar: {
      x: 540,
      y: 698,
      w: 200,
      h: 3,
      trackColorHex: c.border,
      trackAlpha: 0.7,
      fillColorHex: c.accent,
      fillGradientTo: c.gradientTo,
      radiusPx: 2,
    },
  };
}

export function buildMasterChromeData(
  slide: SlideSpec,
  ds: DesignSystem,
  slideIndex: number,
  totalSlides: number,
  deckTitle?: string,
): MasterChromeData {
  const safeTotal = Math.max(1, totalSlides);
  const safeIdx = Math.max(0, Math.min(safeTotal - 1, slideIndex));
  const isZhSlide = /[\u4e00-\u9fff]/.test(
    `${slide.title || ''} ${deckTitle || ''} ${ds.deckTitle || ''} ${ds.brandName || ''}`,
  );
  const rawKicker =
    slide.kicker !== undefined
      ? slide.kicker.trim()
      : isZhSlide
        ? String(safeIdx + 1).padStart(2, '0')
        : `CHAPTER ${String(safeIdx + 1).padStart(2, '0')}`;
  const rawDeckTitle =
    slide.headerRight !== undefined
      ? slide.headerRight.trim()
      : (deckTitle && deckTitle.trim()) ||
        ds.deckTitle?.trim() ||
        ds.brandName?.trim() ||
        'SlideCraft AI';
  const rawBrand =
    ds.brandName !== undefined ? ds.brandName.trim() : 'SlideCraft AI Studio';
  const ratio = Math.max(0.05, Math.min(1, (safeIdx + 1) / safeTotal));
  const progressWidthPx = Math.max(14, Math.min(200, Math.round(200 * ratio)));
  const rawPage =
    slide.pageNumberLabel !== undefined
      ? slide.pageNumberLabel.trim()
      : `${String(safeIdx + 1).padStart(2, '0')} / ${String(safeTotal).padStart(2, '0')}`;

  return {
    showHeader: ds.masterChrome?.showHeader !== false,
    showFooter: ds.masterChrome?.showFooter !== false,
    showProgressBar: ds.masterChrome?.showProgressBar !== false,
    kickerText: truncateLabel(rawKicker, 36),
    deckTitleText: truncateLabel(rawDeckTitle, 42),
    brandText: truncateLabel(rawBrand, 32),
    pageNumberText: rawPage,
    progressWidthPx,
    progressRatio: ratio,
    colors: resolveMasterChromeColors(slide, ds),
  };
}

function resolveMasterChromeEditPath(el: FreeformElement): string | undefined {
  if (el.kind !== 'text') return undefined;
  if (el.id === 'mt_header_kicker' || el.id === 'mc_hdr_kicker') return 'kicker';
  if (el.id === 'mt_header_deck_title' || el.id === 'mt_header_right' || el.id === 'mc_hdr_title') {
    return 'headerRight';
  }
  if (el.id === 'mt_footer_page_num' || el.id === 'mc_ftr_page' || el.id === 'mt_header_index') {
    return 'pageNumberLabel';
  }
  if (el.id === 'mt_footer_brand_static' || el.id === 'mc_ftr_brand') return 'brandName';
  return undefined;
}

function resolveDeclarativeChromePadding(
  ds: DesignSystem,
  baseTop: number,
  baseBottom: number,
): string {
  const hdrH = ds.masterTemplate?.headerHeightPx ?? 46;
  const ftrH = ds.masterTemplate?.footerHeightPx ?? 40;
  const top = Math.max(baseTop, Math.min(96, hdrH + 14));
  const bot = Math.max(baseBottom, Math.min(80, ftrH + 10));
  return `${top}px 54px ${bot}px`;
}

function renderMasterChrome(
  slide: SlideSpec,
  ds: DesignSystem,
  slideIndex: number,
  totalSlides: number,
  deckTitle?: string,
  allowInlineKickerEdit = false,
  assets?: DeckAssetLibrary,
  omitMasterStatic = false,
): string {
  const resolved = resolveMasterTemplateElements(slide, ds, slideIndex, totalSlides, deckTitle);
  if (resolved.usesCustomTemplate) {
    const list = omitMasterStatic ? resolved.dynamicElements : resolved.allElements;
    return list
      .map((el) =>
        renderFreeformElementHtml(
          el,
          ds,
          assets,
          true,
          allowInlineKickerEdit ? resolveMasterChromeEditPath(el) : undefined,
        ),
      )
      .join('\n');
  }

  const chrome = buildMasterChromeData(slide, ds, slideIndex, totalSlides, deckTitle);
  const c = chrome.colors;

  const headerHtml = chrome.showHeader
    ? `
      <!-- Consistent Master Top Header (0..44px) -->
      ${
        ds.brandLogoDataUrl
          ? `<img
              data-pptx-type="image"
              data-pptx-img-role="logo"
              data-pptx-fit="contain"
              data-pptx-asset-ref="asset_brand_logo"
              src="${ds.brandLogoDataUrl}"
              alt=""
              style="position:absolute;left:54px;top:14px;width:18px;height:18px;object-fit:contain;display:block;z-index:801;"
            />`
          : `<div
              data-pptx-type="shape"
              data-pptx-fill="${c.accent}"
              data-pptx-alpha="0.95"
              data-pptx-radius="2.5"
              data-pptx-gradient-from="${c.gradientFrom}"
              data-pptx-gradient-to="${c.gradientTo}"
              data-pptx-gradient-angle="135"
              style="position:absolute;left:54px;top:18px;width:10px;height:10px;border-radius:2.5px;background:linear-gradient(135deg, ${c.gradientFrom}, ${c.gradientTo});z-index:801;"
            ></div>
            <div
              data-pptx-type="shape"
              data-pptx-fill="${c.accentAlt}"
              data-pptx-alpha="0.78"
              data-pptx-radius="1.5"
              style="position:absolute;left:67px;top:18px;width:4px;height:10px;border-radius:1.5px;background:${c.accentAlt};opacity:0.78;z-index:801;"
            ></div>`
      }
      <div
        ${allowInlineKickerEdit ? 'data-edit-path="kicker"' : ''}
        data-pptx-type="text"
        data-pptx-role="kicker"
        data-pptx-align="left"
        data-pptx-valign="middle"
        data-pptx-shrinkable="true"
        style="position:absolute;left:80px;top:14px;width:520px;height:18px;display:block;font-size:11px;font-weight:700;letter-spacing:1.25px;color:${c.accent};line-height:18px;white-space:nowrap;overflow:hidden;z-index:801;"
      >${escapeHtml(chrome.kickerText)}</div>
      <div
        ${allowInlineKickerEdit ? 'data-edit-path="headerRight"' : ''}
        data-pptx-type="text"
        data-pptx-role="caption"
        data-pptx-align="right"
        data-pptx-valign="middle"
        data-pptx-shrinkable="true"
        style="position:absolute;left:646px;top:14px;width:580px;height:18px;display:block;font-size:11px;font-weight:500;color:${c.textMuted};line-height:18px;text-align:right;white-space:nowrap;overflow:hidden;z-index:801;"
      >${escapeHtml(chrome.deckTitleText)}</div>
      <div
        data-pptx-type="shape"
        data-pptx-fill="${c.border}"
        data-pptx-alpha="0.72"
        data-pptx-radius="0"
        style="position:absolute;left:54px;top:43px;width:1172px;height:1px;background:${c.border};opacity:0.72;z-index:801;"
      ></div>
      <div
        data-pptx-type="shape"
        data-pptx-fill="${c.accent}"
        data-pptx-alpha="0.95"
        data-pptx-radius="1"
        data-pptx-gradient-from="${c.gradientFrom}"
        data-pptx-gradient-to="${c.gradientTo}"
        data-pptx-gradient-angle="90"
        style="position:absolute;left:54px;top:42px;width:38px;height:2px;border-radius:1px;background:linear-gradient(90deg, ${c.gradientFrom}, ${c.gradientTo});z-index:802;"
      ></div>
    `
    : '';

  const footerHtml = chrome.showFooter
    ? `
      <!-- Consistent Master Bottom Footer (682..720px) -->
      <div
        data-pptx-type="shape"
        data-pptx-fill="${c.border}"
        data-pptx-alpha="0.65"
        data-pptx-radius="0"
        style="position:absolute;left:54px;top:682px;width:1172px;height:1px;background:${c.border};opacity:0.65;z-index:801;"
      ></div>
      <div
        ${allowInlineKickerEdit ? 'data-edit-path="brandName"' : ''}
        data-pptx-type="text"
        data-pptx-role="caption"
        data-pptx-align="left"
        data-pptx-valign="middle"
        data-pptx-shrinkable="true"
        style="position:absolute;left:54px;top:691px;width:420px;height:18px;display:block;font-size:11px;font-weight:500;color:${c.textMuted};line-height:18px;white-space:nowrap;overflow:hidden;z-index:801;"
      >${escapeHtml(chrome.brandText)}</div>
      ${
        chrome.showProgressBar
          ? `<div
              data-pptx-type="shape"
              data-pptx-fill="${c.border}"
              data-pptx-alpha="0.7"
              data-pptx-radius="2"
              style="position:absolute;left:540px;top:698px;width:200px;height:3px;border-radius:2px;background:${c.border};opacity:0.7;z-index:801;"
            ></div>
            <div
              data-pptx-type="shape"
              data-pptx-fill="${c.accent}"
              data-pptx-alpha="0.95"
              data-pptx-radius="2"
              data-pptx-gradient-from="${c.gradientFrom}"
              data-pptx-gradient-to="${c.gradientTo}"
              data-pptx-gradient-angle="90"
              style="position:absolute;left:540px;top:698px;width:${chrome.progressWidthPx}px;height:3px;border-radius:2px;background:linear-gradient(90deg, ${c.gradientFrom}, ${c.gradientTo});z-index:802;"
            ></div>`
          : ''
      }
      <div
        ${allowInlineKickerEdit ? 'data-edit-path="pageNumberLabel"' : ''}
        data-pptx-type="text"
        data-pptx-role="caption"
        data-pptx-align="right"
        data-pptx-valign="middle"
        style="position:absolute;left:1106px;top:691px;width:120px;height:18px;display:block;font-size:11px;font-weight:600;color:${c.textMuted};line-height:18px;text-align:right;white-space:nowrap;z-index:801;"
      >${escapeHtml(chrome.pageNumberText)}</div>
    `
    : '';

  return `${headerHtml}${footerHtml}`;
}

function renderInnerHeader(
  slide: SlideSpec,
  ds: DesignSystem,
  scale: number,
  hasMasterChrome: boolean,
): string {
  const { palette } = ds;
  const titleSize = Math.round(30 * scale);
  const subSize = Math.round(14 * scale);

  return `
    <div style="display:flex;flex-direction:column;gap:7px;margin-bottom:${hasMasterChrome ? '18px' : '22px'};flex-shrink:0;">
      ${
        !hasMasterChrome
          ? `<div style="display:flex;align-items:center;gap:12px;">
              <div
                data-pptx-type="shape"
                data-pptx-fill="${palette.accent}"
                data-pptx-alpha="1"
                data-pptx-radius="2"
                data-pptx-gradient-from="${palette.gradientFrom}"
                data-pptx-gradient-to="${palette.gradientTo}"
                data-pptx-gradient-angle="90"
                style="width:28px;height:4px;border-radius:2px;background:linear-gradient(90deg, ${palette.gradientFrom}, ${palette.gradientTo});flex-shrink:0;"
              ></div>
              ${
                slide.kicker
                  ? `<div
                      data-edit-path="kicker"
                      data-pptx-type="text"
                      data-pptx-role="kicker"
                      data-pptx-align="left"
                      data-pptx-valign="middle"
                      style="display:block;font-size:12px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:${palette.accent};line-height:1.35;"
                    >${escapeHtml(slide.kicker)}</div>`
                  : ''
              }
            </div>`
          : ''
      }
      <div
        data-edit-path="title"
        data-pptx-type="text"
        data-pptx-role="title"
        data-pptx-align="left"
        data-pptx-valign="top"
        data-pptx-shrinkable="true"
        style="display:block;width:100%;font-size:${titleSize}px;font-weight:800;color:${palette.textPrimary};line-height:1.24;letter-spacing:-0.4px;"
      >${formatTextHtml(slide.title)}</div>
      ${
        slide.subtitle
          ? `<div
              data-edit-path="subtitle"
              data-pptx-type="text"
              data-pptx-role="subtitle"
              data-pptx-align="left"
              data-pptx-valign="top"
              data-pptx-shrinkable="true"
              style="display:block;width:100%;font-size:${subSize}px;font-weight:400;color:${palette.textSecondary};line-height:1.48;"
            >${formatTextHtml(slide.subtitle)}</div>`
          : ''
      }
    </div>
  `;
}

function renderTakeawayBar(takeaway: string | undefined, ds: DesignSystem, scale: number): string {
  if (!takeaway) return '';
  const { palette } = ds;
  return `
    <div style="display:flex;align-items:center;gap:12px;padding:12px 4px 4px;border-top:1px solid ${palette.border};margin-top:14px;flex-shrink:0;position:relative;">
      <div
        data-pptx-type="shape"
        data-pptx-fill="${palette.border}"
        data-pptx-alpha="0.9"
        data-pptx-radius="0"
        style="position:absolute;top:0;left:0;right:0;height:1px;background:${palette.border};"
      ></div>
      <div
        data-pptx-type="shape"
        data-pptx-fill="${palette.accent}"
        data-pptx-alpha="1"
        data-pptx-radius="2"
        style="width:4px;height:18px;border-radius:2px;background:${palette.accent};flex-shrink:0;"
      ></div>
      <div
        data-edit-path="takeaway"
        data-pptx-type="text"
        data-pptx-role="body"
        data-pptx-align="left"
        data-pptx-valign="middle"
        data-pptx-shrinkable="true"
        style="display:block;width:100%;font-size:${Math.round(13.5 * scale)}px;font-weight:600;color:${palette.textPrimary};line-height:1.4;"
      >${formatTextHtml(takeaway)}</div>
    </div>
  `;
}

function renderBadgePill(
  text: string,
  bgColor: string,
  textColor: string,
  borderColor?: string,
  align: 'left' | 'center' = 'center',
  editPath?: string,
): string {
  return `
    <div
      data-pptx-type="shape"
      data-pptx-fill="${bgColor}"
      data-pptx-alpha="1"
      ${borderColor ? `data-pptx-border="${borderColor}" data-pptx-border-width="1"` : ''}
      data-pptx-radius="999"
      style="display:inline-flex;align-items:center;justify-content:center;padding:4px 12px;border-radius:999px;background:${bgColor};${borderColor ? `border:1px solid ${borderColor};` : ''}flex-shrink:0;width:fit-content;"
    >
      <div
        ${editPath ? `data-edit-path="${editPath}"` : ''}
        data-pptx-type="text"
        data-pptx-role="badge"
        data-pptx-align="${align}"
        data-pptx-valign="middle"
        style="display:block;font-size:11px;font-weight:700;color:${textColor};line-height:1.35;white-space:nowrap;"
      >${escapeHtml(text)}</div>
    </div>
  `;
}

function renderHeroCover(slide: SlideSpec, ds: DesignSystem, scale: number): string {
  const { palette, isDark } = ds;
  const bgUrl = resolveCoverBg(ds, slide);
  const items = (slide.items || []).slice(0, 3);
  const titleSize = Math.round(48 * scale);
  const subSize = Math.round(17 * scale);

  return `
    <img
      data-pptx-type="image"
      data-pptx-img-role="bg"
      data-pptx-fit="cover"
      src="${bgUrl}"
      alt=""
      style="position:absolute;inset:0;width:1280px;height:720px;object-fit:cover;display:block;z-index:0;"
    />
    <!-- Readability gradient scrim on left side -->
    <div
      data-pptx-type="shape"
      data-pptx-fill="${palette.bg}"
      data-pptx-alpha="${isDark ? '0.58' : '0.42'}"
      data-pptx-radius="0"
      style="position:absolute;top:0;left:0;width:960px;height:720px;background:linear-gradient(90deg, ${palette.bg}e6 0%, ${palette.bg}b0 56%, ${palette.bg}40 82%, transparent 100%);z-index:1;"
    ></div>

    <div style="position:relative;z-index:2;width:100%;height:100%;padding:52px 64px;display:flex;flex-direction:column;justify-content:space-between;">
      <!-- Top Brand / Kicker Row -->
      <div style="display:flex;align-items:center;justify-content:space-between;">
        <div style="display:flex;align-items:center;gap:12px;">
          ${
            ds.brandLogoDataUrl
              ? `<img
                  data-pptx-type="image"
                  data-pptx-img-role="logo"
                  data-pptx-fit="contain"
                  data-pptx-asset-ref="asset_brand_logo"
                  src="${ds.brandLogoDataUrl}"
                  alt=""
                  style="width:32px;height:32px;object-fit:contain;display:block;"
                />`
              : ''
          }
          ${
            slide.kicker || ds.brandName
              ? renderBadgePill(
                  slide.kicker || ds.brandName || 'STRATEGIC DECK',
                  palette.accentSoft,
                  palette.accent,
                  palette.accent,
                  'center',
                  slide.kicker ? 'kicker' : undefined,
                )
              : ''
          }
        </div>
        ${
          slide.takeaway
            ? `<div
                data-edit-path="takeaway"
                data-pptx-type="text"
                data-pptx-role="caption"
                data-pptx-align="right"
                data-pptx-valign="middle"
                style="display:block;font-size:13px;font-weight:600;color:${palette.textSecondary};line-height:1.35;"
              >${escapeHtml(slide.takeaway)}</div>`
            : ''
        }
      </div>

      <!-- Center Hero Typography (De-boxified open display) -->
      <div style="display:flex;flex-direction:column;gap:20px;max-width:800px;margin:auto 0;">
        <div
          data-edit-path="title"
          data-pptx-type="text"
          data-pptx-role="title"
          data-pptx-align="left"
          data-pptx-valign="top"
          data-pptx-shrinkable="true"
          style="display:block;width:100%;font-size:${titleSize}px;font-weight:800;color:${palette.textPrimary};line-height:1.18;letter-spacing:-0.8px;"
        >${formatTextHtml(slide.title)}</div>

        <div
          data-pptx-type="shape"
          data-pptx-fill="${palette.accent}"
          data-pptx-alpha="1"
          data-pptx-radius="3"
          data-pptx-gradient-from="${palette.accent}"
          data-pptx-gradient-to="${palette.accentAlt}"
          data-pptx-gradient-angle="90"
          style="width:92px;height:5px;border-radius:3px;background:linear-gradient(90deg, ${palette.accent}, ${palette.accentAlt});"
        ></div>

        ${
          slide.subtitle
            ? `<div
                data-edit-path="subtitle"
                data-pptx-type="text"
                data-pptx-role="subtitle"
                data-pptx-align="left"
                data-pptx-valign="top"
                data-pptx-shrinkable="true"
                style="display:block;width:100%;max-width:720px;font-size:${subSize}px;font-weight:400;color:${palette.textSecondary};line-height:1.6;"
              >${formatTextHtml(slide.subtitle)}</div>`
            : ''
        }
      </div>

      <!-- Bottom Editorial Hairline Strip (No heavy box grid) -->
      ${
        items.length > 0
          ? `<div style="display:grid;grid-template-columns:repeat(${items.length}, minmax(0, 1fr));gap:28px;max-width:880px;padding-top:18px;position:relative;">
              <div
                data-pptx-type="shape"
                data-pptx-fill="${palette.border}"
                data-pptx-alpha="0.85"
                data-pptx-radius="0"
                style="position:absolute;top:0;left:0;right:0;height:1px;background:${palette.border};"
              ></div>
              ${items
                .map(
                  (item, idx) => `
                <div style="display:flex;flex-direction:column;gap:5px;padding-left:14px;position:relative;">
                  <div
                    data-pptx-type="shape"
                    data-pptx-fill="${palette.accent}"
                    data-pptx-alpha="0.95"
                    data-pptx-radius="2"
                    style="position:absolute;left:0;top:3px;bottom:3px;width:3px;border-radius:2px;background:${palette.accent};"
                  ></div>
                  <div
                    data-edit-path="items.${idx}.tag"
                    data-pptx-type="text"
                    data-pptx-role="caption"
                    data-pptx-align="left"
                    data-pptx-valign="top"
                    style="display:block;width:100%;font-size:11px;font-weight:700;letter-spacing:0.8px;color:${palette.accent};line-height:1.3;"
                  >${escapeHtml(item.tag || item.value || `0${idx + 1}`)}</div>
                  <div
                    data-edit-path="items.${idx}.title"
                    data-pptx-type="text"
                    data-pptx-role="body"
                    data-pptx-align="left"
                    data-pptx-valign="top"
                    data-pptx-shrinkable="true"
                    style="display:block;width:100%;font-size:14.5px;font-weight:600;color:${palette.textPrimary};line-height:1.38;"
                  >${escapeHtml(item.title)}</div>
                  ${
                    item.description
                      ? `<div
                          data-edit-path="items.${idx}.description"
                          data-pptx-type="text"
                          data-pptx-role="caption"
                          data-pptx-align="left"
                          data-pptx-valign="top"
                          data-pptx-shrinkable="true"
                          style="display:block;width:100%;font-size:12px;font-weight:400;color:${palette.textSecondary};line-height:1.42;"
                        >${escapeHtml(item.description)}</div>`
                      : ''
                  }
                </div>
              `,
                )
                .join('')}
            </div>`
          : '<div></div>'
      }
    </div>
  `;
}

function renderSectionDivider(
  slide: SlideSpec,
  ds: DesignSystem,
  slideIndex: number,
  totalSlides: number,
  scale: number,
  hasMasterChrome: boolean,
): string {
  const { palette } = ds;
  const bgUrl = resolveCoverBg(ds, slide);
  const illUrl = resolveIllustration(ds, slide, slideIndex);
  const items = (slide.items || []).slice(0, 2);
  const chapterNum =
    slide.kicker?.match(/\d{1,2}/)?.[0]?.padStart(2, '0') ||
    String(slideIndex + 1).padStart(2, '0');

  return `
    <img
      data-pptx-type="image"
      data-pptx-img-role="bg"
      data-pptx-fit="cover"
      src="${bgUrl}"
      alt=""
      style="position:absolute;inset:0;width:1280px;height:720px;object-fit:cover;display:block;z-index:0;"
    />
    <div style="position:relative;z-index:2;width:100%;height:100%;padding:${hasMasterChrome ? resolveDeclarativeChromePadding(ds, 60, 52) : '48px 58px 32px'};display:flex;flex-direction:column;">
      <div style="flex:1;display:grid;grid-template-columns:1.25fr 0.75fr;gap:42px;align-items:center;min-height:0;">
        <div style="display:flex;flex-direction:column;gap:16px;">
          <div
            data-pptx-type="text"
            data-pptx-role="metric"
            data-pptx-align="left"
            data-pptx-valign="top"
            style="display:block;font-size:78px;font-weight:800;color:${palette.accent};line-height:1.15;letter-spacing:-2px;"
          >${chapterNum}</div>
          ${
            slide.kicker
              ? `<div
                  data-edit-path="kicker"
                  data-pptx-type="text"
                  data-pptx-role="kicker"
                  data-pptx-align="left"
                  data-pptx-valign="top"
                  style="display:block;font-size:13px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:${palette.accentAlt};line-height:1.35;"
                >${escapeHtml(slide.kicker)}</div>`
              : ''
          }
          <div
            data-edit-path="title"
            data-pptx-type="text"
            data-pptx-role="title"
            data-pptx-align="left"
            data-pptx-valign="top"
            data-pptx-shrinkable="true"
            style="display:block;width:100%;font-size:${Math.round(40 * scale)}px;font-weight:800;color:${palette.textPrimary};line-height:1.22;"
          >${formatTextHtml(slide.title)}</div>
          ${
            slide.subtitle
              ? `<div
                  data-edit-path="subtitle"
                  data-pptx-type="text"
                  data-pptx-role="subtitle"
                  data-pptx-align="left"
                  data-pptx-valign="top"
                  data-pptx-shrinkable="true"
                  style="display:block;width:100%;font-size:${Math.round(16 * scale)}px;color:${palette.textSecondary};line-height:1.55;"
                >${formatTextHtml(slide.subtitle)}</div>`
              : ''
          }
          ${
            items.length > 0
              ? `<div style="display:grid;grid-template-columns:repeat(${items.length}, minmax(0, 1fr));gap:20px;margin-top:12px;padding-top:16px;position:relative;">
                  <div
                    data-pptx-type="shape"
                    data-pptx-fill="${palette.border}"
                    data-pptx-alpha="0.85"
                    data-pptx-radius="0"
                    style="position:absolute;top:0;left:0;right:0;height:1px;background:${palette.border};"
                  ></div>
                  ${items
                    .map(
                      (it, idx) => `
                    <div style="display:flex;flex-direction:column;gap:4px;">
                      <div
                        data-edit-path="items.${idx}.title"
                        data-pptx-type="text"
                        data-pptx-role="body"
                        data-pptx-align="left"
                        data-pptx-valign="top"
                        style="display:block;font-size:15px;font-weight:700;color:${palette.textPrimary};line-height:1.35;"
                      >${escapeHtml(it.title)}</div>
                      ${
                        it.description
                          ? `<div
                              data-edit-path="items.${idx}.description"
                              data-pptx-type="text"
                              data-pptx-role="caption"
                              data-pptx-align="left"
                              data-pptx-valign="top"
                              data-pptx-shrinkable="true"
                              style="display:block;font-size:12.5px;color:${palette.textSecondary};line-height:1.45;"
                            >${escapeHtml(it.description)}</div>`
                          : ''
                      }
                    </div>
                  `,
                    )
                    .join('')}
                </div>`
              : ''
          }
        </div>
        <div
          data-pptx-type="shape"
          data-pptx-fill="${palette.surface}"
          data-pptx-alpha="0.55"
          data-pptx-radius="20"
          style="height:${hasMasterChrome ? '460px' : '490px'};border-radius:20px;background:${palette.surface};overflow:hidden;position:relative;"
        >
          <img
            data-pptx-type="image"
            data-pptx-img-role="illustration"
            data-pptx-fit="cover"
            data-pptx-radius="20"
            src="${illUrl}"
            alt=""
            style="width:100%;height:100%;object-fit:cover;display:block;border-radius:20px;"
          />
        </div>
      </div>
    </div>
  `;
}

function renderAgendaRoadmap(slide: SlideSpec, ds: DesignSystem, scale: number): string {
  const { palette } = ds;
  const items = (slide.items || []).slice(0, 6);
  const cols = items.length <= 3 ? items.length || 3 : items.length === 4 ? 2 : 3;

  return `
    <div style="flex:1;display:grid;grid-template-columns:repeat(${cols}, minmax(0, 1fr));gap:28px 34px;align-content:center;min-height:0;padding:8px 0;">
      ${items
        .map((item, idx) => {
          const num = String(idx + 1).padStart(2, '0');
          const isHighlight = Boolean(item.highlight || idx === 0);
          return `
            <div style="display:flex;flex-direction:column;gap:12px;padding-top:18px;position:relative;min-height:0;">
              <div
                data-pptx-type="shape"
                data-pptx-fill="${isHighlight ? palette.accent : palette.border}"
                data-pptx-alpha="1"
                data-pptx-radius="1"
                style="position:absolute;top:0;left:0;right:0;height:${isHighlight ? '2px' : '1px'};background:${isHighlight ? palette.accent : palette.border};"
              ></div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
                <div
                  data-pptx-type="text"
                  data-pptx-role="metric"
                  data-pptx-align="left"
                  data-pptx-valign="middle"
                  style="display:block;font-size:38px;font-weight:800;color:${isHighlight ? palette.accent : palette.accentAlt};line-height:1.2;letter-spacing:-1px;"
                >${num}</div>
                ${
                  item.tag
                    ? renderBadgePill(
                        item.tag,
                        palette.accentSoft,
                        palette.accent,
                        undefined,
                        'center',
                        `items.${idx}.tag`,
                      )
                    : ''
                }
              </div>
              <div
                data-edit-path="items.${idx}.title"
                data-pptx-type="text"
                data-pptx-role="body"
                data-pptx-align="left"
                data-pptx-valign="top"
                data-pptx-shrinkable="true"
                style="display:block;width:100%;font-size:${Math.round(20 * scale)}px;font-weight:700;color:${palette.textPrimary};line-height:1.35;"
              >${escapeHtml(item.title)}</div>
              ${
                item.description
                  ? `<div
                      data-edit-path="items.${idx}.description"
                      data-pptx-type="text"
                      data-pptx-role="caption"
                      data-pptx-align="left"
                      data-pptx-valign="top"
                      data-pptx-shrinkable="true"
                      style="display:block;width:100%;font-size:${Math.round(13.5 * scale)}px;color:${palette.textSecondary};line-height:1.58;"
                    >${formatTextHtml(item.description)}</div>`
                  : ''
              }
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderBentoCard(
  item: SlideItem,
  ds: DesignSystem,
  scale: number,
  gridAreaStyle: string,
  idx: number,
): string {
  const { palette } = ds;
  const isHero = Boolean(item.highlight || idx === 0);
  const bullets = (item.bullets || []).slice(0, 3);

  return `
    <div
      data-pptx-type="shape"
      data-pptx-fill="${isHero ? palette.surfaceAlt : palette.surface}"
      data-pptx-alpha="0.93"
      data-pptx-border="${isHero ? palette.accent : palette.border}"
      data-pptx-border-width="${isHero ? '1.5' : '0.75'}"
      data-pptx-radius="16"
      style="${gridAreaStyle};padding:22px 24px;border-radius:16px;background:${isHero ? palette.surfaceAlt : palette.surface};border:${isHero ? '1.5px' : '1px'} solid ${isHero ? palette.accent : palette.border};display:flex;flex-direction:column;gap:10px;min-height:0;overflow:hidden;"
    >
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-shrink:0;">
        ${
          item.tag
            ? renderBadgePill(
                item.tag,
                isHero ? palette.accent : palette.accentSoft,
                isHero ? (ds.isDark ? '#0B0D12' : '#FFFFFF') : palette.accent,
                undefined,
                'center',
                `items.${idx}.tag`,
              )
            : `<div
                data-pptx-type="text"
                data-pptx-role="caption"
                data-pptx-align="left"
                data-pptx-valign="middle"
                style="display:block;font-size:12px;font-weight:700;color:${palette.accent};line-height:1.3;"
              >0${idx + 1}</div>`
        }
        ${
          item.value
            ? `<div
                data-edit-path="items.${idx}.value"
                data-pptx-type="text"
                data-pptx-role="metric"
                data-pptx-align="right"
                data-pptx-valign="middle"
                style="display:block;font-size:22px;font-weight:800;color:${palette.accent};line-height:1.2;"
              >${escapeHtml(item.value)}${escapeHtml(item.unit || '')}</div>`
            : ''
        }
      </div>

      <div
        data-edit-path="items.${idx}.title"
        data-pptx-type="text"
        data-pptx-role="body"
        data-pptx-align="left"
        data-pptx-valign="top"
        data-pptx-shrinkable="true"
        style="display:block;width:100%;font-size:${Math.round((isHero ? 20 : 17) * scale)}px;font-weight:700;color:${palette.textPrimary};line-height:1.32;"
      >${escapeHtml(item.title)}</div>

      ${
        item.description
          ? `<div
              data-edit-path="items.${idx}.description"
              data-pptx-type="text"
              data-pptx-role="body"
              data-pptx-align="left"
              data-pptx-valign="top"
              data-pptx-shrinkable="true"
              style="display:block;width:100%;font-size:${Math.round(13.5 * scale)}px;color:${palette.textSecondary};line-height:1.52;"
            >${formatTextHtml(item.description)}</div>`
          : ''
      }

      ${
        bullets.length > 0
          ? `<div style="display:flex;flex-direction:column;gap:6px;margin-top:auto;padding-top:4px;">
              ${bullets
                .map(
                  (b, bIdx) => `
                <div style="display:flex;align-items:flex-start;gap:8px;">
                  <div
                    data-pptx-type="shape"
                    data-pptx-fill="${palette.accent}"
                    data-pptx-alpha="0.9"
                    data-pptx-radius="3"
                    style="width:6px;height:6px;border-radius:3px;background:${palette.accent};margin-top:6px;flex-shrink:0;"
                  ></div>
                  <div
                    data-edit-path="items.${idx}.bullets.${bIdx}"
                    data-pptx-type="text"
                    data-pptx-role="caption"
                    data-pptx-align="left"
                    data-pptx-valign="top"
                    data-pptx-shrinkable="true"
                    style="display:block;width:100%;font-size:${Math.round(12.5 * scale)}px;color:${palette.textSecondary};line-height:1.42;"
                  >${escapeHtml(b)}</div>
                </div>
              `,
                )
                .join('')}
            </div>`
          : ''
      }
    </div>
  `;
}

function renderBentoGrid(slide: SlideSpec, ds: DesignSystem, scale: number): string {
  const items = (slide.items || []).slice(0, 6);
  const n = items.length;

  if (n <= 2) {
    return `<div style="flex:1;display:grid;grid-template-columns:repeat(${n || 1}, minmax(0, 1fr));gap:18px;min-height:0;">
      ${items.map((it, idx) => renderBentoCard(it, ds, scale, '', idx)).join('')}
    </div>`;
  }
  if (n === 3) {
    return `<div style="flex:1;display:grid;grid-template-columns:1.15fr 1fr;grid-template-rows:1fr 1fr;gap:18px;min-height:0;">
      ${renderBentoCard(items[0], ds, scale, 'grid-row:1 / span 2;', 0)}
      ${renderBentoCard(items[1], ds, scale, '', 1)}
      ${renderBentoCard(items[2], ds, scale, '', 2)}
    </div>`;
  }
  if (n === 4) {
    return `<div style="flex:1;display:grid;grid-template-columns:repeat(12, minmax(0, 1fr));grid-template-rows:1fr 1fr;gap:16px;min-height:0;">
      ${renderBentoCard(items[0], ds, scale, 'grid-column:span 7;', 0)}
      ${renderBentoCard(items[1], ds, scale, 'grid-column:span 5;', 1)}
      ${renderBentoCard(items[2], ds, scale, 'grid-column:span 5;', 2)}
      ${renderBentoCard(items[3], ds, scale, 'grid-column:span 7;', 3)}
    </div>`;
  }
  return `<div style="flex:1;display:grid;grid-template-columns:repeat(3, minmax(0, 1fr));grid-template-rows:1fr 1fr;gap:16px;min-height:0;">
    ${items
      .map((it, idx) =>
        renderBentoCard(it, ds, scale, idx === 0 && n === 5 ? 'grid-column:span 2;' : '', idx),
      )
      .join('')}
  </div>`;
}

function renderSplitEditorial(
  slide: SlideSpec,
  ds: DesignSystem,
  slideIndex: number,
  scale: number,
): string {
  const { palette } = ds;
  const items = (slide.items || []).slice(0, 4);
  const illUrl = resolveIllustration(ds, slide, slideIndex);
  const imageLeft = slide.visual?.placement === 'left';

  // De-boxified editorial text column with hairline dividers & accent bar
  const textCol = `
    <div style="display:flex;flex-direction:column;justify-content:center;gap:20px;min-height:0;padding:8px 0;">
      ${items
        .map(
          (item, idx) => `
        <div style="display:flex;align-items:flex-start;gap:16px;padding-bottom:${idx < items.length - 1 ? '18px' : '0'};position:relative;">
          ${
            idx < items.length - 1
              ? `<div
                  data-pptx-type="shape"
                  data-pptx-fill="${palette.border}"
                  data-pptx-alpha="0.7"
                  data-pptx-radius="0"
                  style="position:absolute;left:0;right:0;bottom:0;height:1px;background:${palette.border};"
                ></div>`
              : ''
          }
          <div
            data-pptx-type="shape"
            data-pptx-fill="${idx === 0 ? palette.accent : palette.accentSoft}"
            data-pptx-alpha="1"
            data-pptx-radius="9"
            style="width:32px;height:32px;border-radius:9px;background:${idx === 0 ? palette.accent : palette.accentSoft};display:flex;align-items:center;justify-content:center;flex-shrink:0;margin-top:2px;"
          >
            <div
              data-pptx-type="text"
              data-pptx-role="badge"
              data-pptx-align="center"
              data-pptx-valign="middle"
              style="display:block;font-size:12px;font-weight:800;color:${idx === 0 ? (ds.isDark ? '#0B0D12' : '#FFFFFF') : palette.accent};line-height:1.2;"
            >0${idx + 1}</div>
          </div>
          <div style="display:flex;flex-direction:column;gap:5px;flex:1;min-width:0;">
            <div
              data-edit-path="items.${idx}.title"
              data-pptx-type="text"
              data-pptx-role="body"
              data-pptx-align="left"
              data-pptx-valign="top"
              data-pptx-shrinkable="true"
              style="display:block;width:100%;font-size:${Math.round(17 * scale)}px;font-weight:700;color:${palette.textPrimary};line-height:1.35;"
            >${escapeHtml(item.title)}</div>
            ${
              item.description
                ? `<div
                    data-edit-path="items.${idx}.description"
                    data-pptx-type="text"
                    data-pptx-role="caption"
                    data-pptx-align="left"
                    data-pptx-valign="top"
                    data-pptx-shrinkable="true"
                    style="display:block;width:100%;font-size:${Math.round(13.5 * scale)}px;color:${palette.textSecondary};line-height:1.52;"
                  >${formatTextHtml(item.description)}</div>`
                : ''
            }
          </div>
        </div>
      `,
        )
        .join('')}
    </div>
  `;

  const visualCol = `
    <div
      data-pptx-type="shape"
      data-pptx-fill="${palette.surfaceAlt}"
      data-pptx-alpha="0.7"
      data-pptx-radius="18"
      style="border-radius:18px;background:${palette.surfaceAlt};overflow:hidden;position:relative;display:flex;flex-direction:column;min-height:0;"
    >
      <img
        data-pptx-type="image"
        data-pptx-img-role="illustration"
        data-pptx-fit="cover"
        data-pptx-radius="18"
        src="${illUrl}"
        alt=""
        style="width:100%;height:100%;object-fit:cover;display:block;border-radius:18px;"
      />
    </div>
  `;

  return `
    <div style="flex:1;display:grid;grid-template-columns:${imageLeft ? '0.9fr 1.1fr' : '1.1fr 0.9fr'};gap:34px;min-height:0;">
      ${imageLeft ? `${visualCol}${textCol}` : `${textCol}${visualCol}`}
    </div>
  `;
}

function renderBigMetrics(slide: SlideSpec, ds: DesignSystem, scale: number): string {
  const { palette } = ds;
  const items = (slide.items || []).slice(0, 4);

  // De-boxified editorial KPI columns separated by crisp vertical hairlines
  return `
    <div style="flex:1;display:grid;grid-template-columns:repeat(${items.length || 3}, minmax(0, 1fr));gap:0;min-height:0;align-items:stretch;">
      ${items
        .map((item, idx) => {
          const isHighlight = Boolean(item.highlight || idx === 0);
          return `
            <div style="padding:26px ${idx === items.length - 1 ? '8px' : '28px'} 22px ${idx === 0 ? '4px' : '28px'};display:flex;flex-direction:column;justify-content:space-between;gap:16px;min-height:0;position:relative;">
              ${
                idx > 0
                  ? `<div
                      data-pptx-type="shape"
                      data-pptx-fill="${palette.border}"
                      data-pptx-alpha="0.9"
                      data-pptx-radius="0"
                      style="position:absolute;left:0;top:18px;bottom:18px;width:1px;background:${palette.border};"
                    ></div>`
                  : ''
              }
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                ${renderBadgePill(
                  item.tag || `KPI 0${idx + 1}`,
                  isHighlight ? palette.accent : palette.accentSoft,
                  isHighlight ? (ds.isDark ? '#0B0D12' : '#FFFFFF') : palette.accent,
                  undefined,
                  'center',
                  `items.${idx}.tag`,
                )}
                ${
                  item.delta
                    ? `<div
                        data-edit-path="items.${idx}.delta"
                        data-pptx-type="text"
                        data-pptx-role="badge"
                        data-pptx-align="right"
                        data-pptx-valign="middle"
                        style="display:block;font-size:12px;font-weight:700;color:${palette.accentAlt};line-height:1.3;"
                      >${escapeHtml(item.delta)}</div>`
                    : ''
                }
              </div>

              <div style="display:flex;align-items:baseline;gap:6px;margin:12px 0;">
                <div
                  data-edit-path="items.${idx}.value"
                  data-pptx-type="text"
                  data-pptx-role="metric"
                  data-pptx-align="left"
                  data-pptx-valign="bottom"
                  data-pptx-shrinkable="true"
                  style="display:block;font-size:${Math.round((items.length === 4 ? 46 : 56) * scale)}px;font-weight:800;color:${isHighlight ? palette.accent : palette.textPrimary};line-height:1.22;letter-spacing:-1.5px;"
                >${escapeHtml(item.value || '99%')}${item.unit ? `<span style="font-size:22px;font-weight:600;margin-left:3px;">${escapeHtml(item.unit)}</span>` : ''}</div>
              </div>

              <div style="display:flex;flex-direction:column;gap:8px;">
                <div
                  data-pptx-type="shape"
                  data-pptx-fill="${isHighlight ? palette.accent : palette.border}"
                  data-pptx-alpha="1"
                  data-pptx-radius="1"
                  style="width:42px;height:3px;border-radius:1px;background:${isHighlight ? palette.accent : palette.border};margin-bottom:4px;"
                ></div>
                <div
                  data-edit-path="items.${idx}.title"
                  data-pptx-type="text"
                  data-pptx-role="body"
                  data-pptx-align="left"
                  data-pptx-valign="top"
                  data-pptx-shrinkable="true"
                  style="display:block;width:100%;font-size:${Math.round(17 * scale)}px;font-weight:700;color:${palette.textPrimary};line-height:1.35;"
                >${escapeHtml(item.title)}</div>
                ${
                  item.description
                    ? `<div
                        data-edit-path="items.${idx}.description"
                        data-pptx-type="text"
                        data-pptx-role="caption"
                        data-pptx-align="left"
                        data-pptx-valign="top"
                        data-pptx-shrinkable="true"
                        style="display:block;width:100%;font-size:${Math.round(13.5 * scale)}px;color:${palette.textSecondary};line-height:1.52;"
                      >${formatTextHtml(item.description)}</div>`
                    : ''
                }
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderDataChart(slide: SlideSpec, ds: DesignSystem, scale: number): string {
  const { palette } = ds;
  const items = (slide.items || []).slice(0, 6);
  const itemCount = items.length;
  const rowGap = itemCount >= 5 ? 6 : itemCount === 4 ? 10 : 14;
  const padTop = itemCount >= 5 ? 6 : itemCount === 4 ? 8 : 12;
  const padBottom = itemCount >= 5 ? 6 : itemCount === 4 ? 10 : 14;
  const innerGap = itemCount >= 5 ? 3 : itemCount === 4 ? 4 : 6;
  const titleFs = Math.round((itemCount >= 5 ? 14 : itemCount === 4 ? 15 : 15.5) * scale);
  const valFs = itemCount >= 5 ? 16 : itemCount === 4 ? 18 : 20;
  const descFs = Math.round((itemCount >= 5 ? 12 : itemCount === 4 ? 12.5 : 13) * scale);
  const descLh = itemCount >= 5 ? 1.38 : itemCount === 4 ? 1.44 : 1.5;
  const chart = slide.chart || {
    type: 'bar',
    title: '核心业务增长对比',
    labels: ['Q1', 'Q2', 'Q3', 'Q4'],
    series: [{ name: '年度指标', values: [35, 58, 84, 126] }],
    unit: '',
  };

  return `
    <div style="flex:1;display:grid;grid-template-columns:0.38fr 0.62fr;gap:26px;min-height:0;">
      <!-- Left Insights Column (Clean borderless editorial rows) -->
      <div style="display:flex;flex-direction:column;justify-content:center;gap:${rowGap}px;min-height:0;">
        ${items
          .map(
            (item, idx) => `
          <div style="padding:${padTop}px 0 ${padBottom}px 14px;position:relative;display:flex;flex-direction:column;gap:${innerGap}px;">
            <div
              data-pptx-type="shape"
              data-pptx-fill="${idx === 0 ? palette.accent : palette.border}"
              data-pptx-alpha="1"
              data-pptx-radius="2"
              style="position:absolute;left:0;top:${padTop}px;bottom:${padBottom}px;width:3px;border-radius:2px;background:${idx === 0 ? palette.accent : palette.border};"
            ></div>
            <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;">
              <div
                data-edit-path="items.${idx}.title"
                data-pptx-type="text"
                data-pptx-role="body"
                data-pptx-align="left"
                data-pptx-valign="top"
                data-pptx-shrinkable="true"
                style="display:block;font-size:${titleFs}px;font-weight:700;color:${palette.textPrimary};line-height:1.3;"
              >${escapeHtml(item.title)}</div>
              ${
                item.value
                  ? `<div
                      data-edit-path="items.${idx}.value"
                      data-pptx-type="text"
                      data-pptx-role="metric"
                      data-pptx-align="right"
                      data-pptx-valign="middle"
                      style="display:block;flex-shrink:0;white-space:nowrap;font-size:${valFs}px;font-weight:800;color:${palette.accent};line-height:1.2;"
                    >${escapeHtml(item.value)}${escapeHtml(item.unit || '')}</div>`
                  : ''
              }
            </div>
            ${
              item.description
                ? `<div
                    data-edit-path="items.${idx}.description"
                    data-pptx-type="text"
                    data-pptx-role="caption"
                    data-pptx-align="left"
                    data-pptx-valign="top"
                    data-pptx-shrinkable="true"
                    style="display:block;width:100%;font-size:${descFs}px;color:${palette.textSecondary};line-height:${descLh};"
                  >${formatTextHtml(item.description)}</div>`
                : ''
            }
          </div>
        `,
          )
          .join('')}
      </div>

      <!-- Right Native Chart Container -->
      ${(() => {
        const useGlassSkin = Boolean(
          ds.masterStyleAnchorUrl ||
            ds.masterContentAnchorUrl ||
            ds.masterTemplate ||
            slide.generationMode === 'visual-decompile' ||
            slide.generationMode === 'storyboard-grid',
        );
        const glassStops = ds.isDark
          ? [
              { pos: 0, colorHex: palette.surfaceAlt, alpha: 0.72 },
              { pos: 100, colorHex: palette.bg, alpha: 0.56 },
            ]
          : [
              { pos: 0, colorHex: '#FFFFFF', alpha: 0.88 },
              { pos: 100, colorHex: palette.surfaceAlt, alpha: 0.76 },
            ];
        const glassBorderStops = ds.isDark
          ? [
              { pos: 0, colorHex: palette.accent, alpha: 0.62 },
              { pos: 55, colorHex: palette.border, alpha: 0.36 },
              { pos: 100, colorHex: palette.border, alpha: 0.16 },
            ]
          : [
              { pos: 0, colorHex: palette.accent, alpha: 0.45 },
              { pos: 100, colorHex: palette.border, alpha: 0.28 },
            ];
        const cardStyle = useGlassSkin
          ? `padding:20px 22px;border-radius:16px;background:${buildGradientStopsCss(glassStops, 135)};border:1px solid ${hexToRgba(palette.accent, ds.isDark ? 0.38 : 0.25)};box-shadow:0 12px 32px ${hexToRgba('#000000', ds.isDark ? 0.34 : 0.08)};backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);display:flex;flex-direction:column;gap:10px;min-height:0;`
          : `padding:20px 22px;border-radius:16px;background:${palette.surface};border:1px solid ${palette.border};display:flex;flex-direction:column;gap:10px;min-height:0;`;
        return `<div
        data-pptx-type="shape"
        data-pptx-fill="${palette.surface}"
        data-pptx-alpha="${useGlassSkin ? '0.84' : '0.95'}"
        data-pptx-border="${useGlassSkin ? palette.accent : palette.border}"
        data-pptx-border-width="${useGlassSkin ? '1' : '0.75'}"
        data-pptx-radius="16"
        ${useGlassSkin ? `data-pptx-gradient-angle="135" data-pptx-gradient-stops="${escapeHtml(JSON.stringify(glassStops))}" data-pptx-border-gradient-angle="135" data-pptx-border-gradient-stops="${escapeHtml(JSON.stringify(glassBorderStops))}"` : ''}
        style="${cardStyle}"
      >`;
      })()}
        <div style="display:flex;align-items:center;justify-content:space-between;flex-shrink:0;">
          <div
            data-edit-path="chart.title"
            data-pptx-type="text"
            data-pptx-role="body"
            data-pptx-align="left"
            data-pptx-valign="middle"
            style="display:block;font-size:16px;font-weight:700;color:${palette.textPrimary};line-height:1.3;"
          >${escapeHtml(chart.title || '数据趋势图')}</div>
          ${
            chart.unit
              ? renderBadgePill(`单位: ${chart.unit}`, palette.accentSoft, palette.accent)
              : ''
          }
        </div>
        <div
          data-pptx-type="chart"
          data-pptx-skip-children="true"
          data-edit-trigger="chart"
          data-edit-hint="点击编辑图表数据"
          style="position:relative;flex:1;width:100%;min-height:0;display:flex;align-items:center;justify-content:center;"
        >
          ${renderSvgChartPreview(chart, ds, 680, 390)}
        </div>
      </div>
    </div>
  `;
}

function renderTimelineFlow(slide: SlideSpec, ds: DesignSystem, scale: number): string {
  const { palette } = ds;
  const items = (slide.items || []).slice(0, 5);

  return `
    <div style="flex:1;display:flex;flex-direction:column;justify-content:center;gap:18px;min-height:0;position:relative;">
      <div style="display:grid;grid-template-columns:repeat(${items.length || 4}, minmax(0, 1fr));gap:18px;align-items:center;position:relative;flex-shrink:0;">
        ${items
          .map((item, idx) => {
            const label = item.tag || item.value || `Phase 0${idx + 1}`;
            return `
              <div style="display:flex;align-items:center;gap:10px;">
                ${renderBadgePill(
                  label,
                  idx === 0 || item.highlight ? palette.accent : palette.accentSoft,
                  idx === 0 || item.highlight
                    ? ds.isDark
                      ? '#0B0D12'
                      : '#FFFFFF'
                    : palette.accent,
                  undefined,
                  'center',
                  `items.${idx}.tag`,
                )}
                ${
                  idx < items.length - 1
                    ? `<div
                        data-pptx-type="shape"
                        data-pptx-fill="${palette.border}"
                        data-pptx-alpha="1"
                        data-pptx-radius="2"
                        style="flex:1;height:2px;background:${palette.border};"
                      ></div>`
                    : ''
                }
              </div>
            `;
          })
          .join('')}
      </div>

      <div style="flex:1;display:grid;grid-template-columns:repeat(${items.length || 4}, minmax(0, 1fr));gap:18px;min-height:0;">
        ${items
          .map((item, idx) => {
            const isHero = Boolean(item.highlight || idx === 0);
            const bullets = (item.bullets || []).slice(0, 3);
            return `
              <div
                data-pptx-type="shape"
                data-pptx-fill="${isHero ? palette.surfaceAlt : palette.surface}"
                data-pptx-alpha="0.88"
                data-pptx-border="${isHero ? palette.accent : palette.border}"
                data-pptx-border-width="${isHero ? '1.5' : '0.75'}"
                data-pptx-radius="14"
                style="padding:20px;border-radius:14px;background:${isHero ? palette.surfaceAlt : palette.surface};border:${isHero ? '1.5px' : '1px'} solid ${isHero ? palette.accent : palette.border};display:flex;flex-direction:column;gap:10px;min-height:0;"
              >
                <div
                  data-edit-path="items.${idx}.title"
                  data-pptx-type="text"
                  data-pptx-role="body"
                  data-pptx-align="left"
                  data-pptx-valign="top"
                  data-pptx-shrinkable="true"
                  style="display:block;width:100%;font-size:${Math.round(17 * scale)}px;font-weight:700;color:${palette.textPrimary};line-height:1.35;"
                >${escapeHtml(item.title)}</div>
                ${
                  item.description
                    ? `<div
                        data-edit-path="items.${idx}.description"
                        data-pptx-type="text"
                        data-pptx-role="caption"
                        data-pptx-align="left"
                        data-pptx-valign="top"
                        data-pptx-shrinkable="true"
                        style="display:block;width:100%;font-size:${Math.round(13 * scale)}px;color:${palette.textSecondary};line-height:1.5;"
                      >${formatTextHtml(item.description)}</div>`
                    : ''
                }
                ${
                  bullets.length > 0
                    ? `<div
                        data-pptx-type="shape"
                        data-pptx-fill="${palette.border}"
                        data-pptx-alpha="0.7"
                        data-pptx-radius="0"
                        style="width:100%;height:1px;background:${palette.border};margin:8px 0 4px;flex-shrink:0;"
                      ></div>
                      <div style="display:flex;flex-direction:column;gap:10px;padding-top:4px;">
                        ${bullets
                          .map(
                            (b, bIdx) => `
                          <div style="display:flex;align-items:flex-start;gap:8px;">
                            <div
                              data-pptx-type="shape"
                              data-pptx-fill="${palette.accent}"
                              data-pptx-alpha="1"
                              data-pptx-radius="3"
                              style="width:6px;height:6px;border-radius:3px;background:${palette.accent};margin-top:6px;flex-shrink:0;"
                            ></div>
                            <div
                              data-edit-path="items.${idx}.bullets.${bIdx}"
                              data-pptx-type="text"
                              data-pptx-role="caption"
                              data-pptx-align="left"
                              data-pptx-valign="top"
                              data-pptx-shrinkable="true"
                              style="display:block;width:100%;font-size:${Math.round(12.5 * scale)}px;color:${palette.textSecondary};line-height:1.45;"
                            >${escapeHtml(b)}</div>
                          </div>
                        `,
                          )
                          .join('')}
                      </div>`
                    : ''
                }
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

function srgbRelLumCss(hex: string): number | null {
  const c = hex.replace(/^#/, '').trim();
  const full =
    c.length === 3 && /^[0-9a-f]{3}$/i.test(c)
      ? c
          .split('')
          .map((ch) => ch + ch)
          .join('')
      : /^[0-9a-f]{6}$/i.test(c)
        ? c
        : '';
  if (!full) return null;
  const toLinear = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const r = toLinear(parseInt(full.slice(0, 2), 16));
  const g = toLinear(parseInt(full.slice(2, 4), 16));
  const b = toLinear(parseInt(full.slice(4, 6), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function wcagContrastCss(hexA: string, hexB: string): number {
  const lA = srgbRelLumCss(hexA);
  const lB = srgbRelLumCss(hexB);
  if (lA === null || lB === null) return 1;
  const hi = Math.max(lA, lB);
  const lo = Math.min(lA, lB);
  return (hi + 0.05) / (lo + 0.05);
}

function ensureContrastCss(pref: string, bg: string, isHeader = false): string {
  const cPref = wcagContrastCss(pref, bg);
  const cWhite = wcagContrastCss('#FFFFFF', bg);
  const cDark = wcagContrastCss('#111827', bg);
  // On dark/saturated table headers (e.g. #CB3625 crimson, #2563EB royal blue),
  // strongly prefer #FFFFFF whenever white outperforms dark ink (eliminating black-on-red).
  if (isHeader && cWhite > cDark && cWhite >= 3.0) {
    const pLum = srgbRelLumCss(pref);
    if (pLum !== null && pLum >= 0.5 && cPref >= 4.5) return pref;
    return '#FFFFFF';
  }
  if (cPref >= 4.5) return pref;
  return cWhite >= cDark ? '#FFFFFF' : '#111827';
}

function renderComparisonMatrix(slide: SlideSpec, ds: DesignSystem, scale: number): string {
  const { palette } = ds;
  const table = slide.table || {
    headers: ['核心维度', '传统方案', 'SlideCraft AI（本方案）'],
    rows: [
      ['视觉品质', '死板矩形色块堆砌', '设计系统 + 光影质感分层'],
      ['可编辑性', '生图不可改 / 导出变形', '100% WPS 原生文本框/图表'],
      ['排版稳定性', '极易溢出重叠', 'Chromium 实测自动防溢出'],
    ],
    highlightCol: 2,
  };

  const useGlassSkin = Boolean(
    ds.masterStyleAnchorUrl ||
      ds.masterContentAnchorUrl ||
      ds.masterTemplate ||
      slide.generationMode === 'visual-decompile' ||
      slide.generationMode === 'storyboard-grid',
  );
  const glassStops = ds.isDark
    ? [
        { pos: 0, colorHex: palette.surfaceAlt, alpha: 0.72 },
        { pos: 100, colorHex: palette.bg, alpha: 0.56 },
      ]
    : [
        { pos: 0, colorHex: '#FFFFFF', alpha: 0.9 },
        { pos: 100, colorHex: palette.surfaceAlt, alpha: 0.78 },
      ];
  const glassBorderStops = ds.isDark
    ? [
        { pos: 0, colorHex: palette.accent, alpha: 0.6 },
        { pos: 55, colorHex: palette.border, alpha: 0.34 },
        { pos: 100, colorHex: palette.border, alpha: 0.16 },
      ]
    : [
        { pos: 0, colorHex: palette.accent, alpha: 0.42 },
        { pos: 100, colorHex: palette.border, alpha: 0.25 },
      ];

  return `
    <div
      data-pptx-type="shape"
      data-pptx-fill="${palette.surface}"
      data-pptx-alpha="${useGlassSkin ? '0.86' : '0.96'}"
      data-pptx-border="${useGlassSkin ? palette.accent : palette.border}"
      data-pptx-border-width="${useGlassSkin ? '1' : '0.75'}"
      data-pptx-radius="16"
      ${useGlassSkin ? `data-pptx-gradient-angle="135" data-pptx-gradient-stops="${escapeHtml(JSON.stringify(glassStops))}" data-pptx-border-gradient-angle="135" data-pptx-border-gradient-stops="${escapeHtml(JSON.stringify(glassBorderStops))}"` : ''}
      style="flex:1;padding:18px 20px;border-radius:16px;background:${useGlassSkin ? buildGradientStopsCss(glassStops, 135) : palette.surface};border:1px solid ${useGlassSkin ? hexToRgba(palette.accent, ds.isDark ? 0.36 : 0.25) : palette.border};${useGlassSkin ? `box-shadow:0 12px 32px ${hexToRgba('#000000', ds.isDark ? 0.32 : 0.08)};backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);` : ''}display:flex;flex-direction:column;min-height:0;"
    >
      <div
        data-pptx-type="table"
        data-pptx-skip-children="true"
        data-edit-trigger="table"
        data-edit-hint="点击编辑表格数据"
        style="position:relative;flex:1;width:100%;min-height:0;display:flex;flex-direction:column;"
      >
        <table style="width:100%;height:100%;border-collapse:collapse;font-size:${Math.round((table.rows.length > 5 ? 14.5 : 15) * scale)}px;table-layout:fixed;">
          <thead>
            <tr>
              ${table.headers
                .map((h, cIdx) => {
                  const isHi = table.highlightCol === cIdx;
                  const thFs = Math.round((table.rows.length > 5 ? 16 : 17) * scale);
                  const thBg = isHi ? palette.accent : palette.surfaceAlt;
                  const thFg = ensureContrastCss(
                    isHi ? (ds.isDark ? '#0B0D12' : '#FFFFFF') : palette.textPrimary,
                    thBg,
                    true,
                  );
                  return `<th style="padding:14px 16px;text-align:${cIdx === 0 ? 'left' : 'center'};background:${thBg};color:${thFg};font-size:${thFs}px;font-weight:700;border-bottom:2px solid ${palette.border};">${escapeHtml(h)}</th>`;
                })
                .join('')}
            </tr>
          </thead>
          <tbody>
            ${table.rows
              .map(
                (row, rIdx) => `
              <tr>
                ${row
                  .map((cell, cIdx) => {
                    const isHi = table.highlightCol === cIdx;
                    const rowBg = rIdx % 2 === 1 ? palette.surfaceAlt : palette.surface;
                    const tdFs = Math.round((table.rows.length > 5 ? 14.5 : 15) * scale);
                    return `<td style="padding:13px 16px;text-align:${cIdx === 0 ? 'left' : 'center'};background:${isHi ? palette.accentSoft : rowBg};color:${cIdx === 0 ? palette.textPrimary : isHi ? palette.accent : palette.textSecondary};font-size:${tdFs}px;font-weight:${cIdx === 0 || isHi ? '600' : '400'};border-bottom:1px solid ${palette.border};line-height:1.45;">${escapeHtml(cell)}</td>`;
                  })
                  .join('')}
              </tr>
            `,
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderProcessPillars(slide: SlideSpec, ds: DesignSystem, scale: number): string {
  const { palette } = ds;
  const items = (slide.items || []).slice(0, 4);

  // De-boxified open architectural pillars with top gradient rule & clean hairline items
  return `
    <div style="flex:1;display:grid;grid-template-columns:repeat(${items.length || 3}, minmax(0, 1fr));gap:28px;min-height:0;padding:8px 0;">
      ${items
        .map((item, idx) => {
          const bullets = (item.bullets || []).slice(0, 4);
          return `
            <div style="display:flex;flex-direction:column;gap:14px;min-height:0;">
              <div
                data-pptx-type="shape"
                data-pptx-fill="${palette.accent}"
                data-pptx-alpha="1"
                data-pptx-radius="2"
                data-pptx-gradient-from="${palette.gradientFrom}"
                data-pptx-gradient-to="${palette.gradientTo}"
                data-pptx-gradient-angle="90"
                style="width:100%;height:4px;border-radius:2px;background:linear-gradient(90deg, ${palette.gradientFrom}, ${palette.gradientTo});flex-shrink:0;"
              ></div>

              <div style="display:flex;align-items:center;justify-content:space-between;">
                ${renderBadgePill(
                  item.tag || `PILLAR 0${idx + 1}`,
                  palette.accentSoft,
                  palette.accent,
                  undefined,
                  'center',
                  `items.${idx}.tag`,
                )}
                ${
                  item.value
                    ? `<div
                        data-edit-path="items.${idx}.value"
                        data-pptx-type="text"
                        data-pptx-role="metric"
                        data-pptx-align="right"
                        data-pptx-valign="middle"
                        style="display:block;font-size:18px;font-weight:800;color:${palette.accent};line-height:1.2;"
                      >${escapeHtml(item.value)}</div>`
                    : ''
                }
              </div>

              <div
                data-edit-path="items.${idx}.title"
                data-pptx-type="text"
                data-pptx-role="body"
                data-pptx-align="left"
                data-pptx-valign="top"
                data-pptx-shrinkable="true"
                style="display:block;width:100%;font-size:${Math.round(19 * scale)}px;font-weight:700;color:${palette.textPrimary};line-height:1.35;"
              >${escapeHtml(item.title)}</div>

              ${
                item.description
                  ? `<div
                      data-edit-path="items.${idx}.description"
                      data-pptx-type="text"
                      data-pptx-role="caption"
                      data-pptx-align="left"
                      data-pptx-valign="top"
                      data-pptx-shrinkable="true"
                      style="display:block;width:100%;font-size:${Math.round(13.5 * scale)}px;color:${palette.textSecondary};line-height:1.5;"
                    >${formatTextHtml(item.description)}</div>`
                  : ''
              }

              <div style="display:flex;flex-direction:column;gap:0;margin-top:8px;">
                ${bullets
                  .map(
                    (b, bIdx) => `
                  <div style="padding:10px 0;position:relative;display:flex;align-items:center;gap:8px;">
                    <div
                      data-pptx-type="shape"
                      data-pptx-fill="${palette.border}"
                      data-pptx-alpha="0.8"
                      data-pptx-radius="0"
                      style="position:absolute;top:0;left:0;right:0;height:1px;background:${palette.border};"
                    ></div>
                    <div
                      data-pptx-type="shape"
                      data-pptx-fill="${palette.accent}"
                      data-pptx-alpha="1"
                      data-pptx-radius="3"
                      style="width:6px;height:6px;border-radius:3px;background:${palette.accent};flex-shrink:0;"
                    ></div>
                    <div
                      data-edit-path="items.${idx}.bullets.${bIdx}"
                      data-pptx-type="text"
                      data-pptx-role="caption"
                      data-pptx-align="left"
                      data-pptx-valign="middle"
                      data-pptx-shrinkable="true"
                      style="display:block;width:100%;font-size:${Math.round(13 * scale)}px;color:${palette.textPrimary};line-height:1.4;"
                    >${escapeHtml(b)}</div>
                  </div>
                `,
                  )
                  .join('')}
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderQuoteSpotlight(slide: SlideSpec, ds: DesignSystem, scale: number): string {
  const { palette } = ds;
  const items = (slide.items || []).slice(0, 2);

  return `
    <div style="flex:1;display:flex;flex-direction:column;justify-content:center;align-items:flex-start;padding:24px 36px;min-height:0;">
      <div style="width:100%;display:flex;flex-direction:column;gap:24px;padding-left:28px;position:relative;">
        <div
          data-pptx-type="shape"
          data-pptx-fill="${palette.accent}"
          data-pptx-alpha="0.95"
          data-pptx-radius="2"
          data-pptx-gradient-from="${palette.gradientFrom}"
          data-pptx-gradient-to="${palette.gradientTo}"
          data-pptx-gradient-angle="180"
          style="position:absolute;left:0;top:12px;bottom:12px;width:4px;border-radius:2px;background:linear-gradient(180deg, ${palette.gradientFrom}, ${palette.gradientTo});"
        ></div>
        <div
          data-pptx-type="text"
          data-pptx-role="metric"
          data-pptx-align="left"
          data-pptx-valign="top"
          style="display:block;font-size:64px;font-weight:800;color:${palette.accent};line-height:1.05;"
        >“</div>
        <div
          data-edit-path="title"
          data-pptx-type="text"
          data-pptx-role="title"
          data-pptx-align="left"
          data-pptx-valign="top"
          data-pptx-shrinkable="true"
          style="display:block;width:100%;font-size:${Math.round(32 * scale)}px;font-weight:700;color:${palette.textPrimary};line-height:1.48;font-family:${buildCssFontStack(ds.typography.editorialFont || ds.typography.headingFont, ds)};"
        >${formatTextHtml(slide.title)}</div>
        ${
          slide.subtitle
            ? `<div
                data-edit-path="subtitle"
                data-pptx-type="text"
                data-pptx-role="subtitle"
                data-pptx-align="left"
                data-pptx-valign="top"
                style="display:block;width:100%;font-size:16px;font-weight:600;color:${palette.textSecondary};line-height:1.45;"
              >${escapeHtml(slide.subtitle)}</div>`
            : ''
        }
        ${
          items.length > 0
            ? `<div style="display:flex;gap:14px;margin-top:4px;">
                ${items
                  .map((it, idx) =>
                    renderBadgePill(
                      `${it.title}${it.value ? ` · ${it.value}` : ''}`,
                      palette.accentSoft,
                      palette.accent,
                      undefined,
                      'center',
                      `items.${idx}.title`,
                    ),
                  )
                  .join('')}
              </div>`
            : ''
        }
      </div>
    </div>
  `;
}

function renderFullbleedVisual(
  slide: SlideSpec,
  ds: DesignSystem,
  scale: number,
  hasMasterChrome: boolean,
): string {
  const { palette, isDark } = ds;
  const bgUrl = slide.visual?.imageDataUrl || resolveCoverBg(ds, slide);
  const items = (slide.items || []).slice(0, 3);

  return `
    <img
      data-pptx-type="image"
      data-pptx-img-role="bg"
      data-pptx-fit="cover"
      src="${bgUrl}"
      alt=""
      style="position:absolute;inset:0;width:1280px;height:720px;object-fit:cover;display:block;z-index:0;"
    />
    <div
      data-pptx-type="shape"
      data-pptx-fill="${palette.bg}"
      data-pptx-alpha="${isDark ? '0.62' : '0.45'}"
      data-pptx-radius="0"
      style="position:absolute;inset:0;background:linear-gradient(180deg, ${palette.bg}40 0%, ${palette.bg}CC 100%);z-index:1;"
    ></div>

    <div style="position:relative;z-index:2;width:100%;height:100%;padding:${hasMasterChrome ? resolveDeclarativeChromePadding(ds, 62, 52) : '48px 60px 32px'};display:flex;flex-direction:column;">
      ${
        !hasMasterChrome
          ? `<div style="display:flex;align-items:center;justify-content:space-between;">
              ${
                slide.kicker
                  ? renderBadgePill(
                      slide.kicker,
                      palette.accentSoft,
                      palette.accent,
                      palette.accent,
                      'center',
                      'kicker',
                    )
                  : '<div></div>'
              }
            </div>`
          : ''
      }

      <div style="margin:auto 0 28px;display:flex;flex-direction:column;gap:18px;max-width:880px;">
        <div
          data-edit-path="title"
          data-pptx-type="text"
          data-pptx-role="title"
          data-pptx-align="left"
          data-pptx-valign="top"
          data-pptx-shrinkable="true"
          style="display:block;width:100%;font-size:${Math.round(44 * scale)}px;font-weight:800;color:${palette.textPrimary};line-height:1.2;letter-spacing:-0.6px;"
        >${formatTextHtml(slide.title)}</div>
        ${
          slide.subtitle
            ? `<div
                data-edit-path="subtitle"
                data-pptx-type="text"
                data-pptx-role="subtitle"
                data-pptx-align="left"
                data-pptx-valign="top"
                data-pptx-shrinkable="true"
                style="display:block;width:100%;max-width:740px;font-size:${Math.round(17 * scale)}px;color:${palette.textSecondary};line-height:1.58;"
              >${formatTextHtml(slide.subtitle)}</div>`
            : ''
        }
      </div>

      ${
        items.length > 0
          ? `<div style="display:grid;grid-template-columns:repeat(${items.length}, minmax(0, 1fr));gap:24px;padding:18px 0 8px;position:relative;">
              <div
                data-pptx-type="shape"
                data-pptx-fill="${palette.border}"
                data-pptx-alpha="0.85"
                data-pptx-radius="0"
                style="position:absolute;top:0;left:0;right:0;height:1px;background:${palette.border};"
              ></div>
              ${items
                .map(
                  (it, idx) => `
                <div style="display:flex;flex-direction:column;gap:4px;">
                  ${
                    it.value
                      ? `<div
                          data-edit-path="items.${idx}.value"
                          data-pptx-type="text"
                          data-pptx-role="metric"
                          data-pptx-align="left"
                          data-pptx-valign="middle"
                          style="display:block;font-size:32px;font-weight:800;color:${palette.accent};line-height:1.2;"
                        >${escapeHtml(it.value)}${escapeHtml(it.unit || '')}</div>`
                      : ''
                  }
                  <div
                    data-edit-path="items.${idx}.title"
                    data-pptx-type="text"
                    data-pptx-role="body"
                    data-pptx-align="left"
                    data-pptx-valign="top"
                    style="display:block;font-size:15px;font-weight:700;color:${palette.textPrimary};line-height:1.35;"
                  >${escapeHtml(it.title)}</div>
                  ${
                    it.description
                      ? `<div
                          data-edit-path="items.${idx}.description"
                          data-pptx-type="text"
                          data-pptx-role="caption"
                          data-pptx-align="left"
                          data-pptx-valign="top"
                          style="display:block;font-size:12.5px;color:${palette.textSecondary};line-height:1.45;"
                        >${escapeHtml(it.description)}</div>`
                      : ''
                  }
                </div>
              `,
                )
                .join('')}
            </div>`
          : ''
      }
    </div>
  `;
}

function renderMagazineAsymmetric(
  slide: SlideSpec,
  ds: DesignSystem,
  slideIndex: number,
  scale: number,
): string {
  const { palette } = ds;
  const items = (slide.items || []).slice(0, 3);
  const illUrl = resolveIllustration(ds, slide, slideIndex);
  const chapterNum = String(slideIndex + 1).padStart(2, '0');

  return `
    <div style="flex:1;display:grid;grid-template-columns:0.86fr 1.14fr;gap:36px;min-height:0;align-items:stretch;">
      <div
        data-pptx-type="shape"
        data-pptx-fill="${palette.surfaceAlt}"
        data-pptx-alpha="0.7"
        data-pptx-radius="18"
        style="border-radius:18px;background:${palette.surfaceAlt};overflow:hidden;position:relative;min-height:0;"
      >
        <img
          data-pptx-type="image"
          data-pptx-img-role="illustration"
          data-pptx-fit="cover"
          data-pptx-radius="18"
          src="${illUrl}"
          alt=""
          style="width:100%;height:100%;object-fit:cover;display:block;border-radius:18px;"
        />
      </div>

      <div style="display:flex;flex-direction:column;justify-content:center;gap:18px;min-height:0;padding:4px 0;">
        <div
          data-pptx-type="text"
          data-pptx-role="metric"
          data-pptx-align="left"
          data-pptx-valign="top"
          style="display:block;font-size:52px;font-weight:800;color:${palette.accent};line-height:1.15;letter-spacing:-2px;"
        >${chapterNum}</div>
        ${items
          .map(
            (item, idx) => `
          <div style="display:flex;flex-direction:column;gap:5px;padding-top:14px;position:relative;">
            <div
              data-pptx-type="shape"
              data-pptx-fill="${idx === 0 ? palette.accent : palette.border}"
              data-pptx-alpha="1"
              data-pptx-radius="0"
              style="position:absolute;top:0;left:0;right:0;height:${idx === 0 ? '2px' : '1px'};background:${idx === 0 ? palette.accent : palette.border};"
            ></div>
            <div
              data-edit-path="items.${idx}.title"
              data-pptx-type="text"
              data-pptx-role="body"
              data-pptx-align="left"
              data-pptx-valign="top"
              data-pptx-shrinkable="true"
              style="display:block;width:100%;font-size:${Math.round(17 * scale)}px;font-weight:700;color:${palette.textPrimary};line-height:1.35;"
            >${escapeHtml(item.title)}</div>
            ${
              item.description
                ? `<div
                    data-edit-path="items.${idx}.description"
                    data-pptx-type="text"
                    data-pptx-role="caption"
                    data-pptx-align="left"
                    data-pptx-valign="top"
                    data-pptx-shrinkable="true"
                    style="display:block;width:100%;font-size:${Math.round(13.5 * scale)}px;color:${palette.textSecondary};line-height:1.52;"
                  >${formatTextHtml(item.description)}</div>`
                : ''
            }
          </div>
        `,
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderClosingCta(
  slide: SlideSpec,
  ds: DesignSystem,
  scale: number,
  hasMasterChrome: boolean,
): string {
  const { palette, isDark } = ds;
  const bgUrl = resolveCoverBg(ds, slide);
  const items = (slide.items || []).slice(0, 3);

  return `
    <img
      data-pptx-type="image"
      data-pptx-img-role="bg"
      data-pptx-fit="cover"
      src="${bgUrl}"
      alt=""
      style="position:absolute;inset:0;width:1280px;height:720px;object-fit:cover;display:block;z-index:0;"
    />
    <div
      data-pptx-type="shape"
      data-pptx-fill="${palette.bg}"
      data-pptx-alpha="${isDark ? '0.60' : '0.44'}"
      data-pptx-radius="0"
      style="position:absolute;top:0;left:0;width:980px;height:720px;background:linear-gradient(90deg, ${palette.bg}eb 0%, ${palette.bg}b8 58%, ${palette.bg}44 84%, transparent 100%);z-index:1;"
    ></div>

    <div style="position:relative;z-index:2;width:100%;height:100%;padding:${hasMasterChrome ? resolveDeclarativeChromePadding(ds, 62, 54) : '56px 64px'};display:flex;flex-direction:column;justify-content:space-between;">
      <div>
        ${
          !hasMasterChrome && slide.kicker
            ? renderBadgePill(
                slide.kicker,
                palette.accentSoft,
                palette.accent,
                palette.accent,
                'center',
                'kicker',
              )
            : ''
        }
      </div>

      <div style="display:flex;flex-direction:column;gap:18px;max-width:820px;margin:auto 0;">
        <div
          data-edit-path="title"
          data-pptx-type="text"
          data-pptx-role="title"
          data-pptx-align="left"
          data-pptx-valign="top"
          data-pptx-shrinkable="true"
          style="display:block;width:100%;font-size:${Math.round(44 * scale)}px;font-weight:800;color:${palette.textPrimary};line-height:1.2;"
        >${formatTextHtml(slide.title)}</div>

        <div
          data-pptx-type="shape"
          data-pptx-fill="${palette.accent}"
          data-pptx-alpha="1"
          data-pptx-radius="3"
          data-pptx-gradient-from="${palette.accent}"
          data-pptx-gradient-to="${palette.accentAlt}"
          data-pptx-gradient-angle="90"
          style="width:84px;height:5px;border-radius:3px;background:linear-gradient(90deg, ${palette.accent}, ${palette.accentAlt});"
        ></div>

        ${
          slide.subtitle
            ? `<div
                data-edit-path="subtitle"
                data-pptx-type="text"
                data-pptx-role="subtitle"
                data-pptx-align="left"
                data-pptx-valign="top"
                data-pptx-shrinkable="true"
                style="display:block;width:100%;max-width:700px;font-size:${Math.round(17 * scale)}px;color:${palette.textSecondary};line-height:1.6;"
              >${formatTextHtml(slide.subtitle)}</div>`
            : ''
        }
      </div>

      <div style="display:grid;grid-template-columns:repeat(${items.length || 1}, minmax(0, 1fr));gap:26px;max-width:900px;padding-top:18px;position:relative;">
        <div
          data-pptx-type="shape"
          data-pptx-fill="${palette.border}"
          data-pptx-alpha="0.85"
          data-pptx-radius="0"
          style="position:absolute;top:0;left:0;right:0;height:1px;background:${palette.border};"
        ></div>
        ${items
          .map(
            (item, idx) => `
          <div style="display:flex;flex-direction:column;gap:5px;padding-left:14px;position:relative;">
            <div
              data-pptx-type="shape"
              data-pptx-fill="${idx === 0 ? palette.accent : palette.border}"
              data-pptx-alpha="1"
              data-pptx-radius="2"
              style="position:absolute;left:0;top:4px;bottom:4px;width:3px;border-radius:2px;background:${idx === 0 ? palette.accent : palette.border};"
            ></div>
            <div
              data-edit-path="items.${idx}.tag"
              data-pptx-type="text"
              data-pptx-role="caption"
              data-pptx-align="left"
              data-pptx-valign="top"
              style="display:block;font-size:11px;font-weight:700;color:${palette.accent};line-height:1.3;"
            >${escapeHtml(item.tag || `NEXT STEP 0${idx + 1}`)}</div>
            <div
              data-edit-path="items.${idx}.title"
              data-pptx-type="text"
              data-pptx-role="body"
              data-pptx-align="left"
              data-pptx-valign="top"
              style="display:block;font-size:15px;font-weight:700;color:${palette.textPrimary};line-height:1.35;"
            >${escapeHtml(item.title)}</div>
            ${
              item.description
                ? `<div
                    data-edit-path="items.${idx}.description"
                    data-pptx-type="text"
                    data-pptx-role="caption"
                    data-pptx-align="left"
                    data-pptx-valign="top"
                    style="display:block;font-size:12.5px;color:${palette.textSecondary};line-height:1.45;"
                  >${escapeHtml(item.description)}</div>`
                : ''
            }
          </div>
        `,
          )
          .join('')}
      </div>
    </div>
  `;
}

export function hexToRgba(hex: string | undefined, alpha = 1): string {
  const clean = (hex || '#000000').replace(/^#/, '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.length === 6
        ? clean
        : '000000';
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export interface ResolvedGlassMaterial {
  isGlass: boolean;
  surfacePreset: FreeformElement['surfacePreset'];
  gradientStops?: GradientStop[];
  gradientAngle: number;
  borderGradientStops?: GradientStop[];
  borderGradientAngle: number;
  borderWidthPx?: number;
  specularHighlight: boolean;
  bottomGlowHex?: string;
  bottomGlowAlpha: number;
  shadow?: ElementShadow;
}

export interface CropRectFractions {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function decodeBase64ToBytes(b64: string): Uint8Array | null {
  try {
    const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (normalized.length % 4)) % 4;
    const bin = atob(pad ? normalized + '='.repeat(pad) : normalized);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let i = start; i < end && i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

/**
 * Zero-dependency browser & Node binary header parser for embedded raster data URLs
 * (PNG / JPEG / WebP / GIF / BMP). Shared between HTML renderer and PPTX compiler so
 * aspect-preserving `cover` + `cropRect` framing matches 1:1.
 */
export function readRasterImageDimensions(
  dataUrl: string,
): { width: number; height: number } | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  if (!header.includes('base64') || header.includes('svg')) return null;

  const b64Body = dataUrl.slice(commaIdx + 1).replace(/\s+/g, '');
  if (b64Body.length < 16) return null;

  const decodePrefix = (maxChars: number): Uint8Array | null => {
    const len = Math.min(b64Body.length, maxChars);
    const aligned = len - (len % 4);
    if (aligned < 16) return null;
    return decodeBase64ToBytes(b64Body.slice(0, aligned));
  };

  // Fast header decode (48 bytes) covers PNG / GIF / WebP / BMP immediately
  const head = decodePrefix(64);
  if (!head || head.length < 16) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR width/height at offset 16..24
  if (
    head.length >= 24 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47
  ) {
    const width = ((head[16] << 24) | (head[17] << 16) | (head[18] << 8) | head[19]) >>> 0;
    const height = ((head[20] << 24) | (head[21] << 16) | (head[22] << 8) | head[23]) >>> 0;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // GIF: GIF87a / GIF89a, little-endian uint16 at 6..10
  if (
    head.length >= 10 &&
    head[0] === 0x47 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x38
  ) {
    const width = head[6] | (head[7] << 8);
    const height = head[8] | (head[9] << 8);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // WebP: RIFF....WEBP + VP8X / VP8L / VP8
  if (
    head.length >= 30 &&
    readAscii(head, 0, 4) === 'RIFF' &&
    readAscii(head, 8, 12) === 'WEBP'
  ) {
    const chunk = readAscii(head, 12, 16);
    if (chunk === 'VP8X') {
      const width = 1 + (head[24] | (head[25] << 8) | (head[26] << 16));
      const height = 1 + (head[27] | (head[28] << 8) | (head[29] << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && head[20] === 0x2f) {
      const bits = (head[21] | (head[22] << 8) | (head[23] << 16) | (head[24] << 24)) >>> 0;
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8 ' && head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a) {
      const width = (head[26] | (head[27] << 8)) & 0x3fff;
      const height = (head[28] | (head[29] << 8)) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  // BMP: 'BM', signed int32 LE width/height at 18..26
  if (head.length >= 26 && head[0] === 0x42 && head[1] === 0x4d) {
    const width = Math.abs(head[18] | (head[19] << 8) | (head[20] << 16) | (head[21] << 24));
    const height = Math.abs(head[22] | (head[23] << 8) | (head[24] << 16) | (head[25] << 24));
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // JPEG: FF D8 ... walk markers until SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
  if (head[0] === 0xff && head[1] === 0xd8) {
    const scanJpeg = (jpegBytes: Uint8Array): { width: number; height: number } | null => {
      let offset = 2;
      while (offset + 4 < jpegBytes.length) {
        if (jpegBytes[offset] !== 0xff) {
          offset++;
          continue;
        }
        while (offset < jpegBytes.length && jpegBytes[offset] === 0xff) offset++;
        if (offset >= jpegBytes.length) break;
        const marker = jpegBytes[offset++];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (marker === 0xd9 || marker === 0xda) break;
        if (offset + 2 > jpegBytes.length) break;
        const segLen = (jpegBytes[offset] << 8) | jpegBytes[offset + 1];
        if (segLen < 2) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && offset + 7 <= jpegBytes.length) {
          const height = (jpegBytes[offset + 3] << 8) | jpegBytes[offset + 4];
          const width = (jpegBytes[offset + 5] << 8) | jpegBytes[offset + 6];
          return width > 0 && height > 0 ? { width, height } : null;
        }
        offset += segLen;
      }
      return null;
    };
    for (const limit of [32_000, 320_000]) {
      const buf = decodePrefix(limit);
      if (buf) {
        const hit = scanJpeg(buf);
        if (hit) return hit;
      }
      if (b64Body.length <= limit) return null;
    }
    const full = decodeBase64ToBytes(b64Body);
    return full ? scanJpeg(full) : null;
  }

  return null;
}

export function computeCoverSrcRect(
  imgW: number,
  imgH: number,
  boxW: number,
  boxH: number,
  existingCrop?: CropRectFractions,
): CropRectFractions | undefined {
  if (imgW <= 0 || imgH <= 0 || boxW <= 0 || boxH <= 0) return existingCrop;
  // Explicit crops may be asymmetric (e.g. a web photo located off-center inside the reference keeps only its
  // right 35% -> left=0.65). Honour the schema range [0, 0.9] per side (matching the HTML renderer + OOXML
  // srcRect patcher) and only rescale when opposite sides together would leave < 5% visible.
  let cl = Math.max(0, Math.min(0.9, existingCrop?.left ?? 0));
  let ct = Math.max(0, Math.min(0.9, existingCrop?.top ?? 0));
  let cr = Math.max(0, Math.min(0.9, existingCrop?.right ?? 0));
  let cb = Math.max(0, Math.min(0.9, existingCrop?.bottom ?? 0));
  if (cl + cr > 0.95) {
    const k = 0.95 / (cl + cr);
    cl *= k;
    cr *= k;
  }
  if (ct + cb > 0.95) {
    const k = 0.95 / (ct + cb);
    ct *= k;
    cb *= k;
  }
  const visWFrac = Math.max(0.05, 1 - cl - cr);
  const visHFrac = Math.max(0.05, 1 - ct - cb);
  const effW = imgW * visWFrac;
  const effH = imgH * visHFrac;
  const srcAr = effW / Math.max(1e-6, effH);
  const boxAr = boxW / Math.max(1e-6, boxH);
  const ratioDiff = Math.abs(srcAr - boxAr) / Math.max(srcAr, boxAr);

  let left = cl;
  let top = ct;
  let right = cr;
  let bottom = cb;

  if (ratioDiff > 0.004) {
    if (srcAr > boxAr) {
      // Image is wider than target box -> crop left & right evenly
      const keepFrac = boxAr / srcAr;
      const trimEach = (visWFrac * (1 - keepFrac)) / 2;
      left = Math.min(cl > 0.45 ? 0.9 : 0.48, cl + trimEach);
      right = Math.min(cr > 0.45 ? 0.9 : 0.48, cr + trimEach);
    } else {
      // Image is taller than target box -> crop top & bottom evenly
      const keepFrac = srcAr / boxAr;
      const trimEach = (visHFrac * (1 - keepFrac)) / 2;
      top = Math.min(ct > 0.45 ? 0.9 : 0.48, ct + trimEach);
      bottom = Math.min(cb > 0.45 ? 0.9 : 0.48, cb + trimEach);
    }
  }

  if (left > 0.0005 || top > 0.0005 || right > 0.0005 || bottom > 0.0005) {
    return {
      left: Number(left.toFixed(5)),
      top: Number(top.toFixed(5)),
      right: Number(right.toFixed(5)),
      bottom: Number(bottom.toFixed(5)),
    };
  }
  return undefined;
}

export function resolveElementAssetSrc(
  el: FreeformElement,
  assets?: DeckAssetLibrary,
): { src: string; svgMarkup?: string; assetRef?: string } {
  const asset = el.assetRef && assets ? assets[el.assetRef] : undefined;
  const svgMarkup = el.svgMarkup || asset?.svgMarkup;
  const src = el.src || asset?.src || (svgMarkup ? svgToDataUrl(svgMarkup) : '');
  return { src, svgMarkup, assetRef: el.assetRef };
}

export function normalizeHex6(hex: string | undefined, fallback = '#1A2032'): string {
  const raw = (hex || '').replace(/^#/, '').trim();
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toUpperCase()}`;
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return `#${raw
      .split('')
      .map((c) => c + c)
      .join('')
      .toUpperCase()}`;
  }
  const fb = fallback.replace(/^#/, '').trim();
  if (/^[0-9a-fA-F]{6}$/.test(fb)) return `#${fb.toUpperCase()}`;
  if (/^[0-9a-fA-F]{3}$/.test(fb)) {
    return `#${fb
      .split('')
      .map((c) => c + c)
      .join('')
      .toUpperCase()}`;
  }
  return '#1A2032';
}

function isNeutralGlassStopHex(hex: string, ds: DesignSystem): boolean {
  const norm = normalizeHex6(hex, '');
  if (!norm) return true;
  const neutrals = new Set([
    '#FFFFFF',
    '#000000',
    normalizeHex6(ds.palette.bg, ''),
    normalizeHex6(ds.palette.surface, ''),
    normalizeHex6(ds.palette.surfaceAlt, ''),
    normalizeHex6(ds.palette.border, ''),
  ]);
  return neutrals.has(norm);
}

function isChromaticGlassBorderHex(hex: string): boolean {
  const norm = normalizeHex6(hex, '');
  if (!norm) return false;
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  const delta = maxC - minC;
  const sat = maxC > 0 ? delta / maxC : 0;
  return delta >= 36 && sat >= 0.22;
}

export function resolveGlassTintHex(
  el: Pick<FreeformElement, 'bottomGlowHex' | 'borderGradientStops' | 'gradientStops' | 'borderHex'>,
  ds: DesignSystem,
): string {
  const fallbackAccent = normalizeHex6(ds.palette.accent, '#E2B866');
  if (el.bottomGlowHex) {
    return normalizeHex6(el.bottomGlowHex, fallbackAccent);
  }
  const borderFirst = el.borderGradientStops?.[0]?.colorHex;
  if (borderFirst && !isNeutralGlassStopHex(borderFirst, ds)) {
    return normalizeHex6(borderFirst, fallbackAccent);
  }
  const fillFirst = el.gradientStops?.[0]?.colorHex;
  if (fillFirst && !isNeutralGlassStopHex(fillFirst, ds)) {
    return normalizeHex6(fillFirst, fallbackAccent);
  }
  if (
    el.borderHex &&
    !isNeutralGlassStopHex(el.borderHex, ds) &&
    isChromaticGlassBorderHex(el.borderHex)
  ) {
    return normalizeHex6(el.borderHex, fallbackAccent);
  }
  return fallbackAccent;
}

export function buildGlassTintMaterialPatch(
  tintHex: string,
  ds: DesignSystem,
  existing?: Pick<
    FreeformElement,
    'gradientAngle' | 'borderGradientAngle' | 'specularHighlight' | 'bottomGlowAlpha' | 'borderWidthPx'
  >,
): Partial<FreeformElement> {
  const safeTint = normalizeHex6(tintHex, ds.palette.accent);
  const gradientStops: GradientStop[] = ds.isDark
    ? [
        { pos: 0, colorHex: safeTint, alpha: 0.28 },
        { pos: 46, colorHex: ds.palette.surfaceAlt, alpha: 0.54 },
        { pos: 100, colorHex: ds.palette.bg, alpha: 0.34 },
      ]
    : [
        { pos: 0, colorHex: safeTint, alpha: 0.24 },
        { pos: 48, colorHex: '#FFFFFF', alpha: 0.78 },
        { pos: 100, colorHex: safeTint, alpha: 0.14 },
      ];

  const borderGradientStops: GradientStop[] = ds.isDark
    ? [
        { pos: 0, colorHex: safeTint, alpha: 0.92 },
        { pos: 48, colorHex: safeTint, alpha: 0.36 },
        { pos: 100, colorHex: ds.palette.border, alpha: 0.14 },
      ]
    : [
        { pos: 0, colorHex: safeTint, alpha: 0.88 },
        { pos: 50, colorHex: safeTint, alpha: 0.4 },
        { pos: 100, colorHex: ds.palette.border, alpha: 0.22 },
      ];

  return {
    surfacePreset: 'glass-specular',
    fill: undefined,
    fillHex: safeTint,
    borderHex: safeTint,
    gradientFrom: undefined,
    gradientTo: undefined,
    gradientAngle: existing?.gradientAngle ?? 135,
    gradientStops,
    borderGradientAngle: existing?.borderGradientAngle ?? 135,
    borderGradientStops,
    borderWidthPx: existing?.borderWidthPx ?? 1.5,
    specularHighlight: existing?.specularHighlight ?? true,
    bottomGlowHex: safeTint,
    bottomGlowAlpha: existing?.bottomGlowAlpha ?? (ds.isDark ? 0.54 : 0.34),
  };
}

export function rethemeFreeformSlidesForThemeSwitch(
  slides: SlideSpec[],
  prevDs: DesignSystem,
  nextDs: DesignSystem,
): SlideSpec[] {
  const prevAccent = normalizeHex6(prevDs.palette.accent, '#E2B866');
  const nextAccent = normalizeHex6(nextDs.palette.accent, '#E2B866');
  const prevBg = normalizeHex6(prevDs.palette.bg, '#090B10');
  const polarityChanged = prevDs.isDark !== nextDs.isDark;

  const textTokenRemap = new Map<string, string>([
    [normalizeHex6(prevDs.palette.textPrimary, ''), nextDs.palette.textPrimary],
    [normalizeHex6(prevDs.palette.textSecondary, ''), nextDs.palette.textSecondary],
    [normalizeHex6(prevDs.palette.textMuted, ''), nextDs.palette.textMuted],
    [prevAccent, nextAccent],
    [normalizeHex6(prevDs.palette.accentAlt, ''), nextDs.palette.accentAlt],
  ]);

  return slides.map((slide) => {
    if (slide.archetype !== 'freeform-canvas' || !slide.freeform) {
      return slide;
    }

    const ff = slide.freeform;
    const isSolidMatchingPrevBg =
      !ff.backgroundDataUrl &&
      Boolean(ff.backgroundColor) &&
      normalizeHex6(ff.backgroundColor, '') === prevBg;

    let slideChanged = false;
    const nextBgColor = isSolidMatchingPrevBg ? nextDs.palette.bg : ff.backgroundColor;
    if (nextBgColor !== ff.backgroundColor) {
      slideChanged = true;
    }

    const nextElements = ff.elements.map((el) => {
      if (el.kind === 'shape' && el.surfacePreset === 'glass-specular') {
        const currentTint = resolveGlassTintHex(el, prevDs);
        const isDefaultThemeTint = currentTint === prevAccent;
        const hasExplicitStops = Boolean(
          (el.gradientStops && el.gradientStops.length >= 2) ||
            (el.borderGradientStops && el.borderGradientStops.length >= 2),
        );

        const nextShadow =
          polarityChanged && el.shadow && normalizeHex6(el.shadow.colorHex, '') === '#000000'
            ? {
                ...el.shadow,
                alpha: nextDs.isDark ? Math.max(0.32, el.shadow.alpha) : Math.min(0.16, el.shadow.alpha),
              }
            : el.shadow;

        slideChanged = true;
        if (!isDefaultThemeTint) {
          // Preserve custom user tint while rebuilding translucent body/border stops for the new theme polarity
          return {
            ...el,
            ...buildGlassTintMaterialPatch(currentTint, nextDs, {
              gradientAngle: el.gradientAngle,
              borderGradientAngle: el.borderGradientAngle,
              specularHighlight: el.specularHighlight,
              borderWidthPx: el.borderWidthPx,
              bottomGlowAlpha: polarityChanged ? undefined : el.bottomGlowAlpha,
            }),
            ...(nextShadow !== undefined ? { shadow: nextShadow } : {}),
          };
        }

        // Theme-accent glass card adapts cleanly to nextDs accent & polarity
        return {
          ...el,
          fillHex: nextDs.palette.surfaceAlt,
          borderHex: undefined,
          ...(hasExplicitStops ? { gradientStops: undefined, borderGradientStops: undefined } : {}),
          bottomGlowHex: nextAccent,
          bottomGlowAlpha: polarityChanged ? (nextDs.isDark ? 0.54 : 0.34) : el.bottomGlowAlpha,
          ...(nextShadow !== undefined ? { shadow: nextShadow } : {}),
        };
      }

      if (isSolidMatchingPrevBg && el.kind === 'text') {
        const mapped = el.colorHex ? textTokenRemap.get(normalizeHex6(el.colorHex, '')) : undefined;
        let paraChanged = false;
        const nextParagraphs = el.paragraphs?.map((p) => ({
          ...p,
          runs: p.runs.map((r) => {
            if (!r.colorHex) return r;
            const rm = textTokenRemap.get(normalizeHex6(r.colorHex, ''));
            if (rm && rm !== r.colorHex) {
              paraChanged = true;
              return { ...r, colorHex: rm };
            }
            return r;
          }),
        }));
        if ((mapped && mapped !== el.colorHex) || paraChanged) {
          slideChanged = true;
          return {
            ...el,
            ...(mapped ? { colorHex: mapped } : {}),
            ...(paraChanged && nextParagraphs ? { paragraphs: nextParagraphs } : {}),
          };
        }
      }

      return el;
    });

    if (!slideChanged) return slide;
    return {
      ...slide,
      freeform: {
        ...ff,
        backgroundColor: nextBgColor,
        elements: nextElements,
      },
    };
  });
}

export function rethemeMasterTemplateForThemeSwitch(
  masterTemplate: MasterTemplateSpec | undefined,
  prevDs: DesignSystem,
  nextDs: DesignSystem,
): MasterTemplateSpec | undefined {
  if (!masterTemplate) return undefined;
  const polarityChanged = prevDs.isDark !== nextDs.isDark;
  const p = nextDs.palette;

  const remapEl = (el: FreeformElement): FreeformElement => {
    const next: FreeformElement = { ...el };
    if (next.kind === 'text') {
      const isKicker = next.id === 'mt_header_kicker' || next.id === 'mc_hdr_kicker';
      const isAccentKicker = isKicker && next.bold !== false;
      const nextColor = isAccentKicker
        ? p.accent
        : next.id === 'mt_footer_brand_static' || next.id === 'mc_ftr_brand'
          ? p.textMuted
          : polarityChanged
            ? p.textPrimary
            : next.colorHex || p.textMuted;
      next.colorHex = nextColor;
      if (next.paragraphs && next.paragraphs.length > 0) {
        next.paragraphs = next.paragraphs.map((para) => ({
          ...para,
          runs: para.runs.map((r) => ({ ...r, colorHex: nextColor })),
        }));
      }
      return next;
    }
    if (next.kind === 'shape') {
      if (next.id === 'mt_header_rule' || next.id === 'mt_footer_rule' || next.id === 'mc_hdr_rule' || next.id === 'mc_ftr_rule') {
        next.fillHex = p.border;
      } else if (next.id === 'mt_brand_monogram') {
        next.borderHex = nextDs.isDark ? '#8C929D' : '#6B7280';
      } else if (next.id === 'mt_brand_pipe') {
        next.fillHex = nextDs.isDark ? '#8C929D' : '#6B7280';
      } else if (
        next.id === 'mt_header_accent_tick' ||
        next.id === 'mt_top_edge_bar' ||
        next.id === 'mt_brand_mark_1' ||
        next.id === 'mt_brand_dot' ||
        next.id === 'mc_hdr_dot1' ||
        next.id === 'mc_hdr_accent'
      ) {
        next.fillHex = p.accent;
        if (next.gradientFrom) next.gradientFrom = p.gradientFrom;
        if (next.gradientTo) next.gradientTo = p.gradientTo;
      } else if (next.id === 'mt_brand_mark_2' || next.id === 'mc_hdr_dot2') {
        next.fillHex = p.accentAlt;
      }
    }
    return next;
  };

  return {
    ...masterTemplate,
    staticElements: masterTemplate.staticElements.map(remapEl),
    dynamicElements: masterTemplate.dynamicElements.map(remapEl),
    ...(masterTemplate.progressBar
      ? {
          progressBar: {
            ...masterTemplate.progressBar,
            trackColorHex: p.border,
            fillColorHex: p.accent,
            fillGradientTo: p.accentAlt,
          },
        }
      : {}),
  };
}

export function resolveGlassMaterial(
  el: FreeformElement,
  ds: DesignSystem,
): ResolvedGlassMaterial {
  const isGlass = el.surfacePreset === 'glass-specular';
  const isElevated = el.surfacePreset === 'elevated-card';

  const fillLinearStops =
    el.fill?.type === 'linear' && el.fill.stops.length >= 2 ? el.fill.stops : undefined;
  const hasExplicitStops = Boolean(
    (el.gradientStops && el.gradientStops.length >= 2) || fillLinearStops,
  );
  const hasTwoStop = Boolean(el.gradientFrom && el.gradientTo);
  const hasExplicitSolidFill = Boolean(
    !hasExplicitStops &&
      !hasTwoStop &&
      (el.fill?.type === 'solid' ||
        (Boolean(el.fillHex) &&
          typeof el.fillAlpha === 'number' &&
          Number.isFinite(el.fillAlpha))),
  );
  const hasExplicitBorderStops = Boolean(
    el.borderGradientStops && el.borderGradientStops.length >= 2,
  );
  const hasExplicitSolidBorder = Boolean(
    !hasExplicitBorderStops &&
      el.borderHex &&
      (el.borderWidthPx === undefined || el.borderWidthPx > 0),
  );
  const hasExplicitNoBorder = Boolean(
    !hasExplicitBorderStops && el.borderWidthPx === 0,
  );
  const hasExplicitVlmSurface = hasExplicitSolidFill || hasExplicitSolidBorder;

  const defaultAccent = normalizeHex6(ds.palette.accent, '#E2B866');
  const inferredGlassTint = isGlass ? resolveGlassTintHex(el, ds) : undefined;
  const customGlassTint =
    inferredGlassTint && inferredGlassTint !== defaultAccent
      ? inferredGlassTint
      : el.bottomGlowHex && normalizeHex6(el.bottomGlowHex, defaultAccent) !== defaultAccent
        ? normalizeHex6(el.bottomGlowHex, defaultAccent)
        : undefined;
  const effectiveGlassAccent = customGlassTint || ds.palette.accent;

  let gradientStops: GradientStop[] | undefined =
    el.gradientStops && el.gradientStops.length >= 2 ? el.gradientStops : fillLinearStops;
  if (!gradientStops && !hasTwoStop && !hasExplicitVlmSurface && isGlass) {
    gradientStops = ds.isDark
      ? [
          { pos: 0, colorHex: effectiveGlassAccent, alpha: customGlassTint ? 0.28 : 0.24 },
          { pos: 46, colorHex: ds.palette.surfaceAlt, alpha: 0.54 },
          { pos: 100, colorHex: ds.palette.bg, alpha: 0.34 },
        ]
      : customGlassTint
        ? [
            { pos: 0, colorHex: customGlassTint, alpha: 0.24 },
            { pos: 48, colorHex: '#FFFFFF', alpha: 0.78 },
            { pos: 100, colorHex: customGlassTint, alpha: 0.14 },
          ]
        : [
            { pos: 0, colorHex: '#FFFFFF', alpha: 0.86 },
            { pos: 52, colorHex: ds.palette.surfaceAlt, alpha: 0.64 },
            { pos: 100, colorHex: ds.palette.accentSoft, alpha: 0.44 },
          ];
  }

  let borderGradientStops: GradientStop[] | undefined =
    hasExplicitBorderStops ? el.borderGradientStops : undefined;
  if (!borderGradientStops && !hasExplicitSolidBorder && !hasExplicitNoBorder && isGlass) {
    borderGradientStops = ds.isDark
      ? [
          { pos: 0, colorHex: effectiveGlassAccent, alpha: customGlassTint ? 0.92 : 0.9 },
          {
            pos: 48,
            colorHex: customGlassTint || ds.palette.accentAlt || ds.palette.border,
            alpha: customGlassTint ? 0.36 : 0.32,
          },
          { pos: 100, colorHex: ds.palette.border, alpha: 0.14 },
        ]
      : [
          { pos: 0, colorHex: customGlassTint || '#FFFFFF', alpha: customGlassTint ? 0.88 : 0.95 },
          { pos: 50, colorHex: effectiveGlassAccent, alpha: customGlassTint ? 0.4 : 0.38 },
          { pos: 100, colorHex: ds.palette.border, alpha: 0.22 },
        ];
  }

  const borderWidthPx =
    el.borderWidthPx ?? (borderGradientStops ? 1.5 : el.borderHex ? 1 : undefined);
  const specularHighlight =
    el.specularHighlight !== undefined
      ? Boolean(el.specularHighlight)
      : isGlass && !hasExplicitVlmSurface;
  const bottomGlowHex =
    el.bottomGlowHex ||
    (isGlass && !hasExplicitVlmSurface ? inferredGlassTint || ds.palette.accent : undefined);
  const bottomGlowAlpha = el.bottomGlowAlpha ?? (ds.isDark ? 0.54 : 0.34);

  let shadow = el.shadow;
  if (!shadow && isGlass) {
    shadow = {
      colorHex: '#000000',
      alpha: ds.isDark ? 0.4 : 0.14,
      blurPx: 22,
      offsetX: 0,
      offsetY: 10,
    };
  } else if (!shadow && isElevated) {
    shadow = {
      colorHex: '#000000',
      alpha: ds.isDark ? 0.32 : 0.12,
      blurPx: 18,
      offsetX: 0,
      offsetY: 8,
    };
  }

  return {
    isGlass,
    surfacePreset: el.surfacePreset,
    gradientStops,
    gradientAngle:
      (el.fill?.type === 'linear' ? el.fill.angleDeg : undefined) ??
      el.gradientAngle ??
      (isGlass ? 135 : 90),
    borderGradientStops,
    borderGradientAngle: el.borderGradientAngle ?? 135,
    borderWidthPx,
    specularHighlight,
    bottomGlowHex,
    bottomGlowAlpha,
    shadow,
  };
}

export function buildGradientStopsCss(stops: GradientStop[], angleDeg = 135): string {
  const s = stops
    .slice()
    .sort((a, b) => a.pos - b.pos)
    .map(
      (st) =>
        `${st.alpha !== undefined && st.alpha < 1 ? hexToRgba(st.colorHex, st.alpha) : st.colorHex} ${st.pos}%`,
    )
    .join(', ');
  return `linear-gradient(${angleDeg}deg, ${s})`;
}

export function buildRadialGradientStopsCss(
  stops: GradientStop[],
  centerX = 0.5,
  centerY = 0.5,
): string {
  const cx = `${Math.round(Math.max(0, Math.min(1, centerX)) * 100)}%`;
  const cy = `${Math.round(Math.max(0, Math.min(1, centerY)) * 100)}%`;
  const s = stops
    .slice()
    .sort((a, b) => a.pos - b.pos)
    .map(
      (st) =>
        `${st.alpha !== undefined && st.alpha < 1 ? hexToRgba(st.colorHex, st.alpha) : st.colorHex} ${st.pos}%`,
    )
    .join(', ');
  return `radial-gradient(ellipse at ${cx} ${cy}, ${s})`;
}

export function resolveBottomGlowHeight(h: number): number {
  return Math.max(20, Math.min(54, Math.round(h * 0.24)));
}

/** Shared HTML <-> PPTX corner radius rule: honour explicit non-capsule pill radius (< 72% of half min-dim). */
export function resolveShapeRadiusPx(
  shapeKind: ShapeKind | undefined,
  w: number,
  h: number,
  radiusPx?: number,
): number {
  const maxR = Math.max(0, Math.min(w, h) / 2);
  if (shapeKind === 'rect') return 0;
  if (shapeKind === 'pill') {
    return typeof radiusPx === 'number' &&
      Number.isFinite(radiusPx) &&
      radiusPx > 0 &&
      radiusPx < maxR * 0.72
      ? radiusPx
      : maxR;
  }
  return Math.min(Math.max(0, radiusPx ?? 0), maxR);
}

export function buildBottomGlowGradientCss(hex: string, alpha: number): string {
  const safeA = Math.max(0, Math.min(1, alpha));
  return `radial-gradient(ellipse at center, ${hexToRgba(hex, safeA)} 0%, ${hexToRgba(hex, safeA * 0.34)} 36%, rgba(0,0,0,0) 66%, rgba(0,0,0,0) 100%)`;
}

export function buildFreeformElementTransformCss(el: FreeformElement): string {
  const parts: string[] = [];
  if (el.rotationDeg && Math.abs(el.rotationDeg) > 0.05) {
    parts.push(`rotate(${el.rotationDeg}deg)`);
  }
  if (el.flipH || el.flipV) {
    parts.push(`scale(${el.flipH ? -1 : 1}, ${el.flipV ? -1 : 1})`);
  }
  return parts.join(' ');
}

export function resolveTextWeight(el: { fontWeight?: number; bold?: boolean }): number {
  if (typeof el.fontWeight === 'number' && Number.isFinite(el.fontWeight)) {
    return Math.max(100, Math.min(900, Math.round(el.fontWeight)));
  }
  return el.bold ? 700 : 400;
}

export function resolveTextPadding(paddingPx?: TextPadding): {
  top: number;
  right: number;
  bottom: number;
  left: number;
} {
  if (paddingPx === undefined) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  if (typeof paddingPx === 'number') {
    const p = Math.max(0, paddingPx);
    return { top: p, right: p, bottom: p, left: p };
  }
  return {
    top: Math.max(0, paddingPx.top ?? 0),
    right: Math.max(0, paddingPx.right ?? 0),
    bottom: Math.max(0, paddingPx.bottom ?? 0),
    left: Math.max(0, paddingPx.left ?? 0),
  };
}

export function buildFreeformShapeBackgroundCss(
  el: FreeformElement,
  ds: DesignSystem,
): string {
  if (el.fill) {
    if (el.fill.type === 'none') return 'transparent';
    if (el.fill.type === 'solid') {
      const a = el.fill.alpha ?? el.fillAlpha ?? 1;
      return a < 1 ? hexToRgba(el.fill.colorHex, a) : el.fill.colorHex;
    }
    if (el.fill.type === 'linear' && el.fill.stops.length >= 2) {
      return buildGradientStopsCss(el.fill.stops, el.fill.angleDeg ?? el.gradientAngle ?? 135);
    }
    if (el.fill.type === 'radial' && el.fill.stops.length >= 2) {
      return buildRadialGradientStopsCss(
        el.fill.stops,
        el.fill.centerX ?? 0.5,
        el.fill.centerY ?? 0.5,
      );
    }
    if (el.fill.type === 'backdrop-blur-slice') {
      return el.fill.tintHex
        ? hexToRgba(el.fill.tintHex, el.fill.tintAlpha ?? 0.22)
        : 'transparent';
    }
  }
  const mat = resolveGlassMaterial(el, ds);
  if (mat.gradientStops && mat.gradientStops.length >= 2) {
    return buildGradientStopsCss(mat.gradientStops, mat.gradientAngle);
  }
  if (el.gradientFrom && el.gradientTo) {
    return `linear-gradient(${el.gradientAngle ?? 90}deg, ${el.gradientFrom}, ${el.gradientTo})`;
  }
  const baseHex = el.fillHex || ds.palette.surface;
  if (el.fillAlpha !== undefined && el.fillAlpha < 1) {
    return hexToRgba(baseHex, el.fillAlpha);
  }
  return baseHex;
}

export function buildFreeformShapeShadowCss(
  el: FreeformElement,
  ds?: DesignSystem,
): string | undefined {
  const parts: string[] = [];
  const sh = el.shadow || (ds ? resolveGlassMaterial(el, ds).shadow : undefined);
  if (sh) {
    parts.push(`${sh.offsetX}px ${sh.offsetY}px ${sh.blurPx}px ${hexToRgba(sh.colorHex, sh.alpha)}`);
  }
  if (el.innerShadow) {
    parts.push(
      `inset ${el.innerShadow.offsetX}px ${el.innerShadow.offsetY}px ${el.innerShadow.blurPx}px ${hexToRgba(el.innerShadow.colorHex, el.innerShadow.alpha)}`,
    );
  }
  if (el.glow) {
    parts.push(
      `0 0 ${Math.max(2, Math.round(el.glow.radiusPx * 1.4))}px ${hexToRgba(el.glow.colorHex, el.glow.alpha)}`,
    );
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

/**
 * Valid CSS `filter` string for SVG shapes (chained `drop-shadow(...)` without `inset` or commas).
 */
export function buildSvgDropShadowFilterCss(
  el: FreeformElement,
  ds?: DesignSystem,
): string | undefined {
  const filters: string[] = [];
  const sh = el.shadow || (ds ? resolveGlassMaterial(el, ds).shadow : undefined);
  if (sh) {
    filters.push(
      `drop-shadow(${sh.offsetX}px ${sh.offsetY}px ${Math.max(0, Math.round(sh.blurPx * 0.65))}px ${hexToRgba(sh.colorHex, sh.alpha)})`,
    );
  }
  if (el.glow) {
    filters.push(
      `drop-shadow(0px 0px ${Math.max(2, Math.round(el.glow.radiusPx))}px ${hexToRgba(el.glow.colorHex, el.glow.alpha)})`,
    );
  }
  return filters.length > 0 ? filters.join(' ') : undefined;
}

export function resolveFreeformShapePath(el: FreeformElement): string | null {
  if (el.shapeKind === 'svgPath' && el.svgPath?.trim()) {
    return el.svgPath.trim();
  }
  switch (el.shapeKind) {
    case 'diamond':
      return 'M 50 0 L 100 50 L 50 100 L 0 50 Z';
    case 'chevron':
      return 'M 0 0 L 78 0 L 100 50 L 78 100 L 0 100 L 22 50 Z';
    case 'homePlate':
      return 'M 0 0 L 82 0 L 100 50 L 82 100 L 0 100 Z';
    case 'triangle':
      return 'M 50 0 L 100 100 L 0 100 Z';
    case 'parallelogram':
      return 'M 18 0 L 100 0 L 82 100 L 0 100 Z';
    case 'trapezoid':
      return 'M 16 0 L 84 0 L 100 100 L 0 100 Z';
    case 'hexagon':
      return 'M 25 0 L 75 0 L 100 50 L 75 100 L 25 100 L 0 50 Z';
    case 'star4':
      return 'M 50 0 L 63 37 L 100 50 L 63 63 L 50 100 L 37 63 L 0 50 L 37 37 Z';
    case 'star5':
      return 'M 50 0 L 61.8 34.5 L 98 34.5 L 68.8 55.8 L 79.4 90.5 L 50 69.2 L 20.6 90.5 L 31.2 55.8 L 2 34.5 L 38.2 34.5 Z';
    case 'donut':
      return 'M 50 0 A 50 50 0 1 0 50 100 A 50 50 0 1 0 50 0 Z M 50 22 A 28 28 0 1 1 50 78 A 28 28 0 1 1 50 22 Z';
    case 'arc':
      return 'M 50 8 A 42 42 0 1 1 8 50';
    case 'snip2SameRect':
      return 'M 14 0 L 86 0 L 100 14 L 100 100 L 0 100 L 0 14 Z';
    case 'rightArrow':
      return 'M 0 28 L 62 28 L 62 8 L 100 50 L 62 92 L 62 72 L 0 72 Z';
    case 'calloutRoundRect':
      return 'M 8 0 L 92 0 Q 100 0 100 8 L 100 74 Q 100 82 92 82 L 40 82 L 22 100 L 26 82 L 8 82 Q 0 82 0 74 L 0 8 Q 0 0 8 0 Z';
    default:
      return null;
  }
}

export function resolveLineCoordinates(
  w: number,
  h: number,
  dir?: FreeformElement['lineDirection'],
): { x1: number; y1: number; x2: number; y2: number; dasharray?: string } {
  const safeW = Math.max(2, w);
  const safeH = Math.max(2, h);
  if (dir === 'vertical') {
    return { x1: safeW / 2, y1: 0, x2: safeW / 2, y2: safeH };
  }
  if (dir === 'diag-down') {
    return { x1: 0, y1: 0, x2: safeW, y2: safeH };
  }
  if (dir === 'diag-up') {
    return { x1: 0, y1: safeH, x2: safeW, y2: 0 };
  }
  return { x1: 0, y1: safeH / 2, x2: safeW, y2: safeH / 2 };
}

export function resolveConnectorSvgPath(
  w: number,
  h: number,
  dir?: FreeformElement['lineDirection'],
  connectorType: FreeformElement['connectorType'] = 'straight',
  points?: Array<{ x: number; y: number }>,
): string {
  if (points && points.length >= 2) {
    const segs = points.map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${Number(pt.x.toFixed(1))} ${Number(pt.y.toFixed(1))}`);
    return segs.join(' ');
  }
  const c = resolveLineCoordinates(w, h, dir);
  if (connectorType === 'elbow') {
    if (dir === 'vertical') {
      const my = (c.y1 + c.y2) / 2;
      return `M ${c.x1} ${c.y1} L ${c.x1} ${my} L ${c.x2} ${my} L ${c.x2} ${c.y2}`;
    }
    const mx = (c.x1 + c.x2) / 2;
    return `M ${c.x1} ${c.y1} L ${mx} ${c.y1} L ${mx} ${c.y2} L ${c.x2} ${c.y2}`;
  }
  if (connectorType === 'curved') {
    if (dir === 'vertical') {
      const my = (c.y1 + c.y2) / 2;
      return `M ${c.x1} ${c.y1} C ${c.x1} ${my}, ${c.x2} ${my}, ${c.x2} ${c.y2}`;
    }
    const mx = (c.x1 + c.x2) / 2;
    return `M ${c.x1} ${c.y1} C ${mx} ${c.y1}, ${mx} ${c.y2}, ${c.x2} ${c.y2}`;
  }
  return `M ${c.x1} ${c.y1} L ${c.x2} ${c.y2}`;
}

export function resolveImageClipCss(
  clipShape?: FreeformElement['clipShape'],
  radiusPx = 0,
): string {
  if (clipShape === 'ellipse') return 'border-radius:50%;';
  if (clipShape === 'diamond') return 'clip-path:polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%);';
  if (clipShape === 'hexagon') {
    return 'clip-path:polygon(25% 0%, 75% 0%, 100% 50%, 75% 100%, 25% 100%, 0% 50%);';
  }
  if (clipShape === 'rect') return 'border-radius:0px;';
  if (clipShape === 'roundRect') return `border-radius:${radiusPx > 0 ? radiusPx : 12}px;`;
  return `border-radius:${Math.max(0, radiusPx)}px;`;
}

function buildTextShadowCss(
  shadow?: FreeformElement['textShadow'],
  glow?: FreeformElement['textGlow'],
): string {
  const parts: string[] = [];
  if (shadow) {
    parts.push(
      `${shadow.offsetX}px ${shadow.offsetY}px ${shadow.blurPx}px ${hexToRgba(shadow.colorHex, shadow.alpha)}`,
    );
  }
  if (glow) {
    parts.push(
      `0 0 ${Math.max(2, Math.round(glow.radiusPx * 1.4))}px ${hexToRgba(glow.colorHex, glow.alpha)}`,
    );
  }
  return parts.length > 0 ? `text-shadow:${parts.join(', ')};` : '';
}

const CSS_GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
]);

export function isSerifFontStack(fontFamily: string): boolean {
  const tokens = (fontFamily || '')
    .split(',')
    .map((p) => p.replace(/['"]/g, '').trim().toLowerCase())
    .filter(Boolean);
  for (const t of tokens) {
    if (t === 'sans-serif' || t === 'ui-sans-serif' || t.includes('sans')) continue;
    if (
      t === 'serif' ||
      t === 'ui-serif' ||
      /\bserif\b|song|ming|georgia|times|fangsong|kaiti|ma\s*shan\s*zheng|garamond|playfair|merriweather/i.test(t)
    ) {
      return true;
    }
  }
  return false;
}

export function quoteCssFontList(raw: string): string {
  return raw
    .split(',')
    .map((part) => part.replace(/['"]/g, '').trim())
    .filter(Boolean)
    .map((name) => {
      const lower = name.toLowerCase();
      if (CSS_GENERIC_FAMILIES.has(lower)) return lower;
      return `'${escapeHtml(name)}'`;
    })
    .join(',');
}

export function buildCssFontStack(fontFamily: string, ds: DesignSystem): string {
  const primary = quoteCssFontList(fontFamily);
  const body = quoteCssFontList(ds.typography.bodyFont);
  const rawList = /ma\s*shan\s*zheng|kaiti/i.test(fontFamily)
    ? ["'KaiTi'", "'STKaiti'", "'FangSong'", "'Noto Serif SC'", 'serif']
    : isSerifFontStack(fontFamily)
      ? [primary, "'Noto Serif SC'", "'Source Han Serif SC'", "'STSong'", "'SimSun'", 'Georgia', 'serif']
      : [primary, body, "'Microsoft YaHei'", "'PingFang SC'", "'Noto Sans SC'", 'sans-serif'];
  const seen = new Set<string>();
  const concrete: string[] = [];
  const generics: string[] = [];
  for (const chunk of rawList) {
    if (!chunk) continue;
    for (const part of chunk.split(',')) {
      const trimmed = part.trim();
      const key = trimmed.replace(/['"]/g, '').toLowerCase();
      if (!trimmed || seen.has(key)) continue;
      seen.add(key);
      if (CSS_GENERIC_FAMILIES.has(key)) {
        generics.push(key);
      } else {
        concrete.push(trimmed);
      }
    }
  }
  return [...concrete, ...generics].join(',');
}

function buildTextSpanStyle(
  run: RichTextRun,
  parentEl: FreeformElement,
  ds: DesignSystem,
): string {
  const parts: string[] = [];
  const fs = run.fontSizePx ?? parentEl.fontSizePx ?? 18;
  const fw = resolveTextWeight({
    fontWeight:
      run.fontWeight ??
      (run.bold !== undefined ? (run.bold ? 700 : 400) : parentEl.fontWeight),
    bold: run.bold ?? parentEl.bold,
  });
  parts.push(`font-size:${fs}px`);
  parts.push(`font-weight:${fw}`);
  if (run.fontFamily) {
    parts.push(`font-family:${buildCssFontStack(run.fontFamily, ds)}`);
  }
  const italic = run.italic ?? parentEl.italic;
  if (italic) parts.push('font-style:italic');
  else if (run.italic === false && parentEl.italic) parts.push('font-style:normal');
  const deco: string[] = [];
  if (run.underline ?? parentEl.underline) deco.push('underline');
  if (run.strike ?? parentEl.strike) deco.push('line-through');
  if (deco.length > 0) parts.push(`text-decoration:${deco.join(' ')}`);
  const ls = run.letterSpacingPx ?? parentEl.letterSpacingPx;
  if (ls !== undefined && Math.abs(ls) > 0.01) {
    parts.push(`letter-spacing:${ls}px`);
  }
  const baseShift = run.baselineShiftPct ?? parentEl.baselineShiftPct;
  if (baseShift !== undefined && Math.abs(baseShift) > 0.5) {
    parts.push(`position:relative;vertical-align:baseline;top:${(-baseShift * 0.01).toFixed(2)}em`);
  }
  const hl = run.highlightHex ?? parentEl.highlightHex;
  if (hl) {
    parts.push(`background:${hl};padding:0 2px;border-radius:2px`);
  }
  const grad = run.gradient ?? parentEl.textGradient;
  if (grad && grad.stops.length >= 2) {
    parts.push(
      `background:${buildGradientStopsCss(grad.stops, grad.angleDeg ?? 180)};-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;display:inline-block`,
    );
  } else {
    const c = run.colorHex ?? parentEl.colorHex ?? ds.palette.textPrimary;
    const a = run.alpha;
    parts.push(`color:${a !== undefined && a < 1 ? hexToRgba(c, a) : c}`);
  }
  const stroke = run.textStroke ?? parentEl.textStroke;
  if (stroke) {
    parts.push(`-webkit-text-stroke:${stroke.widthPx}px ${hexToRgba(stroke.colorHex, stroke.alpha ?? 1)}`);
    parts.push('paint-order:stroke fill');
  }
  const tsCss = buildTextShadowCss(
    run.shadow ?? parentEl.textShadow,
    run.glow ?? parentEl.textGlow,
  );
  if (tsCss) parts.push(tsCss.replace(/;$/, ''));
  return parts.join(';');
}

function renderRichTextParagraphsHtml(
  el: FreeformElement,
  ds: DesignSystem,
): string {
  const defaultAlign = el.align || 'left';
  const defaultLh = el.lineHeightRatio ?? 1.32;
  if (el.paragraphs && el.paragraphs.length > 0) {
    return el.paragraphs
      .map((para, pIdx) => {
        const pAlign = para.align || defaultAlign;
        const pLh = para.lineHeightRatio ?? defaultLh;
        const mb = para.spaceAfterPx ?? (pIdx < (el.paragraphs?.length ?? 0) - 1 ? 2 : 0);
        const mt = para.spaceBeforePx ?? 0;
        const pl = para.indentLeftPx && para.indentLeftPx > 0 ? `padding-left:${Math.round(para.indentLeftPx)}px;` : '';
        const bulletHtml =
          para.bullet && para.bullet !== 'none'
            ? `<span style="margin-right:6px;opacity:0.88;">${para.bullet === 'disc' ? '•' : para.bullet === 'dash' ? '–' : `${pIdx + 1}.`}</span>`
            : '';
        const nextHangingIndent =
          pIdx === 0 && (el.paragraphs?.[1]?.indentLeftPx ?? 0) >= 24
            ? Math.round(el.paragraphs![1].indentLeftPx!)
            : 0;
        const runsHtml = para.runs
          .map((run, rIdx) => {
            let style = buildTextSpanStyle(run, el, ds);
            if (
              nextHangingIndent > 0 &&
              rIdx === 0 &&
              para.runs.length >= 2 &&
              /^(?:[•·●▪▫]\s*|0?\d{1,2}[\s.、:：]*)$/.test((run.text || '').trim())
            ) {
              style += `${style.endsWith(';') ? '' : ';'}display:inline-block;min-width:${nextHangingIndent}px;`;
            }
            return `<span data-pptx-run-idx="${pIdx}:${rIdx}" style="${style}">${formatTextHtml(run.text)}</span>`;
          })
          .join('');
        return `<div data-pptx-para-idx="${pIdx}" style="text-align:${pAlign};line-height:${pLh};margin-top:${mt}px;margin-bottom:${mb}px;${pl}">${bulletHtml}${runsHtml || '&nbsp;'}</div>`;
      })
      .join('');
  }

  // Flat text fallback with full DSL v2 single-style fidelity (gradient, stroke, highlight, baseline)
  const needsInnerSpan = Boolean(
    el.textGradient ||
      el.textStroke ||
      el.highlightHex ||
      (el.baselineShiftPct && Math.abs(el.baselineShiftPct) > 0.5),
  );
  if (needsInnerSpan) {
    const syntheticRun: RichTextRun = {
      text: el.text || '',
      fontSizePx: el.fontSizePx,
      fontWeight: el.fontWeight,
      bold: el.bold,
      italic: el.italic,
      underline: el.underline,
      strike: el.strike,
      colorHex: el.colorHex,
      letterSpacingPx: el.letterSpacingPx,
      baselineShiftPct: el.baselineShiftPct,
      highlightHex: el.highlightHex,
      gradient: el.textGradient,
      textStroke: el.textStroke,
      shadow: el.textShadow,
      glow: el.textGlow,
    };
    const style = buildTextSpanStyle(syntheticRun, el, ds);
    return `<div style="width:100%;"><span style="${style}">${formatTextHtml(el.text || '')}</span></div>`;
  }
  return `<div style="width:100%;">${formatTextHtml(el.text || '')}</div>`;
}

function renderFreeformElementHtml(
  el: FreeformElement,
  ds: DesignSystem,
  assets?: DeckAssetLibrary,
  isMasterChromeEl = false,
  inlineEditPath?: string,
  allElements?: FreeformElement[],
): string {
  if (el.hidden) return '';
  const transformCss = buildFreeformElementTransformCss(el);
  const transformAttr = transformCss ? `transform:${transformCss};transform-origin:center center;` : '';
  const baseStyle = `position:absolute;left:${el.x}px;top:${el.y}px;width:${el.w}px;height:${el.h}px;z-index:${el.zIndex ?? 1};opacity:${el.opacity ?? 1};${transformAttr}`;

  if (el.kind === 'image') {
    const resolved = resolveElementAssetSrc(el, assets);
    if (!resolved.src) return '';
    const r = el.radiusPx ?? 0;
    const clipCss = resolveImageClipCss(el.clipShape, r);
    const isPolygonClip = el.clipShape === 'diamond' || el.clipShape === 'hexagon';
    const imgBorderCss =
      el.borderHex && (el.borderWidthPx ?? 1) > 0
        ? `border:${el.borderWidthPx ?? 1}px ${el.borderDash === 'dashed' ? 'dashed' : el.borderDash === 'dotted' ? 'dotted' : 'solid'} ${el.borderAlpha !== undefined && el.borderAlpha < 1 ? hexToRgba(el.borderHex, el.borderAlpha) : el.borderHex};`
        : '';
    const imgShadowCss = buildFreeformShapeShadowCss(el);
    const imgDropShadowFilter = isPolygonClip ? buildSvgDropShadowFilterCss(el) : undefined;
    const svgAttr =
      resolved.svgMarkup && resolved.svgMarkup.length <= 16000
        ? `data-pptx-svg-markup="${escapeHtml(resolved.svgMarkup)}"`
        : '';
    const refAttr = resolved.assetRef
      ? `data-pptx-asset-ref="${escapeHtml(resolved.assetRef)}"`
      : '';
    const crop = el.cropRect;
    const hasCrop =
      crop &&
      (crop.left > 0.001 || crop.top > 0.001 || crop.right > 0.001 || crop.bottom > 0.001) &&
      crop.left + crop.right < 0.96 &&
      crop.top + crop.bottom < 0.96;

    if (hasCrop && crop) {
      const dims = readRasterImageDimensions(resolved.src);
      const effCrop = dims
        ? (computeCoverSrcRect(dims.width, dims.height, Math.max(4, el.w), Math.max(4, el.h), crop) ?? crop)
        : crop;
      const visW = Math.max(0.05, 1 - effCrop.left - effCrop.right);
      const visH = Math.max(0.05, 1 - effCrop.top - effCrop.bottom);
      const imgW = (100 / visW).toFixed(3);
      const imgH = (100 / visH).toFixed(3);
      const ml = (-(effCrop.left / visW) * 100).toFixed(3);
      const mt = (-(effCrop.top / visH) * 100).toFixed(3);
      if (isPolygonClip && imgDropShadowFilter) {
        return `<div style="${baseStyle}filter:${imgDropShadowFilter};"><div
          data-pptx-type="image"
          data-pptx-el-id="${escapeHtml(el.id)}"
          ${isMasterChromeEl ? 'data-pptx-master-chrome="true"' : 'data-pptx-freeform-el="true"'}
          data-pptx-z="${el.zIndex ?? 1}"
          data-pptx-img-role="illustration"
          data-pptx-fit="${el.fit || 'cover'}"
          data-pptx-radius="${r}"
          ${refAttr}
          ${svgAttr}
          style="position:relative;width:100%;height:100%;overflow:hidden;${clipCss}"
        ><img src="${resolved.src}" alt="" style="position:absolute;left:${ml}%;top:${mt}%;width:${imgW}%;height:${imgH}%;max-width:none;max-height:none;object-fit:cover;display:block;" /></div></div>`;
      }
      return `<div
        data-pptx-type="image"
        data-pptx-el-id="${escapeHtml(el.id)}"
        ${isMasterChromeEl ? 'data-pptx-master-chrome="true"' : 'data-pptx-freeform-el="true"'}
        data-pptx-z="${el.zIndex ?? 1}"
        data-pptx-img-role="illustration"
        data-pptx-fit="${el.fit || 'cover'}"
        data-pptx-radius="${r}"
        ${refAttr}
        ${svgAttr}
        style="${baseStyle}overflow:hidden;${clipCss}${imgBorderCss}${imgShadowCss ? `box-shadow:${imgShadowCss};` : ''}"
      ><img src="${resolved.src}" alt="" style="position:absolute;left:${ml}%;top:${mt}%;width:${imgW}%;height:${imgH}%;max-width:none;max-height:none;object-fit:cover;display:block;" /></div>`;
    }

    if (isPolygonClip && imgDropShadowFilter) {
      return `<div style="${baseStyle}filter:${imgDropShadowFilter};"><img
        data-pptx-type="image"
        data-pptx-el-id="${escapeHtml(el.id)}"
        ${isMasterChromeEl ? 'data-pptx-master-chrome="true"' : 'data-pptx-freeform-el="true"'}
        data-pptx-z="${el.zIndex ?? 1}"
        data-pptx-img-role="illustration"
        data-pptx-fit="${el.fit || 'contain'}"
        data-pptx-radius="${r}"
        ${refAttr}
        ${svgAttr}
        src="${resolved.src}"
        alt=""
        style="width:100%;height:100%;object-fit:${el.fit || 'contain'};${clipCss}display:block;"
      /></div>`;
    }

    return `<img
      data-pptx-type="image"
      data-pptx-el-id="${escapeHtml(el.id)}"
      ${isMasterChromeEl ? 'data-pptx-master-chrome="true"' : 'data-pptx-freeform-el="true"'}
      data-pptx-z="${el.zIndex ?? 1}"
      data-pptx-img-role="illustration"
      data-pptx-fit="${el.fit || 'contain'}"
      data-pptx-radius="${r}"
      ${refAttr}
      ${svgAttr}
      src="${resolved.src}"
      alt=""
      style="${baseStyle}object-fit:${el.fit || 'contain'};${clipCss}${imgBorderCss}${imgShadowCss ? `box-shadow:${imgShadowCss};` : ''}display:block;"
    />`;
  }

  if (el.kind === 'shape') {
    const isHollow = el.fill?.type === 'none';
    const isBackdropSlice = el.fill?.type === 'backdrop-blur-slice';
    const fill = isHollow
      ? 'transparent'
      : el.fill?.type === 'solid'
        ? el.fill.colorHex
        : el.fillHex || ds.palette.surface;
    const mat = resolveGlassMaterial(el, ds);
    const shapeKind =
      el.shapeKind || ((el.radiusPx ?? 0) > 0 ? 'roundRect' : 'rect');
    const pillMaxR = Math.max(0, Math.min(el.w, el.h) / 2);
    const resolvedRadiusPx = resolveShapeRadiusPx(shapeKind, el.w, el.h, el.radiusPx);
    const isFullPill = shapeKind === 'pill' && resolvedRadiusPx >= pillMaxR;
    const r =
      shapeKind === 'pill'
        ? isFullPill
          ? Math.round(pillMaxR)
          : Number(resolvedRadiusPx.toFixed(1))
        : shapeKind === 'ellipse'
          ? Math.round(pillMaxR)
          : shapeKind === 'rect'
            ? 0
            : (el.radiusPx ?? 0);
    const radiusCss =
      shapeKind === 'ellipse'
        ? '50%'
        : isFullPill
          ? '9999px'
          : `${r}px`;
    const hasBorderGradient = Boolean(mat.borderGradientStops && mat.borderGradientStops.length >= 2);
    const cssBorderStyle =
      el.borderDash === 'dashed'
        ? 'dashed'
        : el.borderDash === 'dotted'
          ? 'dotted'
          : 'solid';
    const resolvedBorderColor =
      el.borderHex && el.borderAlpha !== undefined && el.borderAlpha < 1
        ? hexToRgba(el.borderHex, el.borderAlpha)
        : el.borderHex;
    const borderCss =
      !hasBorderGradient && resolvedBorderColor && mat.borderWidthPx
        ? `border:${mat.borderWidthPx}px ${cssBorderStyle} ${resolvedBorderColor};`
        : '';
    const bgCss = buildFreeformShapeBackgroundCss(el, ds);
    const shadowCss = buildFreeformShapeShadowCss(el, ds);
    const customPath = resolveFreeformShapePath(el);
    const resolvedSvg = el.svgMarkup || (el.assetRef && assets?.[el.assetRef]?.svgMarkup);

    const dataAttrs = [
      `data-pptx-type="shape"`,
      `data-pptx-el-id="${escapeHtml(el.id)}"`,
      isMasterChromeEl ? `data-pptx-master-chrome="true"` : `data-pptx-freeform-el="true"`,
      `data-pptx-z="${el.zIndex ?? 1}"`,
      `data-pptx-skip-children="true"`,
      `data-pptx-shape-kind="${shapeKind}"`,
      customPath ? `data-pptx-svg-path="${escapeHtml(customPath)}"` : '',
      !customPath && resolvedSvg && resolvedSvg.length <= 16000
        ? `data-pptx-svg-markup="${escapeHtml(resolvedSvg)}"`
        : '',
      `data-pptx-fill="${fill}"`,
      `data-pptx-alpha="${el.opacity ?? 1}"`,
      el.borderHex ? `data-pptx-border="${el.borderHex}"` : '',
      mat.borderWidthPx ? `data-pptx-border-width="${mat.borderWidthPx}"` : '',
      `data-pptx-radius="${r}"`,
      el.gradientFrom ? `data-pptx-gradient-from="${el.gradientFrom}"` : '',
      el.gradientTo ? `data-pptx-gradient-to="${el.gradientTo}"` : '',
      `data-pptx-gradient-angle="${mat.gradientAngle}"`,
      mat.gradientStops && mat.gradientStops.length >= 2
        ? `data-pptx-gradient-stops="${escapeHtml(JSON.stringify(mat.gradientStops))}"`
        : '',
      mat.shadow ? `data-pptx-shadow="${escapeHtml(JSON.stringify(mat.shadow))}"` : '',
      mat.surfacePreset ? `data-pptx-surface-preset="${mat.surfacePreset}"` : '',
      hasBorderGradient && mat.borderGradientStops
        ? `data-pptx-border-gradient-stops="${escapeHtml(JSON.stringify(mat.borderGradientStops))}" data-pptx-border-gradient-angle="${mat.borderGradientAngle}"`
        : '',
      mat.specularHighlight ? `data-pptx-specular-highlight="true"` : '',
      mat.bottomGlowHex
        ? `data-pptx-bottom-glow-hex="${mat.bottomGlowHex}" data-pptx-bottom-glow-alpha="${mat.bottomGlowAlpha}"`
        : '',
    ]
      .filter(Boolean)
      .join(' ');

    if (customPath) {
      const safeSvgId = el.id.replace(/[^a-zA-Z0-9_-]/g, '_');
      const gid = `sg_${safeSvgId}`;
      const borderGid = `sg_bdr_${safeSvgId}`;
      const specGid = `sg_spec_${safeSvgId}`;
      const isRadialFill = el.fill?.type === 'radial' && el.fill.stops.length >= 2;
      const stops =
        el.fill?.type === 'linear' && el.fill.stops.length >= 2
          ? el.fill.stops
          : el.fill?.type === 'radial' && el.fill.stops.length >= 2
            ? el.fill.stops
            : mat.gradientStops && mat.gradientStops.length >= 2
              ? mat.gradientStops
              : el.gradientFrom && el.gradientTo
                ? [
                    { pos: 0, colorHex: el.gradientFrom, alpha: 1 },
                    { pos: 100, colorHex: el.gradientTo, alpha: 1 },
                  ]
                : null;
      const isArcOpen = shapeKind === 'arc';
      const fillAttr =
        isHollow || isArcOpen
          ? 'none'
          : stops
            ? `url(#${gid})`
            : fill;
      const fillOpacityAttr =
        !isHollow && !isArcOpen && !stops && (el.fill?.type === 'solid' ? el.fill.alpha : el.fillAlpha) !== undefined
          ? `fill-opacity="${el.fill?.type === 'solid' ? (el.fill.alpha ?? 1) : (el.fillAlpha ?? 1)}"`
          : '';
      const fillRuleAttr = shapeKind === 'donut' ? 'fill-rule="evenodd"' : '';
      const gradAngle =
        el.fill?.type === 'linear' ? (el.fill.angleDeg ?? mat.gradientAngle) : mat.gradientAngle;
      const svgRotDeg = (((gradAngle - 90) % 360) + 360) % 360;
      const borderRotDeg = (((mat.borderGradientAngle - 90) % 360) + 360) % 360;

      const defParts: string[] = [];
      if (stops && !isHollow && !isArcOpen) {
        if (isRadialFill && el.fill?.type === 'radial') {
          const cx = `${Math.round((el.fill.centerX ?? 0.5) * 100)}%`;
          const cy = `${Math.round((el.fill.centerY ?? 0.5) * 100)}%`;
          defParts.push(
            `<radialGradient id="${gid}" cx="${cx}" cy="${cy}" r="60%">${stops
              .slice()
              .sort((a, b) => a.pos - b.pos)
              .map(
                (s) =>
                  `<stop offset="${s.pos}%" stop-color="${s.colorHex}" stop-opacity="${s.alpha ?? 1}" />`,
              )
              .join('')}</radialGradient>`,
          );
        } else {
          defParts.push(
            `<linearGradient id="${gid}" x1="0%" y1="0%" x2="100%" y2="0%" gradientTransform="rotate(${svgRotDeg} .5 .5)">${stops
              .slice()
              .sort((a, b) => a.pos - b.pos)
              .map(
                (s) =>
                  `<stop offset="${s.pos}%" stop-color="${s.colorHex}" stop-opacity="${s.alpha ?? 1}" />`,
              )
              .join('')}</linearGradient>`,
          );
        }
      }
      if (hasBorderGradient && mat.borderGradientStops) {
        defParts.push(
          `<linearGradient id="${borderGid}" x1="0%" y1="0%" x2="100%" y2="0%" gradientTransform="rotate(${borderRotDeg} .5 .5)">${mat.borderGradientStops
            .slice()
            .sort((a, b) => a.pos - b.pos)
            .map(
              (s) =>
                `<stop offset="${s.pos}%" stop-color="${s.colorHex}" stop-opacity="${s.alpha ?? 1}" />`,
            )
            .join('')}</linearGradient>`,
        );
      }
      if (mat.specularHighlight && !isHollow && !isArcOpen) {
        defParts.push(
          `<linearGradient id="${specGid}" x1="0%" y1="0%" x2="100%" y2="0%" gradientTransform="rotate(45 .5 .5)"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0" /><stop offset="32%" stop-color="#FFFFFF" stop-opacity="0" /><stop offset="47%" stop-color="#FFFFFF" stop-opacity="0.2" /><stop offset="58%" stop-color="#FFFFFF" stop-opacity="0.06" /><stop offset="72%" stop-color="#FFFFFF" stop-opacity="0" /><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0" /></linearGradient>`,
        );
      }
      const gradDefs = defParts.length > 0 ? `<defs>${defParts.join('')}</defs>` : '';

      const dashSvgAttr =
        el.borderDash === 'dashed'
          ? 'stroke-dasharray="6 4"'
          : el.borderDash === 'dotted'
            ? 'stroke-dasharray="2 3"'
            : '';
      const strokeAttr = hasBorderGradient
        ? `stroke="url(#${borderGid})" stroke-width="${Math.max(1, mat.borderWidthPx ?? 1.5)}" ${dashSvgAttr} vector-effect="non-scaling-stroke"`
        : el.borderHex && (mat.borderWidthPx || isArcOpen)
          ? `stroke="${resolvedBorderColor || el.borderHex}" stroke-width="${Math.max(1, mat.borderWidthPx ?? (isArcOpen ? 3 : 1))}" ${dashSvgAttr} vector-effect="non-scaling-stroke" stroke-linecap="round"`
          : isArcOpen
            ? `stroke="${el.fillHex || ds.palette.accent}" stroke-width="3" stroke-linecap="round" vector-effect="non-scaling-stroke"`
            : '';

      const bottomGlowHtml = mat.bottomGlowHex
        ? (() => {
            const glowH = resolveBottomGlowHeight(el.h);
            return `<div style="position:absolute;left:12%;right:12%;bottom:${Math.round(-glowH * 0.34)}px;height:${glowH}px;border-radius:9999px;pointer-events:none;z-index:-1;filter:blur(8px);background:${buildBottomGlowGradientCss(mat.bottomGlowHex, mat.bottomGlowAlpha)};"></div>`;
          })()
        : '';

      const buildShapeAccentBarHtml = (): string => {
        if (!el.accentBar) return '';
        const ab = el.accentBar;
        const abBg = ab.gradientTo
          ? `linear-gradient(${ab.side === 'left' || ab.side === 'right' ? '180deg' : '90deg'}, ${ab.colorHex}, ${ab.gradientTo})`
          : ab.colorHex;
        const inset = ab.insetPx ?? 0;
        const abPos =
          ab.side === 'left'
            ? `left:${inset}px;top:${inset}px;bottom:${inset}px;width:${ab.widthPx}px;`
            : ab.side === 'right'
              ? `right:${inset}px;top:${inset}px;bottom:${inset}px;width:${ab.widthPx}px;`
              : ab.side === 'bottom'
                ? `left:${inset}px;right:${inset}px;bottom:${inset}px;height:${ab.widthPx}px;`
                : `left:${inset}px;right:${inset}px;top:${inset}px;height:${ab.widthPx}px;`;
        return `<div style="position:absolute;${abPos}border-radius:${ab.radiusPx ?? 0}px;background:${abBg};pointer-events:none;z-index:3;"></div>`;
      };

      const svgFilterCss = buildSvgDropShadowFilterCss(el, ds);
      return `<div ${dataAttrs} data-surface-preset="${mat.surfacePreset || 'flat'}" style="${baseStyle}">
        ${bottomGlowHtml}
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" width="100%" height="100%" style="position:relative;display:block;overflow:visible;${svgFilterCss ? `filter:${svgFilterCss};` : ''}">
          ${gradDefs}
          <path d="${escapeHtml(customPath)}" fill="${fillAttr}" ${fillOpacityAttr} ${fillRuleAttr} ${strokeAttr} />
          ${mat.specularHighlight && !isHollow && !isArcOpen ? `<path d="${escapeHtml(customPath)}" fill="url(#${specGid})" stroke="none" />` : ''}
        </svg>
        ${buildShapeAccentBarHtml()}
      </div>`;
    }

    if (resolvedSvg && !el.fillHex && !el.fill && !mat.isGlass) {
      return `<div ${dataAttrs} style="${baseStyle}">${resolvedSvg}</div>`;
    }

    const glassOverlays: string[] = [];
    // P0 #3: bottomGlow placed underneath card & border (z-index:-1, first child)
    if (mat.bottomGlowHex) {
      const glowH = resolveBottomGlowHeight(el.h);
      glassOverlays.push(
        `<div style="position:absolute;left:12%;right:12%;bottom:${Math.round(-glowH * 0.34)}px;height:${glowH}px;border-radius:9999px;pointer-events:none;z-index:-1;filter:blur(8px);background:${buildBottomGlowGradientCss(mat.bottomGlowHex, mat.bottomGlowAlpha)};"></div>`,
      );
    }
    if (isBackdropSlice && el.fill?.type === 'backdrop-blur-slice' && el.fill.sliceDataUrl) {
      glassOverlays.push(
        `<img src="${el.fill.sliceDataUrl}" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:inherit;pointer-events:none;z-index:0;" />`,
      );
      if (el.fill.tintHex) {
        glassOverlays.push(
          `<div style="position:absolute;inset:0;border-radius:inherit;pointer-events:none;z-index:0;background:${hexToRgba(el.fill.tintHex, el.fill.tintAlpha ?? 0.22)};"></div>`,
        );
      }
    }
    if (mat.specularHighlight && !isHollow) {
      glassOverlays.push(
        `<div style="position:absolute;inset:0;border-radius:inherit;overflow:hidden;pointer-events:none;z-index:1;background:linear-gradient(135deg, rgba(255,255,255,0) 32%, rgba(255,255,255,0.20) 47%, rgba(255,255,255,0.06) 58%, rgba(255,255,255,0) 72%);"></div>`,
      );
    }
    if (hasBorderGradient && mat.borderGradientStops) {
      const bw = Math.max(1, mat.borderWidthPx ?? 1.5);
      const borderGradCss = buildGradientStopsCss(mat.borderGradientStops, mat.borderGradientAngle);
      glassOverlays.push(
        `<div style="position:absolute;inset:0;border-radius:inherit;padding:${bw}px;pointer-events:none;z-index:2;background:${borderGradCss};-webkit-mask:linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);-webkit-mask-composite:xor;mask-composite:exclude;"></div>`,
      );
    }
    if (el.accentBar) {
      const ab = el.accentBar;
      const abBg = ab.gradientTo
        ? `linear-gradient(${ab.side === 'left' || ab.side === 'right' ? '180deg' : '90deg'}, ${ab.colorHex}, ${ab.gradientTo})`
        : ab.colorHex;
      const inset = ab.insetPx ?? 0;
      const abPos =
        ab.side === 'left'
          ? `left:${inset}px;top:${inset}px;bottom:${inset}px;width:${ab.widthPx}px;`
          : ab.side === 'right'
            ? `right:${inset}px;top:${inset}px;bottom:${inset}px;width:${ab.widthPx}px;`
            : ab.side === 'bottom'
              ? `left:${inset}px;right:${inset}px;bottom:${inset}px;height:${ab.widthPx}px;`
              : `left:${inset}px;right:${inset}px;top:${inset}px;height:${ab.widthPx}px;`;
      glassOverlays.push(
        `<div style="position:absolute;${abPos}border-radius:${ab.radiusPx ?? 0}px;background:${abBg};pointer-events:none;z-index:3;"></div>`,
      );
    }

    const effectiveFillAlpha =
      el.fill?.type === 'solid'
        ? (el.fill.alpha ?? el.fillAlpha ?? 1)
        : (el.fillAlpha ?? 1);
    const hasTranslucentGlassFill =
      Boolean(mat.gradientStops && mat.gradientStops.length >= 2) ||
      effectiveFillAlpha < 0.95;
    const glassBlurCss =
      mat.isGlass && !isBackdropSlice && !isHollow && hasTranslucentGlassFill
        ? 'backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);'
        : '';
    const softEdgeCss =
      el.softEdgePx && el.softEdgePx > 0
        ? `filter:blur(${Math.min(18, el.softEdgePx * 0.5)}px);`
        : '';

    return `<div
      ${dataAttrs}
      style="${baseStyle}background:${isBackdropSlice ? 'transparent' : bgCss};${borderCss}border-radius:${radiusCss};${glassBlurCss}${softEdgeCss}${shadowCss ? `box-shadow:${shadowCss};` : ''}"
    >${glassOverlays.join('')}</div>`;
  }

  if (el.kind === 'line' || el.kind === 'connector') {
    const hasPoints = Boolean(el.points && el.points.length >= 2);
    const connectorType = hasPoints ? 'polyline' : el.connectorType || 'straight';
    const isBentOrCurved = connectorType === 'elbow' || connectorType === 'curved';
    const rawDir =
      el.lineDirection ||
      (isBentOrCurved && el.w >= 12 && el.h >= 12
        ? 'diag-down'
        : el.h > el.w * 2
          ? 'vertical'
          : 'horizontal');
    const dir =
      !hasPoints && !isBentOrCurved && rawDir === 'horizontal' && el.h > el.w * 2
        ? 'vertical'
        : !hasPoints && !isBentOrCurved && rawDir === 'vertical' && el.w > el.h * 2
          ? 'horizontal'
          : rawDir;
    const pathD = resolveConnectorSvgPath(el.w, el.h, dir, connectorType, el.points);
    const isNeutralThinDivider =
      el.kind === 'line' &&
      !hasPoints &&
      ((el.w <= 4 && el.h >= 32) || (el.h <= 4 && el.w >= 120));
    const stroke =
      el.borderHex ||
      el.colorHex ||
      el.fillHex ||
      (isNeutralThinDivider ? ds.palette.border : ds.palette.accent);
    const strokeW = Math.max(1, el.borderWidthPx ?? 2);
    const lStyle = el.lineStyle || 'solid';
    const startArrow = el.startArrow || 'none';
    const endArrow = el.endArrow || (el.kind === 'connector' && !hasPoints ? 'triangle' : 'none');
    const dashAttr =
      lStyle === 'dashed'
        ? `stroke-dasharray="${strokeW * 3} ${strokeW * 2}"`
        : lStyle === 'dotted'
          ? `stroke-dasharray="${strokeW} ${strokeW * 1.5}"`
          : '';
    const midStart = `ms_${escapeHtml(el.id)}`;
    const midEnd = `me_${escapeHtml(el.id)}`;
    const buildMarker = (mid: string, kind: string, isStart: boolean) => {
      if (kind === 'none') return '';
      if (kind === 'oval') {
        return `<marker id="${mid}" markerWidth="6" markerHeight="6" refX="3" refY="3" orient="auto"><circle cx="3" cy="3" r="2.2" fill="${stroke}"/></marker>`;
      }
      const d = isStart ? 'M 9 1 L 1 5 L 9 9 Z' : 'M 1 1 L 9 5 L 1 9 Z';
      return `<marker id="${mid}" markerWidth="10" markerHeight="10" refX="${isStart ? 2 : 8}" refY="5" orient="auto" markerUnits="strokeWidth"><path d="${d}" fill="${stroke}"/></marker>`;
    };
    const joinStyle = hasPoints ? 'miter' : 'round';
    const capStyle = hasPoints ? 'square' : 'round';

    return `<div
      data-pptx-type="line"
      data-pptx-el-id="${escapeHtml(el.id)}"
      ${isMasterChromeEl ? 'data-pptx-master-chrome="true"' : 'data-pptx-freeform-el="true"'}
      data-pptx-z="${el.zIndex ?? 1}"
      data-pptx-skip-children="true"
      data-pptx-stroke="${stroke}"
      data-pptx-stroke-width="${strokeW}"
      data-pptx-line-style="${lStyle}"
      data-pptx-line-dir="${dir}"
      data-pptx-arrow-start="${startArrow}"
      data-pptx-arrow-end="${endArrow}"
      data-pptx-alpha="${el.opacity ?? 1}"
      style="${baseStyle}pointer-events:none;"
    >
      <svg width="100%" height="100%" style="display:block;overflow:visible;">
        <defs>
          ${buildMarker(midStart, startArrow, true)}
          ${buildMarker(midEnd, endArrow, false)}
        </defs>
        <path
          d="${pathD}"
          fill="none"
          stroke="${stroke}" stroke-width="${strokeW}" stroke-linecap="${capStyle}" stroke-linejoin="${joinStyle}"
          ${dashAttr}
          ${startArrow !== 'none' ? `marker-start="url(#${midStart})"` : ''}
          ${endArrow !== 'none' ? `marker-end="url(#${midEnd})"` : ''}
        />
      </svg>
    </div>`;
  }

  if (el.kind === 'chart' && el.chart) {
    const showTitle = shouldShowInlineChartTitle(el, allElements);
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
    const surfaceBgHex = enclosingCard
      ? enclosingCard.fill?.type === 'solid'
        ? enclosingCard.fill.colorHex
        : enclosingCard.fillHex
      : undefined;
    return `<div
      data-pptx-type="chart"
      data-pptx-el-id="${escapeHtml(el.id)}"
      ${isMasterChromeEl ? 'data-pptx-master-chrome="true"' : 'data-pptx-freeform-el="true"'}
      data-pptx-z="${el.zIndex ?? 0}"
      data-pptx-skip-children="true"
      style="${baseStyle}display:flex;align-items:center;justify-content:center;"
    >${renderSvgChartPreview(el.chart, ds, Math.max(240, Math.round(el.w)), Math.max(160, Math.round(el.h)), { showTitle, surfaceBgHex })}</div>`;
  }

  if (el.kind === 'table' && el.table) {
    const t = el.table;
    const st = t.style;
    const effectiveNoHeaderRow = Boolean(st?.noHeaderRow || t.headers.length === 0);
    const colCount =
      t.headers.length > 0
        ? t.headers.length
        : Math.max(1, ...t.rows.map((r) => r.length));
    const borderHex = st?.borderHex || ds.palette.border;
    const borderW = st?.borderWidthPx ?? 1;
    const cellFill = st?.cellFillHex || ds.palette.surface;
    const altFill = st?.altRowFillHex || (st?.cellFillHex ? st.cellFillHex : ds.palette.surfaceAlt);
    const hdrFill = st?.headerFillHex || ds.palette.surfaceAlt;
    const txtColor = st?.textColorHex || ds.palette.textPrimary;
    const hdrTxtColor = st?.headerTextColorHex
      ? ensureContrastCss(st.headerTextColorHex, hdrFill, false)
      : ensureContrastCss(txtColor, hdrFill, true);
    const hiHdrTxtColor = ensureContrastCss(ds.isDark ? '#0B0D12' : '#FFFFFF', ds.palette.accent, true);
    const rawBodyRows = effectiveNoHeaderRow
      ? t.headers.length > 0
        ? [t.headers, ...t.rows]
        : t.rows
      : t.rows;
    const bodyRows = rawBodyRows.map((row) =>
      Array.from({ length: colCount }, (_, ci) => String(row?.[ci] ?? '')),
    );
    const totalRows = effectiveNoHeaderRow ? bodyRows.length : 1 + bodyRows.length;
    const rowH = el.h / Math.max(2, totalRows);
    const colWidthsPct = resolveTableColumnWidthsPct(t);
    const resolveColAlign = (ci: number): 'left' | 'center' | 'right' => {
      const explicit = st?.colAligns?.[ci];
      if (explicit === 'left' || explicit === 'center' || explicit === 'right') return explicit;
      return effectiveNoHeaderRow ? 'center' : ci === 0 ? 'left' : 'center';
    };
    const colW = el.w / Math.max(1, colCount);
    const padV = st?.cellPaddingPx !== undefined ? st.cellPaddingPx : Math.max(4, Math.min(12, Math.round(rowH * 0.14)));
    const padH = st?.cellPaddingPx !== undefined ? st.cellPaddingPx : Math.max(8, Math.min(18, Math.round(colW * 0.045)));
    const padTbl = st?.cellPaddingPx !== undefined ? `${st.cellPaddingPx}px` : `${padV}px ${padH}px`;
    let fsTbl: number;
    if (st?.fontSizePx !== undefined) {
      fsTbl = st.fontSizePx;
    } else {
      fsTbl =
        rowH >= 48
          ? Math.round(Math.max(16, Math.min(22, rowH * 0.24)))
          : Math.round(Math.max(12, Math.min(16, rowH * 0.34)));
      const availCellH = Math.max(16, rowH - padV * 2);
      const cellEntries: Array<{ txt: string; ci: number }> = [
        ...(effectiveNoHeaderRow
          ? []
          : t.headers.map((h, ci) => ({ txt: String(h ?? ''), ci }))),
        ...bodyRows.flatMap((r) => r.map((c, ci) => ({ txt: c, ci }))),
      ];
      while (fsTbl > 12) {
        let overflows = false;
        for (const { txt, ci } of cellEntries) {
          const thisColW = (el.w * (colWidthsPct[ci] ?? 100 / colCount)) / 100;
          const availCellW = Math.max(48, thisColW - padH * 2);
          let units = 0;
          for (const ch of txt) {
            units += /[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f]/.test(ch) ? 1.02 : 0.58;
          }
          const lines = Math.max(1, Math.ceil((units * fsTbl) / availCellW));
          if (lines * fsTbl * 1.38 > availCellH) {
            overflows = true;
            break;
          }
        }
        if (!overflows) break;
        fsTbl--;
      }
    }
    const fsHdr = Math.min(28, fsTbl + (fsTbl >= 18 ? 2 : 1));
    const colgroupHtml = `<colgroup>${colWidthsPct.map((pct) => `<col style="width:${pct}%;"/>`).join('')}</colgroup>`;
    const rowHeightPct = Number((100 / Math.max(1, totalRows)).toFixed(2));
    const cellBorderCss = st?.allBorders
      ? `border:${borderW}px solid ${borderHex};`
      : `border-bottom:${borderW}px solid ${borderHex};`;
    return `<div
      data-pptx-type="table"
      data-pptx-el-id="${escapeHtml(el.id)}"
      ${isMasterChromeEl ? 'data-pptx-master-chrome="true"' : 'data-pptx-freeform-el="true"'}
      data-pptx-z="${el.zIndex ?? 0}"
      data-pptx-skip-children="true"
      style="${baseStyle}display:flex;flex-direction:column;"
    >
      <table style="width:100%;height:100%;border-collapse:collapse;font-size:${fsTbl}px;table-layout:fixed;${st?.allBorders ? `border:${borderW}px solid ${borderHex};` : ''}">
        ${colgroupHtml}
        ${
          effectiveNoHeaderRow
            ? ''
            : `<thead>
          <tr style="height:${rowHeightPct}%;">${t.headers.map((h, ci) => `<th style="padding:${padTbl};background:${t.highlightCol === ci ? ds.palette.accent : hdrFill};color:${t.highlightCol === ci ? hiHdrTxtColor : hdrTxtColor};font-size:${fsHdr}px;font-weight:700;line-height:1.35;vertical-align:middle;text-align:${resolveColAlign(ci)};${st?.allBorders ? `border:${borderW}px solid ${borderHex};` : ''}">${escapeHtml(String(h ?? ''))}</th>`).join('')}</tr>
        </thead>`
        }
        <tbody>
          ${bodyRows.map((r, ri) => `<tr style="height:${rowHeightPct}%;">${r.map((c, ci) => { const cBg = t.highlightCol === ci ? ds.palette.accentSoft : ri % 2 === 1 ? altFill : cellFill; return `<td style="padding:${padTbl};background:${cBg};color:${ensureContrastCss(txtColor, cBg)};font-size:${fsTbl}px;font-weight:${!effectiveNoHeaderRow && (ci === 0 || t.highlightCol === ci) ? '600' : '400'};line-height:1.4;vertical-align:middle;text-align:${resolveColAlign(ci)};${cellBorderCss}">${escapeHtml(c)}</td>`; }).join('')}</tr>`).join('')}
        </tbody>
      </table>
    </div>`;
  }

  // Text element (DSL v2 Rich Text + flex valign + padding + weight + letterSpacing)
  const fs = el.fontSizePx ?? 18;
  const lh = el.lineHeightRatio ?? 1.32;
  const color = el.colorHex || ds.palette.textPrimary;
  const weight = resolveTextWeight(el);
  const align = el.align || 'left';
  const valign = el.valign || 'top';
  const justifyContent =
    valign === 'middle' ? 'center' : valign === 'bottom' ? 'flex-end' : 'flex-start';
  const pad = resolveTextPadding(el.paddingPx);
  const padCss =
    pad.top || pad.right || pad.bottom || pad.left
      ? `padding:${pad.top}px ${pad.right}px ${pad.bottom}px ${pad.left}px;`
      : '';
  const fontCss = el.fontFamily
    ? `font-family:${buildCssFontStack(el.fontFamily, ds)};`
    : '';
  const hasRichParagraphs = Boolean(el.paragraphs && el.paragraphs.length > 0);
  const italicCss = !hasRichParagraphs && el.italic ? 'font-style:italic;' : '';
  const decoList: string[] = [];
  if (!hasRichParagraphs) {
    if (el.underline) decoList.push('underline');
    if (el.strike) decoList.push('line-through');
  }
  const decoCss = decoList.length > 0 ? `text-decoration:${decoList.join(' ')};` : '';
  const lsCss =
    el.letterSpacingPx !== undefined && Math.abs(el.letterSpacingPx) > 0.01
      ? `letter-spacing:${el.letterSpacingPx}px;`
      : '';
  // When inner rich spans already carry textShadow/textGlow (via paragraphs or needsInnerSpan), do not double-apply on outer div!
  const shadowAppliedOnInnerSpan = Boolean(
    (el.paragraphs && el.paragraphs.length > 0) ||
      el.textGradient ||
      el.textStroke ||
      el.highlightHex ||
      (el.baselineShiftPct && Math.abs(el.baselineShiftPct) > 0.5),
  );
  const textShadowCss = shadowAppliedOnInnerSpan ? '' : buildTextShadowCss(el.textShadow, el.textGlow);
  const verticalCss = el.verticalText
    ? 'writing-mode:vertical-rl;text-orientation:upright;align-items:flex-start;justify-content:flex-start;'
    : `flex-direction:column;justify-content:${justifyContent};`;

  return `<div
    ${inlineEditPath ? `data-edit-path="${escapeHtml(inlineEditPath)}"` : ''}
    data-pptx-type="text"
    data-pptx-el-id="${escapeHtml(el.id)}"
    ${isMasterChromeEl ? 'data-pptx-master-chrome="true"' : 'data-pptx-freeform-el="true"'}
    data-pptx-z="${el.zIndex ?? 1}"
    data-pptx-role="body"
    data-pptx-align="${align}"
    data-pptx-valign="${valign}"
    data-pptx-shrinkable="false"
    style="${baseStyle}display:flex;${verticalCss}${padCss}${fontCss}font-size:${fs}px;font-weight:${weight};${italicCss}${decoCss}${lsCss}${textShadowCss}color:${color};line-height:${lh};text-align:${align};word-break:break-word;"
  >${renderRichTextParagraphsHtml(el, ds)}</div>`;
}

function renderFreeformCanvas(
  slide: SlideSpec,
  ds: DesignSystem,
  assets?: DeckAssetLibrary,
): string {
  const ff = slide.freeform || { backgroundColor: ds.palette.bg, elements: [] };
  const bg = ff.backgroundDataUrl;
  const sorted = [...(ff.elements || [])].sort((a, b) => (a.zIndex ?? 1) - (b.zIndex ?? 1));
  // Align chart/table preview ink polarity with the actual freeform canvas backgroundColor
  // (e.g., dark crimson slide inside a light-preset deck must NEVER render dark axis labels!)
  let slideDs = ds;
  const bgClean = (ff.backgroundColor || '').replace(/^#/, '').trim();
  if (/^[0-9a-f]{6}$/i.test(bgClean)) {
    const bgLum =
      0.299 * parseInt(bgClean.slice(0, 2), 16) +
      0.587 * parseInt(bgClean.slice(2, 4), 16) +
      0.114 * parseInt(bgClean.slice(4, 6), 16);
    const slideIsDark = bgLum < 120;
    const pClean = (ds.palette.textSecondary || '').replace(/^#/, '').trim();
    const pLum = /^[0-9a-f]{6}$/i.test(pClean)
      ? 0.299 * parseInt(pClean.slice(0, 2), 16) +
        0.587 * parseInt(pClean.slice(2, 4), 16) +
        0.114 * parseInt(pClean.slice(4, 6), 16)
      : 128;
    if (slideIsDark && pLum < 135) {
      slideDs = {
        ...ds,
        isDark: true,
        palette: {
          ...ds.palette,
          bg: `#${bgClean}`,
          textPrimary: '#FFF5E1',
          textSecondary: '#F2CFA8',
          textMuted: '#D9B38C',
          border: 'rgba(255, 224, 178, 0.35)',
        },
      };
    } else if (!slideIsDark && pLum > 165) {
      slideDs = {
        ...ds,
        isDark: false,
        palette: {
          ...ds.palette,
          bg: `#${bgClean}`,
          textPrimary: '#181A1F',
          textSecondary: '#4B5563',
          textMuted: '#6B7280',
        },
      };
    }
  }

  return `
    ${
      bg
        ? `<img
            data-pptx-type="image"
            data-pptx-img-role="bg"
            data-pptx-fit="cover"
            src="${bg}"
            alt=""
            style="position:absolute;inset:0;width:1280px;height:720px;object-fit:cover;display:block;z-index:0;"
          />`
        : ''
    }
    ${sorted.map((el) => renderFreeformElementHtml(el, slideDs, assets, false, undefined, sorted)).join('\n')}
  `;
}

const INTERACTIVE_EDIT_SCRIPT = `
<script>
(function() {
  var activeEl = null;
  function commit(el) {
    if (!el) return;
    var path = el.getAttribute('data-edit-path');
    if (!path) return;
    var text = (el.innerText || '').replace(/\\r\\n/g, '\\n').trim();
    window.parent.postMessage({ type: 'SLIDECRAFT_INLINE_EDIT', path: path, value: text }, '*');
  }
  document.addEventListener('click', function(e) {
    var target = e.target && e.target.closest ? e.target.closest('[data-edit-path]') : null;
    if (target) {
      e.preventDefault();
      e.stopPropagation();
      if (activeEl && activeEl !== target) {
        activeEl.removeAttribute('contenteditable');
        commit(activeEl);
      }
      activeEl = target;
      target.setAttribute('contenteditable', 'true');
      target.focus();
      return;
    }
    var triggerEl = e.target && e.target.closest ? e.target.closest('[data-edit-trigger]') : null;
    if (triggerEl) {
      e.preventDefault();
      e.stopPropagation();
      if (activeEl) {
        activeEl.removeAttribute('contenteditable');
        commit(activeEl);
        activeEl = null;
      }
      var trigger = triggerEl.getAttribute('data-edit-trigger');
      if (trigger === 'chart' || trigger === 'table') {
        window.parent.postMessage({ type: 'SLIDECRAFT_EDIT_TRIGGER', trigger: trigger }, '*');
      }
    }
  });
  document.addEventListener('blur', function(e) {
    var el = e.target;
    if (el && el.getAttribute && el.getAttribute('data-edit-path')) {
      el.removeAttribute('contenteditable');
      commit(el);
      if (activeEl === el) activeEl = null;
    }
  }, true);
  document.addEventListener('keydown', function(e) {
    if (!activeEl) return;
    var path = activeEl.getAttribute('data-edit-path') || '';
    var isSingleLineChrome =
      path === 'kicker' ||
      path === 'headerRight' ||
      path === 'brandName' ||
      path === 'pageNumberLabel';
    if (e.key === 'Escape') {
      activeEl.blur();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || (isSingleLineChrome && !e.shiftKey))) {
      e.preventDefault();
      activeEl.blur();
    }
  });
})();
</script>
`;

export function renderSlideHtml(
  slide: SlideSpec,
  ds: DesignSystem,
  slideIndex: number,
  totalSlides: number,
  options?: {
    interactive?: boolean;
    deckTitle?: string;
    assets?: DeckAssetLibrary;
    omitMasterStatic?: boolean;
  },
): string {
  const scale = slide.fontScale ?? 1;
  const fontStack = buildCssFontStack(ds.typography.bodyFont, ds);
  const interactive = Boolean(options?.interactive);
  const hasMasterChrome = shouldShowMasterChrome(slide, ds);

  let bodyHtml = '';
  if (slide.archetype === 'freeform-canvas') {
    bodyHtml = renderFreeformCanvas(slide, ds, options?.assets);
  } else if (slide.archetype === 'hero-cover') {
    bodyHtml = renderHeroCover(slide, ds, scale);
  } else if (slide.archetype === 'section-divider') {
    bodyHtml = renderSectionDivider(slide, ds, slideIndex, totalSlides, scale, hasMasterChrome);
  } else if (slide.archetype === 'fullbleed-visual') {
    bodyHtml = renderFullbleedVisual(slide, ds, scale, hasMasterChrome);
  } else if (slide.archetype === 'closing-cta') {
    bodyHtml = renderClosingCta(slide, ds, scale, hasMasterChrome);
  } else {
    const contentBgUrl = resolveContentBg(ds, slide, slideIndex);
    let innerBody = '';
    switch (slide.archetype) {
      case 'agenda-roadmap':
        innerBody = renderAgendaRoadmap(slide, ds, scale);
        break;
      case 'bento-grid':
        innerBody = renderBentoGrid(slide, ds, scale);
        break;
      case 'split-editorial':
        innerBody = renderSplitEditorial(slide, ds, slideIndex, scale);
        break;
      case 'magazine-asymmetric':
        innerBody = renderMagazineAsymmetric(slide, ds, slideIndex, scale);
        break;
      case 'big-metrics':
        innerBody = renderBigMetrics(slide, ds, scale);
        break;
      case 'data-chart':
        innerBody = renderDataChart(slide, ds, scale);
        break;
      case 'timeline-flow':
        innerBody = renderTimelineFlow(slide, ds, scale);
        break;
      case 'comparison-matrix':
        innerBody = renderComparisonMatrix(slide, ds, scale);
        break;
      case 'process-pillars':
        innerBody = renderProcessPillars(slide, ds, scale);
        break;
      case 'quote-spotlight':
        innerBody = renderQuoteSpotlight(slide, ds, scale);
        break;
      default:
        innerBody = renderBentoGrid(slide, ds, scale);
        break;
    }

    const showHeader = slide.archetype !== 'quote-spotlight';
    bodyHtml = `
      <img
        data-pptx-type="image"
        data-pptx-img-role="bg"
        data-pptx-fit="cover"
        src="${contentBgUrl}"
        alt=""
        style="position:absolute;inset:0;width:1280px;height:720px;object-fit:cover;display:block;z-index:0;"
      />
      <div style="position:relative;z-index:2;width:100%;height:100%;padding:${hasMasterChrome ? resolveDeclarativeChromePadding(ds, 58, 48) : '40px 54px 30px'};display:flex;flex-direction:column;">
        ${showHeader ? renderInnerHeader(slide, ds, scale, hasMasterChrome) : ''}
        <div style="flex:1;display:flex;flex-direction:column;min-height:0;">
          ${innerBody}
          ${slide.archetype !== 'quote-spotlight' ? renderTakeawayBar(slide.takeaway, ds, scale) : ''}
        </div>
      </div>
    `;
  }

  if (hasMasterChrome) {
    bodyHtml += renderMasterChrome(
      slide,
      ds,
      slideIndex,
      totalSlides,
      options?.deckTitle,
      slide.archetype !== 'freeform-canvas',
      options?.assets,
      Boolean(options?.omitMasterStatic),
    );
  }

  const rootBg =
    slide.archetype === 'freeform-canvas'
      ? slide.freeform?.backgroundColor || ds.palette.bg
      : ds.palette.bg;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=1280, initial-scale=1.0" />
  <style>
    *, *::before, *::after {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    html, body {
      width: 1280px;
      height: 720px;
      overflow: hidden;
      background: ${rootBg};
      color: ${ds.palette.textPrimary};
      font-family: ${fontStack};
      -webkit-font-smoothing: antialiased;
    }
    .slide-root {
      position: relative;
      width: 1280px;
      height: 720px;
      overflow: hidden;
    }
    ${
      interactive
        ? `
    [data-edit-path] {
      transition: outline-color 0.12s ease, background-color 0.12s ease;
    }
    [data-edit-path]:hover {
      outline: 2px dashed rgba(251, 191, 36, 0.78);
      outline-offset: 4px;
      border-radius: 4px;
      cursor: text;
    }
    [data-edit-path][contenteditable="true"] {
      outline: 2px solid #F59E0B;
      outline-offset: 4px;
      border-radius: 4px;
      background: rgba(245, 158, 11, 0.12);
    }
    [data-edit-trigger] {
      cursor: pointer;
      border-radius: 10px;
      transition: outline-color 0.14s ease, background-color 0.14s ease;
    }
    [data-edit-trigger]:hover {
      outline: 2px dashed rgba(251, 191, 36, 0.85);
      outline-offset: 4px;
      background: rgba(245, 158, 11, 0.06);
    }
    [data-edit-trigger]::after {
      content: attr(data-edit-hint);
      position: absolute;
      top: 10px;
      right: 12px;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.88);
      color: #FBBF24;
      border: 1px solid rgba(251, 191, 36, 0.48);
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.14s ease;
      z-index: 20;
    }
    [data-edit-trigger]:hover::after {
      opacity: 1;
    }
    `
        : ''
    }
  </style>
</head>
<body>
  <div class="slide-root">
    ${bodyHtml}
  </div>
  ${interactive ? INTERACTIVE_EDIT_SCRIPT : ''}
</body>
</html>`;
}
