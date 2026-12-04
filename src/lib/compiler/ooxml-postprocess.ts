import crypto from 'node:crypto';
import JSZip from 'jszip';

export interface GradientStopSpec {
  pos: number;
  hex: string;
  alpha?: number;
}

export interface GradientPatchSpec {
  shapeName: string;
  fromHex: string;
  toHex: string;
  angleDeg: number;
  type?: 'linear' | 'radial';
  fillToRect?: { l: number; t: number; r: number; b: number };
  stops?: GradientStopSpec[];
}

export interface BorderGradientPatchSpec {
  shapeName: string;
  widthPt: number;
  angleDeg: number;
  stops: GradientStopSpec[];
  dash?: 'solid' | 'dashed' | 'dotted';
}

export interface SolidBorderPatchSpec {
  shapeName: string;
  colorHex: string;
  widthPt: number;
  alpha?: number;
  dash?: 'solid' | 'dashed' | 'dotted';
}

export interface ShadowPatchSpec {
  shapeName: string;
  colorHex: string;
  alpha: number;
  blurPx: number;
  offsetX: number;
  offsetY: number;
}

export interface GlowEffectSpec {
  colorHex: string;
  alpha: number;
  radiusPx: number;
}

export interface EffectPatchSpec {
  shapeName: string;
  glow?: GlowEffectSpec;
  innerShadow?: {
    colorHex: string;
    alpha: number;
    blurPx: number;
    offsetX: number;
    offsetY: number;
  };
  outerShadow?: {
    colorHex: string;
    alpha: number;
    blurPx: number;
    offsetX: number;
    offsetY: number;
  };
  softEdgePx?: number;
}

export interface CustomGeomPatchSpec {
  shapeName: string;
  svgPath: string;
  fillNone?: boolean;
}

export interface PresetGeomPatchSpec {
  shapeName: string;
  prst: string;
  avLst?: Array<{ name: string; val: number }>;
}

export interface ShapeGroupPatchSpec {
  groupName: string;
  memberShapeNames: string[];
}

export interface TxBodyRunSpec {
  text: string;
  fontFamily?: string;
  fontSizePx: number;
  fontWeight?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  colorHex: string;
  alpha?: number;
  letterSpacingPx?: number;
  baselineShiftPct?: number;
  highlightHex?: string;
  gradient?: {
    angleDeg: number;
    stops: GradientStopSpec[];
  };
  textStroke?: {
    colorHex: string;
    widthPx: number;
    alpha?: number;
  };
  shadow?: {
    colorHex: string;
    alpha: number;
    blurPx: number;
    offsetX: number;
    offsetY: number;
  };
  glow?: GlowEffectSpec;
}

export interface TxBodyParagraphSpec {
  align?: 'left' | 'center' | 'right';
  lineHeightRatio?: number;
  spaceBeforePx?: number;
  spaceAfterPx?: number;
  indentLeftPx?: number;
  bullet?: 'none' | 'disc' | 'dash' | 'number';
  runs: TxBodyRunSpec[];
}

export interface TxBodyPatchSpec {
  shapeName: string;
  defaultFontFamily: string;
  defaultAlign: 'left' | 'center' | 'right';
  valign: 'top' | 'middle' | 'bottom';
  defaultLineHeightRatio: number;
  verticalText?: boolean;
  paddingPx?: { top: number; right: number; bottom: number; left: number };
  lang?: string;
  paragraphs: TxBodyParagraphSpec[];
}

export interface PicPatchSpec {
  picName: string;
  clipPrst?: string;
  clipRadiusAdj?: number;
  opacity?: number;
  cropRect?: { left: number; top: number; right: number; bottom: number };
  rotationDeg?: number;
  flipH?: boolean;
  flipV?: boolean;
  border?: {
    colorHex: string;
    widthPt: number;
    alpha?: number;
    dash?: 'solid' | 'dashed' | 'dotted';
  };
  effect?: Omit<EffectPatchSpec, 'shapeName'>;
}

export interface ExtractedSvgVector {
  svgPath: string;
  fillHex?: string;
  strokeHex?: string;
  strokeWidthPx?: number;
  fillAlpha?: number;
  strokeAlpha?: number;
  vbW?: number;
  vbH?: number;
}

/**
 * Converts CSS linear-gradient degrees (0°=↑, 90°=→, 135°=↘, 180°=↓)
 * to ECMA-376 DrawingML <a:lin ang="..."/> degrees (0°=→, 45°=↘, 90°=↓, 270°=↑).
 */
export function cssAngleToOoxmlDeg(cssDeg: number): number {
  const safe = Number.isFinite(cssDeg) ? cssDeg : 90;
  return (((safe - 90) % 360) + 360) % 360;
}

function sanitizeOoxmlHex(hex: string | undefined, fallback = '000000'): string {
  if (!hex) return fallback;
  const clean = hex.replace(/^#/, '').trim().toUpperCase();
  if (/^[0-9A-F]{6}$/.test(clean)) return clean;
  if (/^[0-9A-F]{3}$/.test(clean)) {
    return clean
      .split('')
      .map((c) => c + c)
      .join('');
  }
  return fallback;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function scaleCoord100To100k(val: number): number {
  // Preserve unbounded cubic/quadratic Bezier control points outside 0..100 while guarding extreme values
  return Math.round(clamp(val, -500, 600) * 1000);
}

/**
 * Maps CJK font family + numeric CSS fontWeight (100..900) to real desktop font faces
 * and ECMA-376 bold boolean for PowerPoint / WPS fidelity.
 */
const GENERIC_CSS_FONTS = new Set([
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

const LATIN_ONLY_FONT_RE =
  /^(?:inter|plus\s*jakarta\s*sans|space\s*grotesk|playfair\s*display|cormorant(?:\s*garamond)?|dm\s*sans|outfit|montserrat|poppins|roboto|lato|open\s*sans|work\s*sans|source\s*sans(?:\s*3|\s*pro)?|lora|merriweather|cinzel|bodoni|didot|futura|oswald|bebas\s*neue|georgia|times\s*new\s*roman|arial|calibri|helvetica(?:\s*neue)?|segoe\s*ui|sf\s*pro(?:\s*display|\s*text)?|jetbrains\s*mono|fira\s*code|consolas|courier\s*new)$/i;

const WEB_CALLIGRAPHY_FONT_RE =
  /^(?:ma\s*shan\s*zheng|zhi\s*mang\s*xing|long\s*cang|liu\s*jian\s*mao\s*cao)$/i;

const DESKTOP_CALLIGRAPHY_FONT_RE =
  /^(?:kaiti|stkaiti|楷体|stxingkai|xingkai|方正行楷|华文行楷|华文楷体)$/i;

const CJK_DESKTOP_FONT_RE =
  /^(?:noto\s*(?:serif|sans)\s*(?:sc|tc|cjk)|source\s*han\s*(?:serif|sans)|microsoft\s*yahei(?:\s*light|\s*ui)?|微软雅黑|pingfang\s*sc(?:\s*light)?|hiragino\s*sans\s*gb|songti\s*sc|stsong|simsun|nsimsun|宋体|fangsong|仿宋|kaiti|stkaiti|楷体|simhei|黑体|dengxian(?:\s*light)?|等线|youyuan|zcool|alibaba|puhuiti|harmonyos|mi\s*sans|lxgw|wenkai|wenquanyi|sarasa|smiley\s*sans)|[\u4e00-\u9fff]/i;

const SERIF_FONT_HINT_RE =
  /serif|song|simsun|宋体|明体|fangsong|仿宋|kaiti|stkaiti|楷|ma\s*shan\s*zheng|zhi\s*mang\s*xing|long\s*cang|liu\s*jian\s*mao\s*cao|georgia|garamond|playfair|cormorant|lora|merriweather|times|didot|bodoni|cinzel/i;

export function extractPrimaryDesktopTypeface(fontFamily: string): string {
  const candidates = (fontFamily || '')
    .split(',')
    .map((s) => s.replace(/['"]/g, '').trim())
    .filter(Boolean);
  const concrete = candidates.find(
    (c) => !GENERIC_CSS_FONTS.has(c.toLowerCase()) && !WEB_CALLIGRAPHY_FONT_RE.test(c),
  );
  if (concrete) return concrete;
  if (candidates.some((c) => WEB_CALLIGRAPHY_FONT_RE.test(c))) {
    return 'KaiTi';
  }
  if (candidates.some((c) => c.toLowerCase() === 'serif' || c.toLowerCase() === 'ui-serif')) {
    return 'SimSun';
  }
  return 'Microsoft YaHei';
}

/**
 * Resolves the best East Asian (<a:ea>) desktop typeface & ECMA-376 pitchFamily hint from a CSS font stack.
 * Prevents PowerPoint/WPS from receiving a Latin-only font name (e.g. "Inter", "Plus Jakarta Sans",
 * "Playfair Display", "Garamond") or uninstalled Google Web Font (e.g. "Ma Shan Zheng") in <a:ea>,
 * which causes broken CJK fallback to jagged SimSun!
 */
export function resolveEastAsianDesktopTypeface(
  fontFamily: string,
  primaryFace: string,
  fallbackCjk = 'Microsoft YaHei',
): { eaFace: string; pitchFamily: number } {
  const candidates = (fontFamily || '')
    .split(',')
    .map((s) => s.replace(/['"]/g, '').trim())
    .filter(Boolean);
  const hasWebCalligraphy =
    WEB_CALLIGRAPHY_FONT_RE.test(primaryFace.trim()) ||
    candidates.some((c) => WEB_CALLIGRAPHY_FONT_RE.test(c));
  const isSerif = hasWebCalligraphy || SERIF_FONT_HINT_RE.test(fontFamily || primaryFace);
  const pitchFamily = isSerif ? 18 : 34;

  // Uninstalled web-only CJK calligraphy fonts (e.g. Ma Shan Zheng) MUST map to desktop KaiTi / STKaiti
  if (hasWebCalligraphy) {
    const desktopCallig = candidates.find((c) => DESKTOP_CALLIGRAPHY_FONT_RE.test(c));
    if (desktopCallig) {
      return { eaFace: desktopCallig, pitchFamily: 18 };
    }
    const cjkInStack = candidates.find((c) => CJK_DESKTOP_FONT_RE.test(c));
    if (cjkInStack) {
      return { eaFace: cjkInStack, pitchFamily: 18 };
    }
    return { eaFace: 'KaiTi', pitchFamily: 18 };
  }

  if (CJK_DESKTOP_FONT_RE.test(primaryFace)) {
    return { eaFace: primaryFace, pitchFamily };
  }
  const cjkInStack = candidates.find((c) => CJK_DESKTOP_FONT_RE.test(c));
  if (cjkInStack) {
    return { eaFace: cjkInStack, pitchFamily };
  }
  if (!LATIN_ONLY_FONT_RE.test(primaryFace)) {
    return { eaFace: primaryFace, pitchFamily };
  }
  return {
    eaFace: isSerif ? 'Noto Serif SC' : fallbackCjk || 'Microsoft YaHei',
    pitchFamily,
  };
}

export function mapCjkFontForWeight(
  fontFamily: string,
  fontWeight?: number,
  bold?: boolean,
): { typeface: string; boldFlag: boolean } {
  const base = extractPrimaryDesktopTypeface(fontFamily);
  const weight =
    typeof fontWeight === 'number' && Number.isFinite(fontWeight)
      ? fontWeight
      : bold
        ? 700
        : 400;

  if (weight <= 350) {
    if (/^microsoft\s*yahei$/i.test(base) || base === '微软雅黑') {
      return { typeface: 'Microsoft YaHei Light', boldFlag: false };
    }
    if (/^pingfang\s*sc$/i.test(base)) {
      return { typeface: 'PingFang SC Light', boldFlag: false };
    }
    return { typeface: base, boldFlag: false };
  }
  if (weight >= 600) {
    return { typeface: base, boldFlag: true };
  }
  return { typeface: base, boldFlag: false };
}

/**
 * Converts a single SVG elliptical arc (x1,y1 -> rx,ry,phiDeg,largeArc,sweep -> x2,y2)
 * into an array of cubic Bezier segments `[x1, y1, x2, y2, x, y]` per W3C SVG 1.1 F.6.5/F.6.6.
 */
function svgArcToCubicBeziers(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  phiDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  x2: number,
  y2: number,
): Array<[number, number, number, number, number, number]> {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) return [];
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-6 || ry < 1e-6) {
    return [[x1, y1, x2, y2, x2, y2]];
  }

  const phi = (phiDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  const dx2 = (x1 - x2) / 2;
  const dy2 = (y1 - y2) / 2;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  const rxSq = rx * rx;
  const rySq = ry * ry;
  const x1pSq = x1p * x1p;
  const y1pSq = y1p * y1p;

  const lambda = x1pSq / rxSq + y1pSq / rySq;
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1pSq - ry2 * x1pSq);
  const den = Math.max(1e-12, rx2 * y1pSq + ry2 * x1pSq);
  const sign = (largeArcFlag ? 1 : 0) === (sweepFlag ? 1 : 0) ? -1 : 1;
  const coef = sign * Math.sqrt(num / den);
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const vecAngle = (ux: number, uy: number, vx: number, vy: number): number => {
    const dot = ux * vx + uy * vy;
    const len = Math.max(1e-12, Math.hypot(ux, uy) * Math.hypot(vx, vy));
    let ang = Math.acos(clamp(dot / len, -1, 1));
    if (ux * vy - uy * vx < 0) ang = -ang;
    return ang;
  };

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;

  const theta1 = vecAngle(1, 0, ux, uy);
  let dTheta = vecAngle(ux, uy, vx, vy);
  if (!sweepFlag && dTheta > 0) dTheta -= Math.PI * 2;
  if (sweepFlag && dTheta < 0) dTheta += Math.PI * 2;

  const segCount = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)));
  const delta = dTheta / segCount;
  const alpha = (4 / 3) * Math.tan(delta / 4);

  const out: Array<[number, number, number, number, number, number]> = [];
  for (let s = 0; s < segCount; s++) {
    const t1 = theta1 + s * delta;
    const t2 = t1 + delta;
    const cos1 = Math.cos(t1);
    const sin1 = Math.sin(t1);
    const cos2 = Math.cos(t2);
    const sin2 = Math.sin(t2);

    const p1x = cos1 - alpha * sin1;
    const p1y = sin1 + alpha * cos1;
    const p2x = cos2 + alpha * sin2;
    const p2y = sin2 - alpha * cos2;

    const mapPt = (px: number, py: number): [number, number] => [
      cx + cosPhi * rx * px - sinPhi * ry * py,
      cy + sinPhi * rx * px + cosPhi * ry * py,
    ];

    const [c1x, c1y] = mapPt(p1x, p1y);
    const [c2x, c2y] = mapPt(p2x, p2y);
    const [ex, ey] = s === segCount - 1 ? [x2, y2] : mapPt(cos2, sin2);
    out.push([c1x, c1y, c2x, c2y, ex, ey]);
  }
  return out;
}

/**
 * Parses an SVG path `d` string supporting M, L, H, V, Q, T, C, S, A, Z (absolute & relative)
 * and emits DrawingML <a:custGeom> inside a 100000x100000 box.
 */
export function svgPathToOoxmlCustGeomXml(
  svgPath: string,
  options?: { fillNone?: boolean },
): string | null {
  if (!svgPath || typeof svgPath !== 'string') return null;
  const tokens = svgPath.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens || tokens.length === 0) return null;

  const cmds: string[] = [];
  let i = 0;
  let cmd = '';
  let prevOp = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastC2x = 0;
  let lastC2y = 0;
  let lastQ1x = 0;
  let lastQ1y = 0;

  const nextNum = (): number | null => {
    if (i >= tokens.length || /^[a-zA-Z]$/.test(tokens[i])) return null;
    const n = Number(tokens[i++]);
    return Number.isFinite(n) ? n : null;
  };

  // W3C SVG 1.1 Section 8.3.9: arc large-arc-flag and sweep-flag are single 0/1 bits
  // that may be concatenated without whitespace (e.g. "a10 10 0 0110 10").
  const nextArcFlag = (): number | null => {
    if (i >= tokens.length || /^[a-zA-Z]$/.test(tokens[i])) return null;
    const tok = tokens[i];
    if (tok === '0' || tok === '1') {
      i++;
      return tok === '1' ? 1 : 0;
    }
    if (tok.length > 1 && (tok[0] === '0' || tok[0] === '1')) {
      tokens[i] = tok.slice(1);
      return tok[0] === '1' ? 1 : 0;
    }
    return null;
  };

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === 'Z' || cmd === 'z') {
        cmds.push('<a:close/>');
        cx = sx;
        cy = sy;
        prevOp = 'Z';
        continue;
      }
    }
    if (!cmd) break;

    const isRel = cmd === cmd.toLowerCase();
    const op = cmd.toUpperCase();

    if (op === 'M' || op === 'L') {
      const nx = nextNum();
      const ny = nextNum();
      if (nx === null || ny === null) break;
      cx = isRel ? cx + nx : nx;
      cy = isRel ? cy + ny : ny;
      if (op === 'M') {
        sx = cx;
        sy = cy;
        cmds.push(
          `<a:moveTo><a:pt x="${scaleCoord100To100k(cx)}" y="${scaleCoord100To100k(cy)}"/></a:moveTo>`,
        );
        cmd = isRel ? 'l' : 'L';
      } else {
        cmds.push(
          `<a:lnTo><a:pt x="${scaleCoord100To100k(cx)}" y="${scaleCoord100To100k(cy)}"/></a:lnTo>`,
        );
      }
      prevOp = op;
    } else if (op === 'H') {
      const nx = nextNum();
      if (nx === null) break;
      cx = isRel ? cx + nx : nx;
      cmds.push(
        `<a:lnTo><a:pt x="${scaleCoord100To100k(cx)}" y="${scaleCoord100To100k(cy)}"/></a:lnTo>`,
      );
      prevOp = 'H';
    } else if (op === 'V') {
      const ny = nextNum();
      if (ny === null) break;
      cy = isRel ? cy + ny : ny;
      cmds.push(
        `<a:lnTo><a:pt x="${scaleCoord100To100k(cx)}" y="${scaleCoord100To100k(cy)}"/></a:lnTo>`,
      );
      prevOp = 'V';
    } else if (op === 'Q') {
      const x1 = nextNum();
      const y1 = nextNum();
      const x2 = nextNum();
      const y2 = nextNum();
      if (x1 === null || y1 === null || x2 === null || y2 === null) break;
      const ax1 = isRel ? cx + x1 : x1;
      const ay1 = isRel ? cy + y1 : y1;
      cx = isRel ? cx + x2 : x2;
      cy = isRel ? cy + y2 : y2;
      lastQ1x = ax1;
      lastQ1y = ay1;
      cmds.push(
        `<a:quadBezTo><a:pt x="${scaleCoord100To100k(ax1)}" y="${scaleCoord100To100k(ay1)}"/><a:pt x="${scaleCoord100To100k(cx)}" y="${scaleCoord100To100k(cy)}"/></a:quadBezTo>`,
      );
      prevOp = 'Q';
    } else if (op === 'T') {
      const x2 = nextNum();
      const y2 = nextNum();
      if (x2 === null || y2 === null) break;
      const ax1 = prevOp === 'Q' || prevOp === 'T' ? 2 * cx - lastQ1x : cx;
      const ay1 = prevOp === 'Q' || prevOp === 'T' ? 2 * cy - lastQ1y : cy;
      cx = isRel ? cx + x2 : x2;
      cy = isRel ? cy + y2 : y2;
      lastQ1x = ax1;
      lastQ1y = ay1;
      cmds.push(
        `<a:quadBezTo><a:pt x="${scaleCoord100To100k(ax1)}" y="${scaleCoord100To100k(ay1)}"/><a:pt x="${scaleCoord100To100k(cx)}" y="${scaleCoord100To100k(cy)}"/></a:quadBezTo>`,
      );
      prevOp = 'T';
    } else if (op === 'C') {
      const x1 = nextNum();
      const y1 = nextNum();
      const x2 = nextNum();
      const y2 = nextNum();
      const x3 = nextNum();
      const y3 = nextNum();
      if (x1 === null || y1 === null || x2 === null || y2 === null || x3 === null || y3 === null)
        break;
      const ax1 = isRel ? cx + x1 : x1;
      const ay1 = isRel ? cy + y1 : y1;
      const ax2 = isRel ? cx + x2 : x2;
      const ay2 = isRel ? cy + y2 : y2;
      cx = isRel ? cx + x3 : x3;
      cy = isRel ? cy + y3 : y3;
      lastC2x = ax2;
      lastC2y = ay2;
      cmds.push(
        `<a:cubicBezTo><a:pt x="${scaleCoord100To100k(ax1)}" y="${scaleCoord100To100k(ay1)}"/><a:pt x="${scaleCoord100To100k(ax2)}" y="${scaleCoord100To100k(ay2)}"/><a:pt x="${scaleCoord100To100k(cx)}" y="${scaleCoord100To100k(cy)}"/></a:cubicBezTo>`,
      );
      prevOp = 'C';
    } else if (op === 'S') {
      const x2 = nextNum();
      const y2 = nextNum();
      const x3 = nextNum();
      const y3 = nextNum();
      if (x2 === null || y2 === null || x3 === null || y3 === null) break;
      const ax1 = prevOp === 'C' || prevOp === 'S' ? 2 * cx - lastC2x : cx;
      const ay1 = prevOp === 'C' || prevOp === 'S' ? 2 * cy - lastC2y : cy;
      const ax2 = isRel ? cx + x2 : x2;
      const ay2 = isRel ? cy + y2 : y2;
      cx = isRel ? cx + x3 : x3;
      cy = isRel ? cy + y3 : y3;
      lastC2x = ax2;
      lastC2y = ay2;
      cmds.push(
        `<a:cubicBezTo><a:pt x="${scaleCoord100To100k(ax1)}" y="${scaleCoord100To100k(ay1)}"/><a:pt x="${scaleCoord100To100k(ax2)}" y="${scaleCoord100To100k(ay2)}"/><a:pt x="${scaleCoord100To100k(cx)}" y="${scaleCoord100To100k(cy)}"/></a:cubicBezTo>`,
      );
      prevOp = 'S';
    } else if (op === 'A') {
      const rx = nextNum();
      const ry = nextNum();
      const rot = nextNum();
      const largeArc = nextArcFlag();
      const sweep = nextArcFlag();
      const ex = nextNum();
      const ey = nextNum();
      if (
        rx === null ||
        ry === null ||
        rot === null ||
        largeArc === null ||
        sweep === null ||
        ex === null ||
        ey === null
      ) {
        break;
      }
      const nx = isRel ? cx + ex : ex;
      const ny = isRel ? cy + ey : ey;
      const segs = svgArcToCubicBeziers(cx, cy, rx, ry, rot, largeArc, sweep, nx, ny);
      for (const [c1x, c1y, c2x, c2y, px, py] of segs) {
        cmds.push(
          `<a:cubicBezTo><a:pt x="${scaleCoord100To100k(c1x)}" y="${scaleCoord100To100k(c1y)}"/><a:pt x="${scaleCoord100To100k(c2x)}" y="${scaleCoord100To100k(c2y)}"/><a:pt x="${scaleCoord100To100k(px)}" y="${scaleCoord100To100k(py)}"/></a:cubicBezTo>`,
        );
        lastC2x = c2x;
        lastC2y = c2y;
      }
      cx = nx;
      cy = ny;
      prevOp = 'A';
    } else {
      nextNum();
    }
  }

  if (cmds.length < 2) return null;
  const pathFillAttr = options?.fillNone ? ' fill="none"' : '';
  return `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/><a:pathLst><a:path w="100000" h="100000"${pathFillAttr}>${cmds.join('')}</a:path></a:pathLst></a:custGeom>`;
}

function normalizeSvgColorToHex(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (!v || v === 'none' || v === 'transparent' || v.startsWith('url(') || v === 'currentcolor') {
    return undefined;
  }
  if (v === 'white') return '#FFFFFF';
  if (v === 'black') return '#000000';
  if (/^#[0-9a-f]{6}$/i.test(v)) return v.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(v)) {
    return (
      '#' +
      v
        .slice(1)
        .split('')
        .map((c) => c + c)
        .join('')
        .toUpperCase()
    );
  }
  const rgbMatch = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
  if (rgbMatch) {
    const toH = (n: number) =>
      Math.max(0, Math.min(255, Math.round(n)))
        .toString(16)
        .padStart(2, '0')
        .toUpperCase();
    return `#${toH(Number(rgbMatch[1]))}${toH(Number(rgbMatch[2]))}${toH(Number(rgbMatch[3]))}`;
  }
  return undefined;
}

function getXmlAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = tag.match(re);
  return m ? (m[1] ?? m[2]) : undefined;
}

