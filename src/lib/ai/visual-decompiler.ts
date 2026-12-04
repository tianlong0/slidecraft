import { z } from 'zod';
import {
  sanitizeSvgMarkup,
  svgMarkupToDataUrl,
} from '@/lib/ai/image-provider';
import {
  FreeformElementSchema,
  type DeckAsset,
  type DeckAssetLibrary,
  type DesignSystem,
  type FreeformElement,
  type GradientStop,
  type RichTextParagraph,
  type SlideSpec,
} from '@/lib/schema/slide-spec';

export interface TokenSnappingStats {
  colorsSnapped: number;
  radiiSnapped: number;
  strokesSnapped: number;
  fontSizesSnapped: number;
  titleSnapped: boolean;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function isValidHexColor(val?: unknown): val is string {
  return typeof val === 'string' && /^#[0-9A-Fa-f]{6}$/.test(val.trim());
}

function normalizeHexString(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const clean = val.trim().replace(/^#/, '');
  if (/^[0-9A-Fa-f]{6}$/.test(clean)) return `#${clean.toUpperCase()}`;
  if (/^[0-9A-Fa-f]{3}$/.test(clean)) {
    return `#${clean
      .split('')
      .map((c) => c + c)
      .join('')
      .toUpperCase()}`;
  }
  return undefined;
}

function parseFiniteNumber(val: unknown): number | undefined {
  if (val === null || val === undefined || typeof val === 'boolean') return undefined;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    const pxMatch = trimmed.match(/^(-?\d+(?:\.\d+)?)\s*(px|pt)?$/i);
    if (pxMatch) {
      const n = Number(pxMatch[1]);
      if (!Number.isFinite(n)) return undefined;
      return pxMatch[2]?.toLowerCase() === 'pt' ? Number((n * 1.3333).toFixed(2)) : n;
    }
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeFontWeightValue(fw: unknown): number | undefined {
  if (fw === null || fw === undefined || typeof fw === 'boolean') return undefined;
  if (typeof fw === 'number' && Number.isFinite(fw)) {
    return clamp(Math.round(fw), 100, 900);
  }
  const s = String(fw).trim();
  if (!s) return undefined;
  if (/^\d{3}$/.test(s)) return clamp(Number(s), 100, 900);
  if (/^(extrabold|extra-bold|heavy|black|ultrabold)$/i.test(s)) return 800;
  if (/^(bold)$/i.test(s)) return 700;
  if (/^(semibold|semi-bold|demibold|demi-bold)$/i.test(s)) return 600;
  if (/^(medium)$/i.test(s)) return 500;
  if (/^(regular|normal)$/i.test(s)) return 400;
  if (/^(light|thin|extralight|extra-light|ultralight)$/i.test(s)) return 300;
  return undefined;
}

function normalizeTextAlignValue(val: unknown): 'left' | 'center' | 'right' | undefined {
  if (typeof val !== 'string') return undefined;
  const k = val.trim().toLowerCase();
  if (k === 'left' || k === 'start') return 'left';
  if (k === 'center' || k === 'middle') return 'center';
  if (k === 'right' || k === 'end') return 'right';
  return undefined;
}

function normalizeRichParagraphs(rawParagraphs: unknown): RichTextParagraph[] | undefined {
  if (!Array.isArray(rawParagraphs) || rawParagraphs.length === 0) return undefined;
  const normalizedParas: RichTextParagraph[] = [];

  for (const p of rawParagraphs) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const pRec = p as Record<string, unknown>;
    const rawRuns = Array.isArray(pRec.runs)
      ? pRec.runs
      : typeof pRec.text === 'string'
        ? [pRec]
        : [];
    const normRuns: RichTextParagraph['runs'] = [];

    for (const r of rawRuns) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
      const rRec = r as Record<string, unknown>;
      const textVal =
        typeof rRec.text === 'string'
          ? rRec.text
          : typeof rRec.content === 'string'
            ? rRec.content
            : '';
      if (textVal.length === 0) continue;

      const run: RichTextParagraph['runs'][number] = { text: textVal };
      if (typeof rRec.fontFamily === 'string' && rRec.fontFamily.trim()) {
        run.fontFamily = rRec.fontFamily.trim();
      }
      const fs = parseFiniteNumber(rRec.fontSizePx ?? rRec.fontSize ?? rRec.size);
      if (fs !== undefined && fs > 0) {
        run.fontSizePx = clamp(Math.round(fs), 10, 240);
      }
      const fw = normalizeFontWeightValue(rRec.fontWeight ?? rRec.weight);
      if (fw !== undefined) {
        run.fontWeight = fw;
      }
      if (typeof rRec.bold === 'boolean') {
        run.bold = rRec.bold;
      } else if (fw !== undefined && fw >= 600) {
        run.bold = true;
      }
      if (typeof rRec.italic === 'boolean') run.italic = rRec.italic;
      if (typeof rRec.underline === 'boolean') run.underline = rRec.underline;
      if (typeof rRec.strike === 'boolean') run.strike = rRec.strike;

      const colorHex = normalizeHexString(rRec.colorHex ?? rRec.color ?? rRec.textColor);
      if (colorHex) run.colorHex = colorHex;

      const alpha = normalizeUnitAlpha(rRec.alpha ?? rRec.opacity);
      if (alpha !== undefined) run.alpha = alpha;

      const ls = parseFiniteNumber(rRec.letterSpacingPx ?? rRec.letterSpacing);
      if (ls !== undefined) run.letterSpacingPx = clamp(ls, -4, 30);

      const bs = parseFiniteNumber(rRec.baselineShiftPct ?? rRec.baselineShift);
      if (bs !== undefined) run.baselineShiftPct = clamp(bs, -60, 60);

      const hl = normalizeHexString(rRec.highlightHex ?? rRec.highlight);
      if (hl) run.highlightHex = hl;

      if (rRec.gradient && typeof rRec.gradient === 'object' && !Array.isArray(rRec.gradient)) {
        const gRec = rRec.gradient as Record<string, unknown>;
        const gStops = normalizeGradientStopsRaw(gRec.stops ?? gRec.gradientStops);
        if (gStops) {
          const gAng = parseFiniteNumber(gRec.angleDeg ?? gRec.angle);
          run.gradient = { angleDeg: gAng ?? 180, stops: gStops };
        }
      }

      if (rRec.textStroke && typeof rRec.textStroke === 'object' && !Array.isArray(rRec.textStroke)) {
        const tsRec = rRec.textStroke as Record<string, unknown>;
        const tsColor = normalizeHexString(tsRec.colorHex ?? tsRec.color);
        if (tsColor) {
          const tsW = parseFiniteNumber(tsRec.widthPx ?? tsRec.width);
          const tsA = normalizeUnitAlpha(tsRec.alpha ?? tsRec.opacity);
          run.textStroke = {
            colorHex: tsColor,
            widthPx: tsW !== undefined ? clamp(tsW, 0.25, 20) : 1,
            ...(tsA !== undefined ? { alpha: tsA } : {}),
          };
        }
      }
      if (rRec.shadow && typeof rRec.shadow === 'object' && !Array.isArray(rRec.shadow)) {
        const shRec = rRec.shadow as Record<string, unknown>;
        const shHex = normalizeHexString(shRec.colorHex ?? shRec.color) || '#000000';
        const shAlpha = normalizeUnitAlpha(shRec.alpha ?? shRec.opacity) ?? 0.5;
        const shBlur = parseFiniteNumber(shRec.blurPx ?? shRec.blur);
        const shOx = parseFiniteNumber(shRec.offsetX ?? shRec.x);
        const shOy = parseFiniteNumber(shRec.offsetY ?? shRec.y);
        run.shadow = {
          colorHex: shHex,
          alpha: shAlpha,
          blurPx: shBlur !== undefined ? clamp(shBlur, 0, 60) : 0,
          offsetX: shOx !== undefined ? shOx : 2,
          offsetY: shOy !== undefined ? shOy : 2,
        };
      }

      normRuns.push(run);
    }

    if (normRuns.length === 0) continue;
    const para: RichTextParagraph = { runs: normRuns };
    const pAlign = normalizeTextAlignValue(pRec.align ?? pRec.textAlign);
    if (pAlign) para.align = pAlign;
    const pLh = parseFiniteNumber(pRec.lineHeightRatio ?? pRec.lineHeight);
    if (pLh !== undefined) para.lineHeightRatio = clamp(Number(pLh.toFixed(2)), 0.95, 3);
    const pBefore = parseFiniteNumber(pRec.spaceBeforePx ?? pRec.spaceBefore);
    if (pBefore !== undefined) para.spaceBeforePx = clamp(Math.round(pBefore), 0, 60);
    const pAfter = parseFiniteNumber(pRec.spaceAfterPx ?? pRec.spaceAfter);
    if (pAfter !== undefined) para.spaceAfterPx = clamp(Math.round(pAfter), 0, 60);
    if (
      pRec.bullet === 'none' ||
      pRec.bullet === 'disc' ||
      pRec.bullet === 'dash' ||
      pRec.bullet === 'number'
    ) {
      para.bullet = pRec.bullet;
    }
    normalizedParas.push(para);
  }

  return normalizedParas.length > 0 ? normalizedParas : undefined;
}

function normalizeUnitAlpha(val: unknown): number | undefined {
  const n = parseFiniteNumber(val);
  if (n === undefined) return undefined;
  const scaled = n > 1 ? n / 100 : n;
  return clamp(scaled, 0, 1);
}

function stripNullishShallow(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      out[k] = v
        .filter((item) => item !== null && item !== undefined)
        .map((item) =>
          item && typeof item === 'object' && !Array.isArray(item)
            ? stripNullishShallow(item as Record<string, unknown>)
            : item,
        );
    } else if (typeof v === 'object') {
      out[k] = stripNullishShallow(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function normalizeGradientStopsRaw(rawStops: unknown): GradientStop[] | undefined {
  if (!Array.isArray(rawStops) || rawStops.length < 2) return undefined;
  const items: Array<{ pos: number; colorHex: string; alpha?: number }> = [];
  for (const st of rawStops) {
    if (!st || typeof st !== 'object') continue;
    const rec = st as Record<string, unknown>;
    const posNum = parseFiniteNumber(rec.pos ?? rec.offset ?? rec.position);
    const colorHex = normalizeHexString(rec.colorHex ?? rec.color ?? rec.hex);
    if (posNum === undefined || !colorHex) continue;
    const rawAlpha = rec.alpha ?? rec.opacity;
    const alpha = rawAlpha !== undefined && rawAlpha !== null ? normalizeUnitAlpha(rawAlpha) : undefined;
    items.push({ pos: posNum, colorHex, ...(alpha !== undefined ? { alpha } : {}) });
  }
  if (items.length < 2) return undefined;
  const maxPos = Math.max(...items.map((it) => it.pos));
  const useUnitScale = maxPos <= 1.0001;
  return items.map((it) => ({
    pos: clamp(Number((useUnitScale ? it.pos * 100 : it.pos).toFixed(2)), 0, 100),
    colorHex: it.colorHex,
    ...(it.alpha !== undefined ? { alpha: it.alpha } : {}),
  }));
}

function normalizeShapeKindAlias(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const key = val.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (key === 'rect' || key === 'rectangle' || key === 'box' || key === 'square') return 'rect';
  if (key === 'roundrect' || key === 'roundedrect' || key === 'roundedrectangle' || key === 'card') {
    return 'roundRect';
  }
  if (key === 'ellipse' || key === 'circle' || key === 'oval') return 'ellipse';
  if (key === 'pill' || key === 'capsule' || key === 'badge' || key === 'tag') return 'pill';
  if (key === 'chevron' || key === 'arrowbox') return 'chevron';
  if (key === 'diamond' || key === 'rhombus') return 'diamond';
  if (key === 'triangle' || key === 'tri') return 'triangle';
  if (key === 'parallelogram') return 'parallelogram';
  if (key === 'trapezoid') return 'trapezoid';
  if (key === 'hexagon' || key === 'hex') return 'hexagon';
  if (key === 'star4' || key === 'fourpointstar') return 'star4';
  if (key === 'star5' || key === 'star' || key === 'fivepointstar') return 'star5';
  if (key === 'donut' || key === 'ring') return 'donut';
  if (key === 'arc') return 'arc';
  if (key === 'snip2samerect' || key === 'chamfer' || key === 'chamferedrect') return 'snip2SameRect';
  if (key === 'rightarrow' || key === 'blockarrow') return 'rightArrow';
  if (key === 'calloutroundrect' || key === 'callout' || key === 'speechbubble') return 'calloutRoundRect';
  if (key === 'svgpath' || key === 'path' || key === 'custom') return 'svgPath';
  return undefined;
}

function makeDecompileId(prefix: string, idx: number): string {
  return `${prefix}_${Date.now().toString(36)}_${idx}`;
}

export function normalizeAndValidateElements(
  rawElements: Array<Record<string, unknown>>,
  stripMarginChrome: boolean,
): FreeformElement[] {
  const valid: FreeformElement[] = [];

  for (let i = 0; i < rawElements.length; i++) {
    const raw = stripNullishShallow(rawElements[i] || {});
    if (!raw.id || typeof raw.id !== 'string') {
      raw.id = makeDecompileId('dec', i + 1);
    }

    // Alias: type -> kind
    if (!raw.kind && typeof raw.type === 'string') {
      raw.kind = raw.type;
    }
    delete raw.type;

    if (typeof raw.kind === 'string') {
      const kLower = raw.kind.trim().toLowerCase();
      if (['textbox', 'label', 'heading', 'title', 'paragraph'].includes(kLower)) {
        raw.kind = 'text';
      } else if (['img', 'picture', 'photo', 'icon', 'illustration'].includes(kLower)) {
        raw.kind = 'image';
      } else if (['arrow', 'edge'].includes(kLower)) {
        raw.kind = 'connector';
      } else if (
        ['rect', 'rectangle', 'roundrect', 'roundedrect', 'circle', 'ellipse', 'oval', 'pill', 'card', 'badge', 'diamond', 'chevron'].includes(
          kLower,
        )
      ) {
        if (!raw.shapeKind) raw.shapeKind = normalizeShapeKindAlias(kLower);
        raw.kind = 'shape';
      } else {
        raw.kind = kLower;
      }
    }

    const kind = String(raw.kind || '');
    const isLine = kind === 'line' || kind === 'connector';

    // Alias: x1/y1/x2/y2 -> x/y/w/h (plus lineDirection inference)
    if (
      (raw.x === undefined || raw.y === undefined || raw.w === undefined || raw.h === undefined) &&
      raw.x1 !== undefined &&
      raw.y1 !== undefined &&
      raw.x2 !== undefined &&
      raw.y2 !== undefined
    ) {
      const x1 = Number(raw.x1);
      const y1 = Number(raw.y1);
      const x2 = Number(raw.x2);
      const y2 = Number(raw.y2);
      if (Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2)) {
        raw.x = Math.min(x1, x2);
        raw.y = Math.min(y1, y2);
        raw.w = Math.max(isLine ? 2 : 8, Math.abs(x2 - x1));
        raw.h = Math.max(isLine ? 2 : 8, Math.abs(y2 - y1));
        if (isLine && !raw.lineDirection) {
          const dx = Math.abs(x2 - x1);
          const dy = Math.abs(y2 - y1);
          if (dy <= 6) raw.lineDirection = 'horizontal';
          else if (dx <= 6) raw.lineDirection = 'vertical';
          else raw.lineDirection = (x2 - x1) * (y2 - y1) >= 0 ? 'diag-down' : 'diag-up';
        }
      }
    }
    delete raw.x1;
    delete raw.y1;
    delete raw.x2;
    delete raw.y2;

    const rawX = parseFiniteNumber(raw.x);
    const rawY = parseFiniteNumber(raw.y);
    const rawW = parseFiniteNumber(raw.w);
    const rawH = parseFiniteNumber(raw.h);
    if (rawX === undefined || rawY === undefined || rawW === undefined || rawH === undefined) {
      console.warn(`[visual-decompiler] dropped element ${raw.id} (${kind}): invalid geometry`);
      continue;
    }

    const x = clamp(Math.round(rawX), 0, 1272);
    const y = clamp(Math.round(rawY), 0, 712);
    // Preserve razor-thin 1-4px horizontal/vertical divider bars (e.g. TOP_DIVIDER / BOTTOM_DIVIDER / accent rules)
    // instead of bloating them into thick 8px brown bars!
    const isThinHorizBar = !isLine && rawH <= 5 && rawW >= 40;
    const isThinVertBar = !isLine && rawW <= 5 && rawH >= 40;
    if (kind === 'shape' && (isThinHorizBar || isThinVertBar) && !raw.text && !raw.paragraphs) {
      raw.kind = 'line';
      raw.lineDirection = isThinHorizBar ? 'horizontal' : 'vertical';
      raw.lineStyle = raw.lineStyle || 'solid';
      const strokeC = raw.borderHex || raw.fillHex || raw.fillColor || raw.backgroundColor || raw.colorHex;
      if (typeof strokeC === 'string') raw.borderHex = strokeC;
      raw.borderWidthPx = clamp(Math.round(isThinHorizBar ? rawH : rawW), 1, 4);
      delete raw.shapeKind;
      delete raw.fillHex;
      delete raw.fill;
    }
    const effectiveIsLine = raw.kind === 'line' || raw.kind === 'connector';
    const minW = effectiveIsLine || isThinVertBar ? 1 : 8;
    const minH = effectiveIsLine || isThinHorizBar ? 1 : 8;
    const w = clamp(Math.round(rawW), minW, 1280 - x);
    const h = clamp(Math.round(rawH), minH, 720 - y);

    raw.x = x;
    raw.y = y;
    raw.w = w;
    raw.h = h;

    // Normalize zIndex & opacity (0..100 -> 0..1)
    if (raw.zIndex !== undefined) {
      const zNum = parseFiniteNumber(raw.zIndex);
      if (zNum !== undefined) raw.zIndex = Math.round(zNum);
      else delete raw.zIndex;
    }
    if (raw.opacity !== undefined) {
      const op = normalizeUnitAlpha(raw.opacity);
      if (op !== undefined) raw.opacity = op;
      else delete raw.opacity;
    }

    // Shape aliases & normalizations
    if (raw.shape !== undefined && raw.shapeKind === undefined) {
      raw.shapeKind = raw.shape;
    }
    delete raw.shape;
    if (raw.shapeKind !== undefined) {
      const sk = normalizeShapeKindAlias(raw.shapeKind);
      if (sk) raw.shapeKind = sk;
      else delete raw.shapeKind;
    }
    if (
      raw.kind === 'shape' &&
      !raw.shapeKind &&
      w <= 20 &&
      h <= 20 &&
      Math.abs(w - h) <= 3 &&
      (/(?:dot|bullet|node|circle|point|marker|pip)/i.test(`${String(raw.id || '')} ${String(raw.name || '')}`) ||
        (typeof raw.radiusPx === 'number' && raw.radiusPx >= Math.min(w, h) * 0.45))
    ) {
      raw.shapeKind = 'ellipse';
    }

    // Color & stroke aliases (preserve structured DSL v2 `fill` objects!)
    if (typeof raw.fill === 'string') {
      if (raw.fillHex === undefined) raw.fillHex = raw.fill;
      delete raw.fill;
    } else if (raw.fill !== undefined && (typeof raw.fill !== 'object' || Array.isArray(raw.fill))) {
      delete raw.fill;
    }
    if (raw.fillHex === undefined && (raw.fillColor !== undefined || raw.backgroundColor !== undefined)) {
      raw.fillHex = raw.fillColor ?? raw.backgroundColor;
    }
    if ((raw.kind === 'line' || raw.kind === 'connector') && raw.borderHex === undefined && typeof raw.fillHex === 'string') {
      raw.borderHex = raw.fillHex;
    }
    delete raw.fillColor;
    delete raw.backgroundColor;
    if (raw.fillHex !== undefined) {
      const hex = normalizeHexString(raw.fillHex);
      if (hex) raw.fillHex = hex;
      else delete raw.fillHex;
    }
    if (raw.fillAlpha !== undefined) {
      const fa = normalizeUnitAlpha(raw.fillAlpha);
      if (fa !== undefined) raw.fillAlpha = fa;
      else delete raw.fillAlpha;
    }
    if (raw.borderAlpha !== undefined) {
      const ba = normalizeUnitAlpha(raw.borderAlpha);
      if (ba !== undefined) raw.borderAlpha = ba;
      else delete raw.borderAlpha;
    }
    if (raw.rotationDeg !== undefined) {
      const rot = parseFiniteNumber(raw.rotationDeg);
      if (rot !== undefined) raw.rotationDeg = clamp(rot, -360, 360);
      else delete raw.rotationDeg;
    }

    if (raw.colorHex === undefined && (raw.color !== undefined || raw.textColor !== undefined)) {
      raw.colorHex = raw.color ?? raw.textColor;
    }
    delete raw.color;
    delete raw.textColor;
    if (raw.colorHex !== undefined) {
      const hex = normalizeHexString(raw.colorHex);
      if (hex) raw.colorHex = hex;
      else delete raw.colorHex;
    }

    if (raw.borderHex === undefined && (raw.borderColor !== undefined || raw.stroke !== undefined || raw.strokeColor !== undefined)) {
      raw.borderHex = raw.borderColor ?? raw.stroke ?? raw.strokeColor;
    }
    delete raw.borderColor;
    delete raw.stroke;
    delete raw.strokeColor;
    if (raw.borderHex !== undefined) {
      const hex = normalizeHexString(raw.borderHex);
      if (hex) raw.borderHex = hex;
      else delete raw.borderHex;
    }

    if (raw.borderWidthPx === undefined && (raw.borderWidth !== undefined || raw.strokeWidth !== undefined)) {
      raw.borderWidthPx = raw.borderWidth ?? raw.strokeWidth;
    }
    delete raw.borderWidth;
    delete raw.strokeWidth;
    if (raw.borderWidthPx !== undefined) {
      const bw = parseFiniteNumber(raw.borderWidthPx);
      if (bw !== undefined && bw >= 0) raw.borderWidthPx = bw;
      else delete raw.borderWidthPx;
    }

    if (raw.radiusPx === undefined && (raw.radius !== undefined || raw.borderRadius !== undefined)) {
      raw.radiusPx = raw.radius ?? raw.borderRadius;
    }
    delete raw.radius;
    delete raw.borderRadius;
    if (raw.radiusPx !== undefined) {
      const r = parseFiniteNumber(raw.radiusPx);
      if (r !== undefined && r >= 0) raw.radiusPx = Math.round(r);
      else delete raw.radiusPx;
    }

    // Gradient & glass surface normalizations
    if (raw.gradientFrom !== undefined) {
      const hex = normalizeHexString(raw.gradientFrom);
      if (hex) raw.gradientFrom = hex;
      else delete raw.gradientFrom;
    }
    if (raw.gradientTo !== undefined) {
      const hex = normalizeHexString(raw.gradientTo);
      if (hex) raw.gradientTo = hex;
      else delete raw.gradientTo;
    }
    if (raw.gradientStops !== undefined) {
      const stops = normalizeGradientStopsRaw(raw.gradientStops);
      if (stops) raw.gradientStops = stops;
      else delete raw.gradientStops;
    }
    if (raw.borderGradientStops !== undefined) {
      const stops = normalizeGradientStopsRaw(raw.borderGradientStops);
      if (stops) raw.borderGradientStops = stops;
      else delete raw.borderGradientStops;
    }
    if (raw.bottomGlowHex !== undefined) {
      const hex = normalizeHexString(raw.bottomGlowHex);
      if (hex) raw.bottomGlowHex = hex;
      else delete raw.bottomGlowHex;
    }
    if (raw.bottomGlowAlpha !== undefined) {
      const a = normalizeUnitAlpha(raw.bottomGlowAlpha);
      if (a !== undefined) raw.bottomGlowAlpha = a;
      else delete raw.bottomGlowAlpha;
    }
    if (raw.shadow !== undefined) {
      if (raw.shadow && typeof raw.shadow === 'object' && !Array.isArray(raw.shadow)) {
        const sh = raw.shadow as Record<string, unknown>;
        const hasAnyShadowField =
          sh.colorHex !== undefined ||
          sh.color !== undefined ||
          sh.alpha !== undefined ||
          sh.opacity !== undefined ||
          sh.blurPx !== undefined ||
          sh.blur !== undefined ||
          sh.offsetX !== undefined ||
          sh.offsetY !== undefined ||
          sh.x !== undefined ||
          sh.y !== undefined;
        if (!hasAnyShadowField) {
          delete raw.shadow;
        } else {
          const shHex = normalizeHexString(sh.colorHex ?? sh.color) || '#000000';
          const shAlpha = normalizeUnitAlpha(sh.alpha ?? sh.opacity) ?? 0.24;
          const shBlur = parseFiniteNumber(sh.blurPx ?? sh.blur);
          const shOx = parseFiniteNumber(sh.offsetX ?? sh.x);
          const shOy = parseFiniteNumber(sh.offsetY ?? sh.y);
          raw.shadow = {
            colorHex: shHex,
            alpha: shAlpha,
            blurPx: shBlur !== undefined ? clamp(shBlur, 0, 60) : 16,
            offsetX: shOx !== undefined ? shOx : 0,
            offsetY: shOy !== undefined ? shOy : 6,
          };
        }
      } else {
        delete raw.shadow;
      }
    }

    // Image query aliases (for forward authoring & web photo search)
    if (kind === 'image') {
      if (raw.imageSlotPrompt === undefined) {
        const qAlias = raw.imageSearchQuery ?? raw.searchQuery ?? raw.photoQuery ?? raw.prompt;
        if (typeof qAlias === 'string' && qAlias.trim()) {
          raw.imageSlotPrompt = qAlias.trim();
        }
      }
      delete raw.imageSearchQuery;
      delete raw.searchQuery;
      delete raw.photoQuery;
      delete raw.prompt;
    }

    // Text aliases & PPT DSL v2 paragraphs -> normalized runs + style hoisting
    if (kind === 'text') {
      if (raw.text === undefined && typeof raw.content === 'string') {
        raw.text = raw.content;
      }
      delete raw.content;
      if (Array.isArray(raw.paragraphs) && raw.paragraphs.length > 0) {
        const normParas = normalizeRichParagraphs(raw.paragraphs);
        if (normParas && normParas.length > 0) {
          raw.paragraphs = normParas;
          const joinedParaText = normParas
            .map((p) => p.runs.map((r) => r.text).join(''))
            .join('\n')
            .trim();
          if (joinedParaText && (typeof raw.text !== 'string' || !raw.text.trim())) {
            raw.text = joinedParaText;
          }
          const firstPara = normParas[0];
          const firstRun = firstPara?.runs?.[0];
          if (firstRun) {
            if (raw.fontSizePx === undefined && firstRun.fontSizePx !== undefined) {
              raw.fontSizePx = firstRun.fontSizePx;
            }
            if (raw.fontWeight === undefined && firstRun.fontWeight !== undefined) {
              raw.fontWeight = firstRun.fontWeight;
            }
            if (raw.bold === undefined && typeof firstRun.bold === 'boolean') {
              raw.bold = firstRun.bold;
            }
            if (raw.colorHex === undefined && firstRun.colorHex) {
              raw.colorHex = firstRun.colorHex;
            }
            if (raw.fontFamily === undefined && firstRun.fontFamily) {
              raw.fontFamily = firstRun.fontFamily;
            }
          }
          if (firstPara) {
            if (raw.align === undefined && firstPara.align) {
              raw.align = firstPara.align;
            }
            if (raw.lineHeightRatio === undefined && firstPara.lineHeightRatio !== undefined) {
              raw.lineHeightRatio = firstPara.lineHeightRatio;
            }
          }
        } else {
          delete raw.paragraphs;
        }
      }
      if (raw.fontSizePx === undefined && (raw.fontSize !== undefined || raw.size !== undefined)) {
        raw.fontSizePx = raw.fontSize ?? raw.size;
      }
      delete raw.fontSize;
      delete raw.size;
      if (raw.fontSizePx !== undefined) {
        const fs = parseFiniteNumber(raw.fontSizePx);
        if (fs !== undefined && fs > 0) raw.fontSizePx = clamp(Math.round(fs), 10, 240);
        else delete raw.fontSizePx;
      }
      if (raw.textStroke && typeof raw.textStroke === 'object' && !Array.isArray(raw.textStroke)) {
        const tsRec = raw.textStroke as Record<string, unknown>;
        const tsColor = normalizeHexString(tsRec.colorHex ?? tsRec.color);
        if (tsColor) {
          const tsW = parseFiniteNumber(tsRec.widthPx ?? tsRec.width);
          const tsA = normalizeUnitAlpha(tsRec.alpha ?? tsRec.opacity);
          raw.textStroke = {
            colorHex: tsColor,
            widthPx: tsW !== undefined ? clamp(tsW, 0.25, 20) : 1.5,
            ...(tsA !== undefined ? { alpha: tsA } : {}),
          };
        } else {
          delete raw.textStroke;
        }
      }
      if (raw.textShadow && typeof raw.textShadow === 'object' && !Array.isArray(raw.textShadow)) {
        const shRec = raw.textShadow as Record<string, unknown>;
        const shHex = normalizeHexString(shRec.colorHex ?? shRec.color) || '#000000';
        const shAlpha = normalizeUnitAlpha(shRec.alpha ?? shRec.opacity) ?? 0.6;
        const shBlur = parseFiniteNumber(shRec.blurPx ?? shRec.blur);
        const shOx = parseFiniteNumber(shRec.offsetX ?? shRec.x);
        const shOy = parseFiniteNumber(shRec.offsetY ?? shRec.y);
        raw.textShadow = {
          colorHex: shHex,
          alpha: shAlpha,
          blurPx: shBlur !== undefined ? clamp(shBlur, 0, 60) : 0,
          offsetX: shOx !== undefined ? shOx : 2,
          offsetY: shOy !== undefined ? shOy : 2,
        };
      }
      if (raw.fontWeight !== undefined) {
        const clampedFw = normalizeFontWeightValue(raw.fontWeight);
        if (clampedFw !== undefined) {
          raw.fontWeight = clampedFw;
          if (raw.bold === undefined) {
            raw.bold = clampedFw >= 600;
          }
        } else {
          delete raw.fontWeight;
        }
      }
      if (raw.align === undefined && typeof raw.textAlign === 'string') {
        const normAl = normalizeTextAlignValue(raw.textAlign);
        if (normAl) raw.align = normAl;
      } else if (raw.align !== undefined) {
        const normAl = normalizeTextAlignValue(raw.align);
        if (normAl) raw.align = normAl;
        else delete raw.align;
      }
      delete raw.textAlign;
      if (raw.lineHeightRatio === undefined && raw.lineHeight !== undefined) {
        const lh = parseFiniteNumber(raw.lineHeight);
        if (lh !== undefined) raw.lineHeightRatio = clamp(Number(lh.toFixed(2)), 0.95, 3.0);
      } else if (raw.lineHeightRatio !== undefined) {
        const lh = parseFiniteNumber(raw.lineHeightRatio);
        if (lh !== undefined) raw.lineHeightRatio = clamp(Number(lh.toFixed(2)), 0.95, 3.0);
        else delete raw.lineHeightRatio;
      }
      delete raw.lineHeight;
    }

    if (typeof raw.svgMarkup === 'string') {
      const sanitizedSvg = sanitizeSvgMarkup(raw.svgMarkup);
      if (sanitizedSvg) {
        raw.svgMarkup = sanitizedSvg;
        if (kind === 'image' && !raw.src) {
          raw.src = svgMarkupToDataUrl(sanitizedSvg);
        }
      } else {
        delete raw.svgMarkup;
      }
    }

    if (stripMarginChrome) {
      const isTinyMarginLabel =
        (kind === 'text' && Number(raw.fontSizePx || 14) <= 16 && (y + h <= 54 || y >= 670)) ||
        (isLine && w > 600 && (y <= 92 || y >= 642));
      if (isTinyMarginLabel) {
        continue;
      }
    }

    let parsed = FreeformElementSchema.safeParse(raw);
    if (!parsed.success) {
      // Drop invalid optional subfields rather than discarding the entire element
      const requiredKeys = new Set(['id', 'kind', 'x', 'y', 'w', 'h']);
      const offendingKeys = new Set<string>();
      for (const issue of parsed.error.issues) {
        const topKey = String(issue.path[0] ?? '');
        if (topKey && !requiredKeys.has(topKey)) {
          offendingKeys.add(topKey);
        }
      }
      if (offendingKeys.size > 0) {
        const cleaned = { ...raw };
        for (const k of offendingKeys) {
          delete cleaned[k];
        }
        const retried = FreeformElementSchema.safeParse(cleaned);
        if (retried.success) {
          console.warn(
            `[visual-decompiler] stripped invalid optional fields [${Array.from(offendingKeys).join(', ')}] on element ${raw.id}`,
          );
          parsed = retried;
        }
      }
    }

    if (parsed.success) {
      valid.push(parsed.data);
    } else {
      console.warn(
        `[visual-decompiler] dropped invalid element ${raw.id} (${kind}):`,
        parsed.error.issues.map((iss) => `${iss.path.join('.')}:${iss.message}`).join('; '),
      );
    }
  }

  return valid;
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1) Deck Asset Swap (Zero Redraw / 100% Bit-Identical Shared Asset Binding)
// ═══════════════════════════════════════════════════════════════════════════════

const GENERIC_ASSET_STOPWORDS = new Set([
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
  'red',
  'green',
  'purple',
  'violet',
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
  'img',
  'slot',
  'asset',
  'shared',
  'element',
  'icon',
  'style',
  'background',
  'transparent',
  'vector',
  'design',
  'object',
  'shape',
  'card',
  'visual',
  'high',
  'quality',
  'lighting',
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

function extractMatchTokens(raw?: string, filterStopwords = true): Set<string> {
  if (!raw) return new Set();
  const normalized = raw
    .toLowerCase()
    .replace(/[_/\-]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .trim();
  const tokens = new Set<string>();
  for (const part of normalized.split(/\s+/)) {
    if (!part) continue;
    if (/^[\u4e00-\u9fff]+$/.test(part)) {
      if (part.length <= 2) {
        tokens.add(part);
      } else {
        for (let i = 0; i < part.length - 1; i++) {
          tokens.add(part.slice(i, i + 2));
        }
      }
    } else if (part.length >= 2) {
      if (filterStopwords && GENERIC_ASSET_STOPWORDS.has(part)) continue;
      if (/^\d+$/.test(part)) continue;
      tokens.add(part);
    }
  }
  return tokens;
}

function assetMatchScore(slotPrompt: string, slotId: string, asset: DeckAsset): number {
  const promptNorm = slotPrompt.toLowerCase().trim();
  const idQueryNorm = slotId.toLowerCase().trim();
  if (!promptNorm && !idQueryNorm) return 0;

  const assetIdNorm = asset.id.toLowerCase().trim();
  const labelNorm = asset.label.toLowerCase().trim();
  if (assetIdNorm.length >= 4 && (promptNorm.includes(assetIdNorm) || idQueryNorm === assetIdNorm)) {
    return 1.0;
  }
  if (labelNorm.length >= 3 && promptNorm.includes(labelNorm)) return 0.92;

  if (!promptNorm) return 0;
  const qTokens = extractMatchTokens(promptNorm, true);
  const aTokens = extractMatchTokens([asset.label, asset.prompt || ''].join(' '), true);
  if (qTokens.size === 0 || aTokens.size === 0) return 0;

  let overlap = 0;
  for (const t of qTokens) {
    if (aTokens.has(t)) overlap++;
  }
  if (overlap === 0) return 0;

  const dice = (2 * overlap) / (qTokens.size + aTokens.size);
  const minSize = Math.min(qTokens.size, aTokens.size);
  const recall = overlap / minSize;

  // Guard against false-positive swaps from a single generic word overlap when multiple subjects exist
  if (overlap === 1 && minSize >= 2) {
    return dice * 0.6;
  }
  if (overlap === 1 && qTokens.size === 1 && aTokens.size > 3) {
    return dice * 0.7;
  }
  return overlap >= 2 ? Math.max(dice, recall * 0.78) : dice;
}

export function applyDeckAssetSwap(
  elements: FreeformElement[],
  deckAssets?: DeckAssetLibrary,
): { elements: FreeformElement[]; swappedCount: number } {
  if (!deckAssets || Object.keys(deckAssets).length === 0) {
    return { elements, swappedCount: 0 };
  }

  const assetList = Object.values(deckAssets).filter((a) => Boolean(a.src || a.svgMarkup));
  if (assetList.length === 0) {
    return { elements, swappedCount: 0 };
  }

  let swappedCount = 0;
  const next = elements.map((el) => {
    const copy: FreeformElement = { ...el };

    // Direct assetRef binding
    if (copy.assetRef && deckAssets[copy.assetRef]) {
      const asset = deckAssets[copy.assetRef];
      const resolvedSrc =
        asset.src || (asset.svgMarkup ? svgMarkupToDataUrl(asset.svgMarkup) : undefined);
      if (resolvedSrc || asset.svgMarkup) {
        if (resolvedSrc) copy.src = resolvedSrc;
        if (asset.svgMarkup && !copy.svgMarkup) copy.svgMarkup = asset.svgMarkup;
        copy.fit = copy.fit || 'contain';
        copy.transparentAsset = asset.kind === 'transparent-png';
        delete copy.imageSlotPrompt;
        swappedCount++;
      }
      return copy;
    }

    // Fuzzy/semantic slot swap for image elements lacking direct assetRef
    if (copy.kind === 'image' && (!copy.src || Boolean(copy.imageSlotPrompt))) {
      let bestAsset: DeckAsset | null = null;
      let bestScore = 0;
      for (const asset of assetList) {
        const sc = assetMatchScore(copy.imageSlotPrompt || '', copy.id || '', asset);
        if (sc > bestScore) {
          bestScore = sc;
          bestAsset = asset;
        }
      }
      if (bestAsset && bestScore >= 0.5) {
        copy.assetRef = bestAsset.id;
        copy.src =
          bestAsset.src ||
          (bestAsset.svgMarkup ? svgMarkupToDataUrl(bestAsset.svgMarkup) : copy.src);
        if (bestAsset.svgMarkup && !copy.svgMarkup) copy.svgMarkup = bestAsset.svgMarkup;
        copy.fit = copy.fit || 'contain';
        copy.transparentAsset = bestAsset.kind === 'transparent-png';
        delete copy.imageSlotPrompt;
        swappedCount++;
      }
    }

    return copy;
  });

  return { elements: next, swappedCount };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 2) Deterministic Design Token Snapping (Color + Geometry + Safe Title Align)
// ═══════════════════════════════════════════════════════════════════════════════

const RADIUS_TIERS = [0, 8, 12, 16, 20];
const STROKE_TIERS = [1, 1.5, 2, 2.5, 3];
const FONT_LADDER = [11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 32, 36, 42, 48, 60];
const HEADING_LADDER = [28, 32, 36, 42];

function parseHexRgb(hex?: string): [number, number, number] | null {
  if (!hex || typeof hex !== 'string') return null;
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
  if (!full || !/^[0-9A-Fa-f]{6}$/.test(full)) return null;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function colorDistanceRedmean(hexA: string, hexB: string): number {
  const a = parseHexRgb(hexA);
  const b = parseHexRgb(hexB);
  if (!a || !b) return Infinity;
  const rMean = (a[0] + b[0]) / 2;
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.sqrt(
    (2 + rMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rMean) / 256) * db * db,
  );
}

function rgbChromaSatHue(rgb: [number, number, number]): {
  chroma: number;
  sat: number;
  hueDeg: number;
} {
  const [r, g, b] = rgb;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  const sat = max > 0 ? chroma / max : 0;
  let hueDeg = 0;
  if (chroma > 0) {
    if (max === r) hueDeg = 60 * (((g - b) / chroma) % 6);
    else if (max === g) hueDeg = 60 * ((b - r) / chroma + 2);
    else hueDeg = 60 * ((r - g) / chroma + 4);
    if (hueDeg < 0) hueDeg += 360;
  }
  return { chroma, sat, hueDeg };
}

function circularHueDiff(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function snapHexToPalette(
  rawHex: string | undefined,
  candidates: string[],
  threshold: number,
): { hex: string | undefined; snapped: boolean } {
  const rawRgb = parseHexRgb(rawHex);
  if (!rawHex || !rawRgb) return { hex: rawHex, snapped: false };
  const upperRaw = rawHex.trim().toUpperCase();
  const rawCsh = rgbChromaSatHue(rawRgb);
  const rawIsChromatic = rawCsh.chroma >= 36 && rawCsh.sat >= 0.18;
  const rawIsAchromatic = rawCsh.chroma <= 20 && rawCsh.sat <= 0.1;

  let bestHex = upperRaw;
  let bestDist = Infinity;

  for (const cand of candidates) {
    const candRgb = parseHexRgb(cand);
    if (!candRgb) continue;
    const candCsh = rgbChromaSatHue(candRgb);
    const candIsAchromatic = candCsh.chroma <= 24 || candCsh.sat <= 0.12;
    const candIsChromatic = candCsh.chroma >= 36 && candCsh.sat >= 0.18;

    // Chroma/saturation guard: never collapse warm gold/colored text onto neutral gray,
    // and never tint neutral white/gray onto a vivid accent color.
    if (rawIsChromatic && candIsAchromatic) continue;
    if (rawIsAchromatic && candCsh.chroma >= 55 && candCsh.sat >= 0.25) continue;
    if (rawIsChromatic && candIsChromatic && circularHueDiff(rawCsh.hueDeg, candCsh.hueDeg) > 45) {
      continue;
    }

    const upperCand = cand.trim().toUpperCase();
    const d = colorDistanceRedmean(upperRaw, upperCand);
    if (d < bestDist) {
      bestDist = d;
      bestHex = upperCand;
    }
  }

  if (bestDist <= threshold && bestHex !== upperRaw) {
    return { hex: bestHex, snapped: true };
  }
  return { hex: upperRaw, snapped: false };
}

function snapToNearestTier(val: number, tiers: number[]): number {
  let best = tiers[0];
  let bestDiff = Math.abs(val - best);
  for (const t of tiers) {
    const diff = Math.abs(val - t);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = t;
    }
  }
  return best;
}

export function snapElementsToDesignTokens(
  elements: FreeformElement[],
  ds: DesignSystem,
  options?: { isContentSlide?: boolean; colorThreshold?: number; snapTitlePosition?: boolean },
): { elements: FreeformElement[]; stats: TokenSnappingStats } {
  const threshold = options?.colorThreshold ?? 76;
  const isContentSlide = options?.isContentSlide !== false;
  const snapTitlePosition = options?.snapTitlePosition ?? isContentSlide;
  const p = ds.palette;

  const textPalette = [p.textPrimary, p.textSecondary, p.textMuted, p.accent, p.accentAlt];
  const fillPalette = [
    p.bg,
    p.surface,
    p.surfaceAlt,
    p.accentSoft,
    p.accent,
    p.accentAlt,
    p.gradientFrom,
    p.gradientTo,
  ];
  const allPalette = [
    p.bg,
    p.surface,
    p.surfaceAlt,
    p.textPrimary,
    p.textSecondary,
    p.textMuted,
    p.accent,
    p.accentSoft,
    p.accentAlt,
    p.border,
    p.gradientFrom,
    p.gradientTo,
  ];

  const stats: TokenSnappingStats = {
    colorsSnapped: 0,
    radiiSnapped: 0,
    strokesSnapped: 0,
    fontSizesSnapped: 0,
    titleSnapped: false,
  };

  const snappedEls = elements.map((el) => {
    const copy: FreeformElement = { ...el };

    if (copy.kind === 'text') {
      const cSnap = snapHexToPalette(copy.colorHex, textPalette, threshold);
      if (cSnap.snapped && cSnap.hex) {
        copy.colorHex = cSnap.hex;
        stats.colorsSnapped++;
      }
      if (typeof copy.fontSizePx === 'number') {
        const nearest = snapToNearestTier(copy.fontSizePx, FONT_LADDER);
        if (Math.abs(nearest - copy.fontSizePx) <= 2 && nearest !== copy.fontSizePx) {
          copy.fontSizePx = nearest;
          stats.fontSizesSnapped++;
        }
      }
    } else if (copy.kind === 'shape') {
      const fSnap = snapHexToPalette(copy.fillHex, fillPalette, threshold);
      if (fSnap.snapped && fSnap.hex) {
        copy.fillHex = fSnap.hex;
        stats.colorsSnapped++;
      }

      const bSnap = snapHexToPalette(copy.borderHex, allPalette, threshold);
      if (bSnap.snapped && bSnap.hex) {
        copy.borderHex = bSnap.hex;
        stats.colorsSnapped++;
      }

      const gFromSnap = snapHexToPalette(copy.gradientFrom, allPalette, Math.min(48, threshold));
      if (gFromSnap.snapped && gFromSnap.hex) {
        copy.gradientFrom = gFromSnap.hex;
        stats.colorsSnapped++;
      }
      const gToSnap = snapHexToPalette(copy.gradientTo, allPalette, Math.min(48, threshold));
      if (gToSnap.snapped && gToSnap.hex) {
        copy.gradientTo = gToSnap.hex;
        stats.colorsSnapped++;
      }

      const snapStops = (stops?: GradientStop[], stopThreshold = 46): GradientStop[] | undefined => {
        if (!stops || stops.length < 2) return stops;
        let localSnapped = 0;
        const mapped = stops.map((st) => {
          const res = snapHexToPalette(st.colorHex, allPalette, stopThreshold);
          if (res.snapped && res.hex) {
            localSnapped++;
            return { ...st, colorHex: res.hex };
          }
          return st;
        });
        stats.colorsSnapped += localSnapped;
        return mapped;
      };

      if (copy.gradientStops && copy.gradientStops.length >= 2) {
        copy.gradientStops = snapStops(copy.gradientStops, 42);
      }
      if (copy.borderGradientStops && copy.borderGradientStops.length >= 2) {
        copy.borderGradientStops = snapStops(copy.borderGradientStops, 56);
      }
      if (copy.bottomGlowHex) {
        const glowSnap = snapHexToPalette(copy.bottomGlowHex, [p.accent, p.accentAlt, p.gradientFrom, p.gradientTo], threshold);
        if (glowSnap.snapped && glowSnap.hex) {
          copy.bottomGlowHex = glowSnap.hex;
          stats.colorsSnapped++;
        }
      }

      // Geometry snapping: standard corner radius tiers (clamped to <= half of min dimension)
      if (
        typeof copy.radiusPx === 'number' &&
        copy.shapeKind !== 'pill' &&
        copy.shapeKind !== 'ellipse' &&
        copy.h > 8
      ) {
        const maxAllowedRadius = Math.floor(Math.min(copy.w, copy.h) / 2);
        const rawTarget =
          copy.radiusPx <= 3 ? 0 : snapToNearestTier(copy.radiusPx, RADIUS_TIERS.slice(1));
        const targetRadius = Math.min(rawTarget, maxAllowedRadius);
        if (targetRadius !== copy.radiusPx) {
          copy.radiusPx = targetRadius;
          stats.radiiSnapped++;
        }
      }

      // Stroke width normalization
      if (typeof copy.borderWidthPx === 'number' && copy.borderWidthPx > 0) {
        const targetStroke = snapToNearestTier(copy.borderWidthPx, STROKE_TIERS);
        if (targetStroke !== copy.borderWidthPx) {
          copy.borderWidthPx = targetStroke;
          stats.strokesSnapped++;
        }
      }
    } else if (copy.kind === 'line' || copy.kind === 'connector') {
      const lSnap = snapHexToPalette(copy.borderHex || copy.colorHex, allPalette, threshold);
      if (lSnap.snapped && lSnap.hex) {
        if (copy.borderHex) copy.borderHex = lSnap.hex;
        if (copy.colorHex) copy.colorHex = lSnap.hex;
        stats.colorsSnapped++;
      }
      if (typeof copy.borderWidthPx === 'number' && copy.borderWidthPx > 0) {
        const targetStroke = snapToNearestTier(copy.borderWidthPx, STROKE_TIERS);
        if (targetStroke !== copy.borderWidthPx) {
          copy.borderWidthPx = targetStroke;
          stats.strokesSnapped++;
        }
      }
    }

    return copy;
  });

  // Safe-box main title alignment on content slides (prevents vertical jitter across pages,
  // skipped when snapTitlePosition=false to prevent ghosting over original/inpainted backdrops)
  if (snapTitlePosition) {
    let titleIdx = -1;
    let bestScore = -1;
    snappedEls.forEach((el, idx) => {
      if (el.kind !== 'text' || !isLikelyMainHeadingText(el.text)) return;
      const fs = el.fontSizePx ?? 18;
      if (el.y <= 155 && fs >= 24) {
        const score = fs * 10 - el.y * 0.2;
        if (score > bestScore) {
          bestScore = score;
          titleIdx = idx;
        }
      }
    });

    if (titleIdx !== -1) {
      const titleEl = snappedEls[titleIdx];
      let touched = false;
      if (titleEl.align !== 'center' && titleEl.x >= 32 && titleEl.x <= 116 && titleEl.x !== 54) {
        titleEl.x = 54;
        touched = true;
      }
      if (titleEl.y >= 46 && titleEl.y <= 118 && titleEl.y !== 66) {
        // Guard against moving the heading upward into an existing eyebrow/kicker sitting above it
        const hasBlockingHeaderAbove = snappedEls.some((other, oIdx) => {
          if (oIdx === titleIdx || other.kind !== 'text') return false;
          const horizOverlap = other.x < titleEl.x + titleEl.w && other.x + other.w > titleEl.x;
          return horizOverlap && other.y >= 44 && other.y < titleEl.y && other.y + other.h > 64;
        });
        if (!hasBlockingHeaderAbove) {
          titleEl.y = 66;
          touched = true;
        }
      }
      const curFs = titleEl.fontSizePx ?? 32;
      const snappedHeadingFs = snapToNearestTier(curFs, HEADING_LADDER);
      if (snappedHeadingFs !== curFs) {
        titleEl.fontSizePx = snappedHeadingFs;
        stats.fontSizesSnapped++;
        touched = true;
      }
      if (titleEl.x + titleEl.w > 1226) {
        titleEl.w = Math.max(200, 1226 - titleEl.x);
        touched = true;
      }
      stats.titleSnapped = touched;
    }
  }

  return { elements: snappedEls, stats };
}

function isLikelyMainHeadingText(raw?: string): boolean {
  const clean = (raw || '').trim();
  if (!clean) return false;
  // Reject pure numbers, chapter indices ("01", "02"), and standalone KPI metrics ("98.6%", "4.6x", "$100M")
  if (
    /^[\s+\-$¥€£#]*\d+(?:[.,:/\-]\d+)*(?:\s*(?:%|倍|x|X|K|M|B|T|万|亿|ms|s|GB|TB|年|月|日))?[\s]*$/i.test(
      clean,
    )
  ) {
    return false;
  }
  const lettersOrCjk = clean.match(/[\p{L}\u4e00-\u9fff]/gu);
  return Boolean(lettersOrCjk && lettersOrCjk.length >= 2);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 3) Authoritative Ground-Truth Copy Reconciliation (Eliminates OCR/AI-Gen Typos)
// ═══════════════════════════════════════════════════════════════════════════════

function normalizeCopyForCompare(s: string): string {
  return s
    .replace(/\s+/g, '')
    .replace(/[·・•—\-–―─━:：,，.。!！?？""''\u201c\u201d\u2018\u2019()（）【】[\]「」『』]/g, '')
    .toLowerCase();
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function copySimilarity(rawA: string, rawB: string): number {
  const a = normalizeCopyForCompare(rawA);
  const b = normalizeCopyForCompare(rawB);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  const levSim = 1 - levenshteinDistance(a, b) / maxLen;

  // Character overlap (helps CJK single-char typo swaps)
  const charsA = new Map<string, number>();
  for (const ch of a) charsA.set(ch, (charsA.get(ch) || 0) + 1);
  let shared = 0;
  for (const ch of b) {
    const cnt = charsA.get(ch) || 0;
    if (cnt > 0) {
      shared++;
      charsA.set(ch, cnt - 1);
    }
  }
  const diceSim = (2 * shared) / (a.length + b.length);
  return Math.max(levSim, levSim * 0.55 + diceSim * 0.45);
}

interface GroundTruthEntry {
  text: string;
  role: 'title' | 'subtitle' | 'kicker' | 'takeaway' | 'metric' | 'item' | 'item-title' | 'item-desc';
  isBracketedTagCombo?: boolean;
  isInlineDashCombo?: boolean;
  /** Constituent strings that also count as consumed when this composite entry is bound to a text block. */
  relatedTexts?: string[];
}

const UNIQUE_SLIDE_ROLES = new Set<GroundTruthEntry['role']>([
  'title',
  'subtitle',
  'kicker',
  'takeaway',
  'item-title',
  'item-desc',
]);

function collectGroundTruthEntries(slideHint?: Partial<SlideSpec>): GroundTruthEntry[] {
  if (!slideHint) return [];
  const entries: GroundTruthEntry[] = [];
  const seen = new Set<string>();
  const push = (
    text: string | undefined,
    role: GroundTruthEntry['role'],
    extra?: { isBracketedTagCombo?: boolean; isInlineDashCombo?: boolean; relatedTexts?: string[] },
  ) => {
    const clean = (text || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    entries.push({ text: clean, role, ...extra });
  };

  push(slideHint.title, 'title');
  push(slideHint.subtitle, 'subtitle');
  push(slideHint.kicker, 'kicker');
  push(slideHint.takeaway, 'takeaway');

  for (const item of slideHint.items || []) {
    const cleanTitle = (item.title || '').trim();
    const cleanDesc = (item.description || '').trim();
    const cleanTag = (item.tag || '').trim();
    push(cleanTag, 'item');
    if (cleanTag && cleanTitle) {
      push(`${cleanTag} ${cleanTitle}`, 'item-title', { relatedTexts: [cleanTitle] });
      push(`【${cleanTag}】${cleanTitle}`, 'item-title', {
        isBracketedTagCombo: true,
        relatedTexts: [cleanTitle],
      });
    }
    if (cleanTitle && cleanDesc) {
      if (cleanTag) {
        push(`${cleanTag} ${cleanTitle} — ${cleanDesc}`, 'item-desc', {
          isInlineDashCombo: true,
          relatedTexts: [cleanTitle, cleanDesc],
        });
      }
      push(`${cleanTitle} — ${cleanDesc}`, 'item-desc', {
        isInlineDashCombo: true,
        relatedTexts: [cleanTitle, cleanDesc],
      });
    }
    if (item.value) {
      const valUnit = `${item.value}${item.unit || ''}`.trim();
      push(valUnit, 'metric');
      if (item.unit) push(item.value, 'metric');
      if (valUnit && cleanTitle) {
        push(`${valUnit} ${cleanTitle}`, 'item-title', { relatedTexts: [cleanTitle] });
        push(`${cleanTitle} ${valUnit}`, 'item-title', { relatedTexts: [cleanTitle] });
      }
    }
    push(item.delta, 'metric');
    push(cleanTitle, 'item-title');
    push(cleanDesc, 'item-desc');
    for (const b of item.bullets || []) {
      push(b, 'item-desc');
    }
  }

  return entries;
}

export function buildGroundTruthCopyPayload(
  slideHint?: Partial<SlideSpec>,
  options?: { compactEditorial?: boolean },
): Record<string, unknown> | null {
  if (!slideHint) return null;
  const compact = Boolean(options?.compactEditorial);
  const arch = slideHint.archetype;
  const payload: Record<string, unknown> = {};
  if (slideHint.kicker) payload.kicker = slideHint.kicker;
  if (slideHint.title) payload.title = slideHint.title;
  // Outline-as-Single-Source-of-Truth: NEVER silently drop user-confirmed subtitle or item descriptions
  // under compactEditorial mode (>48 / >52 chars) so Stage 1 VLM and reconciliation receive 100% of Outline copy!
  if (slideHint.subtitle?.trim()) payload.subtitle = slideHint.subtitle.trim();
  if (slideHint.takeaway?.trim() && (!compact || (arch !== 'hero-cover' && arch !== 'closing-cta'))) {
    payload.takeaway = slideHint.takeaway.trim();
  }
  if (
    arch === 'comparison-matrix' ||
    arch === 'data-chart' ||
    Boolean(slideHint.table) ||
    Boolean(slideHint.chart)
  ) {
    if (arch) payload.archetype = arch;
  }
  if (
    slideHint.table &&
    ((slideHint.table.headers && slideHint.table.headers.length > 0) ||
      (slideHint.table.rows && slideHint.table.rows.length > 0))
  ) {
    payload.table = {
      headers: slideHint.table.headers || [],
      rows: slideHint.table.rows || [],
      ...(typeof slideHint.table.highlightCol === 'number'
        ? { highlightCol: slideHint.table.highlightCol }
        : {}),
    };
  }
  if (
    slideHint.chart &&
    slideHint.chart.labels &&
    slideHint.chart.labels.length > 0 &&
    slideHint.chart.series &&
    slideHint.chart.series.length > 0
  ) {
    payload.chart = {
      type: slideHint.chart.type,
      ...(slideHint.chart.title ? { title: slideHint.chart.title } : {}),
      labels: slideHint.chart.labels,
      series: slideHint.chart.series.map((s) => ({
        name: s.name,
        values: s.values,
      })),
      ...(slideHint.chart.unit ? { unit: slideHint.chart.unit } : {}),
    };
  }
  if (slideHint.items && slideHint.items.length > 0) {
    payload.items = slideHint.items.map((it) => ({
      ...(it.tag?.trim() ? { tag: it.tag.trim() } : {}),
      ...(it.value ? { value: `${it.value}${it.unit || ''}` } : {}),
      ...(it.delta ? { delta: it.delta } : {}),
      title: it.title,
      ...(it.description?.trim() ? { description: it.description.trim() } : {}),
      ...(it.bullets && it.bullets.length > 0 ? { bullets: it.bullets } : {}),
    }));
  }
  return Object.keys(payload).length > 0 ? payload : null;
}

function extractFreeformTextContent(el: FreeformElement): string {
  if (el.text?.trim()) return el.text.trim();
  if (el.paragraphs && el.paragraphs.length > 0) {
    return el.paragraphs
      .map((p) => p.runs.map((r) => r.text).join(''))
      .join('\n')
      .trim();
  }
  return '';
}

function splitTextAcrossRunsPreservingBoundaries(
  fixedText: string,
  origRuns: Array<{ text: string; [key: string]: unknown }>,
): string[] {
  const totalOrig = origRuns.reduce((s, r) => s + r.text.length, 0);
  if (origRuns.length <= 1 || totalOrig === 0) return [fixedText];

  const out: string[] = [];
  let cursor = 0;
  for (let i = 0; i < origRuns.length; i++) {
    if (i === origRuns.length - 1) {
      out.push(fixedText.slice(cursor));
      break;
    }
    const origPart = origRuns[i].text;
    const normOrig = normalizeCopyForCompare(origPart);
    const rest = fixedText.slice(cursor);
    const prefixCand = rest.slice(0, origPart.length + 6);
    const trailingSepMatch = origPart.match(/(\s+)$/);
    const trailingDelimMatch = origPart.match(/([】\]）:：|｜·•—–\-])\s*$/);
    let take: number | null = null;

    // 1) Exact prefix match
    if (origPart.length >= 2 && rest.startsWith(origPart.trimEnd())) {
      take = origPart.trimEnd().length;
      if (trailingSepMatch) {
        // Consume ALL contiguous whitespace after the matched token so a double space in fixedText
        // never splits into run0="01 " + run1=" 黏膜纤维化"!
        const restSpaceM = rest.slice(take).match(/^[ \t]+/);
        if (restSpaceM) {
          take += restSpaceM[0].length;
        }
      }
    } else if (normOrig.length >= 2) {
      // 2) Normalized prefix match
      for (let len = 1; len <= prefixCand.length; len++) {
        if (normalizeCopyForCompare(prefixCand.slice(0, len)) === normOrig) {
          take = len;
          if (trailingDelimMatch && rest[take] === trailingDelimMatch[1]) {
            take++;
          }
          if (trailingSepMatch) {
            const restSpaceM = rest.slice(take).match(/^[ \t]+/);
            if (restSpaceM) take += restSpaceM[0].length;
          }
          break;
        }
      }
    }

    // 3) Next-run suffix anchor match: preserve boundary when run[i] changed while run[i+1] stayed intact
    if (take === null && i + 1 < origRuns.length) {
      const nextTrim = origRuns[i + 1].text.trimStart();
      if (nextTrim.length >= 2) {
        const nextIdx = rest.indexOf(nextTrim, 1);
        if (nextIdx > 0) {
          take = nextIdx;
        }
      }
    }

    // 4) Genuine delimiter / whitespace / numeric token boundary (NEVER proportionally slice mid-word!)
    if (take === null) {
      const nextLeadingDelimMatch =
        i + 1 < origRuns.length
          ? origRuns[i + 1].text.match(/^\s*([:：—–\-|｜])/)
          : null;
      if (trailingDelimMatch) {
        const delimPos = rest.indexOf(trailingDelimMatch[1], 1);
        if (delimPos > 0 && delimPos < rest.length - 1) {
          let endPos = delimPos + 1;
          const spAfter = rest.slice(endPos).match(/^[ \t]+/);
          if (spAfter) endPos += spAfter[0].length;
          take = endPos;
        }
      } else if (nextLeadingDelimMatch) {
        const delimPos = rest.indexOf(nextLeadingDelimMatch[1], 1);
        if (delimPos > 0 && delimPos < rest.length - 1) {
          take = delimPos;
        }
      } else if (trailingSepMatch) {
        const spMatch = rest.match(/^(\S+[ \t]+)/);
        if (spMatch && spMatch[1].length < rest.length) {
          take = spMatch[1].length;
        }
      } else if (/^[\d.+\-%％]+$/.test(origPart.trim())) {
        const numMatch = rest.match(/^([\d.+\-%％]+[ \t]*)/);
        if (numMatch && numMatch[1].length < rest.length) {
          take = numMatch[1].length;
        }
      }
    }

    // 5) No genuine boundary aligns cleanly -> collapse to a single clean run instead of chopping mid-word!
    if (take === null || take <= 0 || take >= rest.length) {
      return [fixedText];
    }

    // Collapse accidental multi-space trailing padding inside a matched run boundary down to a single space
    const rawSlice = rest.slice(0, take);
    const cleanedSlice = trailingSepMatch ? rawSlice.replace(/[ \t]{2,}$/, ' ') : rawSlice;
    out.push(cleanedSlice);
    cursor += take;
  }
  // Guard against adjacent runs forming double spaces (e.g. run[i] ends with " " and run[i+1] starts with " ")
  for (let i = 0; i < out.length - 1; i++) {
    if (/[ \t]$/.test(out[i]) && /^[ \t]+/.test(out[i + 1])) {
      out[i + 1] = out[i + 1].replace(/^[ \t]+/, '');
    }
  }
  return out;
}

function mapTextOntoExistingRuns<T extends { text: string }>(
  fixedText: string,
  origRuns: T[],
): T[] {
  let activeRuns = origRuns;
  if (
    activeRuns.length >= 2 &&
    /^\s*[|｜]+\s*$/.test(activeRuns[activeRuns.length - 1].text) &&
    !/[|｜]\s*$/.test(fixedText)
  ) {
    activeRuns = activeRuns.slice(0, -1);
  }
  if (
    activeRuns.length >= 2 &&
    /^\s*[|｜]+\s*$/.test(activeRuns[0].text) &&
    !/^\s*[|｜]/.test(fixedText)
  ) {
    activeRuns = activeRuns.slice(1);
  }
  const parts = splitTextAcrossRunsPreservingBoundaries(fixedText, activeRuns);
  if (parts.length === 1 && activeRuns.length >= 2) {
    const dominantRun = [...activeRuns].sort((a, b) => b.text.trim().length - a.text.trim().length)[0];
    return [{ ...dominantRun, text: parts[0] }];
  }
  return activeRuns
    .map((r, rIdx) => ({ ...r, text: parts[rIdx] ?? '' }))
    .filter((r) => r.text.length > 0);
}

export function applyReconciledTextPreservingStyle(
  el: FreeformElement,
  fixedText: string,
): FreeformElement {
  // 1) Single-paragraph single-run: update text in-place preserving all run styling
  if (
    el.paragraphs &&
    el.paragraphs.length === 1 &&
    el.paragraphs[0].runs.length === 1 &&
    !fixedText.includes('\n')
  ) {
    const p0 = el.paragraphs[0];
    const r0 = p0.runs[0];
    return {
      ...el,
      text: fixedText,
      paragraphs: [
        {
          ...p0,
          runs: [{ ...r0, text: fixedText }],
        },
      ],
    };
  }
  // 1.5) Single-paragraph multi-run (e.g. gold accent lead + cream body): preserve per-run colors/weights!
  if (
    el.paragraphs &&
    el.paragraphs.length === 1 &&
    el.paragraphs[0].runs.length >= 2 &&
    !fixedText.includes('\n')
  ) {
    const p0 = el.paragraphs[0];
    const updatedRuns = mapTextOntoExistingRuns(fixedText, p0.runs);
    if (updatedRuns.length > 0) {
      return {
        ...el,
        text: fixedText,
        paragraphs: [{ ...p0, runs: updatedRuns }],
      };
    }
  }
  // 2) Multi-paragraph rich text with matching line count: update ONLY changed paragraphs in-place
  //    so tag/title/description multi-run colors, weights & font sizes survive intact!
  const fixedLines = fixedText.split('\n');
  if (el.paragraphs && el.paragraphs.length === fixedLines.length && el.paragraphs.length >= 2 && fixedLines.length >= 2) {
    const updatedParas = el.paragraphs.map((para, pIdx) => {
      const oldLine = para.runs.map((r) => r.text).join('');
      const newLine = fixedLines[pIdx];
      if (oldLine === newLine) {
        return para;
      }
      if (para.runs.length >= 2) {
        const updatedRuns = mapTextOntoExistingRuns(newLine, para.runs);
        if (updatedRuns.length > 0) {
          return { ...para, runs: updatedRuns };
        }
      }
      const primaryRun = para.runs[0];
      return {
        ...para,
        runs: [{ ...primaryRun, text: newLine }],
      };
    });
    return {
      ...el,
      text: fixedText,
      paragraphs: updatedParas,
    };
  }
  // 2.2) Multi-paragraph rich text whose OCR-wrapped line count changed after ground-truth reconciliation
  //      (e.g. 4 OCR lines inside a bento card reconciled into 2 semantic lines: "01 科普基因\n灵感源自..."):
  //      preserve line 0's heading runs (e.g. teal "01 " + bold dark "科普基因" at 32px) AND map remaining lines
  //      onto the measured body paragraph style instead of wiping paragraphs to flat monochrome text!
  if (el.paragraphs && el.paragraphs.length >= 2 && fixedLines.length >= 2 && el.paragraphs.length !== fixedLines.length) {
    const headPara = el.paragraphs[0];
    let nextHeadRuns = headPara.runs;
    if (headPara.runs.length >= 2) {
      const mapped = mapTextOntoExistingRuns(fixedLines[0], headPara.runs);
      if (mapped.length > 0) nextHeadRuns = mapped;
    } else if (headPara.runs.length === 1) {
      nextHeadRuns = [{ ...headPara.runs[0], text: fixedLines[0] }];
    }
    const bodyParas = el.paragraphs.slice(1);
    const bodyRunPool = bodyParas.flatMap((p) => p.runs).filter((r) => (r.text || '').trim().length > 0);
    const bodyRefPara = bodyParas[0] || headPara;
    const bodyRefRun =
      bodyRunPool.find((r) => !r.bold && (r.fontWeight ?? 400) < 600) ||
      bodyRunPool[0] ||
      headPara.runs[headPara.runs.length - 1];
    const bodyFontSizes = bodyRunPool
      .map((r) => r.fontSizePx)
      .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
      .sort((a, b) => a - b);
    const medianBodyFs =
      bodyFontSizes.length > 0 ? bodyFontSizes[Math.floor(bodyFontSizes.length / 2)] : bodyRefRun?.fontSizePx;
    const updatedParas = [
      { ...headPara, runs: nextHeadRuns },
      ...fixedLines.slice(1).map((lineTxt) => ({
        ...bodyRefPara,
        runs: [
          {
            ...bodyRefRun,
            text: lineTxt,
            ...(medianBodyFs !== undefined ? { fontSizePx: medianBodyFs } : {}),
          },
        ],
      })),
    ];
    return {
      ...el,
      text: fixedText,
      paragraphs: updatedParas,
    };
  }
  // 2.5) Flattened multi-paragraph with colored accent lead run on line 1 (e.g. gold "01 文明坐标" + white body):
  //      preserve the lead accent run color/weight when unwrapped to a single soft-wrapped paragraph!
  if (
    el.paragraphs &&
    el.paragraphs.length >= 2 &&
    !fixedText.includes('\n') &&
    el.paragraphs[0].runs.length >= 2
  ) {
    const p0 = el.paragraphs[0];
    const leadRun = p0.runs[0];
    const bodyRun = p0.runs[1];
    const combinedRuns = [
      leadRun,
      {
        ...bodyRun,
        text:
          p0.runs
            .slice(1)
            .map((r) => r.text)
            .join('') +
          el.paragraphs
            .slice(1)
            .map((p) => p.runs.map((r) => r.text).join(''))
            .join(''),
      },
    ];
    const parts = splitTextAcrossRunsPreservingBoundaries(fixedText, combinedRuns);
    const updatedRuns = [
      { ...leadRun, text: parts[0] ?? '' },
      { ...bodyRun, text: parts[1] ?? '' },
    ].filter((r) => r.text.length > 0);
    if (updatedRuns.length >= 2) {
      return {
        ...el,
        text: fixedText,
        paragraphs: [{ ...p0, runs: updatedRuns }],
      };
    }
  }
  // Otherwise hoist primary run styling to top-level before clearing multi-run paragraphs
  const r0 = el.paragraphs?.[0]?.runs?.[0];
  return {
    ...el,
    text: fixedText,
    ...(el.fontSizePx === undefined && r0?.fontSizePx !== undefined ? { fontSizePx: r0.fontSizePx } : {}),
    ...(el.fontWeight === undefined && r0?.fontWeight !== undefined ? { fontWeight: r0.fontWeight } : {}),
    ...(el.bold === undefined && r0?.bold !== undefined ? { bold: r0.bold } : {}),
    ...(el.colorHex === undefined && r0?.colorHex ? { colorHex: r0.colorHex } : {}),
    ...(el.fontFamily === undefined && r0?.fontFamily ? { fontFamily: r0.fontFamily } : {}),
    paragraphs: undefined,
  };
}

export function sanitizeElementAdjacentRunSpaces(el: FreeformElement): FreeformElement {
  if (el.kind !== 'text') return el;
  let changed = false;
  let nextText = el.text;
  if (typeof nextText === 'string' && /[^\s][ \t]{2,}[^\s]/.test(nextText)) {
    nextText = nextText.replace(/([^\s])[ \t]{2,}(?=[^\s])/g, '$1 ');
    changed = true;
  }
  let nextParas = el.paragraphs;
  if (el.paragraphs && el.paragraphs.length > 0) {
    let parasChanged = false;
    const cleanedParas = el.paragraphs.map((p) => {
      if (!p.runs || p.runs.length === 0) return p;
      let runsChanged = false;
      const runsCopy = p.runs.map((r) => {
        const cleaned = (r.text || '').replace(/([^\s])[ \t]{2,}(?=[^\s])/g, '$1 ');
        if (cleaned !== r.text) {
          runsChanged = true;
          return { ...r, text: cleaned };
        }
        return r;
      });
      for (let i = 0; i < runsCopy.length - 1; i++) {
        if (/[ \t]$/.test(runsCopy[i].text) && /^[ \t]+/.test(runsCopy[i + 1].text)) {
          runsCopy[i + 1] = { ...runsCopy[i + 1], text: runsCopy[i + 1].text.replace(/^[ \t]+/, '') };
          runsChanged = true;
        }
      }
      if (!runsChanged) return p;
      parasChanged = true;
      const filtered = runsCopy.filter((r) => r.text.length > 0);
      return { ...p, runs: filtered.length > 0 ? filtered : runsCopy };
    });
    if (parasChanged) {
      nextParas = cleanedParas;
      nextText = cleanedParas.map((p) => p.runs.map((r) => r.text).join('')).join('\n');
      changed = true;
    }
  }
  return changed ? { ...el, ...(nextText !== undefined ? { text: nextText } : {}), ...(nextParas ? { paragraphs: nextParas } : {}) } : el;
}

const VALID_CJK_ABAB_REDUPLICATIVES = new Set([
  '研究', '讨论', '商量', '考虑', '了解', '整理', '打听', '学习', '锻炼', '放松',
  '休息', '检查', '清理', '收拾', '活动', '交流', '沟通', '体验', '感受', '欣赏',
  '品味', '回顾', '总结', '分析', '思考', '雪白', '火红', '碧绿', '金黄', '乌黑',
  '瓦蓝', '笔直', '滚烫', '冰凉', '暖和', '凉快', '热闹', '高兴', '开心', '痛快',
  '轻松', '简单', '仔细', '认真', '明白', '清楚', '客气', '意思', '表现', '发挥',
  '切磋', '琢磨', '品尝', '参观', '介绍', '解释', '说明', '打扫', '提醒', '叮嘱',
  '教育', '帮助', '照顾', '关心', '鼓励', '表扬', '批评', '庆祝', '纪念', '宣传',
  '展示', '彼此', '互相',
]);

const COMMON_REDUPLICATIVE_CJK_CHAR_RE =
  /^[慢好高长大小多少重浅深远近轻快早晚年天日月岁代步层点片张条座个家人声色影梦默渐微悄缓静常刚往仅种处事时户星阵幕面方正堂朗昭煌赫巍滔滚绵悠熠闪灿铮铿锵拳殷切孜兢业勤恳踏实认真坦荡稳当清楚明白平安乐幸福团圆和美红火兴旺蓬勃蒸欣栩历头井源熙攘沸扬洋满看听说想试走来去]$/;

function isValidCjkPhraseReduplicative(phrase: string): boolean {
  if (phrase.length < 2 || phrase.length > 4) return false;
  if (VALID_CJK_ABAB_REDUPLICATIVES.has(phrase)) return true;
  // Valid ABAB patterns like "一步一步" / "一天一天" / "很大很大" / "每天每天"
  if (phrase.length === 2 && /^[一很太大老小好每各][\u4e00-\u9fff]$/.test(phrase)) return true;
  // All identical characters (e.g. "哈哈", "滴滴")
  if (/^([\u4e00-\u9fff])\1+$/.test(phrase)) return true;
  return false;
}

/**
 * Cleans AI storyboard text stutters — both inline 2-to-4 CJK char phrase repeats
 * (e.g. "续写续写" -> "续写") and cross-newline repeats (e.g. "续\n续写续写雷锋故事" -> "续写雷锋故事",
 * "新时代续\n续写续写雷锋故事" -> "新时代\n续写雷锋故事") — while guarding valid Chinese
 * reduplicatives (ABAB / AA / "一步一步" / "我为人人").
 */
function cleanAiCopyStutters(
  rawText: string,
  normGtJoined: string,
): { text: string; hadStutter: boolean } {
  if (!rawText) return { text: rawText, hadStutter: false };
  const lines = rawText.split('\n');
  let hadStutter = false;
  const lineStartStutterIndices = new Set<number>();

  // 1) Inline 2-to-4 CJK char phrase stutters within each line (e.g. "续写续写" -> "续写")
  for (let li = 0; li < lines.length; li++) {
    let cur = lines[li];
    for (let pass = 0; pass < 3; pass++) {
      let passChanged = false;
      cur = cur.replace(/([\u4e00-\u9fff]{2,4})\1+/g, (full, phrase: string, offset: number) => {
        const doubled = `${phrase}${phrase}`;
        if (normGtJoined && normGtJoined.includes(doubled)) return full;
        const gtConfirmsSingle = Boolean(
          normGtJoined && normGtJoined.includes(phrase) && !normGtJoined.includes(doubled),
        );
        if (!gtConfirmsSingle && isValidCjkPhraseReduplicative(phrase)) {
          return full;
        }
        passChanged = true;
        hadStutter = true;
        if (offset === 0) lineStartStutterIndices.add(li);
        return phrase;
      });
      if (!passChanged) break;
    }
    // Ground-truth-confirmed inline 1-char stutter (e.g. "续写写雷锋" when ground truth has "续写雷锋")
    if (normGtJoined.length >= 4) {
      cur = cur.replace(/([\u4e00-\u9fff])\1/g, (full, ch: string, offset: number, str: string) => {
        if (COMMON_REDUPLICATIVE_CJK_CHAR_RE.test(ch)) return full;
        const prev = offset > 0 ? str[offset - 1] : '';
        const next = offset + 2 < str.length ? str[offset + 2] : '';
        const rawCtx = normalizeCopyForCompare(`${prev}${ch}${ch}${next}`);
        const dedupCtx = normalizeCopyForCompare(`${prev}${ch}${next}`);
        if (dedupCtx.length >= 3 && normGtJoined.includes(dedupCtx) && !normGtJoined.includes(rawCtx)) {
          hadStutter = true;
          if (offset === 0) lineStartStutterIndices.add(li);
          return ch;
        }
        return full;
      });
    }
    lines[li] = cur;
  }

  // 2) Cross-newline 1-to-4 CJK char stutters across adjacent lines
  if (lines.length >= 2) {
    for (let li = 0; li < lines.length - 1; li++) {
      const a = lines[li];
      const b = lines[li + 1];
      const aTrim = a.trim();
      const bTrim = b.trim();
      if (!aTrim || !bTrim) continue;

      // 2a) 2-to-4 char cross-newline phrase overlap ("续写\n续写雷锋" or "新时代续写\n续写雷锋")
      let handledMulti = false;
      for (let plen = Math.min(4, aTrim.length, bTrim.length); plen >= 2; plen--) {
        const tail = aTrim.slice(-plen);
        if (!/^[\u4e00-\u9fff]+$/.test(tail) || !bTrim.startsWith(tail)) continue;
        const doubled = `${tail}${tail}`;
        if (normGtJoined && normGtJoined.includes(doubled)) continue;
        const gtConfirmsSingle = Boolean(
          normGtJoined && normGtJoined.includes(tail) && !normGtJoined.includes(doubled),
        );
        if (!gtConfirmsSingle && isValidCjkPhraseReduplicative(tail)) continue;
        if (aTrim.length === plen) {
          lines[li] = '';
        } else if (bTrim.length <= plen + 2 && aTrim.length >= plen + 4) {
          lines[li + 1] = bTrim.slice(plen);
        } else {
          lines[li] = aTrim.slice(0, -plen);
        }
        hadStutter = true;
        handledMulti = true;
        break;
      }
      if (handledMulti) continue;

      // 2b) 1-char cross-newline stutter ("独立创\n创作", "续\n续写雷锋故事", "新时代续\n续写雷锋故事")
      const lastCh = aTrim[aTrim.length - 1];
      const firstCh = bTrim[0];
      if (
        lastCh === firstCh &&
        /[\u4e00-\u9fff]/.test(lastCh) &&
        !COMMON_REDUPLICATIVE_CJK_CHAR_RE.test(lastCh) &&
        bTrim.length >= 2
      ) {
        const isOrphanSingleCharLead = aTrim.length === 1;
        const followedByHeadStutter = lineStartStutterIndices.has(li + 1);
        const rawCtx = normalizeCopyForCompare(`${aTrim.slice(-2)}${bTrim.slice(0, Math.min(2, bTrim.length))}`);
        const dedupCtx = normalizeCopyForCompare(`${aTrim.slice(-2)}${bTrim.slice(1, Math.min(3, bTrim.length))}`);
        const gtConfirmsSingle = Boolean(
          normGtJoined &&
            dedupCtx.length >= 3 &&
            normGtJoined.includes(dedupCtx) &&
            !normGtJoined.includes(rawCtx),
        );
        const gtForbidsDedup = Boolean(normGtJoined && normGtJoined.includes(`${lastCh}${firstCh}`));
        if (!gtForbidsDedup && (gtConfirmsSingle || isOrphanSingleCharLead || followedByHeadStutter)) {
          if (isOrphanSingleCharLead) {
            lines[li] = '';
          } else if (bTrim.length <= 4 && aTrim.length >= 6) {
            lines[li + 1] = bTrim.slice(1);
          } else {
            lines[li] = aTrim.slice(0, -1);
          }
          hadStutter = true;
        }
      }
    }
  }

  if (!hadStutter) return { text: rawText, hadStutter: false };
  const cleaned = lines.filter((l) => l.length > 0).join('\n');
  return { text: cleaned || rawText, hadStutter: cleaned !== rawText };
}

const SURROUNDING_QUOTE_PAIRS: ReadonlyArray<[string, string]> = [
  ['\u201c', '\u201d'],
  ['\u2018', '\u2019'],
  ['「', '」'],
  ['『', '』'],
  ['"', '"'],
];

function preserveSurroundingQuotes(raw: string, replacement: string): string {
  const rawTrim = raw.trim();
  const repTrim = replacement.trim();
  if (!rawTrim || !repTrim) return replacement;
  for (const [openQ, closeQ] of SURROUNDING_QUOTE_PAIRS) {
    if (
      rawTrim.startsWith(openQ) &&
      rawTrim.endsWith(closeQ) &&
      rawTrim.length >= openQ.length + closeQ.length + 2 &&
      !repTrim.startsWith(openQ) &&
      !repTrim.endsWith(closeQ)
    ) {
      return `${openQ}${repTrim}${closeQ}`;
    }
  }
  return replacement;
}

const NO_LINE_START_PUNCT_RE = /^[、，。！？；：）》】」』”’\u201d\u2019—–\-,.!?;:\)\]]/;

function preserveMultilineBreaks(raw: string, replacement: string): string {
  if (!raw.includes('\n') || replacement.includes('\n')) return replacement;
  const rawLines = raw.split('\n').filter((l) => l.trim().length > 0);
  if (rawLines.length < 2) return replacement;
  const minRequiredLen = rawLines.length === 2 ? 6 : rawLines.length * 2 + 2;
  if (replacement.length < minRequiredLen) return replacement;

  const totalRawLen = Math.max(1, rawLines.reduce((acc, s) => acc + s.length, 0));
  const outLines: string[] = [];
  let cursor = 0;

  for (let li = 0; li < rawLines.length - 1; li++) {
    const remainingAfter = rawLines.length - 1 - li;
    const minCut = cursor + 2;
    const maxCut = replacement.length - remainingAfter * 2;
    if (maxCut <= minCut) break;

    const targetShare = rawLines[li].length / totalRawLen;
    let cut = clamp(Math.round(cursor + replacement.length * targetShare), minCut, maxCut);

    // Prefer snapping right past " — " on line 1 when the reference had a title+dash heading on line 1
    if (li === 0) {
      const dashEnd = replacement.indexOf(' — ', cursor);
      if (dashEnd !== -1 && dashEnd + 3 <= maxCut && Math.abs(dashEnd + 2 - cut) <= 5) {
        cut = dashEnd + 3;
      }
    }

    // Prefer snapping the split boundary to match the original line tail (avoids mid-word splits)
    const trimmedRawLine = rawLines[li].trim();
    for (const anchorLen of [3, 2]) {
      const tailAnchor = trimmedRawLine.slice(-anchorLen);
      if (tailAnchor.length < anchorLen) continue;
      const searchFrom = Math.max(cursor, cut - 5);
      const idxTail = replacement.indexOf(tailAnchor, searchFrom);
      if (
        idxTail !== -1 &&
        idxTail + anchorLen >= minCut &&
        idxTail + anchorLen <= maxCut &&
        Math.abs(idxTail + anchorLen - cut) <= 5
      ) {
        cut = idxTail + anchorLen;
        break;
      }
    }

    // For space-delimited Latin text, snap cut to nearest space boundary so words are never torn in half
    if (
      /[A-Za-z]/.test(replacement[cut - 1] || '') &&
      /[A-Za-z]/.test(replacement[cut] || '')
    ) {
      let bestSp = -1;
      let bestDist = Infinity;
      for (let k = Math.max(minCut, cut - 6); k <= Math.min(maxCut, cut + 6); k++) {
        if (replacement[k] === ' ') {
          const d = Math.abs(k - cut);
          if (d < bestDist) {
            bestDist = d;
            bestSp = k;
          }
        }
      }
      if (bestSp !== -1) cut = bestSp;
    }

    while (cut < maxCut && NO_LINE_START_PUNCT_RE.test(replacement.slice(cut))) {
      cut++;
    }

    outLines.push(replacement.slice(cursor, cut).trimEnd());
    cursor = cut;
    while (cursor < replacement.length && replacement[cursor] === ' ') cursor++;
  }

  if (cursor < replacement.length) {
    outLines.push(replacement.slice(cursor));
  }
  return outLines.length >= 2 ? outLines.join('\n') : replacement;
}

export interface GroundTruthReconcileContext {
  brandName?: string;
  themeName?: string;
  deckTitle?: string;
  /** 0-based slide index in the deck (used for canonical top-right page-counter reconciliation). */
  slideIndex?: number;
  /** Total slide count in the deck (multi-slide decks >= 3 rewrite duplicate top-right kickers to `0N / MM`). */
  totalSlides?: number;
}

function repairChromeSegment(
  seg: string,
  candidates: string[],
  minSim = 0.72,
): { text: string; matched: boolean; changed: boolean } {
  const cleanSeg = seg.trim();
  if (!cleanSeg || candidates.length === 0) {
    return { text: seg, matched: false, changed: false };
  }
  const normSeg = normalizeCopyForCompare(cleanSeg);
  if (!normSeg) return { text: seg, matched: false, changed: false };

  for (const cand of candidates) {
    const cleanCand = cand.trim();
    if (!cleanCand) continue;
    if (cleanSeg === cleanCand) {
      return { text: cleanSeg, matched: true, changed: false };
    }
    if (normalizeCopyForCompare(cleanCand) === normSeg) {
      // Fix cramped middle-dot or hyphen substitution (e.g. "幻构动力·SlideCraft" -> "幻构动力 · SlideCraft")
      const normalizedMidDot = cleanSeg.replace(/\s*[·・•\-–—－]\s*/g, ' · ');
      if (
        cleanCand.includes(' · ') &&
        normalizedMidDot.toLowerCase() === cleanCand.toLowerCase() &&
        cleanSeg !== cleanCand
      ) {
        return { text: cleanCand, matched: true, changed: true };
      }
      return { text: cleanSeg, matched: true, changed: false };
    }
  }

  let bestCand = '';
  let bestScore = 0;
  for (const cand of candidates) {
    const cleanCand = cand.trim();
    const normCand = normalizeCopyForCompare(cleanCand);
    if (!normCand || normCand.length < 2) continue;
    const lenRatio = normSeg.length / Math.max(1, normCand.length);
    if (lenRatio < 0.62 || lenRatio > 1.48) continue;
    const sim = copySimilarity(cleanSeg, cleanCand);
    const maxDist = Math.max(3, Math.ceil(normCand.length * 0.3));
    const dist = levenshteinDistance(normSeg, normCand);
    if (sim >= minSim && dist <= maxDist && sim > bestScore) {
      bestScore = sim;
      bestCand = cleanCand;
    }
  }
  if (bestCand) {
    return { text: bestCand, matched: true, changed: true };
  }

  // Sub-token repair for dot/bullet-delimited brand names (e.g. "春晖志愿 · Civic Sprlingt")
  const segParts = cleanSeg.split(/\s*[·・•]\s*/).filter(Boolean);
  if (segParts.length >= 2) {
    for (const cand of candidates) {
      const candParts = cand.trim().split(/\s*[·・•]\s*/).filter(Boolean);
      if (candParts.length !== segParts.length) continue;
      let anyMatched = false;
      let allClose = true;
      let anyDiff = false;
      for (let i = 0; i < segParts.length; i++) {
        const ns = normalizeCopyForCompare(segParts[i]);
        const nc = normalizeCopyForCompare(candParts[i]);
        if (!ns || !nc) {
          allClose = false;
          break;
        }
        if (ns === nc) {
          anyMatched = true;
        } else {
          const partSim = copySimilarity(segParts[i], candParts[i]);
          if (partSim >= 0.64) {
            anyDiff = true;
          } else {
            allClose = false;
            break;
          }
        }
      }
      if (anyMatched && allClose && anyDiff) {
        return { text: cand.trim(), matched: true, changed: true };
      }
    }
  } else {
    // Bare sub-token match (e.g. "Civic Sprlingt" when candidate is "春晖志愿 · Civic Springlight")
    for (const cand of candidates) {
      const candParts = cand.trim().split(/\s*[·・•]\s*/).filter(Boolean);
      if (candParts.length < 2) continue;
      for (const cp of candParts) {
        const ncp = normalizeCopyForCompare(cp);
        if (ncp.length < 4) continue;
        if (ncp === normSeg) return { text: cleanSeg, matched: true, changed: false };
        const sim = copySimilarity(cleanSeg, cp);
        if (sim >= 0.72 && levenshteinDistance(normSeg, ncp) <= Math.max(3, Math.ceil(ncp.length * 0.28))) {
          return { text: cp.trim(), matched: true, changed: true };
        }
      }
    }
  }

  return { text: cleanSeg, matched: false, changed: false };
}

function resolveCanonicalPageCounterForChrome(
  slideHint?: Partial<SlideSpec>,
  context?: GroundTruthReconcileContext,
): string | null {
  if (slideHint?.archetype === 'hero-cover' || slideHint?.sourceArchetype === 'hero-cover') {
    return null;
  }
  if (
    typeof context?.slideIndex === 'number' &&
    Number.isInteger(context.slideIndex) &&
    typeof context?.totalSlides === 'number' &&
    Number.isInteger(context.totalSlides) &&
    context.totalSlides >= 3 &&
    context.slideIndex >= 1 &&
    context.slideIndex < context.totalSlides
  ) {
    return `${String(context.slideIndex + 1).padStart(2, '0')} / ${String(context.totalSlides).padStart(2, '0')}`;
  }
  const label = slideHint?.pageNumberLabel?.trim() || '';
  const lblMatch = label.match(/^(\d{1,2})\s*\/\s*(\d{1,2})$/);
  if (lblMatch) {
    const n = Number(lblMatch[1]);
    const tot = Number(lblMatch[2]);
    if (Number.isInteger(n) && Number.isInteger(tot) && tot >= 3 && n >= 2 && n <= tot) {
      return `${String(n).padStart(2, '0')} / ${String(tot).padStart(2, '0')}`;
    }
  }
  // Fallback for closing slides when callers don't pass `context.totalSlides` (e.g. id="s5", archetype="closing-cta"):
  const isClosingHint =
    slideHint?.archetype === 'closing-cta' || slideHint?.sourceArchetype === 'closing-cta';
  if (isClosingHint && slideHint?.id) {
    const idMatch = slideHint.id.trim().match(/(?:^|[a-z_-])(\d{1,2})$/i);
    if (idMatch) {
      const n = Number(idMatch[1]);
      if (Number.isInteger(n) && n >= 3 && n <= 99) {
        const s = String(n).padStart(2, '0');
        return `${s} / ${s}`;
      }
    }
  }
  return null;
}

function estChromeVisualWidthPx(txt: string, fsPx: number): number {
  let units = 0;
  for (const ch of txt) {
    if (/[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f]/.test(ch)) {
      units += 1.04;
    } else if (ch === ' ') {
      units += 0.34;
    } else {
      units += 0.6;
    }
  }
  return Math.ceil(units * fsPx);
}

function applyReconciledChromeElement(
  el: FreeformElement,
  rawOrig: string,
  chromeFixed: string,
  allElements?: FreeformElement[],
): FreeformElement {
  const updated = applyReconciledTextPreservingStyle(el, chromeFixed);
  if (
    el.x >= 900 &&
    el.y <= 84 &&
    /^\d{2}\s*\/\s*\d{2}$/.test(chromeFixed) &&
    !/^\d{1,2}\s*\/\s*\d{1,2}$/.test(rawOrig.trim())
  ) {
    const fs = updated.fontSizePx ?? updated.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 24;
    const estCounterW = Math.max(104, Math.ceil(fs * 4.5));
    const oldRight = Math.min(1276, updated.x + updated.w);
    const nextW = updated.w > estCounterW + 24 ? estCounterW : updated.w;
    const nextX =
      nextW < updated.w ? Math.max(900, Math.round(oldRight - nextW)) : updated.x;
    return {
      ...updated,
      x: nextX,
      w: nextW,
      align: 'right',
      ...(updated.paragraphs
        ? { paragraphs: updated.paragraphs.map((p) => ({ ...p, align: 'right' as const })) }
        : {}),
    };
  }
  // When running-header reconciliation lengthens a single-line top-left header, widen `el.w` up to the
  // nearest right-side obstacle (`x - 16`, e.g. progress track or counter) so it stays cleanly on 1 line.
  if (
    el.y <= 92 &&
    el.h <= 64 &&
    el.x < 640 &&
    !chromeFixed.includes('\n') &&
    !rawOrig.includes('\n')
  ) {
    const fs = updated.fontSizePx ?? updated.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 20;
    const origVisW = estChromeVisualWidthPx(rawOrig.trim(), fs);
    const nextVisW = estChromeVisualWidthPx(chromeFixed.trim(), fs);
    const neededW = nextVisW + Math.max(16, Math.ceil(fs * 0.85));
    if ((nextVisW > origVisW || chromeFixed.trim().length > rawOrig.trim().length) && neededW > updated.w) {
      let maxRight = 1256;
      if (allElements && allElements.length > 0) {
        const bandTop = el.y - 12;
        const bandBot = el.y + Math.max(el.h, Math.ceil(fs * 1.6));
        for (const other of allElements) {
          if (other === el || other.id === el.id) continue;
          if (other.id.startsWith('scrim_') || other.w >= 1100) continue;
          if (other.x <= el.x + 80) continue;
          const otherH = Math.max(other.h, 4);
          const vOv = Math.min(bandBot, other.y + otherH) - Math.max(bandTop, other.y);
          if (
            (vOv > 0 || (other.y <= 92 && other.y + otherH >= Math.max(0, el.y - 8))) &&
            other.x >= el.x + Math.min(el.w, 120)
          ) {
            maxRight = Math.min(maxRight, Math.floor(other.x - 16));
          }
        }
      }
      const maxAllowedW = Math.max(updated.w, maxRight - updated.x);
      const nextW = Math.min(maxAllowedW, Math.ceil(neededW));
      if (nextW > updated.w) {
        return { ...updated, w: nextW };
      }
    }
  }
  return updated;
}

function reconcileRunningChromeText(
  el: FreeformElement,
  raw: string,
  slideHint?: Partial<SlideSpec>,
  context?: GroundTruthReconcileContext,
  allElements?: FreeformElement[],
): string | null {
  if (raw.includes('\n')) return null;
  const fs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
  const isTopHeader = el.y <= 92 && el.h <= 62 && fs <= 38;
  const isBottomFooter = el.y >= 628 && el.h <= 62 && fs <= 34;
  if (!isTopHeader && !isBottomFooter) return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{1,2}\s*\/\s*\d{1,2}$/.test(trimmed)) {
    if (
      isTopHeader &&
      el.x >= 900 &&
      el.y <= 84 &&
      typeof context?.slideIndex === 'number' &&
      Number.isInteger(context.slideIndex) &&
      typeof context?.totalSlides === 'number' &&
      Number.isInteger(context.totalSlides) &&
      context.slideIndex >= 0 &&
      context.totalSlides >= 1 &&
      context.slideIndex < context.totalSlides
    ) {
      const canonical = `${String(context.slideIndex + 1).padStart(2, '0')} / ${String(context.totalSlides).padStart(2, '0')}`;
      if (trimmed !== canonical) {
        return canonical;
      }
    }
    return null;
  }

  // Top-right chrome slot (x >= 900, y <= 84): if it is NOT a page counter and instead duplicates
  // the left header's kicker or the slide's kicker on a multi-slide deck (totalSlides >= 3),
  // automatically rewrite it to the exact canonical page counter (`0N / MM`, e.g. `05 / 05`)!
  if (isTopHeader && el.x >= 900 && el.y <= 84) {
    const canonicalCounter = resolveCanonicalPageCounterForChrome(slideHint, context);
    if (canonicalCounter) {
      const dupKickerSet = new Set<string>();
      const pushCand = (s?: string) => {
        const clean = (s || '').trim();
        if (clean.length >= 2) dupKickerSet.add(clean);
      };
      pushCand(slideHint?.kicker);
      if (allElements && allElements.length > 0) {
        for (const other of allElements) {
          if (other === el || other.kind !== 'text' || other.x >= 640 || other.y > 92 || other.h > 62) {
            continue;
          }
          const otherTxt = extractFreeformTextContent(other).trim();
          if (!otherTxt || otherTxt.includes('\n')) continue;
          const leftPipe = otherTxt.match(/^(.+?)\s*[|｜]\s*(.+)$/);
          if (leftPipe) {
            pushCand(leftPipe[2]);
          }
          pushCand(otherTxt);
        }
      }
      const normTrimmed = normalizeCopyForCompare(trimmed);
      const rightPipeMatch = trimmed.match(/^(.+?)\s*[|｜]\s*(.+)$/);
      const trimmedRightSeg = rightPipeMatch ? rightPipeMatch[2].trim() : '';
      const normRightSeg = trimmedRightSeg ? normalizeCopyForCompare(trimmedRightSeg) : '';
      let duplicatesKicker = false;
      for (const cand of dupKickerSet) {
        const normCand = normalizeCopyForCompare(cand);
        if (!normCand) continue;
        if (
          normTrimmed === normCand ||
          (normRightSeg && normRightSeg === normCand) ||
          (Math.min(normTrimmed.length, normCand.length) >= 3 && copySimilarity(trimmed, cand) >= 0.78) ||
          (trimmedRightSeg &&
            Math.min(normRightSeg.length, normCand.length) >= 3 &&
            copySimilarity(trimmedRightSeg, cand) >= 0.78)
        ) {
          duplicatesKicker = true;
          break;
        }
      }
      if (duplicatesKicker) {
        return canonicalCounter;
      }
    }
  }

  const GENERIC_EN_PLACEHOLDER_KICKER_RE = /^(?:SECTION|CHAPTER|PART|SLIDE)\s*\d+$/i;
  const isChineseChromeSlide =
    /[\u4e00-\u9fff]/.test(trimmed) || /[\u4e00-\u9fff]/.test(slideHint?.title || '');

  const brandCandidates = Array.from(
    new Set(
      [context?.brandName, context?.themeName, context?.deckTitle]
        .map((s) => (s || '').trim())
        .filter((s) => s.length >= 2),
    ),
  );
  const kickerCandidates = Array.from(
    new Set(
      [slideHint?.kicker, slideHint?.headerRight]
        .map((s) => (s || '').trim())
        .filter(
          (s) =>
            s.length >= 2 &&
            !(isChineseChromeSlide && GENERIC_EN_PLACEHOLDER_KICKER_RE.test(s)),
        ),
    ),
  );
  const brandHasSpacedMiddot =
    Boolean(context?.brandName?.includes(' · ')) ||
    brandCandidates.some((c) => c.includes(' · '));
  const normalizeBrandMiddot = (seg: string): string => {
    if (!/[·・•]/.test(seg)) return seg;
    if (brandHasSpacedMiddot || /(?:[·・•]\s*SlideCraft|SlideCraft\s*[·・•])/i.test(seg)) {
      return seg.replace(/\s*[·・•]\s*/g, ' · ').replace(/\s{2,}/g, ' ').trim();
    }
    return seg;
  };

  const pipeMatch = trimmed.match(/^(.+?)\s*([|｜])\s*(.+)$/);
  if (pipeMatch) {
    const [, leftRaw, sepChar, rightRaw] = pipeMatch;
    const leftTrim = leftRaw.trim();
    const rightTrim = rightRaw.trim();
    const leftRes = repairChromeSegment(leftTrim, brandCandidates, 0.7);
    const leftFinal = normalizeBrandMiddot(leftRes.text);

    let nextRight = rightTrim;
    let rightChanged = false;
    if (isTopHeader && !/^\d{1,2}\s*\/\s*\d{1,2}$/.test(rightTrim) && kickerCandidates.length > 0) {
      const rightRes = repairChromeSegment(rightTrim, kickerCandidates, 0.65);
      if (rightRes.matched) {
        nextRight = rightRes.text;
        rightChanged = rightRes.changed;
      } else if (leftRes.matched && slideHint?.kicker?.trim()) {
        // When the brand side is verified and the right side is a clipped title fragment or
        // copied kicker from another slide, restore this slide's authoritative kicker cleanly —
        // NEVER overwrite a clean Chinese storyboard kicker (e.g. "时代传唱") with an English placeholder ("SECTION 05")!
        const authKicker = slideHint.kicker.trim();
        const blockEnglishPlaceholderOverwrite =
          GENERIC_EN_PLACEHOLDER_KICKER_RE.test(authKicker) &&
          (/[\u4e00-\u9fff]/.test(rightTrim) || /[\u4e00-\u9fff]/.test(slideHint.title || ''));
        const normTitle = normalizeCopyForCompare(slideHint.title || '');
        const normRight = normalizeCopyForCompare(rightTrim);
        const isClippedTitleFragment = Boolean(
          normTitle.length >= 6 && normRight.length >= 3 && normTitle.includes(normRight),
        );
        if (
          !blockEnglishPlaceholderOverwrite &&
          (isClippedTitleFragment || (authKicker.length <= 24 && rightTrim.length <= 24)) &&
          authKicker !== rightTrim
        ) {
          nextRight = authKicker;
          rightChanged = true;
        }
      }
    }

    // Always normalize cramped header pipe spacing ("SlideCraft|目录导览" / "A |B" / "A| B" -> "A | B")
    // and compact brand middots ("幻构动力·SlideCraft" -> "幻构动力 · SlideCraft")
    const normalizedPipe = `${leftFinal} ${sepChar === '｜' ? '|' : sepChar} ${nextRight}`;
    if (leftRes.changed || leftFinal !== leftRes.text || rightChanged || normalizedPipe !== trimmed) {
      return normalizedPipe;
    }
    return null;
  }

  if (isTopHeader) {
    if (brandCandidates.length > 0) {
      const brandOnly = repairChromeSegment(trimmed, brandCandidates, 0.72);
      if (brandOnly.changed) return brandOnly.text;
    }
    if (kickerCandidates.length > 0) {
      const kickerOnly = repairChromeSegment(trimmed, kickerCandidates, 0.72);
      if (kickerOnly.changed) return kickerOnly.text;
    }
    const normalizedMiddot = normalizeBrandMiddot(trimmed);
    if (normalizedMiddot !== trimmed) return normalizedMiddot;
  } else if (isBottomFooter) {
    if (brandCandidates.length > 0) {
      const brandOnly = repairChromeSegment(trimmed, brandCandidates, 0.74);
      if (brandOnly.changed) return brandOnly.text;
    }
    const normalizedMiddot = normalizeBrandMiddot(trimmed);
    if (normalizedMiddot !== trimmed) return normalizedMiddot;
  }
  return null;
}

function orderedSubsequenceRatio(needle: string, haystack: string): number {
  if (!needle.length || !haystack.length) return 0;
  let hi = 0;
  let matched = 0;
  for (let ni = 0; ni < needle.length; ni++) {
    const pos = haystack.indexOf(needle[ni], hi);
    if (pos !== -1) {
      matched++;
      hi = pos + 1;
    }
  }
  return matched / needle.length;
}

function bigramContainmentRatio(needle: string, haystack: string): number {
  if (needle.length < 2 || haystack.length < 2) return 0;
  const total = needle.length - 1;
  let hits = 0;
  for (let i = 0; i < total; i++) {
    if (haystack.includes(needle.slice(i, i + 2))) hits++;
  }
  return hits / total;
}

function restorePrefixedTruncatedItemDescription(
  raw: string,
  slideHint: Partial<SlideSpec> | undefined,
  used: Set<string>,
  markEntryUsed: (entryOrText: GroundTruthEntry | string) => void,
): { matched: boolean; text: string } {
  const items = slideHint?.items;
  if (!items || items.length === 0) return { matched: false, text: raw };
  const joined = raw.replace(/\s*\n\s*/g, '').trim();
  if (joined.length < 6) return { matched: false, text: raw };

  for (const item of items) {
    const itTitle = (item.title || '').trim();
    const itDesc = (item.description || '').trim();
    const itTag = (item.tag || '').trim();
    if (itTitle.length < 2 || itDesc.length < 4) continue;
    if (used.has(itDesc)) continue;

    // Detect optional numeric/bracketed tag prefix matching item.tag
    let tagPrefix = '';
    let afterTag = joined;
    if (itTag) {
      const tagEsc = itTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const tagRe = new RegExp(`^(?:【${tagEsc}】\\s*|${tagEsc}(?:\\s*[|｜]\\s*|\\s+))`);
      const tm = joined.match(tagRe);
      if (tm) {
        tagPrefix = tm[0];
        afterTag = joined.slice(tm[0].length);
      }
    }

    let matchedPrefixTitle = '';
    let sepRaw = '';
    let partialDesc = '';

    if (afterTag.startsWith(itTitle)) {
      const rest = afterTag.slice(itTitle.length);
      const sepMatch = rest.match(/^(\s*[：:][ \t]*|\s*[—–\-―─━]+\s*|\s+)(.+)$/);
      if (sepMatch) {
        matchedPrefixTitle = itTitle;
        sepRaw = sepMatch[1];
        partialDesc = sepMatch[2].trim();
      }
    } else {
      const splitMatch = afterTag.match(/^([^：:—–\-―─━\n]{2,28})(\s*[：:][ \t]*|\s*[—–\-―─━]+\s*)(.+)$/);
      if (splitMatch) {
        const candTitle = splitMatch[1].trim();
        const normCandTitle = normalizeCopyForCompare(candTitle);
        const normItTitle = normalizeCopyForCompare(itTitle);
        const titleLenClose =
          Math.abs(candTitle.length - itTitle.length) <= Math.max(2, Math.floor(itTitle.length * 0.35));
        const isHighSimTitle = titleLenClose && copySimilarity(candTitle, itTitle) >= 0.65;
        const isCondensedSubseqTitle =
          normCandTitle.length >= 4 &&
          normItTitle.length >= 4 &&
          orderedSubsequenceRatio(normCandTitle, normItTitle) >= 0.85 &&
          charOverlapRatio(normCandTitle, normItTitle) >= 0.6;
        if (isHighSimTitle || isCondensedSubseqTitle) {
          matchedPrefixTitle = candTitle;
          sepRaw = splitMatch[2];
          partialDesc = splitMatch[3].trim();
        }
      }
    }

    if (!matchedPrefixTitle || !partialDesc) continue;

    const normPartial = normalizeCopyForCompare(partialDesc);
    const normDesc = normalizeCopyForCompare(itDesc);
    if (normPartial.length < 3 || normDesc.length < 4) continue;

    const cleanSep = sepRaw.includes('：')
      ? '：'
      : sepRaw.includes(':')
        ? ': '
        : /[—–\-―─━]/.test(sepRaw)
          ? ' — '
          : ' ';

    if (normPartial === normDesc) {
      markEntryUsed(itTitle);
      markEntryUsed(itDesc);
      markEntryUsed(`${itTitle} — ${itDesc}`);
      if (matchedPrefixTitle === itTitle) {
        return { matched: true, text: raw };
      }
      const fixedFlat = `${tagPrefix}${itTitle}${cleanSep}${itDesc}`;
      return { matched: true, text: raw.includes('\n') ? preserveMultilineBreaks(raw, fixedFlat) : fixedFlat };
    }

    const isExactSubstring = normPartial.length >= 4 && normDesc.includes(normPartial);
    const isHighSim = normPartial.length >= 4 && copySimilarity(normPartial, normDesc) >= 0.62;
    const isCondensedSubseq =
      normPartial.length >= 5 &&
      normPartial.length < normDesc.length &&
      orderedSubsequenceRatio(normPartial, normDesc) >= 0.78 &&
      bigramContainmentRatio(normPartial, normDesc) >= 0.45;

    if (isExactSubstring || isHighSim || isCondensedSubseq) {
      markEntryUsed(itTitle);
      markEntryUsed(itDesc);
      markEntryUsed(`${itTitle} — ${itDesc}`);
      const restoredFlat = `${tagPrefix}${itTitle}${cleanSep}${itDesc}`;
      const restored = raw.includes('\n') ? preserveMultilineBreaks(raw, restoredFlat) : restoredFlat;
      return { matched: true, text: restored };
    }
  }

  return { matched: false, text: raw };
}

function stripSpuriousEdgePipes(raw: string, auth: string): string {
  const aTrim = auth.trim();
  let out = raw;
  if (!/[|｜]\s*$/.test(aTrim) && /[|｜]\s*$/.test(out)) {
    out = out.replace(/\s*[|｜]+\s*$/, '');
  }
  if (!/^\s*[|｜]/.test(aTrim) && /^\s*[|｜]/.test(out)) {
    out = out.replace(/^\s*[|｜]+\s*/, '');
  }
  return out || raw;
}

function hasOcrSeparatorPunctMismatch(raw: string, auth: string): boolean {
  const rTrim = raw.trim();
  const aTrim = auth.trim();
  if (!rTrim || !aTrim || rTrim === aTrim) return false;
  // Spurious leading/trailing pipe separator (e.g. OCR capturing a divider bar as "02 苏麻离青奇观 |")
  // Checked before normalizeCopyForCompare equality because normalizeCopyForCompare preserves inline pipes.
  const hasSpuriousEdgePipe =
    (/[|｜]\s*$/.test(rTrim) && !/[|｜]\s*$/.test(aTrim)) ||
    (/^\s*[|｜]/.test(rTrim) && !/^\s*[|｜]/.test(aTrim));
  if (hasSpuriousEdgePipe) {
    return normalizeCopyForCompare(stripSpuriousEdgePipes(rTrim, aTrim)) === normalizeCopyForCompare(aTrim);
  }
  if (normalizeCopyForCompare(rTrim) !== normalizeCopyForCompare(aTrim)) return false;
  // OCR misreads middle-dot "·" as ASCII hyphen/dash "-" (e.g. "薪火相传 - 时代行动" vs "薪火相传 · 时代行动")
  if (/[·・•]/.test(aTrim) && /[-–—－]/.test(rTrim) && !/[·・•]/.test(rTrim)) {
    return true;
  }
  // Cramped middle-dot spacing ("A·B" vs "A · B") or cramped pipe ("A|B" vs "A | B")
  if (aTrim.includes(' · ') && rTrim.replace(/\s*[·・•\-–—－]\s*/g, ' · ') === aTrim) {
    return true;
  }
  if (aTrim.includes(' | ') && rTrim.replace(/\s*[|｜]\s*/g, ' | ') === aTrim) {
    return true;
  }
  return false;
}

function charOverlapRatio(shortStr: string, longStr: string): number {
  if (!shortStr.length || !longStr.length) return 0;
  const uniq = Array.from(new Set(shortStr.split('')));
  let hits = 0;
  for (const ch of uniq) {
    if (longStr.includes(ch)) hits++;
  }
  return hits / uniq.length;
}

function extractStandaloneItemIndexNum(text: string): number | null {
  const m = text
    .trim()
    .match(/^(?:(?:POINT|ITEM|STEP|PART|PHASE|STAGE|NO\.?)\s*)?0?([1-9]|1[0-2])$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : null;
}

function extractLeadingItemIndexNum(text: string): number | null {
  const standalone = extractStandaloneItemIndexNum(text);
  if (standalone !== null) return standalone;
  const m = text.trim().match(/^(?:【\s*)?0?([1-9]|1[0-2])(?:\s*】|\s+[A-Za-z\u4e00-\u9fff]|\s*[.、:：|｜]\s*)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : null;
}

function pruneLeakedCoverTopChrome(
  elements: FreeformElement[],
  slideHint?: Partial<SlideSpec>,
  context?: GroundTruthReconcileContext,
): { elements: FreeformElement[]; droppedCount: number } {
  const isHeroCover =
    slideHint?.archetype === 'hero-cover' || slideHint?.sourceArchetype === 'hero-cover';
  if (!isHeroCover) return { elements, droppedCount: 0 };
  if (typeof context?.slideIndex === 'number' && context.slideIndex !== 0) {
    return { elements, droppedCount: 0 };
  }

  const brandCandidates = Array.from(
    new Set(
      [context?.brandName, context?.themeName, context?.deckTitle]
        .map((s) => (s || '').trim())
        .filter((s) => s.length >= 2),
    ),
  );
  const droppedIds = new Set<string>();

  // 1) Detect leaked top-right `NN / MM` counter chrome on hero-cover
  let hasLeakedCounter = false;
  for (const el of elements) {
    if (el.kind !== 'text') continue;
    const fs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
    if (el.x >= 800 && el.y <= 84 && el.h <= 62 && fs <= 38) {
      const txt = extractFreeformTextContent(el).trim();
      if (/^\d{1,2}\s*\/\s*\d{1,2}$/.test(txt)) {
        droppedIds.add(el.id);
        hasLeakedCounter = true;
      }
    }
  }

  // 2) Detect leaked top running-header (`Brand | ...`) chrome on hero-cover
  for (const el of elements) {
    if (el.kind !== 'text' || droppedIds.has(el.id)) continue;
    const fs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
    if (el.y > 92 || el.h > 64 || fs > 38) continue;
    const txt = extractFreeformTextContent(el).trim();
    if (!txt || txt.includes('\n')) continue;
    const pipeMatch = txt.match(/^(.+?)\s*[|｜]\s*(.+)$/);
    if (!pipeMatch) continue;
    const leftSeg = pipeMatch[1].trim();
    const matchesBrand =
      /SlideCraft/i.test(leftSeg) ||
      (brandCandidates.length > 0 && repairChromeSegment(leftSeg, brandCandidates, 0.65).matched);
    if (matchesBrand || (hasLeakedCounter && el.x <= 420 && !el.groupId)) {
      droppedIds.add(el.id);
    }
  }

  // 3) Drop thin top progress/telemetry lines sitting in `y <= 56` that bled with cover chrome
  const hasLeakedTopText = droppedIds.size > 0;
  for (const el of elements) {
    if (el.kind !== 'line' || droppedIds.has(el.id)) continue;
    if (el.y <= 56 && el.h <= 10 && el.w >= 24 && el.w > el.h * 3 && el.w < 1120) {
      if (hasLeakedTopText || /(?:header|progress|telemetry|chrome)/i.test(el.id)) {
        droppedIds.add(el.id);
      }
    }
  }

  if (droppedIds.size === 0) return { elements, droppedCount: 0 };
  return {
    elements: elements.filter((el) => !droppedIds.has(el.id)),
    droppedCount: droppedIds.size,
  };
}

function enforceVerticalLineDividerBarrier(
  elements: FreeformElement[],
): { elements: FreeformElement[]; clampedCount: number } {
  const verticalDividers = elements.filter(
    (el) => el.kind === 'line' && !el.points?.length && el.h > el.w * 2,
  );
  if (verticalDividers.length === 0) return { elements, clampedCount: 0 };
  let clampedCount = 0;
  const next = elements.map((el) => {
    if (el.kind !== 'text') return el;
    let maxRight = el.x + el.w;
    for (const lineEl of verticalDividers) {
      if (lineEl.x < el.x + 40) continue;
      // Only clamp text boxes that actually collide with or cross the vertical divider (within 6px or past it),
      // avoiding needless 1-3px shaves on already-clear column boxes that fit cleanly on their existing lines.
      if (el.x + el.w <= lineEl.x - 6) continue;
      // Never slice full-width headers/banners that span far past a divider
      if (el.x + el.w > lineEl.x + 80) continue;
      const vOv = Math.min(el.y + el.h, lineEl.y + lineEl.h) - Math.max(el.y, lineEl.y);
      if (vOv < Math.min(el.h, lineEl.h) * 0.25) continue;
      maxRight = Math.min(maxRight, Math.floor(lineEl.x - 14));
    }
    const nextW = Math.max(60, maxRight - el.x);
    if (nextW < el.w) {
      clampedCount++;
      const fs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 20;
      const lh = el.lineHeightRatio ?? 1.32;
      const rawTxt = extractFreeformTextContent(el);
      const visW = estChromeVisualWidthPx(rawTxt.replace(/\s*\n\s*/g, ''), fs);
      const estLines = Math.max(1, Math.ceil(visW / Math.max(48, nextW - 4)));
      const neededH = Math.ceil(estLines * fs * lh + 6);
      const nextH = neededH > el.h ? Math.min(Math.max(el.h, 712 - el.y), neededH) : el.h;
      return { ...el, w: nextW, h: nextH };
    }
    return el;
  });
  return { elements: next, clampedCount };
}

const BARE_HEX_COLOR_TOKEN_RE = /^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?$/;
const EMBEDDED_HEX_COLOR_TOKEN_RE = /#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?(?![0-9A-Fa-f])/g;

function collectOutlineGroundedHexTokens(slideHint?: Partial<SlideSpec>): Set<string> {
  const grounded = new Set<string>();
  if (!slideHint) return grounded;
  const scan = (text?: string) => {
    if (!text) return;
    const matches = text.match(EMBEDDED_HEX_COLOR_TOKEN_RE);
    if (!matches) return;
    for (const tok of matches) grounded.add(tok.toUpperCase());
  };
  scan(slideHint.title);
  scan(slideHint.subtitle);
  scan(slideHint.kicker);
  scan(slideHint.takeaway);
  scan(slideHint.headerRight);
  scan(slideHint.pageNumberLabel);
  for (const item of slideHint.items || []) {
    scan(item.title);
    scan(item.description);
    scan(item.value);
    scan(item.unit);
    scan(item.tag);
    scan(item.delta);
    for (const b of item.bullets || []) scan(b);
  }
  if (slideHint.chart) {
    scan(slideHint.chart.title);
    scan(slideHint.chart.unit);
    for (const lbl of slideHint.chart.labels || []) scan(lbl);
    for (const s of slideHint.chart.series || []) scan(s.name);
  }
  if (slideHint.table) {
    for (const h of slideHint.table.headers || []) scan(h);
    for (const row of slideHint.table.rows || []) {
      for (const cell of row || []) scan(cell);
    }
  }
  return grounded;
}

function pruneUngroundedHexColorTextLeaks(
  elements: FreeformElement[],
  slideHint?: Partial<SlideSpec>,
): { elements: FreeformElement[]; droppedCount: number } {
  if (!slideHint) return { elements, droppedCount: 0 };
  const groundedHexes = collectOutlineGroundedHexTokens(slideHint);
  let droppedCount = 0;
  const kept = elements.filter((el) => {
    if (el.kind !== 'text') return true;
    const trimmed = extractFreeformTextContent(el).trim();
    if (!BARE_HEX_COLOR_TOKEN_RE.test(trimmed)) return true;
    if (groundedHexes.has(trimmed.toUpperCase())) return true;
    droppedCount++;
    console.log(
      `[CopyReconcile] Pruned ungrounded bare hex color text leak "${trimmed}" (id=${el.id})`,
    );
    return false;
  });
  return { elements: kept, droppedCount };
}

export function reconcileWithGroundTruthCopy(
  inputElements: FreeformElement[],
  slideHint?: Partial<SlideSpec>,
  context?: GroundTruthReconcileContext,
): { elements: FreeformElement[]; correctedCount: number } {
  const coverClean = pruneLeakedCoverTopChrome(inputElements, slideHint, context);
  const hexClean = pruneUngroundedHexColorTextLeaks(coverClean.elements, slideHint);
  const elements = hexClean.elements;
  const preDroppedCount = coverClean.droppedCount + hexClean.droppedCount;
  const entries = collectGroundTruthEntries(slideHint);
  const hasChromeContext = Boolean(
    context?.brandName?.trim() ||
      context?.themeName?.trim() ||
      context?.deckTitle?.trim() ||
      (typeof context?.totalSlides === 'number' && context.totalSlides >= 2) ||
      (typeof context?.slideIndex === 'number' && typeof context?.totalSlides === 'number' && context.totalSlides >= 1),
  );
  if (entries.length === 0 && !hasChromeContext) {
    let standaloneCorrected = preDroppedCount;
    const cleanedEls = elements.map((el) => {
      if (el.kind !== 'text') return sanitizeElementAdjacentRunSpaces(el);
      const raw = extractFreeformTextContent(el);
      if (!raw) return sanitizeElementAdjacentRunSpaces(el);
      const chromeFixed = reconcileRunningChromeText(el, raw, slideHint, context, elements);
      if (chromeFixed && chromeFixed !== raw) {
        standaloneCorrected++;
        return sanitizeElementAdjacentRunSpaces(
          applyReconciledChromeElement(el, raw, chromeFixed, elements),
        );
      }
      const stutterRes = cleanAiCopyStutters(raw, '');
      if (stutterRes.hadStutter && stutterRes.text !== raw) {
        standaloneCorrected++;
        return sanitizeElementAdjacentRunSpaces(applyReconciledTextPreservingStyle(el, stutterRes.text));
      }
      return sanitizeElementAdjacentRunSpaces(el);
    });
    const bounded = enforceVerticalLineDividerBarrier(cleanedEls);
    return {
      elements: bounded.elements,
      correctedCount: standaloneCorrected + bounded.clampedCount,
    };
  }

  const exactSet = new Set(entries.map((e) => e.text));
  const normGtJoined = entries.map((e) => normalizeCopyForCompare(e.text)).join(' ');
  const used = new Set<string>();
  const markEntryUsed = (entryOrText: GroundTruthEntry | string) => {
    if (typeof entryOrText === 'string') {
      used.add(entryOrText);
      const found = entries.find((e) => e.text === entryOrText);
      if (found?.relatedTexts) {
        for (const rel of found.relatedTexts) used.add(rel);
      }
      return;
    }
    used.add(entryOrText.text);
    if (entryOrText.relatedTexts) {
      for (const rel of entryOrText.relatedTexts) used.add(rel);
    }
  };
  let correctedCount = preDroppedCount;

  // Pre-populate `used` with all exact ground-truth entries already verbatim present on the slide
  // so an approximate/unrelated block never steals an already-matched ground-truth value.
  for (const el of elements) {
    if (el.kind !== 'text') continue;
    const raw = extractFreeformTextContent(el);
    if (!raw) continue;
    if (exactSet.has(raw)) {
      markEntryUsed(raw);
    } else if (raw.includes('\n')) {
      const joinedRaw = raw.replace(/\s*\n\s*/g, '');
      if (exactSet.has(joinedRaw)) markEntryUsed(joinedRaw);
      for (const line of raw.split('\n')) {
        const tl = line.trim();
        if (tl && exactSet.has(tl)) markEntryUsed(tl);
      }
    }
  }

  // Identify top-most main heading candidate for authoritative title locking (excluding chapter/KPI numbers)
  let topTitleIdx = -1;
  let bestHeadingScore = -1;
  elements.forEach((el, idx) => {
    if (el.kind !== 'text') return;
    const rawTxt = extractFreeformTextContent(el);
    if (!isLikelyMainHeadingText(rawTxt)) return;
    const fs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
    if ((el.y <= 165 && fs >= 24) || (el.y <= 280 && fs >= 36)) {
      const score = fs * 10 - el.y * 0.2;
      if (score > bestHeadingScore) {
        bestHeadingScore = score;
        topTitleIdx = idx;
      }
    }
  });

  // Detect split two-line titles (e.g. Slide 3 where line 1 "共启新篇：携手共筑" & line 2 "川东北文旅新标杆"
  // are emitted as two separate stacked text elements) — checks BOTH above and below topTitleIdx so even when
  // line 2 scores higher as topTitleIdx we NEVER dump the full title into one line and collide with the other!
  const splitTitleHandled = new Map<number, string | null>();
  const splitTitleCentered = new Set<number>();
  if (topTitleIdx !== -1 && slideHint?.title?.trim()) {
    const elA = elements[topTitleIdx];
    const rawA = extractFreeformTextContent(elA);
    const authTitle = slideHint.title.trim();
    const fsA = elA.fontSizePx ?? elA.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 32;
    if (rawA && !rawA.includes('\n')) {
      let bestPairIdx = -1;
      let bestPairSim = 0;
      let bestPairCentered = false;
      const singleSim = copySimilarity(rawA, authTitle);
      elements.forEach((elB, idxB) => {
        if (idxB === topTitleIdx || elB.kind !== 'text') return;
        const rawB = extractFreeformTextContent(elB);
        if (!rawB || rawB.includes('\n')) return;
        const fsB = elB.fontSizePx ?? elB.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
        const sizeRatio = Math.max(fsA, fsB) / Math.max(1, Math.min(fsA, fsB));
        const withinStandardGap = Math.abs(fsB - fsA) <= Math.max(10, fsA * 0.24);
        const withinCoverDisplayGap = Math.max(fsA, fsB) >= 64 && sizeRatio <= 3.2;
        if (!withinStandardGap && !withinCoverDisplayGap) return;
        // Stacked title lines share EITHER a left edge, a centre axis (centred hero titles such as
        // "学习雷锋好榜样：" over "童心闪耀") or a right edge.
        const leftAligned = Math.abs(elB.x - elA.x) <= 40;
        const centerAligned =
          Math.abs(elB.x + elB.w / 2 - (elA.x + elA.w / 2)) <= Math.max(28, Math.max(elA.w, elB.w) * 0.06);
        const rightAligned = Math.abs(elB.x + elB.w - (elA.x + elA.w)) <= 40;
        if (!leftAligned && !centerAligned && !rightAligned) return;
        const upper = elA.y <= elB.y ? elA : elB;
        const lower = elA.y <= elB.y ? elB : elA;
        const gapY = lower.y - (upper.y + upper.h);
        const minGapY = -Math.max(36, Math.round(Math.max(fsA, fsB) * 0.48));
        if (gapY < minGapY || gapY > 64) return;
        const combinedText = `${extractFreeformTextContent(upper)}${extractFreeformTextContent(lower)}`;
        const combinedSim = copySimilarity(combinedText, authTitle);
        const minCombinedReq = withinStandardGap ? Math.max(0.75, singleSim + 0.08) : Math.max(0.86, singleSim + 0.08);
        if (combinedSim >= minCombinedReq && combinedSim > bestPairSim) {
          bestPairSim = combinedSim;
          bestPairIdx = idxB;
          bestPairCentered = centerAligned && !leftAligned;
        }
      });

      if (bestPairIdx !== -1) {
        const elB = elements[bestPairIdx];
        const aIsUpper = elA.y <= elB.y;
        const upperIdx = aIsUpper ? topTitleIdx : bestPairIdx;
        const lowerIdx = aIsUpper ? bestPairIdx : topTitleIdx;
        if (bestPairCentered) {
          splitTitleCentered.add(upperIdx);
          splitTitleCentered.add(lowerIdx);
        }
        const raw1 = extractFreeformTextContent(elements[upperIdx]);
        const raw2 = extractFreeformTextContent(elements[lowerIdx]);
        const norm1 = normalizeCopyForCompare(raw1);
        const norm2 = normalizeCopyForCompare(raw2);
        const normAuth = normalizeCopyForCompare(authTitle);
        used.add(authTitle);
        if (norm1 + norm2 === normAuth) {
          // Both split lines are already 100% verbatim -> preserve both elements AND their rich runs untouched!
          splitTitleHandled.set(upperIdx, null);
          splitTitleHandled.set(lowerIdx, null);
        } else {
          // Find cleanest character split index in authTitle matching raw1's length ratio
          // (snapping to nearest space boundary when authTitle is space-delimited Latin text)
          let targetLen = clamp(
            Math.round((raw1.length / Math.max(1, raw1.length + raw2.length)) * authTitle.length),
            1,
            Math.max(1, authTitle.length - 1),
          );
          if (/\s/.test(authTitle) && !/[\u4e00-\u9fff]/.test(authTitle)) {
            let bestSpace = -1;
            let bestDist = Infinity;
            for (let si = 1; si < authTitle.length - 1; si++) {
              if (authTitle[si] === ' ') {
                const d = Math.abs(si - targetLen);
                if (d < bestDist) {
                  bestDist = d;
                  bestSpace = si;
                }
              }
            }
            if (bestSpace !== -1 && bestDist <= Math.max(6, Math.round(authTitle.length * 0.25))) {
              targetLen = bestSpace;
            }
          }
          const part1 = authTitle.slice(0, targetLen).replace(/[：:]\s*$/, '').trim();
          const part2 = authTitle.slice(targetLen).replace(/^[：:]\s*/, '').trim();
          splitTitleHandled.set(upperIdx, normalizeCopyForCompare(raw1) === normalizeCopyForCompare(part1) ? null : part1);
          splitTitleHandled.set(lowerIdx, normalizeCopyForCompare(raw2) === normalizeCopyForCompare(part2) ? null : part2);
        }
      }
    }
  }

  // Preserve VLM-authored split-title typography (align, fontFamily, fontWeight, fontSizePx, runs[])
  // untouched during ground-truth copy reconciliation — copy reconcile fixes text typos only, never layout styling!
  const finishSplitTitleLine = (el: FreeformElement, _idx: number): FreeformElement => {
    void splitTitleCentered;
    void _idx;
    return el;
  };
  const findBestCandidate = (
    rawText: string,
    options?: {
      preferRole?: GroundTruthEntry['role'];
      strictLineMode?: boolean;
      allowUsedSecondaryRepair?: boolean;
      hadExplicitStutter?: boolean;
    },
  ): GroundTruthEntry | null => {
    const clean = rawText.trim();
    if (!clean || exactSet.has(clean)) return null;

    const preferRole = options?.preferRole;
    const strictLineMode = Boolean(options?.strictLineMode);
    const hasBrackets = /[【\[]/.test(clean);
    const isShortNumericOrTag =
      /^(?:[\[\(]?(?:POINT|ITEM|STEP|PART|PHASE|STAGE|NO\.?)?\s*0?\d+[\]\)]?|[\+\-]?\d+(?:[.,]\d+)?\s*(?:%|％|倍|x|X|万|亿|年|岁|m|km|cm|mm|米|克|kg|GW|MW|KW|GB|TB|ms|s|\+|处|项|套)?)$/i.test(
        clean,
      );
    const isNumericLike = isShortNumericOrTag;
    const cleanDigits = isNumericLike ? clean.replace(/[^0-9]/g, '') : '';
    const unitSuffix = clean.match(/(%|倍|x|X|万|亿|处|项|套|ms|s|GB|TB)$/i)?.[1]?.toLowerCase();
    const strippedBracketClean = clean.replace(/^【[^】]{1,8}】\s*/, '').trim();

    let best: GroundTruthEntry | null = null;
    let bestScore = 0;

    const minLenRatio = strictLineMode && !isNumericLike ? 0.7 : 0.55;
    const maxLenRatio = strictLineMode && !isNumericLike ? 1.38 : 1.65;

    for (const entry of entries) {
      if (preferRole && entry.role !== preferRole) continue;
      // Strictly exclusive binding for slide-level roles AND item titles/descriptions so a second
      // text block NEVER duplicates an already-bound card description or heading — EXCEPT when a
      // secondary duplicated summary bar clearly echoes subtitle/takeaway/kicker (or has an explicit
      // AI stutter on an item description) and needs clean-copy repair!
      const isAlreadyUsed =
        UNIQUE_SLIDE_ROLES.has(entry.role) &&
        (used.has(entry.text) || Boolean(entry.relatedTexts?.some((r) => used.has(r))));
      const isSecondarySubtitleOrKeyPoint =
        entry.role === 'subtitle' || entry.role === 'takeaway' || entry.role === 'kicker';
      const allowUsedForEntry =
        isAlreadyUsed &&
        Boolean(options?.allowUsedSecondaryRepair) &&
        (isSecondarySubtitleOrKeyPoint || (Boolean(options?.hadExplicitStutter) && entry.role === 'item-desc'));
      if (isAlreadyUsed && !allowUsedForEntry) {
        continue;
      }
      // Never reuse an already-present numeric metric to overwrite a different number on the slide
      if (isNumericLike && entry.role === 'metric' && used.has(entry.text)) continue;
      // Never hallucinate 【】 brackets onto text that did not have bracket syntax
      if (entry.isBracketedTagCombo && !hasBrackets) continue;
      // Only match inline "tag title —— description" combos against text that actually has a dash/colon separator!
      if (entry.isInlineDashCombo && !(/[—–\-:：]/.test(clean) && clean.length >= 10)) continue;

      // Never overwrite a numbered tag/label ("POINT 02", "02", "PART 2") with a different index ("POINT 03", "03")
      // (metrics like "98.8%" vs "98.6%" are handled below by the dedicated digit-similarity + unit guard)
      if (isNumericLike && entry.role !== 'title' && entry.role !== 'subtitle' && entry.role !== 'metric') {
        const entryIdxDigits = entry.text.replace(/[^0-9]/g, '');
        if (cleanDigits && entryIdxDigits && cleanDigits !== entryIdxDigits && clean.length <= 14 && entry.text.length <= 14) {
          continue;
        }
      }

      const pipeStrippedClean = stripSpuriousEdgePipes(clean, entry.text);
      const cmpSource =
        !entry.isBracketedTagCombo &&
        strippedBracketClean.length >= 2 &&
        strippedBracketClean !== clean
          ? stripSpuriousEdgePipes(strippedBracketClean, entry.text)
          : pipeStrippedClean;
      const lenRatio = cmpSource.length / Math.max(1, entry.text.length);
      if (lenRatio < minLenRatio || lenRatio > maxLenRatio) continue;

      let sim = Math.max(copySimilarity(clean, entry.text), copySimilarity(cmpSource, entry.text));
      if (allowUsedForEntry) {
        const reqSecondarySim = isSecondarySubtitleOrKeyPoint ? 0.78 : 0.88;
        if (sim < reqSecondarySim) continue;
      }

      // Numeric/metric safeguard: require strong digit overlap (never overwrite "12%" with "98.6%" just because both end in "%")
      if (isNumericLike && entry.role === 'metric') {
        const entryDigits = entry.text.replace(/[^0-9]/g, '');
        if (!cleanDigits || !entryDigits) continue;
        const maxDigitLen = Math.max(cleanDigits.length, entryDigits.length);
        const digitDist = levenshteinDistance(cleanDigits, entryDigits);
        const digitSim = 1 - digitDist / maxDigitLen;
        if (digitSim < 0.5) continue;

        const entryUnit = entry.text
          .match(/(%|倍|x|X|万|亿|处|项|套|ms|s|GB|TB)$/i)?.[1]
          ?.toLowerCase();
        if (unitSuffix && entryUnit && unitSuffix === entryUnit && digitDist <= 1) {
          sim = Math.max(sim, 0.58 + digitSim * 0.35);
        }
      }

      // Preserve bracketed formatting when source already uses brackets
      const bracketBonus = hasBrackets && entry.isBracketedTagCombo ? 0.015 : 0;
      // Slight preference for unused entries
      const adjusted = (used.has(entry.text) ? sim - 0.04 : sim) + bracketBonus;
      if (adjusted > bestScore) {
        bestScore = adjusted;
        best = entry;
      }
    }

    const minThresh =
      preferRole === 'title'
        ? 0.52
        : isNumericLike
          ? 0.68
          : strictLineMode
            ? 0.72
            : 0.64;
    return best && bestScore >= minThresh ? best : null;
  };

  const normalizeNumberedItemSpacing = (rawText: string): string => {
    if (!slideHint?.items || slideHint.items.length === 0) return rawText;
    const lines = rawText.split('\n');
    let anyChanged = false;
    for (let li = 0; li < lines.length; li++) {
      const curLine = lines[li];
      let nextLine = curLine;
      for (const it of slideHint.items) {
        const itTag = (it.tag || '').trim();
        const itTitle = (it.title || '').trim();
        const itDesc = (it.description || '').trim();
        if (itTitle.length >= 2 && itDesc.length >= 2 && !itTitle.endsWith('一') && !itDesc.startsWith('一')) {
          const descPrefix = itDesc.slice(0, 2);
          const escapedTitle = itTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const escapedDescPrefix = descPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const einDashRe = new RegExp(`(${escapedTitle})\\s*[一—–―─━－]+\\s*(?=${escapedDescPrefix})`);
          const einDashTailRe = new RegExp(`(${escapedTitle})\\s*[一—–―─━－]+\\s*$`);
          if (einDashRe.test(nextLine)) {
            nextLine = nextLine.replace(einDashRe, '$1 — ');
            break;
          }
          if (li + 1 < lines.length && einDashTailRe.test(nextLine) && lines[li + 1].trim().startsWith(descPrefix)) {
            nextLine = nextLine.replace(einDashTailRe, '$1 — ');
            break;
          }
        }
        if (!itTag || !/^0?\d{1,2}$/.test(itTag)) continue;
      // Match tag prefix (exact or numeric-equivalent like "01" / "1")
      const tagVariants = [itTag];
      const numVal = Number(itTag);
      if (Number.isFinite(numVal)) {
        const plainNum = String(numVal);
        const padNum = plainNum.padStart(2, '0');
        if (!tagVariants.includes(padNum)) tagVariants.push(padNum);
        if (!tagVariants.includes(plainNum)) tagVariants.push(plainNum);
      }
      const matchedTag = tagVariants.find((tv) => curLine.startsWith(tv));
      if (!matchedTag) continue;
      const afterTag = curLine.slice(matchedTag.length);
      const spMatch = afterTag.match(/^(\s*)(.*)$/);
      if (!spMatch) continue;
      const [, spStr, bodyAfterTag] = spMatch;
      const valUnit = it.value ? `${it.value}${it.unit || ''}`.trim() : '';

      // 1) Missing space between numbered tag and value+unit heading ("031500余件文物" -> "03 1500余件文物")
      if (!spStr && valUnit && bodyAfterTag === valUnit) {
        nextLine = `${matchedTag} ${valUnit}`;
        break;
      }

      // 2) Tag + title (CJK or Latin) with missing space, cramped dash, or OCR-confused "一" for em-dash ("—")
      if (itTitle && bodyAfterTag.startsWith(itTitle)) {
        const tailAfterTitle = bodyAfterTag.slice(itTitle.length);
        const descStartsYi = Boolean(it.description?.trim().startsWith('一'));
        const dashMatch = tailAfterTitle.match(
          descStartsYi ? /^\s*[-—–―─━－]+\s*(.+)$/ : /^\s*(?:[-—–―─━－]+|一)\s*(.+)$/,
        );
        if (dashMatch && it.description?.trim()) {
          const sep = ' — ';
          nextLine = `${matchedTag} ${itTitle}${sep}${dashMatch[1].trimStart()}`;
          break;
        }
        if (/^\s*(?:[-—–―─━－]+|一)\s*$/.test(tailAfterTitle)) {
          nextLine = `${matchedTag} ${itTitle} —`;
          break;
        }
        if (!spStr && !tailAfterTitle.trim()) {
          nextLine = `${matchedTag} ${itTitle}`;
          break;
        }
      }
    }
    // 3) Untapped bare "Title一Description" / "Title — Description" / trailing "Title一" (e.g. "必听歌单一从..." or "1983年创队一")
    if (nextLine === curLine) {
      for (const it of slideHint?.items || []) {
        const itTitle = (it.title || '').trim();
        if (!itTitle || !curLine.startsWith(itTitle)) continue;
        const tailAfterTitle = curLine.slice(itTitle.length);
        const descStartsYi = Boolean(it.description?.trim().startsWith('一'));
        const dashMatch = tailAfterTitle.match(
          descStartsYi ? /^\s*[-—–―─━－]+\s*(.+)$/ : /^\s*(?:[-—–―─━－]+|一)\s*(.+)$/,
        );
        if (dashMatch && it.description?.trim()) {
          nextLine = `${itTitle} — ${dashMatch[1].trimStart()}`;
          break;
        }
        if (/^\s*一\s*$/.test(tailAfterTitle)) {
          nextLine = `${itTitle} —`;
          break;
        }
      }
    }
    if (nextLine !== curLine) {
      lines[li] = nextLine;
      anyChanged = true;
    }
    }
    const joinedAfterSpacing = anyChanged ? lines.join('\n') : rawText;
    const stutterPost = cleanAiCopyStutters(joinedAfterSpacing, normGtJoined);
    return stutterPost.hadStutter ? stutterPost.text : joinedAfterSpacing;
  };

  // Spatial anti-duplication & tight sibling-pill expansion guards:
  // (a) Timeline & compound-pill sibling affix deduplication:
  //     - Skip expanding a prefix (e.g. "1954年" -> "1954年入队") when the suffix ("入队") already exists in a nearby right/below sibling.
  //     - Skip prepending a prefix (e.g. "年度临床里程碑" -> "2026 年度临床里程碑") when the prefix ("2026") already exists in a same-row left sibling.
  const wouldDuplicateNearbySiblingSuffix = (
    el: FreeformElement,
    rawText: string,
    candidateText: string,
  ): boolean => {
    const normRaw = normalizeCopyForCompare(rawText);
    const normCand = normalizeCopyForCompare(candidateText);
    if (!normRaw || !normCand || normCand.length <= normRaw.length) return false;
    const extraSuffix = normCand.startsWith(normRaw) ? normCand.slice(normRaw.length) : '';
    const extraPrefix = normCand.endsWith(normRaw)
      ? normCand.slice(0, normCand.length - normRaw.length)
      : '';
    const elCx = el.x + el.w * 0.5;
    const elCy = el.y + el.h * 0.5;
    for (const sib of elements) {
      if (sib === el || sib.kind !== 'text') continue;
      const normSib = normalizeCopyForCompare(extractFreeformTextContent(sib));
      if (!normSib || normSib.length < 2) continue;
      const sibCx = sib.x + sib.w * 0.5;
      const sibCy = sib.y + sib.h * 0.5;
      const nearX = Math.abs(sib.x - el.x) <= 75 || Math.abs(sibCx - elCx) <= 75;
      const dy = sib.y - el.y;
      const dyGap = sib.y - (el.y + el.h);
      const nearVert = nearX && ((dy >= -8 && dy <= 85) || (dyGap >= -16 && dyGap <= 85));
      const sameRow = Math.abs(dy) <= 18 || Math.abs(sibCy - elCy) <= 18;
      const nearHorizRightSameRow =
        sameRow &&
        sib.x >= el.x + el.w - 20 &&
        sib.x <= el.x + el.w + 75;
      if (nearVert || nearHorizRightSameRow) {
        if (
          extraSuffix.length >= 2 &&
          (normSib === extraSuffix ||
            normSib.startsWith(extraSuffix) ||
            extraSuffix.startsWith(normSib))
        ) {
          return true;
        }
        if (normCand.endsWith(normSib) && normCand.length - normSib.length >= 2) {
          const prefixWithoutSib = normCand.slice(0, normCand.length - normSib.length);
          if (copySimilarity(normRaw, prefixWithoutSib) >= 0.72) {
            return true;
          }
        }
      }

      const sibRight = sib.x + sib.w;
      const sameGroup = Boolean(el.groupId && sib.groupId === el.groupId);
      const nearHorizLeftSameRow =
        sameRow &&
        (sib.x < el.x || (sameGroup && sib.x <= el.x + 8)) &&
        sibRight >= el.x - 75 &&
        (sibRight <= el.x + 36 || sameGroup);
      if (nearHorizLeftSameRow) {
        if (
          extraPrefix.length >= 2 &&
          (normSib === extraPrefix ||
            normSib.endsWith(extraPrefix) ||
            extraPrefix.startsWith(normSib) ||
            extraPrefix.endsWith(normSib))
        ) {
          return true;
        }
        if (normCand.startsWith(normSib) && normCand.length - normSib.length >= 2) {
          const suffixWithoutSib = normCand.slice(normSib.length);
          if (copySimilarity(normRaw, suffixWithoutSib) >= 0.72) {
            return true;
          }
        }
      }
    }
    return false;
  };

  // (b) Horizontal sibling pill protection: do NOT expand a concise label inside a tight horizontal
  //     sibling pill/capsule row by > 1.35x when an adjacent horizontal pill sits within <= 40px.
  const pillShapes = elements.filter(
    (sh) =>
      sh.kind === 'shape' &&
      !sh.id.startsWith('scrim_') &&
      sh.h <= 140 &&
      (sh.shapeKind === 'pill' ||
        sh.id.startsWith('vlm_cont_pill_') ||
        (sh.shapeKind === 'roundRect' && (sh.radiusPx ?? 0) >= Math.min(12, sh.h * 0.25)) ||
        (sh.w >= 80 && sh.w / Math.max(1, sh.h) >= 2.0)),
  );
  const isInTightHorizontalSiblingPill = (el: FreeformElement): boolean => {
    const cx = el.x + el.w * 0.5;
    const cy = el.y + el.h * 0.5;
    let hostPill: FreeformElement | undefined;
    let hostArea = Infinity;
    for (const sh of pillShapes) {
      const sameGrp = Boolean(el.groupId && sh.groupId === el.groupId);
      const containsCenter =
        cx >= sh.x - 6 &&
        cx <= sh.x + sh.w + 6 &&
        cy >= sh.y - 6 &&
        cy <= sh.y + sh.h + 6 &&
        el.w <= sh.w + 16 &&
        el.h <= sh.h + 16;
      if (sameGrp || containsCenter) {
        const area = sh.w * sh.h;
        if (area < hostArea) {
          hostArea = area;
          hostPill = sh;
        }
      }
    }
    if (!hostPill) return false;
    for (const sib of pillShapes) {
      if (sib === hostPill) continue;
      if (Math.abs(sib.y - hostPill.y) > 36) continue;
      const vOv = Math.min(sib.y + sib.h, hostPill.y + hostPill.h) - Math.max(sib.y, hostPill.y);
      if (vOv < Math.min(sib.h, hostPill.h) * 0.45) continue;
      const gapRight = sib.x - (hostPill.x + hostPill.w);
      const gapLeft = hostPill.x - (sib.x + sib.w);
      if ((gapRight >= -40 && gapRight <= 40) || (gapLeft >= -40 && gapLeft <= 40)) {
        return true;
      }
    }
    return false;
  };
  const wouldExpandTightHorizontalPill = (
    el: FreeformElement,
    rawText: string,
    candidateText: string,
  ): boolean => {
    if (!isInTightHorizontalSiblingPill(el)) return false;
    const normRawLen = normalizeCopyForCompare(rawText).length;
    const normCandLen = normalizeCopyForCompare(candidateText).length;
    if (normRawLen >= 2 && normCandLen > normRawLen * 1.35) return true;
    const trimRawLen = rawText.trim().length;
    const trimCandLen = candidateText.trim().length;
    return trimRawLen >= 2 && trimCandLen > trimRawLen * 1.35;
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // Outline-as-Single-Source-of-Truth Per-Card / Per-Column Cluster Binding
  // + Phantom Duplicate Item-Block Pruner (universal, zero topic hardcoding)
  // ═══════════════════════════════════════════════════════════════════════════
  const prunedElementIds = new Set<string>();
  const clusterBoundOverrides = new Map<
    string,
    { text: string; boundedWidth?: number; boundedHeight?: number }
  >();

  const specItems = slideHint?.items || [];
  if (specItems.length > 0) {
    const slideLevelTexts = [
      slideHint?.title,
      slideHint?.subtitle,
      slideHint?.kicker,
      slideHint?.takeaway,
    ]
      .map((s) => (s || '').trim())
      .filter((s) => s.length >= 2);

    const shapeByGroupId = new Map<string, FreeformElement[]>();
    for (const el of elements) {
      if (el.kind === 'shape' && el.groupId && !el.id.startsWith('scrim_')) {
        const arr = shapeByGroupId.get(el.groupId) || [];
        arr.push(el);
        shapeByGroupId.set(el.groupId, arr);
      }
    }

    const isCoverOrClosingHint =
      slideHint?.archetype === 'hero-cover' ||
      slideHint?.archetype === 'closing-cta' ||
      slideHint?.sourceArchetype === 'hero-cover' ||
      slideHint?.sourceArchetype === 'closing-cta';

    const candidateItemTextIndices: number[] = [];
    elements.forEach((el, idx) => {
      if (el.kind !== 'text') return;
      if (idx === topTitleIdx || splitTitleHandled.has(idx)) return;
      const rawTxt = extractFreeformTextContent(el).trim();
      if (!rawTxt) return;
      const fs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
      // Exclude running top header, tiny bottom footer chrome, and page index counters
      if (el.textRole === 'header' || el.textRole === 'footer') return;
      if (!isCoverOrClosingHint && el.y <= 92 && el.h <= 62 && fs <= 38) return;
      if (!isCoverOrClosingHint && el.y >= 672 && el.h <= 40 && fs <= 18) return;
      if (/^\d{1,2}\s*\/\s*\d{1,2}$/.test(rawTxt)) return;
      // Exclude slide-level title / subtitle / kicker / takeaway unless it closely matches an item
      let maxSlideSim = 0;
      for (const st of slideLevelTexts) {
        maxSlideSim = Math.max(maxSlideSim, copySimilarity(rawTxt, st));
      }
      if (maxSlideSim >= 0.78) {
        let maxItemSim = 0;
        for (const it of specItems) {
          maxItemSim = Math.max(
            maxItemSim,
            copySimilarity(rawTxt, it.title || ''),
            it.description ? copySimilarity(rawTxt, it.description) : 0,
          );
        }
        if (maxItemSim < maxSlideSim) return;
      }
      candidateItemTextIndices.push(idx);
    });

    interface ItemCluster {
      texts: Array<{ idx: number; el: FreeformElement; raw: string }>;
      hostGroupId?: string;
      indexNum: number | null;
      hasStandaloneIndexEl: boolean;
      boundItemIdx?: number;
      titleMatchScore: number;
    }

    const clusters: ItemCluster[] = [];
    const groupedBuckets = new Map<string, Array<{ idx: number; el: FreeformElement; raw: string }>>();
    const spatialPool: Array<{ idx: number; el: FreeformElement; raw: string }> = [];

    for (const idx of candidateItemTextIndices) {
      const el = elements[idx];
      const raw = cleanAiCopyStutters(extractFreeformTextContent(el), normGtJoined).text.trim();
      const entry = { idx, el, raw };
      if (el.groupId) {
        const arr = groupedBuckets.get(el.groupId) || [];
        arr.push(entry);
        groupedBuckets.set(el.groupId, arr);
      } else {
        spatialPool.push(entry);
      }
    }

    const makeCluster = (
      texts: Array<{ idx: number; el: FreeformElement; raw: string }>,
      hostGroupId?: string,
    ): ItemCluster => {
      let indexNum: number | null = null;
      let hasStandaloneIndexEl = false;
      for (const t of texts) {
        const sn = extractStandaloneItemIndexNum(t.raw);
        if (sn !== null) {
          indexNum = sn;
          hasStandaloneIndexEl = true;
          break;
        }
      }
      if (indexNum === null) {
        for (const t of texts) {
          const ln = extractLeadingItemIndexNum(t.raw);
          if (ln !== null) {
            indexNum = ln;
            break;
          }
        }
      }
      return { texts, hostGroupId, indexNum, hasStandaloneIndexEl, titleMatchScore: 0 };
    };

    // 1) Process grouped buckets: keep single-column card groups intact (splitting stacked numbered
    //    sub-blocks inside the same column card!), and send slide-wide multi-column containers to spatialPool.
    for (const [grpId, bucket] of groupedBuckets.entries()) {
      const grpShapes = shapeByGroupId.get(grpId) || [];
      const maxShapeW = grpShapes.reduce((m, s) => Math.max(m, s.w), 0);
      const hasMultiHorizontalCols = bucket.some((a, ai) =>
        bucket.slice(ai + 1).some(
          (b) => Math.abs(a.el.y - b.el.y) <= 45 && Math.abs(a.el.x - b.el.x) >= 140,
        ),
      );
      if (maxShapeW > 640 && hasMultiHorizontalCols) {
        spatialPool.push(...bucket);
        continue;
      }
      const sortVisualOrder = (
        a: { el: FreeformElement },
        b: { el: FreeformElement },
      ): number => {
        const aCy = a.el.y + a.el.h * 0.5;
        const bCy = b.el.y + b.el.h * 0.5;
        const rowTol = Math.max(10, Math.min(a.el.h, b.el.h) * 0.55);
        if (Math.abs(aCy - bCy) <= rowTol) return a.el.x - b.el.x;
        return a.el.y - b.el.y;
      };
      const sorted = [...bucket].sort(sortVisualOrder);
      // Never split a single bounded card group into multiple clusters unless it genuinely holds
      // >= 2 standalone index badges (prevents splitting a side-by-side "02" badge from its own heading!).
      const standaloneIndexCount = sorted.filter((it) => extractStandaloneItemIndexNum(it.raw) !== null).length;
      if (standaloneIndexCount < 2) {
        clusters.push(makeCluster(sorted, grpId));
        continue;
      }
      let curSub: Array<{ idx: number; el: FreeformElement; raw: string }> = [];
      let curSubHasStandaloneIndex = false;
      for (const item of sorted) {
        const isNewIndexBadge = extractStandaloneItemIndexNum(item.raw) !== null;
        if (isNewIndexBadge && curSubHasStandaloneIndex) {
          clusters.push(makeCluster(curSub, grpId));
          curSub = [item];
          curSubHasStandaloneIndex = true;
        } else {
          curSub.push(item);
          if (isNewIndexBadge) curSubHasStandaloneIndex = true;
        }
      }
      if (curSub.length > 0) {
        clusters.push(makeCluster(curSub, grpId));
      }
    }

    // 2) Process ungrouped / slide-wide container texts into vertical column stacks
    if (spatialPool.length > 0) {
      const sortedSpatial = [...spatialPool].sort((a, b) => a.el.y - b.el.y || a.el.x - b.el.x);
      const spatialStacks: Array<Array<{ idx: number; el: FreeformElement; raw: string }>> = [];
      for (const entry of sortedSpatial) {
        const isStandaloneIdx = extractStandaloneItemIndexNum(entry.raw) !== null;
        const entryFs = entry.el.fontSizePx ?? entry.el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
        let bestStackIdx = -1;
        let bestGap = Infinity;
        for (let si = 0; si < spatialStacks.length; si++) {
          const stack = spatialStacks[si];
          if (stack.length >= 4) continue;
          const prev = stack[stack.length - 1];
          // A new standalone numeric index badge starts a new item block
          if (isStandaloneIdx) continue;
          const prevFs = prev.el.fontSizePx ?? prev.el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
          // Do not merge a much larger heading below a smaller body paragraph into the same block
          if (prevFs <= 34 && entryFs >= prevFs * 1.18 && stack.length >= 2) continue;
          const dyGap = entry.el.y - (prev.el.y + prev.el.h);
          if (dyGap < -18 || dyGap > 56 || entry.el.y < prev.el.y + 6) continue;
          const dxLeft = Math.abs(entry.el.x - prev.el.x);
          const prevCx = prev.el.x + prev.el.w * 0.5;
          const entryCx = entry.el.x + entry.el.w * 0.5;
          const hOv =
            Math.min(entry.el.x + entry.el.w, prev.el.x + prev.el.w) -
            Math.max(entry.el.x, prev.el.x);
          const aligned =
            dxLeft <= 55 ||
            Math.abs(entryCx - prevCx) <= 65 ||
            hOv >= Math.min(entry.el.w, prev.el.w) * 0.55;
          if (!aligned) continue;
          const scoreGap = Math.max(0, dyGap) + dxLeft * 0.35;
          if (scoreGap < bestGap) {
            bestGap = scoreGap;
            bestStackIdx = si;
          }
        }
        if (bestStackIdx !== -1) {
          spatialStacks[bestStackIdx].push(entry);
        } else {
          spatialStacks.push([entry]);
        }
      }
      for (const st of spatialStacks) {
        clusters.push(makeCluster(st, undefined));
      }
    }

    // 3) Score clusters 1:1 against specItems
    const scoreClusterAgainstItem = (
      cluster: ItemCluster,
      itemIdx: number,
    ): { total: number; titleSim: number } => {
      const item = specItems[itemIdx];
      const itTitle = (item.title || '').trim();
      const itDesc = (item.description || '').trim();
      const itTag = (item.tag || '').trim();
      const itValUnit = item.value ? `${item.value}${item.unit || ''}`.trim() : '';
      const itemIndexNum = extractStandaloneItemIndexNum(itTag) ?? itemIdx + 1;

      let bestTitleSim = 0;
      let bestValSim = 0;
      let bestDescAffinity = 0;

      for (let ti = 0; ti < cluster.texts.length; ti++) {
        const raw = cluster.texts[ti].raw;
        const strippedTag = raw.replace(/^(?:【\s*\d{1,2}\s*】|0?\d{1,2}\s*[.、:：|｜\s]+)\s*/, '').trim();
        if (itTitle) {
          bestTitleSim = Math.max(
            bestTitleSim,
            copySimilarity(raw, itTitle),
            strippedTag ? copySimilarity(strippedTag, itTitle) : 0,
            itTag ? copySimilarity(raw, `${itTag} ${itTitle}`) : 0,
          );
          if (ti + 1 < cluster.texts.length) {
            const combo = `${raw}${cluster.texts[ti + 1].raw}`;
            bestTitleSim = Math.max(bestTitleSim, copySimilarity(combo, itTitle));
          }
        }
        if (itValUnit) {
          bestValSim = Math.max(
            bestValSim,
            copySimilarity(raw, itValUnit),
            item.value ? copySimilarity(raw, item.value) : 0,
          );
        }
        if (itDesc && extractStandaloneItemIndexNum(raw) === null) {
          const normRaw = normalizeCopyForCompare(raw);
          const normDesc = normalizeCopyForCompare(itDesc);
          if (normRaw.length >= 2 && normDesc.length >= 4) {
            const subseq = orderedSubsequenceRatio(normRaw, normDesc);
            const bg = bigramContainmentRatio(normRaw, normDesc);
            const sim = copySimilarity(raw, itDesc);
            bestDescAffinity = Math.max(
              bestDescAffinity,
              sim,
              normRaw.length <= normDesc.length ? subseq * 0.85 : 0,
              bg,
            );
          }
        }
      }

      let total = 0;
      if (bestTitleSim >= 0.65) total += 10 * bestTitleSim;
      else if (bestTitleSim >= 0.45) total += 5 * bestTitleSim;
      if (bestValSim >= 0.85) total += 8.0;
      if (bestDescAffinity >= 0.55) total += 3.0 * bestDescAffinity;
      if (cluster.indexNum !== null) {
        if (cluster.indexNum === itemIndexNum) {
          total += 3.5;
        } else if (cluster.hasStandaloneIndexEl) {
          total -= 4.0;
        }
      }
      return { total, titleSim: bestTitleSim };
    };

    const candidatePairs: Array<{ ci: number; ii: number; score: number; titleSim: number }> = [];
    for (let ci = 0; ci < clusters.length; ci++) {
      for (let ii = 0; ii < specItems.length; ii++) {
        const res = scoreClusterAgainstItem(clusters[ci], ii);
        if (res.total >= 5.0) {
          candidatePairs.push({ ci, ii, score: res.total, titleSim: res.titleSim });
        }
      }
    }
    candidatePairs.sort((a, b) => b.score - a.score);

    const boundClusters = new Set<number>();
    const boundItems = new Set<number>();
    const boundIndexNums = new Set<number>();

    for (const pair of candidatePairs) {
      if (boundClusters.has(pair.ci) || boundItems.has(pair.ii)) continue;
      boundClusters.add(pair.ci);
      boundItems.add(pair.ii);
      clusters[pair.ci].boundItemIdx = pair.ii;
      clusters[pair.ci].titleMatchScore = pair.titleSim;
      if (clusters[pair.ci].indexNum !== null) {
        boundIndexNums.add(clusters[pair.ci].indexNum!);
      }
    }

    // 4) Phantom Duplicate Item-Block Pruner:
    //    When a slide has > spec.items.length numbered item blocks and an extra unbound block
    //    duplicates an already-bound index number (e.g. a second "03" card like S5's "03 近我的精神 / 日常主动助人")
    //    without matching any remaining unused spec.item, cleanly drop its texts (+ orphan card shape if empty)!
    const numberedClusterCount = clusters.filter((c) => c.indexNum !== null).length;
    if (specItems.length >= 2 && numberedClusterCount > specItems.length) {
      const remainingUnboundItems = specItems
        .map((it, idx) => ({ it, idx }))
        .filter(({ idx }) => !boundItems.has(idx));

      for (let ci = 0; ci < clusters.length; ci++) {
        if (boundClusters.has(ci)) continue;
        const c = clusters[ci];
        if (c.indexNum === null || !boundIndexNums.has(c.indexNum)) continue;

        // Ensure this cluster does NOT legitimately match any still-unused spec item
        let matchesUnusedItem = false;
        for (const rem of remainingUnboundItems) {
          const remScore = scoreClusterAgainstItem(c, rem.idx);
          if (remScore.titleSim >= 0.55 || remScore.total >= 5.5) {
            matchesUnusedItem = true;
            break;
          }
        }
        if (matchesUnusedItem) continue;

        // Confirm either all spec items are already bound OR this block echoes an already-bound item
        let echoesBoundItem = remainingUnboundItems.length === 0;
        if (!echoesBoundItem) {
          for (const bi of boundItems) {
            const bScore = scoreClusterAgainstItem(c, bi);
            if (bScore.titleSim >= 0.55 || bScore.total >= 6.0) {
              echoesBoundItem = true;
              break;
            }
          }
        }
        if (!echoesBoundItem) continue;

        for (const t of c.texts) {
          prunedElementIds.add(t.el.id);
        }
        correctedCount += c.texts.length;
      }

      // Drop orphan card/badge shape(s) whose groupId now has ZERO surviving non-shape content!
      if (prunedElementIds.size > 0) {
        const affectedGroups = new Set<string>();
        for (const el of elements) {
          if (prunedElementIds.has(el.id) && el.groupId) {
            affectedGroups.add(el.groupId);
          }
        }
        for (const grpId of affectedGroups) {
          const hasSurvivingContent = elements.some(
            (el) =>
              el.groupId === grpId &&
              el.kind !== 'shape' &&
              el.kind !== 'line' &&
              !prunedElementIds.has(el.id),
          );
          if (!hasSurvivingContent) {
            for (const el of elements) {
              if (el.groupId === grpId && (el.kind === 'shape' || el.kind === 'line')) {
                prunedElementIds.add(el.id);
              }
            }
          }
        }
      }
    }

    // 5) Compute bounded column-width & height helper so restoring a longer outline description
    //    NEVER widens a column box into an adjacent column or right-side photo!
    const computeBoundedBoxForExpansion = (
      bodyEl: FreeformElement,
      rawBody: string,
      authDesc: string,
      hostGroupId?: string,
    ): { boundedWidth?: number; boundedHeight?: number } => {
      if (authDesc.length < rawBody.length * 1.45 || authDesc.length < 12) return {};
      let maxRightX = 1224;
      let maxBottomY = 696;

      // (a) Enclosing card shape boundary (grouped or geometric)
      const enclosingCards = elements.filter(
        (sh) =>
          sh.kind === 'shape' &&
          !sh.id.startsWith('scrim_') &&
          !prunedElementIds.has(sh.id) &&
          sh.w <= 640 &&
          ((hostGroupId && sh.groupId === hostGroupId) ||
            (bodyEl.x >= sh.x - 4 &&
              bodyEl.x + bodyEl.w <= sh.x + sh.w + 8 &&
              bodyEl.y >= sh.y - 4 &&
              bodyEl.y + bodyEl.h <= sh.y + sh.h + 12)),
      );
      for (const card of enclosingCards) {
        maxRightX = Math.min(maxRightX, card.x + card.w - 14);
        maxBottomY = Math.min(maxBottomY, card.y + card.h - 10);
      }

      // (b) Adjacent text column to the right in the same vertical band
      for (const other of elements) {
        if (other.id === bodyEl.id || prunedElementIds.has(other.id)) continue;
        if (other.kind === 'text') {
          if (
            other.x > bodyEl.x + 20 &&
            other.y < bodyEl.y + Math.max(bodyEl.h, 110) &&
            other.y + other.h > bodyEl.y - 60
          ) {
            maxRightX = Math.min(maxRightX, other.x - 18);
          }
          // Lower text directly below in same horizontal column
          const hOv =
            Math.min(other.x + other.w, bodyEl.x + Math.max(bodyEl.w, 240)) -
            Math.max(other.x, bodyEl.x);
          if (hOv > 20 && other.y > bodyEl.y + 18) {
            maxBottomY = Math.min(maxBottomY, other.y - 10);
          }
        } else if (
          other.kind === 'line' &&
          !other.points?.length &&
          other.h > other.w * 2 &&
          other.x >= bodyEl.x + 40 &&
          bodyEl.x + bodyEl.w <= other.x + 80
        ) {
          const vOv =
            Math.min(bodyEl.y + Math.max(bodyEl.h, 80), other.y + other.h) -
            Math.max(bodyEl.y, other.y);
          if (vOv >= Math.min(bodyEl.h, other.h) * 0.25) {
            maxRightX = Math.min(maxRightX, other.x - 14);
          }
        } else if (
          (other.kind === 'image' || other.kind === 'chart' || other.kind === 'table') &&
          other.w < 1180 &&
          other.x > bodyEl.x + 20 &&
          other.y < bodyEl.y + Math.max(bodyEl.h, 110) &&
          other.y + other.h > bodyEl.y - 40
        ) {
          maxRightX = Math.min(maxRightX, other.x - 16);
        }
      }

      const maxAllowedW = Math.max(bodyEl.w, Math.floor(maxRightX - bodyEl.x));
      let boundedWidth: number | undefined;
      // Only gently widen severely cramped abbreviated boxes (<220px, e.g. 4-char "参军入党" w=156)
      // strictly within their own unobstructed column room (NEVER beyond maxAllowedW or 260px!)
      if (bodyEl.w < 220 && maxAllowedW > bodyEl.w + 8) {
        boundedWidth = Math.min(maxAllowedW, 260);
      }

      const effW = boundedWidth ?? bodyEl.w;
      const fs = bodyEl.fontSizePx ?? bodyEl.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 20;
      const charsPerLine = Math.max(4, Math.floor(effW / Math.max(10, fs * 0.96)));
      const estLines = Math.ceil(authDesc.length / charsPerLine);
      const neededH = Math.ceil(estLines * fs * 1.32 + 6);
      const maxAllowedH = Math.max(bodyEl.h, Math.floor(maxBottomY - bodyEl.y));
      const boundedHeight =
        neededH > bodyEl.h + 4 && maxAllowedH > bodyEl.h + 4
          ? Math.min(maxAllowedH, neededH)
          : undefined;

      return { boundedWidth, boundedHeight };
    };

    // 6) Per-cluster verbatim outline description restoration (even when storyboard heavily summarized, lenRatio < 0.55!)
    for (const c of clusters) {
      if (c.boundItemIdx === undefined) continue;
      const item = specItems[c.boundItemIdx];
      const authDesc = (item.description || '').trim();
      if (!authDesc || authDesc.length < 4 || used.has(authDesc)) continue;

      const itTitle = (item.title || '').trim();
      const itTag = (item.tag || '').trim();
      const itValUnit = item.value ? `${item.value}${item.unit || ''}`.trim() : '';

      const titleOrMetaIds = new Set<string>();
      for (let ti = 0; ti < c.texts.length; ti++) {
        const t = c.texts[ti];
        if (extractStandaloneItemIndexNum(t.raw) !== null || t.el.textRole === 'card-title' || t.el.textRole === 'badge') {
          titleOrMetaIds.add(t.el.id);
          continue;
        }
        const strippedTag = t.raw.replace(/^(?:【\s*\d{1,2}\s*】|0?\d{1,2}\s*[.、:：|｜\s]+)\s*/, '').trim();
        const tSim = itTitle
          ? Math.max(
              copySimilarity(t.raw, itTitle),
              strippedTag ? copySimilarity(strippedTag, itTitle) : 0,
              itTag ? copySimilarity(t.raw, `${itTag} ${itTitle}`) : 0,
            )
          : 0;
        // Detect split two-element title FIRST (e.g. "1954年" + "入队" === "1954年入队")
        // so the continuation element is NEVER misclassified as a body slot!
        if (itTitle && ti + 1 < c.texts.length) {
          const combo = `${t.raw}${c.texts[ti + 1].raw}`;
          const comboSim = copySimilarity(combo, itTitle);
          if (comboSim >= 0.85 && comboSim > tSim + 0.08) {
            titleOrMetaIds.add(t.el.id);
            titleOrMetaIds.add(c.texts[ti + 1].el.id);
            continue;
          }
        }
        if (tSim >= 0.65) {
          titleOrMetaIds.add(t.el.id);
          continue;
        }
        if (
          itValUnit &&
          Math.max(
            copySimilarity(t.raw, itValUnit),
            item.value ? copySimilarity(t.raw, item.value) : 0,
          ) >= 0.85
        ) {
          titleOrMetaIds.add(t.el.id);
        }
      }

      const bodyCandidates = c.texts.filter((t) => !titleOrMetaIds.has(t.el.id));
      if (bodyCandidates.length !== 1) continue;
      const bodyEntry = bodyCandidates[0];
      const bodyEl = bodyEntry.el;
      const rawBody = bodyEntry.raw;
      if (!rawBody) continue;

      // Category A1 guard: NEVER strip an inline "<item.title>：<desc>" lead-in (or styled bold lead-in run)
      // when a KPI/metric card puts its title + description in one combined body box!
      const joinedBody = rawBody.replace(/\s*\n\s*/g, '').trim();
      let inlineTagPrefix = '';
      let inlineAfterTag = joinedBody;
      if (itTag) {
        const tagEsc = itTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const tagRe = new RegExp(`^(?:【${tagEsc}】\\s*|${tagEsc}(?:\\s*[|｜]\\s*|\\s+))`);
        const tm = joinedBody.match(tagRe);
        if (tm) {
          inlineTagPrefix = tm[0];
          inlineAfterTag = joinedBody.slice(tm[0].length);
        }
      }
      let inlineLeadTitle = '';
      let inlineSepRaw = '';
      let inlinePartialDesc = '';
      if (itTitle.length >= 2) {
        if (inlineAfterTag.startsWith(itTitle)) {
          const rest = inlineAfterTag.slice(itTitle.length);
          const sepMatch = rest.match(/^(\s*[：:][ \t]*|\s*[—–\-―─━]+\s*|\s+)(.+)$/);
          if (sepMatch) {
            inlineLeadTitle = itTitle;
            inlineSepRaw = sepMatch[1];
            inlinePartialDesc = sepMatch[2].trim();
          }
        } else {
          const splitMatch = inlineAfterTag.match(
            /^([^：:—–\-―─━\n]{2,28})(\s*[：:][ \t]*|\s*[—–\-―─━]+\s*)(.+)$/,
          );
          if (splitMatch) {
            const candTitle = splitMatch[1].trim();
            const normCandTitle = normalizeCopyForCompare(candTitle);
            const normItTitle = normalizeCopyForCompare(itTitle);
            const matchesItTitle =
              normCandTitle.length >= 2 &&
              normItTitle.length >= 2 &&
              (copySimilarity(candTitle, itTitle) >= 0.6 ||
                (normCandTitle.length >= 3 &&
                  orderedSubsequenceRatio(normCandTitle, normItTitle) >= 0.75 &&
                  charOverlapRatio(normCandTitle, normItTitle) >= 0.55) ||
                (normItTitle.length >= 3 &&
                  orderedSubsequenceRatio(normItTitle, normCandTitle) >= 0.75 &&
                  charOverlapRatio(normItTitle, normCandTitle) >= 0.55));
            if (matchesItTitle) {
              inlineLeadTitle = candTitle;
              inlineSepRaw = splitMatch[2];
              inlinePartialDesc = splitMatch[3].trim();
            }
          }
        }
      }

      const hasInlineLeadTitle = Boolean(inlineLeadTitle && inlinePartialDesc);
      const inlineCleanSep = inlineSepRaw.includes('：')
        ? '：'
        : inlineSepRaw.includes(':')
          ? ': '
          : /[—–\-―─━]/.test(inlineSepRaw)
            ? ' — '
            : ' ';
      const normAuth = normalizeCopyForCompare(authDesc);
      const normItTitle = normalizeCopyForCompare(itTitle);
      const desiredTargetText =
        hasInlineLeadTitle && itTitle && !(normItTitle && normAuth.startsWith(normItTitle))
          ? `${inlineTagPrefix}${itTitle}${inlineCleanSep}${authDesc}`
          : hasInlineLeadTitle
            ? `${inlineTagPrefix}${authDesc}`
            : authDesc;

      if (
        wouldExpandTightHorizontalPill(bodyEl, rawBody, desiredTargetText) ||
        wouldDuplicateNearbySiblingSuffix(bodyEl, rawBody, desiredTargetText)
      ) {
        continue;
      }

      const compareRaw = hasInlineLeadTitle ? inlinePartialDesc : rawBody;
      const normRaw = normalizeCopyForCompare(compareRaw);
      if (!normRaw || !normAuth) continue;
      if (normRaw === normAuth || hasOcrSeparatorPunctMismatch(compareRaw, authDesc)) {
        const inlinePrefixNeedsUpgrade =
          hasInlineLeadTitle && normalizeCopyForCompare(inlineLeadTitle) !== normItTitle;
        if (inlinePrefixNeedsUpgrade || hasOcrSeparatorPunctMismatch(compareRaw, authDesc)) {
          const quoted = preserveSurroundingQuotes(rawBody, desiredTargetText);
          const restored =
            rawBody.includes('\n') && !quoted.includes('\n') && rawBody.length >= quoted.length * 0.65
              ? preserveMultilineBreaks(rawBody, quoted)
              : quoted;
          const bounds = computeBoundedBoxForExpansion(bodyEl, rawBody, desiredTargetText, c.hostGroupId);
          clusterBoundOverrides.set(bodyEl.id, { text: restored, ...bounds });
          if (hasInlineLeadTitle && itTitle) markEntryUsed(itTitle);
          markEntryUsed(authDesc);
        } else if (hasInlineLeadTitle) {
          if (itTitle) markEntryUsed(itTitle);
          markEntryUsed(authDesc);
        }
        continue;
      }
      if (normRaw.length > normAuth.length && normRaw.includes(normAuth)) {
        if (hasInlineLeadTitle) {
          if (itTitle) markEntryUsed(itTitle);
          markEntryUsed(authDesc);
        }
        continue;
      }

      // If this card has NO separate title element and the body box already has a distinct styled bold/colored
      // inline lead-in run ending with ":" / "：" / "—" (e.g. merged multi-item card), never strip that lead-in!
      if (!hasInlineLeadTitle && bodyEl.paragraphs?.[0]?.runs && bodyEl.paragraphs[0].runs.length >= 2) {
        const leadRun = bodyEl.paragraphs[0].runs[0];
        const bodyRun = bodyEl.paragraphs[0].runs[1];
        const hasStyledInlineLead =
          /[:：—–\-]\s*$/.test(leadRun.text || '') &&
          ((Boolean(leadRun.bold) || (leadRun.fontWeight ?? 400) >= 600) !==
            (Boolean(bodyRun.bold) || (bodyRun.fontWeight ?? 400) >= 600) ||
            (leadRun.colorHex || '').toUpperCase() !== (bodyRun.colorHex || '').toUpperCase());
        if (hasStyledInlineLead) {
          continue;
        }
      }

      const subseqRatio = orderedSubsequenceRatio(normRaw, normAuth);
      const bigramRatio = bigramContainmentRatio(normRaw, normAuth);
      const overlapRatio = charOverlapRatio(normRaw, normAuth);
      const sim = copySimilarity(compareRaw, authDesc);
      const isShortenedOrMatchedLen = normRaw.length < normAuth.length || sim >= 0.45;
      const isGroundedInAuthDesc =
        subseqRatio >= 0.5 ||
        bigramRatio >= 0.3 ||
        overlapRatio >= 0.5 ||
        sim >= 0.4 ||
        (Boolean(c.hostGroupId) &&
          c.titleMatchScore >= 0.85 &&
          normRaw.length <= normAuth.length * 0.85 &&
          normRaw.length >= 2 &&
          overlapRatio >= 0.25);

      if (isShortenedOrMatchedLen && isGroundedInAuthDesc) {
        const quoted = preserveSurroundingQuotes(rawBody, desiredTargetText);
        const restored =
          rawBody.includes('\n') && !quoted.includes('\n') && rawBody.length >= desiredTargetText.length * 0.65
            ? preserveMultilineBreaks(rawBody, quoted)
            : quoted;
        const bounds = computeBoundedBoxForExpansion(bodyEl, rawBody, desiredTargetText, c.hostGroupId);
        clusterBoundOverrides.set(bodyEl.id, {
          text: restored,
          ...bounds,
        });
        if (hasInlineLeadTitle && itTitle) {
          markEntryUsed(itTitle);
          markEntryUsed(`${itTitle} — ${authDesc}`);
        }
        markEntryUsed(authDesc);
      }
    }
  }

  const next = elements
    .map((el, idx): FreeformElement | null => {
    if (prunedElementIds.has(el.id)) return null;
    if (el.kind !== 'text') return el;
    const rawOrig = extractFreeformTextContent(el);
    if (!rawOrig) return el;

    // 0.2) Cluster-bound Outline-SSOT restoration (handles aggressively summarized lenRatio < 0.55 bodies cleanly!)
    const clusterOverride = clusterBoundOverrides.get(el.id);
    if (clusterOverride) {
      let updatedEl = el;
      if (clusterOverride.text !== rawOrig) {
        correctedCount++;
        updatedEl = applyReconciledTextPreservingStyle(el, clusterOverride.text);
      }
      if (
        (typeof clusterOverride.boundedWidth === 'number' && clusterOverride.boundedWidth !== updatedEl.w) ||
        (typeof clusterOverride.boundedHeight === 'number' && clusterOverride.boundedHeight !== updatedEl.h)
      ) {
        updatedEl = {
          ...updatedEl,
          ...(typeof clusterOverride.boundedWidth === 'number' ? { w: clusterOverride.boundedWidth } : {}),
          ...(typeof clusterOverride.boundedHeight === 'number' ? { h: clusterOverride.boundedHeight } : {}),
        };
      }
      return updatedEl;
    }

    // 0.3) Top-right duplicate-kicker -> canonical page counter (`0N / MM`) MUST run BEFORE `exactSet.has(rawOrig)`
    // because `slideHint.kicker` is in `exactSet` and would otherwise short-circuit before chrome reconciliation!
    if (idx !== topTitleIdx && el.x >= 900 && el.y <= 84) {
      const topRightChromeFixed = reconcileRunningChromeText(el, rawOrig, slideHint, context, elements);
      if (topRightChromeFixed && topRightChromeFixed !== rawOrig) {
        correctedCount++;
        return applyReconciledChromeElement(el, rawOrig, topRightChromeFixed, elements);
      }
    }

    if (exactSet.has(rawOrig)) {
      used.add(rawOrig);
      return el.text?.trim() ? el : { ...el, text: rawOrig };
    }

    const stutterInit = cleanAiCopyStutters(rawOrig, normGtJoined);
    const raw = stutterInit.text;
    const hadExplicitStutter = stutterInit.hadStutter;
    const commitCleanText = (candidateText: string): FreeformElement => {
      if (candidateText !== rawOrig) {
        correctedCount++;
        return applyReconciledTextPreservingStyle(el, candidateText);
      }
      return el.text?.trim() ? el : { ...el, text: rawOrig };
    };
    if (hadExplicitStutter && exactSet.has(raw)) {
      markEntryUsed(raw);
      return commitCleanText(raw);
    }

    // 0) Split two-line title handled cleanly without collapsing line 1 over line 2
    if (splitTitleHandled.has(idx)) {
      const fixedPart = splitTitleHandled.get(idx);
      let out: FreeformElement = el.text?.trim() ? { ...el } : { ...el, text: rawOrig };
      if (fixedPart && fixedPart !== rawOrig) {
        correctedCount++;
        out = applyReconciledTextPreservingStyle(el, fixedPart);
      }
      return finishSplitTitleLine(out, idx);
    }

    // 1) Main title slot check against authoritative slideHint.title
    if (idx === topTitleIdx && slideHint?.title?.trim()) {
      const authTitle = slideHint.title.trim();
      // Preserve intentional explicit line breaks, surrounding quotes & rich color runs when text is already verbatim!
      if (
        normalizeCopyForCompare(raw) === normalizeCopyForCompare(authTitle) ||
        hasOcrSeparatorPunctMismatch(raw, authTitle)
      ) {
        used.add(authTitle);
        if (hasOcrSeparatorPunctMismatch(raw, authTitle)) {
          const quotedFixed = preserveSurroundingQuotes(raw, authTitle);
          return commitCleanText(
            raw.includes('\n') && !quotedFixed.includes('\n')
              ? preserveMultilineBreaks(raw, quotedFixed)
              : quotedFixed,
          );
        }
        return commitCleanText(raw);
      }
      const titleSim = copySimilarity(raw, authTitle);
      const lenRatio = raw.length / Math.max(1, authTitle.length);
      if (!used.has(authTitle) && (titleSim >= 0.50 || (lenRatio >= 0.72 && lenRatio <= 1.35 && titleSim >= 0.42))) {
        used.add(authTitle);
        // Preserve surrounding quotation marks (“...” / 「...」) AND multi-line breaks (2, 3, 4+ lines!)
        const quotedTitle = preserveSurroundingQuotes(raw, authTitle);
        const finalTitle =
          raw.includes('\n') && !quotedTitle.includes('\n')
            ? preserveMultilineBreaks(raw, quotedTitle)
            : quotedTitle;
        return commitCleanText(finalTitle);
      }
    }

    // 1.5) Deterministic running-header & footer typo / kicker reconciliation
    const chromeFixed = reconcileRunningChromeText(el, raw, slideHint, context, elements);
    if (chromeFixed && chromeFixed !== rawOrig) {
      correctedCount++;
      return applyReconciledChromeElement(el, rawOrig, chromeFixed, elements);
    }

    // 1.8) Prefix-matched "<item.title>[：: —]<partial-desc>" restoration for truncated metric/card copy
    const prefixedItemRes = restorePrefixedTruncatedItemDescription(raw, slideHint, used, markEntryUsed);
    if (prefixedItemRes.matched) {
      if (
        wouldExpandTightHorizontalPill(el, raw, prefixedItemRes.text) ||
        wouldDuplicateNearbySiblingSuffix(el, raw, prefixedItemRes.text)
      ) {
        return commitCleanText(normalizeNumberedItemSpacing(raw));
      }
      return commitCleanText(normalizeNumberedItemSpacing(prefixedItemRes.text));
    }

    // 2) Multi-line text blocks:
    //    First check if the joined block is a single wrapped paragraph (e.g. narrow 3-line card body);
    //    otherwise run strict line-by-line matching so a description never swallows a title/tag line.
    if (raw.includes('\n')) {
      const joined = raw.replace(/\s*\n\s*/g, '');
      if (exactSet.has(joined)) {
        markEntryUsed(joined);
        return commitCleanText(raw);
      }
      const wrappedMatch = findBestCandidate(joined, {
        allowUsedSecondaryRepair: true,
        hadExplicitStutter,
      });
      if (wrappedMatch) {
        const wrapLenRatio = joined.length / Math.max(1, wrappedMatch.text.length);
        const wrapSim = copySimilarity(joined, wrappedMatch.text);
        const normJoined = normalizeCopyForCompare(joined);
        const normWrapped = normalizeCopyForCompare(wrappedMatch.text);
        const isVerbatimSubtitlePrefix =
          wrappedMatch.role === 'subtitle' &&
          joined.length >= 12 &&
          wrapLenRatio >= 0.65 &&
          wrapLenRatio < 1.0 &&
          (wrappedMatch.text.startsWith(joined) ||
            (normJoined.length >= 12 && normWrapped.startsWith(normJoined)));
        if (
          (wrapLenRatio >= 0.8 && wrapLenRatio <= 1.22 && wrapSim >= 0.78) ||
          isVerbatimSubtitlePrefix
        ) {
          // Zero actual typos (only punctuation/spacing differs) OR intact prefix (e.g. "西南新馆" before description):
          // preserve original exact line breaks & rich run formatting without stripping the prefix!
          if (
            normJoined === normWrapped ||
            hasOcrSeparatorPunctMismatch(joined, wrappedMatch.text) ||
            (normJoined.length > normWrapped.length && normJoined.includes(normWrapped)) ||
            wouldExpandTightHorizontalPill(el, joined, wrappedMatch.text) ||
            wouldDuplicateNearbySiblingSuffix(el, joined, wrappedMatch.text)
          ) {
            markEntryUsed(wrappedMatch);
            if (hasOcrSeparatorPunctMismatch(joined, wrappedMatch.text)) {
              const quoted = preserveSurroundingQuotes(raw, wrappedMatch.text);
              return commitCleanText(
                raw.includes('\n') && !quoted.includes('\n')
                  ? preserveMultilineBreaks(raw, quoted)
                  : quoted,
              );
            }
            return commitCleanText(normalizeNumberedItemSpacing(stripSpuriousEdgePipes(raw, wrappedMatch.text)));
          }
          markEntryUsed(wrappedMatch);
          const quotedWrapped = preserveSurroundingQuotes(raw, wrappedMatch.text);
          const finalWrapped =
            isVerbatimSubtitlePrefix && !quotedWrapped.includes('\n') && quotedWrapped.startsWith(joined)
              ? `${raw}${quotedWrapped.slice(joined.length)}`
              : !quotedWrapped.includes('\n')
                ? preserveMultilineBreaks(raw, quotedWrapped)
                : quotedWrapped;
          return commitCleanText(finalWrapped);
        }
      }

      let lineChanged = false;
      let matchedLineCount = 0;
      const rawLineArr = raw.split('\n');
      const fixedLines = rawLineArr.map((line, lineIdx) => {
        const trimmedLine = line.trim();
        if (!trimmedLine) return line;
        if (exactSet.has(trimmedLine)) {
          markEntryUsed(trimmedLine);
          matchedLineCount++;
          return line;
        }
        const lm = findBestCandidate(trimmedLine, { strictLineMode: true });
        if (lm) {
          // If only punctuation/spacing differs (zero actual typos), preserve original rich formatting untouched!
          if (
            normalizeCopyForCompare(trimmedLine) === normalizeCopyForCompare(lm.text) ||
            hasOcrSeparatorPunctMismatch(trimmedLine, lm.text)
          ) {
            markEntryUsed(lm);
            matchedLineCount++;
            if (hasOcrSeparatorPunctMismatch(trimmedLine, lm.text)) {
              lineChanged = true;
              return preserveSurroundingQuotes(trimmedLine, lm.text);
            }
            return line;
          }
          // Do not strip an intact tag/number/metric prefix or overwrite a heading that already contains verbatim item.title!
          if (
            (trimmedLine.length > lm.text.length && trimmedLine.includes(lm.text)) ||
            (lm.role === 'item-title' &&
              Boolean(lm.relatedTexts?.some((rt) => rt.length >= 2 && trimmedLine.includes(rt))))
          ) {
            markEntryUsed(lm);
            matchedLineCount++;
            const cleanedLine = stripSpuriousEdgePipes(trimmedLine, lm.text);
            if (cleanedLine !== trimmedLine) {
              lineChanged = true;
              return cleanedLine;
            }
            return line;
          }
          if (
            wouldExpandTightHorizontalPill(el, trimmedLine, lm.text) ||
            wouldDuplicateNearbySiblingSuffix(el, trimmedLine, lm.text)
          ) {
            markEntryUsed(lm);
            matchedLineCount++;
            return line;
          }
          // Anti-duplication guard for wrapped multi-line blocks:
          // NEVER replace continuation line 2 ("子河畔，距今约4800至3100年") with full description
          // ("位于四川广汉鸭子河畔，距今约4800至3100年") when line 1 ALREADY ends with its prefix ("位于四川广汉鸭")!
          const normCand = normalizeCopyForCompare(lm.text);
          const normTrim = normalizeCopyForCompare(trimmedLine);
          if (normCand.length >= 6 && normCand.length > normTrim.length) {
            if (lineIdx > 0) {
              const normPrev = normalizeCopyForCompare(rawLineArr[lineIdx - 1] || '');
              const maxOv = Math.min(normPrev.length, normCand.length - 2);
              let hasPrevPrefixOverlap = false;
              for (let k = maxOv; k >= 3; k--) {
                if (normPrev.endsWith(normCand.slice(0, k))) {
                  hasPrevPrefixOverlap = true;
                  break;
                }
              }
              if (hasPrevPrefixOverlap || (normPrev + normTrim).includes(normCand)) {
                return line;
              }
            }
            if (lineIdx + 1 < rawLineArr.length) {
              const normNext = normalizeCopyForCompare(rawLineArr[lineIdx + 1] || '');
              const maxOv = Math.min(normNext.length, normCand.length - 2);
              let hasNextSuffixOverlap = false;
              for (let k = maxOv; k >= 3; k--) {
                if (normNext.startsWith(normCand.slice(normCand.length - k))) {
                  hasNextSuffixOverlap = true;
                  break;
                }
              }
              if (hasNextSuffixOverlap || (normTrim + normNext).includes(normCand)) {
                return line;
              }
            }
          }
          markEntryUsed(lm);
          matchedLineCount++;
          lineChanged = true;
          return lm.text;
        }
        return line;
      });

      if (matchedLineCount > 0 && lineChanged) {
        correctedCount++;
        return applyReconciledTextPreservingStyle(el, normalizeNumberedItemSpacing(fixedLines.join('\n')));
      }
      return commitCleanText(normalizeNumberedItemSpacing(raw));
    }

    // 3) Single-line whole-block match (preserving any intact tag/index prefix or punctuation-only formatting)
    const wholeMatch = findBestCandidate(raw, {
      allowUsedSecondaryRepair: true,
      hadExplicitStutter,
    });
    if (wholeMatch) {
      if (
        normalizeCopyForCompare(raw) === normalizeCopyForCompare(wholeMatch.text) ||
        hasOcrSeparatorPunctMismatch(raw, wholeMatch.text)
      ) {
        markEntryUsed(wholeMatch);
        // Fix OCR punctuation mistakes (e.g. hyphen "-" instead of middle-dot "·" in "薪火相传 - 时代行动" -> "薪火相传 · 时代行动")
        // even when stripped normalizeCopyForCompare compares equal!
        if (hasOcrSeparatorPunctMismatch(raw, wholeMatch.text)) {
          return commitCleanText(preserveSurroundingQuotes(raw, wholeMatch.text));
        }
        return commitCleanText(normalizeNumberedItemSpacing(raw));
      }
      if (
        (raw.length > wholeMatch.text.length && raw.includes(wholeMatch.text)) ||
        (wholeMatch.role === 'item-title' &&
          Boolean(wholeMatch.relatedTexts?.some((rt) => rt.length >= 2 && raw.includes(rt))))
      ) {
        markEntryUsed(wholeMatch);
        return commitCleanText(normalizeNumberedItemSpacing(stripSpuriousEdgePipes(raw, wholeMatch.text)));
      }
      if (
        wouldDuplicateNearbySiblingSuffix(el, raw, wholeMatch.text) ||
        wouldExpandTightHorizontalPill(el, raw, wholeMatch.text)
      ) {
        markEntryUsed(wholeMatch);
        return commitCleanText(normalizeNumberedItemSpacing(raw));
      }
      markEntryUsed(wholeMatch);
      correctedCount++;
      // Preserve intentional editorial CJK corner brackets ("「...」" / "『...』") & quotation marks ("“...”" / "‘...’")
      // and trailing editorial " —" when OCR captured them cleanly around text whose spec omitted them.
      const rawTrim = raw.trim();
      const bracketWrap = rawTrim.match(/^([「『\u201c\u2018])(.+?)([」』\u201d\u2019])(\s*[—–―─━])?$/);
      let nextSingleText = wholeMatch.text;
      if (bracketWrap && !/^[「『\u201c\u2018]/.test(wholeMatch.text.trim())) {
        const [, openB, , closeB, trailDash] = bracketWrap;
        nextSingleText = `${openB}${wholeMatch.text.trim()}${closeB}${trailDash ? ' —' : ''}`;
      } else if (/[—–―─━]\s*$/.test(rawTrim) && !/[—–―─━]\s*$/.test(wholeMatch.text.trim())) {
        nextSingleText = `${wholeMatch.text.trim()} —`;
      }
      return applyReconciledTextPreservingStyle(el, nextSingleText);
    }

    return commitCleanText(normalizeNumberedItemSpacing(raw));
  })
    .filter((el): el is FreeformElement => el !== null);

  const bounded = enforceVerticalLineDividerBarrier(
    harmonizeWrappedParagraphWeights(next.map(sanitizeElementAdjacentRunSpaces)),
  );
  return {
    elements: bounded.elements,
    correctedCount: correctedCount + bounded.clampedCount,
  };
}

function parseHexRgbSimple(hex?: string): [number, number, number] | null {
  if (!hex) return null;
  const h = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function relativeLuminanceHex(hex?: string): number | null {
  const rgb = parseHexRgbSimple(hex);
  if (!rgb) return null;
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function wcagContrastRatioHex(hexA?: string, hexB?: string): number {
  const lA = relativeLuminanceHex(hexA);
  const lB = relativeLuminanceHex(hexB);
  if (lA === null || lB === null) return 21;
  const hi = Math.max(lA, lB);
  const lo = Math.min(lA, lB);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Harmonizes per-line stroke weight inconsistency inside a single wrapped body paragraph
 * (e.g. OCR stroke-width jitter classifying wrapped line 1 as fw=700 and line 2 as fw=400 at identical font size).
 * Strictly skips any text element carrying VLM-authored multi-run `runs[]` or explicit rich styling, and preserves
 * intentional bold lead-in + regular body paragraphs!
 */
export function harmonizeWrappedParagraphWeights(elements: FreeformElement[]): FreeformElement[] {
  return elements.map((el) => {
    if (el.kind !== 'text' || !el.paragraphs || el.paragraphs.length < 2) return el;
    const paras = el.paragraphs;
    // Skip any text element carrying multi-run rich text (VLM-authored `runs[]`) or explicit inline rich styling!
    if (
      paras.some(
        (p) =>
          p.runs.length >= 2 ||
          p.runs.some((r) =>
            Boolean(
              r.italic ||
                r.underline ||
                r.strike ||
                r.highlightHex ||
                r.gradient ||
                r.textStroke ||
                r.shadow ||
                r.glow ||
                (r.baselineShiftPct && Math.abs(r.baselineShiftPct) > 0.5),
            ),
          ),
      )
    ) {
      return el;
    }
    const paraMeta = paras.map((p) => {
      const txt = p.runs.map((r) => r.text).join('').trim();
      const firstRun = p.runs[0];
      const fs = firstRun?.fontSizePx ?? el.fontSizePx ?? 16;
      const fw = firstRun?.fontWeight ?? (firstRun?.bold ? 700 : el.fontWeight ?? (el.bold ? 700 : 400));
      const color = (firstRun?.colorHex || el.colorHex || '').trim().toUpperCase();
      return { txt, fs, fw, color, spaceAfterPx: p.spaceAfterPx ?? 0, isBold: fw >= 600 };
    });
    if (paraMeta.some((m) => !m.txt)) return el;
    const sizes = paraMeta.map((m) => m.fs);
    const maxFs = Math.max(...sizes);
    const minFs = Math.min(...sizes);
    if (maxFs > 44 || maxFs - minFs > 2.5) return el;
    const boldCount = paraMeta.filter((m) => m.isBold).length;
    if (boldCount === 0 || boldCount === paraMeta.length) return el;
    // Preserve intentional bold lead-in / heading paragraph 0 followed by regular body paragraphs:
    // - Ends with title delimiter ("—" / ":" / "：") or starts with numbered badge ("01 "), OR
    // - Distinct color or explicit paragraph spacing between lead-in and body, OR
    // - Concise standalone bold heading (<= 24 chars, no mid-sentence comma or trailing wrap particle) above longer regular body!
    const line0 = paraMeta[0];
    const restAllRegular = paraMeta.slice(1).every((m) => !m.isBold);
    const restBodyLen = paraMeta.slice(1).reduce((sum, m) => sum + m.txt.length, 0);
    const distinctLeadColor =
      Boolean(line0.color && paraMeta[1].color && line0.color !== paraMeta[1].color);
    const hasMidSentenceWrapCue =
      /[，,、；;]/.test(line0.txt) ||
      /[，,、；;的了在为与和及向对把被将条个位名项之于]$/.test(line0.txt);
    const line0IsTitleLike =
      line0.isBold &&
      restAllRegular &&
      (/[—–\-:：]$/.test(line0.txt) ||
        /^0?\d{1,2}\s+/.test(line0.txt) ||
        distinctLeadColor ||
        line0.spaceAfterPx >= 4 ||
        (line0.txt.length <= 10 && restBodyLen >= line0.txt.length + 4) ||
        (line0.txt.length <= 24 && restBodyLen >= line0.txt.length + 6 && !hasMidSentenceWrapCue));
    if (line0IsTitleLike) return el;
    // If line 0 wraps straight into line 1 without terminal punctuation (continuous sentence), unify to regular 400
    // (or majority weight when >=2 lines are bold and only last short orphan tail dropped to 400)
    const continuousWrap = !/[。！？.!?]$/.test(line0.txt);
    if (!continuousWrap && boldCount === 1 && line0.isBold) return el;
    const targetWeight = boldCount > paraMeta.length / 2 ? 700 : 400;
    const targetBold = targetWeight >= 600;
    return {
      ...el,
      fontWeight: targetWeight,
      bold: targetBold,
      paragraphs: paras.map((p) => ({
        ...p,
        runs: p.runs.map((r) => ({
          ...r,
          fontWeight: targetWeight,
          bold: targetBold,
        })),
      })),
    };
  });
}

/**
 * Post-reconciliation per-run readability guard: detects invisible/washed-out text runs (e.g. #E5EAEA on #F6F5F0)
 * sitting over solid cards or solid canvas backgrounds and snaps ONLY those broken runs to a legible sibling run
 * color or high-contrast theme ink while preserving all intentional accent/photo-overlay text.
 */
export function repairInvisibleLowContrastTextRuns(
  elements: FreeformElement[],
  opts: {
    canvasBgHex: string;
    hasFullCanvasBgImage?: boolean;
    fallbackDarkInkHex?: string;
    fallbackLightInkHex?: string;
  },
): { elements: FreeformElement[]; repairedRuns: number } {
  const darkInk = opts.fallbackDarkInkHex || '#181A1F';
  const lightInk = opts.fallbackLightInkHex || '#F8FAFC';
  const parseHexRgbLocal = (hex?: string): [number, number, number] | null => {
    if (!hex) return null;
    const clean = hex.trim().replace(/^#/, '');
    const full =
      clean.length === 3
        ? clean
            .split('')
            .map((ch) => ch + ch)
            .join('')
        : clean.length === 6
          ? clean
          : null;
    if (!full || !/^[0-9a-f]{6}$/i.test(full)) return null;
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    ];
  };
  const rgbToHexLocal = (r: number, g: number, b: number): string => {
    const ch = (v: number) =>
      Math.max(0, Math.min(255, Math.round(v)))
        .toString(16)
        .padStart(2, '0');
    return `#${ch(r)}${ch(g)}${ch(b)}`.toUpperCase();
  };
  const isOpaqueBackingShape = (e: FreeformElement): boolean => {
    if (e.kind !== 'shape' || e.id.startsWith('scrim_') || e.fill?.type === 'none') return false;
    if ((e.opacity ?? 1) < 0.72 || e.w < 28 || e.h < 24) return false;
    if (typeof e.fillAlpha === 'number' && e.fillAlpha < 0.72) return false;
    if (e.fill?.type === 'solid' && typeof e.fill.alpha === 'number' && e.fill.alpha < 0.72) {
      return false;
    }
    const stops =
      e.gradientStops && e.gradientStops.length >= 2
        ? e.gradientStops
        : e.fill?.type === 'linear' || e.fill?.type === 'radial'
          ? e.fill.stops
          : undefined;
    if (stops && stops.length >= 2) {
      // Opaque gradient cards & framed inner canvases (e.g. bp_frame_inner_canvas #FAF4E3 -> #F2E7CE)
      // ARE true opaque backing surfaces! Only skip translucent/fading gradient overlays.
      return stops.every((st) => (st.alpha ?? 1) >= 0.72);
    }
    return Boolean(
      e.fillHex || (e.fill?.type === 'solid' && e.fill.colorHex) || e.gradientFrom,
    );
  };
  const resolveShapeBackingHex = (c: FreeformElement, atY: number): string | undefined => {
    const stops =
      c.gradientStops && c.gradientStops.length >= 2
        ? c.gradientStops
        : c.fill?.type === 'linear' || c.fill?.type === 'radial'
          ? c.fill.stops
          : c.gradientFrom && c.gradientTo
            ? [
                { pos: 0, colorHex: c.gradientFrom, alpha: 1 },
                { pos: 100, colorHex: c.gradientTo, alpha: 1 },
              ]
            : undefined;
    if (stops && stops.length >= 2) {
      const maxPos = Math.max(...stops.map((st) => st.pos ?? 0));
      const posScale = maxPos <= 1.01 ? 1 : 100;
      const sorted = stops
        .map((st) => ({
          t: Math.max(0, Math.min(1, (st.pos ?? 0) / posScale)),
          rgb: parseHexRgbLocal(st.colorHex),
          hex: st.colorHex,
        }))
        .filter((st): st is { t: number; rgb: [number, number, number]; hex: string } =>
          Boolean(st.rgb),
        )
        .sort((a, b) => a.t - b.t);
      if (sorted.length >= 2) {
        const rawFrac = Math.max(0, Math.min(1, (atY - c.y) / Math.max(1, c.h)));
        const gradAngle =
          c.gradientAngle ?? (c.fill?.type === 'linear' ? c.fill.angleDeg : undefined);
        const frac = gradAngle === 0 ? 1 - rawFrac : rawFrac;
        if (frac <= sorted[0].t) return sorted[0].hex;
        if (frac >= sorted[sorted.length - 1].t) return sorted[sorted.length - 1].hex;
        for (let i = 0; i < sorted.length - 1; i++) {
          const lo = sorted[i];
          const hi = sorted[i + 1];
          if (frac >= lo.t && frac <= hi.t) {
            const span = hi.t - lo.t;
            const u = span > 1e-6 ? (frac - lo.t) / span : 0;
            return rgbToHexLocal(
              lo.rgb[0] + (hi.rgb[0] - lo.rgb[0]) * u,
              lo.rgb[1] + (hi.rgb[1] - lo.rgb[1]) * u,
              lo.rgb[2] + (hi.rgb[2] - lo.rgb[2]) * u,
            );
          }
        }
      } else if (sorted.length === 1) {
        return sorted[0].hex;
      }
    }
    return (
      c.fillHex ||
      (c.fill?.type === 'solid' ? c.fill.colorHex : undefined) ||
      stops?.[0]?.colorHex ||
      c.gradientFrom
    );
  };
  const solidCards = elements.filter(isOpaqueBackingShape);
  const opaquePhotos = elements.filter(
    (e) => e.kind === 'image' && !e.transparentAsset && e.w >= 64 && e.h >= 48,
  );
  const scrims = elements.filter((e) => e.kind === 'shape' && e.id.startsWith('scrim_'));

  let repairedRuns = 0;

  interface ProbeBackingResult {
    pointBackings: string[];
    centerBackingHex: string | null;
    maxTopOccluderZ: number | null;
  }

  // 3-point horizontal sampling (left / center / right) + overlying-shape (`c.zIndex > t.zIndex`) detection
  // in exact parity with `computeSlideStructuralHealth`!
  const probeBackingsForText = (t: FreeformElement): ProbeBackingResult => {
    const cx = t.x + t.w / 2;
    const cy = t.y + t.h / 2;
    const probeXs =
      t.w >= 56
        ? [
            t.x + Math.min(16, Math.max(4, t.w * 0.12)),
            cx,
            t.x + t.w - Math.min(16, Math.max(4, t.w * 0.12)),
          ]
        : [cx];
    const pointBackings: string[] = [];
    let centerBackingHex: string | null = null;
    let maxTopOccluderZ: number | null = null;
    const textZ = t.zIndex ?? 10;

    // Short badge/index text (`trimmed.length <= 4`, e.g. "01".."04") inside a same-group compact opaque
    // badge container (`pill`/`roundRect`/`rect`/`ellipse`/`svgPath` with `w <= 140, h <= 72`) covering its
    // center or >= 55% of its width MUST treat that host badge's fill as authoritative across all probe points
    // so a slight right-edge overhang onto an outer cream card never flips white badge digits to black!
    const trimmedBadgeText = extractFreeformTextContent(t).trim();
    if (trimmedBadgeText.length > 0 && trimmedBadgeText.length <= 4) {
      const hostBadge = solidCards
        .filter((c) => {
          if ((c.zIndex ?? 0) >= textZ) return false;
          if (c.w > 140 || c.h > 72) return false;
          if (
            c.shapeKind &&
            c.shapeKind !== 'pill' &&
            c.shapeKind !== 'roundRect' &&
            c.shapeKind !== 'rect' &&
            c.shapeKind !== 'ellipse' &&
            c.shapeKind !== 'svgPath'
          ) {
            return false;
          }
          if (t.groupId ? c.groupId !== t.groupId : Boolean(c.groupId)) return false;
          if (cy < c.y - 2 || cy > c.y + c.h + 2) return false;
          const coversCenter = cx >= c.x && cx <= c.x + c.w;
          const overlapW = Math.max(0, Math.min(t.x + t.w, c.x + c.w) - Math.max(t.x, c.x));
          const coversMajorityWidth = overlapW / Math.max(1, t.w) >= 0.55;
          return coversCenter || coversMajorityWidth;
        })
        .sort((a, b) => (b.zIndex ?? 0) - (a.zIndex ?? 0) || a.w * a.h - b.w * b.h)[0];

      if (hostBadge) {
        for (const px of probeXs) {
          for (const c of solidCards) {
            if (
              (c.zIndex ?? 0) > textZ &&
              px >= c.x &&
              px <= c.x + c.w &&
              cy >= c.y &&
              cy <= c.y + c.h
            ) {
              const occZ = c.zIndex ?? 0;
              if (maxTopOccluderZ === null || occZ > maxTopOccluderZ) {
                maxTopOccluderZ = occZ;
              }
            }
          }
        }
        const badgeHex = resolveShapeBackingHex(hostBadge, cy);
        if (badgeHex && maxTopOccluderZ === null) {
          return {
            pointBackings: probeXs.map(() => badgeHex),
            centerBackingHex: badgeHex,
            maxTopOccluderZ: null,
          };
        }
      }
    }

    for (const px of probeXs) {
      const isCenter = px === cx;
      const pad = isCenter ? 4 : 0;

      // Detect opaque non-scrim shapes sitting ABOVE this text (`c.zIndex > t.zIndex`)
      const topOccluders = solidCards
        .filter(
          (c) =>
            (c.zIndex ?? 0) > textZ &&
            px >= c.x &&
            px <= c.x + c.w &&
            cy >= c.y &&
            cy <= c.y + c.h,
        )
        .sort((a, b) => (b.zIndex ?? 0) - (a.zIndex ?? 0) || a.w * a.h - b.w * b.h);
      if (topOccluders.length > 0) {
        const topOcc = topOccluders[0];
        const occZ = topOcc.zIndex ?? 0;
        if (maxTopOccluderZ === null || occZ > maxTopOccluderZ) {
          maxTopOccluderZ = occZ;
        }
        const occHex = resolveShapeBackingHex(topOcc, cy);
        if (occHex) {
          pointBackings.push(occHex);
          if (isCenter) centerBackingHex = occHex;
        }
        continue;
      }

      // Check topmost enclosing solid card below text zIndex
      const enclosingCard = solidCards
        .filter(
          (c) =>
            (c.zIndex ?? 0) < textZ &&
            px >= c.x - pad &&
            px <= c.x + c.w + pad &&
            cy >= c.y - pad &&
            cy <= c.y + c.h + pad,
        )
        .sort((a, b) => (b.zIndex ?? 0) - (a.zIndex ?? 0) || a.w * a.h - b.w * b.h)[0];

      // If a photo sits ABOVE the enclosing card (or directly behind text with no card above it), check for opaque scrim
      const photoBehind = opaquePhotos.find(
        (im) =>
          (im.zIndex ?? 0) < textZ &&
          (!enclosingCard || (im.zIndex ?? 0) > (enclosingCard.zIndex ?? 0)) &&
          px >= im.x &&
          px <= im.x + im.w &&
          cy >= im.y &&
          cy <= im.y + im.h,
      );
      if (photoBehind) {
        const scrimAbovePhoto = scrims.find((s) => {
          if (
            (s.zIndex ?? 0) <= (photoBehind.zIndex ?? 0) ||
            (s.zIndex ?? 0) >= textZ ||
            px < s.x ||
            px > s.x + s.w ||
            cy < s.y ||
            cy > s.y + s.h
          ) {
            return false;
          }
          if ((s.opacity ?? 1) < 0.72) return false;
          const stops =
            s.gradientStops && s.gradientStops.length >= 2
              ? s.gradientStops
              : s.fill?.type === 'linear' && s.fill.stops.length >= 2
                ? s.fill.stops
                : undefined;
          if (stops && Math.min(...stops.map((st) => st.alpha ?? 1)) < 0.65) {
            return false;
          }
          return true;
        });
        if (scrimAbovePhoto) {
          const scrimHex =
            scrimAbovePhoto.fillHex ||
            scrimAbovePhoto.gradientStops?.[0]?.colorHex ||
            (scrimAbovePhoto.fill?.type === 'linear' ? scrimAbovePhoto.fill.stops?.[0]?.colorHex : undefined) ||
            scrimAbovePhoto.gradientFrom;
          if (scrimHex) {
            pointBackings.push(scrimHex);
            if (isCenter) centerBackingHex = scrimHex;
          }
        }
        continue;
      }

      const cardHex = enclosingCard ? resolveShapeBackingHex(enclosingCard, cy) : undefined;
      const backing = cardHex || (!opts.hasFullCanvasBgImage ? opts.canvasBgHex : undefined);
      if (backing) {
        pointBackings.push(backing);
        if (isCenter) centerBackingHex = backing;
      }
    }

    return { pointBackings, centerBackingHex, maxTopOccluderZ };
  };

  const next = elements.map((el) => {
    if (el.kind !== 'text' || el.textStroke) return el;
    const { pointBackings, centerBackingHex, maxTopOccluderZ } = probeBackingsForText(el);
    let changed = false;
    let nextZIndex = el.zIndex;

    // Lift text strictly above any overlying opaque shape that was physically occluding it
    if (maxTopOccluderZ !== null && maxTopOccluderZ >= (el.zIndex ?? 10)) {
      nextZIndex = maxTopOccluderZ + 1;
      changed = true;
    }

    if (pointBackings.length === 0) {
      return changed ? { ...el, zIndex: nextZIndex } : el;
    }

    const primaryBacking = centerBackingHex || pointBackings[0];
    const minContrastAcross = (hex: string, backings: string[]): number =>
      Math.min(...backings.map((bk) => wcagContrastRatioHex(hex, bk)));

    // Collect a healthy sibling run color inside the same text element (if legible across all probed backings)
    let healthySiblingHex: string | undefined;
    if (el.paragraphs) {
      for (const p of el.paragraphs) {
        for (const r of p.runs) {
          const c = r.colorHex || el.colorHex;
          if (c && minContrastAcross(c, pointBackings) >= 3.6) {
            healthySiblingHex = c;
            break;
          }
        }
        if (healthySiblingHex) break;
      }
    }

    const pickSafeInk = (curHex: string): string | null => {
      if (minContrastAcross(curHex, pointBackings) >= 2.2) return null;
      if (healthySiblingHex) return healthySiblingHex;
      const darkMin = minContrastAcross(darkInk, pointBackings);
      const lightMin = minContrastAcross(lightInk, pointBackings);
      const bestUniform = darkMin >= lightMin ? darkInk : lightInk;
      const bestUniformMin = Math.max(darkMin, lightMin);
      if (bestUniformMin >= 2.2) {
        return bestUniform;
      }
      // Split-polarity edge case (e.g. text straddling a dark left accent and white canvas):
      // NEVER break center/primary legibility just to appease an edge probe; only replace if primary also fails!
      if (wcagContrastRatioHex(curHex, primaryBacking) >= 2.2) {
        return null;
      }
      const pLum = relativeLuminanceHex(primaryBacking);
      if (pLum === null) return null;
      return pLum > 0.45 ? darkInk : lightInk;
    };

    let nextTopColor = el.colorHex;
    if (nextTopColor) {
      const replacement = pickSafeInk(nextTopColor);
      if (replacement && replacement !== nextTopColor) {
        nextTopColor = replacement;
        changed = true;
        repairedRuns++;
      }
    }

    let nextParagraphs = el.paragraphs;
    if (el.paragraphs && el.paragraphs.length > 0) {
      nextParagraphs = el.paragraphs.map((p) => ({
        ...p,
        runs: p.runs.map((r) => {
          const runColor = r.colorHex || nextTopColor;
          if (runColor) {
            const replacement = pickSafeInk(runColor);
            if (replacement && replacement !== runColor) {
              changed = true;
              repairedRuns++;
              return { ...r, colorHex: replacement };
            }
          }
          return r;
        }),
      }));
    }

    return changed
      ? {
          ...el,
          ...(nextZIndex !== undefined ? { zIndex: nextZIndex } : {}),
          ...(nextTopColor ? { colorHex: nextTopColor } : {}),
          ...(nextParagraphs ? { paragraphs: nextParagraphs } : {}),
        }
      : el;
  });

  return { elements: next, repairedRuns };
}