function normalizePathTo100(
  d: string,
  minX: number,
  minY: number,
  vbW: number,
  vbH: number,
): string | null {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens || tokens.length === 0) return null;

  const sx = (x: number) => Number((((x - minX) / vbW) * 100).toFixed(2));
  const sy = (y: number) => Number((((y - minY) / vbH) * 100).toFixed(2));

  const out: string[] = [];
  let i = 0;
  let cmd = '';
  let prevOp = '';
  let cx = 0;
  let cy = 0;
  let startX = 0;
  let startY = 0;
  let lastC2x = 0;
  let lastC2y = 0;
  let lastQ1x = 0;
  let lastQ1y = 0;

  const nextNum = (): number | null => {
    if (i >= tokens.length || /^[a-zA-Z]$/.test(tokens[i])) return null;
    const n = Number(tokens[i++]);
    return Number.isFinite(n) ? n : null;
  };

  // W3C SVG 1.1 Section 8.3.9: arc large-arc-flag and sweep-flag are single 0/1 bits
  // that may be concatenated without whitespace (e.g. "a10 10 0 0110 10").
  const nextArcFlag = (): number | null => {
    if (i >= tokens.length || /^[a-zA-Z]$/.test(tokens[i])) return null;
    const tok = tokens[i];
    if (tok === '0' || tok === '1') {
      i++;
      return tok === '1' ? 1 : 0;
    }
    if (tok.length > 1 && (tok[0] === '0' || tok[0] === '1')) {
      tokens[i] = tok.slice(1);
      return tok[0] === '1' ? 1 : 0;
    }
    return null;
  };

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === 'Z' || cmd === 'z') {
        out.push('Z');
        cx = startX;
        cy = startY;
        prevOp = 'Z';
        continue;
      }
    }
    if (!cmd) break;
    const isRel = cmd === cmd.toLowerCase();
    const op = cmd.toUpperCase();

    if (op === 'M' || op === 'L') {
      const nx = nextNum();
      const ny = nextNum();
      if (nx === null || ny === null) break;
      cx = isRel ? cx + nx : nx;
      cy = isRel ? cy + ny : ny;
      if (op === 'M') {
        startX = cx;
        startY = cy;
        out.push(`M ${sx(cx)} ${sy(cy)}`);
        cmd = isRel ? 'l' : 'L';
      } else {
        out.push(`L ${sx(cx)} ${sy(cy)}`);
      }
      prevOp = op;
    } else if (op === 'H') {
      const nx = nextNum();
      if (nx === null) break;
      cx = isRel ? cx + nx : nx;
      out.push(`L ${sx(cx)} ${sy(cy)}`);
      prevOp = 'H';
    } else if (op === 'V') {
      const ny = nextNum();
      if (ny === null) break;
      cy = isRel ? cy + ny : ny;
      out.push(`L ${sx(cx)} ${sy(cy)}`);
      prevOp = 'V';
    } else if (op === 'Q') {
      const x1 = nextNum();
      const y1 = nextNum();
      const x2 = nextNum();
      const y2 = nextNum();
      if (x1 === null || y1 === null || x2 === null || y2 === null) break;
      const ax1 = isRel ? cx + x1 : x1;
      const ay1 = isRel ? cy + y1 : y1;
      cx = isRel ? cx + x2 : x2;
      cy = isRel ? cy + y2 : y2;
      lastQ1x = ax1;
      lastQ1y = ay1;
      out.push(`Q ${sx(ax1)} ${sy(ay1)} ${sx(cx)} ${sy(cy)}`);
      prevOp = 'Q';
    } else if (op === 'T') {
      const x2 = nextNum();
      const y2 = nextNum();
      if (x2 === null || y2 === null) break;
      const ax1 = prevOp === 'Q' || prevOp === 'T' ? 2 * cx - lastQ1x : cx;
      const ay1 = prevOp === 'Q' || prevOp === 'T' ? 2 * cy - lastQ1y : cy;
      cx = isRel ? cx + x2 : x2;
      cy = isRel ? cy + y2 : y2;
      lastQ1x = ax1;
      lastQ1y = ay1;
      out.push(`Q ${sx(ax1)} ${sy(ay1)} ${sx(cx)} ${sy(cy)}`);
      prevOp = 'T';
    } else if (op === 'C') {
      const x1 = nextNum();
      const y1 = nextNum();
      const x2 = nextNum();
      const y2 = nextNum();
      const x3 = nextNum();
      const y3 = nextNum();
      if (x1 === null || y1 === null || x2 === null || y2 === null || x3 === null || y3 === null)
        break;
      const ax1 = isRel ? cx + x1 : x1;
      const ay1 = isRel ? cy + y1 : y1;
      const ax2 = isRel ? cx + x2 : x2;
      const ay2 = isRel ? cy + y2 : y2;
      cx = isRel ? cx + x3 : x3;
      cy = isRel ? cy + y3 : y3;
      lastC2x = ax2;
      lastC2y = ay2;
      out.push(`C ${sx(ax1)} ${sy(ay1)} ${sx(ax2)} ${sy(ay2)} ${sx(cx)} ${sy(cy)}`);
      prevOp = 'C';
    } else if (op === 'S') {
      const x2 = nextNum();
      const y2 = nextNum();
      const x3 = nextNum();
      const y3 = nextNum();
      if (x2 === null || y2 === null || x3 === null || y3 === null) break;
      const ax1 = prevOp === 'C' || prevOp === 'S' ? 2 * cx - lastC2x : cx;
      const ay1 = prevOp === 'C' || prevOp === 'S' ? 2 * cy - lastC2y : cy;
      const ax2 = isRel ? cx + x2 : x2;
      const ay2 = isRel ? cy + y2 : y2;
      cx = isRel ? cx + x3 : x3;
      cy = isRel ? cy + y3 : y3;
      lastC2x = ax2;
      lastC2y = ay2;
      out.push(`C ${sx(ax1)} ${sy(ay1)} ${sx(ax2)} ${sy(ay2)} ${sx(cx)} ${sy(cy)}`);
      prevOp = 'S';
    } else if (op === 'A') {
      const rx = nextNum();
      const ry = nextNum();
      const rot = nextNum();
      const largeArc = nextArcFlag();
      const sweep = nextArcFlag();
      const ex = nextNum();
      const ey = nextNum();
      if (
        rx === null ||
        ry === null ||
        rot === null ||
        largeArc === null ||
        sweep === null ||
        ex === null ||
        ey === null
      ) {
        return null;
      }
      const nx = isRel ? cx + ex : ex;
      const ny = isRel ? cy + ey : ey;
      const segs = svgArcToCubicBeziers(cx, cy, rx, ry, rot, largeArc, sweep, nx, ny);
      for (const [c1x, c1y, c2x, c2y, px, py] of segs) {
        out.push(`C ${sx(c1x)} ${sy(c1y)} ${sx(c2x)} ${sy(c2y)} ${sx(px)} ${sy(py)}`);
        lastC2x = c2x;
        lastC2y = c2y;
      }
      cx = nx;
      cy = ny;
      prevOp = 'A';
    } else {
      return null;
    }
  }

  return out.length >= 2 ? out.join(' ') : null;
}

function primitiveTagToNormPath(
  tag: string,
  attrs: string,
  minX: number,
  minY: number,
  vbW: number,
  vbH: number,
): string | null {
  const sx = (x: number) => Number((((x - minX) / vbW) * 100).toFixed(2));
  const sy = (y: number) => Number((((y - minY) / vbH) * 100).toFixed(2));

  if (tag === 'path') {
    const d = getXmlAttr(attrs, 'd');
    if (!d) return null;
    return normalizePathTo100(d, minX, minY, vbW, vbH);
  }
  if (tag === 'line') {
    const x1 = Number(getXmlAttr(attrs, 'x1') || 0);
    const y1 = Number(getXmlAttr(attrs, 'y1') || 0);
    const x2 = Number(getXmlAttr(attrs, 'x2') || 0);
    const y2 = Number(getXmlAttr(attrs, 'y2') || 0);
    if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
    return `M ${sx(x1)} ${sy(y1)} L ${sx(x2)} ${sy(y2)}`;
  }
  if (tag === 'rect') {
    const x = Number(getXmlAttr(attrs, 'x') || 0);
    const y = Number(getXmlAttr(attrs, 'y') || 0);
    const w = Number(getXmlAttr(attrs, 'width') || 0);
    const h = Number(getXmlAttr(attrs, 'height') || 0);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
    const rxRaw = Number(getXmlAttr(attrs, 'rx') || getXmlAttr(attrs, 'ry') || 0);
    const rx = Math.max(0, Math.min(w / 2, h / 2, Number.isFinite(rxRaw) ? rxRaw : 0));
    if (rx <= 0.1) {
      return `M ${sx(x)} ${sy(y)} L ${sx(x + w)} ${sy(y)} L ${sx(x + w)} ${sy(y + h)} L ${sx(x)} ${sy(y + h)} Z`;
    }
    return [
      `M ${sx(x + rx)} ${sy(y)}`,
      `L ${sx(x + w - rx)} ${sy(y)}`,
      `Q ${sx(x + w)} ${sy(y)} ${sx(x + w)} ${sy(y + rx)}`,
      `L ${sx(x + w)} ${sy(y + h - rx)}`,
      `Q ${sx(x + w)} ${sy(y + h)} ${sx(x + w - rx)} ${sy(y + h)}`,
      `L ${sx(x + rx)} ${sy(y + h)}`,
      `Q ${sx(x)} ${sy(y + h)} ${sx(x)} ${sy(y + h - rx)}`,
      `L ${sx(x)} ${sy(y + rx)}`,
      `Q ${sx(x)} ${sy(y)} ${sx(x + rx)} ${sy(y)}`,
      'Z',
    ].join(' ');
  }
  if (tag === 'circle' || tag === 'ellipse') {
    const cx = Number(getXmlAttr(attrs, 'cx') || 0);
    const cy = Number(getXmlAttr(attrs, 'cy') || 0);
    const rx = Number(getXmlAttr(attrs, tag === 'circle' ? 'r' : 'rx') || 0);
    const ry = Number(getXmlAttr(attrs, tag === 'circle' ? 'r' : 'ry') || rx);
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || rx <= 0 || ry <= 0) return null;
    const k = 0.55228475;
    const ox = rx * k;
    const oy = ry * k;
    return [
      `M ${sx(cx)} ${sy(cy - ry)}`,
      `C ${sx(cx + ox)} ${sy(cy - ry)} ${sx(cx + rx)} ${sy(cy - oy)} ${sx(cx + rx)} ${sy(cy)}`,
      `C ${sx(cx + rx)} ${sy(cy + oy)} ${sx(cx + ox)} ${sy(cy + ry)} ${sx(cx)} ${sy(cy + ry)}`,
      `C ${sx(cx - ox)} ${sy(cy + ry)} ${sx(cx - rx)} ${sy(cy + oy)} ${sx(cx - rx)} ${sy(cy)}`,
      `C ${sx(cx - rx)} ${sy(cy - oy)} ${sx(cx - ox)} ${sy(cy - ry)} ${sx(cx)} ${sy(cy - ry)}`,
      'Z',
    ].join(' ');
  }
  if (tag === 'polygon' || tag === 'polyline') {
    const ptsRaw = getXmlAttr(attrs, 'points') || '';
    const nums = (ptsRaw.match(/[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g) || [])
      .map(Number)
      .filter(Number.isFinite);
    if (nums.length < 4 || nums.length % 2 !== 0) return null;
    const parts: string[] = [`M ${sx(nums[0])} ${sy(nums[1])}`];
    for (let idx = 2; idx < nums.length; idx += 2) {
      parts.push(`L ${sx(nums[idx])} ${sy(nums[idx + 1])}`);
    }
    if (tag === 'polygon') parts.push('Z');
    return parts.join(' ');
  }
  return null;
}

type Affine2D = [number, number, number, number, number, number]; // [a, b, c, d, e, f]

const IDENTITY_AFFINE: Affine2D = [1, 0, 0, 1, 0, 0];

function isIdentityAffine(m: Affine2D): boolean {
  return (
    Math.abs(m[0] - 1) < 1e-5 &&
    Math.abs(m[1]) < 1e-5 &&
    Math.abs(m[2]) < 1e-5 &&
    Math.abs(m[3] - 1) < 1e-5 &&
    Math.abs(m[4]) < 1e-4 &&
    Math.abs(m[5]) < 1e-4
  );
}

function mulAffine(p: Affine2D, q: Affine2D): Affine2D {
  return [
    p[0] * q[0] + p[2] * q[1],
    p[1] * q[0] + p[3] * q[1],
    p[0] * q[2] + p[2] * q[3],
    p[1] * q[2] + p[3] * q[3],
    p[0] * q[4] + p[2] * q[5] + p[4],
    p[1] * q[4] + p[3] * q[5] + p[5],
  ];
}

function applyAffine(m: Affine2D, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function parseSvgTransformAttr(raw?: string | null): Affine2D | null {
  if (!raw || !raw.trim()) return IDENTITY_AFFINE;
  let acc: Affine2D = IDENTITY_AFFINE;
  const re = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let matchedAny = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    matchedAny = true;
    const fn = m[1].toLowerCase();
    const nums = m[2]
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    if (nums.some((n) => !Number.isFinite(n))) return null;
    let step: Affine2D;
    if (fn === 'translate') {
      if (nums.length < 1 || nums.length > 2) return null;
      step = [1, 0, 0, 1, nums[0], nums[1] ?? 0];
    } else if (fn === 'scale') {
      if (nums.length < 1 || nums.length > 2) return null;
      step = [nums[0], 0, 0, nums[1] ?? nums[0], 0, 0];
    } else if (fn === 'rotate') {
      if (nums.length !== 1 && nums.length !== 3) return null;
      const rad = (nums[0] * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      if (nums.length === 3) {
        const [, cx, cy] = nums;
        step = mulAffine(
          mulAffine([1, 0, 0, 1, cx, cy], [cos, sin, -sin, cos, 0, 0]),
          [1, 0, 0, 1, -cx, -cy],
        );
      } else {
        step = [cos, sin, -sin, cos, 0, 0];
      }
    } else if (fn === 'skewx') {
      if (nums.length !== 1) return null;
      step = [1, 0, Math.tan((nums[0] * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'skewy') {
      if (nums.length !== 1) return null;
      step = [1, Math.tan((nums[0] * Math.PI) / 180), 0, 1, 0, 0];
    } else if (fn === 'matrix') {
      if (nums.length !== 6) return null;
      step = [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]];
    } else {
      return null;
    }
    acc = mulAffine(acc, step);
  }
  return matchedAny ? acc : null;
}

const SAFE_INLINE_STYLE_KEYS = new Set([
  'color',
  'fill',
  'stroke',
  'stroke-width',
  'opacity',
  'fill-opacity',
  'stroke-opacity',
  'stroke-linecap',
  'stroke-linejoin',
]);

function parseSafeInlineStyle(rawStyle?: string | null): Map<string, string> | null {
  const out = new Map<string, string>();
  if (!rawStyle) return out;
  if (/url\s*\(|javascript:|https?:|data:|expression\s*\(|@import/i.test(rawStyle)) {
    return null;
  }
  for (const decl of rawStyle.split(';')) {
    const trimmed = decl.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const prop = trimmed.slice(0, colon).trim().toLowerCase();
    const val = trimmed.slice(colon + 1).trim();
    if (!val || !SAFE_INLINE_STYLE_KEYS.has(prop)) continue;
    out.set(prop, val.replace(/\s*!important$/i, '').trim());
  }
  return out;
}

function fmtSvgCoord(n: number): string {
  return String(Number(n.toFixed(2)));
}

function bakeSvgPathWithAffine(d: string, m: Affine2D): string | null {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens || tokens.length === 0) return null;

  const out: string[] = [];
  let i = 0;
  let cmd = '';
  let prevOp = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastC2x = 0;
  let lastC2y = 0;
  let lastQ1x = 0;
  let lastQ1y = 0;

  const nextNum = (): number | null => {
    if (i >= tokens.length || /^[a-zA-Z]$/.test(tokens[i])) return null;
    const n = Number(tokens[i++]);
    return Number.isFinite(n) ? n : null;
  };
  const nextArcFlag = (): number | null => {
    if (i >= tokens.length || /^[a-zA-Z]$/.test(tokens[i])) return null;
    const tok = tokens[i];
    if (tok === '0' || tok === '1') {
      i++;
      return tok === '1' ? 1 : 0;
    }
    if (tok.length > 1 && (tok[0] === '0' || tok[0] === '1')) {
      tokens[i] = tok.slice(1);
      return tok[0] === '1' ? 1 : 0;
    }
    return null;
  };

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === 'Z' || cmd === 'z') {
        out.push('Z');
        cx = sx;
        cy = sy;
        prevOp = 'Z';
        continue;
      }
    }
    if (!cmd) break;
    const isRel = cmd === cmd.toLowerCase();
    const op = cmd.toUpperCase();

    if (op === 'M' || op === 'L') {
      const nx = nextNum();
      const ny = nextNum();
      if (nx === null || ny === null) return null;
      cx = isRel ? cx + nx : nx;
      cy = isRel ? cy + ny : ny;
      const [tx, ty] = applyAffine(m, cx, cy);
      if (op === 'M') {
        sx = cx;
        sy = cy;
        out.push(`M ${fmtSvgCoord(tx)} ${fmtSvgCoord(ty)}`);
        cmd = isRel ? 'l' : 'L';
      } else {
        out.push(`L ${fmtSvgCoord(tx)} ${fmtSvgCoord(ty)}`);
      }
      prevOp = op;
    } else if (op === 'H') {
      const nx = nextNum();
      if (nx === null) return null;
      cx = isRel ? cx + nx : nx;
      const [tx, ty] = applyAffine(m, cx, cy);
      out.push(`L ${fmtSvgCoord(tx)} ${fmtSvgCoord(ty)}`);
      prevOp = 'H';
    } else if (op === 'V') {
      const ny = nextNum();
      if (ny === null) return null;
      cy = isRel ? cy + ny : ny;
      const [tx, ty] = applyAffine(m, cx, cy);
      out.push(`L ${fmtSvgCoord(tx)} ${fmtSvgCoord(ty)}`);
      prevOp = 'V';
    } else if (op === 'Q' || op === 'T') {
      let ax1: number;
      let ay1: number;
      if (op === 'Q') {
        const x1 = nextNum();
        const y1 = nextNum();
        if (x1 === null || y1 === null) return null;
        ax1 = isRel ? cx + x1 : x1;
        ay1 = isRel ? cy + y1 : y1;
      } else {
        ax1 = prevOp === 'Q' || prevOp === 'T' ? 2 * cx - lastQ1x : cx;
        ay1 = prevOp === 'Q' || prevOp === 'T' ? 2 * cy - lastQ1y : cy;
      }
      const x2 = nextNum();
      const y2 = nextNum();
      if (x2 === null || y2 === null) return null;
      cx = isRel ? cx + x2 : x2;
      cy = isRel ? cy + y2 : y2;
      lastQ1x = ax1;
      lastQ1y = ay1;
      const [t1x, t1y] = applyAffine(m, ax1, ay1);
      const [t2x, t2y] = applyAffine(m, cx, cy);
      out.push(`Q ${fmtSvgCoord(t1x)} ${fmtSvgCoord(t1y)} ${fmtSvgCoord(t2x)} ${fmtSvgCoord(t2y)}`);
      prevOp = op;
    } else if (op === 'C' || op === 'S') {
      let ax1: number;
      let ay1: number;
      if (op === 'C') {
        const x1 = nextNum();
        const y1 = nextNum();
        if (x1 === null || y1 === null) return null;
        ax1 = isRel ? cx + x1 : x1;
        ay1 = isRel ? cy + y1 : y1;
      } else {
        ax1 = prevOp === 'C' || prevOp === 'S' ? 2 * cx - lastC2x : cx;
        ay1 = prevOp === 'C' || prevOp === 'S' ? 2 * cy - lastC2y : cy;
      }
      const x2 = nextNum();
      const y2 = nextNum();
      const x3 = nextNum();
      const y3 = nextNum();
      if (x2 === null || y2 === null || x3 === null || y3 === null) return null;
      const ax2 = isRel ? cx + x2 : x2;
      const ay2 = isRel ? cy + y2 : y2;
      cx = isRel ? cx + x3 : x3;
      cy = isRel ? cy + y3 : y3;
      lastC2x = ax2;
      lastC2y = ay2;
      const [t1x, t1y] = applyAffine(m, ax1, ay1);
      const [t2x, t2y] = applyAffine(m, ax2, ay2);
      const [t3x, t3y] = applyAffine(m, cx, cy);
      out.push(
        `C ${fmtSvgCoord(t1x)} ${fmtSvgCoord(t1y)} ${fmtSvgCoord(t2x)} ${fmtSvgCoord(t2y)} ${fmtSvgCoord(t3x)} ${fmtSvgCoord(t3y)}`,
      );
      prevOp = op;
    } else if (op === 'A') {
      const rx = nextNum();
      const ry = nextNum();
      const rot = nextNum();
      const largeArc = nextArcFlag();
      const sweep = nextArcFlag();
      const ex = nextNum();
      const ey = nextNum();
      if (rx === null || ry === null || rot === null || largeArc === null || sweep === null || ex === null || ey === null) {
        return null;
      }
      const nx = isRel ? cx + ex : ex;
      const ny = isRel ? cy + ey : ey;
      const segs = svgArcToCubicBeziers(cx, cy, rx, ry, rot, largeArc, sweep, nx, ny);
      for (const [c1x, c1y, c2x, c2y, px, py] of segs) {
        const [t1x, t1y] = applyAffine(m, c1x, c1y);
        const [t2x, t2y] = applyAffine(m, c2x, c2y);
        const [t3x, t3y] = applyAffine(m, px, py);
        out.push(
          `C ${fmtSvgCoord(t1x)} ${fmtSvgCoord(t1y)} ${fmtSvgCoord(t2x)} ${fmtSvgCoord(t2y)} ${fmtSvgCoord(t3x)} ${fmtSvgCoord(t3y)}`,
        );
        lastC2x = c2x;
        lastC2y = c2y;
      }
      cx = nx;
      cy = ny;
      prevOp = 'A';
    } else {
      return null;
    }
  }
  return out.length >= 2 ? out.join(' ') : null;
}

function primitiveToRawSvgPath(tag: string, attrMap: Map<string, string>): string | null {
  const num = (k: string, def = 0): number => {
    const n = Number(attrMap.get(k));
    return Number.isFinite(n) ? n : def;
  };
  if (tag === 'path') {
    const d = (attrMap.get('d') || '').trim();
    return d || null;
  }
  if (tag === 'rect') {
    const x = num('x', 0);
    const y = num('y', 0);
    const w = num('width', 0);
    const h = num('height', 0);
    if (w <= 0 || h <= 0) return null;
    const rx = Math.min(w / 2, Math.max(0, num('rx', num('ry', 0))));
    const ry = Math.min(h / 2, Math.max(0, num('ry', rx)));
    if (rx <= 0.1 || ry <= 0.1) {
      return `M ${x} ${y} L ${x + w} ${y} L ${x + w} ${y + h} L ${x} ${y + h} Z`;
    }
    const k = 0.55228475;
    return [
      `M ${x + rx} ${y}`,
      `L ${x + w - rx} ${y}`,
      `C ${x + w - rx + k * rx} ${y} ${x + w} ${y + ry - k * ry} ${x + w} ${y + ry}`,
      `L ${x + w} ${y + h - ry}`,
      `C ${x + w} ${y + h - ry + k * ry} ${x + w - rx + k * rx} ${y + h} ${x + w - rx} ${y + h}`,
      `L ${x + rx} ${y + h}`,
      `C ${x + rx - k * rx} ${y + h} ${x} ${y + h - ry + k * ry} ${x} ${y + h - ry}`,
      `L ${x} ${y + ry}`,
      `C ${x} ${y + ry - k * ry} ${x + rx - k * rx} ${y} ${x + rx} ${y}`,
      'Z',
    ].join(' ');
  }
  if (tag === 'circle' || tag === 'ellipse') {
    const cx = num('cx', 0);
    const cy = num('cy', 0);
    const rx = tag === 'circle' ? num('r', 0) : num('rx', 0);
    const ry = tag === 'circle' ? rx : num('ry', rx);
    if (rx <= 0 || ry <= 0) return null;
    const kx = rx * 0.55228475;
    const ky = ry * 0.55228475;
    return [
      `M ${cx + rx} ${cy}`,
      `C ${cx + rx} ${cy + ky} ${cx + kx} ${cy + ry} ${cx} ${cy + ry}`,
      `C ${cx - kx} ${cy + ry} ${cx - rx} ${cy + ky} ${cx - rx} ${cy}`,
      `C ${cx - rx} ${cy - ky} ${cx - kx} ${cy - ry} ${cx} ${cy - ry}`,
      `C ${cx + kx} ${cy - ry} ${cx + rx} ${cy - ky} ${cx + rx} ${cy}`,
      'Z',
    ].join(' ');
  }
  if (tag === 'line') {
    return `M ${num('x1', 0)} ${num('y1', 0)} L ${num('x2', 0)} ${num('y2', 0)}`;
  }
  if (tag === 'polygon' || tag === 'polyline') {
    const pts = ((attrMap.get('points') || '').match(/[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g) || [])
      .map(Number);
    if (pts.length < 4 || pts.length % 2 !== 0 || pts.some((n) => !Number.isFinite(n))) return null;
    const segs: string[] = [`M ${pts[0]} ${pts[1]}`];
    for (let idx = 2; idx < pts.length; idx += 2) {
      segs.push(`L ${pts[idx]} ${pts[idx + 1]}`);
    }
    if (tag === 'polygon') segs.push('Z');
    return segs.join(' ');
  }
  return null;
}

const FLATTEN_FORBIDDEN_TAG_RE =
  /<(?:script|foreignObject|iframe|object|embed|linearGradient|radialGradient|filter|image|text|tspan|mask|clipPath|pattern|use|symbol|switch|style|animate|animateTransform|set|a)\b/i;

const FLATTEN_FORBIDDEN_ATTR_RE =
  /\b(?:on[a-z]+\s*=|href\s*=|xlink:href\s*=|filter\s*=|clip-path\s*=|mask\s*=)|url\s*\(|javascript:|https?:\/\/|data:image/i;

function parseXmlAttrPairs(rawAttrs: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawAttrs)) !== null) {
    map.set(m[1].toLowerCase(), (m[2] ?? m[3] ?? '').trim());
  }
  return map;
}

/**
 * Lightweight SVG Flattener & Affine Matrix Baker:
 *  - Resolves nested `<g>` inheritance (`fill`, `stroke`, `stroke-width`, `opacity`, `fill-opacity`, `stroke-opacity`, `stroke-linecap`, `stroke-linejoin`)
 *  - Expands safe inline CSS `style="..."` properties onto XML presentation attributes
 *  - Bakes 2D affine `transform="..."` (`translate`/`scale`/`rotate`/`skewX`/`skewY`/`matrix`) directly into flat `<path>` coordinates
 *  - Preserves original clean primitives (`circle`, `rect`, `polygon`, etc.) when transform is identity
 *  - Strictly rejects gradients, filters, scripts, `<style>` tags, external URLs, and unsafe attributes.
 */
export function flattenAndBakeOoxmlSafeSvg(
  rawSvg: string,
  fallbackW = 64,
  fallbackH = 64,
): string | null {
  if (!rawSvg || typeof rawSvg !== 'string') return null;
  const cleanedRaw = rawSvg
    .replace(/```(?:svg|xml|html)?/gi, '')
    .replace(/```/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();

  const svgMatch = cleanedRaw.match(/<svg\b([^>]*)>([\s\S]*?)<\/svg>/i);
  if (!svgMatch) return null;

  const blockWithoutXmlns = svgMatch[0].replace(
    /\bxmlns(?::[a-z0-9_-]+)?\s*=\s*(?:"http:\/\/www\.w3\.org\/2000\/svg"|'http:\/\/www\.w3\.org\/2000\/svg')/gi,
    '',
  );
  if (
    FLATTEN_FORBIDDEN_TAG_RE.test(blockWithoutXmlns) ||
    FLATTEN_FORBIDDEN_ATTR_RE.test(blockWithoutXmlns)
  ) {
    return null;
  }

  const rootAttrs = parseXmlAttrPairs(svgMatch[1] || '');
  const rootStyle = parseSafeInlineStyle(rootAttrs.get('style'));
  if (!rootStyle) return null;
  for (const [k, v] of rootStyle.entries()) rootAttrs.set(k, v);

  let vb = [0, 0, Math.max(16, Math.round(fallbackW)), Math.max(16, Math.round(fallbackH))];
  const rawVb = rootAttrs.get('viewbox');
  if (rawVb) {
    const nums = rawVb
      .split(/[\s,]+/)
      .map(Number)
      .filter(Number.isFinite);
    if (nums.length === 4 && nums[2] > 0 && nums[3] > 0) {
      vb = nums;
    }
  } else {
    const wNum = Number((rootAttrs.get('width') || '').replace(/[^0-9.]/g, ''));
    const hNum = Number((rootAttrs.get('height') || '').replace(/[^0-9.]/g, ''));
    if (Number.isFinite(wNum) && wNum > 0 && Number.isFinite(hNum) && hNum > 0) {
      vb = [0, 0, wNum, hNum];
    }
  }

  interface FlatState {
    color?: string;
    fill?: string;
    fillIsNone: boolean;
    stroke?: string;
    strokeIsNone: boolean;
    strokeWidth?: number;
    opacity: number;
    fillOpacity: number;
    strokeOpacity: number;
    linecap?: string;
    linejoin?: string;
    matrix: Affine2D;
  }

  const parseColor = (
    v?: string,
    currentColor?: string,
  ): { hex: string | 'none'; alpha?: number } | null => {
    if (v === undefined) return null;
    const lc = v.trim().toLowerCase();
    if (lc === 'none' || lc === 'transparent') return { hex: 'none' };
    if (lc === 'currentcolor') {
      return { hex: currentColor || '#111111' };
    }
    let rgbaAlpha: number | undefined;
    const rgbaM = lc.match(/^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/);
    if (rgbaM) {
      const a = Number(rgbaM[1]);
      if (Number.isFinite(a)) rgbaAlpha = clamp(a, 0, 1);
    }
    const hex = normalizeSvgColorToHex(lc);
    return hex ? { hex: hex.startsWith('#') ? hex : `#${hex}`, alpha: rgbaAlpha } : null;
  };

  const stepState = (attrs: Map<string, string>, parent: FlatState): FlatState | null => {
    const styleMap = parseSafeInlineStyle(attrs.get('style'));
    if (!styleMap) return null;
    const merged = new Map(attrs);
    for (const [k, v] of styleMap.entries()) merged.set(k, v);

    let color = parent.color;
    if (merged.has('color')) {
      const parsedC = parseColor(merged.get('color'), parent.color);
      if (parsedC && parsedC.hex !== 'none') color = parsedC.hex;
    }

    let fill = parent.fill;
    let fillIsNone = parent.fillIsNone;
    let fillAlphaFromRgba = 1;
    if (merged.has('fill')) {
      const c = parseColor(merged.get('fill'), color);
      if (!c) return null;
      if (c.hex === 'none') {
        fill = undefined;
        fillIsNone = true;
      } else {
        fill = c.hex;
        fillIsNone = false;
        if (c.alpha !== undefined) fillAlphaFromRgba = c.alpha;
      }
    }

    let stroke = parent.stroke;
    let strokeIsNone = parent.strokeIsNone;
    let strokeAlphaFromRgba = 1;
    if (merged.has('stroke')) {
      const c = parseColor(merged.get('stroke'), color);
      if (!c) return null;
      if (c.hex === 'none') {
        stroke = undefined;
        strokeIsNone = true;
      } else {
        stroke = c.hex;
        strokeIsNone = false;
        if (c.alpha !== undefined) strokeAlphaFromRgba = c.alpha;
      }
    }

    let strokeWidth = parent.strokeWidth;
    if (merged.has('stroke-width')) {
      const sw = Number((merged.get('stroke-width') || '').replace(/px$/i, ''));
      if (Number.isFinite(sw) && sw > 0) strokeWidth = sw;
    }

    const multOp = (base: number, key: string): number => {
      if (!merged.has(key)) return base;
      const n = Number(merged.get(key));
      return Number.isFinite(n) ? clamp(base * n, 0, 1) : base;
    };
    const opacity = multOp(parent.opacity, 'opacity');
    const fillOpacity = clamp(multOp(parent.fillOpacity, 'fill-opacity') * fillAlphaFromRgba, 0, 1);
    const strokeOpacity = clamp(multOp(parent.strokeOpacity, 'stroke-opacity') * strokeAlphaFromRgba, 0, 1);

    const lcRaw = merged.get('stroke-linecap');
    const linecap =
      lcRaw === 'butt' || lcRaw === 'round' || lcRaw === 'square' ? lcRaw : parent.linecap;
    const ljRaw = merged.get('stroke-linejoin');
    const linejoin =
      ljRaw === 'miter' || ljRaw === 'round' || ljRaw === 'bevel' ? ljRaw : parent.linejoin;

    let matrix = parent.matrix;
    if (merged.has('transform')) {
      const localM = parseSvgTransformAttr(merged.get('transform'));
      if (!localM) return null;
      matrix = mulAffine(parent.matrix, localM);
    }

    return {
      color,
      fill,
      fillIsNone,
      stroke,
      strokeIsNone,
      strokeWidth,
      opacity,
      fillOpacity,
      strokeOpacity,
      linecap,
      linejoin,
      matrix,
    };
  };

  const rootBase: FlatState = {
    fill: undefined,
    fillIsNone: false,
    stroke: undefined,
    strokeIsNone: true,
    strokeWidth: undefined,
    opacity: 1,
    fillOpacity: 1,
    strokeOpacity: 1,
    matrix: IDENTITY_AFFINE,
  };
  const rootState = stepState(rootAttrs, rootBase);
  if (!rootState) return null;

  const stack: FlatState[] = [rootState];
  const body = svgMatch[2] || '';
  const tokenRe = /<(\/?)(g|path|rect|circle|ellipse|polygon|polyline|line)\b([^>]*?)(\/?)>/gi;
  const cleanPrimitives: string[] = [];
  let match: RegExpExecArray | null;

  const escapeAttr = (v: string) =>
    v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  while ((match = tokenRe.exec(body)) !== null) {
    const isClose = match[1] === '/';
    const tag = match[2].toLowerCase();
    const rawAttrStr = match[3] || '';
    const isSelfClose = match[4] === '/';

    if (tag === 'g') {
      if (isClose) {
        if (stack.length > 1) stack.pop();
      } else if (!isSelfClose) {
        const nextSt = stepState(parseXmlAttrPairs(rawAttrStr), stack[stack.length - 1]);
        if (!nextSt) return null;
        stack.push(nextSt);
      }
      continue;
    }
    if (isClose) continue;

    const attrMap = parseXmlAttrPairs(rawAttrStr);
    const st = stepState(attrMap, stack[stack.length - 1]);
    if (!st) return null;

    const effFill = tag === 'line' || st.fillIsNone ? 'none' : st.fill || '#111111';
    const effStroke = st.strokeIsNone ? 'none' : st.stroke || 'none';
    if (effFill === 'none' && effStroke === 'none') continue;

    const effFillOpacity = Number(clamp(st.opacity * st.fillOpacity, 0, 1).toFixed(3));
    const effStrokeOpacity = Number(clamp(st.opacity * st.strokeOpacity, 0, 1).toFixed(3));

    const outAttrs: Array<[string, string]> = [];
    let outTag = tag;

    if (!isIdentityAffine(st.matrix)) {
      const rawD = primitiveToRawSvgPath(tag, attrMap);
      if (!rawD) return null;
      const bakedD = bakeSvgPathWithAffine(rawD, st.matrix);
      if (!bakedD) return null;
      outTag = 'path';
      outAttrs.push(['d', bakedD]);
    } else {
      // Keep original clean primitive coordinates when transform is identity
      const geomKeysByTag: Record<string, string[]> = {
        rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
        path: ['d'],
        circle: ['cx', 'cy', 'r'],
        ellipse: ['cx', 'cy', 'rx', 'ry'],
        polygon: ['points'],
        polyline: ['points'],
        line: ['x1', 'y1', 'x2', 'y2'],
      };
      for (const gk of geomKeysByTag[tag] || []) {
        const val = attrMap.get(gk);
        if (val === undefined) continue;
        if (gk === 'd') {
          if (!/^[a-zA-Z0-9.,+\-\s]+$/.test(val)) return null;
          outAttrs.push(['d', val.replace(/\s+/g, ' ').trim()]);
        } else if (gk === 'points') {
          if (!/^[0-9.,+\-\s]+$/.test(val)) return null;
          outAttrs.push(['points', val.replace(/\s+/g, ' ').trim()]);
        } else {
          const n = Number(val);
          if (Number.isFinite(n)) outAttrs.push([gk, fmtSvgCoord(n)]);
        }
      }
      if (tag === 'path' && !outAttrs.some(([k]) => k === 'd')) continue;
      if ((tag === 'polygon' || tag === 'polyline') && !outAttrs.some(([k]) => k === 'points')) continue;
    }

    if (outTag !== 'line') {
      outAttrs.push(['fill', effFill]);
      if (effFill !== 'none' && effFillOpacity < 0.999) {
        outAttrs.push(['fill-opacity', String(Math.max(0.05, effFillOpacity))]);
      }
    }
    if (effStroke !== 'none') {
      outAttrs.push(['stroke', effStroke]);
      const scaleFactor = Math.sqrt(Math.max(0.01, Math.abs(st.matrix[0] * st.matrix[3] - st.matrix[1] * st.matrix[2])));
      const baseSw = st.strokeWidth ?? 1.5;
      const finalSw = clamp(Number((baseSw * scaleFactor).toFixed(2)), 0.5, 24);
      outAttrs.push(['stroke-width', String(finalSw)]);
      if (effStrokeOpacity < 0.999) {
        outAttrs.push(['stroke-opacity', String(Math.max(0.05, effStrokeOpacity))]);
      }
      if (st.linecap) outAttrs.push(['stroke-linecap', st.linecap]);
      if (st.linejoin) outAttrs.push(['stroke-linejoin', st.linejoin]);
    }

    cleanPrimitives.push(
      `<${outTag} ${outAttrs.map(([k, v]) => `${k}="${escapeAttr(v)}"`).join(' ')}/>`,
    );
    if (cleanPrimitives.length >= 64) break;
  }

  if (cleanPrimitives.length === 0) return null;
  const viewBoxStr = vb.map((n) => fmtSvgCoord(n)).join(' ');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBoxStr}">${cleanPrimitives.join('')}</svg>`;
}

/**
 * Extracts multi-color / multi-style vector layers from SVG markup, supporting `<g>`
 * presentation attribute inheritance (`fill`, `stroke`, `stroke-width`, `opacity`,
 * `fill-opacity`, `stroke-opacity`), inline `style="..."`, 2D affine `transform="..."`
 * coordinate baking, and SVG Arc `A`, smooth `S/T` curves.
 * Compiles to a native `<p:grpSp>` of `<a:custGeom>` shapes in PPTX!
 */
export function extractMultiColorSvgLayers(svgMarkup: string): ExtractedSvgVector[] | null {
  if (!svgMarkup || typeof svgMarkup !== 'string') return null;
  if (
    /<(?:linearGradient|radialGradient|filter|image|text|mask|clipPath|pattern|use|symbol|switch|style)\b/i.test(
      svgMarkup,
    )
  ) {
    return null;
  }
  if (/\btransform\s*=/i.test(svgMarkup) || /\bstyle\s*=/i.test(svgMarkup) || /\bcurrentcolor\b/i.test(svgMarkup)) {
    const flattened = flattenAndBakeOoxmlSafeSvg(svgMarkup);
    if (!flattened) return null;
    svgMarkup = flattened;
  }

  const svgTagMatch = svgMarkup.match(/<svg\b[^>]*>/i);
  if (!svgTagMatch) return null;
  const svgTag = svgTagMatch[0];

  let minX = 0;
  let minY = 0;
  let vbW = 32;
  let vbH = 32;
  const vbAttr = getXmlAttr(svgTag, 'viewBox');
  if (vbAttr) {
    const nums = vbAttr
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
      [minX, minY, vbW, vbH] = nums;
    }
  } else {
    const wAttr = Number((getXmlAttr(svgTag, 'width') || '').replace(/[^0-9.]/g, ''));
    const hAttr = Number((getXmlAttr(svgTag, 'height') || '').replace(/[^0-9.]/g, ''));
    if (wAttr > 0 && hAttr > 0) {
      vbW = wAttr;
      vbH = hAttr;
    }
  }

  interface SvgInheritState {
    fill?: string;
    fillIsNone: boolean;
    stroke?: string;
    strokeIsNone: boolean;
    strokeW?: number;
    opacity: number;
    fillOpacity: number;
    strokeOpacity: number;
  }

  const parseStateDelta = (attrs: string, parent: SvgInheritState): SvgInheritState | null => {
    const rawFill = getXmlAttr(attrs, 'fill')?.trim().toLowerCase();
    let fill = parent.fill;
    let fillIsNone = parent.fillIsNone;
    if (rawFill !== undefined) {
      if (rawFill === 'none' || rawFill === 'transparent') {
        fill = undefined;
        fillIsNone = true;
      } else {
        const hex = normalizeSvgColorToHex(rawFill);
        if (!hex) return null;
        fill = hex;
        fillIsNone = false;
      }
    }

    const rawStroke = getXmlAttr(attrs, 'stroke')?.trim().toLowerCase();
    let stroke = parent.stroke;
    let strokeIsNone = parent.strokeIsNone;
    if (rawStroke !== undefined) {
      if (rawStroke === 'none' || rawStroke === 'transparent') {
        stroke = undefined;
        strokeIsNone = true;
      } else {
        const hex = normalizeSvgColorToHex(rawStroke);
        if (!hex) return null;
        stroke = hex;
        strokeIsNone = false;
      }
    }

    const swRaw = getXmlAttr(attrs, 'stroke-width');
    const strokeW =
      swRaw !== undefined && Number.isFinite(Number(swRaw)) && Number(swRaw) > 0
        ? Number(swRaw)
        : parent.strokeW;

    const opRaw = getXmlAttr(attrs, 'opacity');
    const fopRaw = getXmlAttr(attrs, 'fill-opacity');
    const sopRaw = getXmlAttr(attrs, 'stroke-opacity');
    const opacity =
      opRaw !== undefined && Number.isFinite(Number(opRaw))
        ? clamp(parent.opacity * Number(opRaw), 0, 1)
        : parent.opacity;
    const fillOpacity =
      fopRaw !== undefined && Number.isFinite(Number(fopRaw))
        ? clamp(parent.fillOpacity * Number(fopRaw), 0, 1)
        : parent.fillOpacity;
    const strokeOpacity =
      sopRaw !== undefined && Number.isFinite(Number(sopRaw))
        ? clamp(parent.strokeOpacity * Number(sopRaw), 0, 1)
        : parent.strokeOpacity;

    return {
      fill,
      fillIsNone,
      stroke,
      strokeIsNone,
      strokeW,
      opacity,
      fillOpacity,
      strokeOpacity,
    };
  };

  const rootBase: SvgInheritState = {
    fill: undefined,
    fillIsNone: false,
    stroke: undefined,
    strokeIsNone: true,
    strokeW: undefined,
    opacity: 1,
    fillOpacity: 1,
    strokeOpacity: 1,
  };
  const rootState = parseStateDelta(svgTag, rootBase);
  if (!rootState) return null;

  const stack: SvgInheritState[] = [rootState];
  const layers: ExtractedSvgVector[] = [];

  const tokenRe = /<(\/?)(g|path|rect|circle|ellipse|polygon|polyline|line)\b([^>]*?)(\/?)>/gi;
  let match: RegExpExecArray | null;
  let primCount = 0;

  while ((match = tokenRe.exec(svgMarkup)) !== null) {
    const isClose = match[1] === '/';
    const tag = match[2].toLowerCase();
    const attrs = match[3] || '';
    const isSelfClose = match[4] === '/';

    if (tag === 'g') {
      if (isClose) {
        if (stack.length > 1) stack.pop();
      } else if (!isSelfClose) {
        const nextSt = parseStateDelta(attrs, stack[stack.length - 1]);
        if (!nextSt) return null;
        stack.push(nextSt);
      }
      continue;
    }

    if (isClose) continue;
    primCount++;
    if (primCount > 72) return null;

    const st = parseStateDelta(attrs, stack[stack.length - 1]);
    if (!st) return null;

    const elemFill =
      tag === 'line' || st.fillIsNone ? undefined : st.fill ?? '#000000';
    const elemStroke = st.strokeIsNone ? undefined : st.stroke;
    if (!elemFill && !elemStroke) continue;

    const norm = primitiveTagToNormPath(tag, attrs, minX, minY, vbW, vbH);
    if (!norm) return null;
    const fillNone = !elemFill && Boolean(elemStroke);
    if (!svgPathToOoxmlCustGeomXml(norm, { fillNone })) return null;

    const fillAlpha = Number((st.opacity * st.fillOpacity).toFixed(4));
    const strokeAlpha = Number((st.opacity * st.strokeOpacity).toFixed(4));

    // Coalesce consecutive primitives with identical paint signature into one layer
    const prev = layers[layers.length - 1];
    if (
      prev &&
      prev.fillHex === elemFill &&
      prev.strokeHex === elemStroke &&
      prev.strokeWidthPx === st.strokeW &&
      prev.fillAlpha === fillAlpha &&
      prev.strokeAlpha === strokeAlpha
    ) {
      prev.svgPath = `${prev.svgPath} ${norm}`;
    } else {
      layers.push({
        svgPath: norm,
        fillHex: elemFill,
        strokeHex: elemStroke,
        strokeWidthPx: st.strokeW,
        fillAlpha,
        strokeAlpha,
        vbW,
        vbH,
      });
    }
  }

  return layers.length > 0 ? layers : null;
}

/**
 * Extracts a single normalized 0..100 vector path + primary fill/stroke from simple
 * single-color icon SVG markup (kept backward-compatible for single-shape <a:custGeom>).
 */
export function extractNativeVectorFromSvgMarkup(svgMarkup: string): ExtractedSvgVector | null {
  if (!svgMarkup || typeof svgMarkup !== 'string') return null;
  if (
    /<(?:linearGradient|radialGradient|filter|image|text|mask|clipPath|pattern|use|symbol|switch|style)\b/i.test(
      svgMarkup,
    )
  ) {
    return null;
  }
  if (/\btransform\s*=/i.test(svgMarkup) || /\bstyle\s*=/i.test(svgMarkup) || /\bcurrentcolor\b/i.test(svgMarkup)) {
    return null;
  }
  if (
    /<g\b[^>]*\b(?:fill|stroke|stroke-width|opacity|fill-opacity|stroke-opacity)\s*=/i.test(
      svgMarkup,
    )
  ) {
    return null;
  }

  const layers = extractMultiColorSvgLayers(svgMarkup);
  if (!layers || layers.length !== 1) return null;
  const only = layers[0];
  if ((only.fillAlpha ?? 1) < 0.95 || (only.strokeAlpha ?? 1) < 0.95) return null;
  return {
    svgPath: only.svgPath,
    fillHex: only.fillHex,
    strokeHex: only.strokeHex,
    strokeWidthPx: only.strokeWidthPx,
    vbW: only.vbW,
    vbH: only.vbH,
  };
}

function buildGradientStopsXml(
  stops: GradientStopSpec[] | undefined,
  fromHex?: string,
  toHex?: string,
): string {
  if (stops && stops.length >= 2) {
    return stops
      .slice()
      .sort((a, b) => a.pos - b.pos)
      .map((s) => {
        const posVal = Math.round(clamp(s.pos, 0, 100) * 1000);
        const alphaTag =
          s.alpha !== undefined && s.alpha < 0.995
            ? `<a:alpha val="${Math.round(clamp(s.alpha, 0, 1) * 100000)}"/>`
            : '';
        return `<a:gs pos="${posVal}"><a:srgbClr val="${sanitizeOoxmlHex(s.hex, 'FFFFFF')}">${alphaTag}</a:srgbClr></a:gs>`;
      })
      .join('');
  }
  return `<a:gs pos="0"><a:srgbClr val="${sanitizeOoxmlHex(fromHex, 'FFFFFF')}"/></a:gs><a:gs pos="100000"><a:srgbClr val="${sanitizeOoxmlHex(toHex, '000000')}"/></a:gs>`;
}

function dashToPrstDash(dash?: 'solid' | 'dashed' | 'dotted'): string {
  if (dash === 'dashed') return '<a:prstDash val="dash"/>';
  if (dash === 'dotted') return '<a:prstDash val="sysDot"/>';
  return '';
}

/**
 * Builds strict ECMA-376 <a:effectLst> XML with canonical child order:
 * glow -> innerShdw -> outerShdw -> softEdge
 */
export function buildEffectLstXml(spec: Omit<EffectPatchSpec, 'shapeName'>): string {
  const parts: string[] = [];

  if (spec.glow && spec.glow.radiusPx > 0) {
    const rad = Math.round(clamp(spec.glow.radiusPx, 0.5, 60) * 9525);
    const alphaVal = Math.round(clamp(spec.glow.alpha, 0.01, 1) * 100000);
    const hex = sanitizeOoxmlHex(spec.glow.colorHex, 'E2B866');
    parts.push(
      `<a:glow rad="${rad}"><a:srgbClr val="${hex}"><a:alpha val="${alphaVal}"/></a:srgbClr></a:glow>`,
    );
  }

  if (spec.innerShadow) {
    const sh = spec.innerShadow;
    const blurRad = Math.round(clamp(sh.blurPx, 0, 60) * 9525);
    const dist = Math.round(Math.hypot(sh.offsetX, sh.offsetY) * 9525);
    const dirDeg = (((Math.atan2(sh.offsetY, sh.offsetX) * 180) / Math.PI) % 360 + 360) % 360;
    const dir = Math.round(dirDeg * 60000);
    const alphaVal = Math.round(clamp(sh.alpha, 0.01, 1) * 100000);
    const hex = sanitizeOoxmlHex(sh.colorHex, '000000');
    parts.push(
      `<a:innerShdw blurRad="${blurRad}" dist="${dist}" dir="${dir}"><a:srgbClr val="${hex}"><a:alpha val="${alphaVal}"/></a:srgbClr></a:innerShdw>`,
    );
  }

  if (spec.outerShadow) {
    const sh = spec.outerShadow;
    const blurRad = Math.round(clamp(sh.blurPx, 0, 60) * 9525);
    const dist = Math.round(Math.hypot(sh.offsetX, sh.offsetY) * 9525);
    const dirDeg = (((Math.atan2(sh.offsetY, sh.offsetX) * 180) / Math.PI) % 360 + 360) % 360;
    const dir = Math.round(dirDeg * 60000);
    const alphaVal = Math.round(clamp(sh.alpha, 0.01, 1) * 100000);
    const hex = sanitizeOoxmlHex(sh.colorHex, '000000');
    parts.push(
      `<a:outerShdw blurRad="${blurRad}" dist="${dist}" dir="${dir}" rotWithShape="0"><a:srgbClr val="${hex}"><a:alpha val="${alphaVal}"/></a:srgbClr></a:outerShdw>`,
    );
  }

  if (typeof spec.softEdgePx === 'number' && spec.softEdgePx > 0) {
    const rad = Math.round(clamp(spec.softEdgePx, 0.5, 60) * 9525);
    parts.push(`<a:softEdge rad="${rad}"/>`);
  }

  if (parts.length === 0) return '';
  return `<a:effectLst>${parts.join('')}</a:effectLst>`;
}

const UNICODE_SUPERSCRIPT_RE = /([\u2070\u00B9\u00B2\u00B3\u2074-\u207B]+)/g;

const UNICODE_SUPERSCRIPT_TO_ASCII: Record<string, string> = {
  '\u2070': '0',
  '\u00B9': '1',
  '\u00B2': '2',
  '\u00B3': '3',
  '\u2074': '4',
  '\u2075': '5',
  '\u2076': '6',
  '\u2077': '7',
  '\u2078': '8',
  '\u2079': '9',
  '\u207A': '+',
  '\u207B': '-',
};

/**
 * Splits text containing Unicode superscript runs (e.g. `10⁻²`, `10⁻⁴`, `10⁻³`, `m²`)
 * into normal segments + native OOXML superscript ASCII segments (`0-9+-`) so WPS/PowerPoint
 * (`Microsoft YaHei`) renders crisp exponents via `<a:rPr baseline="30000"/>` with zero spacing gaps.
 */
export function splitUnicodeSuperscriptSegments(
  text: string,
): Array<{ text: string; superscript: boolean }> {
  if (!text || !/[\u2070\u00B9\u00B2\u00B3\u2074-\u207B]/.test(text)) {
    return [{ text, superscript: false }];
  }
  const parts = text.split(UNICODE_SUPERSCRIPT_RE);
  const out: Array<{ text: string; superscript: boolean }> = [];
  for (const part of parts) {
    if (!part) continue;
    if (/^[\u2070\u00B9\u00B2\u00B3\u2074-\u207B]+$/.test(part)) {
      const ascii = Array.from(part)
        .map((ch) => UNICODE_SUPERSCRIPT_TO_ASCII[ch] ?? ch)
        .join('');
      out.push({ text: ascii, superscript: true });
    } else {
      out.push({ text: part, superscript: false });
    }
  }
  return out.length > 0 ? out : [{ text, superscript: false }];
}

/**
 * Serializes a schema-valid ECMA-376 <p:txBody> with:
 * - Strictly ONE <a:pPr> per <a:p>
 * - Zero raw newlines inside <a:t> (split into distinct <a:p> elements)
 * - Full Rich Text V2 run fidelity: fontFamily/weight mapping, gradient fill, alpha,
 *   letterSpacing, superscript/subscript baseline, italic/underline/strike, stroke, shadow/glow, highlight.
 */
export function buildOoxmlTxBodyXml(spec: TxBodyPatchSpec): string {
  const anchorMap: Record<'top' | 'middle' | 'bottom', string> = {
    top: 't',
    middle: 'ctr',
    bottom: 'b',
  };
  const algnMap: Record<'left' | 'center' | 'right', string> = {
    left: 'l',
    center: 'ctr',
    right: 'r',
  };

  const pad = spec.paddingPx || { top: 0, right: 0, bottom: 0, left: 0 };
  const lIns = Math.round(clamp(pad.left, 0, 120) * 9525);
  const tIns = Math.round(clamp(pad.top, 0, 120) * 9525);
  const rIns = Math.round(clamp(pad.right, 0, 120) * 9525);
  const bIns = Math.round(clamp(pad.bottom, 0, 120) * 9525);
  const lang = escapeXmlAttr(spec.lang || 'zh-CN');

  // Split any runs containing '\n' into proper separate paragraphs
  const normalizedParagraphs: TxBodyParagraphSpec[] = [];
  for (const para of spec.paragraphs) {
    let currentRuns: TxBodyRunSpec[] = [];
    for (const run of para.runs) {
      const normalizedText = (run.text ?? '').replace(/\r\n/g, '\n');
      if (!normalizedText.includes('\n')) {
        if (normalizedText.length > 0) {
          currentRuns.push({ ...run, text: normalizedText });
        }
        continue;
      }
      const segments = normalizedText.split('\n');
      segments.forEach((seg, segIdx) => {
        if (seg.length > 0) {
          currentRuns.push({ ...run, text: seg });
        }
        if (segIdx < segments.length - 1) {
          normalizedParagraphs.push({
            ...para,
            runs: currentRuns,
          });
          currentRuns = [];
        }
      });
    }
    normalizedParagraphs.push({
      ...para,
      runs: currentRuns,
    });
  }

  if (normalizedParagraphs.length === 0) {
    normalizedParagraphs.push({
      align: spec.defaultAlign,
      lineHeightRatio: spec.defaultLineHeightRatio,
      runs: [],
    });
  }

  const firstRunPx =
    spec.paragraphs.flatMap((p) => p.runs).find((r) => typeof r.fontSizePx === 'number')?.fontSizePx;
  const fallbackEndSz = Math.round(clamp((firstRunPx ?? 18) * 0.75, 6, 200) * 100);

  const pXmlList = normalizedParagraphs.map((para, pIdx) => {
    const algn = algnMap[para.align || spec.defaultAlign] || 'l';
    const maxRunPx = para.runs.reduce(
      (mx, r) =>
        Math.max(mx, typeof r.fontSizePx === 'number' && Number.isFinite(r.fontSizePx) ? r.fontSizePx : 0),
      firstRunPx ?? 18,
    );
    const lhRatio = clamp(para.lineHeightRatio ?? spec.defaultLineHeightRatio ?? 1.32, 0.9, 2.5);
    // Use exact <a:spcPts> matching CSS line-height (px * 0.75 pt) rather than <a:spcPct>,
    // because DrawingML spcPct compounds CJK fonts' ~1.32x native single-line metric into ~2.0x!
    const exactLinePt = clamp(maxRunPx * 0.75 * lhRatio, maxRunPx * 0.75 * 0.95, 360);
    const spcPtsVal = Math.round(exactLinePt * 100);
    const spcBefXml =
      para.spaceBeforePx && para.spaceBeforePx > 0
        ? `<a:spcBef><a:spcPts val="${Math.round(para.spaceBeforePx * 75)}"/></a:spcBef>`
        : '';
    const spcAftXml =
      para.spaceAfterPx && para.spaceAfterPx > 0
        ? `<a:spcAft><a:spcPts val="${Math.round(para.spaceAfterPx * 75)}"/></a:spcAft>`
        : '';

    let bulletXml = '<a:buNone/>';
    let marAttr = ' marL="0" indent="0"';
    let tabLstXml = '';
    const nextHangingPx =
      pIdx === 0 && (normalizedParagraphs[1]?.indentLeftPx ?? 0) >= 24
        ? Math.round(clamp(normalizedParagraphs[1].indentLeftPx!, 0, 240))
        : 0;
    const isHangingLeadPara =
      nextHangingPx > 0 &&
      (!para.bullet || para.bullet === 'none') &&
      para.runs.length >= 2 &&
      /^(?:[•·●▪▫]\s*|0?\d{1,2}[\s.、:：]*)$/.test((para.runs[0]?.text || '').trim());
    if (para.bullet === 'disc') {
      bulletXml = '<a:buChar char="•"/>';
      marAttr = ' marL="171450" indent="-171450"';
    } else if (para.bullet === 'dash') {
      bulletXml = '<a:buChar char="–"/>';
      marAttr = ' marL="171450" indent="-171450"';
    } else if (para.bullet === 'number') {
      bulletXml = '<a:buAutoNum type="arabicPeriod"/>';
      marAttr = ' marL="228600" indent="-228600"';
    } else if (isHangingLeadPara) {
      const hangEmu = Math.round(nextHangingPx * 9525);
      marAttr = ` marL="${hangEmu}" indent="-${hangEmu}"`;
      tabLstXml = `<a:tabLst><a:tab pos="${hangEmu}" algn="l"/></a:tabLst>`;
    } else if (para.indentLeftPx && para.indentLeftPx > 0) {
      // Exact 1280px -> 13.333333in conversion: 1 canvas px = 9525 EMU
      marAttr = ` marL="${Math.round(clamp(para.indentLeftPx, 0, 240) * 9525)}" indent="0"`;
    }

    const pPrXml = `<a:pPr algn="${algn}"${marAttr}><a:lnSpc><a:spcPts val="${spcPtsVal}"/></a:lnSpc>${spcBefXml}${spcAftXml}${bulletXml}${tabLstXml}</a:pPr>`;

    let lastSz = fallbackEndSz;
    const expandedRuns: Array<{ run: TxBodyRunSpec; appendHangingTab: boolean }> = [];
    const nonEmptyRuns = para.runs.filter((r) => r.text.length > 0);
    nonEmptyRuns.forEach((run, rIdx) => {
      const hasExplicitBaseline =
        typeof run.baselineShiftPct === 'number' && Math.abs(run.baselineShiftPct) >= 1;
      const segs = hasExplicitBaseline
        ? [{ text: run.text, superscript: false }]
        : splitUnicodeSuperscriptSegments(run.text);
      segs.forEach((seg, sIdx) => {
        if (!seg.text) return;
        expandedRuns.push({
          run: seg.superscript
            ? { ...run, text: seg.text, baselineShiftPct: 30 }
            : seg.text === run.text
              ? run
              : { ...run, text: seg.text },
          appendHangingTab: isHangingLeadPara && rIdx === 0 && sIdx === segs.length - 1,
        });
      });
    });

    const runsXml = expandedRuns
      .map(({ run, appendHangingTab }) => {
        const pt = clamp(run.fontSizePx * 0.75, 6, 200);
        const sz = Math.round(pt * 100);
        lastSz = sz;
        const rawStack = run.fontFamily || spec.defaultFontFamily;
        const { typeface, boldFlag } = mapCjkFontForWeight(
          rawStack,
          run.fontWeight,
          run.bold,
        );
        const safeFace = escapeXmlAttr(typeface);
        const { eaFace, pitchFamily } = resolveEastAsianDesktopTypeface(rawStack, typeface);
        const safeEaFace = escapeXmlAttr(eaFace);

        const rPrAttrs: string[] = [
          `lang="${lang}"`,
          `sz="${sz}"`,
          `b="${boldFlag ? '1' : '0'}"`,
        ];
        if (run.italic) rPrAttrs.push('i="1"');
        if (run.underline) rPrAttrs.push('u="sng"');
        if (run.strike) rPrAttrs.push('strike="sngStrike"');
        if (typeof run.letterSpacingPx === 'number' && Math.abs(run.letterSpacingPx) >= 0.1) {
          // DrawingML spc is in hundredths of a point (1px = 0.75pt = 75 units)
          rPrAttrs.push(`spc="${Math.round(clamp(run.letterSpacingPx * 75, -1000, 4000))}"`);
        }
        if (typeof run.baselineShiftPct === 'number' && Math.abs(run.baselineShiftPct) >= 1) {
          rPrAttrs.push(`baseline="${Math.round(clamp(run.baselineShiftPct, -60, 60) * 1000)}"`);
        }
        rPrAttrs.push('dirty="0"');

        // Strict ECMA-376 CT_TextCharacterProperties child order:
        // ln -> fill (gradFill | solidFill) -> effectLst -> highlight -> latin -> ea -> cs
        const rPrChildren: string[] = [];

        if (run.textStroke && run.textStroke.widthPx > 0) {
          const wEmu = Math.round(clamp(run.textStroke.widthPx * 0.75, 0.25, 20) * 12700);
          const sAlpha =
            run.textStroke.alpha !== undefined && run.textStroke.alpha < 0.995
              ? `<a:alpha val="${Math.round(clamp(run.textStroke.alpha, 0, 1) * 100000)}"/>`
              : '';
          rPrChildren.push(
            `<a:ln w="${wEmu}" cap="rnd"><a:solidFill><a:srgbClr val="${sanitizeOoxmlHex(run.textStroke.colorHex, '000000')}">${sAlpha}</a:srgbClr></a:solidFill><a:round/></a:ln>`,
          );
        }

        if (run.gradient && run.gradient.stops.length >= 2) {
          const stopsXml = buildGradientStopsXml(run.gradient.stops);
          const ooxmlAng = Math.round(cssAngleToOoxmlDeg(run.gradient.angleDeg) * 60000);
          rPrChildren.push(
            `<a:gradFill flip="none" rotWithShape="1"><a:gsLst>${stopsXml}</a:gsLst><a:lin ang="${ooxmlAng}" scaled="1"/></a:gradFill>`,
          );
        } else {
          const alphaTag =
            run.alpha !== undefined && run.alpha < 0.995
              ? `<a:alpha val="${Math.round(clamp(run.alpha, 0, 1) * 100000)}"/>`
              : '';
          rPrChildren.push(
            `<a:solidFill><a:srgbClr val="${sanitizeOoxmlHex(run.colorHex, 'FFFFFF')}">${alphaTag}</a:srgbClr></a:solidFill>`,
          );
        }

        if (run.glow || run.shadow) {
          const effXml = buildEffectLstXml({
            glow: run.glow,
            outerShadow: run.shadow,
          });
          if (effXml) rPrChildren.push(effXml);
        }

        if (run.highlightHex) {
          rPrChildren.push(
            `<a:highlight><a:srgbClr val="${sanitizeOoxmlHex(run.highlightHex, 'FDE047')}"/></a:highlight>`,
          );
        }

        rPrChildren.push(`<a:latin typeface="${safeFace}" pitchFamily="${pitchFamily}"/>`);
        rPrChildren.push(`<a:ea typeface="${safeEaFace}" pitchFamily="${pitchFamily}" charset="-122"/>`);
        rPrChildren.push(`<a:cs typeface="${safeFace}" pitchFamily="${pitchFamily}"/>`);

        const emitText = appendHangingTab ? `${run.text.trimEnd()}\t` : run.text;
        return `<a:r><a:rPr ${rPrAttrs.join(' ')}>${rPrChildren.join('')}</a:rPr><a:t>${escapeXmlText(emitText)}</a:t></a:r>`;
      })
      .join('');

    return `<a:p>${pPrXml}${runsXml}<a:endParaRPr lang="${lang}" sz="${lastSz}" dirty="0"/></a:p>`;
  });

  const vertAttr = spec.verticalText ? ' vert="eaVert"' : '';
  return `<p:txBody><a:bodyPr wrap="square" rtlCol="0"${vertAttr} lIns="${lIns}" tIns="${tIns}" rIns="${rIns}" bIns="${bIns}" anchor="${anchorMap[spec.valign] || 't'}"/><a:lstStyle/>${pXmlList.join('')}</p:txBody>`;
}

/**
 * Safety pass for any remaining pptxgenjs-generated <a:p> blocks (e.g. tables/notes)
 * so NO slide in the archive ever contains illegal duplicate <a:pPr> tags inside an <a:p>
 * or raw newline characters inside <a:t>.
 */
export function sanitizeCorruptedParagraphsInXml(xml: string): string {
  return xml.replace(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g, (pBlock) => {
    const pPrMatches = pBlock.match(/<a:pPr\b[^>]*>[\s\S]*?<\/a:pPr>|<a:pPr\b[^>]*\/>/g);
    const hasRawNewlineRun = /<a:t>[\s\S]*?\n[\s\S]*?<\/a:t>/.test(pBlock);
    if ((!pPrMatches || pPrMatches.length <= 1) && !hasRawNewlineRun) {
      return pBlock;
    }

    const firstPPr = pPrMatches?.[0] || '';
    // Strip all <a:pPr> tags, re-attach single first <a:pPr> right after <a:p...>
    let stripped = pBlock.replace(/<a:pPr\b[^>]*>[\s\S]*?<\/a:pPr>|<a:pPr\b[^>]*\/>/g, '');
    if (firstPPr) {
      stripped = stripped.replace(/(<a:p\b[^>]*>)/, `$1${firstPPr}`);
    }

    if (!hasRawNewlineRun) {
      return stripped;
    }

    // Split raw \n inside <a:t> into genuine <a:br/> elements (valid ECMA-376 line break)
    stripped = stripped.replace(
      /<a:r>(<a:rPr\b[\s\S]*?<\/a:rPr>|<a:rPr\b[^>]*\/>)?<a:t>([\s\S]*?)<\/a:t><\/a:r>/g,
      (_m, rPr: string | undefined, txt: string) => {
        if (!txt.includes('\n')) return _m;
        const safeRPr = rPr || '';
        const lines = txt.split('\n');
        return lines
          .map((line, idx) => {
            const runPart = line.length > 0 ? `<a:r>${safeRPr}<a:t>${line}</a:t></a:r>` : '';
            const brPart =
              idx < lines.length - 1 ? (safeRPr ? `<a:br>${safeRPr}</a:br>` : '<a:br/>') : '';
            return `${runPart}${brPart}`;
          })
          .join('');
      },
    );
    return stripped;
  });
}

interface ExtractedXmlBlock {
  start: number;
  end: number;
  xml: string;
  tagName: 'p:sp' | 'p:pic' | 'p:cxnSp' | 'p:grpSp' | 'p:graphicFrame';
  x: number;
  y: number;
  cx: number;
  cy: number;
}

/**
 * Finds the outermost top-level `<p:sp>`, `<p:pic>`, `<p:cxnSp>`, or `<p:grpSp>`
 * inside `<p:spTree>` whose direct `cNvPr` has `name === targetName`.
 */
function findNamedElementBlockInSpTree(
  xml: string,
  targetName: string,
): ExtractedXmlBlock | null {
  const spTreeStart = xml.indexOf('<p:spTree>');
  const spTreeEnd = xml.lastIndexOf('</p:spTree>');
  if (spTreeStart === -1 || spTreeEnd === -1) return null;

  const escapedName = targetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nameAttrRe = new RegExp(`<p:cNvPr\\b[^>]*\\bname="${escapedName}"`);

  // Walk direct children of <p:spTree> using tag depth counting
  let pos = spTreeStart + '<p:spTree>'.length;
  const openRe = /<(\/?)(p:sp|p:pic|p:cxnSp|p:grpSp|p:graphicFrame)\b[^>]*?(\/?)>/g;
  openRe.lastIndex = pos;

  while (pos < spTreeEnd) {
    openRe.lastIndex = pos;
    const m = openRe.exec(xml);
    if (!m || m.index >= spTreeEnd) break;
    if (m[1] === '/') {
      pos = openRe.lastIndex;
      continue;
    }
    const tag = m[2] as ExtractedXmlBlock['tagName'];
    const startIdx = m.index;
    let endIdx = openRe.lastIndex;

    if (m[3] !== '/') {
      let depth = 1;
      const innerRe = new RegExp(`<(\\/?)${tag}\\b[^>]*?(\\/?)>`, 'g');
      innerRe.lastIndex = endIdx;
      while (depth > 0) {
        const im = innerRe.exec(xml);
        if (!im || im.index >= spTreeEnd) {
          depth = 0;
          break;
        }
        if (im[1] === '/') depth--;
        else if (im[2] !== '/') depth++;
        endIdx = innerRe.lastIndex;
      }
    }

    pos = endIdx;
    if (tag === 'p:graphicFrame') continue;

    const block = xml.slice(startIdx, endIdx);
    // Match against the block's OWN cNvPr (near start of block)
    const headerSlice = block.slice(0, Math.min(block.length, 420));
    if (!nameAttrRe.test(headerSlice)) continue;

    const xfrmMatch = block.match(
      /<a:xfrm\b[^>]*>[\s\S]*?<a:off\s+x="(-?\d+)"\s+y="(-?\d+)"\s*\/>\s*<a:ext\s+cx="(\d+)"\s+cy="(\d+)"\s*\/>/,
    );
    if (!xfrmMatch) continue;
    return {
      start: startIdx,
      end: endIdx,
      xml: block,
      tagName: tag,
      x: Number(xfrmMatch[1]),
      y: Number(xfrmMatch[2]),
      cx: Number(xfrmMatch[3]),
      cy: Number(xfrmMatch[4]),
    };
  }

  return null;
}

interface SpTreeChildBlock extends ExtractedXmlBlock {
  childIndex: number;
  name: string;
}

function listTopLevelSpTreeChildren(xml: string): SpTreeChildBlock[] {
  const spTreeStart = xml.indexOf('<p:spTree>');
  const spTreeEnd = xml.lastIndexOf('</p:spTree>');
  if (spTreeStart === -1 || spTreeEnd === -1) return [];

  const children: SpTreeChildBlock[] = [];
  let pos = spTreeStart + '<p:spTree>'.length;
  const openRe = /<(\/?)(p:sp|p:pic|p:cxnSp|p:grpSp|p:graphicFrame)\b[^>]*?(\/?)>/g;

  while (pos < spTreeEnd) {
    openRe.lastIndex = pos;
    const m = openRe.exec(xml);
    if (!m || m.index >= spTreeEnd) break;
    if (m[1] === '/') {
      pos = openRe.lastIndex;
      continue;
    }
    const tag = m[2] as ExtractedXmlBlock['tagName'];
    const startIdx = m.index;
    let endIdx = openRe.lastIndex;

    if (m[3] !== '/') {
      let depth = 1;
      const innerRe = new RegExp(`<(\\/?)${tag}\\b[^>]*?(\\/?)>`, 'g');
      innerRe.lastIndex = endIdx;
      while (depth > 0) {
        const im = innerRe.exec(xml);
        if (!im || im.index >= spTreeEnd) {
          depth = 0;
          break;
        }
        if (im[1] === '/') depth--;
        else if (im[2] !== '/') depth++;
        endIdx = innerRe.lastIndex;
      }
    }

    pos = endIdx;

    const block = xml.slice(startIdx, endIdx);
    const headerSlice = block.slice(0, Math.min(block.length, 420));
    const nameMatch = headerSlice.match(/<p:cNvPr\b[^>]*\bname="([^"]*)"/);
    const xfrmMatch = block.match(
      /<(?:a|p):xfrm\b[^>]*>[\s\S]*?<a:off\s+x="(-?\d+)"\s+y="(-?\d+)"\s*\/>\s*<a:ext\s+cx="(\d+)"\s+cy="(\d+)"\s*\/>/,
    );
    if (!xfrmMatch) continue;
    children.push({
      childIndex: children.length,
      name: nameMatch?.[1] || '',
      start: startIdx,
      end: endIdx,
      xml: block,
      tagName: tag,
      x: Number(xfrmMatch[1]),
      y: Number(xfrmMatch[2]),
      cx: Number(xfrmMatch[3]),
      cy: Number(xfrmMatch[4]),
    });
  }

  return children;
}

function blockHasNonEmptyText(blockXml: string): boolean {
  const txBodies = blockXml.match(/<p:txBody\b[^>]*>[\s\S]*?<\/p:txBody>/g);
  if (!txBodies) return false;
  return txBodies.some((tb) => /<a:t\b[^>]*>[\s\S]*?\S[\s\S]*?<\/a:t>/.test(tb));
}

function blockHasVisibleShapeFill(blockXml: string): boolean {
  const spPrMatches = blockXml.match(/<p:spPr\b[^>]*>[\s\S]*?<\/p:spPr>/g);
  if (!spPrMatches) return false;
  for (const spPr of spPrMatches) {
    const withoutLn = spPr.replace(/<a:ln\b[^>]*>[\s\S]*?<\/a:ln>|<a:ln\b[^>]*\/>/g, '');
    if (/<a:noFill\s*\/>/.test(withoutLn)) continue;
    const solidMatch = withoutLn.match(/<a:solidFill\b[^>]*>([\s\S]*?)<\/a:solidFill>/);
    if (solidMatch) {
      const alphaMatch = solidMatch[1].match(/<a:alpha\b[^>]*\bval="(\d+)"/);
      const alphaVal = alphaMatch ? Number(alphaMatch[1]) : 100000;
      if (alphaVal >= 15000) return true;
    }
    const gradMatch = withoutLn.match(/<a:gradFill\b[^>]*>([\s\S]*?)<\/a:gradFill>/);
    if (gradMatch) {
      const stops = gradMatch[1].match(/<a:gs\b[^>]*>[\s\S]*?<\/a:gs>/g) || [];
      if (stops.length === 0) return true;
      for (const st of stops) {
        const alphaMatch = st.match(/<a:alpha\b[^>]*\bval="(\d+)"/);
        const alphaVal = alphaMatch ? Number(alphaMatch[1]) : 100000;
        if (alphaVal >= 25000) return true;
      }
    }
    if (/<a:blipFill\b/.test(withoutLn)) return true;
  }
  return false;
}

function blocksOverlap(
  a: { x: number; y: number; cx: number; cy: number },
  b: { x: number; y: number; cx: number; cy: number },
): boolean {
  return (
    a.x < b.x + b.cx &&
    b.x < a.x + a.cx &&
    a.y < b.y + b.cy &&
    b.y < a.y + a.cy
  );
}

function applyShapeGroupsToSlideXml(
  xml: string,
  groups: ShapeGroupPatchSpec[],
  cutoutPicNames?: ReadonlySet<string>,
): string {
  let out = xml;
  const isCutoutPicBlock = (blk: SpTreeChildBlock): boolean => {
    if (!cutoutPicNames || cutoutPicNames.size === 0) return false;
    if (blk.tagName === 'p:pic') return Boolean(blk.name && cutoutPicNames.has(blk.name));
    if (blk.tagName === 'p:grpSp' && /<p:pic\b/.test(blk.xml)) {
      for (const m of blk.xml.matchAll(/<p:pic\b(?:(?!<\/p:pic>)[\s\S])*?<p:cNvPr\b[^>]*\bname="([^"]+)"/g)) {
        if (cutoutPicNames.has(m[1])) return true;
      }
    }
    return false;
  };

  let maxId = 1000;
  for (const m of out.matchAll(/<p:cNvPr\b[^>]*\bid="(\d+)"/g)) {
    const val = Number(m[1]);
    if (Number.isFinite(val) && val > maxId) maxId = val;
  }

  for (const grp of groups) {
    if (grp.memberShapeNames.length < 2) continue;

    const allChildren = listTopLevelSpTreeChildren(out);
    const byName = new Map<string, SpTreeChildBlock>();
    for (const ch of allChildren) {
      if (ch.name && !byName.has(ch.name)) {
        byName.set(ch.name, ch);
      }
    }

    let memberBlocks: Array<{ name: string; block: SpTreeChildBlock }> = [];
    for (const name of grp.memberShapeNames) {
      const found = byName.get(name);
      if (found) {
        memberBlocks.push({ name, block: found });
      }
    }

    if (memberBlocks.length < 2) continue;

    // Never let a backing <p:grpSp> (e.g. chart card z=2) absorb a higher-z <p:pic> (z=7)
    // when an ungrouped <p:graphicFrame> (z=6) sits between them (cardZ < chartZ < picZ):
    // otherwise PowerPoint draws the chart ON TOP of the photo!
    const initialMemberSet = new Set(memberBlocks.map((m) => m.block.childIndex));
    const interveningGraphicFrames = allChildren.filter(
      (ch) => ch.tagName === 'p:graphicFrame' && !initialMemberSet.has(ch.childIndex),
    );
    const excludedHigherZPicIndices = new Set<number>();
    if (interveningGraphicFrames.length > 0) {
      const filteredMembers: typeof memberBlocks = [];
      for (const m of memberBlocks) {
        const isPicMember =
          m.block.tagName === 'p:pic' ||
          (m.block.tagName === 'p:grpSp' && /<p:pic\b/.test(m.block.xml));
        if (isPicMember) {
          const sitsAboveBackedGraphicFrame = interveningGraphicFrames.some(
            (gf) =>
              gf.childIndex < m.block.childIndex &&
              memberBlocks.some(
                (earlier) =>
                  earlier.block.childIndex < gf.childIndex &&
                  (earlier.block.tagName === 'p:sp' || earlier.block.tagName === 'p:grpSp') &&
                  blockHasVisibleShapeFill(earlier.block.xml) &&
                  blocksOverlap(gf, earlier.block),
              ),
          );
          if (sitsAboveBackedGraphicFrame) {
            excludedHigherZPicIndices.add(m.block.childIndex);
            continue;
          }
        }
        filteredMembers.push(m);
      }
      memberBlocks = filteredMembers;
    }

    if (memberBlocks.length < 2) continue;

    const minX = Math.min(...memberBlocks.map((m) => m.block.x));
    const minY = Math.min(...memberBlocks.map((m) => m.block.y));
    const maxX = Math.max(...memberBlocks.map((m) => m.block.x + m.block.cx));
    const maxY = Math.max(...memberBlocks.map((m) => m.block.y + m.block.cy));
    const grpCx = Math.max(1, maxX - minX);
    const grpCy = Math.max(1, maxY - minY);
    const grpBounds = { x: minX, y: minY, cx: grpCx, cy: grpCy };
    const grpId = ++maxId;

    // Emit children in the EXACT caller-specified painter's order (bottom -> top)
    const grpXml = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${grpId}" name="${escapeXmlAttr(grp.groupName)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="${minX}" y="${minY}"/><a:ext cx="${grpCx}" cy="${grpCy}"/><a:chOff x="${minX}" y="${minY}"/><a:chExt cx="${grpCx}" cy="${grpCy}"/></a:xfrm></p:grpSpPr>${memberBlocks.map((m) => m.block.xml).join('')}</p:grpSp>`;

    const sortedByPos = [...memberBlocks].sort((a, b) => a.block.start - b.block.start);
    const firstIdx = sortedByPos[0].block.childIndex;
    const lastIdx = sortedByPos[sortedByPos.length - 1].block.childIndex;
    const memberChildSet = new Set(sortedByPos.map((m) => m.block.childIndex));

    // Prevent z-order text burial behind intervening photos or opaque shapes:
    // If any non-group <p:pic> (or opaque shape) sits between firstIdx and lastIdx AND the group
    // contains non-empty text whose original index was AFTER that intervening element, insert the
    // <p:grpSp> at lastIdx (after intervening overlapping <p:pic>/scrims) while keeping internal member order.
    const textMembers = sortedByPos.filter((m) => blockHasNonEmptyText(m.block.xml));
    const nonTextShapeMembers = sortedByPos.filter((m) => !blockHasNonEmptyText(m.block.xml));
    const maxTextIdx = textMembers.reduce((mx, m) => Math.max(mx, m.block.childIndex), -1);
    const hasEarlierOpaqueBackingOverlapping = (target: SpTreeChildBlock): boolean =>
      nonTextShapeMembers.some(
        (sm) =>
          sm.block.childIndex < target.childIndex &&
          (sm.block.tagName === 'p:sp' || sm.block.tagName === 'p:grpSp') &&
          blockHasVisibleShapeFill(sm.block.xml) &&
          blocksOverlap(target, sm.block),
      );

    let insertAtLast = false;
    if (maxTextIdx > firstIdx) {
      for (const mid of allChildren) {
        if (mid.childIndex <= firstIdx || mid.childIndex >= maxTextIdx) continue;
        if (memberChildSet.has(mid.childIndex)) continue;

        const midIsPic =
          mid.tagName === 'p:pic' ||
          (mid.tagName === 'p:grpSp' && /<p:pic\b/.test(mid.xml));
        const midIsOpaqueShape =
          !midIsPic &&
          (mid.tagName === 'p:sp' || mid.tagName === 'p:grpSp') &&
          !blockHasNonEmptyText(mid.xml) &&
          blockHasVisibleShapeFill(mid.xml);
        if (!midIsPic && !midIsOpaqueShape) continue;

        const laterTexts = textMembers.filter((tm) => tm.block.childIndex > mid.childIndex);
        if (laterTexts.length === 0) continue;

        // Never hoist an opaque backing card <p:grpSp> above an intervening higher-z transparent cutout <p:pic>
        // sitting over that card (e.g. a foreground transparent cutout standing across cards):
        // hoisting the entire group would draw the opaque card rect ON TOP of the higher-z cutout!
        // Opaque intervening photos (not in cutoutPicNames) must still hoist the group so card text is never buried.
        const midIsCutoutPic = midIsPic && isCutoutPicBlock(mid);
        if (midIsCutoutPic && hasEarlierOpaqueBackingOverlapping(mid)) {
          continue;
        }

        if (laterTexts.some((tm) => blocksOverlap(mid, tm.block))) {
          insertAtLast = true;
          break;
        }
        if (midIsPic && blocksOverlap(mid, grpBounds)) {
          const earlierShapes = nonTextShapeMembers.filter(
            (sm) => sm.block.childIndex < mid.childIndex,
          );
          if (!earlierShapes.some((sm) => blocksOverlap(mid, sm.block))) {
            insertAtLast = true;
            break;
          }
        }
      }
    }

    // Never bury an intervening native <p:graphicFrame> (<c:chart> / <a:tbl>) under an opaque
    // backing shape inside <p:grpSp> when hoisting the group to lastIdx.
    const liftedGraphicFrames: SpTreeChildBlock[] = [];
    if (insertAtLast) {
      for (const ch of allChildren) {
        if (ch.tagName !== 'p:graphicFrame') continue;
        if (ch.childIndex <= firstIdx || ch.childIndex >= lastIdx) continue;
        if (memberChildSet.has(ch.childIndex)) continue;
        const overlapsEarlierOpaqueBacking = sortedByPos.some(
          (m) =>
            m.block.childIndex < ch.childIndex &&
            (m.block.tagName === 'p:sp' || m.block.tagName === 'p:grpSp') &&
            blockHasVisibleShapeFill(m.block.xml) &&
            blocksOverlap(ch, m.block),
        );
        if (overlapsEarlierOpaqueBacking) {
          liftedGraphicFrames.push(ch);
        }
      }
    }

    // If hoisting <p:grpSp> lifted a <p:graphicFrame> past an intervening higher-z <p:pic>,
    // or crossed over a higher-z <p:pic> sitting above an earlier opaque backing shape in the group,
    // keep that <p:pic> strictly AFTER the hoisted <p:grpSp> (and any lifted <p:graphicFrame>)!
    const liftedPicsAfterGf: SpTreeChildBlock[] = [];
    if (insertAtLast) {
      const earliestLiftedGfIdx =
        liftedGraphicFrames.length > 0
          ? Math.min(...liftedGraphicFrames.map((gf) => gf.childIndex))
          : -1;
      for (const ch of allChildren) {
        if (ch.childIndex <= firstIdx || ch.childIndex >= lastIdx) continue;
        if (memberChildSet.has(ch.childIndex)) continue;
        const isPicBlock =
          ch.tagName === 'p:pic' ||
          (ch.tagName === 'p:grpSp' && /<p:pic\b/.test(ch.xml));
        if (!isPicBlock) continue;
        const sitsAfterLiftedGf =
          liftedGraphicFrames.length > 0 &&
          ch.childIndex > earliestLiftedGfIdx &&
          (excludedHigherZPicIndices.has(ch.childIndex) ||
            liftedGraphicFrames.some((gf) => gf.childIndex < ch.childIndex && blocksOverlap(ch, gf)));
        const sitsAboveOpaqueBackingNotBelowGf =
          isCutoutPicBlock(ch) &&
          hasEarlierOpaqueBackingOverlapping(ch) &&
          !liftedGraphicFrames.some((gf) => ch.childIndex < gf.childIndex && blocksOverlap(ch, gf));
        if (sitsAfterLiftedGf || sitsAboveOpaqueBackingNotBelowGf) {
          liftedPicsAfterGf.push(ch);
        }
      }
    }

    const sentinel = `__SC_GRP_SENTINEL_${grpId}__`;
    if (insertAtLast) {
      // Replace last member FIRST (highest offset), then delete earlier members & lifted blocks back-to-front
      const lastB = sortedByPos[sortedByPos.length - 1].block;
      out = out.slice(0, lastB.start) + sentinel + out.slice(lastB.end);
      const preLastRemovals = [
        ...sortedByPos.slice(0, -1).map((m) => m.block),
        ...liftedGraphicFrames,
        ...liftedPicsAfterGf,
      ].sort((a, b) => b.start - a.start);
      for (const b of preLastRemovals) {
        out = out.slice(0, b.start) + out.slice(b.end);
      }
    } else {
      // Insert group at the earliest member position in document order, remove remaining members safely
      for (let k = sortedByPos.length - 1; k >= 1; k--) {
        const b = sortedByPos[k].block;
        out = out.slice(0, b.start) + out.slice(b.end);
      }
      const firstB = sortedByPos[0].block;
      out = out.slice(0, firstB.start) + sentinel + out.slice(firstB.end);
    }
    const replacementXml =
      liftedGraphicFrames.length > 0 || liftedPicsAfterGf.length > 0
        ? grpXml +
          liftedGraphicFrames.map((gf) => gf.xml).join('') +
          liftedPicsAfterGf.map((p) => p.xml).join('')
        : grpXml;
    out = out.replace(sentinel, () => replacementXml);
  }

  return out;
}

function patchSlideBackgroundCropXml(
  xml: string,
  cropRect: { left: number; top: number; right: number; bottom: number },
): string {
  const l = Math.round(clamp(cropRect.left, 0, 0.9) * 100000);
  const t = Math.round(clamp(cropRect.top, 0, 0.9) * 100000);
  const r = Math.round(clamp(cropRect.right, 0, 0.9) * 100000);
  const b = Math.round(clamp(cropRect.bottom, 0, 0.9) * 100000);
  if (l === 0 && t === 0 && r === 0 && b === 0) return xml;
  const srcRectXml = `<a:srcRect l="${l}" t="${t}" r="${r}" b="${b}"/>`;
  return xml.replace(/<p:bg\b[^>]*>[\s\S]*?<\/p:bg>/, (bgBlock) => {
    if (!/<a:blipFill\b/.test(bgBlock)) return bgBlock;
    return bgBlock.replace(/<a:blipFill\b[^>]*>[\s\S]*?<\/a:blipFill>/, (blipFill) => {
      if (/<a:srcRect\b[^>]*\/>/.test(blipFill)) {
        return blipFill.replace(/<a:srcRect\b[^>]*\/>/, srcRectXml);
      }
      return blipFill.replace(/(<\/a:blip>|<a:blip\b[^>]*\/>)/, `$1${srcRectXml}`);
    });
  });
}

function patchPicElementXml(xml: string, spec: PicPatchSpec): string {
  const found = findNamedElementBlockInSpTree(xml, spec.picName);
  if (!found || found.tagName !== 'p:pic') return xml;

  let block = found.xml;

  // 1) Image opacity via <a:alphaModFix amt="..."/> inside <a:blip>
  if (typeof spec.opacity === 'number' && spec.opacity < 0.995) {
    const amt = Math.round(clamp(spec.opacity, 0.01, 1) * 100000);
    if (/<a:blip\b[^>]*\/>/.test(block)) {
      block = block.replace(
        /<a:blip\b([^>]*?)\/>/,
        `<a:blip$1><a:alphaModFix amt="${amt}"/></a:blip>`,
      );
    } else if (/<a:blip\b[^>]*>/.test(block)) {
      block = block.replace(/<a:alphaModFix\b[^>]*\/>/g, '');
      block = block.replace(/<\/a:blip>/, `<a:alphaModFix amt="${amt}"/></a:blip>`);
    }
  }

  // 2) Crop rect via <a:srcRect l="..." t="..." r="..." b="..."/>
  if (spec.cropRect) {
    const l = Math.round(clamp(spec.cropRect.left, 0, 0.9) * 100000);
    const t = Math.round(clamp(spec.cropRect.top, 0, 0.9) * 100000);
    const r = Math.round(clamp(spec.cropRect.right, 0, 0.9) * 100000);
    const b = Math.round(clamp(spec.cropRect.bottom, 0, 0.9) * 100000);
    const srcRectXml = `<a:srcRect l="${l}" t="${t}" r="${r}" b="${b}"/>`;
    if (/<a:srcRect\b[^>]*\/>/.test(block)) {
      block = block.replace(/<a:srcRect\b[^>]*\/>/, srcRectXml);
    } else {
      block = block.replace(/(<\/a:blip>|<a:blip\b[^>]*\/>)/, `$1${srcRectXml}`);
    }
  }

  // 3) Rotation / flipH / flipV on <p:spPr><a:xfrm>
  if (
    (typeof spec.rotationDeg === 'number' && Math.abs(spec.rotationDeg) > 0.05) ||
    spec.flipH ||
    spec.flipV
  ) {
    block = block.replace(/<a:xfrm\b([^>]*)>/, (_m, existingAttrs: string) => {
      let attrs = existingAttrs
        .replace(/\s*\brot="[^"]*"/g, '')
        .replace(/\s*\bflipH="[^"]*"/g, '')
        .replace(/\s*\bflipV="[^"]*"/g, '');
      if (typeof spec.rotationDeg === 'number' && Math.abs(spec.rotationDeg) > 0.05) {
        const rotVal = Math.round((((spec.rotationDeg % 360) + 360) % 360) * 60000);
        attrs += ` rot="${rotVal}"`;
      }
      if (spec.flipH) attrs += ' flipH="1"';
      if (spec.flipV) attrs += ' flipV="1"';
      return `<a:xfrm${attrs}>`;
    });
  }

  // 4) Clip shape (roundRect with radius adj, ellipse, diamond, hexagon)
  if (spec.clipPrst) {
    const avLst =
      spec.clipPrst === 'roundRect' && typeof spec.clipRadiusAdj === 'number'
        ? `<a:avLst><a:gd name="adj" fmla="val ${Math.round(clamp(spec.clipRadiusAdj, 0, 50000))}"/></a:avLst>`
        : '<a:avLst/>';
    const geomXml = `<a:prstGeom prst="${escapeXmlAttr(spec.clipPrst)}">${avLst}</a:prstGeom>`;
    if (/<a:prstGeom\b[^>]*>[\s\S]*?<\/a:prstGeom>|<a:prstGeom\b[^>]*\/>/.test(block)) {
      block = block.replace(
        /<a:prstGeom\b[^>]*>[\s\S]*?<\/a:prstGeom>|<a:prstGeom\b[^>]*\/>/,
        geomXml,
      );
    }
  }

  // 5) Optional border on <p:pic><p:spPr>
  if (spec.border && spec.border.widthPt > 0) {
    const wEmu = Math.round(clamp(spec.border.widthPt, 0.25, 24) * 12700);
    const alphaTag =
      spec.border.alpha !== undefined && spec.border.alpha < 0.995
        ? `<a:alpha val="${Math.round(clamp(spec.border.alpha, 0, 1) * 100000)}"/>`
        : '';
    const lnXml = `<a:ln w="${wEmu}"><a:solidFill><a:srgbClr val="${sanitizeOoxmlHex(spec.border.colorHex, 'FFFFFF')}">${alphaTag}</a:srgbClr></a:solidFill>${dashToPrstDash(spec.border.dash)}</a:ln>`;
    if (/<a:ln\b[^>]*>[\s\S]*?<\/a:ln>|<a:ln\b[^>]*\/>/.test(block)) {
      block = block.replace(/<a:ln\b[^>]*>[\s\S]*?<\/a:ln>|<a:ln\b[^>]*\/>/, lnXml);
    } else {
      block = block.replace(/(<a:effectLst\b|<\/p:spPr>)/, `${lnXml}$1`);
    }
  }

  // 6) Optional effects on <p:pic><p:spPr>
  if (spec.effect) {
    const effXml = buildEffectLstXml(spec.effect);
    if (effXml) {
      if (/<a:effectLst\b[^>]*>[\s\S]*?<\/a:effectLst>|<a:effectLst\b[^>]*\/>/.test(block)) {
        block = block.replace(
          /<a:effectLst\b[^>]*>[\s\S]*?<\/a:effectLst>|<a:effectLst\b[^>]*\/>/,
          effXml,
        );
      } else {
        block = block.replace(/<\/p:spPr>/, `${effXml}</p:spPr>`);
      }
    }
  }

  return xml.slice(0, found.start) + block + xml.slice(found.end);
}

async function deduplicateZipMedia(zip: JSZip): Promise<number> {
  const mediaPaths = Object.keys(zip.files)
    .filter((p) => p.startsWith('ppt/media/') && !zip.files[p].dir)
    .sort();
  if (mediaPaths.length < 2) return 0;

  const hashToCanonicalFile = new Map<string, string>();
  const duplicateToCanonical = new Map<string, string>();

  for (const mediaPath of mediaPaths) {
    const file = zip.file(mediaPath);
    if (!file) continue;
    const buf = await file.async('nodebuffer');
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const fileName = mediaPath.slice('ppt/media/'.length);
    const existing = hashToCanonicalFile.get(hash);
    if (existing) {
      duplicateToCanonical.set(fileName, existing);
    } else {
      hashToCanonicalFile.set(hash, fileName);
    }
  }

  if (duplicateToCanonical.size === 0) return 0;

  const relPaths = Object.keys(zip.files).filter((p) => p.endsWith('.rels'));
  for (const relPath of relPaths) {
    const file = zip.file(relPath);
    if (!file) continue;
    let relXml = await file.async('string');
    let changed = false;
    for (const [dupName, canonName] of duplicateToCanonical.entries()) {
      const escDup = dupName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(Target="(?:\\.\\.\\/|\\/)?(?:ppt\\/)?media\\/)${escDup}(")`, 'g');
      if (re.test(relXml)) {
        relXml = relXml.replace(re, `$1${canonName}$2`);
        changed = true;
      }
    }
    if (changed) {
      zip.file(relPath, relXml);
    }
  }

  const ctFile = zip.file('[Content_Types].xml');
  if (ctFile) {
    let ctXml = await ctFile.async('string');
    let ctChanged = false;
    for (const dupName of duplicateToCanonical.keys()) {
      const escDup = dupName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const overrideRe = new RegExp(
        `<Override\\b[^>]*PartName="\\/ppt\\/media\\/${escDup}"[^>]*\\/>`,
        'g',
      );
      if (overrideRe.test(ctXml)) {
        ctXml = ctXml.replace(overrideRe, '');
        ctChanged = true;
      }
    }
    if (ctChanged) {
      zip.file('[Content_Types].xml', ctXml);
    }
  }

  for (const dupName of duplicateToCanonical.keys()) {
    zip.remove(`ppt/media/${dupName}`);
  }

  return duplicateToCanonical.size;
}

function srgbRelLuminanceHex6(hex6: string): number {
  const h = sanitizeOoxmlHex(hex6, '000000');
  const chan = (offset: number) => {
    const s = parseInt(h.slice(offset, offset + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * chan(0) + 0.7152 * chan(2) + 0.0722 * chan(4);
}

function wcagContrastHex6(hexA: string, hexB: string): number {
  const lA = srgbRelLuminanceHex6(hexA);
  const lB = srgbRelLuminanceHex6(hexB);
  return (Math.max(lA, lB) + 0.05) / (Math.min(lA, lB) + 0.05);
}

function pickWcagInkHex6(bgHex6: string): string {
  const bg = sanitizeOoxmlHex(bgHex6, '121824');
  const cWhite = wcagContrastHex6('FFFFFF', bg);
  const cDark = wcagContrastHex6('0B0F17', bg);
  if (cWhite >= cDark && cWhite >= 4.5) return 'FFFFFF';
  if (cDark >= 4.5) return '0B0F17';
  return wcagContrastHex6('FFFFFF', bg) >= wcagContrastHex6('000000', bg) ? 'FFFFFF' : '000000';
}

function rgbDistHex6(hexA: string, hexB: string): number {
  const a = sanitizeOoxmlHex(hexA, '000000');
  const b = sanitizeOoxmlHex(hexB, '000000');
  const dr = parseInt(a.slice(0, 2), 16) - parseInt(b.slice(0, 2), 16);
  const dg = parseInt(a.slice(2, 4), 16) - parseInt(b.slice(2, 4), 16);
  const db = parseInt(a.slice(4, 6), 16) - parseInt(b.slice(4, 6), 16);
  return Math.hypot(dr, dg, db);
}

function mixHex6(hexA: string, hexB: string, ratioB: number): string {
  const a = sanitizeOoxmlHex(hexA, '000000');
  const b = sanitizeOoxmlHex(hexB, 'FFFFFF');
  const t = clamp(ratioB, 0, 1);
  const ch = (off: number) =>
    Math.round(parseInt(a.slice(off, off + 2), 16) * (1 - t) + parseInt(b.slice(off, off + 2), 16) * t)
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `${ch(0)}${ch(2)}${ch(4)}`;
}

function resolveChartGridlineHex6(gridHex6: string, surfaceHex6: string): string {
  const surface = sanitizeOoxmlHex(surfaceHex6, 'FFFFFF');
  const grid = sanitizeOoxmlHex(gridHex6, '');
  if (grid && rgbDistHex6(grid, surface) >= 32 && wcagContrastHex6(grid, surface) >= 1.35) {
    return grid;
  }
  const isDarkSurface = srgbRelLuminanceHex6(surface) < 0.25;
  const target = isDarkSurface ? 'FFFFFF' : '000000';
  let best = mixHex6(surface, target, isDarkSurface ? 0.16 : 0.18);
  for (let t = isDarkSurface ? 0.16 : 0.18; t <= 0.44; t += 0.04) {
    const cand = mixHex6(surface, target, t);
    best = cand;
    if (rgbDistHex6(cand, surface) >= 40 && wcagContrastHex6(cand, surface) >= 1.48) {
      break;
    }
  }
  return best;
}

export interface PatchChartXmlOptions {
  cjkFont?: string;
  surfaceHex?: string;
}

/**
 * Post-processes DrawingML chart XML (`ppt/charts/chart*.xml`) for 1:1 PowerPoint / WPS parity:
 * 1) Horizontal bar charts (`<c:barDir val="bar"/>`): flip category axis to `<c:orientation val="maxMin"/>`
 *    and anchor value axis via `<c:valAx><c:crosses val="max"/>` so Category 0 renders at the TOP (not upside-down!).
 * 2) Per-bar multi-color single-series bar/column charts (`<c:dPt>`): enable `<c:varyColors val="1"/>`
 *    and enforce strict ECMA-376 `<c:ser>` child order (`<c:dPt>*` BEFORE `<c:dLbls>`).
 * 3) Clustered 2D bar charts: restore `<c:dLblPos val="outEnd"/>` stripped by pptxgenjs@3.12.0's inverted guard.
 * 4) Radial charts (`<c:doughnutChart>` / `<c:pieChart>`): replace hardcoded `#F9F9F9` series border with surface hex,
 *    fix parent `<c:dLbls><c:txPr>` `#000000`/`Arial` -> accessible ink + CJK font, preserve parent `showCatName`
 *    on per-point `<c:dLbl>` when no legend exists, and guarantee per-point WCAG >= 4.5:1 ink against slice or surface.
 */
export function patchChartXml(xml: string, options?: PatchChartXmlOptions): string {
  let out = xml;
  const horizBarAxisIds = new Set<string>();
  let hasHorizBarChart = false;

  const chartAreaBgMatch = out.match(
    /<\/c:chart>\s*<c:spPr\b[^>]*>[\s\S]*?<a:solidFill>\s*<a:srgbClr\s+val="([0-9A-Fa-f]{6})"/i,
  );
  const dPtBorderBgMatch = out.match(
    /<c:dPt\b[^>]*>[\s\S]*?<a:ln\b[^>]*>[\s\S]*?<a:solidFill>\s*<a:srgbClr\s+val="([0-9A-Fa-f]{6})"/i,
  );
  const surfaceHex = sanitizeOoxmlHex(
    chartAreaBgMatch?.[1] ||
      options?.surfaceHex ||
      (dPtBorderBgMatch?.[1] && dPtBorderBgMatch[1].toUpperCase() !== 'F9F9F9'
        ? dPtBorderBgMatch[1]
        : undefined) ||
      'FFFFFF',
    'FFFFFF',
  );
  const rawChartFont = options?.cjkFont || 'Microsoft YaHei';
  const chartFont = escapeXmlAttr(
    resolveEastAsianDesktopTypeface(
      rawChartFont,
      extractPrimaryDesktopTypeface(rawChartFont),
    ).eaFace,
  );
  const hasLegend = /<c:legend\b/i.test(out);

  out = out.replace(
    /<c:(doughnut|pie(?:3D)?)Chart\b[^>]*>[\s\S]*?<\/c:\1Chart>/gi,
    (radialBlock) =>
      radialBlock.replace(/<c:ser\b[^>]*>[\s\S]*?<\/c:ser>/gi, (serBlock) => {
        // 1) Replace pptxgenjs hardcoded #F9F9F9 slice/series border with actual backing surface hex
        let ser = serBlock.replace(
          /(<a:ln\b[^>]*>[\s\S]*?<a:solidFill>\s*<a:srgbClr\s+val=")F9F9F9("[\s\S]*?<\/a:ln>)/gi,
          `$1${surfaceHex}$2`,
        );

        // 2) Map each <c:dPt> index to its slice fill color (read strictly before <a:ln>)
        const pointColorMap = new Map<string, string>();
        for (const dPtMatch of ser.matchAll(/<c:dPt\b[^>]*>([\s\S]*?)<\/c:dPt>/gi)) {
          const dPtBody = dPtMatch[1];
          const idxM = dPtBody.match(/<c:idx\s+val="(\d+)"\s*\/>/i);
          const spPrM = dPtBody.match(/<c:spPr\b[^>]*>([\s\S]*?)<\/c:spPr>/i);
          if (!idxM || !spPrM) continue;
          const beforeLn = spPrM[1].split(/<a:ln\b/i)[0] || '';
          const clrM = beforeLn.match(/<a:solidFill>\s*<a:srgbClr\s+val="([0-9A-Fa-f]{6})"/i);
          if (clrM) {
            pointColorMap.set(idxM[1], clrM[1].toUpperCase());
          }
        }

        // 3) Patch parent <c:dLbls> & per-point <c:dLbl> for WCAG contrast, CJK font & showCatName parity
        ser = ser.replace(
          /<c:dLbls\b([^>]*)>([\s\S]*?)<\/c:dLbls>/gi,
          (_dlAll, dlAttrs: string, dlBody: string) => {
            const parentOnly = dlBody.replace(/<c:dLbl\b[^>]*>[\s\S]*?<\/c:dLbl>/gi, '');
            const parentShowCatName = /<c:showCatName\s+val="1"\s*\/>/i.test(parentOnly);
            const parentOutEnd = /<c:dLblPos\s+val="outEnd"\s*\/>/i.test(parentOnly);
            const enforceCatNameOnPoints = parentShowCatName && !hasLegend;
            const firstPointSzMatch = dlBody.match(
              /<c:dLbl\b[^>]*>[\s\S]*?<a:defRPr\b[^>]*\bsz="(\d+)"/i,
            );
            const syncParentSz = firstPointSzMatch?.[1];

            const pointBlocks: string[] = [];
            const bodyWithSlots = dlBody.replace(/<c:dLbl\b[^>]*>[\s\S]*?<\/c:dLbl>/gi, (dLblBlock) => {
              let ptBlock = dLblBlock;
              const idxM = ptBlock.match(/<c:idx\s+val="(\d+)"\s*\/>/i);
              const isOutEnd = parentOutEnd || /<c:dLblPos\s+val="outEnd"\s*\/>/i.test(ptBlock);
              const targetBgHex = isOutEnd
                ? surfaceHex
                : (idxM && pointColorMap.get(idxM[1])) || surfaceHex;
              const wcagInk = pickWcagInkHex6(targetBgHex);

              ptBlock = ptBlock.replace(
                /(<c:txPr\b[^>]*>[\s\S]*?<a:defRPr\b[^>]*>[\s\S]*?<a:solidFill>)[\s\S]*?(<\/a:solidFill>)/i,
                `$1<a:srgbClr val="${wcagInk}"/>$2`,
              );
              ptBlock = ptBlock.replace(
                /(<c:txPr\b[^>]*>[\s\S]*?<a:defRPr\b[^>]*>[\s\S]*?)(<a:latin\b([^>]*?)\/>)(\s*<a:ea\b[^>]*\/>)?(\s*<a:cs\b[^>]*\/>)?/i,
                (_m, pre: string, latinTag: string, latinAttrs: string, exEa?: string, exCs?: string) => {
                  if (/typeface="Arial"/i.test(latinAttrs)) {
                    return `${pre}<a:latin typeface="${chartFont}"/><a:ea typeface="${chartFont}"/><a:cs typeface="${chartFont}"/>`;
                  }
                  const ea = exEa || `<a:ea typeface="${chartFont}"/>`;
                  const cs = exCs || `<a:cs typeface="${chartFont}"/>`;
                  return `${pre}${latinTag}${ea}${cs}`;
                },
              );
              if (enforceCatNameOnPoints) {
                ptBlock = ptBlock.replace(/<c:showCatName\s+val="0"\s*\/>/i, '<c:showCatName val="1"/>');
              }
              const slotIdx = pointBlocks.length;
              pointBlocks.push(ptBlock);
              return `__SC_DLBL_SLOT_${slotIdx}__`;
            });

            const parentInk = pickWcagInkHex6(surfaceHex);
            let patchedParent = bodyWithSlots.replace(
              /<c:txPr\b[^>]*>[\s\S]*?<\/c:txPr>/gi,
              (txPrBlock) => {
                let updatedTx = txPrBlock;
                if (syncParentSz) {
                  updatedTx = updatedTx.replace(/(<a:defRPr\b[^>]*\bsz=")1800(")/i, `$1${syncParentSz}$2`);
                }
                updatedTx = updatedTx.replace(
                  /(<a:solidFill>)[\s\S]*?(<\/a:solidFill>)/i,
                  `$1<a:srgbClr val="${parentInk}"/>$2`,
                );
                updatedTx = updatedTx.replace(
                  /(<a:latin\b[^>]*\/>)(\s*<a:ea\b[^>]*\/>)?(\s*<a:cs\b[^>]*\/>)?/i,
                  `<a:latin typeface="${chartFont}"/><a:ea typeface="${chartFont}"/><a:cs typeface="${chartFont}"/>`,
                );
                return updatedTx;
              },
            );

            patchedParent = patchedParent.replace(
              /__SC_DLBL_SLOT_(\d+)__/g,
              (_m, idxStr: string) => pointBlocks[Number(idxStr)] ?? '',
            );
            return `<c:dLbls${dlAttrs}>${patchedParent}</c:dLbls>`;
          },
        );

        return ser;
      }),
  );

  out = out.replace(
    /<c:bar(3D)?Chart\b[^>]*>[\s\S]*?<\/c:bar(?:3D)?Chart>/gi,
    (barBlock, is3D?: string) => {
      let updated = barBlock;
      const isHoriz = /<c:barDir\s+val="bar"\s*\/>/i.test(updated);
      if (isHoriz) {
        hasHorizBarChart = true;
        for (const m of updated.matchAll(/<c:axId\s+val="([^"]+)"\s*\/>/gi)) {
          horizBarAxisIds.add(m[1]);
        }
      }

      if (/<c:dPt\b/i.test(updated)) {
        if (/<c:varyColors\b[^>]*\/>/i.test(updated)) {
          updated = updated.replace(/<c:varyColors\s+val="0"\s*\/>/i, '<c:varyColors val="1"/>');
        } else {
          updated = updated.replace(
            /(<c:grouping\b[^>]*\/>)/i,
            '$1<c:varyColors val="1"/>',
          );
        }

        // Strict ECMA-376 CT_BarSer child order requires <c:dPt>* strictly BEFORE <c:dLbls>
        updated = updated.replace(/<c:ser\b[^>]*>[\s\S]*?<\/c:ser>/gi, (serBlock) => {
          const dLblsIdx = serBlock.search(/<c:dLbls\b/i);
          const firstDPtIdx = serBlock.search(/<c:dPt\b/i);
          if (dLblsIdx < 0 || firstDPtIdx < 0 || firstDPtIdx < dLblsIdx) {
            return serBlock;
          }
          const dPtBlocks = serBlock.match(/<c:dPt\b[^>]*>[\s\S]*?<\/c:dPt>/gi);
          if (!dPtBlocks || dPtBlocks.length === 0) return serBlock;
          const withoutDPts = serBlock.replace(/<c:dPt\b[^>]*>[\s\S]*?<\/c:dPt>/gi, '');
          return withoutDPts.replace(/<c:dLbls\b/i, `${dPtBlocks.join('')}<c:dLbls`);
        });
      }

      // Restore <c:dLblPos val="outEnd"/> on 2D clustered bar/column charts (pptxgenjs@3.12.0 drops it)
      if (!is3D && /<c:grouping\s+val="clustered"\s*\/>/i.test(updated)) {
        updated = updated.replace(/<c:dLbls\b[^>]*>[\s\S]*?<\/c:dLbls>/gi, (dlBlock) => {
          if (/<c:dLblPos\b/i.test(dlBlock) || !/<c:showVal\s+val="1"\s*\/>/i.test(dlBlock)) {
            return dlBlock;
          }
          if (/<c:showLegendKey\b/i.test(dlBlock)) {
            return dlBlock.replace(/<c:showLegendKey\b/i, '<c:dLblPos val="outEnd"/><c:showLegendKey');
          }
          return dlBlock.replace(/<c:showVal\b/i, '<c:dLblPos val="outEnd"/><c:showVal');
        });
      }

      return updated;
    },
  );

  if (hasHorizBarChart) {
    const matchesHorizAxis = (axisBlock: string): boolean => {
      if (horizBarAxisIds.size === 0) return true;
      const axIdMatch = axisBlock.match(/<c:axId\s+val="([^"]+)"\s*\/>/i);
      return !axIdMatch || horizBarAxisIds.has(axIdMatch[1]);
    };

    // Flip category axis orientation minMax -> maxMin so Category 0 sits at TOP
    out = out.replace(/<c:(cat|date)Ax\b[^>]*>[\s\S]*?<\/c:\1Ax>/gi, (catBlock) => {
      if (!matchesHorizAxis(catBlock)) return catBlock;
      return catBlock.replace(/<c:scaling\b[^>]*>[\s\S]*?<\/c:scaling>/i, (scalingBlock) => {
        if (/<c:orientation\b[^>]*\/>/i.test(scalingBlock)) {
          return scalingBlock.replace(
            /<c:orientation\s+val="minMax"\s*\/>/i,
            '<c:orientation val="maxMin"/>',
          );
        }
        return scalingBlock.replace(/<c:scaling\b([^>]*)>/i, '<c:scaling$1><c:orientation val="maxMin"/>');
      });
    });

    // Keep horizontal value axis anchored at BOTTOM (crosses catAx at max category)
    out = out.replace(/<c:valAx\b[^>]*>[\s\S]*?<\/c:valAx>/gi, (valBlock) => {
      if (!matchesHorizAxis(valBlock)) return valBlock;
      if (/<c:crosses\b[^>]*\/>/i.test(valBlock)) {
        return valBlock.replace(
          /<c:crosses\s+val="(?:autoZero|min)"\s*\/>/i,
          '<c:crosses val="max"/>',
        );
      }
      if (!/<c:crossesAt\b/i.test(valBlock) && /<c:crossAx\b[^>]*\/>/i.test(valBlock)) {
        return valBlock.replace(/(<c:crossAx\b[^>]*\/>)/i, '$1<c:crosses val="max"/>');
      }
      return valBlock;
    });
  }

  // 5) Multi-series <c:lineChart>: assign distinct non-colliding <c:dLblPos> (top='t', lowest='b',
  //    middle='r' when vertically tight vs upper series else 't'), and enforce crisp WCAG contrast
  //    + CJK font on line data labels.
  if (/<c:lineChart\b/i.test(out)) {
    const valAxScalingM = out.match(/<c:valAx\b[^>]*>[\s\S]*?<c:scaling\b[^>]*>([\s\S]*?)<\/c:scaling>/i);
    const axMinM = valAxScalingM?.[1].match(/<c:min\s+val="([^"]+)"\s*\/>/i);
    const axMaxM = valAxScalingM?.[1].match(/<c:max\s+val="([^"]+)"\s*\/>/i);
    const axMin = axMinM ? Number(axMinM[1]) : NaN;
    const axMax = axMaxM ? Number(axMaxM[1]) : NaN;

    out = out.replace(
      /<c:lineChart\b[^>]*>[\s\S]*?<\/c:lineChart>/gi,
      (lineBlock) => {
        const serMatches = [...lineBlock.matchAll(/<c:ser\b[^>]*>[\s\S]*?<\/c:ser>/gi)];
        if (serMatches.length === 0) return lineBlock;

        const parsedSeries = serMatches.map((m, idx) => {
          const xmlSer = m[0];
          const valBlockM = xmlSer.match(/<c:val\b[^>]*>([\s\S]*?)<\/c:val>/i);
          const pts = new Map<number, number>();
          const vals: number[] = [];
          if (valBlockM) {
            for (const ptM of valBlockM[1].matchAll(
              /<c:pt\s+idx="(\d+)"[^>]*>\s*<c:v>([^<]+)<\/c:v>\s*<\/c:pt>/gi,
            )) {
              const pIdx = Number(ptM[1]);
              const v = Number(ptM[2]);
              if (Number.isFinite(v)) {
                pts.set(pIdx, v);
                vals.push(v);
              }
            }
          }
          const avg = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
          return { idx, pts, vals, avg };
        });

        const allVals = parsedSeries.flatMap((s) => s.vals);
        const effMin = Number.isFinite(axMin) ? axMin : allVals.length > 0 ? Math.min(0, ...allVals) : 0;
        const effMax = Number.isFinite(axMax) ? axMax : allVals.length > 0 ? Math.max(10, ...allVals) : 10;
        const ySpan = Math.max(1e-6, effMax - effMin);

        // Assign per-series <c:dLblPos> when >= 2 series exist
        const posBySerIdx = new Map<number, 't' | 'b' | 'r' | 'l'>();
        if (parsedSeries.length >= 2) {
          const ranked = [...parsedSeries].sort((a, b) => b.avg - a.avg || a.idx - b.idx);
          let tightMidCount = 0;
          for (let rank = 0; rank < ranked.length; rank++) {
            const cur = ranked[rank];
            if (rank === 0) {
              posBySerIdx.set(cur.idx, 't');
            } else if (rank === ranked.length - 1) {
              posBySerIdx.set(cur.idx, 'b');
            } else {
              const upper = ranked[rank - 1];
              let minGapUp = Infinity;
              for (const [catIdx, v] of cur.pts.entries()) {
                const uv = upper.pts.get(catIdx);
                if (uv !== undefined) {
                  minGapUp = Math.min(minGapUp, Math.abs(uv - v));
                }
              }
              const gapRatio = Number.isFinite(minGapUp) ? minGapUp / ySpan : 0;
              if (gapRatio < 0.1) {
                posBySerIdx.set(cur.idx, tightMidCount % 2 === 0 ? 'r' : 'l');
                tightMidCount++;
              } else {
                posBySerIdx.set(cur.idx, 't');
              }
            }
          }
        }

        const patchLineDlTxPr = (dlBody: string): string =>
          dlBody.replace(/<c:txPr\b[^>]*>[\s\S]*?<\/c:txPr>/gi, (txPrBlock) => {
            let updatedTx = txPrBlock.replace(
              /(<a:solidFill>\s*<a:srgbClr\s+val=")([0-9A-Fa-f]{6})(")/i,
              (_m, pre: string, curHex: string, post: string) => {
                const safeHex =
                  wcagContrastHex6(curHex, surfaceHex) >= 4.5
                    ? curHex.toUpperCase()
                    : pickWcagInkHex6(surfaceHex);
                return `${pre}${safeHex}${post}`;
              },
            );
            updatedTx = updatedTx.replace(
              /(<a:latin\b([^>]*?)\/>)(\s*<a:ea\b[^>]*\/>)?(\s*<a:cs\b[^>]*\/>)?/i,
              (_m, latinTag: string, latinAttrs: string, exEa?: string, exCs?: string) => {
                if (/typeface="Arial"/i.test(latinAttrs)) {
                  return `<a:latin typeface="${chartFont}"/><a:ea typeface="${chartFont}"/><a:cs typeface="${chartFont}"/>`;
                }
                return `${latinTag}${exEa || `<a:ea typeface="${chartFont}"/>`}${exCs || `<a:cs typeface="${chartFont}"/>`}`;
              },
            );
            return updatedTx;
          });

        let serCursor = 0;
        let patchedLine = lineBlock.replace(/<c:ser\b[^>]*>[\s\S]*?<\/c:ser>/gi, (serBlock) => {
          const curIdx = serCursor++;
          const targetPos = posBySerIdx.get(curIdx);
          return serBlock.replace(/<c:dLbls\b([^>]*)>([\s\S]*?)<\/c:dLbls>/gi, (_all, dlAttrs: string, dlBody: string) => {
            let body = dlBody;
            const showsVal = /<c:showVal\s+val="1"\s*\/>/i.test(body);
            if (targetPos && (showsVal || /<c:dLblPos\b/i.test(body))) {
              if (/<c:dLblPos\b[^>]*\/>/i.test(body)) {
                body = body.replace(/<c:dLblPos\b[^>]*\/>/i, `<c:dLblPos val="${targetPos}"/>`);
              } else if (/<c:showLegendKey\b/i.test(body)) {
                body = body.replace(/<c:showLegendKey\b/i, `<c:dLblPos val="${targetPos}"/><c:showLegendKey`);
              } else if (/<c:showVal\b/i.test(body)) {
                body = body.replace(/<c:showVal\b/i, `<c:dLblPos val="${targetPos}"/><c:showVal`);
              }
            }
            return `<c:dLbls${dlAttrs}>${patchLineDlTxPr(body)}</c:dLbls>`;
          });
        });

        // Also enforce WCAG contrast & CJK font on chart-level <c:lineChart>/<c:dLbls>
        patchedLine = patchedLine.replace(
          /<c:dLbls\b([^>]*)>([\s\S]*?)<\/c:dLbls>/gi,
          (_all, dlAttrs: string, dlBody: string) => `<c:dLbls${dlAttrs}>${patchLineDlTxPr(dlBody)}</c:dLbls>`,
        );
        return patchedLine;
      },
    );
  }

  // 6) Ensure <c:majorGridlines> remain clearly visible on both dark & light backing card surfaces
  out = out.replace(/<c:majorGridlines\b[^>]*>[\s\S]*?<\/c:majorGridlines>/gi, (gridBlock) =>
    gridBlock.replace(
      /(<a:ln\b[^>]*>[\s\S]*?<a:solidFill>\s*<a:srgbClr\s+val=")([0-9A-Fa-f]{6})(")/i,
      (_m, pre: string, curHex: string, post: string) => {
        const safeGridHex = resolveChartGridlineHex6(curHex, surfaceHex);
        return `${pre}${safeGridHex}${post}`;
      },
    ),
  );

  return out;
}

/**
 * Post-processes PptxGenJS OOXML archives for full ECMA-376 & WPS/PowerPoint fidelity:
 * 1) Injects <a:ea>/<a:cs> East Asian fonts across slides, slideMasters, slideLayouts & charts.
 * 2) Directly replaces <p:txBody> with ECMA-376 valid multi-paragraph/multi-run Rich Text V2 XML
 *    (eliminating pptxgenjs@3.12.0's duplicate <a:pPr> & raw <a:t>\n</a:t> corruption!).
 * 3) Upgrades gradient-tagged shapes to native DrawingML linear or radial <a:gradFill>.
 * 4) Upgrades borderGradient & solidBorderAlpha shapes to <a:ln> with alpha/gradient/dash.
 * 5) Upgrades customGeom (<a:custGeom>) & expanded preset geometry (<a:prstGeom>).
 * 6) Injects strict ECMA-376 ordered <a:effectLst> (glow -> innerShdw -> outerShdw -> softEdge).
 * 7) Patches <p:pic> clipShape, opacity, cropRect, rotation, border & shadow.
 * 8) Groups composite cards, multi-color SVG vectors, and user groupId layers into <p:grpSp>.
 * 9) Fixes horizontal bar chart orientation/crosses, per-bar varyColors/dPt ordering, and clustered dLblPos.
 * 10) Deduplicates identical ppt/media/* blobs across slides via SHA-256 hash & rels rewriting.
 */
export async function postProcessPptxBuffer(
  pptxBuffer: Buffer,
  options: {
    cjkFont: string;
    defaultChartSurfaceHex?: string;
    txBodyMap?: Map<string, TxBodyPatchSpec>;
    gradientMap?: Map<string, GradientPatchSpec>;
    borderGradientMap?: Map<string, BorderGradientPatchSpec>;
    solidBorderMap?: Map<string, SolidBorderPatchSpec>;
    shadowMap?: Map<string, ShadowPatchSpec>;
    effectMap?: Map<string, EffectPatchSpec>;
    customGeomMap?: Map<string, CustomGeomPatchSpec>;
    presetGeomMap?: Map<string, PresetGeomPatchSpec>;
    noFillSet?: Set<string>;
    picPatchMap?: Map<string, PicPatchSpec>;
    cutoutPicNames?: ReadonlySet<string> | readonly string[];
    slideBgCropMap?: Map<number, { left: number; top: number; right: number; bottom: number }>;
    shapeGroups?: ShapeGroupPatchSpec[];
    deduplicateMedia?: boolean;
  },
): Promise<Buffer> {
  const zip = await JSZip.loadAsync(pptxBuffer);
  const cutoutPicNameSet: ReadonlySet<string> | undefined = options.cutoutPicNames
    ? options.cutoutPicNames instanceof Set
      ? options.cutoutPicNames
      : new Set(options.cutoutPicNames)
    : undefined;
  const rawCjkFont = options.cjkFont || 'Microsoft YaHei';
  const resolvedCjkFont = resolveEastAsianDesktopTypeface(
    rawCjkFont,
    extractPrimaryDesktopTypeface(rawCjkFont),
  ).eaFace;
  const safeCjkFont = escapeXmlAttr(resolvedCjkFont);

  // Merge legacy shadowMap into unified effectMap cleanly
  const mergedEffects = new Map<string, EffectPatchSpec>();
  if (options.shadowMap) {
    for (const [name, sh] of options.shadowMap.entries()) {
      mergedEffects.set(name, {
        shapeName: name,
        outerShadow: {
          colorHex: sh.colorHex,
          alpha: sh.alpha,
          blurPx: sh.blurPx,
          offsetX: sh.offsetX,
          offsetY: sh.offsetY,
        },
      });
    }
  }
  if (options.effectMap) {
    for (const [name, eff] of options.effectMap.entries()) {
      const existing = mergedEffects.get(name);
      mergedEffects.set(name, {
        shapeName: name,
        glow: eff.glow ?? existing?.glow,
        innerShadow: eff.innerShadow ?? existing?.innerShadow,
        outerShadow: eff.outerShadow ?? existing?.outerShadow,
        softEdgePx: eff.softEdgePx ?? existing?.softEdgePx,
      });
    }
  }

  const xmlPaths = Object.keys(zip.files).filter(
    (name) =>
      ((name.startsWith('ppt/slides/slide') ||
        name.startsWith('ppt/slideMasters/slideMaster') ||
        name.startsWith('ppt/slideLayouts/slideLayout') ||
        name.startsWith('ppt/charts/chart')) &&
        name.endsWith('.xml')),
  );

  for (const xmlPath of xmlPaths) {
    const file = zip.file(xmlPath);
    if (!file) continue;
    let xml = await file.async('string');

    const isSlideOrMaster =
      xmlPath.startsWith('ppt/slides/slide') ||
      xmlPath.startsWith('ppt/slideMasters/slideMaster') ||
      xmlPath.startsWith('ppt/slideLayouts/slideLayout');

    if (isSlideOrMaster) {
      // A) Direct valid <p:txBody> serialization (fixes pptxgenjs multi-run <a:pPr> bug + unlocks Rich Text V2)
      if (options.txBodyMap && options.txBodyMap.size > 0) {
        for (const [shapeName, spec] of options.txBodyMap.entries()) {
          if (!xml.includes(`name="${shapeName}"`)) continue;
          const txBodyXml = buildOoxmlTxBodyXml(spec);
          const escapedName = shapeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const txRegex = new RegExp(
            `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?)(<p:txBody>[\\s\\S]*?<\\/p:txBody>)((?:(?!<\\/p:sp>)[\\s\\S])*?<\\/p:sp>)`,
            'g',
          );
          xml = xml.replace(txRegex, (_m, p1: string, _p2: string, p3: string) => `${p1}${txBodyXml}${p3}`);
        }
      }

      // B) Safety sanitizer for any remaining pptxgenjs paragraphs (tables, notes, declarative text)
      xml = sanitizeCorruptedParagraphsInXml(xml);

      // C) Upgrade gradient-tagged shapes to native DrawingML <a:gradFill> (linear or radial circle)
      if (options.gradientMap && options.gradientMap.size > 0) {
        for (const [shapeName, spec] of options.gradientMap.entries()) {
          if (!xml.includes(`name="${shapeName}"`)) continue;
          const escapedName = shapeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const spRegex = new RegExp(
            `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?<p:spPr>(?:(?!<\\/p:spPr>|<a:ln\\b)[\\s\\S])*?)(<a:solidFill>[\\s\\S]*?<\\/a:solidFill>|<a:noFill\\s*\\/>)((?:(?!<\\/p:spPr>)[\\s\\S])*?<\\/p:spPr>(?:(?!<\\/p:sp>)[\\s\\S])*?<\\/p:sp>)`,
            'g',
          );
          const stopsXml = buildGradientStopsXml(spec.stops, spec.fromHex, spec.toHex);
          let gradFillXml: string;
          if (spec.type === 'radial') {
            const rect = spec.fillToRect || { l: 50000, t: 50000, r: 50000, b: 50000 };
            gradFillXml = `<a:gradFill flip="none" rotWithShape="1"><a:gsLst>${stopsXml}</a:gsLst><a:path path="circle"><a:fillToRect l="${rect.l}" t="${rect.t}" r="${rect.r}" b="${rect.b}"/></a:path></a:gradFill>`;
          } else {
            const ooxmlAngle = Math.round(cssAngleToOoxmlDeg(spec.angleDeg) * 60000);
            gradFillXml = `<a:gradFill flip="none" rotWithShape="1"><a:gsLst>${stopsXml}</a:gsLst><a:lin ang="${ooxmlAngle}" scaled="1"/></a:gradFill>`;
          }
          xml = xml.replace(
            spRegex,
            (_m, p1: string, _p2: string, p3: string) => `${p1}${gradFillXml}${p3}`,
          );
        }
      }

      // D) Upgrade borderGradient-tagged shapes to <a:ln w="..."><a:gradFill .../></a:ln>
      if (options.borderGradientMap && options.borderGradientMap.size > 0) {
        for (const [shapeName, spec] of options.borderGradientMap.entries()) {
          if (!spec.stops || spec.stops.length < 2 || !xml.includes(`name="${shapeName}"`)) continue;
          const escapedName = shapeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const widthEmu = Math.round(clamp(spec.widthPt, 0.25, 24) * 12700);
          const ooxmlAngle = Math.round(cssAngleToOoxmlDeg(spec.angleDeg) * 60000);
          const stopsXml = buildGradientStopsXml(spec.stops);
          const gradLnXml = `<a:ln w="${widthEmu}"><a:gradFill flip="none" rotWithShape="1"><a:gsLst>${stopsXml}</a:gsLst><a:lin ang="${ooxmlAngle}" scaled="1"/></a:gradFill>${dashToPrstDash(spec.dash)}</a:ln>`;

          const replaceLnRegex = new RegExp(
            `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?<p:spPr>(?:(?!<\\/p:spPr>)[\\s\\S])*?)(<a:ln\\b[^>]*>[\\s\\S]*?<\\/a:ln>|<a:ln\\b[^>]*\\/>)((?:(?!<\\/p:spPr>)[\\s\\S])*?<\\/p:spPr>(?:(?!<\\/p:sp>)[\\s\\S])*?<\\/p:sp>)`,
            'g',
          );
          const nextXml = xml.replace(
            replaceLnRegex,
            (_m, p1: string, _p2: string, p3: string) => `${p1}${gradLnXml}${p3}`,
          );
          if (nextXml !== xml) {
            xml = nextXml;
          } else {
            const insertLnRegex = new RegExp(
              `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?<p:spPr>(?:(?!<\\/p:spPr>|<a:effectLst\\b)[\\s\\S])*?)(<a:effectLst\\b|<\\/p:spPr>)`,
              'g',
            );
            xml = xml.replace(insertLnRegex, (_m, p1: string, p2: string) => `${p1}${gradLnXml}${p2}`);
          }
        }
      }

      // E) Upgrade solid borders with explicit alpha or dash
      if (options.solidBorderMap && options.solidBorderMap.size > 0) {
        for (const [shapeName, spec] of options.solidBorderMap.entries()) {
          if (!xml.includes(`name="${shapeName}"`)) continue;
          const escapedName = shapeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const widthEmu = Math.round(clamp(spec.widthPt, 0.25, 24) * 12700);
          const alphaTag =
            spec.alpha !== undefined && spec.alpha < 0.995
              ? `<a:alpha val="${Math.round(clamp(spec.alpha, 0, 1) * 100000)}"/>`
              : '';
          const solidLnXml = `<a:ln w="${widthEmu}"><a:solidFill><a:srgbClr val="${sanitizeOoxmlHex(spec.colorHex, 'FFFFFF')}">${alphaTag}</a:srgbClr></a:solidFill>${dashToPrstDash(spec.dash)}</a:ln>`;
          const replaceLnRegex = new RegExp(
            `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?<p:spPr>(?:(?!<\\/p:spPr>)[\\s\\S])*?)(<a:ln\\b[^>]*>[\\s\\S]*?<\\/a:ln>|<a:ln\\b[^>]*\\/>)((?:(?!<\\/p:spPr>)[\\s\\S])*?<\\/p:spPr>(?:(?!<\\/p:sp>)[\\s\\S])*?<\\/p:sp>)`,
            'g',
          );
          const nextXml = xml.replace(
            replaceLnRegex,
            (_m, p1: string, _p2: string, p3: string) => `${p1}${solidLnXml}${p3}`,
          );
          if (nextXml !== xml) {
            xml = nextXml;
          } else {
            const insertLnRegex = new RegExp(
              `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?<p:spPr>(?:(?!<\\/p:spPr>|<a:effectLst\\b)[\\s\\S])*?)(<a:effectLst\\b|<\\/p:spPr>)`,
              'g',
            );
            xml = xml.replace(insertLnRegex, (_m, p1: string, p2: string) => `${p1}${solidLnXml}${p2}`);
          }
        }
      }

      // F) Upgrade expanded preset geometries (<a:prstGeom prst="..."/>)
      if (options.presetGeomMap && options.presetGeomMap.size > 0) {
        for (const [shapeName, spec] of options.presetGeomMap.entries()) {
          if (!xml.includes(`name="${shapeName}"`)) continue;
          const escapedName = shapeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const avLstXml =
            spec.avLst && spec.avLst.length > 0
              ? `<a:avLst>${spec.avLst.map((g) => `<a:gd name="${escapeXmlAttr(g.name)}" fmla="val ${Math.round(g.val)}"/>`).join('')}</a:avLst>`
              : '<a:avLst/>';
          const geomXml = `<a:prstGeom prst="${escapeXmlAttr(spec.prst)}">${avLstXml}</a:prstGeom>`;
          const geomRegex = new RegExp(
            `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?<p:spPr>(?:(?!<\\/p:spPr>)[\\s\\S])*?)(<a:prstGeom\\b[^>]*>[\\s\\S]*?<\\/a:prstGeom>|<a:prstGeom\\b[^>]*\\/>)((?:(?!<\\/p:spPr>)[\\s\\S])*?<\\/p:spPr>(?:(?!<\\/p:sp>)[\\s\\S])*?<\\/p:sp>)`,
            'g',
          );
          xml = xml.replace(geomRegex, (_m, p1: string, _p2: string, p3: string) => `${p1}${geomXml}${p3}`);
        }
      }

      // G) Upgrade svgPath-tagged shapes to genuine DrawingML <a:custGeom>
      if (options.customGeomMap && options.customGeomMap.size > 0) {
        for (const [shapeName, spec] of options.customGeomMap.entries()) {
          if (!xml.includes(`name="${shapeName}"`)) continue;
          const custGeomXml = svgPathToOoxmlCustGeomXml(spec.svgPath, { fillNone: spec.fillNone });
          if (!custGeomXml) continue;
          const escapedName = shapeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const geomRegex = new RegExp(
            `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?<p:spPr>(?:(?!<\\/p:spPr>)[\\s\\S])*?)(<a:prstGeom\\b[^>]*>[\\s\\S]*?<\\/a:prstGeom>|<a:prstGeom\\b[^>]*\\/>)((?:(?!<\\/p:spPr>)[\\s\\S])*?<\\/p:spPr>(?:(?!<\\/p:sp>)[\\s\\S])*?<\\/p:sp>)`,
            'g',
          );
          xml = xml.replace(geomRegex, (_m, p1: string, _p2: string, p3: string) => `${p1}${custGeomXml}${p3}`);
        }
      }

      // G2) Explicitly inject <a:noFill/> on hollow shapes (pptxgenjs omits fill XML when fill={type:'none'})
      if (options.noFillSet && options.noFillSet.size > 0) {
        for (const shapeName of options.noFillSet.values()) {
          if (!xml.includes(`name="${shapeName}"`)) continue;
          const escapedName = shapeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const noFillRe = new RegExp(
            `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?<p:spPr>(?:(?!<\\/p:spPr>)[\\s\\S])*?)(<\\/a:prstGeom>|<a:prstGeom\\b[^>]*\\/>|<\\/a:custGeom>)((?:(?!<\\/p:spPr>)[\\s\\S])*?<\\/p:spPr>)`,
            'g',
          );
          xml = xml.replace(noFillRe, (_m, p1: string, geomEnd: string, rest: string) => {
            // Check ONLY shape-level fill tags before <a:ln> (do not confuse <a:ln>'s <a:solidFill> with shape fill!)
            const beforeLn = rest.split(/<a:ln\b/)[0] || '';
            if (/<a:(?:noFill|solidFill|gradFill|blipFill|pattFill|grpFill)\b/.test(beforeLn)) {
              return _m;
            }
            return `${p1}${geomEnd}<a:noFill/>${rest}`;
          });
        }
      }

      // H) Inject strict ECMA-376 ordered <a:effectLst> (glow -> innerShdw -> outerShdw -> softEdge)
      if (mergedEffects.size > 0) {
        for (const [shapeName, spec] of mergedEffects.entries()) {
          if (!xml.includes(`name="${shapeName}"`)) continue;
          const effXml = buildEffectLstXml(spec);
          if (!effXml) continue;
          const escapedName = shapeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const replaceEffRe = new RegExp(
            `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?<p:spPr>(?:(?!<\\/p:spPr>)[\\s\\S])*?)(<a:effectLst\\b[^>]*>[\\s\\S]*?<\\/a:effectLst>|<a:effectLst\\b[^>]*\\/>)((?:(?!<\\/p:spPr>)[\\s\\S])*?<\\/p:spPr>(?:(?!<\\/p:sp>)[\\s\\S])*?<\\/p:sp>)`,
            'g',
          );
          const nextXml = xml.replace(
            replaceEffRe,
            (_m, p1: string, _p2: string, p3: string) => `${p1}${effXml}${p3}`,
          );
          if (nextXml !== xml) {
            xml = nextXml;
          } else {
            const spPrEndRegex = new RegExp(
              `(<p:sp\\b(?:(?!<\\/p:sp>)[\\s\\S])*?<p:cNvPr\\b[^>]*name="${escapedName}"[^>]*>[\\s\\S]*?<p:spPr>(?:(?!<\\/p:spPr>|<a:effectLst\\b)[\\s\\S])*?)(<\\/p:spPr>)`,
              'g',
            );
            xml = xml.replace(spPrEndRegex, (_m, p1: string, p2: string) => `${p1}${effXml}${p2}`);
          }
        }
      }

      // I) Patch <p:pic> elements (clipShape/radius, opacity, cropRect, rotation, border, shadow)
      if (options.picPatchMap && options.picPatchMap.size > 0) {
        for (const [picName, spec] of options.picPatchMap.entries()) {
          if (!xml.includes(`name="${picName}"`)) continue;
          xml = patchPicElementXml(xml, spec);
        }
      }

      // I2) Patch <p:bg> cover <a:srcRect> so non-16:9 background images never stretch
      if (options.slideBgCropMap && options.slideBgCropMap.size > 0) {
        const slideNumMatch = xmlPath.match(/^ppt\/slides\/slide(\d+)\.xml$/);
        if (slideNumMatch) {
          const slideNum = Number(slideNumMatch[1]);
          const bgCrop = options.slideBgCropMap.get(slideNum);
          if (bgCrop) {
            xml = patchSlideBackgroundCropXml(xml, bgCrop);
          }
        }
      }

      // J) Group composite glass cards, multi-color SVG icons & user groupId layers into <p:grpSp>
      if (xmlPath.startsWith('ppt/slides/slide') && options.shapeGroups && options.shapeGroups.length > 0) {
        xml = applyShapeGroupsToSlideXml(xml, options.shapeGroups, cutoutPicNameSet);
      }
    }

    // J2) Patch DrawingML chart XML (horizontal bar orientation/crosses, per-bar varyColors/dPt ordering, dLblPos, radial parity)
    if (xmlPath.startsWith('ppt/charts/chart')) {
      xml = patchChartXml(xml, {
        cjkFont: resolvedCjkFont,
        surfaceHex: options.defaultChartSurfaceHex,
      });
    }

    // G2b) Normalize empty <a:ln></a:ln> emitted by pptxgenjs for line:{type:'none'} into explicit <a:ln><a:noFill/></a:ln>
    if (isSlideOrMaster) {
      xml = xml.replace(/<a:ln><\/a:ln>/g, '<a:ln><a:noFill/></a:ln>');
    }

    // K) Sanitize any CSS comma/quote font stacks and inject missing East Asian (<a:ea>) and Complex Script (<a:cs>) tags
    // Preserves any already-present <a:ea> or <a:cs> so charts never get duplicate <a:cs> elements!
    xml = xml.replace(
      /(<a:latin\b([^>]*?)\/>)(\s*<a:ea\b[^>]*\/>)?(\s*<a:cs\b[^>]*\/>)?/g,
      (_match, latinTag: string, attrs: string, existingEa?: string, existingCs?: string) => {
        const typeMatch = attrs.match(/typeface="([^"]*)"/);
        const rawType = typeMatch?.[1] || '';
        const decodedType = rawType
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&amp;/g, '&');
        const needsClean =
          /[,;'"]/.test(decodedType) || WEB_CALLIGRAPHY_FONT_RE.test(decodedType.trim());
        const primaryFace = rawType
          ? needsClean
            ? extractPrimaryDesktopTypeface(decodedType)
            : decodedType
          : resolvedCjkFont;
        const typeface = escapeXmlAttr(primaryFace);
        const eaTypeface = rawType
          ? escapeXmlAttr(
              resolveEastAsianDesktopTypeface(decodedType, primaryFace, resolvedCjkFont).eaFace,
            )
          : safeCjkFont;
        const cleanLatin =
          needsClean && typeMatch
            ? latinTag.replace(/typeface="[^"]*"/, `typeface="${typeface}"`)
            : latinTag;
        const eaTag = existingEa
          ? needsClean
            ? existingEa.replace(/typeface="[^"]*"/, `typeface="${eaTypeface}"`)
            : existingEa
          : `<a:ea typeface="${eaTypeface}"/>`;
        const csTag = existingCs
          ? needsClean
            ? existingCs.replace(/typeface="[^"]*"/, `typeface="${typeface}"`)
            : existingCs
          : `<a:cs typeface="${typeface}"/>`;
        return `${cleanLatin}${eaTag}${csTag}`;
      },
    );

    xml = xml.replace(
      /<a:ea typeface="([^"]+)"([^>]*?)\/>/g,
      (full, rawFace: string, extraAttrs: string) => {
        const trimmed = rawFace.trim();
        if (WEB_CALLIGRAPHY_FONT_RE.test(trimmed)) {
          const pfAttr = /pitchFamily=/.test(extraAttrs) ? '' : ' pitchFamily="18"';
          const csAttr = /charset=/.test(extraAttrs) ? '' : ' charset="-122"';
          return `<a:ea typeface="KaiTi"${extraAttrs}${pfAttr}${csAttr}/>`;
        }
        if (!LATIN_ONLY_FONT_RE.test(trimmed)) return full;
        const isSerifFace = SERIF_FONT_HINT_RE.test(rawFace);
        const targetEa = isSerifFace ? 'Noto Serif SC' : safeCjkFont;
        const pfAttr = /pitchFamily=/.test(extraAttrs) ? '' : ` pitchFamily="${isSerifFace ? 18 : 34}"`;
        const csAttr = /charset=/.test(extraAttrs) ? '' : ' charset="-122"';
        return `<a:ea typeface="${targetEa}"${extraAttrs}${pfAttr}${csAttr}/>`;
      },
    );

    zip.file(xmlPath, xml);
  }

  // L) Deduplicate identical ppt/media/* blobs across slides
  if (options.deduplicateMedia !== false) {
    await deduplicateZipMedia(zip);
  }

  const out = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  return Buffer.from(out);
}
