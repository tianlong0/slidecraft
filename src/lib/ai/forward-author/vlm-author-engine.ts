import type { AiProviderConfig } from '@/lib/ai/config';
import {
  isBoxContainedInNativeTables,
  isStandaloneKpiNumeralText,
  normalizeSemanticTextRole,
  type PhotoEdgeFade,
  type PlannedForegroundAsset,
  type PlannedNativeContainer,
  type PlannedTextBinding,
  type PlannedTextMergeGroup,
  type VisualSlidePlan,
} from '@/lib/ai/visual-planner';
import {
  measureOutlinedTextStyleViaPython,
  measureVlmRoisViaPython,
  type MeasuredVlmRoi,
  type RawOcrTextBox,
  type RawSlidePerceptionResult,
  type VlmRoiMeasureRequest,
  type VlmRoiMeasureResult,
  type VlmRoiSpec,
} from '@/lib/python/bridge';
import {
  resolveTableColumnWidthsPct,
  type DesignSystem,
  type ElementBleedMode,
  type ElementShadow,
  type FreeformElement,
  type GradientStop,
  type RichTextParagraph,
  type RichTextRun,
  type SlideSpec,
} from '@/lib/schema/slide-spec';
import {
  clamp,
  hexLuma,
  hexRgbDist,
  isCardShape,
  isEdgeSplitOrFullBleedPhoto,
  isRasterDataUrl,
  isScrimShape,
  rectsIou2d,
  resolveElementBleedMode,
  resolveImageLayoutRole,
} from './layout-contract';
import {
  generateNativeSvgAssetsBatch,
  type BatchSvgGeneratorOverride,
  type SvgAssetRequest,
} from './vlm-svg-generator';

const FONT_STACK_SANS = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';
const FONT_STACK_SERIF = '"Noto Serif SC", "Songti SC", "STSong", "SimSun", serif';
const FONT_STACK_CALLIGRAPHY = '"KaiTi", "STKaiti", "FangSong", serif';
const FONT_STACK_MONO = '"JetBrains Mono", "Consolas", monospace';

function normalizeHex6(raw?: string): string | null {
  if (!raw) return null;
  const clean = raw.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toUpperCase();
  }
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  return `#${clean.toUpperCase()}`;
}

function hexToHsv(hex: string): { h: number; s: number; v: number } {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const s = max === 0 ? 0 : d / max;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
    if (h < 0) h += 360;
  }
  return { h, s, v: max };
}

/**
 * VLM Color Hue Sovereignty Arbiter (A1):
 * - VLM owns semantic hue; Python eyedropper only pixel-refines same-hue accuracy.
 * - Both low-sat neutral (S <= 0.14 && |ΔV| <= 0.22), both achromatic dark/light same-polarity
 *   neutrals (e.g. generic Tailwind slate #475569/#334155 vs crisp measured charcoal ink), OR both
 *   chromatic same-hue (S >= 0.16 && circular ΔH <= 32° && |ΔV| <= 0.25) -> adopt Python's measured hex.
 * - Any hue conflict, JPEG bleaching (e.g. VLM warm gold #FFD699 vs Python #FFF7EF),
 *   or luminance inversion -> unconditionally trust VLM `vlmHex`.
 */
export function resolveVlmArbitratedColor(
  vlmHex?: string,
  measuredHex?: string,
  fallbackHex = '#181A1F',
  options?: { allowDarkerSameHueHairline?: boolean },
): string {
  const normVlm = normalizeHex6(vlmHex);
  const normMeasured = normalizeHex6(measuredHex);
  if (normVlm && !normMeasured) return normVlm;
  if (!normVlm && normMeasured) return normMeasured;
  if (!normVlm && !normMeasured) return normalizeHex6(fallbackHex) || '#181A1F';

  const v = hexToHsv(normVlm!);
  const m = hexToHsv(normMeasured!);
  const dV = Math.abs(v.v - m.v);
  const rawDH = Math.abs(v.h - m.h);
  const dH = Math.min(rawDH, 360 - rawDH);

  const rgbNeutralMetrics = (hex: string) => {
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const chroma = max - min;
    const l = (max + min) * 0.5;
    const hslS = chroma === 0 ? 0 : chroma / (1 - Math.abs(2 * l - 1));
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    return { chroma, hslS, luma };
  };
  const vm = rgbNeutralMetrics(normVlm!);
  const mm = rgbNeutralMetrics(normMeasured!);

  const bothNeutral = v.s <= 0.14 && m.s <= 0.14 && dV <= 0.22;
  // Achromatic same-polarity guard: prefer OCR's measured charcoal/off-white ink over generic
  // Tailwind slate guesses (#475569/#334155/#64748B/#1E293B) when BOTH colors are low-chroma neutrals
  // of the same dark or light polarity, while keeping VLM hue sovereignty on chromatic accents & overrides.
  const isAchromaticDark = (hsv: { s: number }, met: { chroma: number; hslS: number; luma: number }) =>
    met.luma <= 0.48 && met.chroma <= 0.16 && (hsv.s <= 0.25 || met.hslS <= 0.255 || met.chroma <= 0.12);
  const isAchromaticLight = (hsv: { s: number }, met: { chroma: number; hslS: number; luma: number }) =>
    met.luma >= 0.65 && hsv.s <= 0.14 && met.chroma <= 0.12;
  const bothAchromaticSamePolarity =
    ((isAchromaticDark(v, vm) && isAchromaticDark(m, mm)) ||
      (isAchromaticLight(v, vm) && isAchromaticLight(m, mm))) &&
    Math.abs(vm.luma - mm.luma) <= 0.35;

  // In the perceptually compressed red-orange-gold HSV band (0..55°), a 25° hue shift turns warm gold (37°)
  // into red-bled salmon/pink (12°). Enforce a tighter 18° hue ceiling there while keeping 32° elsewhere.
  // Also cap saturation divergence (|ΔS| <= 0.42) so a neon/oversaturated pixel never hijacks a soft pastel VLM color!
  const maxHueDiff = v.h <= 55 || m.h <= 55 ? 18 : 32;
  const bothChromaticSameHue =
    v.s >= 0.16 &&
    m.s >= 0.16 &&
    vm.chroma >= 0.08 &&
    mm.chroma >= 0.08 &&
    dH <= maxHueDiff &&
    dV <= 0.25 &&
    Math.abs(v.s - m.s) <= 0.42;
  const bothBorderlineMutedSameHue =
    v.s > 0.12 &&
    v.s < 0.18 &&
    m.s > 0.12 &&
    m.s < 0.18 &&
    Math.abs(v.s - m.s) <= 0.04 &&
    dH <= Math.min(28, maxHueDiff) &&
    dV <= 0.18;

  const hairlineDarkerSameHue = Boolean(
    options?.allowDarkerSameHueHairline &&
      m.v < v.v &&
      dV <= 0.55 &&
      Math.abs(v.s - m.s) <= 0.42 &&
      ((v.s >= 0.08 && m.s >= 0.08 && dH <= maxHueDiff) || (v.s <= 0.16 && m.s <= 0.16)),
  );

  if (
    bothNeutral ||
    bothAchromaticSamePolarity ||
    bothChromaticSameHue ||
    bothBorderlineMutedSameHue ||
    hairlineDarkerSameHue
  ) {
    return normMeasured!;
  }
  return normVlm!;
}

/**
 * OCR-Anchored `fontSizePx` Sanity Arbiter:
 * Guards against fast-VLM PowerPoint `pt`-scale shrinkage (e.g. guessing 40/22/14pt on 53/32/20px OCR).
 * When Stage-0 OCR produced a sane pixel font height (`ocrFs >= 9` and `ocrFs <= (ocrBoxH / lineCount) * 1.25`),
 * reject `vlmFontSizePx` outside `[ocrFs * 0.90, ocrFs * 1.25]` unless the binding drastically rewrote the copy.
 * Returns `undefined` when rejected so the caller preserves OCR's pixel-measured size.
 */
export function resolveOcrAnchoredFontSizePx(params: {
  vlmFontSizePx?: number;
  ocrFontSizePx?: number;
  ocrBoxH?: number;
  lineCount?: number;
  origText?: string;
  boundText?: string;
}): number | undefined {
  const { vlmFontSizePx, ocrFontSizePx, ocrBoxH, lineCount = 1, origText, boundText } = params;
  if (typeof vlmFontSizePx !== 'number' || !Number.isFinite(vlmFontSizePx)) return undefined;
  const cand = clamp(Math.round(vlmFontSizePx), 10, 220);
  const lc = Math.max(1, lineCount);
  const hasSaneOcr =
    typeof ocrFontSizePx === 'number' &&
    Number.isFinite(ocrFontSizePx) &&
    ocrFontSizePx >= 9 &&
    (typeof ocrBoxH !== 'number' || !Number.isFinite(ocrBoxH) || ocrBoxH <= 0 || ocrFontSizePx <= (ocrBoxH / lc) * 1.25);
  if (!hasSaneOcr) {
    return cand;
  }

  // Allow VLM font-size adaptation when the binding genuinely rewrites drastically more/fewer lines or copy length
  const compactLen = (s?: string): number =>
    (s || '')
      .replace(/[\s·•・—\-–―─━:：,，、;；.。!！?？"'“”‘’()（）【】[\]「」『』《》|｜/／]+/g, '')
      .length;
  const origLen = compactLen(origText);
  const boundLen = compactLen(boundText);
  const hasDrasticLengthChange =
    origLen >= 4 && boundLen >= 4 && (boundLen / origLen >= 1.65 || boundLen / origLen <= 0.45);
  const explicitBoundLines =
    boundText && boundText.includes('\n')
      ? boundText
          .replace(/\r\n/g, '\n')
          .split('\n')
          .filter((l) => l.trim().length > 0).length
      : 0;
  const hasDrasticLineCountChange =
    explicitBoundLines >= 2 && (explicitBoundLines >= lc * 1.75 || explicitBoundLines <= lc * 0.5);
  if (hasDrasticLengthChange || hasDrasticLineCountChange) {
    return cand;
  }

  const minAllowed = ocrFontSizePx! * 0.9;
  const maxAllowed = ocrFontSizePx! * 1.25;
  if (cand < minAllowed || cand > maxAllowed) {
    return undefined;
  }
  return cand;
}

export { isBoxContainedInNativeTables };

const TABLE_WIDE_CHAR_RE = /[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f\u3300-\u33ff]/;

function tableCellCharUnit(ch: string): number {
  return TABLE_WIDE_CHAR_RE.test(ch) ? 1.02 : 0.58;
}

function measureTableCellUnits(s: string): number {
  let units = 0;
  for (const ch of s) {
    units += tableCellCharUnit(ch);
  }
  return units;
}

function hasSingleCjkOrphanWrap(s: string, fs: number, maxW: number): boolean {
  if (s.length < 2 || s.includes('\n')) return false;
  const lines: string[] = [];
  let cur = '';
  let curW = 0;
  for (const ch of s) {
    const cw = tableCellCharUnit(ch) * fs;
    if (cur.length > 0 && curW + cw > maxW) {
      lines.push(cur);
      cur = ch;
      curW = cw;
    } else {
      cur += ch;
      curW += cw;
    }
  }
  if (cur.length > 0) lines.push(cur);
  if (lines.length < 2) return false;
  const last = lines[lines.length - 1].trim();
  return last.length === 1 && TABLE_WIDE_CHAR_RE.test(last);
}

/**
 * Fits native table body `fontSizePx` using exact per-column inner widths from `resolveTableColumnWidthsPct`:
 *  - Prevents vertical row-height overflow down to floor `12px` (accounting for header `fsHdr = min(28, fs + 2)`).
 *  - Prevents ugly 1-char CJK orphan wraps down to floor `14px`: short `<= 6`-CJK-equiv headers must fit on 1 line
 *    at `fsHdr = fs + 2`, short `<= 6`-CJK-equiv body/col-0 cells must fit on 1 line, and `<= 7`-char body cells
 *    must not break into a 1-char CJK orphan tail in either PPTX or HTML inner cell widths.
 */
export function fitNativeTableFontSizePx(params: {
  initialFontSizePx: number;
  tableWidthPx: number;
  tableHeightPx: number;
  headers: string[];
  rows: string[][];
  colWidthsPct: number[];
  noHeaderRow?: boolean;
  cellPaddingPx?: number;
}): number {
  const {
    initialFontSizePx,
    tableWidthPx,
    tableHeightPx,
    headers,
    rows,
    colWidthsPct,
    noHeaderRow = false,
    cellPaddingPx,
  } = params;
  const colCount = Math.max(
    1,
    colWidthsPct.length,
    headers.length,
    ...rows.map((r) => r.length),
  );
  const totalRows = noHeaderRow ? rows.length : 1 + rows.length;
  const estRowH = tableHeightPx / Math.max(2, totalRows);
  const avgColW = tableWidthPx / colCount;
  const htmlPadH =
    cellPaddingPx !== undefined
      ? cellPaddingPx
      : Math.max(8, Math.min(18, Math.round(avgColW * 0.045)));
  const htmlPadV =
    cellPaddingPx !== undefined
      ? cellPaddingPx
      : Math.max(4, Math.min(12, Math.round(estRowH * 0.14)));
  const availH = Math.max(16, estRowH - Math.max(18, htmlPadV * 2));
  const horizPadPx = cellPaddingPx !== undefined ? cellPaddingPx * 2 : Math.max(24, htmlPadH * 2 + 2);
  const htmlInnerPadPx = cellPaddingPx !== undefined ? cellPaddingPx * 2 + 2 : htmlPadH * 2 + 2;

  const cellEntries: Array<{ txt: string; ci: number; isHeader: boolean }> = [
    ...(noHeaderRow ? [] : headers.map((h, ci) => ({ txt: String(h ?? '').trim(), ci, isHeader: true }))),
    ...rows.flatMap((r) => r.map((c, ci) => ({ txt: String(c ?? '').trim(), ci, isHeader: false }))),
  ];

  let fs = clamp(Math.round(initialFontSizePx), 10, 34);
  while (fs > 12) {
    const fsHdr = Math.min(28, fs + 2);
    let needsShrink = false;
    for (const { txt, ci, isHeader } of cellEntries) {
      if (!txt) continue;
      const thisColW = (tableWidthPx * (colWidthsPct[ci] ?? 100 / colCount)) / 100;
      const availW = Math.max(48, thisColW - horizPadPx);
      const htmlAvailW = Math.max(48, thisColW - htmlInnerPadPx);
      const units = measureTableCellUnits(txt);
      const cellFs = isHeader ? fsHdr : fs;
      const lines = Math.max(1, Math.ceil((units * cellFs) / availW));
      if (lines * cellFs * 1.38 > availH) {
        needsShrink = true;
        break;
      }
      if (fs > 14 && !txt.includes('\n')) {
        if (isHeader && units <= 6.2 && units * fsHdr > availW) {
          needsShrink = true;
          break;
        }
        if (!isHeader) {
          if (units <= 6.2 && units * fs > availW) {
            needsShrink = true;
            break;
          }
          if (
            txt.length <= 7 &&
            (hasSingleCjkOrphanWrap(txt, fs, availW) || hasSingleCjkOrphanWrap(txt, fs, htmlAvailW))
          ) {
            needsShrink = true;
            break;
          }
        }
      }
    }
    if (!needsShrink) break;
    fs--;
  }
  return fs;
}

function estLineVisualW(line: string, fs: number): number {
  let units = 0;
  for (const ch of line) {
    if (/[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f\u2018-\u201f\u2014\u2026]/.test(ch)) units += 1.04;
    else if (/[A-Z]/.test(ch)) units += 0.68;
    else if (/[a-z0-9]/.test(ch)) units += 0.56;
    else units += 0.44;
  }
  return units * fs;
}

function medianNumber(vals: number[]): number {
  const sorted = [...vals].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function maxPairwiseHexDist(hexes: string[]): number {
  let maxD = 0;
  for (let i = 0; i < hexes.length; i++) {
    for (let j = i + 1; j < hexes.length; j++) {
      const d = hexRgbDist(hexes[i], hexes[j]);
      if (d > maxD) maxD = d;
    }
  }
  return maxD;
}

function canUnifySameFamilySiblingHexes(
  hexes: string[],
  maxRgbDist = 22,
  maxHueDeg = 12,
  sameHueChromaticMaxRgbDist = 28,
  minChromaticSat = 0.45,
): boolean {
  const maxDist = maxPairwiseHexDist(hexes);
  if (maxDist > Math.max(maxRgbDist, sameHueChromaticMaxRgbDist)) return false;
  const hsvs = hexes
    .map((h) => normalizeHex6(h))
    .filter((n): n is string => Boolean(n))
    .map((n) => hexToHsv(n));
  let maxHueDelta = 0;
  let minSat = 1;
  let maxSat = 0;
  for (let i = 0; i < hsvs.length; i++) {
    if (hsvs[i].s < minSat) minSat = hsvs[i].s;
    if (hsvs[i].s > maxSat) maxSat = hsvs[i].s;
    for (let j = i + 1; j < hsvs.length; j++) {
      if (hsvs[i].s >= 0.12 && hsvs[j].s >= 0.12) {
        const rawDiff = Math.abs(hsvs[i].h - hsvs[j].h);
        const hueDelta = Math.min(rawDiff, 360 - rawDiff);
        if (hueDelta > maxHueDelta) maxHueDelta = hueDelta;
      }
    }
  }
  if (maxHueDelta > maxHueDeg) return false;
  if (maxSat >= 0.18 && minSat < 0.06) return false;
  if (maxDist <= maxRgbDist) return true;
  return (
    minSat >= minChromaticSat &&
    maxHueDelta <= 6 &&
    maxSat - minSat <= 0.12 &&
    maxDist <= sameHueChromaticMaxRgbDist
  );
}

function medoidHex(hexes: string[]): string {
  if (hexes.length <= 1) return hexes[0] || '#181A1F';
  const freq = new Map<string, number>();
  for (const h of hexes) freq.set(h, (freq.get(h) || 0) + 1);
  let best = hexes[0];
  let bestScore = Infinity;
  let bestFreq = -1;
  for (const cand of hexes) {
    let totalDist = 0;
    for (const other of hexes) totalDist += hexRgbDist(cand, other);
    const f = freq.get(cand) || 1;
    if (totalDist < bestScore - 1e-6 || (Math.abs(totalDist - bestScore) <= 1e-6 && f > bestFreq)) {
      bestScore = totalDist;
      bestFreq = f;
      best = cand;
    }
  }
  return best;
}

function modeNumber(vals: number[]): number {
  const counts = new Map<number, number>();
  for (const v of vals) counts.set(v, (counts.get(v) || 0) + 1);
  let best = vals[0];
  let bestC = -1;
  for (const [val, cnt] of counts.entries()) {
    if (cnt > bestC) {
      bestC = cnt;
      best = val;
    }
  }
  return best;
}

function inferContainerSemanticKind(el: FreeformElement, kindMap?: Map<string, string>): string {
  const explicit = kindMap?.get(el.id);
  if (explicit) return explicit;
  const m = el.id.match(/^vlm_cont_([a-z-]+)_/i);
  if (m) return m[1].toLowerCase();
  return el.shapeKind || 'shape';
}

export interface HarmonizeSiblingsOptions {
  containerStyleGroupByElId?: Map<string, string>;
  textStyleGroupByElId?: Map<string, string>;
  containerKindByElId?: Map<string, string>;
  cornerRadiiByElId?: Map<string, [number, number, number, number]>;
  explicitChildParentContainerMap?: Map<string, string>;
  explicitLabelContainerMap?: Map<string, string>;
  containerApproxBoxByElId?: Map<string, { x: number; y: number; w: number; h: number }>;
  /** When true (VLM-First authoritative assembly), harmonize ONLY explicit VLM `styleGroup` / `siblingGroups` — zero unsolicited auto-clustering! */
  explicitOnly?: boolean;
}

/**
 * Same-Slide Sibling Component Harmonizer (A3):
 * Runs after all containers & texts are assembled and BEFORE `assignContainerAndCardGroupIds`.
 *  1) Groups by explicit VLM `styleGroup` / `siblingGroups` (when `explicitOnly: true`, runs ONLY on explicit VLM groups!).
 *  2) Unifies container `shapeKind`, `radiusPx`, `borderWidthPx`, `h`, `y` (same-row only), circle diameter,
 *     same-family colors (`maxRGBDist <= 75`, preserving intentional multi-color categories like blue/red/green/gray),
 *     and aligns nested sub-headers/tabs symmetrically against equal-width sibling parent cards.
 *  3) Harmonizes peer-level text groups (`fontSizePx`, `fontWeight`, and same-family `colorHex`).
 */
export function harmonizeSameSlideSiblingComponents(
  elements: FreeformElement[],
  opts: HarmonizeSiblingsOptions = {},
): FreeformElement[] {
  const {
    containerStyleGroupByElId,
    textStyleGroupByElId,
    containerKindByElId,
    cornerRadiiByElId,
    explicitChildParentContainerMap,
    explicitLabelContainerMap,
    containerApproxBoxByElId,
    explicitOnly = false,
  } = opts;

  const elById = new Map<string, FreeformElement>(elements.map((e) => [e.id, e]));
  const shapeCandidates = elements.filter(
    (e) =>
      e.kind === 'shape' &&
      !e.id.startsWith('bp_frame_') &&
      !e.id.startsWith('scrim_') &&
      !e.id.startsWith('bp_offline_') &&
      !(e.w >= 900 && e.h >= 500),
  );

  interface SiblingGroup {
    members: FreeformElement[];
    isExplicit: boolean;
  }

  const containerGroups: SiblingGroup[] = [];
  const groupedShapeIds = new Set<string>();

  // 1a) Explicit VLM `styleGroup` container groups
  if (containerStyleGroupByElId && containerStyleGroupByElId.size > 0) {
    const byTag = new Map<string, FreeformElement[]>();
    for (const el of shapeCandidates) {
      const rawTag = containerStyleGroupByElId.get(el.id)?.trim().toLowerCase();
      if (!rawTag) continue;
      const arr = byTag.get(rawTag) || [];
      arr.push(el);
      byTag.set(rawTag, arr);
    }
    for (const members of byTag.values()) {
      if (members.length >= 2) {
        containerGroups.push({ members, isExplicit: true });
        for (const m of members) groupedShapeIds.add(m.id);
      }
    }
  }

  const isSmallBadgePill = (e: FreeformElement): boolean => {
    const sem = inferContainerSemanticKind(e, containerKindByElId);
    return (
      e.w >= 24 &&
      e.w <= 120 &&
      e.h >= 20 &&
      e.h <= 64 &&
      (e.shapeKind === 'pill' ||
        sem === 'pill' ||
        sem === 'tab-block' ||
        e.id.startsWith('vlm_cont_pill_'))
    );
  };

  // 1a-badge) Even when `explicitOnly: true`, group ungrouped small badge pills (`w <= 120, h <= 64`)
  // sitting in a shared row/col/2D grid with matching fill family & height so `01/02/03/04` badges stay crisp & identical!
  {
    const ungroupedBadges = shapeCandidates
      .filter((e) => !groupedShapeIds.has(e.id) && isSmallBadgePill(e))
      .sort((a, b) => a.y - b.y || a.x - b.x);
    const usedBadge = new Set<string>();
    for (let i = 0; i < ungroupedBadges.length; i++) {
      const seed = ungroupedBadges[i];
      if (usedBadge.has(seed.id)) continue;
      const seedSem = inferContainerSemanticKind(seed, containerKindByElId);
      const cluster = [seed];
      let added = true;
      while (added) {
        added = false;
        for (const cand of ungroupedBadges) {
          if (usedBadge.has(cand.id) || cluster.includes(cand)) continue;
          if (inferContainerSemanticKind(cand, containerKindByElId) !== seedSem) continue;
          const hRatio = Math.min(seed.h, cand.h) / Math.max(1, Math.max(seed.h, cand.h));
          if (hRatio < 0.78) continue;
          const colors = [seed.fillHex, cand.fillHex].filter((c): c is string => Boolean(c));
          if (colors.length === 2 && hexRgbDist(colors[0], colors[1]) > 75) continue;
          const alignedToPeer = cluster.some(
            (m) =>
              Math.abs(m.y - cand.y) <= 22 ||
              Math.abs(m.x - cand.x) <= 22,
          );
          if (!alignedToPeer) continue;
          if (cluster.some((m) => rectsIou2d(m, cand) > 0.15)) continue;
          cluster.push(cand);
          added = true;
        }
      }
      if (cluster.length >= 2) {
        containerGroups.push({ members: cluster, isExplicit: false });
        for (const m of cluster) {
          usedBadge.add(m.id);
          groupedShapeIds.add(m.id);
        }
      }
    }
  }

  // 1b) Deterministic same-row/same-col sibling fallback (disabled when `explicitOnly: true` to preserve subtle intentional VLM hierarchy!)
  if (!explicitOnly) {
    const ungroupedByKind = new Map<string, FreeformElement[]>();
    for (const el of shapeCandidates) {
      if (groupedShapeIds.has(el.id)) continue;
      const k = inferContainerSemanticKind(el, containerKindByElId);
      const arr = ungroupedByKind.get(k) || [];
      arr.push(el);
      ungroupedByKind.set(k, arr);
    }
    const shapesSignificantlyOverlap = (a: FreeformElement, b: FreeformElement): boolean => {
      if (rectsIou2d(a, b) > 0.15) return true;
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      const minArea = Math.max(1, Math.min(a.w * a.h, b.w * b.h));
      return (ix * iy) / minArea > 0.25;
    };

    for (const list of ungroupedByKind.values()) {
      const remaining = [...list].sort((a, b) => a.y - b.y || a.x - b.x);
      const usedLocal = new Set<string>();
      for (let i = 0; i < remaining.length; i++) {
        const seed = remaining[i];
        if (usedLocal.has(seed.id)) continue;
        const cluster = [seed];
        for (let j = i + 1; j < remaining.length; j++) {
          const cand = remaining[j];
          if (usedLocal.has(cand.id)) continue;
          // Never auto-merge overlapping stacked compound shapes (e.g. main pill + accent back-cap crescent)
          if (cluster.some((member) => shapesSignificantlyOverlap(member, cand))) continue;
          const hRatio = Math.min(seed.h, cand.h) / Math.max(1, Math.max(seed.h, cand.h));
          const wRatio = Math.min(seed.w, cand.w) / Math.max(1, Math.max(seed.w, cand.w));
          if (Math.abs(seed.y - cand.y) <= 18 && hRatio >= 0.78 && wRatio >= 0.72) {
            cluster.push(cand);
          }
        }
        if (cluster.length >= 2) {
          containerGroups.push({ members: cluster, isExplicit: false });
          for (const m of cluster) {
            usedLocal.add(m.id);
            groupedShapeIds.add(m.id);
          }
        }
      }
    }
  }

  // Resolve host parent container for nested sub-headers / side tabs
  const resolveHostParent = (el: FreeformElement): FreeformElement | undefined => {
    const explicitPid = explicitChildParentContainerMap?.get(el.id);
    if (explicitPid && elById.has(explicitPid)) {
      return elById.get(explicitPid);
    }
    const cx = el.x + el.w * 0.5;
    const cy = el.y + el.h * 0.5;
    let best: FreeformElement | undefined;
    let bestArea = Infinity;
    for (const cand of shapeCandidates) {
      if (cand.id === el.id) continue;
      if (cand.w * cand.h < el.w * el.h * 1.35) continue;
      if ((cand.zIndex ?? 0) > (el.zIndex ?? 0)) continue;
      if (cx >= cand.x - 2 && cx <= cand.x + cand.w + 2 && cy >= cand.y - 4 && cy <= cand.y + cand.h + 2) {
        const area = cand.w * cand.h;
        if (area < bestArea) {
          bestArea = area;
          best = cand;
        }
      }
    }
    return best;
  };

  // Process outer/parent container groups BEFORE nested child groups
  containerGroups.sort((a, b) => {
    const aChildFrac = a.members.filter((m) => Boolean(resolveHostParent(m))).length / a.members.length;
    const bChildFrac = b.members.filter((m) => Boolean(resolveHostParent(m))).length / b.members.length;
    if (aChildFrac !== bChildFrac) return aChildFrac - bChildFrac;
    const aArea = a.members.reduce((s, m) => s + m.w * m.h, 0) / a.members.length;
    const bArea = b.members.reduce((s, m) => s + m.w * m.h, 0) / b.members.length;
    return bArea - aArea;
  });

  // Helper: enforce a clean minimum horizontal gutter (`>= 14px`, target `16px`) between two flush sibling
  // 2-column cards (`gap in [-4..2]`, same row, similar size & same-family color) by symmetrically equalizing
  // their widths over `[left.x .. right.x + right.w]` while keeping enclosed texts & child badges safe inside!
  const separatedFlushPairKeys = new Set<string>();
  const separateFlushTwoColCardPair = (
    left: FreeformElement,
    right: FreeformElement,
    allowDistinctFill: boolean,
  ): boolean => {
    const pairKey = `${left.id}::${right.id}`;
    if (separatedFlushPairKeys.has(pairKey)) return false;
    const leftSem = inferContainerSemanticKind(left, containerKindByElId);
    const rightSem = inferContainerSemanticKind(right, containerKindByElId);
    if (leftSem !== 'card' || rightSem !== 'card') return false;
    if (
      (left.bleedMode && left.bleedMode !== 'none') ||
      (right.bleedMode && right.bleedMode !== 'none')
    ) {
      return false;
    }
    if (left.w < 160 || right.w < 160 || left.h < 90 || right.h < 90) return false;
    if (Math.abs(left.y - right.y) > 22) return false;
    const hRatio = Math.max(left.h, right.h) / Math.max(1, Math.min(left.h, right.h));
    const wRatio = Math.max(left.w, right.w) / Math.max(1, Math.min(left.w, right.w));
    if (hRatio > 1.25 || wRatio > 1.25) return false;
    if (!allowDistinctFill && left.fillHex && right.fillHex && hexRgbDist(left.fillHex, right.fillHex) > 75) {
      return false;
    }
    const gap = right.x - (left.x + left.w);
    if (gap < -4 || gap > 2) return false;

    const spanLeft = left.x;
    const spanRight = right.x + right.w;
    const totalSpan = spanRight - spanLeft;
    const minGutter = 16;
    if (totalSpan < 300) return false;
    const targetLeftW = Math.floor((totalSpan - minGutter) / 2);
    const targetRightX = spanLeft + targetLeftW + minGutter;
    const targetRightW = spanRight - targetRightX;
    if (targetLeftW < 140 || targetRightW < 140) return false;

    const oldLeft = { x: left.x, y: left.y, w: left.w, h: left.h };
    const oldRight = { x: right.x, y: right.y, w: right.w, h: right.h };

    // Ensure trimming `left` does not cut through a single-line heading/badge anchored inside `left`
    const leftHardRightLimit = elements
      .filter((el) => {
        if (el === left || el === right) return false;
        if (el.kind === 'shape' && el.w <= 120 && el.h <= 64) {
          const cx = el.x + el.w * 0.5;
          const cy = el.y + el.h * 0.5;
          return cx >= oldLeft.x - 4 && cx <= oldLeft.x + oldLeft.w + 4 && cy >= oldLeft.y - 4 && cy <= oldLeft.y + oldLeft.h + 4;
        }
        return false;
      })
      .reduce((acc, el) => Math.max(acc, el.x + el.w + 8), spanLeft + 140);
    if (spanLeft + targetLeftW < leftHardRightLimit) return false;

    left.w = targetLeftW;
    right.x = targetRightX;
    right.w = targetRightW;
    if (left.shapeKind === 'svgPath' && cornerRadiiByElId?.has(left.id)) {
      left.svgPath = buildAsymmetricRoundedRectSvgPath(left.w, left.h, cornerRadiiByElId.get(left.id)!);
    }
    if (right.shapeKind === 'svgPath' && cornerRadiiByElId?.has(right.id)) {
      right.svgPath = buildAsymmetricRoundedRectSvgPath(right.w, right.h, cornerRadiiByElId.get(right.id)!);
    }

    // Keep enclosed texts safely inside both adjusted cards
    const clampCardTexts = (
      card: FreeformElement,
      oldBox: { x: number; y: number; w: number; h: number },
    ) => {
      for (const t of elements) {
        if (t.kind !== 'text' || t.verticalText) continue;
        const boundCid = explicitLabelContainerMap?.get(t.id);
        if (boundCid && boundCid !== card.id) continue;
        const tCx = t.x + t.w * 0.5;
        const tCy = t.y + t.h * 0.5;
        const insideOld =
          boundCid === card.id ||
          (tCx >= oldBox.x - 2 &&
            tCx <= oldBox.x + oldBox.w + 2 &&
            tCy >= oldBox.y - 2 &&
            tCy <= oldBox.y + oldBox.h + 2 &&
            t.w <= oldBox.w + 12);
        if (!insideOld) continue;
        if (t.x < card.x + 6) {
          t.x = card.x + 6;
          if (t.x + t.w > card.x + card.w - 6) {
            t.w = Math.max(48, card.x + card.w - 6 - t.x);
          }
        }
        const maxSafeRight = card.x + card.w - 8;
        if (t.x + t.w > maxSafeRight) {
          const nextW = Math.max(48, Math.round(maxSafeRight - t.x));
          if (nextW < t.w) {
            t.w = nextW;
          }
        }
      }
    };
    clampCardTexts(left, oldLeft);
    clampCardTexts(right, oldRight);

    // Keep left-anchored nested child badges in `right` aligned when `right.x` shifts slightly
    const rightDx = right.x - oldRight.x;
    if (rightDx !== 0) {
      for (const ch of elements) {
        if (ch.kind !== 'shape' || ch === left || ch === right) continue;
        const isChildOfRight =
          explicitChildParentContainerMap?.get(ch.id) === right.id ||
          (isSmallBadgePill(ch) &&
            ch.x >= oldRight.x - 8 &&
            ch.x <= oldRight.x + 16 &&
            ch.y >= oldRight.y - 6 &&
            ch.y + ch.h <= oldRight.y + oldRight.h + 6);
        if (!isChildOfRight) continue;
        ch.x = clamp(Math.round(ch.x + rightDx), 0, 1280 - ch.w);
      }
    }

    separatedFlushPairKeys.add(pairKey);
    return true;
  };

  // Pre-pass for untagged flush 2-column sibling cards (runs before child badge alignment so badges inherit clean card bounds)
  {
    const cardShapesAll = shapeCandidates
      .filter((e) => inferContainerSemanticKind(e, containerKindByElId) === 'card' && e.w >= 160 && e.h >= 90)
      .sort((a, b) => a.y - b.y || a.x - b.x);
    const rowBuckets: FreeformElement[][] = [];
    for (const card of cardShapesAll) {
      const bucket = rowBuckets.find((row) => Math.abs(row[0].y - card.y) <= 22);
      if (bucket) bucket.push(card);
      else rowBuckets.push([card]);
    }
    for (const row of rowBuckets) {
      if (row.length !== 2) continue;
      row.sort((a, b) => a.x - b.x);
      const sameExplicitGroup = Boolean(
        containerStyleGroupByElId?.get(row[0].id) &&
          containerStyleGroupByElId.get(row[0].id) === containerStyleGroupByElId.get(row[1].id),
      );
      separateFlushTwoColCardPair(row[0], row[1], sameExplicitGroup);
    }
  }

  // 2) Harmonize each container group
  for (const { members, isExplicit } of containerGroups) {
    const oldBoxes = new Map(members.map((e) => [e.id, { x: e.x, y: e.y, w: e.w, h: e.h }]));
    const ys = members.map((e) => e.y);
    const xs = members.map((e) => e.x);
    const hs = members.map((e) => e.h);
    const ws = members.map((e) => e.w);
    const isSameRow = Math.max(...ys) - Math.min(...ys) <= 22;
    const isSameCol = Math.max(...xs) - Math.min(...xs) <= 22;
    const isSmallBadgeGroup = members.every(isSmallBadgePill);

    // 2a) shapeKind, radiusPx & asymmetric svgPath unification for box-like sibling containers
    // Handles mixed rect / roundRect / svgPath groups (e.g. Minecraft S4 3 cards where 1 card got noisy svgPath,
    // or China Dream S4 4 header strips where 3 are top-rounded svgPath and 1 degraded to rect!)
    if (
      members.every(
        (e) => e.shapeKind === 'rect' || e.shapeKind === 'roundRect' || e.shapeKind === 'svgPath',
      )
    ) {
      const svgPathMembers = members.filter((e) => e.shapeKind === 'svgPath' && Boolean(e.svgPath));
      const svgRadiiList = svgPathMembers
        .map((e) => cornerRadiiByElId?.get(e.id))
        .filter((r): r is [number, number, number, number] => Boolean(r && r.length === 4));

      if (svgPathMembers.length > members.length / 2 && svgRadiiList.length > 0) {
        const medRadii: [number, number, number, number] = [
          Math.max(0, Math.round(medianNumber(svgRadiiList.map((r) => r[0])))),
          Math.max(0, Math.round(medianNumber(svgRadiiList.map((r) => r[1])))),
          Math.max(0, Math.round(medianNumber(svgRadiiList.map((r) => r[2])))),
          Math.max(0, Math.round(medianNumber(svgRadiiList.map((r) => r[3])))),
        ];
        for (const e of members) {
          e.shapeKind = 'svgPath';
          e.radiusPx = 0;
          e.svgPath = buildAsymmetricRoundedRectSvgPath(e.w, e.h, medRadii);
          cornerRadiiByElId?.set(e.id, medRadii);
        }
      } else {
        const roundedRadii: number[] = [];
        let roundedCount = 0;
        let sharpCount = 0;
        for (const e of members) {
          if (e.shapeKind === 'roundRect' && (e.radiusPx ?? 0) > 0) {
            roundedCount++;
            roundedRadii.push(e.radiusPx || 8);
          } else if (e.shapeKind === 'svgPath') {
            const cr = cornerRadiiByElId?.get(e.id);
            const nonZero = cr ? cr.filter((v) => v >= 4) : [];
            if (nonZero.length > 0) {
              roundedCount++;
              roundedRadii.push(Math.round(medianNumber(nonZero)));
            } else {
              sharpCount++;
            }
          } else {
            sharpCount++;
          }
        }
        if (roundedCount > 0 && roundedCount >= sharpCount) {
          const medR = Math.max(2, Math.round(medianNumber(roundedRadii)));
          for (const e of members) {
            e.shapeKind = 'roundRect';
            e.radiusPx = medR;
            delete e.svgPath;
            cornerRadiiByElId?.delete(e.id);
          }
        } else if (sharpCount > roundedCount && (isExplicit || roundedRadii.every((r) => r <= 6))) {
          for (const e of members) {
            e.shapeKind = 'rect';
            e.radiusPx = 0;
            delete e.svgPath;
            cornerRadiiByElId?.delete(e.id);
          }
        }
      }
    }

    // 2b) borderWidthPx unification
    const bordered = members.filter((e) => (e.borderWidthPx ?? 0) > 0 && Boolean(e.borderHex));
    if (bordered.length >= Math.ceil(members.length / 2)) {
      const medBw = Math.round(medianNumber(bordered.map((e) => e.borderWidthPx!)) * 2) / 2;
      for (const e of members) {
        if ((e.borderWidthPx ?? 0) > 0 || (isExplicit && Boolean(e.borderHex))) {
          e.borderWidthPx = medBw;
          if (e.borderAlpha === undefined) e.borderAlpha = 0.95;
        }
      }
    }

    // 2c) Geometry unification (circle diameter / uniform height / same-row top y / same-col x+w)
    const allCircles = members.every(
      (e) => e.shapeKind === 'ellipse' && Math.abs(e.w - e.h) <= Math.max(8, Math.max(e.w, e.h) * 0.15),
    );
    if (allCircles) {
      const medD = Math.max(12, Math.round(medianNumber(members.map((e) => (e.w + e.h) * 0.5))));
      for (const e of members) {
        const cx = e.x + e.w * 0.5;
        const cy = e.y + e.h * 0.5;
        e.w = medD;
        e.h = medD;
        e.x = clamp(Math.round(cx - medD * 0.5), 0, 1280 - medD);
        e.y = clamp(Math.round(cy - medD * 0.5), 0, 720 - medD);
      }
      if (isSameRow) {
        const medY = Math.round(medianNumber(members.map((e) => e.y)));
        for (const e of members) e.y = clamp(medY, 0, 720 - e.h);
      }
    } else {
      const minH = Math.min(...hs);
      const maxH = Math.max(...hs);
      if (maxH / Math.max(1, minH) <= 1.35) {
        const medH = Math.round(medianNumber(hs));
        for (const e of members) e.h = clamp(medH, 2, 720 - e.y);
      }

      const computeMinWidthForContainerTexts = (cont: FreeformElement): number => {
        let minLeft = Infinity;
        let maxRight = -Infinity;
        let maxSingleW = 0;
        for (const t of elements) {
          if (t.kind !== 'text' || t.verticalText) continue;
          const boundCid = explicitLabelContainerMap?.get(t.id);
          if (boundCid && boundCid !== cont.id) continue;
          const explicitBind = boundCid === cont.id;
          const sameGroup = Boolean(cont.groupId && t.groupId && cont.groupId === t.groupId);
          const ix1 = Math.max(t.x, cont.x);
          const iy1 = Math.max(t.y, cont.y);
          const ix2 = Math.min(t.x + t.w, cont.x + cont.w);
          const iy2 = Math.min(t.y + t.h, cont.y + cont.h);
          const tArea = Math.max(1, t.w * t.h);
          const ovFrac = ix2 > ix1 && iy2 > iy1 ? ((ix2 - ix1) * (iy2 - iy1)) / tArea : 0;
          const tCx = t.x + t.w * 0.5;
          const tCy = t.y + t.h * 0.5;
          const centerInside =
            tCx >= cont.x - 4 &&
            tCx <= cont.x + cont.w + 4 &&
            tCy >= cont.y - 4 &&
            tCy <= cont.y + cont.h + 4;
          if (!explicitBind && !sameGroup && !(ovFrac >= 0.45 && centerInside)) continue;
          minLeft = Math.min(minLeft, t.x);
          maxRight = Math.max(maxRight, t.x + t.w);
          maxSingleW = Math.max(maxSingleW, t.w);
        }
        if (!Number.isFinite(minLeft) || !Number.isFinite(maxRight)) return 0;
        return Math.max(maxSingleW, maxRight - minLeft) + 20;
      };

      if (isSmallBadgeGroup) {
        // Harmonize sibling pill/badge widths (`w <= 120, h <= 64`) to `max(sibling widths)` (clamped <= 120)
        // so grid/row badges like `01/02/03/04` look crisp and identical instead of squishing digits!
        const minW = Math.min(...ws);
        const maxW = Math.max(...ws);
        if (maxW / Math.max(1, minW) <= 1.85 && maxW - minW >= 2) {
          const targetBadgeW = clamp(Math.round(maxW), 28, 120);
          for (const e of members) {
            if (e.w >= targetBadgeW) continue;
            const hostParent = resolveHostParent(e);
            const maxByCanvas = 1280 - e.x;
            const maxByParent = hostParent ? Math.max(e.w, Math.round(hostParent.x + hostParent.w - e.x - 4)) : maxByCanvas;
            // Respect adjacent non-label heading text sitting to the right of this badge inside the same parent card
            let maxBySiblingText = maxByParent;
            for (const t of elements) {
              if (t.kind !== 'text' || t.verticalText) continue;
              if (explicitLabelContainerMap?.get(t.id) === e.id) continue;
              const vOv = Math.min(e.y + e.h, t.y + t.h) - Math.max(e.y, t.y);
              if (vOv < Math.min(e.h, t.h) * 0.35) continue;
              if (t.x > e.x + 24 && t.x < e.x + targetBadgeW + 24) {
                maxBySiblingText = Math.min(maxBySiblingText, Math.max(e.w, Math.round(t.x - e.x - 2)));
              }
            }
            const nextW = clamp(Math.min(targetBadgeW, maxByCanvas, maxByParent, maxBySiblingText), e.w, 120);
            if (nextW > e.w) {
              const isCenteredInParent = Boolean(
                hostParent &&
                  Math.abs(e.x + e.w * 0.5 - (hostParent.x + hostParent.w * 0.5)) <= 12 &&
                  e.x - hostParent.x > 18,
              );
              if (isCenteredInParent) {
                const origCx = e.x + e.w * 0.5;
                e.x = clamp(Math.round(origCx - nextW * 0.5), 0, 1280 - nextW);
              }
              e.w = nextW;
              if (e.shapeKind === 'svgPath' && cornerRadiiByElId?.has(e.id)) {
                e.svgPath = buildAsymmetricRoundedRectSvgPath(e.w, e.h, cornerRadiiByElId.get(e.id)!);
              }
            }
          }
        }
      } else if (isSameRow) {
        const medY = Math.round(medianNumber(ys));
        for (const e of members) e.y = clamp(medY, 0, 720 - e.h);
        const byX = [...members].sort((a, b) => a.x - b.x);
        if (byX.length === 2) {
          separateFlushTwoColCardPair(byX[0], byX[1], isExplicit);
        }
        // Unify near-equal same-row sibling widths (e.g. China Dream S4 col_4 w=247 vs col_1..3 w=263)
        // BEFORE nested child alignment (2e) so nested strips inherit identical parent widths cleanly!
        // Never equalize compact horizontal pills/bars (h <= 100) whose VLM/caliper widths intentionally vary
        // to fit distinct text lengths, and never shrink any container narrower than its enclosed text span + 20px pad.
        const curWs = byX.map((e) => e.w);
        const minW = Math.min(...curWs);
        const maxW = Math.max(...curWs);
        const nonOverlappingRow = byX.every(
          (item, idx) => idx === 0 || item.x >= byX[idx - 1].x + byX[idx - 1].w - 4,
        );
        const isVariableWidthCompactBarRow =
          byX.every((e) => e.h <= 100) &&
          (maxW / Math.max(1, minW) >= 1.12 || maxW - minW >= 28);
        if (
          nonOverlappingRow &&
          !isVariableWidthCompactBarRow &&
          members.length >= 2 &&
          maxW / Math.max(1, minW) <= 1.15 &&
          maxW - minW >= 2
        ) {
          const medW = Math.round(medianNumber(curWs));
          const leftMargin0 = byX[0].x;
          for (let bi = 0; bi < byX.length; bi++) {
            const e = byX[bi];
            if (e.w === medW) continue;
            if (medW < e.w && medW < computeMinWidthForContainerTexts(e)) continue;
            const boundL = bi > 0 ? byX[bi - 1].x + byX[bi - 1].w + 4 : 4;
            const boundR = bi < byX.length - 1 ? byX[bi + 1].x - 4 : 1272;
            if (boundR - boundL < medW) continue;
            const rightMarginLast = 1280 - (e.x + e.w);
            const anchorRightEdge =
              bi === byX.length - 1 && Math.abs(leftMargin0 - rightMarginLast) <= 20;
            const desiredX = anchorRightEdge
              ? e.x + e.w - medW
              : Math.round(e.x + (e.w - medW) * 0.5);
            e.x = clamp(desiredX, boundL, boundR - medW);
            e.w = medW;
            if (e.shapeKind === 'svgPath' && cornerRadiiByElId?.has(e.id)) {
              e.svgPath = buildAsymmetricRoundedRectSvgPath(e.w, e.h, cornerRadiiByElId.get(e.id)!);
            }
          }
        }
      } else if (isSameCol) {
        const minW = Math.min(...ws);
        const maxW = Math.max(...ws);
        if (maxW / Math.max(1, minW) <= 1.25) {
          const medX = Math.round(medianNumber(xs));
          const medW = Math.round(medianNumber(ws));
          for (const e of members) {
            if (medW < e.w && medW < computeMinWidthForContainerTexts(e)) continue;
            e.x = clamp(medX, 0, 1280 - medW);
            e.w = clamp(medW, 4, 1280 - e.x);
          }
        }
      } else if (members.length >= 4) {
        // Multi-row grid (e.g. 2x2 sibling cards): align per-row y & enforce clean gutter on flush 2-col rows
        const gridRows: FreeformElement[][] = [];
        for (const m of [...members].sort((a, b) => a.y - b.y || a.x - b.x)) {
          const row = gridRows.find((r) => Math.abs(r[0].y - m.y) <= 22);
          if (row) row.push(m);
          else gridRows.push([m]);
        }
        for (const row of gridRows) {
          if (row.length >= 2) {
            const rowMedY = Math.round(medianNumber(row.map((r) => r.y)));
            for (const r of row) r.y = clamp(rowMedY, 0, 720 - r.h);
          }
          if (row.length === 2) {
            row.sort((a, b) => a.x - b.x);
            separateFlushTwoColCardPair(row[0], row[1], isExplicit);
          }
        }
      }
    }

    // 2d) Color fidelity: unify ONLY true sampling/OCR jitter (RGB <= 22 & HSV hue delta <= 12° when S >= 0.12;
    // or pure lighting jitter on identical strongly-chromatic hues <= 6°). Intentional pastel/multi-hue palettes stay 100% distinct!
    const filledMembers = members.filter((e) => e.fill?.type !== 'none' && Boolean(e.fillHex));
    if (filledMembers.length >= 2) {
      const fillHexes = filledMembers.map((e) => e.fillHex!.toUpperCase());
      if (canUnifySameFamilySiblingHexes(fillHexes, 22, 12, 28, 0.45)) {
        const targetFill = medoidHex(fillHexes);
        for (const e of filledMembers) {
          e.fillHex = targetFill;
          if (e.fill && e.fill.type === 'solid') {
            e.fill = { ...e.fill, colorHex: targetFill };
          }
        }
      }
    }
    const borderedColorMembers = members.filter(
      (e) => (e.borderWidthPx ?? 0) > 0 && Boolean(e.borderHex) && !(e.borderGradientStops && e.borderGradientStops.length >= 2),
    );
    if (borderedColorMembers.length >= 2) {
      const bdrHexes = borderedColorMembers.map((e) => e.borderHex!.toUpperCase());
      if (canUnifySameFamilySiblingHexes(bdrHexes, 22, 12, 42, 0.35)) {
        const targetBdr = medoidHex(bdrHexes);
        for (const e of borderedColorMembers) {
          e.borderHex = targetBdr;
        }
      }
    }

    // 2e) Nested child strip alignment against equal-width sibling parent cards
    // (fixes e.g. China Dream S4 4th gold header strip narrowed & shifted right relative to col_4)
    const alignedIn2eIds = new Set<string>();
    const parentPairs: Array<{ child: FreeformElement; parent: FreeformElement }> = [];
    const seenParentIds = new Set<string>();
    for (const child of members) {
      const parent = resolveHostParent(child);
      if (parent && !seenParentIds.has(parent.id)) {
        seenParentIds.add(parent.id);
        parentPairs.push({ child, parent });
      }
    }
    if (parentPairs.length === members.length && parentPairs.length >= 2) {
      const pWs = parentPairs.map((p) => p.parent.w);
      if (Math.max(...pWs) / Math.max(1, Math.min(...pWs)) <= 1.15) {
        const padLs = parentPairs.map(({ child, parent }) => child.x - parent.x);
        const padRs = parentPairs.map(({ child, parent }) => parent.x + parent.w - (child.x + child.w));
        const padTs = parentPairs.map(({ child, parent }) => child.y - parent.y);
        let medPadL = Math.round(medianNumber(padLs));
        let medPadR = Math.round(medianNumber(padRs));
        let medPadT = Math.round(medianNumber(padTs));
        // Symmetrize near-symmetric horizontal insets (e.g. padL=12, padR=16 -> 14/14) on top header strips
        if (medPadL >= 0 && medPadR >= 0 && Math.abs(medPadL - medPadR) <= 6) {
          const sym = Math.round((medPadL + medPadR) * 0.5);
          medPadL = sym;
          medPadR = sym;
        }
        // Preserve parent card borders (borderWidthPx >= 2) when nested children had VLM approxBox inset inside parent!
        const borderedParentPairs = parentPairs.filter(
          ({ child, parent }) =>
            explicitChildParentContainerMap?.get(child.id) === parent.id &&
            (parent.borderWidthPx ?? 0) >= 2 &&
            (child.zIndex ?? 0) >= (parent.zIndex ?? 0),
        );
        if (borderedParentPairs.length >= Math.ceil(parentPairs.length / 2)) {
          const minBwInset = Math.ceil(
            medianNumber(borderedParentPairs.map(({ parent }) => parent.borderWidthPx ?? 0)),
          );
          if (containerApproxBoxByElId && containerApproxBoxByElId.size > 0) {
            let insetLCount = 0;
            let insetRCount = 0;
            let insetTCount = 0;
            for (const { child, parent } of borderedParentPairs) {
              const ca = containerApproxBoxByElId.get(child.id);
              const pa = containerApproxBoxByElId.get(parent.id) || parent;
              if (!ca) continue;
              if (ca.x >= pa.x + 1) insetLCount++;
              if (ca.x + ca.w <= pa.x + pa.w - 1) insetRCount++;
              if (ca.y >= pa.y + 1) insetTCount++;
            }
            const half = Math.ceil(borderedParentPairs.length / 2);
            if (insetLCount >= half) medPadL = Math.max(medPadL, minBwInset);
            if (insetRCount >= half) medPadR = Math.max(medPadR, minBwInset);
            if (insetTCount >= half) medPadT = Math.max(medPadT, minBwInset);
          }
        }
        if (medPadL >= -4 && medPadR >= -4 && medPadT >= -6) {
          const minParentW = Math.min(...pWs);
          // Corner badges (`w <= 120, h <= 64`) or left-anchored side tabs (`medPadR > 35% of parent width`)
          // MUST preserve their own unified badge width instead of subtracting `medPadR` from `parent.w`!
          const isLeftAnchoredCornerBadge =
            isSmallBadgeGroup || (medPadR > minParentW * 0.35 && medPadL <= 36);
          for (const { child, parent } of parentPairs) {
            const nextX = clamp(Math.round(parent.x + medPadL), 0, 1272);
            const nextY = clamp(Math.round(parent.y + medPadT), 0, 720 - child.h);
            if (isLeftAnchoredCornerBadge) {
              const clampedW = clamp(child.w, 16, 1280 - nextX);
              child.x = nextX;
              child.w = clampedW;
              child.y = nextY;
              alignedIn2eIds.add(child.id);
              if (child.shapeKind === 'svgPath' && cornerRadiiByElId?.has(child.id)) {
                child.svgPath = buildAsymmetricRoundedRectSvgPath(
                  child.w,
                  child.h,
                  cornerRadiiByElId.get(child.id)!,
                );
              }
            } else {
              const nextW = clamp(Math.round(parent.w - medPadL - medPadR), 16, 1280 - nextX);
              if (nextW >= 24) {
                child.x = nextX;
                child.w = nextW;
                child.y = nextY;
                alignedIn2eIds.add(child.id);
                if (child.shapeKind === 'svgPath' && cornerRadiiByElId?.has(child.id)) {
                  child.svgPath = buildAsymmetricRoundedRectSvgPath(
                    child.w,
                    child.h,
                    cornerRadiiByElId.get(child.id)!,
                  );
                }
              }
            }
          }
        }
      }
    }

    // 2f) Keep enclosed label text centered/aligned when a container shifted, widened, or aligned in 2e
    for (const e of members) {
      const old = oldBoxes.get(e.id)!;
      const dX = e.x - old.x;
      const dR = e.x + e.w - (old.x + old.w);
      const dCx = e.x + e.w * 0.5 - (old.x + old.w * 0.5);
      const dY = e.y - old.y;
      const dB = e.y + e.h - (old.y + old.h);
      const dCy = e.y + e.h * 0.5 - (old.y + old.h * 0.5);
      const wasAlignedStrip = alignedIn2eIds.has(e.id);
      if (
        !wasAlignedStrip &&
        Math.abs(dX) < 2 &&
        Math.abs(dR) < 2 &&
        Math.abs(dCx) < 2 &&
        Math.abs(dY) < 2 &&
        Math.abs(dB) < 2 &&
        Math.abs(dCy) < 2
      ) {
        continue;
      }
      for (const t of elements) {
        if (t.kind !== 'text' || t.verticalText) continue;
        const boundCid = explicitLabelContainerMap?.get(t.id);
        // Never steal a text element explicitly bound to a DIFFERENT nested container (e.g. pill/tab inside card)!
        if (boundCid && boundCid !== e.id) continue;
        const explicitBind = boundCid === e.id;
        const tCx = t.x + t.w * 0.5;
        const tCy = t.y + t.h * 0.5;
        const geoInsideOld =
          tCx >= old.x - 2 &&
          tCx <= old.x + old.w + 2 &&
          tCy >= old.y - 2 &&
          tCy <= old.y + old.h + 2 &&
          t.h <= old.h + 14 &&
          t.w <= old.w + 16;
        if (!explicitBind && !geoInsideOld) continue;
        const wasRoughlyCenteredInOld =
          Math.abs(tCx - (old.x + old.w * 0.5)) <= Math.max(24, old.w * 0.14);
        const isShortBadgeLabel =
          isSmallBadgeGroup &&
          (t.text || '').trim().length > 0 &&
          (t.text || '').trim().length <= 4 &&
          !(t.text || '').includes('\n');
        if (isShortBadgeLabel && t.w <= e.w + 8) {
          t.w = Math.min(t.w, Math.max(16, e.w - 4));
          t.x = clamp(Math.round(e.x + (e.w - t.w) * 0.5), 0, 1280 - t.w);
          t.align = 'center';
          t.valign = 'middle';
          t.paragraphs?.forEach((p) => {
            p.align = 'center';
          });
        } else if (t.align === 'center' && t.w <= e.w - 4 && wasRoughlyCenteredInOld) {
          t.x = clamp(Math.round(e.x + (e.w - t.w) * 0.5), 0, 1280 - t.w);
        } else {
          const shiftX = t.align === 'center' && wasRoughlyCenteredInOld ? dCx : t.align === 'right' ? dR : dX;
          t.x = clamp(Math.round(t.x + shiftX), Math.max(0, e.x + 2), Math.max(0, 1280 - t.w));
        }
        if (wasAlignedStrip && t.valign === 'middle' && t.h <= e.h + 6) {
          t.y = clamp(Math.round(e.y + (e.h - t.h) * 0.5), 0, 720 - t.h);
        } else {
          const shiftY = t.valign === 'middle' ? dCy : t.valign === 'bottom' ? dB : dY;
          t.y = clamp(Math.round(t.y + shiftY), 0, 720 - t.h);
        }
      }
    }
  }

  // 2.5) Sibling Vertical/Horizontal Line Divider Harmonization
  // Harmonizes sibling `kind === 'line'` dividers (both explicit `styleGroup` AND unambiguous sibling divider
  // pairs sharing orientation + same parent / matching ID stem / matching row-band), rescuing low-contrast
  // collapsed stubs (e.g. 12px vs 165px) and unifying length, alignment, stroke thickness, and color!
  {
    const lineCandidates = elements.filter(
      (e) =>
        e.kind === 'line' &&
        !e.points?.length &&
        e.connectorType !== 'elbow' &&
        e.connectorType !== 'curved' &&
        (e.lineDirection === 'vertical' || e.lineDirection === 'horizontal'),
    );
    const lineGroups: Array<{ members: FreeformElement[]; dir: 'vertical' | 'horizontal' }> = [];
    const groupedLineIds = new Set<string>();

    // 2.5a) Explicit VLM `styleGroup` line groups
    if (containerStyleGroupByElId && containerStyleGroupByElId.size > 0) {
      const byTagDir = new Map<string, FreeformElement[]>();
      for (const ln of lineCandidates) {
        const rawTag = containerStyleGroupByElId.get(ln.id)?.trim().toLowerCase();
        if (!rawTag) continue;
        const key = `${rawTag}::${ln.lineDirection}`;
        const arr = byTagDir.get(key) || [];
        arr.push(ln);
        byTagDir.set(key, arr);
      }
      for (const members of byTagDir.values()) {
        if (members.length >= 2) {
          const dir = members[0].lineDirection as 'vertical' | 'horizontal';
          lineGroups.push({ members, dir });
          for (const m of members) groupedLineIds.add(m.id);
        }
      }
    }

    // 2.5b) Sibling divider pair/cluster matching (same direction + same parent / matching stem / similar band)
    const getLineParentKey = (ln: FreeformElement): string =>
      explicitChildParentContainerMap?.get(ln.id) || ln.groupId || resolveHostParent(ln)?.id || '';
    const getLineIdStem = (id: string): string => {
      const m = id.match(/^(.+?)[_-]?\d+$/);
      return m && m[1].length >= 3 ? m[1].toLowerCase() : '';
    };
    const isSiblingLinePair = (
      a: FreeformElement,
      b: FreeformElement,
      dir: 'vertical' | 'horizontal',
    ): boolean => {
      const parentA = getLineParentKey(a);
      const parentB = getLineParentKey(b);
      if (parentA !== parentB) return false;
      const stemA = getLineIdStem(a.id);
      const stemB = getLineIdStem(b.id);
      const sameStem = Boolean(stemA && stemA === stemB);
      const approxA = containerApproxBoxByElId?.get(a.id);
      const approxB = containerApproxBoxByElId?.get(b.id);

      if (dir === 'vertical') {
        if (Math.abs(a.x - b.x) < 60) return false;
        const spanOverlaps = Math.min(a.y + a.h, b.y + b.h) >= Math.max(a.y, b.y) - 28;
        const similarSpan =
          Math.abs(a.y - b.y) <= 24 && Math.min(a.h, b.h) / Math.max(1, Math.max(a.h, b.h)) >= 0.65;
        const similarApprox = Boolean(
          approxA &&
            approxB &&
            Math.abs(approxA.y - approxB.y) <= 24 &&
            Math.min(approxA.h, approxB.h) / Math.max(1, Math.max(approxA.h, approxB.h)) >= 0.65,
        );
        if (similarSpan || similarApprox) return true;
        if ((sameStem || parentA !== '') && spanOverlaps) return true;
        return false;
      }

      if (Math.abs(a.y - b.y) < 40) return false;
      const spanOverlaps = Math.min(a.x + a.w, b.x + b.w) >= Math.max(a.x, b.x) - 28;
      const similarSpan =
        Math.abs(a.x - b.x) <= 24 && Math.min(a.w, b.w) / Math.max(1, Math.max(a.w, b.w)) >= 0.65;
      const similarApprox = Boolean(
        approxA &&
          approxB &&
          Math.abs(approxA.x - approxB.x) <= 24 &&
          Math.min(approxA.w, approxB.w) / Math.max(1, Math.max(approxA.w, approxB.w)) >= 0.65,
      );
      if (similarSpan || similarApprox) return true;
      if ((sameStem || parentA !== '') && spanOverlaps) return true;
      return false;
    };

    for (const dir of ['vertical', 'horizontal'] as const) {
      const rem = lineCandidates
        .filter((e) => !groupedLineIds.has(e.id) && e.lineDirection === dir)
        .sort((a, b) => (dir === 'vertical' ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x));
      const usedLocal = new Set<string>();
      for (let i = 0; i < rem.length; i++) {
        const seed = rem[i];
        if (usedLocal.has(seed.id)) continue;
        const cluster = [seed];
        for (let j = i + 1; j < rem.length; j++) {
          const cand = rem[j];
          if (usedLocal.has(cand.id)) continue;
          if (cluster.some((m) => isSiblingLinePair(m, cand, dir))) {
            cluster.push(cand);
          }
        }
        if (cluster.length >= 2) {
          lineGroups.push({ members: cluster, dir });
          for (const m of cluster) {
            usedLocal.add(m.id);
            groupedLineIds.add(m.id);
          }
        }
      }
    }

    for (const { members, dir } of lineGroups) {
      const sharedParents = new Set(members.map((m) => resolveHostParent(m)?.id || ''));
      const hostParent =
        sharedParents.size === 1 && !sharedParents.has('') ? resolveHostParent(members[0]) : undefined;
      const medBw = clamp(
        Math.round(medianNumber(members.map((e) => e.borderWidthPx ?? 1)) * 2) / 2,
        1,
        10,
      );
      const validColors = members
        .map((e) => normalizeHex6(e.borderHex))
        .filter((h): h is string => Boolean(h));
      const unifiedColor =
        validColors.length === members.length && maxPairwiseHexDist(validColors) <= 75
          ? medoidHex(validColors)
          : undefined;

      if (dir === 'vertical') {
        const hs = members.map((e) => e.h);
        const maxH = Math.max(...hs);
        const minH = Math.min(...hs);
        // Rescue collapsed stubs (e.g. 12px vs 165px) by adopting the healthy full-length divider(s)
        const healthy = maxH / Math.max(1, minH) > 1.5 ? members.filter((e) => e.h >= maxH * 0.65) : members;
        const healthyYs = healthy.map((e) => e.y);
        const healthyHs = healthy.map((e) => e.h);
        let targetY =
          healthy.length === 2 && Math.max(...healthyYs) - Math.min(...healthyYs) <= 18
            ? Math.min(...healthyYs)
            : Math.round(medianNumber(healthyYs));
        let targetH =
          healthy.length === 2 ? Math.max(...healthyHs) : Math.round(medianNumber(healthyHs));
        if (hostParent) {
          const minY = Math.round(hostParent.y + 4);
          const maxB = Math.round(hostParent.y + hostParent.h - 4);
          targetY = clamp(targetY, minY, Math.max(minY, maxB - 8));
          targetH = clamp(targetH, 8, Math.max(8, maxB - targetY));
        } else {
          targetY = clamp(targetY, 0, 712);
          targetH = clamp(targetH, 8, 720 - targetY);
        }
        const medW = clamp(Math.round(medianNumber(members.map((e) => e.w))), 1, 12);
        for (const e of members) {
          e.y = targetY;
          e.h = targetH;
          e.w = medW;
          e.borderWidthPx = medBw;
          if (unifiedColor) e.borderHex = unifiedColor;
        }
      } else {
        const ws = members.map((e) => e.w);
        const maxW = Math.max(...ws);
        const minW = Math.min(...ws);
        const healthy = maxW / Math.max(1, minW) > 1.5 ? members.filter((e) => e.w >= maxW * 0.65) : members;
        const healthyXs = healthy.map((e) => e.x);
        const healthyWs = healthy.map((e) => e.w);
        let targetX =
          healthy.length === 2 && Math.max(...healthyXs) - Math.min(...healthyXs) <= 18
            ? Math.min(...healthyXs)
            : Math.round(medianNumber(healthyXs));
        let targetW =
          healthy.length === 2 ? Math.max(...healthyWs) : Math.round(medianNumber(healthyWs));
        if (hostParent) {
          const minX = Math.round(hostParent.x + 4);
          const maxR = Math.round(hostParent.x + hostParent.w - 4);
          targetX = clamp(targetX, minX, Math.max(minX, maxR - 8));
          targetW = clamp(targetW, 8, Math.max(8, maxR - targetX));
        } else {
          targetX = clamp(targetX, 0, 1272);
          targetW = clamp(targetW, 8, 1280 - targetX);
        }
        const medH = clamp(Math.round(medianNumber(members.map((e) => e.h))), 1, 12);
        for (const e of members) {
          e.x = targetX;
          e.w = targetW;
          e.h = medH;
          e.borderWidthPx = medBw;
          if (unifiedColor) e.borderHex = unifiedColor;
        }
      }
    }
  }

  // 3) Peer-level text group harmonization
  const textCandidates = elements.filter((e) => e.kind === 'text' && !e.verticalText && !e.textStroke);
  interface TextSiblingGroup {
    members: FreeformElement[];
    maxFsDelta: number;
  }
  const textGroups: TextSiblingGroup[] = [];
  const groupedTextIds = new Set<string>();

  // 3a) Explicit VLM `styleGroup` text groups
  if (textStyleGroupByElId && textStyleGroupByElId.size > 0) {
    const byTag = new Map<string, FreeformElement[]>();
    for (const t of textCandidates) {
      const rawTag = textStyleGroupByElId.get(t.id)?.trim().toLowerCase();
      if (!rawTag) continue;
      const arr = byTag.get(rawTag) || [];
      arr.push(t);
      byTag.set(rawTag, arr);
    }
    for (const members of byTag.values()) {
      if (members.length >= 2) {
        textGroups.push({ members, maxFsDelta: 24 });
        for (const m of members) groupedTextIds.add(m.id);
      }
    }
  }

  // 3b) Sibling-container texts: pair by canonical `textRole` across sibling containers, plus single-label fallback.
  for (const { members: cMembers } of containerGroups) {
    const singleLabels: FreeformElement[] = [];
    const byRole = new Map<string, FreeformElement[]>();
    for (const c of cMembers) {
      const inside = textCandidates.filter((t) => {
        if (groupedTextIds.has(t.id)) return false;
        const boundCid = explicitLabelContainerMap?.get(t.id);
        if (boundCid) return boundCid === c.id;
        const cx = t.x + t.w * 0.5, cy = t.y + t.h * 0.5;
        return cx >= c.x && cx <= c.x + c.w && cy >= c.y && cy <= c.y + c.h && t.h <= c.h + 14;
      });
      if (inside.length === 1) singleLabels.push(inside[0]);
      const cardRoles = new Map<string, FreeformElement[]>();
      for (const t of inside) {
        const r = normalizeSemanticTextRole(t.textRole);
        if (r) cardRoles.set(r, [...(cardRoles.get(r) || []), t]);
      }
      for (const [r, list] of cardRoles) {
        if (list.length === 1) byRole.set(r, [...(byRole.get(r) || []), list[0]]);
      }
    }
    const pushGroup = (group: FreeformElement[], maxFsDelta: number) => {
      const avail = group.filter((t) => !groupedTextIds.has(t.id));
      if (avail.length < 2) return;
      const fsList = avail.map((t) => t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16);
      if (Math.max(...fsList) / Math.max(1, Math.min(...fsList)) <= 1.65) {
        textGroups.push({ members: avail, maxFsDelta });
        avail.forEach((t) => groupedTextIds.add(t.id));
      }
    };
    for (const roleMembers of byRole.values()) pushGroup(roleMembers, 16);
    pushGroup(singleLabels, 12);
  }

  // 3c) Automatic same-row peer text fallback (disabled when `explicitOnly: true`!)
  if (!explicitOnly) {
    const remainingTexts = textCandidates
      .filter((t) => !groupedTextIds.has(t.id))
      .sort((a, b) => a.y - b.y || a.x - b.x);
    const usedLocalText = new Set<string>();
    for (let i = 0; i < remainingTexts.length; i++) {
      const seed = remainingTexts[i];
      if (usedLocalText.has(seed.id)) continue;
      const seedFs = seed.fontSizePx ?? seed.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
      const seedLines = (seed.text || '').split('\n').length;
      const cluster = [seed];
      for (let j = i + 1; j < remainingTexts.length; j++) {
        const cand = remainingTexts[j];
        if (usedLocalText.has(cand.id)) continue;
        const candFs = cand.fontSizePx ?? cand.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
        const candLines = (cand.text || '').split('\n').length;
        const fsRatio = Math.min(seedFs, candFs) / Math.max(1, Math.max(seedFs, candFs));
        if (Math.abs(seed.y - cand.y) <= 16 && fsRatio >= 0.8 && Math.abs(seedLines - candLines) <= 1) {
          cluster.push(cand);
        }
      }
      if (cluster.length >= 2) {
        textGroups.push({ members: cluster, maxFsDelta: 8 });
        for (const m of cluster) {
          usedLocalText.add(m.id);
          groupedTextIds.add(m.id);
        }
      }
    }
  }

  // Apply text harmonization
  const getRunWeights = (t: FreeformElement): number[] => {
    const runs = (t.paragraphs?.flatMap((p) => p.runs) || []).filter((r) => (r.text || '').trim().length > 0);
    if (runs.length === 0) return [t.fontWeight ?? (t.bold ? 700 : 400)];
    return runs.map((r) => r.fontWeight ?? (r.bold ? 700 : t.fontWeight ?? (t.bold ? 700 : 400)));
  };
  const hasMixedRunWeights = (t: FreeformElement): boolean => new Set(getRunWeights(t)).size > 1;

  for (const { members, maxFsDelta } of textGroups) {
    const fsList = members.map((t) => Math.round(t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16));
    const medFs = Math.round(medianNumber(fsList));
    const uniformWeightMembers = members.filter((t) => !hasMixedRunWeights(t));
    const weights = (uniformWeightMembers.length > 0 ? uniformWeightMembers : members).map((t) => {
      const rw = getRunWeights(t);
      return rw[0] ?? (t.fontWeight ?? (t.bold ? 700 : 400));
    });
    const targetWeight = modeNumber(weights);

    for (const t of members) {
      const curFs = Math.round(t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? medFs);
      const runFsVals = (t.paragraphs?.flatMap((p) => p.runs) || [])
        .filter((r) => (r.text || '').trim().length > 0)
        .map((r) => Math.round(r.fontSizePx ?? curFs));
      const hasMixedRunSizes = runFsVals.length >= 2 && Math.max(...runFsVals) - Math.min(...runFsVals) > 2;
      if (
        !(hasMixedRunSizes && runFsVals.some((v) => Math.abs(v - medFs) <= 2)) &&
        ((Math.abs(curFs - medFs) > 0 && Math.abs(curFs - medFs) <= maxFsDelta) ||
          (!hasMixedRunSizes && runFsVals.some((v) => Math.abs(v - medFs) > 0)))
      ) {
        t.fontSizePx = medFs;
        t.paragraphs?.forEach((p) =>
          p.runs.forEach((r) => {
            const rFs = r.fontSizePx ?? curFs;
            r.fontSizePx = !hasMixedRunSizes || Math.abs(rFs - curFs) <= 2 ? medFs : clamp(Math.round((rFs * medFs) / Math.max(1, curFs)), 10, 220);
          }),
        );
        // Prevent single-line label from wrapping when font size grows (e.g. 现代农业 21px -> 30px)
        const lines = (t.text || '').split('\n');
        if (medFs > curFs && lines.length === 1 && lines[0].trim().length > 0) {
          const padSlack = Math.min(48, Math.max(16, Math.round(medFs * 0.45)));
          const neededW = Math.ceil(estLineVisualW(lines[0], medFs) + padSlack);
          if (neededW > t.w) {
            const hostCid = explicitLabelContainerMap?.get(t.id);
            const host = hostCid ? elById.get(hostCid) : undefined;
            const minLeft = host ? Math.max(4, host.x + 4) : 4;
            const maxRight = host ? Math.min(1272, host.x + host.w - 4) : 1272;
            const cappedW = Math.min(neededW, Math.max(t.w, maxRight - minLeft));
            if (t.align === 'center') {
              const cx = host ? host.x + host.w * 0.5 : t.x + t.w * 0.5;
              t.x = clamp(Math.round(cx - cappedW * 0.5), minLeft, Math.max(minLeft, maxRight - cappedW));
            }
            t.w = clamp(Math.round(cappedW), 16, 1280 - t.x);
          }
        }
      }

      // NEVER clobber per-run weights on mixed-weight inline runs (e.g. bold lead + regular explanation)!
      if (!hasMixedRunWeights(t)) {
        t.fontWeight = targetWeight;
        t.bold = targetWeight >= 600;
        t.paragraphs?.forEach((p) =>
          p.runs.forEach((r) => {
            r.fontWeight = targetWeight;
            r.bold = targetWeight >= 600;
          }),
        );
      }
    }

    // Harmonize baseline y & strict-majority align on same-row horizontal sibling text clusters
    // AND multi-row sibling card grids (e.g. 2x2 KPI cards where 3 cards are 'left' and 1 flipped to 'center')!
    const textYs = members.map((t) => t.y);
    const isSameRowTextGroup = Math.max(...textYs) - Math.min(...textYs) <= 18;
    const distinctHostCards = new Set(
      members
        .map((t) => explicitLabelContainerMap?.get(t.id) || resolveHostParent(t)?.id || '')
        .filter(Boolean),
    );
    const isSiblingCardGridTexts = distinctHostCards.size === members.length && members.length >= 3;
    if ((isSameRowTextGroup || isSiblingCardGridTexts) && members.length >= 3) {
      const alignCounts = new Map<'left' | 'center' | 'right', number>();
      for (const t of members) {
        const a = t.align || t.paragraphs?.[0]?.align || 'left';
        alignCounts.set(a, (alignCounts.get(a) || 0) + 1);
      }
      let majorityAlign: 'left' | 'center' | 'right' | undefined;
      let majorityCount = 0;
      for (const [a, cnt] of alignCounts.entries()) {
        if (cnt > majorityCount) {
          majorityCount = cnt;
          majorityAlign = a;
        }
      }
      if (majorityAlign && majorityCount > members.length / 2) {
        for (const t of members) {
          t.align = majorityAlign;
          t.paragraphs?.forEach((p) => {
            p.align = majorityAlign;
          });
        }
      }
    }
    const lineCounts = new Set(members.map((t) => (t.text || '').split('\n').length));
    if (lineCounts.size === 1 && Math.max(...textYs) - Math.min(...textYs) <= 14 && Math.max(...textYs) - Math.min(...textYs) >= 1) {
      const medTy = Math.round(medianNumber(textYs));
      for (const t of members) {
        t.y = clamp(medTy, 0, 720 - t.h);
      }
    }

    // Harmonize colorHex ONLY on single-color peer texts whose max pairwise RGB dist <= 75
    const singleColorPeers = members.filter((t) => {
      const runs = t.paragraphs?.flatMap((p) => p.runs) || [];
      if (runs.length <= 1) return Boolean(t.colorHex || runs[0]?.colorHex);
      const distinct = new Set(runs.map((r) => (r.colorHex || t.colorHex || '').toUpperCase()).filter(Boolean));
      return distinct.size <= 1;
    });
    if (singleColorPeers.length >= 2) {
      const colors = singleColorPeers
        .map((t) => (t.colorHex || t.paragraphs?.[0]?.runs?.[0]?.colorHex || '').toUpperCase())
        .filter((c) => /^#[0-9A-F]{6}$/.test(c));
      if (colors.length === singleColorPeers.length && maxPairwiseHexDist(colors) <= 75) {
        const targetCol = medoidHex(colors);
        for (const t of singleColorPeers) {
          t.colorHex = targetCol;
          t.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.colorHex = targetCol; }));
        }
      }
    }
  }

  return elements;
}

export interface VlmAuthorSlideParams {
  rawPerception: RawSlidePerceptionResult;
  plan: VisualSlidePlan;
  referenceImageDataUrl: string;
  /** Optional compact 1280x720 JPEG reference for VLM vision calls (Tier 2 SVG batching). */
  vlmReferenceImageDataUrl?: string;
  spec: SlideSpec;
  deckTitle: string;
  slideIndex: number;
  totalSlides: number;
  language: 'zh-CN' | 'en-US';
  designSystem: DesignSystem;
  aiConfig: AiProviderConfig;
  enableWebSearch: boolean;
  /** When true, skip internal grouping so orchestrator can execute ONE clean grouping pass after Tier 3 hydration. */
  deferGrouping?: boolean;
  batchSvgOverride?: BatchSvgGeneratorOverride;
  measureRoisOverride?: (req: VlmRoiMeasureRequest) => Promise<VlmRoiMeasureResult>;
}

export interface VlmAuthorAssemblyResult {
  elements: FreeformElement[];
  backgroundColor: string;
  effectiveDs: DesignSystem;
  usedSvgIcons: number;
  snappedAssetCount: number;
  nativeChartCount: number;
  nativeTableCount: number;
  droppedTextCount: number;
  plannedWebQueryByPanelId: Map<string, string>;
  plannedEdgeFadeByPanelId: Map<string, PhotoEdgeFade>;
  plannedBleedByPanelId: Map<string, ElementBleedMode>;
  plannedI2IAssets: PlannedForegroundAsset[];
  snappedAssetMetaById: Map<
    string,
    { radiusPx?: number; borderHex?: string; borderWidthPx?: number; snapped: boolean; edgeDriftPx: number }
  >;
  explicitLabelContainerMap: Map<string, string>;
  explicitChildParentContainerMap: Map<string, string>;
  rawContainerIdToElId: Map<string, string>;
  containerStyleGroupByElId?: Map<string, string>;
  measuredInnerBoardBox?: {
    x: number;
    y: number;
    w: number;
    h: number;
    fillHex?: string;
    borderHex?: string;
  };
}

export function resolveShadowPreset(
  preset?: 'none' | 'subtle' | 'elevated' | 'hard',
): ElementShadow | undefined {
  if (!preset || preset === 'none') return undefined;
  if (preset === 'subtle') {
    return { colorHex: '#0F172A', alpha: 0.12, blurPx: 10, offsetX: 0, offsetY: 3 };
  }
  if (preset === 'elevated') {
    return { colorHex: '#0F172A', alpha: 0.22, blurPx: 20, offsetX: 0, offsetY: 8 };
  }
  if (preset === 'hard') {
    return { colorHex: '#111111', alpha: 0.85, blurPx: 0, offsetX: 4, offsetY: 5 };
  }
  return undefined;
}

function resolveLightInkFallback(ds: DesignSystem): { textPrimary: string; textSecondary: string } {
  const primLum = hexLuma(ds.palette.textPrimary);
  const secLum = hexLuma(ds.palette.textSecondary);
  return {
    textPrimary: primLum >= 0 && primLum <= 95 ? ds.palette.textPrimary : '#181A1F',
    textSecondary: secLum >= 0 && secLum <= 135 ? ds.palette.textSecondary : '#4B5563',
  };
}

function resolveDarkInkFallback(ds: DesignSystem): { textPrimary: string; textSecondary: string; textMuted: string } {
  const primLum = hexLuma(ds.palette.textPrimary);
  const secLum = hexLuma(ds.palette.textSecondary);
  const mutLum = hexLuma(ds.palette.textMuted);
  return {
    textPrimary: primLum >= 165 ? ds.palette.textPrimary : '#F8FAFC',
    textSecondary: secLum >= 135 ? ds.palette.textSecondary : '#E2E8F0',
    textMuted: mutLum >= 115 ? ds.palette.textMuted : '#CBD5E1',
  };
}

function resolveFontStackFromStyle(
  style: 'sans' | 'serif' | 'calligraphy' | 'display-outlined' | 'editorial-serif' | 'mono' | undefined,
  ds: DesignSystem,
  fallbackStyle?: 'sans' | 'serif' | 'display-outlined',
): string {
  const eff = style || fallbackStyle;
  const isSerif = (f?: string) =>
    Boolean(f && /(?<!sans-)\bserif\b|song|宋体|明体|仿宋|georgia|garamond|playfair|times|didot|bodoni/i.test(f));
  if (eff === 'calligraphy') return FONT_STACK_CALLIGRAPHY;
  if (eff === 'serif' || eff === 'editorial-serif') {
    const ed = ds.typography.editorialFont?.trim();
    return ed && ed.includes(',') && isSerif(ed) ? ed : FONT_STACK_SERIF;
  }
  if (eff === 'mono') return FONT_STACK_MONO;
  if (eff === 'display-outlined' || eff === 'sans') return FONT_STACK_SANS;
  const body = ds.typography.bodyFont?.trim();
  if (!body) return FONT_STACK_SANS;
  if (body.includes(',')) return body;
  if (/kaiti|stkaiti|楷/i.test(body)) return FONT_STACK_CALLIGRAPHY;
  if (/mono|consolas|courier|menlo|fira\s*code|jetbrains/i.test(body)) return FONT_STACK_MONO;
  if (isSerif(body)) return FONT_STACK_SERIF;
  return FONT_STACK_SANS;
}

function resolveWeightFromDirective(
  w?: number | 'normal' | 'bold' | 'black',
  strokeRatio?: number,
  fontSizePx?: number,
  role?: string,
): number {
  if (typeof w === 'number' && Number.isFinite(w)) {
    return clamp(Math.round(w / 100) * 100, 100, 900);
  }
  if (w === 'black') return 900;
  if (w === 'bold') return 700;
  if (w === 'normal') return 400;
  // Consult strokeRatio ONLY when VLM omitted fontWeight (never blind fs >= 40 -> 700 promotion!).
  // Apply AGENTS.md #6 fs >= 48 dense-CJK stroke-ratio scaling attenuation so heavy giant display titles
  // (e.g. fs=120, sw=12.4px, sr=0.108) read bold while light/regular 40-60px serif titles (sr<=0.09) stay 400.
  const sr = strokeRatio ?? 0;
  const normRole = normalizeSemanticTextRole(role);
  if (normRole && /^(subtitle|card-body|bullet|kpi-label|caption|header|footer|watermark)$/.test(normRole)) {
    return sr >= 0.145 ? 700 : 400;
  }
  const fs = fontSizePx ?? 16;
  const boldThreshold = fs >= 48 ? Math.max(0.1, 0.145 * Math.pow(48 / fs, 0.42)) : 0.145;
  if (sr >= boldThreshold) return 700;
  return 400;
}

function normalizeTextBindingEntry(
  raw: string | PlannedTextBinding | undefined,
): PlannedTextBinding | null {
  if (!raw) return null;
  return typeof raw === 'string' ? { text: raw } : raw;
}

export function inferBoxAlignment(
  x: number,
  w: number,
  parentBox?: { x: number; y: number; w: number; h: number },
  textVerticalBand?: { y: number; h: number },
  siblingFlankBoxes?: ReadonlyArray<{ x: number; y: number; w: number; h: number }>,
  siblingTextBoxesInParent?: ReadonlyArray<{ x: number; y: number; w: number; h: number }>,
): 'left' | 'center' | 'right' {
  if (parentBox) {
    const parentW = Math.max(1, parentBox.w);
    const parentH = Math.max(1, parentBox.h);
    const parentArea = parentW * parentH;
    const parentCx = parentBox.x + parentW * 0.5;
    const boxCx = x + w * 0.5;
    const leftMargin = x - parentBox.x;
    const rightMargin = parentBox.x + parentW - (x + w);

    // Decisively left-aligned when anchored near the left edge with asymmetric trailing whitespace
    // (e.g. card headings with leftMargin=15px vs rightMargin=49px).
    if (leftMargin <= Math.max(28, parentW * 0.14) && rightMargin - leftMargin >= 18) {
      return 'left';
    }

    const centerAligned =
      Math.abs(boxCx - parentCx) <= Math.max(12, parentW * 0.06) &&
      w <= parentW * 0.88;
    const marginsBalanced =
      leftMargin >= -4 &&
      rightMargin >= -4 &&
      Math.abs(leftMargin - rightMargin) <= Math.max(14, parentW * 0.08);

    if (centerAligned && marginsBalanced) {
      // Never center text across a parent bar/card when a horizontal sibling badge/pill/icon
      // OR a same-band sibling text (e.g. left-flank index "03") occupies the left or right flank
      // on the same vertical band inside the same parent!
      const allFlankCandidates =
        siblingFlankBoxes && siblingTextBoxesInParent
          ? [...siblingFlankBoxes, ...siblingTextBoxesInParent]
          : siblingFlankBoxes || siblingTextBoxesInParent;
      const hasHorizontalFlankSibling = Boolean(
        allFlankCandidates?.some((sib) => {
          const sibArea = sib.w * sib.h;
          if (sibArea <= 0 || sibArea >= parentArea * 0.75) return false;
          const ix = Math.max(0, Math.min(sib.x + sib.w, parentBox.x + parentW) - Math.max(sib.x, parentBox.x));
          const iy = Math.max(0, Math.min(sib.y + sib.h, parentBox.y + parentH) - Math.max(sib.y, parentBox.y));
          if ((ix * iy) / sibArea < 0.45) return false;
          if (textVerticalBand) {
            const vOv =
              Math.min(textVerticalBand.y + textVerticalBand.h, sib.y + sib.h) -
              Math.max(textVerticalBand.y, sib.y);
            if (vOv < Math.min(textVerticalBand.h, sib.h) * 0.25) return false;
          }
          const occupiesLeftFlank = sib.x + sib.w <= x + 12 && sib.x >= parentBox.x - 10;
          const occupiesRightFlank = sib.x >= x + w - 12 && sib.x + sib.w <= parentBox.x + parentW + 10;
          const sibCx = sib.x + sib.w * 0.5;
          const isCompactNestedRightBadge =
            sib.w <= 56 &&
            sib.h <= 56 &&
            sib.w < parentW * 0.45 &&
            sibCx >= parentCx &&
            sib.x + sib.w <= parentBox.x + parentW + 10 &&
            sib.x >= x + w * 0.4;
          return occupiesLeftFlank || occupiesRightFlank || isCompactNestedRightBadge;
        }),
      );
      if (hasHorizontalFlankSibling) {
        return 'left';
      }

      // Card Inner Alignment Consistency:
      // If a card/container holds >= 2 vertically stacked text children (this line + >= 1 stacked sibling)
      // and a stacked sibling shares left alignment (`|sib.x - x| <= 12` with shifted center) or sits
      // decisively left-aligned near the card's left margin, do NOT flip this line to 'center'!
      if (siblingTextBoxesInParent && siblingTextBoxesInParent.length > 0) {
        const stackedTextSiblings = siblingTextBoxesInParent.filter((sib) => {
          const sibCx = sib.x + sib.w * 0.5;
          const sibCy = sib.y + sib.h * 0.5;
          if (
            sibCx < parentBox.x - 4 ||
            sibCx > parentBox.x + parentW + 4 ||
            sibCy < parentBox.y - 4 ||
            sibCy > parentBox.y + parentH + 4
          ) {
            return false;
          }
          if (textVerticalBand) {
            const vOv =
              Math.min(textVerticalBand.y + textVerticalBand.h, sib.y + sib.h) -
              Math.max(textVerticalBand.y, sib.y);
            if (vOv >= Math.min(textVerticalBand.h, sib.h) * 0.35) return false;
          }
          return true;
        });
        if (stackedTextSiblings.length > 0) {
          const hasLeftAlignedStackedSibling = stackedTextSiblings.some((sib) => {
            const sLeft = sib.x - parentBox.x;
            const sRight = parentBox.x + parentW - (sib.x + sib.w);
            const sharesLeftEdge =
              Math.abs(sib.x - x) <= 12 &&
              Math.abs(sib.x + sib.w * 0.5 - boxCx) >= 12;
            return sharesLeftEdge || (sLeft <= Math.max(36, parentW * 0.18) && sRight - sLeft >= 18);
          });
          if (hasLeftAlignedStackedSibling) {
            return 'left';
          }
        }
      }

      return 'center';
    }
    return 'left';
  }
  // Removed the `x ≈ 640 -> center` heuristic trap that falsely centered middle-column left-aligned card headings!
  return 'left';
}

/**
 * Builds a normalized `0..100` SVG path with elliptical `A` corner arcs for asymmetric
 * 4-corner radii `[tl, tr, br, bl]` (e.g. left-rounded right-flat `tab-block` `[16, 0, 0, 16]`).
 * Compiles 100% WYSIWYG in BOTH Chromium HTML (`viewBox="0 0 100 100" preserveAspectRatio="none"`)
 * AND OOXML `<a:custGeom>` (`svgPathToOoxmlCustGeomXml`).
 */
export function buildAsymmetricRoundedRectSvgPath(
  w: number,
  h: number,
  radii: [number, number, number, number],
): string {
  const safeW = Math.max(4, w);
  const safeH = Math.max(4, h);
  let [tl, tr, br, bl] = radii.map((r) => Math.max(0, Math.min(Number(r) || 0, safeW / 2, safeH / 2)));
  // Scale down colliding adjacent corners proportionally if their sum exceeds side length
  const topSum = tl + tr;
  if (topSum > safeW) {
    const s = safeW / topSum;
    tl *= s;
    tr *= s;
  }
  const botSum = bl + br;
  if (botSum > safeW) {
    const s = safeW / botSum;
    bl *= s;
    br *= s;
  }
  const leftSum = tl + bl;
  if (leftSum > safeH) {
    const s = safeH / leftSum;
    tl *= s;
    bl *= s;
  }
  const rightSum = tr + br;
  if (rightSum > safeH) {
    const s = safeH / rightSum;
    tr *= s;
    br *= s;
  }

  const fmt = (n: number) => Number(n.toFixed(2));
  const rxTL = fmt((tl / safeW) * 100);
  const ryTL = fmt((tl / safeH) * 100);
  const rxTR = fmt((tr / safeW) * 100);
  const ryTR = fmt((tr / safeH) * 100);
  const rxBR = fmt((br / safeW) * 100);
  const ryBR = fmt((br / safeH) * 100);
  const rxBL = fmt((bl / safeW) * 100);
  const ryBL = fmt((bl / safeH) * 100);

  const parts: string[] = [`M ${rxTL} 0`, `L ${fmt(100 - rxTR)} 0`];
  if (rxTR > 0.1 && ryTR > 0.1) {
    parts.push(`A ${rxTR} ${ryTR} 0 0 1 100 ${ryTR}`);
  }
  parts.push(`L 100 ${fmt(100 - ryBR)}`);
  if (rxBR > 0.1 && ryBR > 0.1) {
    parts.push(`A ${rxBR} ${ryBR} 0 0 1 ${fmt(100 - rxBR)} 100`);
  }
  parts.push(`L ${rxBL} 100`);
  if (rxBL > 0.1 && ryBL > 0.1) {
    parts.push(`A ${rxBL} ${ryBL} 0 0 1 0 ${fmt(100 - ryBL)}`);
  }
  parts.push(`L 0 ${ryTL}`);
  if (rxTL > 0.1 && ryTL > 0.1) {
    parts.push(`A ${rxTL} ${ryTL} 0 0 1 ${rxTL} 0`);
  }
  parts.push('Z');
  return parts.join(' ');
}

function isAsymmetricCornerRadii(
  radii?: [number, number, number, number],
  requirePairedSide = false,
): radii is [number, number, number, number] {
  if (!radii || radii.length !== 4) return false;
  const [tl, tr, br, bl] = radii.map((r) => Math.max(0, Number(r) || 0));
  const maxR = Math.max(tl, tr, br, bl);
  const minR = Math.min(tl, tr, br, bl);
  if (maxR < 4 || maxR - minR < 4) return false;
  if (!requirePairedSide) return true;
  // Require genuine paired-side asymmetry (e.g. left-rounded [16,0,0,16], top-rounded [12,12,0,0])
  // so 1-corner noise ([0,0,40,0] or [17,16,14,0]) NEVER turns a regular card into a deformed svgPath!
  const pairOk = (a: number, b: number, c: number, d: number) =>
    a >= 5 && b >= 5 && c <= 3 && d <= 3 && Math.abs(a - b) <= Math.max(6, Math.max(a, b) * 0.45);
  return (
    pairOk(tl, bl, tr, br) ||
    pairOk(tr, br, tl, bl) ||
    pairOk(tl, tr, bl, br) ||
    pairOk(bl, br, tl, tr)
  );
}

// Bounded LRU cache carrying VLM explicit `styleGroup` metadata from `assembleSlideFromVlmPlan`
// into deferred `assignContainerAndCardGroupIds` calls (e.g. orchestrator Stage 3 after Tier 3 hydration)
// without changing the backwards-compatible 3-arg call signature.
const recentContainerStyleGroupsByGeoKey = new Map<string, Map<string, string>>();
const recentContainerStyleGroupsByIdsKey = new Map<string, Map<string, string>>();

function buildVlmContainerStyleGroupKeys(elements: ReadonlyArray<FreeformElement>): {
  geoKey: string;
  idsKey: string;
} {
  const conts = elements
    .filter((e) => e.id.startsWith('vlm_cont_'))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (conts.length === 0) return { geoKey: '', idsKey: '' };
  return {
    geoKey: conts
      .map((e) => `${e.id}:${Math.round(e.x)},${Math.round(e.y)},${Math.round(e.w)},${Math.round(e.h)}`)
      .join('|'),
    idsKey: conts.map((e) => e.id).join('|'),
  };
}

function rememberContainerStyleGroupsForGrouping(
  elements: ReadonlyArray<FreeformElement>,
  styleGroupMap: Map<string, string>,
): void {
  if (styleGroupMap.size === 0) return;
  const { geoKey, idsKey } = buildVlmContainerStyleGroupKeys(elements);
  const copy = new Map(styleGroupMap);
  if (geoKey) {
    recentContainerStyleGroupsByGeoKey.delete(geoKey);
    recentContainerStyleGroupsByGeoKey.set(geoKey, copy);
    if (recentContainerStyleGroupsByGeoKey.size > 64) {
      const oldest = recentContainerStyleGroupsByGeoKey.keys().next().value;
      if (oldest) recentContainerStyleGroupsByGeoKey.delete(oldest);
    }
  }
  if (idsKey) {
    recentContainerStyleGroupsByIdsKey.delete(idsKey);
    recentContainerStyleGroupsByIdsKey.set(idsKey, copy);
    if (recentContainerStyleGroupsByIdsKey.size > 64) {
      const oldest = recentContainerStyleGroupsByIdsKey.keys().next().value;
      if (oldest) recentContainerStyleGroupsByIdsKey.delete(oldest);
    }
  }
}

/**
 * Spatial Parent-Child Auto-Grouping Fallback:
 * When a fast VLM omits `parentId` on a small badge/pill/tag (`h <= 64`) that sits cleanly inside
 * an enclosing card (`containment >= 0.75`), infer the parent card so `vlm_grp_*` native grouping
 * still binds them together cleanly while unconditionally preserving any explicit VLM `parentId`.
 */
function inferSpatialChildParentLinks(
  elements: ReadonlyArray<FreeformElement>,
  existingChildParentMap: ReadonlyMap<string, string>,
  styleGroupMap?: ReadonlyMap<string, string>,
): Map<string, string> {
  const result = new Map<string, string>(existingChildParentMap);
  const existingParents = new Set<string>(existingChildParentMap.values());

  const cardParents = elements.filter(
    (e) =>
      e.kind === 'shape' &&
      !isScrimShape(e) &&
      !e.id.startsWith('bp_frame_') &&
      !e.id.startsWith('bp_offline_') &&
      (!e.bleedMode || e.bleedMode === 'none') &&
      (e.id.startsWith('vlm_cont_card_') || e.layoutRole === 'card-container' || isCardShape(e)) &&
      e.w >= 120 &&
      e.h >= 72 &&
      e.w <= 1100 &&
      !(e.w >= 900 && e.h >= 500),
  );
  if (cardParents.length === 0) return result;

  const findBestEnclosingCard = (child: FreeformElement): FreeformElement | undefined => {
    const childArea = Math.max(1, child.w * child.h);
    let best: FreeformElement | undefined;
    let bestArea = Infinity;
    for (const parent of cardParents) {
      if (parent.id === child.id) continue;
      if (result.get(parent.id) === child.id) continue;
      const parentArea = parent.w * parent.h;
      if (parentArea < childArea * 1.5) continue;
      if (parent.h <= child.h && parent.w <= child.w * 1.4) continue;
      const ix = Math.max(0, Math.min(child.x + child.w, parent.x + parent.w) - Math.max(child.x, parent.x));
      const iy = Math.max(0, Math.min(child.y + child.h, parent.y + parent.h) - Math.max(child.y, parent.y));
      const containment = (ix * iy) / childArea;
      if (containment < 0.75) continue;
      if (parentArea < bestArea) {
        bestArea = parentArea;
        best = parent;
      }
    }
    return best;
  };

  const peersByStyleGroup = new Map<string, FreeformElement[]>();
  if (styleGroupMap && styleGroupMap.size > 0) {
    for (const el of elements) {
      const tag = styleGroupMap.get(el.id)?.trim().toLowerCase();
      if (!tag) continue;
      const arr = peersByStyleGroup.get(tag) || [];
      arr.push(el);
      peersByStyleGroup.set(tag, arr);
    }
  }

  for (const child of elements) {
    if (child.kind !== 'shape') continue;
    if (result.has(child.id) || existingParents.has(child.id)) continue;
    if (isScrimShape(child) || child.id.startsWith('bp_frame_') || child.id.startsWith('bp_offline_')) continue;
    if (child.bleedMode && child.bleedMode !== 'none') continue;
    if (child.h > 64 || child.w > 480) continue;

    const bestParent = findBestEnclosingCard(child);
    if (!bestParent) continue;

    // Respect explicit styleGroup peer series: if this shape is part of a peer series whose other peers
    // float completely outside ANY enclosing card (e.g. HUD inventory slots), do not absorb a lone overlapping slot.
    const sgTag = styleGroupMap?.get(child.id)?.trim().toLowerCase();
    if (sgTag) {
      const peers = peersByStyleGroup.get(sgTag) || [];
      if (peers.length >= 2) {
        const hasUnenclosedPeer = peers.some(
          (peer) => peer.id !== child.id && !result.has(peer.id) && !findBestEnclosingCard(peer),
        );
        if (hasUnenclosedPeer) continue;
      }
    }

    result.set(child.id, bestParent.id);
  }

  return result;
}

export function assignContainerAndCardGroupIds(
  elements: FreeformElement[],
  explicitLabelContainerMap: Map<string, string>,
  explicitChildParentContainerMap: Map<string, string>,
  containerStyleGroupByElId?: Map<string, string>,
): FreeformElement[] {
  // Post-hydration physical guard: prune any non-backdrop image element trapped >=65% inside a native table
  const tableRects = elements
    .filter((e) => e.kind === 'table')
    .map((e) => ({ x: e.x, y: e.y, w: e.w, h: e.h }));
  if (tableRects.length > 0) {
    const isTrappedTableImg = (e: FreeformElement): boolean =>
      e.kind === 'image' &&
      !e.id.startsWith('bp_frame_') &&
      e.layoutRole !== 'fullbleed-banner' &&
      e.bleedMode !== 'full-canvas' &&
      isBoxContainedInNativeTables(e, tableRects, 0.65);
    if (elements.some(isTrappedTableImg)) {
      elements = elements.filter((e) => !isTrappedTableImg(e));
    }
  }

  const effectiveStyleGroupMap = (() => {
    if (containerStyleGroupByElId && containerStyleGroupByElId.size > 0) {
      return containerStyleGroupByElId;
    }
    const { geoKey, idsKey } = buildVlmContainerStyleGroupKeys(elements);
    return (
      (geoKey ? recentContainerStyleGroupsByGeoKey.get(geoKey) : undefined) ||
      (idsKey ? recentContainerStyleGroupsByIdsKey.get(idsKey) : undefined)
    );
  })();

  const effectiveChildParentMap = inferSpatialChildParentLinks(
    elements,
    explicitChildParentContainerMap,
    effectiveStyleGroupMap,
  );

  // Resolve transitive root container for nested composite cards (e.g. tab-block -> outer card)
  const resolveRootContainerId = (cid: string): string => {
    let cur = cid;
    const seen = new Set<string>([cur]);
    while (effectiveChildParentMap.has(cur)) {
      const parent = effectiveChildParentMap.get(cur)!;
      if (seen.has(parent)) break;
      seen.add(parent);
      cur = parent;
    }
    return cur;
  };

  const explicitLabelParentIds = new Set(
    Array.from(explicitLabelContainerMap.values()).map(resolveRootContainerId),
  );

  const candidateContainers = elements
    .filter(
      (e) =>
        e.kind === 'shape' &&
        !e.id.startsWith('scrim_') &&
        !e.id.startsWith('bp_frame_') &&
        !e.id.startsWith('bp_offline_') &&
        e.w > 28 &&
        (((isCardShape(e) ||
          (e.id.startsWith('vlm_cont_card_') && !isScrimShape(e) && e.w <= 1180 && e.h <= 660)) &&
          e.w >= 130 &&
          e.h >= 72 &&
          !(e.w >= 880 && e.h >= 540)) ||
          ((e.name === '蓝图胶囊标题条' ||
            e.shapeKind === 'pill' ||
            e.shapeKind === 'chevron' ||
            e.shapeKind === 'homePlate' ||
            e.shapeKind === 'ellipse' ||
            e.id.startsWith('vlm_cont_banner_') ||
            e.id.startsWith('vlm_cont_pill_') ||
            e.id.startsWith('vlm_cont_badge_') ||
            e.id.startsWith('vlm_cont_circle_') ||
            e.id.startsWith('vlm_cont_ellipse_') ||
            e.id.startsWith('vlm_cont_chevron_') ||
            e.id.startsWith('vlm_cont_homePlate_') ||
            e.id.startsWith('vlm_cont_tab-block_') ||
            explicitLabelParentIds.has(e.id)) &&
            e.w >= 36 &&
            e.h >= 24 &&
            e.h <= 260)),
    )
    .sort((a, b) => a.w * a.h - b.w * b.h);

  if (candidateContainers.length === 0 && effectiveChildParentMap.size === 0 && explicitLabelParentIds.size === 0) {
    return elements;
  }

  const explicitParents = new Set(Array.from(effectiveChildParentMap.values()).map(resolveRootContainerId));
  const explicitChildren = new Set(effectiveChildParentMap.keys());

  const leafContainers = candidateContainers.filter((outer) => {
    if (explicitParents.has(outer.id)) return true;
    if (explicitChildren.has(outer.id)) return false;
    const innerCount = candidateContainers.filter(
      (inner) =>
        inner !== outer &&
        !explicitChildren.has(inner.id) &&
        inner.w * inner.h < outer.w * outer.h * 0.85 &&
        inner.x >= outer.x - 8 &&
        inner.y >= outer.y - 8 &&
        inner.x + inner.w <= outer.x + outer.w + 8 &&
        inner.y + inner.h <= outer.y + outer.h + 8,
    ).length;
    return innerCount < 2;
  });

  const claimedChildIds = new Set<string>();
  const groupAssignments = new Map<string, string>();
  const containerIds = new Set(leafContainers.map((c) => c.id));
  const elById = new Map(elements.map((e) => [e.id, e]));

  // Index explicit VLM styleGroup peers so Loop 2 never absorbs one member of a peer series
  // (e.g. `c_inv_1` of 6-slot `hud_slot`) into an unrelated overlapping banner while its peers sit outside!
  const styleGroupPeersByTag = new Map<string, FreeformElement[]>();
  if (effectiveStyleGroupMap && effectiveStyleGroupMap.size > 0) {
    for (const el of elements) {
      const tag = effectiveStyleGroupMap.get(el.id)?.trim().toLowerCase();
      if (!tag) continue;
      const arr = styleGroupPeersByTag.get(tag) || [];
      arr.push(el);
      styleGroupPeersByTag.set(tag, arr);
    }
  }

  // 0) Honor explicit & spatially inferred parent-child nested containers FIRST (e.g. outer card + nested badge/tab)
  for (const [childContId, rawParentId] of effectiveChildParentMap.entries()) {
    const rootId = resolveRootContainerId(rawParentId);
    if (!elById.has(rootId) || !elById.has(childContId)) continue;
    const gid = `vlm_grp_${rootId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    groupAssignments.set(rootId, gid);
    groupAssignments.set(childContId, gid);
    claimedChildIds.add(rootId);
    claimedChildIds.add(childContId);
  }

  // 1) Honor explicit VLM labelTextIds container bindings (resolving nested child tab -> parent composite card!)
  //    Verify physical containment: if a mis-labeled OCR ID actually sits inside a DIFFERENT disjoint leaf container
  //    (zero overlap with `rootEl`), defer to Phase 2 so it binds to its true host card instead of stealing across cards!
  for (const [textElId, containerId] of explicitLabelContainerMap.entries()) {
    const rootId = resolveRootContainerId(containerId);
    const rootEl = elById.get(rootId);
    const textEl = elById.get(textElId);
    if (!textEl) continue;
    const canExplicitlyGroup = Boolean(
      rootEl &&
        rootEl.kind === 'shape' &&
        !isScrimShape(rootEl) &&
        !rootEl.id.startsWith('bp_frame_') &&
        !rootEl.id.startsWith('bp_offline_') &&
        rootEl.w > 28 &&
        rootEl.h >= 24 &&
        !(rootEl.w >= 880 && rootEl.h >= 540),
    );
    if (!containerIds.has(rootId) && !explicitParents.has(rootId) && !canExplicitlyGroup) continue;
    if (rootEl) {
      const tCx = textEl.x + textEl.w * 0.5;
      const tCy = textEl.y + textEl.h * 0.5;
      const tArea = Math.max(1, textEl.w * textEl.h);
      const rIx = Math.max(0, Math.min(textEl.x + textEl.w, rootEl.x + rootEl.w) - Math.max(textEl.x, rootEl.x));
      const rIy = Math.max(0, Math.min(textEl.y + textEl.h, rootEl.y + rootEl.h) - Math.max(textEl.y, rootEl.y));
      const inRoot =
        (tCx >= rootEl.x - 4 && tCx <= rootEl.x + rootEl.w + 4 && tCy >= rootEl.y - 4 && tCy <= rootEl.y + rootEl.h + 4) ||
        (rIx * rIy) / tArea >= 0.25;
      if (!inRoot) {
        const enclosedByOtherCard = leafContainers.some((alt) => {
          if (alt.id === rootId || (textEl.zIndex ?? 0) < (alt.zIndex ?? 0)) return false;
          if (textEl.w > alt.w + 24 || textEl.h > alt.h + 24) return false;
          if (tCx < alt.x + 2 || tCx > alt.x + alt.w - 2 || tCy < alt.y + 2 || tCy > alt.y + alt.h - 2) return false;
          const aIx = Math.max(0, Math.min(textEl.x + textEl.w, alt.x + alt.w) - Math.max(textEl.x, alt.x));
          const aIy = Math.max(0, Math.min(textEl.y + textEl.h, alt.y + alt.h) - Math.max(textEl.y, alt.y));
          return (aIx * aIy) / tArea >= 0.5;
        });
        if (enclosedByOtherCard) continue;
      }
    }
    const gid = `vlm_grp_${rootId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    groupAssignments.set(rootId, gid);
    groupAssignments.set(textElId, gid);
    claimedChildIds.add(rootId);
    claimedChildIds.add(textElId);
  }

  // 2) Geometrically bind all enclosed children (text, icons, framed photos, nested shapes) into their host card
  for (const card of leafContainers) {
    const gid =
      groupAssignments.get(card.id) || `card_grp_${card.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const kids: FreeformElement[] = [];
    for (const el of elements) {
      if (el.id === card.id || claimedChildIds.has(el.id)) continue;
      if (isScrimShape(el) || el.id.startsWith('bp_frame_')) continue;
      if ((el.zIndex ?? 0) < (card.zIndex ?? 0)) continue;
      if (el.kind === 'image' && isEdgeSplitOrFullBleedPhoto(el)) continue;
      if (el.kind === 'shape' && el.w * el.h >= card.w * card.h * 0.65) continue;
      const cx = el.x + el.w * 0.5;
      const cy = el.y + el.h * 0.5;
      const centerInside =
        cx >= card.x + 2 &&
        cx <= card.x + card.w - 2 &&
        cy >= card.y + 2 &&
        cy <= card.y + card.h - 2;
      if (!centerInside) continue;
      if (el.w > card.w + 24 || el.h > card.h + 24) continue;
      // Do NOT auto-absorb a `vlm_cont_*` shape into an unrelated overlapping banner/card when it belongs
      // to an explicit VLM `styleGroup` whose other peer shapes sit outside ANY enclosing card/container!
      // (Matches `inferSpatialChildParentLinks`: when every peer sits inside its own enclosing card — e.g.
      // 3 card accent tabs across 3 sibling cards — allow each tab to group into its respective card.)
      if (el.id.startsWith('vlm_cont_') && effectiveStyleGroupMap) {
        const sgTag = effectiveStyleGroupMap.get(el.id)?.trim().toLowerCase();
        if (sgTag) {
          const peers = styleGroupPeersByTag.get(sgTag) || [];
          const hasPeerOutsideAnyCard = peers.some((peer) => {
            if (peer.id === el.id || peer.id === card.id) return false;
            if (effectiveChildParentMap.has(peer.id) || groupAssignments.has(peer.id)) return false;
            const pCx = peer.x + peer.w * 0.5;
            const pCy = peer.y + peer.h * 0.5;
            const enclosedBySomeCard = leafContainers.some(
              (c) =>
                c.id !== peer.id &&
                (peer.zIndex ?? 0) >= (c.zIndex ?? 0) &&
                !(peer.kind === 'shape' && peer.w * peer.h >= c.w * c.h * 0.65) &&
                peer.w <= c.w + 24 &&
                peer.h <= c.h + 24 &&
                pCx >= c.x + 2 &&
                pCx <= c.x + c.w - 2 &&
                pCy >= c.y + 2 &&
                pCy <= c.y + c.h - 2,
            );
            return !enclosedBySomeCard;
          });
          if (hasPeerOutsideAnyCard) continue;
        }
      }
      kids.push(el);
    }
    if (kids.length >= 1) {
      groupAssignments.set(card.id, gid);
      claimedChildIds.add(card.id);
      for (const k of kids) {
        groupAssignments.set(k.id, gid);
        claimedChildIds.add(k.id);
      }
    }
  }

  return elements.map((el) => {
    const gid = groupAssignments.get(el.id);
    return gid ? { ...el, groupId: gid } : el;
  });
}

/**
 * Bordered Parent Frame Inset Guard for `framed-photo` images:
 * When a `framed-photo` image sits above a bordered parent container (`borderWidthPx >= 1`, `borderHex` present),
 * clamp its rect strictly inside `parent + Math.ceil(parent.borderWidthPx)` whenever it touches or overlaps
 * the parent frame's border edges so the frame stroke stays cleanly visible on all 4 sides.
 */
export function clampFramedPhotoInsideBorderedParent(
  photoRect: { x: number; y: number; w: number; h: number },
  parentEl: FreeformElement | undefined,
  assetZ: number,
  layoutRole: FreeformElement['layoutRole'],
): { x: number; y: number; w: number; h: number } {
  if (
    layoutRole !== 'framed-photo' ||
    !parentEl ||
    parentEl.kind !== 'shape' ||
    (parentEl.borderWidthPx ?? 0) < 1 ||
    !parentEl.borderHex ||
    assetZ <= (parentEl.zIndex ?? 0)
  ) {
    return photoRect;
  }
  const inset = Math.ceil(parentEl.borderWidthPx!);
  const minInnerL = Math.round(parentEl.x) + inset;
  const maxInnerR = Math.round(parentEl.x + parentEl.w) - inset;
  const minInnerT = Math.round(parentEl.y) + inset;
  const maxInnerB = Math.round(parentEl.y + parentEl.h) - inset;
  if (maxInnerR - minInnerL < 16 || maxInnerB - minInnerT < 16) return photoRect;

  const px = Math.round(photoRect.x);
  const py = Math.round(photoRect.y);
  const pw = Math.round(photoRect.w);
  const ph = Math.round(photoRect.h);
  const ix = Math.max(0, Math.min(px + pw, parentEl.x + parentEl.w) - Math.max(px, parentEl.x));
  const iy = Math.max(0, Math.min(py + ph, parentEl.y + parentEl.h) - Math.max(py, parentEl.y));
  if ((ix * iy) / Math.max(1, pw * ph) < 0.7) return photoRect;

  if (px >= minInnerL && px + pw <= maxInnerR && py >= minInnerT && py + ph <= maxInnerB) {
    return photoRect;
  }
  const curL = Math.max(px, minInnerL);
  const curR = Math.min(px + pw, maxInnerR);
  const curT = Math.max(py, minInnerT);
  const curB = Math.min(py + ph, maxInnerB);
  if (curR - curL < 16 || curB - curT < 16) return photoRect;
  return { x: curL, y: curT, w: curR - curL, h: curB - curT };
}

/**
 * Un-snapped Photo-Mat Symmetrization:
 * When a decorative photo-mat container (shadowed or white/bordered mat wrapping a single `framed-photo`
 * child with zero enclosed text/widgets) did NOT caliper-snap cleanly while its child photo DID snap,
 * re-center and symmetrize the mat around the snapped photo using the tighter measured border margin (`8..18px`).
 */
export function symmetrizeUnsnappedPhotoMatFrames(
  elements: FreeformElement[],
  options?: {
    snappedContainerIds?: ReadonlySet<string>;
    snappedAssetIds?: ReadonlySet<string>;
    explicitChildParentMap?: ReadonlyMap<string, string>;
  },
): number {
  let adjustedCount = 0;
  for (const mat of elements) {
    if (
      mat.kind !== 'shape' ||
      isScrimShape(mat) ||
      mat.id.startsWith('bp_frame_') ||
      mat.id.startsWith('bp_offline_') ||
      (mat.bleedMode && mat.bleedMode !== 'none') ||
      (typeof mat.rotationDeg === 'number' && Math.abs(mat.rotationDeg) >= 0.5)
    ) {
      continue;
    }
    if (options?.snappedContainerIds?.has(mat.id)) continue;

    const hasMatVisual =
      Boolean(mat.shadow) ||
      ((mat.borderWidthPx ?? 0) >= 1 && Boolean(mat.borderHex)) ||
      (Boolean(mat.fillHex) && hexLuma(mat.fillHex!) >= 220);
    if (!hasMatVisual) continue;

    const matArea = mat.w * mat.h;
    if (mat.w < 120 || mat.h < 90 || matArea <= 0) continue;

    const childPhotos = elements.filter((el) => {
      if (
        el.kind !== 'image' ||
        el.layoutRole !== 'framed-photo' ||
        el.transparentAsset ||
        (el.zIndex ?? 0) <= (mat.zIndex ?? 0)
      ) {
        return false;
      }
      if (options?.explicitChildParentMap?.get(el.id) === mat.id) return true;
      const photoArea = Math.max(1, el.w * el.h);
      const ix = Math.max(0, Math.min(el.x + el.w, mat.x + mat.w) - Math.max(el.x, mat.x));
      const iy = Math.max(0, Math.min(el.y + el.h, mat.y + mat.h) - Math.max(el.y, mat.y));
      return (ix * iy) / photoArea >= 0.85;
    });
    if (childPhotos.length !== 1) continue;
    const photo = childPhotos[0];
    if (options?.snappedAssetIds && !options.snappedAssetIds.has(photo.id)) continue;

    const photoArea = photo.w * photo.h;
    if (photoArea < matArea * 0.65 || photoArea > matArea * 0.98) continue;

    // Abort if ANY text, chart, table, or other non-photo content element sits inside the mat
    const hasInnerTextOrWidget = elements.some((el) => {
      if (el.id === mat.id || el.id === photo.id) return false;
      if (el.kind !== 'text' && el.kind !== 'chart' && el.kind !== 'table') return false;
      const cx = el.x + el.w * 0.5;
      const cy = el.y + el.h * 0.5;
      return cx >= mat.x + 2 && cx <= mat.x + mat.w - 2 && cy >= mat.y + 2 && cy <= mat.y + mat.h - 2;
    });
    if (hasInnerTextOrWidget) continue;

    const marginL = photo.x - mat.x;
    const marginR = mat.x + mat.w - (photo.x + photo.w);
    const marginT = photo.y - mat.y;
    const marginB = mat.y + mat.h - (photo.y + photo.h);
    if (
      marginL < -2 ||
      marginR < -2 ||
      marginT < -2 ||
      marginB < -2 ||
      Math.max(marginL, marginR, marginT, marginB) > 48 ||
      Math.max(marginL, marginR, marginT, marginB) < 6
    ) {
      continue;
    }
    if (Math.abs(marginL - marginR) < 4 && Math.abs(marginT - marginB) < 4) continue;

    const hasPolaroidBottom = marginB >= Math.max(40, marginT * 2.0);
    const candidateMargins = (hasPolaroidBottom ? [marginL, marginR, marginT] : [marginL, marginR, marginT, marginB]).filter(
      (m) => m >= 4,
    );
    const tightMargin =
      candidateMargins.length > 0 ? Math.min(...candidateMargins) : Math.min(marginL, marginR);
    const targetPad = clamp(Math.round(tightMargin), 8, 18);

    const maxSafePadX = Math.max(0, Math.floor(Math.min(photo.x, 1280 - (photo.x + photo.w))));
    const maxSafePadY = Math.max(0, Math.floor(Math.min(photo.y, 720 - (photo.y + photo.h))));
    const padX = Math.min(targetPad, maxSafePadX);
    const padY = Math.min(targetPad, maxSafePadY);
    const finalPadX = hasPolaroidBottom ? padX : Math.min(padX, padY);
    const finalPadY = hasPolaroidBottom ? padY : finalPadX;

    const nextX = Math.round(photo.x - finalPadX);
    const nextW = Math.round(photo.w + finalPadX * 2);
    const nextY = Math.round(photo.y - finalPadY);
    const nextH = hasPolaroidBottom
      ? Math.round(Math.min(720 - nextY, photo.h + finalPadY + marginB))
      : Math.round(photo.h + finalPadY * 2);

    if (nextX !== mat.x || nextY !== mat.y || nextW !== mat.w || nextH !== mat.h) {
      mat.x = nextX;
      mat.y = nextY;
      mat.w = nextW;
      mat.h = nextH;
      adjustedCount++;
    }
  }
  return adjustedCount;
}

/**
 * Sibling Inset Photo Clearance for Native Charts inside Enclosing Cards:
 * When a native `chart` shares an enclosing card with a smaller sibling non-bleed image (`framed-photo`
 * or inset asset whose area is `< 45%` of the chart's area) and the two overlap, trim the chart's width
 * or height along a single edge cleanly (`>= 8px` gap) choosing the valid trim that retains maximum chart
 * area. If the chart's non-snapped VLM `approxBox` is already clear of sibling photos, leave it untouched.
 */
export function clearChartsFromSiblingInsetPhotos(
  elements: FreeformElement[],
  extraInsetBoxes?: ReadonlyArray<{ x: number; y: number; w: number; h: number }>,
): number {
  const candidateCards = elements.filter(
    (el) =>
      el.kind === 'shape' &&
      !isScrimShape(el) &&
      !el.id.startsWith('bp_frame_inner_canvas') &&
      el.w < 1100 &&
      el.h < 660 &&
      (el.layoutRole === 'card-container' || el.id.startsWith('vlm_cont_card_') || isCardShape(el)),
  );
  if (candidateCards.length === 0) return 0;

  const insetPhotoBoxes: Array<{ x: number; y: number; w: number; h: number }> = elements
    .filter(
      (el) =>
        el.kind === 'image' &&
        !el.svgMarkup &&
        el.w >= 48 &&
        el.h >= 48 &&
        (!el.bleedMode || el.bleedMode === 'none') &&
        !isEdgeSplitOrFullBleedPhoto(el),
    )
    .map((el) => ({ x: el.x, y: el.y, w: el.w, h: el.h }));
  if (extraInsetBoxes && extraInsetBoxes.length > 0) {
    for (const box of extraInsetBoxes) {
      if (box.w >= 48 && box.h >= 48) insetPhotoBoxes.push(box);
    }
  }
  if (insetPhotoBoxes.length === 0) return 0;

  const GAP = 8;
  let trimmed = 0;
  for (const chart of elements) {
    if (chart.kind !== 'chart' || !chart.chart) continue;
    const chartZ = chart.zIndex ?? 6;
    const card = candidateCards
      .filter(
        (c) =>
          (c.zIndex ?? 0) <= chartZ &&
          c.x <= chart.x + 8 &&
          c.y <= chart.y + 8 &&
          c.x + c.w >= chart.x + chart.w - 8 &&
          c.y + c.h >= chart.y + chart.h - 8,
      )
      .sort((a, b) => a.w * a.h - b.w * b.h)[0];
    if (!card) continue;

    let chartChanged = false;
    for (const img of insetPhotoBoxes) {
      const imgCx = img.x + img.w * 0.5;
      const imgCy = img.y + img.h * 0.5;
      if (
        imgCx < card.x - 4 ||
        imgCx > card.x + card.w + 4 ||
        imgCy < card.y - 4 ||
        imgCy > card.y + card.h + 4
      ) {
        continue;
      }
      const chartArea = Math.max(1, chart.w * chart.h);
      if (img.w * img.h >= chartArea * 0.45) continue;

      const ovX = Math.min(chart.x + chart.w, img.x + img.w) - Math.max(chart.x, img.x);
      const ovY = Math.min(chart.y + chart.h, img.y + img.h) - Math.max(chart.y, img.y);
      if (ovX <= 0 || ovY <= 0) continue;

      const candidates: Array<{ x: number; y: number; w: number; h: number }> = [];
      // Trim bottom when inset photo sits in the lower band / bottom corner
      if (img.y > chart.y + chart.h * 0.5) {
        const nextH = Math.round(img.y - GAP - chart.y);
        if (nextH >= 140 && nextH >= chart.h * 0.48) {
          candidates.push({ x: chart.x, y: chart.y, w: chart.w, h: nextH });
        }
      }
      // Trim top when inset photo sits in the upper band / top corner
      if (img.y + img.h < chart.y + chart.h * 0.5) {
        const nextY = Math.round(img.y + img.h + GAP);
        const nextH = chart.y + chart.h - nextY;
        if (nextH >= 140 && nextH >= chart.h * 0.48) {
          candidates.push({ x: chart.x, y: nextY, w: chart.w, h: nextH });
        }
      }
      // Trim right when inset photo sits on the right side / corner
      if (img.x > chart.x + chart.w * 0.45) {
        const nextW = Math.round(img.x - GAP - chart.x);
        if (nextW >= 180 && nextW >= chart.w * 0.5) {
          candidates.push({ x: chart.x, y: chart.y, w: nextW, h: chart.h });
        }
      }
      // Trim left when inset photo sits on the left side / corner
      if (img.x + img.w < chart.x + chart.w * 0.55) {
        const nextX = Math.round(img.x + img.w + GAP);
        const nextW = chart.x + chart.w - nextX;
        if (nextW >= 180 && nextW >= chart.w * 0.5) {
          candidates.push({ x: nextX, y: chart.y, w: nextW, h: chart.h });
        }
      }

      if (candidates.length === 0) continue;
      candidates.sort((a, b) => b.w * b.h - a.w * a.h);
      const best = candidates[0];
      chart.x = best.x;
      chart.y = best.y;
      chart.w = best.w;
      chart.h = best.h;
      chartChanged = true;
    }
    if (chartChanged) trimmed++;
  }
  return trimmed;
}

/**
 * Translates small adjacent decorative accent shapes (`w <= 36`, e.g. `kicker_slash` parallelograms/bars)
 * sitting immediately beside a header pill's original right (or left) edge whenever the pill widens,
 * preventing the decorative accent from getting trapped behind the widened pill's text.
 */
export function shiftAdjacentHeaderPillDecorations(
  elements: FreeformElement[],
  pillEl: FreeformElement,
  origPillLeft: number,
  origPillRight: number,
  opts?: { minLeft?: number; maxRight?: number; skipElementIds?: ReadonlySet<string> },
): number {
  const deltaRight = pillEl.x + pillEl.w - origPillRight;
  const deltaLeft = origPillLeft - pillEl.x;
  if (deltaRight <= 0 && deltaLeft <= 0) return 0;

  const pillTop = pillEl.y;
  const pillBot = pillEl.y + pillEl.h;
  const origPillW = Math.max(1, origPillRight - origPillLeft);
  const minLeft = opts?.minLeft ?? 16;
  const maxRight = opts?.maxRight ?? 1264;
  let shifted = 0;

  for (const el of elements) {
    if (el === pillEl || el.id === pillEl.id) continue;
    if (opts?.skipElementIds?.has(el.id)) continue;
    const isDecorShape =
      el.kind === 'shape' || (el.kind === 'line' && el.lineDirection === 'vertical');
    if (!isDecorShape) continue;
    if (isScrimShape(el) || el.id.startsWith('bp_frame_') || el.id.startsWith('bp_offline_')) continue;
    if (el.w > 36 || el.h > pillEl.h + 24) continue;
    const vOv = Math.min(pillBot, el.y + el.h) - Math.max(pillTop, el.y);
    if (vOv < Math.min(pillEl.h, el.h) * 0.4) continue;

    if (
      deltaRight > 0 &&
      Math.abs(el.x - origPillRight) <= 24 &&
      el.x >= origPillLeft + Math.min(origPillW * 0.65, origPillW - 12)
    ) {
      const nextX = Math.min(Math.round(el.x + deltaRight), Math.max(el.x, maxRight - el.w));
      if (nextX !== el.x) {
        el.x = nextX;
        shifted++;
      }
    } else if (
      deltaLeft > 0 &&
      Math.abs(el.x + el.w - origPillLeft) <= 24 &&
      el.x + el.w <= origPillRight - Math.min(origPillW * 0.65, origPillW - 12)
    ) {
      const nextX = Math.max(minLeft, Math.min(el.x, Math.round(el.x - deltaLeft)));
      if (nextX !== el.x) {
        el.x = nextX;
        shifted++;
      }
    }
  }
  return shifted;
}

export interface NestedPillRightBadgeBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface NestedPillRightBadgeLayoutResult {
  pillChanged: boolean;
  origPillLeft: number;
  origPillRight: number;
  leftmostBadgeX: number;
  maxTextRight: number;
}

/**
 * Widens a single-line header pill to reserve space for compact nested right-flank sub-badges
 * (`w <= 56 && h <= 56`), locks each badge into the pill's right inset (vertically centered),
 * and returns the strict right bound (`leftmostBadgeX - 6`) for left-aligned pill text.
 */
export function layoutHeaderPillWithNestedRightBadges(args: {
  pill: { x: number; y: number; w: number; h: number };
  badges: NestedPillRightBadgeBox[];
  textX: number;
  textVisualW: number;
  fontSizePx: number;
  minAllowedLeft: number;
  maxAllowedRight: number;
}): NestedPillRightBadgeLayoutResult | null {
  const { pill, badges, textX, textVisualW, fontSizePx, minAllowedLeft, maxAllowedRight } = args;
  if (badges.length === 0) return null;

  const origPillLeft = pill.x;
  const origPillRight = pill.x + pill.w;
  const badgeGap = 10;
  const interBadgeGap = 4;
  const maxBadgeH = Math.max(...badges.map((b) => b.h));
  const insetRight = clamp(Math.round((pill.h - maxBadgeH) * 0.5), 4, 12);
  const totalBadgesW =
    badges.reduce((sum, b) => sum + b.w, 0) + Math.max(0, badges.length - 1) * interBadgeGap;
  const textLeftPad = clamp(Math.round(Math.max(10, textX - pill.x)), 10, 24);
  const textBreathing = Math.min(18, Math.max(8, Math.round(fontSizePx * 0.35)));
  const neededPillW = Math.ceil(
    textLeftPad + textVisualW + textBreathing + badgeGap + totalBadgesW + insetRight,
  );

  let pillChanged = false;
  if (neededPillW > pill.w) {
    const grow = Math.min(128, neededPillW - pill.w);
    const maxGrowRight = Math.max(0, maxAllowedRight - origPillRight);
    const maxGrowLeft = Math.max(0, origPillLeft - minAllowedLeft);
    const growRight = Math.min(grow, maxGrowRight);
    const growLeft = Math.min(grow - growRight, maxGrowLeft);
    const nextPillW = Math.min(1180, pill.w + growLeft + growRight);
    if (nextPillW > pill.w) {
      pill.x = Math.max(minAllowedLeft, origPillLeft - growLeft);
      pill.w = Math.min(nextPillW, Math.max(pill.w, maxAllowedRight - pill.x));
      pillChanged = pill.x !== origPillLeft || pill.x + pill.w !== origPillRight;
    }
  }

  const orderedRightToLeft = [...badges].sort((a, b) => b.x - a.x);
  let cursorRight = pill.x + pill.w - insetRight;
  let leftmostBadgeX = cursorRight;
  for (const badge of orderedRightToLeft) {
    badge.x = Math.max(Math.round(pill.x + 4), Math.round(cursorRight - badge.w));
    badge.y = Math.round(pill.y + (pill.h - badge.h) * 0.5);
    leftmostBadgeX = Math.min(leftmostBadgeX, badge.x);
    cursorRight = badge.x - interBadgeGap;
  }

  return {
    pillChanged,
    origPillLeft,
    origPillRight,
    leftmostBadgeX,
    maxTextRight: leftmostBadgeX - 6,
  };
}

/**
 * True when a non-feathered single-edge bleed photo (`full-left`/`full-right`/`full-top`/`full-bottom`)
 * overlaps a sibling foreground photo (collage layout), making its free interior edge(s) eligible for
 * caliper refinement while its canvas-bleed edge(s) remain locked.
 */
export function isOverlappingCollageBleedPhoto(
  fa: Pick<PlannedForegroundAsset, 'id' | 'source' | 'kind' | 'bleedMode' | 'edgeFade' | 'approxBox'>,
  allAssets: ReadonlyArray<Pick<PlannedForegroundAsset, 'id' | 'source' | 'kind' | 'approxBox'>>,
): boolean {
  if (fa.source === 'svg-icon' || fa.kind === 'illustration-cutout' || fa.kind === 'small-icon') {
    return false;
  }
  if (
    fa.bleedMode !== 'full-left' &&
    fa.bleedMode !== 'full-right' &&
    fa.bleedMode !== 'full-top' &&
    fa.bleedMode !== 'full-bottom'
  ) {
    return false;
  }
  const hasFeather = Boolean(
    fa.edgeFade?.left?.mode === 'fade' ||
      fa.edgeFade?.right?.mode === 'fade' ||
      fa.edgeFade?.top?.mode === 'fade' ||
      fa.edgeFade?.bottom?.mode === 'fade',
  );
  if (hasFeather || !fa.approxBox || fa.approxBox.w < 96 || fa.approxBox.h < 96) return false;
  const faRight = fa.approxBox.x + fa.approxBox.w;
  const faBot = fa.approxBox.y + fa.approxBox.h;
  return allAssets.some((other) => {
    if (other === fa || other.id === fa.id) return false;
    if (other.source === 'svg-icon' || other.kind === 'illustration-cutout' || other.kind === 'small-icon') {
      return false;
    }
    const ob = other.approxBox;
    if (!ob || ob.w < 96 || ob.h < 96) return false;
    const ix = Math.max(0, Math.min(faRight, ob.x + ob.w) - Math.max(fa.approxBox.x, ob.x));
    const iy = Math.max(0, Math.min(faBot, ob.y + ob.h) - Math.max(fa.approxBox.y, ob.y));
    return ix >= 8 && iy >= 8;
  });
}

/**
 * Locks canvas-anchored bleed edge(s) to their declared bleed boundary while adopting
 * caliper-snapped coordinates strictly on free interior edge(s).
 */
export function clampBleedEdgesOnSnappedBox(
  approxBox: { x: number; y: number; w: number; h: number },
  snappedBox: { x: number; y: number; w: number; h: number },
  bleedMode?: PlannedForegroundAsset['bleedMode'],
): { x: number; y: number; w: number; h: number } {
  if (!bleedMode || bleedMode === 'none') return { ...snappedBox };
  if (bleedMode === 'full-canvas') return { ...approxBox };
  const origX0 = clamp(Math.round(approxBox.x), 0, 1264);
  const origY0 = clamp(Math.round(approxBox.y), 0, 704);
  const origX1 = clamp(Math.round(approxBox.x + approxBox.w), origX0 + 16, 1280);
  const origY1 = clamp(Math.round(approxBox.y + approxBox.h), origY0 + 16, 720);

  let x0 = clamp(Math.round(snappedBox.x), 0, 1264);
  let y0 = clamp(Math.round(snappedBox.y), 0, 704);
  let x1 = clamp(Math.round(snappedBox.x + snappedBox.w), x0 + 16, 1280);
  let y1 = clamp(Math.round(snappedBox.y + snappedBox.h), y0 + 16, 720);

  if (bleedMode === 'full-left') {
    x0 = origX0 <= 12 ? 0 : origX0;
    if (origY0 <= 12) y0 = 0;
    if (origY1 >= 708) y1 = 720;
  } else if (bleedMode === 'full-right') {
    x1 = origX1 >= 1268 ? 1280 : origX1;
    if (origY0 <= 12) y0 = 0;
    if (origY1 >= 708) y1 = 720;
  } else if (bleedMode === 'full-top') {
    y0 = origY0 <= 12 ? 0 : origY0;
    if (origX0 <= 12) x0 = 0;
    if (origX1 >= 1268) x1 = 1280;
  } else if (bleedMode === 'full-bottom') {
    y1 = origY1 >= 708 ? 720 : origY1;
    if (origX0 <= 12) x0 = 0;
    if (origX1 >= 1268) x1 = 1280;
  }

  if (x1 - x0 < 16 || y1 - y0 < 16) return { ...approxBox };
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Horizontally centers a native radial chart (`pie` / `doughnut`) inside its tightest enclosing
 * `card-container` whenever no horizontal sibling shares its vertical band inside that card
 * and its left/right padding is strongly asymmetric (`|padL - padR| >= 16` with `padL < 12` or `padR < 12`).
 * Any floating center-hole text labels inside the radial chart shift in lockstep.
 */
export function centerRadialChartsInEnclosingCards(elements: FreeformElement[]): number {
  let centered = 0;
  const candidateCards = elements.filter(
    (el) =>
      el.kind === 'shape' &&
      !isScrimShape(el) &&
      !el.id.startsWith('bp_frame_inner_canvas') &&
      el.w < 1100 &&
      el.h < 660 &&
      (el.layoutRole === 'card-container' || el.id.startsWith('vlm_cont_card_') || isCardShape(el)),
  );
  if (candidateCards.length === 0) return 0;

  for (const chart of elements) {
    if (chart.kind !== 'chart' || !chart.chart) continue;
    if (chart.chart.type !== 'pie' && chart.chart.type !== 'doughnut') continue;

    const chartZ = chart.zIndex ?? 6;
    const enclosingCards = candidateCards
      .filter(
        (card) =>
          (card.zIndex ?? 0) <= chartZ &&
          card.w > chart.w + 8 &&
          card.x <= chart.x + 8 &&
          card.y <= chart.y + 8 &&
          card.x + card.w >= chart.x + chart.w - 8 &&
          card.y + card.h >= chart.y + chart.h - 8,
      )
      .sort((a, b) => a.w * a.h - b.w * b.h);
    const card = enclosingCards[0];
    if (!card) continue;

    const padL = chart.x - card.x;
    const padR = card.x + card.w - (chart.x + chart.w);
    if (Math.abs(padL - padR) < 16 || (padL >= 12 && padR >= 12)) continue;

    const chartCx = chart.x + chart.w * 0.5;
    const chartCy = chart.y + chart.h * 0.5;
    const centerHoleTexts = elements.filter((el) => {
      if (el.kind !== 'text' || el.verticalText || !(el.text || '').trim()) return false;
      const txc = el.x + el.w * 0.5;
      const tyc = el.y + el.h * 0.5;
      return (
        Math.abs(txc - chartCx) < chart.w * 0.32 &&
        Math.abs(tyc - chartCy) < chart.h * 0.32 &&
        el.w <= chart.w * 0.72 &&
        el.h <= chart.h * 0.55
      );
    });
    const centerHoleSet = new Set(centerHoleTexts);

    const hasHorizontalSiblingInCard = elements.some((el) => {
      if (el === chart || el === card || isScrimShape(el) || centerHoleSet.has(el)) return false;
      if (
        el.kind !== 'text' &&
        el.kind !== 'chart' &&
        el.kind !== 'table' &&
        !(el.kind === 'image' && el.w < card.w * 0.85)
      ) {
        return false;
      }
      const ex = el.x + el.w * 0.5;
      const ey = el.y + el.h * 0.5;
      if (ex < card.x - 4 || ex > card.x + card.w + 4 || ey < card.y - 4 || ey > card.y + card.h + 4) {
        return false;
      }
      const vOv = Math.min(chart.y + chart.h, el.y + el.h) - Math.max(chart.y, el.y);
      return vOv > Math.max(12, Math.min(chart.h, el.h) * 0.25);
    });
    if (hasHorizontalSiblingInCard) continue;

    const nextX = card.x + Math.round((card.w - chart.w) / 2);
    const dx = nextX - chart.x;
    if (dx === 0) continue;
    chart.x = nextX;
    for (const ct of centerHoleTexts) {
      ct.x = clamp(Math.round(ct.x + dx), card.x, Math.max(card.x, card.x + card.w - ct.w));
    }
    centered++;
  }
  return centered;
}

/**
 * Flush-Seam Closure for Adjacent Solid Vertical Accent Bars:
 * When a narrow solid vertical accent bar (`w <= 24`, height delta `<= 4px`, top delta `<= 3px`)
 * sits within `1..3px` of a solid card/panel's left or right edge (anti-alias caliper erosion gap),
 * close the `1..3px` slit cleanly, match `y` & `h`, and bind the bar to the panel's parent group.
 */
export function closeAdjacentAccentBarSeams(
  elements: FreeformElement[],
  explicitChildParentContainerMap?: Map<string, string>,
): number {
  const solidShapes = elements.filter(
    (s) =>
      s.kind === 'shape' &&
      !isScrimShape(s) &&
      !s.id.startsWith('bp_frame_') &&
      !s.id.startsWith('bp_offline_') &&
      !(typeof s.rotationDeg === 'number' && Math.abs(s.rotationDeg) >= 0.5) &&
      Boolean(s.fillHex) &&
      s.fill?.type !== 'none' &&
      (s.opacity ?? 1) >= 0.8 &&
      (s.fillAlpha ?? 1) >= 0.8,
  );

  let closedCount = 0;
  for (const bar of solidShapes) {
    if (
      bar.w < 2 ||
      bar.w > 24 ||
      bar.h < 36 ||
      bar.h < bar.w * 2 ||
      (bar.shapeKind && bar.shapeKind !== 'rect' && bar.shapeKind !== 'roundRect')
    ) {
      continue;
    }

    let bestPanel: FreeformElement | undefined;
    let bestSide: 'left' | 'right' | undefined;
    let bestGap = Infinity;
    for (const panel of solidShapes) {
      if (panel.id === bar.id) continue;
      if (panel.w < 64 || panel.h < 36 || panel.w <= bar.w * 2) continue;
      if (Math.abs(bar.y - panel.y) > 3 || Math.abs(bar.h - panel.h) > 4) continue;

      const leftGap = panel.x - (bar.x + bar.w);
      if (leftGap >= 1 && leftGap <= 3 && leftGap < bestGap) {
        bestGap = leftGap;
        bestPanel = panel;
        bestSide = 'left';
      }
      const rightGap = bar.x - (panel.x + panel.w);
      if (rightGap >= 1 && rightGap <= 3 && rightGap < bestGap) {
        bestGap = rightGap;
        bestPanel = panel;
        bestSide = 'right';
      }
    }
    if (!bestPanel || !bestSide) continue;

    if (bestSide === 'left') {
      bar.w = Math.round(bestPanel.x - bar.x);
    } else {
      const barRight = bar.x + bar.w;
      bar.x = Math.round(bestPanel.x + bestPanel.w);
      bar.w = Math.max(2, Math.round(barRight - bar.x));
    }
    bar.y = bestPanel.y;
    bar.h = bestPanel.h;

    if (explicitChildParentContainerMap && !explicitChildParentContainerMap.has(bar.id)) {
      explicitChildParentContainerMap.set(bar.id, bestPanel.id);
    }
    if (!bar.groupId && bestPanel.groupId) {
      bar.groupId = bestPanel.groupId;
    }
    closedCount++;
  }
  return closedCount;
}

/**
 * Identifies empty ghost `card` / `tab-block` / `pill` containers (and their child decorator containers)
 * whose enclosed Stage-0 OCR texts (or explicit `labelTextIds`) were 100% placed into `dropIdSet`
 * in Stage 1, leaving zero surviving text or media (photo/chart/table/svg-icon) inside them.
 * Intentionally blank decorative cards (0 Stage-0 OCR texts) and backing cards holding media are preserved.
 */
export function collectDroppedGhostContainerIds(params: {
  containers: PlannedNativeContainer[];
  measuredByKey: Map<string, MeasuredVlmRoi>;
  ocrBoxes: RawOcrTextBox[];
  dropIdSet: Set<string>;
  nativeCharts?: VisualSlidePlan['nativeCharts'];
  nativeTables?: VisualSlidePlan['nativeTables'];
  foregroundAssets?: VisualSlidePlan['foregroundAssets'];
}): Set<string> {
  const { containers, measuredByKey, ocrBoxes, dropIdSet, nativeCharts, nativeTables, foregroundAssets } = params;
  const prunedIds = new Set<string>();
  if (dropIdSet.size === 0 || containers.length === 0) return prunedIds;

  const ocrById = new Map<string, RawOcrTextBox>();
  for (const b of ocrBoxes) {
    ocrById.set(b.id.trim().toUpperCase(), b);
  }

  type Box = { x: number; y: number; w: number; h: number };
  const resolveContBox = (c: PlannedNativeContainer): Box => {
    const rawM = measuredByKey.get(`cont:${c.id}`);
    if (rawM?.snapped) {
      return {
        x: clamp(Math.round(rawM.x), 0, 1279),
        y: clamp(Math.round(rawM.y), 0, 719),
        w: clamp(Math.round(rawM.w), 1, 1280),
        h: clamp(Math.round(rawM.h), 1, 720),
      };
    }
    return {
      x: clamp(Math.round(c.approxBox.x), 0, 1279),
      y: clamp(Math.round(c.approxBox.y), 0, 719),
      w: clamp(Math.round(c.approxBox.w), 1, 1280),
      h: clamp(Math.round(c.approxBox.h), 1, 720),
    };
  };
  const contBoxById = new Map<string, Box>();
  for (const c of containers) {
    contBoxById.set(c.id, resolveContBox(c));
  }

  const mediaParentIds = new Set<string>();
  const mediaBoxes: Box[] = [];
  for (const nc of (nativeCharts || []).slice(0, 4)) {
    mediaBoxes.push(nc.approxBox);
  }
  for (const nt of (nativeTables || []).slice(0, 4)) {
    const m = measuredByKey.get(`table:${nt.id}`);
    mediaBoxes.push(m?.snapped ? m : nt.approxBox);
  }
  for (const fa of foregroundAssets || []) {
    if (fa.parentId) mediaParentIds.add(fa.parentId);
    const m = measuredByKey.get(`asset:${fa.id}`);
    mediaBoxes.push(m?.snapped ? m : fa.approxBox);
    for (const inst of fa.repeatedInstances || []) {
      mediaBoxes.push(inst);
    }
  }

  const boxHasMedia = (cid: string, box: Box): boolean => {
    if (mediaParentIds.has(cid)) return true;
    const boxArea = Math.max(1, box.w * box.h);
    for (const mb of mediaBoxes) {
      const mCx = mb.x + mb.w * 0.5;
      const mCy = mb.y + mb.h * 0.5;
      if (mCx >= box.x - 4 && mCx <= box.x + box.w + 4 && mCy >= box.y - 4 && mCy <= box.y + box.h + 4) {
        return true;
      }
      const ix = Math.max(0, Math.min(box.x + box.w, mb.x + mb.w) - Math.max(box.x, mb.x));
      const iy = Math.max(0, Math.min(box.y + box.h, mb.y + mb.h) - Math.max(box.y, mb.y));
      const inter = ix * iy;
      if (inter > 0 && inter >= 0.15 * Math.min(boxArea, Math.max(1, mb.w * mb.h))) {
        return true;
      }
    }
    return false;
  };

  // Map each container to its direct & descendant child labelTextIds
  const childContainersByParent = new Map<string, PlannedNativeContainer[]>();
  for (const c of containers) {
    if (c.parentId) {
      const arr = childContainersByParent.get(c.parentId) || [];
      arr.push(c);
      childContainersByParent.set(c.parentId, arr);
    }
  }
  const collectDescendantLabelIds = (cid: string, out: Set<string>, seen: Set<string>): void => {
    if (seen.has(cid)) return;
    seen.add(cid);
    for (const ch of childContainersByParent.get(cid) || []) {
      for (const tid of ch.labelTextIds || []) {
        const up = tid.trim().toUpperCase();
        const ob = ocrById.get(up);
        if (ob && ob.text.trim().length > 0) out.add(up);
      }
      collectDescendantLabelIds(ch.id, out, seen);
    }
  };

  const getAssociatedOcrIds = (c: PlannedNativeContainer, box: Box): Set<string> => {
    const ids = new Set<string>();
    for (const tid of c.labelTextIds || []) {
      const up = tid.trim().toUpperCase();
      const ob = ocrById.get(up);
      if (ob && ob.text.trim().length > 0) ids.add(up);
    }
    collectDescendantLabelIds(c.id, ids, new Set<string>());
    for (const b of ocrBoxes) {
      if (!b.text.trim()) continue;
      const cx = b.x + b.w * 0.5;
      const cy = b.y + b.h * 0.5;
      if (cx < box.x - 2 || cx > box.x + box.w + 2 || cy < box.y - 2 || cy > box.y + box.h + 2) {
        continue;
      }
      const ix = Math.max(0, Math.min(box.x + box.w, b.x + b.w) - Math.max(box.x, b.x));
      const iy = Math.max(0, Math.min(box.y + box.h, b.y + b.h) - Math.max(box.y, b.y));
      const bArea = Math.max(1, b.w * b.h);
      if ((ix * iy) / bArea >= 0.5) {
        ids.add(b.id.trim().toUpperCase());
      }
    }
    return ids;
  };

  const isGhostRootKind = (kind: PlannedNativeContainer['kind']): boolean =>
    kind === 'card' || kind === 'tab-block' || kind === 'pill';

  // Pass 1: Identify empty ghost cards / tab-blocks / pills whose Stage-0 OCR texts were 100% dropped
  for (const c of containers) {
    if (!isGhostRootKind(c.kind)) continue;
    const box = contBoxById.get(c.id)!;
    const isBackground =
      (c.zLayer ?? 2) <= 0 ||
      Boolean(c.bleedMode && c.bleedMode !== 'none') ||
      (box.y <= 4 && box.h >= 680) ||
      box.w * box.h >= 1280 * 720 * 0.45;
    if (isBackground) continue;
    if (boxHasMedia(c.id, box)) continue;
    const assocIds = getAssociatedOcrIds(c, box);
    if (assocIds.size === 0) continue;
    let allDropped = true;
    for (const id of assocIds) {
      if (!dropIdSet.has(id)) {
        allDropped = false;
        break;
      }
    }
    if (allDropped) {
      prunedIds.add(c.id);
    }
  }

  // Pass 2: Prune child decorators (explicit parentId or wholly enclosed inside a pruned ghost container)
  if (prunedIds.size > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const c of containers) {
        if (prunedIds.has(c.id)) continue;
        const box = contBoxById.get(c.id)!;
        if (boxHasMedia(c.id, box)) continue;
        const assocIds = getAssociatedOcrIds(c, box);
        const hasSurvivingText = Array.from(assocIds).some((id) => !dropIdSet.has(id));
        if (hasSurvivingText) continue;

        const parentPruned = Boolean(c.parentId && prunedIds.has(c.parentId));
        let enclosedInPruned = false;
        if (!parentPruned) {
          for (const pid of prunedIds) {
            const pBox = contBoxById.get(pid);
            if (!pBox) continue;
            if (
              box.w * box.h <= pBox.w * pBox.h + 1 &&
              box.x >= pBox.x - 6 &&
              box.x + box.w <= pBox.x + pBox.w + 6 &&
              box.y >= pBox.y - 6 &&
              box.y + box.h <= pBox.y + pBox.h + 6
            ) {
              enclosedInPruned = true;
              break;
            }
          }
        }
        if (parentPruned || enclosedInPruned) {
          prunedIds.add(c.id);
          changed = true;
        }
      }
    }
  }

  return prunedIds;
}

/**
 * Stage 2 -> 3 VLM-First Authoritative Assembler:
 *  - Consumes lossless `RawSlidePerceptionResult` (`T1..Tn`, `R1..Rm`, `canvasPalette`) + authoritative `VisualSlidePlan`
 *  - Calls `measureVlmRoisViaPython` ONCE to subpixel-snap VLM `nativeContainers` & `foregroundAssets`
 *  - Applies `textDirectives` (merges multi-line / split spans, drops VLM-vetoed signboard `T#`s,
 *    applies authoritative font family/weight/outline stroke while preserving exact OCR text + measured pixel coords/colors)
 *  - Batches all `svg-icon` items through `generateNativeSvgAssetsBatch` (1 call per slide, OOXML `<a:custGeom>`-safe)
 *  - Prepares `web-photo` & `i2i-sheet` slots and assigns native parent-child `groupId` hierarchy.
 */
export async function assembleSlideFromVlmPlan(
  params: VlmAuthorSlideParams,
): Promise<VlmAuthorAssemblyResult> {
  const {
    rawPerception,
    plan,
    referenceImageDataUrl,
    spec,
    deckTitle,
    slideIndex,
    designSystem: ds,
    aiConfig,
    enableWebSearch,
  } = params;

  const planIsDark = plan.backdropPlan.canvasPolarity === 'dark';
  const backgroundColor =
    plan.backdropPlan.innerBoardBox?.fillHex ||
    plan.backdropPlan.backgroundColorHex ||
    plan.backdropPlan.frameSpec?.innerCanvasHex ||
    rawPerception.dominantBgHex ||
    ds.palette.bg;

  const effectiveDs: DesignSystem = {
    ...ds,
    isDark: planIsDark,
    palette: {
      ...ds.palette,
      bg: backgroundColor,
      ...(planIsDark ? resolveDarkInkFallback(ds) : resolveLightInkFallback(ds)),
    },
  };

  const elements: FreeformElement[] = [];
  const plannedWebQueryByPanelId = new Map<string, string>();
  const plannedEdgeFadeByPanelId = new Map<string, PhotoEdgeFade>();
  const plannedBleedByPanelId = new Map<string, ElementBleedMode>();
  const plannedI2IAssets: PlannedForegroundAsset[] = [];
  const snappedAssetMetaById = new Map<
    string,
    { radiusPx?: number; borderHex?: string; borderWidthPx?: number; snapped: boolean; edgeDriftPx: number }
  >();
  let snappedAssetCount = 0;
  let nativeChartCount = 0;
  let nativeTableCount = 0;
  let usedSvgIcons = 0;
  let measuredInnerBoardBox:
    | { x: number; y: number; w: number; h: number; fillHex?: string; borderHex?: string }
    | undefined = plan.backdropPlan.innerBoardBox
    ? { ...plan.backdropPlan.innerBoardBox }
    : undefined;

  // ── 1) Subpixel Caliper Measurement for VLM nativeContainers, nativeCharts, nativeTables & eligible foregroundAssets ──
  const vlmDropContainerIds = new Set(
    ((plan as { dropContainerIds?: string[] }).dropContainerIds || [])
      .map((id) => id.trim())
      .filter(Boolean),
  );
  const vlmDropContainerIdsUpper = new Set(
    Array.from(vlmDropContainerIds).map((id) => id.toUpperCase()),
  );
  const isVlmDroppedContainerId = (id: string): boolean => {
    const clean = id.trim();
    return vlmDropContainerIds.has(clean) || vlmDropContainerIdsUpper.has(clean.toUpperCase());
  };
  const vlmDropOcrIds = new Set(
    (plan.textDirectives?.dropIds || []).map((id) => id.trim()).filter(Boolean),
  );
  const vlmDropOcrIdsUpper = new Set(
    [...(plan.textDirectives?.dropIds || []), ...(plan.dropTextIds || [])]
      .map((id) => id.trim().toUpperCase())
      .filter(Boolean),
  );

  const rawNativeContainers: PlannedNativeContainer[] = [...(plan.nativeContainers || [])];
  // Promote legacy nativeVectors (except 'grid' and 'polyline') if not already covered by nativeContainers
  for (const nv of plan.nativeVectors || []) {
    if (nv.kind === 'grid' || nv.kind === 'polyline') continue;
    const dup = rawNativeContainers.some((c) => rectsIou2d(c.approxBox, nv.approxBox) >= 0.6);
    if (!dup) {
      rawNativeContainers.push({
        id: nv.id,
        kind: nv.kind === 'pill' ? 'pill' : nv.kind === 'line' ? 'line' : 'card',
        approxBox: nv.approxBox,
        fillHex: nv.fillHex || nv.colorHint,
        borderHex: nv.borderHex,
        borderWidthPx: nv.borderWidthPx,
        radiusPx: nv.radiusPx,
        opacity: nv.opacity,
        description: nv.description,
      });
    }
  }
  const nativeContainers: PlannedNativeContainer[] = rawNativeContainers.filter(
    (c) => !isVlmDroppedContainerId(c.id),
  );

  const preSnapNativeTableBoxes = (plan.nativeTables || [])
    .slice(0, 4)
    .filter((nt) => Array.isArray(nt.rows) && nt.rows.length > 0)
    .map((nt) => nt.approxBox);
  const nonTableTrappedForegroundAssets = (plan.foregroundAssets || []).filter(
    (fa) => !isBoxContainedInNativeTables(fa.approxBox, preSnapNativeTableBoxes, 0.65),
  );

  const shouldSkipForegroundRoiSnap = (fa: PlannedForegroundAsset): boolean => {
    if (fa.source === 'svg-icon') return false;
    // NEVER Sobel-snap cutouts, single-hero edge-bleeding panels, or feathered photos as rectangular `'panel'`!
    // Overlapping collage bleed photos (`full-left`/`full-right`/`full-top`/`full-bottom` overlapping a sibling
    // foreground photo) refine strictly their free interior edge(s) while locking declared bleed edge(s).
    if (fa.kind === 'illustration-cutout') return true;
    const hasFeather = Boolean(
      fa.edgeFade?.left?.mode === 'fade' ||
        fa.edgeFade?.right?.mode === 'fade' ||
        fa.edgeFade?.top?.mode === 'fade' ||
        fa.edgeFade?.bottom?.mode === 'fade',
    );
    if (hasFeather) return true;
    if (fa.bleedMode && fa.bleedMode !== 'none') {
      if (!isOverlappingCollageBleedPhoto(fa, nonTableTrappedForegroundAssets)) return true;
    }
    if (
      fa.source === 'i2i-sheet' &&
      (fa.kind === 'small-icon' ||
        Math.min(fa.approxBox.w, fa.approxBox.h) < 48 ||
        (fa.repeatedInstances !== undefined && fa.repeatedInstances.length >= 2))
    ) {
      return true;
    }
    return false;
  };

  const roiSpecs: VlmRoiSpec[] = [];
  for (const c of nativeContainers) {
    const isHollow = c.fillAlpha === 0;
    const isGradient = Boolean(c.fillGradient);
    const isLineOrConn =
      c.kind === 'line' || c.kind === 'dashed-line' || c.kind === 'arrow-line' || c.kind === 'connector';
    // NEVER pass `c.borderHex` as `colorHint` when `c.fillAlpha === 0` (hollow outline shapes)!
    const colorHint = isHollow
      ? undefined
      : isLineOrConn
        ? c.borderHex || c.fillHex
        : c.fillHex;
    roiSpecs.push({
      id: `cont:${c.id}`,
      kind: c.kind === 'homePlate' ? 'chevron' : c.kind,
      x: c.approxBox.x,
      y: c.approxBox.y,
      w: c.approxBox.w,
      h: c.approxBox.h,
      ...(colorHint ? { colorHint } : {}),
      ...(isHollow ? { hollow: true } : {}),
      ...(isGradient ? { isGradient: true } : {}),
      ...(c.bleedMode ? { bleedMode: c.bleedMode } : {}),
    });
  }
  // Borderless native charts inside cards lack their own hard pixel box, so do NOT run `kind: 'panel'`
  // ROI edge-caliper snapping on `chart:*` (snapping expands charts onto the outer card border and
  // collides with sibling inset photos). Trust VLM `nc.approxBox` + sibling-photo clearance instead.
  for (const nt of (plan.nativeTables || []).slice(0, 4)) {
    roiSpecs.push({
      id: `table:${nt.id}`,
      kind: 'card',
      x: nt.approxBox.x,
      y: nt.approxBox.y,
      w: nt.approxBox.w,
      h: nt.approxBox.h,
      ...(nt.cellFillHex ? { colorHint: nt.cellFillHex } : {}),
    });
  }
  for (const fa of nonTableTrappedForegroundAssets) {
    if (shouldSkipForegroundRoiSnap(fa)) continue;
    roiSpecs.push({
      id: `asset:${fa.id}`,
      kind: fa.source === 'svg-icon' ? 'svg-icon' : 'panel',
      x: fa.approxBox.x,
      y: fa.approxBox.y,
      w: fa.approxBox.w,
      h: fa.approxBox.h,
      ...(fa.bleedMode ? { bleedMode: fa.bleedMode } : {}),
    });
  }

  const measuredByKey = new Map<string, MeasuredVlmRoi>();
  if (roiSpecs.length > 0 && isRasterDataUrl(referenceImageDataUrl)) {
    try {
      const measureFn = params.measureRoisOverride || measureVlmRoisViaPython;
      const roiRes = await measureFn({
        imageBase64: referenceImageDataUrl,
        rois: roiSpecs,
        textBoxes: rawPerception.ocrBoxes.map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h })),
      });
      for (const m of roiRes.rois || []) {
        measuredByKey.set(m.id, m);
      }
    } catch (err) {
      console.warn('[vlm-author-engine:measure-rois]', err instanceof Error ? err.message : err);
    }
  }

  // ── 2) Materialize Native Frame (if backdropPlan.mode === 'native-frame') ──
  if (plan.backdropPlan.mode === 'native-frame') {
    const fs = plan.backdropPlan.frameSpec;
    const ib = plan.backdropPlan.innerBoardBox;
    const inset = fs?.insetPx ?? 36;
    const ix = ib ? Math.round(ib.x) : inset;
    const iy = ib ? Math.round(ib.y) : inset;
    const iw = ib ? Math.round(ib.w) : Math.max(400, 1280 - inset * 2);
    const ih = ib ? Math.round(ib.h) : Math.max(240, 720 - inset * 2);
    const innerHex = ib?.fillHex || fs?.innerCanvasHex || backgroundColor;
    const borderHex = ib?.borderHex || fs?.borderHex || ds.palette.border;
    const frameRad = typeof fs?.radiusPx === 'number' && Number.isFinite(fs.radiusPx) ? clamp(Math.round(fs.radiusPx), 0, 64) : 0;
    elements.push({
      id: 'bp_frame_inner_canvas',
      name: '画框内板背景',
      kind: 'shape',
      shapeKind: frameRad > 2 ? 'roundRect' : 'rect',
      x: ix,
      y: iy,
      w: iw,
      h: ih,
      zIndex: 0,
      opacity: 1,
      fillHex: innerHex,
      borderHex,
      borderWidthPx: clamp(fs?.borderWidthPx ?? 2, 1, 8),
      radiusPx: frameRad > 2 ? frameRad : 0,
    });
  }

  // ── 3) Materialize VLM Native Containers (full 18-primitive set + svgPath asymmetric radii + parentId/zLayer) ──
  const containerElementById = new Map<string, FreeformElement>();
  const rawContainerIdToElId = new Map<string, string>();
  const explicitChildParentContainerMap = new Map<string, string>();
  const rawTextIdToContainerElId = new Map<string, string>();
  const containerStyleGroupByElId = new Map<string, string>();
  const containerKindByElId = new Map<string, string>();
  const cornerRadiiByElId = new Map<string, [number, number, number, number]>();
  const containerApproxBoxByElId = new Map<string, { x: number; y: number; w: number; h: number }>();
  const snappedContainerElIds = new Set<string>();
  const textStyleGroupByElId = new Map<string, string>();

  // Process parent containers before child containers so child zIndex cleanly inherits parentZ + 1
  const orderedContainers = [...nativeContainers].sort((a, b) => {
    const aHasParent = a.parentId ? 1 : 0;
    const bHasParent = b.parentId ? 1 : 0;
    if (aHasParent !== bHasParent) return aHasParent - bHasParent;
    return (a.zLayer ?? 2) - (b.zLayer ?? 2);
  });
  const ocrById = new Map<string, RawOcrTextBox>();
  for (const box of rawPerception.ocrBoxes) {
    ocrById.set(box.id.toUpperCase(), box);
  }
  const ocrLookupForCont = ocrById;
  const dropIdSet = new Set<string>([
    ...(plan.textDirectives?.dropIds || []).map((s) => s.trim().toUpperCase()),
    ...(plan.dropTextIds || []).map((s) => s.trim().toUpperCase()),
  ]);
  const prunedGhostContainerIds = collectDroppedGhostContainerIds({
    containers: orderedContainers,
    measuredByKey,
    ocrBoxes: rawPerception.ocrBoxes,
    dropIdSet,
    nativeCharts: plan.nativeCharts,
    nativeTables: plan.nativeTables,
    foregroundAssets: nonTableTrappedForegroundAssets,
  });

  const resolveContainerBleedMode = (
    rawMode: PlannedNativeContainer['bleedMode'],
    box: { x: number; y: number; w: number; h: number },
    elKind: 'shape' | 'line',
  ): ElementBleedMode | undefined => {
    if (rawMode === 'none') return 'none';
    if (rawMode === 'full-width') {
      return box.y + box.h * 0.5 <= 360 ? 'full-top' : 'full-bottom';
    }
    if (
      rawMode === 'full-top' ||
      rawMode === 'full-bottom' ||
      rawMode === 'full-left' ||
      rawMode === 'full-right' ||
      rawMode === 'full-canvas'
    ) {
      return rawMode;
    }
    const inferred = resolveElementBleedMode({ kind: elKind, ...box });
    return inferred !== 'none' ? inferred : undefined;
  };

  for (const c of orderedContainers) {
    if (prunedGhostContainerIds.has(c.id)) continue;
    const rawM = measuredByKey.get(`cont:${c.id}`);
    const isLineKind =
      c.kind === 'line' || c.kind === 'dashed-line' || c.kind === 'arrow-line' || c.kind === 'connector';
    const vlmColorForConflict = !isLineKind ? normalizeHex6(c.fillHex) : null;
    const measuredColorForConflict = !isLineKind ? normalizeHex6(rawM?.fillHex) : null;
    // Hue-Conflict Box Rejection (flood-fill containers only; ridge-snapped hairlines are exempt):
    // whenever VLM declared an explicit fill color and Python's flood-measured fill conflicts in hue,
    // reject Python's snapped bbox too so a neighbor-flood NEVER overwrites VLM's approxBox!
    const hasHueConflictWithPython = Boolean(
      !isLineKind &&
        rawM &&
        vlmColorForConflict &&
        measuredColorForConflict &&
        c.fillAlpha !== 0 &&
        !c.fillGradient &&
        resolveVlmArbitratedColor(vlmColorForConflict, measuredColorForConflict) !== measuredColorForConflict,
    );
    const m = hasHueConflictWithPython ? undefined : rawM;
    const snapped = Boolean(m?.snapped);
    // Honest Python Caliper Consumption: ONLY adopt `m.x/y/w/h` when `m.snapped === true`!
    // If `m.snapped === false`, preserve exact VLM `c.approxBox` untouched!
    let x = clamp(Math.round(snapped ? m!.x : c.approxBox.x), 0, 1279);
    let y = clamp(Math.round(snapped ? m!.y : c.approxBox.y), 0, 719);
    let w = clamp(Math.round(snapped ? m!.w : c.approxBox.w), 1, 1280 - x);
    let h = clamp(Math.round(snapped ? m!.h : c.approxBox.h), 1, 720 - y);

    // Enforce true 1:1 circular geometry for explicit `circle` containers so overlapping arrows/ornaments
    // or 1-4px caliper jitter NEVER flatten them into slight ovals (e.g. 90x93 -> 93x93)
    if (c.kind === 'circle' && Math.abs(w - h) >= 1) {
      const approxDiam = Math.round(Math.max(c.approxBox.w, c.approxBox.h));
      const diam = clamp(Math.max(w, h, Math.min(approxDiam, Math.round(Math.max(w, h) * 1.25))), 12, 720);
      const cx = x + w * 0.5;
      const cy = y + h * 0.5;
      x = clamp(Math.round(cx - diam * 0.5), 0, 1280 - diam);
      y = clamp(Math.round(cy - diam * 0.5), 0, 720 - diam);
      w = diam;
      h = diam;
    }

    // Preserve ~1:1 square aspect ratio for `star` / `star4` when VLM `approxBox` is roughly square (0.82 <= aw/ah <= 1.22)
    if (c.kind === 'star' || c.kind === 'star4') {
      const approxRatio = c.approxBox.w / Math.max(1, c.approxBox.h);
      if (approxRatio >= 0.82 && approxRatio <= 1.22 && Math.abs(w - h) > 4) {
        const approxSide = Math.round((c.approxBox.w + c.approxBox.h) * 0.5);
        const snappedSide = Math.round(Math.sqrt(w * h));
        const side = clamp(
          Math.abs(snappedSide - approxSide) <= Math.max(18, approxSide * 0.25) ? snappedSide : approxSide,
          12,
          720,
        );
        const cx = x + w * 0.5;
        const cy = y + h * 0.5;
        x = clamp(Math.round(cx - side * 0.5), 0, 1280 - side);
        y = clamp(Math.round(cy - side * 0.5), 0, 720 - side);
        w = side;
        h = side;
      }
    }

    // Card & Header Label-Text Enclosure Protection:
    // Prevent `card`, `tab-block`, `pill`, `banner`, and `chevron` containers from flood/Sobel-shrinking
    // inward past their explicitly enclosed `labelTextIds`!
    if (
      (c.kind === 'card' || c.kind === 'tab-block' || c.kind === 'pill' || c.kind === 'banner' || c.kind === 'chevron' || c.kind === 'homePlate') &&
      c.labelTextIds &&
      c.labelTextIds.length > 0
    ) {
      const lblBoxes = c.labelTextIds
        .map((tid) => ocrLookupForCont.get(tid.trim().toUpperCase()))
        .filter((b): b is RawOcrTextBox => Boolean(b));
      if (lblBoxes.length > 0) {
        const lblLeft = Math.min(...lblBoxes.map((b) => b.x));
        const lblTop = Math.min(...lblBoxes.map((b) => b.y));
        const lblRight = Math.max(...lblBoxes.map((b) => b.x + b.w));
        const lblBot = Math.max(...lblBoxes.map((b) => b.y + b.h));
        if (c.kind === 'card') {
          if (lblTop < y + 4 || lblBot > y + h - 4 || lblLeft < x + 4 || lblRight > x + w - 4) {
            const padX = 10;
            const padY = 8;
            const nextTop =
              lblTop < y + 4
                ? Math.min(y, Math.max(0, Math.min(Math.round(c.approxBox.y), Math.round(lblTop - padY))))
                : y;
            const nextBot =
              lblBot > y + h - 4
                ? Math.min(720, Math.max(y + h, Math.round(c.approxBox.y + c.approxBox.h), Math.round(lblBot + padY)))
                : y + h;
            const nextLeft =
              lblLeft < x + 4
                ? Math.min(x, Math.max(0, Math.min(Math.round(c.approxBox.x), Math.round(lblLeft - padX))))
                : x;
            const nextRight =
              lblRight > x + w - 4
                ? Math.min(1280, Math.max(x + w, Math.round(c.approxBox.x + c.approxBox.w), Math.round(lblRight + padX)))
                : x + w;
            if (nextBot - nextTop <= Math.max(c.approxBox.h + 48, lblBot - lblTop + 64)) {
              y = nextTop;
              h = Math.max(h, nextBot - nextTop);
            }
            if (nextRight - nextLeft <= Math.max(c.approxBox.w + 48, lblRight - lblLeft + 64)) {
              x = nextLeft;
              w = Math.max(w, nextRight - nextLeft);
            }
          }
        } else {
          if (h < Math.max(c.approxBox.h, 52) && (lblBot > y + h - 2 || lblTop < y - 2)) {
            const nextTop = Math.min(y, Math.max(0, Math.round(lblTop - 3)));
            const nextBot = Math.min(
              720,
              Math.max(y + h, Math.round(lblBot + 3), Math.round(c.approxBox.y + c.approxBox.h)),
            );
            if (nextBot - nextTop <= Math.max(c.approxBox.h + 24, 96)) {
              y = nextTop;
              h = Math.max(h, nextBot - nextTop);
            }
          }
          // Protect pill/tab-block/banner horizontal bounds so badges like `02`/`04` NEVER shrink narrower than their digits!
          if (lblLeft < x + 4 || lblRight > x + w - 4) {
            const nextLeft =
              lblLeft < x + 4 ? Math.min(x, Math.max(0, Math.round(lblLeft - 6))) : x;
            const nextRight =
              lblRight > x + w - 4
                ? Math.min(1280, Math.max(x + w, Math.round(lblRight + 6)))
                : x + w;
            if (nextRight - nextLeft <= Math.max(c.approxBox.w + 48, lblRight - lblLeft + 36)) {
              x = nextLeft;
              w = Math.max(w, nextRight - nextLeft);
            }
          }
        }
      }
    }

    if (isLineKind) {
      // VLM semantic authority: honor explicit lineStyle/connectorType/lineDirection/points/arrows & parentId/styleGroup!
      const resolvedLineStyle: 'solid' | 'dashed' | 'dotted' =
        c.lineStyle ?? (c.kind === 'dashed-line' ? 'dashed' : 'solid');
      const hasPoints = Boolean(c.points && c.points.length >= 2);
      const resolvedConnectorType: FreeformElement['connectorType'] = hasPoints
        ? 'polyline'
        : c.connectorType;
      const isComplexConnector =
        hasPoints ||
        resolvedConnectorType === 'elbow' ||
        resolvedConnectorType === 'curved' ||
        c.lineDirection === 'diag-down' ||
        c.lineDirection === 'diag-up';
      const lineDir: FreeformElement['lineDirection'] =
        c.lineDirection ??
        (isComplexConnector
          ? resolvedConnectorType === 'elbow' || resolvedConnectorType === 'curved'
            ? 'diag-down'
            : undefined
          : (snapped ? m?.lineDirection : undefined) || (h > w * 2 ? 'vertical' : 'horizontal'));
      // NEVER override explicit VLM `c.borderWidthPx` with Python estimates!
      const strokeW = clamp(
        c.borderWidthPx ?? (snapped && m?.borderWidthPx ? m.borderWidthPx : undefined) ?? 2,
        1,
        10,
      );
      const strokeHex = resolveVlmArbitratedColor(
        c.borderHex || c.fillHex,
        snapped ? m?.borderHex || m?.fillHex : undefined,
        (snapped ? m?.borderHex || m?.fillHex : undefined) || ds.palette.border || '#64748B',
        { allowDarkerSameHueHairline: strokeW <= 2.5 },
      );
      const endArrow =
        c.endArrow ??
        (c.kind === 'arrow-line' || (c.kind === 'connector' && !hasPoints) ? 'triangle' : undefined);
      const startArrow = c.startArrow;

      let lineX = x;
      let lineY = y;
      let lineW = isComplexConnector
        ? Math.max(4, w)
        : lineDir === 'vertical'
          ? Math.max(1, Math.min(w, 12))
          : Math.max(8, w);
      let lineH = isComplexConnector
        ? Math.max(4, h)
        : lineDir === 'horizontal'
          ? Math.max(1, Math.min(h, 12))
          : Math.max(8, h);

      // Normalize polyline points cleanly into local (0..w, 0..h) coordinates if VLM supplied canvas coordinates
      let localPoints: Array<{ x: number; y: number }> | undefined;
      if (hasPoints && c.points) {
        const rawPts = c.points;
        const pMinX = Math.min(...rawPts.map((p) => p.x));
        const pMaxX = Math.max(...rawPts.map((p) => p.x));
        const pMinY = Math.min(...rawPts.map((p) => p.y));
        const pMaxY = Math.max(...rawPts.map((p) => p.y));
        const looksCanvasCoords =
          pMaxX > lineW + 4 ||
          pMaxY > lineH + 4 ||
          (lineX >= 16 && pMinX >= lineX - 6 && pMaxX <= lineX + lineW + 16);
        if (looksCanvasCoords) {
          lineX = clamp(Math.round(pMinX), 0, 1276);
          lineY = clamp(Math.round(pMinY), 0, 716);
          lineW = clamp(Math.max(4, Math.round(pMaxX - pMinX)), 4, 1280 - lineX);
          lineH = clamp(Math.max(4, Math.round(pMaxY - pMinY)), 4, 720 - lineY);
          localPoints = rawPts.map((p) => ({
            x: Math.round(p.x - lineX),
            y: Math.round(p.y - lineY),
          }));
        } else {
          localPoints = rawPts.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
        }
      }

      if (!isComplexConnector && lineDir === 'horizontal' && lineW >= 80) {
        // Never let subpixel line snapping stab leftward/rightward into an inline OCR text box on the same row
        // (e.g. header divider between "三大核心内涵与战略支柱" and "02 / 03").
        const origLeft = c.approxBox.x;
        const origRight = c.approxBox.x + c.approxBox.w;
        for (const tb of rawPerception.ocrBoxes || []) {
          if (lineY < tb.y - 2 || lineY > tb.y + tb.h + 2) continue;
          if (tb.x + tb.w <= origLeft + 14 && lineX < tb.x + tb.w + 10) {
            const shift = Math.round(tb.x + tb.w + 10) - lineX;
            if (shift > 0 && lineW - shift >= 24) {
              lineX += shift;
              lineW -= shift;
            }
          } else if (tb.x >= origRight - 14 && lineX + lineW > tb.x - 10) {
            const nextW = Math.round(tb.x - 10) - lineX;
            if (nextW >= 24) {
              lineW = nextW;
            }
          }
        }
      }
      const lineParentElId = c.parentId ? rawContainerIdToElId.get(c.parentId) : undefined;
      const lineParentEl = lineParentElId ? containerElementById.get(lineParentElId) : undefined;
      const lineZ =
        typeof c.zLayer === 'number'
          ? clamp(Math.round(c.zLayer), 0, 15)
          : lineParentEl
            ? Math.max(5, (lineParentEl.zIndex ?? 2) + 1)
            : 5;
      const lineBleed = resolveContainerBleedMode(c.bleedMode, { x: lineX, y: lineY, w: lineW, h: lineH }, 'line');
      const lineElId = `vlm_cont_line_${c.id}`;
      const lineEl: FreeformElement = {
        id: lineElId,
        name:
          c.kind === 'connector'
            ? `原生连接线_${c.id}`
            : c.kind === 'arrow-line'
              ? `原生箭头线_${c.id}`
              : resolvedLineStyle === 'dashed'
                ? `原生虚线_${c.id}`
                : resolvedLineStyle === 'dotted'
                  ? `原生点线_${c.id}`
                  : `原生线条_${c.id}`,
        kind: 'line',
        ...(lineBleed ? { bleedMode: lineBleed } : {}),
        x: lineX,
        y: lineY,
        w: lineW,
        h: lineH,
        zIndex: lineZ,
        opacity: clamp(c.opacity ?? 1, 0.05, 1),
        ...(typeof c.rotationDeg === 'number' && Number.isFinite(c.rotationDeg) && c.rotationDeg !== 0
          ? { rotationDeg: c.rotationDeg }
          : {}),
        ...(resolvedConnectorType ? { connectorType: resolvedConnectorType } : {}),
        ...(lineDir ? { lineDirection: lineDir } : {}),
        lineStyle: resolvedLineStyle,
        ...(localPoints ? { points: localPoints } : {}),
        ...(startArrow && startArrow !== 'none' ? { startArrow } : {}),
        ...(endArrow && endArrow !== 'none' ? { endArrow } : {}),
        borderHex: strokeHex,
        borderWidthPx: strokeW,
      };
      elements.push(lineEl);
      rawContainerIdToElId.set(c.id, lineElId);
      containerApproxBoxByElId.set(lineElId, { ...c.approxBox });
      if (c.styleGroup?.trim()) {
        containerStyleGroupByElId.set(lineElId, c.styleGroup.trim());
      }
      if (lineParentElId) {
        explicitChildParentContainerMap.set(lineElId, lineParentElId);
      }
      continue;
    }

    if (c.kind === 'frame-board') {
      const fillHex = resolveVlmArbitratedColor(
        c.fillHex,
        snapped ? m?.innerBoardBox?.fillHex || m?.fillHex : undefined,
        (snapped ? m?.innerBoardBox?.fillHex || m?.fillHex : undefined) || backgroundColor,
      );
      const measuredFrameBorder = snapped && m?.borderWidthPx && m.borderWidthPx > 0 ? m.borderHex : undefined;
      const borderHex =
        c.borderHex || measuredFrameBorder
          ? resolveVlmArbitratedColor(c.borderHex, measuredFrameBorder, measuredFrameBorder || '')
          : undefined;
      const borderW =
        c.borderWidthPx === 0
          ? 0
          : clamp(
              c.borderWidthPx ?? (snapped && m?.borderWidthPx ? m.borderWidthPx : undefined) ?? (borderHex ? 2 : 0),
              0,
              8,
            );
      const frameRadius = Math.max(
        0,
        Math.round(c.radiusPx ?? (snapped && m?.radiusPx !== undefined ? m.radiusPx : undefined) ?? 0),
      );
      measuredInnerBoardBox = { x, y, w, h, fillHex, ...(borderHex ? { borderHex } : {}) };
      const frameShadow = resolveShadowPreset(c.shadow);
      const el: FreeformElement = {
        id: `bp_frame_inner_canvas_${c.id}`,
        name: '画框内板',
        kind: 'shape',
        shapeKind: frameRadius > 2 ? 'roundRect' : 'rect',
        x,
        y,
        w,
        h,
        zIndex: typeof c.zLayer === 'number' ? clamp(Math.round(c.zLayer), 0, 15) : 0,
        opacity: clamp(c.opacity ?? 1, 0.05, 1),
        fillHex,
        radiusPx: frameRadius,
        ...(frameShadow ? { shadow: frameShadow } : {}),
        ...(c.surfacePreset ? { surfacePreset: c.surfacePreset } : {}),
        ...(borderHex && borderW > 0
          ? {
              borderHex,
              borderWidthPx: borderW,
              borderAlpha: 0.95,
              ...(c.borderDash ? { borderDash: c.borderDash } : {}),
            }
          : { borderWidthPx: 0 }),
      };
      elements.push(el);
      rawContainerIdToElId.set(c.id, el.id);
      continue;
    }

    // Color Hue & Fill Sovereignty (A1): VLM owns semantic hue & filled-vs-hollow intent!
    // NEVER convert a VLM container with explicit `c.fillHex` into `fill: { type: 'none' }` unless VLM
    // explicitly declared `c.fillAlpha === 0` — and NEVER downgrade explicit VLM `c.fillHex` to translucent
    // `m.fillAlpha < 0.9` when `c.fillAlpha` is omitted (except top-level `surfacePreset === 'glass-specular'`).
    const hasExplicitVlmFill = Boolean(normalizeHex6(c.fillHex)) || Boolean(c.fillGradient);
    const allowMeasuredGlassAlpha =
      !c.fillGradient &&
      !c.parentId &&
      c.surfacePreset === 'glass-specular' &&
      snapped &&
      typeof m?.fillAlpha === 'number' &&
      m.fillAlpha > 0.08;
    const effectiveFillAlpha = clamp(
      c.fillAlpha !== undefined
        ? c.fillAlpha
        : hasExplicitVlmFill
          ? allowMeasuredGlassAlpha
            ? m!.fillAlpha!
            : 1
          : snapped && typeof m?.fillAlpha === 'number'
            ? m.fillAlpha
            : 1,
      0,
      1,
    );
    const isHollowFill = c.fillAlpha === 0 || effectiveFillAlpha <= 0.08;
    const fillHex = resolveVlmArbitratedColor(
      c.fillHex || c.fillGradient?.fromHex,
      snapped && !c.fillGradient ? m?.fillHex : undefined,
      (snapped ? m?.fillHex : undefined) || (planIsDark ? '#1E2430' : '#FFFFFF'),
    );
    const elemOpacity = clamp(c.opacity ?? 1, 0.05, 1);

    // Container Border Sovereignty:
    // - NEVER fabricate a border when VLM omitted border fields on a filled container (default `0`!).
    // - NEVER override explicit VLM `c.borderWidthPx` with Python estimates!
    const rawStopsList: Array<{ pos?: number; offset?: number; colorHex: string; alpha?: number }> =
      Array.isArray(c.borderGradientStops)
        ? (c.borderGradientStops as Array<{ pos?: number; offset?: number; colorHex: string; alpha?: number }>)
        : [];
    const maxRawPos = rawStopsList.reduce(
      (m, st) => Math.max(m, Number(st?.pos ?? st?.offset ?? 0) || 0),
      0,
    );
    const scalePos = maxRawPos > 0 && maxRawPos <= 1.001 ? 100 : 1;
    const parsedBorderGradStops: GradientStop[] | undefined =
      rawStopsList.length >= 2
        ? rawStopsList
            .map((st): GradientStop | null => {
              const hex = normalizeHex6(st?.colorHex);
              if (!hex) return null;
              const rawP = Number(st?.pos ?? st?.offset ?? 0) || 0;
              return {
                pos: clamp(Math.round(rawP * scalePos), 0, 100),
                colorHex: hex,
                ...(st.alpha !== undefined && Number.isFinite(st.alpha)
                  ? { alpha: clamp(st.alpha, 0, 1) }
                  : {}),
              };
            })
            .filter((st): st is GradientStop => Boolean(st))
        : undefined;
    const validBorderGradientStops =
      parsedBorderGradStops && parsedBorderGradStops.length >= 2 ? parsedBorderGradStops : undefined;
    const borderGradientAngle = validBorderGradientStops
      ? typeof c.borderGradientAngle === 'number' && Number.isFinite(c.borderGradientAngle)
        ? c.borderGradientAngle
        : 90
      : undefined;
    const vlmExplicitNoBorder = c.borderWidthPx === 0;
    const vlmDeclaredBorder =
      !vlmExplicitNoBorder &&
      (Boolean(normalizeHex6(c.borderHex)) ||
        Boolean(validBorderGradientStops) ||
        (typeof c.borderWidthPx === 'number' && c.borderWidthPx > 0));
    const measuredHasBorder = snapped && Boolean(m && m.borderWidthPx > 0 && m.borderHex);
    const borderHex = vlmExplicitNoBorder
      ? undefined
      : vlmDeclaredBorder
        ? resolveVlmArbitratedColor(
            c.borderHex || validBorderGradientStops?.[0]?.colorHex,
            measuredHasBorder && !validBorderGradientStops ? m!.borderHex : undefined,
            validBorderGradientStops?.[0]?.colorHex ||
              (measuredHasBorder ? m!.borderHex : undefined) ||
              ds.palette.border ||
              '#CBD5E1',
          )
        : isHollowFill
          ? (measuredHasBorder ? m!.borderHex : undefined) || ds.palette.border || '#CBD5E1'
          : undefined;
    const borderW = vlmExplicitNoBorder
      ? 0
      : vlmDeclaredBorder
        ? clamp(
            c.borderWidthPx ?? (measuredHasBorder ? m!.borderWidthPx : undefined) ?? 1.5,
            0,
            10,
          )
        : isHollowFill
          ? clamp(measuredHasBorder ? m!.borderWidthPx : 2, 1, 10)
          : 0;

    const parentElId = c.parentId ? rawContainerIdToElId.get(c.parentId) : undefined;
    const parentEl = parentElId ? containerElementById.get(parentElId) : undefined;
    const baseZ =
      typeof c.zLayer === 'number'
        ? clamp(Math.round(c.zLayer), 0, 15)
        : c.kind === 'card'
          ? 2
          : c.kind === 'tab-block'
            ? 3
            : 4;
    // Allow explicit child `zLayer < parentZ` when VLM deliberately places a grouped accent back-cap behind a pill!
    const resolvedZ = parentEl
      ? typeof c.zLayer === 'number' && baseZ < (parentEl.zIndex ?? 2)
        ? baseZ
        : Math.max(baseZ, (parentEl.zIndex ?? 2) + 1)
      : baseZ;

    // Bordered Parent Inset Guard: when a nested child shape (`parentId`, z >= parentZ) had its VLM `approxBox`
    // inset inside a bordered parent (`parent.borderWidthPx >= 2`) or caliper-snapped past a non-straddling parent
    // edge, clamp the snapped child strictly inside `parent + borderWidthPx` so tabs & progress fill-bars NEVER
    // erase or overshoot the parent's border!
    if (
      parentEl &&
      parentEl.kind === 'shape' &&
      (parentEl.borderWidthPx ?? 0) >= 2 &&
      resolvedZ >= (parentEl.zIndex ?? 2)
    ) {
      const pBw = Math.ceil(parentEl.borderWidthPx!);
      const pApprox = containerApproxBoxByElId.get(parentEl.id) || parentEl;
      const minInnerL = parentEl.x + pBw;
      const maxInnerR = parentEl.x + parentEl.w - pBw;
      const minInnerT = parentEl.y + pBw;
      const maxInnerB = parentEl.y + parentEl.h - pBw;
      const insetL = c.approxBox.x >= pApprox.x + 1 || (c.approxBox.x >= pApprox.x - 1 && x < parentEl.x);
      const insetR =
        c.approxBox.x + c.approxBox.w <= pApprox.x + pApprox.w - 1 ||
        (c.approxBox.x + c.approxBox.w <= pApprox.x + pApprox.w + 1 && x + w > parentEl.x + parentEl.w);
      const insetT = c.approxBox.y >= pApprox.y + 1 || (c.approxBox.y >= pApprox.y - 1 && y < parentEl.y);
      const insetB =
        c.approxBox.y + c.approxBox.h <= pApprox.y + pApprox.h - 1 ||
        (c.approxBox.y + c.approxBox.h <= pApprox.y + pApprox.h + 1 && y + h > parentEl.y + parentEl.h);
      if (maxInnerR - minInnerL >= 6) {
        let curL = x;
        let curR = x + w;
        if (insetL && curL < minInnerL) curL = minInnerL;
        if (insetR && curR > maxInnerR) curR = maxInnerR;
        if (curR - curL >= 4) {
          x = curL;
          w = curR - curL;
        }
      }
      if (maxInnerB - minInnerT >= 4) {
        let curT = y;
        let curB = y + h;
        if (insetT && curT < minInnerT) curT = minInnerT;
        if (insetB && curB > maxInnerB) curB = maxInnerB;
        if (curB - curT >= 4) {
          y = curT;
          h = curB - curT;
        }
      }
    }

    // Grouped Back-Cap Seam Tucking:
    // When Python flood-snaps an accent back-cap placed behind a rounded parent (`resolvedZ < parentEl.zIndex`),
    // it only sees the unoccluded outer crescent sliver (e.g. w=19px), which detaches from the parent's rounded
    // curve with corner gaps and collapses pill radius to 9px. Preserve Python's snapped peeking outer edge while
    // tucking the occluded inner edge cleanly behind `parentEl` past its corner radius and matching height/radius!
    let isTuckedBackCap = false;
    if (parentEl && resolvedZ < (parentEl.zIndex ?? 2)) {
      const pLeft = parentEl.x;
      const pRight = parentEl.x + parentEl.w;
      const pTop = parentEl.y;
      const pBot = parentEl.y + parentEl.h;
      const pRad = Math.max(
        parentEl.radiusPx ?? 0,
        parentEl.shapeKind === 'pill' ? Math.round(parentEl.h * 0.5) : 0,
      );
      const vOv = Math.min(y + h, pBot) - Math.max(y, pTop);
      const hOv = Math.min(x + w, pRight) - Math.max(x, pLeft);
      const vertAligned = vOv >= Math.min(h, parentEl.h) * 0.5;
      const horizAligned = hOv >= Math.min(w, parentEl.w) * 0.5;
      const peeksRight = vertAligned && x + w > pRight + 2;
      const peeksLeft = vertAligned && x < pLeft - 2;
      const peeksBottom = horizAligned && y + h > pBot + 2;
      const peeksTop = horizAligned && y < pTop - 2;

      if (peeksRight && !peeksLeft) {
        const snappedRight = x + w;
        const minSafeTuck = Math.max(pRad + 8, Math.round(parentEl.h * 0.55));
        const tuckDepth = Math.max(pRad, Math.round(parentEl.h * 0.65)) + 12;
        if (x > pRight - minSafeTuck) {
          const tuckedLeft = Math.max(pLeft, Math.min(x, Math.round(c.approxBox.x), pRight - tuckDepth));
          x = clamp(Math.round(tuckedLeft), 0, 1272);
          w = clamp(Math.round(snappedRight - x), 12, 1280 - x);
        }
        if (Math.abs(y - pTop) <= 8 && Math.abs(h - parentEl.h) <= 12) {
          y = pTop;
          h = parentEl.h;
        }
        isTuckedBackCap = true;
      } else if (peeksLeft && !peeksRight) {
        const snappedLeft = x;
        const minSafeTuck = Math.max(pRad + 8, Math.round(parentEl.h * 0.55));
        const tuckDepth = Math.max(pRad, Math.round(parentEl.h * 0.65)) + 12;
        if (x + w < pLeft + minSafeTuck) {
          const tuckedRight = Math.min(
            pRight,
            Math.max(x + w, Math.round(c.approxBox.x + c.approxBox.w), pLeft + tuckDepth),
          );
          x = clamp(Math.round(snappedLeft), 0, 1272);
          w = clamp(Math.round(tuckedRight - x), 12, 1280 - x);
        }
        if (Math.abs(y - pTop) <= 8 && Math.abs(h - parentEl.h) <= 12) {
          y = pTop;
          h = parentEl.h;
        }
        isTuckedBackCap = true;
      } else if (peeksBottom && !peeksTop && !peeksLeft && !peeksRight) {
        const snappedBot = y + h;
        const minSafeTuck = Math.max(pRad + 8, Math.round(parentEl.h * 0.3));
        const tuckDepth = Math.max(pRad, Math.round(parentEl.h * 0.35)) + 12;
        if (y > pBot - minSafeTuck) {
          const tuckedTop = Math.max(pTop, Math.min(y, Math.round(c.approxBox.y), pBot - tuckDepth));
          y = clamp(Math.round(tuckedTop), 0, 712);
          h = clamp(Math.round(snappedBot - y), 12, 720 - y);
        }
        if (Math.abs(x - pLeft) <= 8 && Math.abs(w - parentEl.w) <= 12) {
          x = pLeft;
          w = parentEl.w;
        }
        isTuckedBackCap = true;
      } else if (peeksTop && !peeksBottom && !peeksLeft && !peeksRight) {
        const snappedTop = y;
        const minSafeTuck = Math.max(pRad + 8, Math.round(parentEl.h * 0.3));
        const tuckDepth = Math.max(pRad, Math.round(parentEl.h * 0.35)) + 12;
        if (y + h < pTop + minSafeTuck) {
          const tuckedBot = Math.min(
            pBot,
            Math.max(y + h, Math.round(c.approxBox.y + c.approxBox.h), pTop + tuckDepth),
          );
          y = clamp(Math.round(snappedTop), 0, 712);
          h = clamp(Math.round(tuckedBot - y), 12, 720 - y);
        }
        if (Math.abs(x - pLeft) <= 8 && Math.abs(w - parentEl.w) <= 12) {
          x = pLeft;
          w = parentEl.w;
        }
        isTuckedBackCap = true;
      }
    }

    // Flush-Edge Bleed Snap:
    // Snap declared bleed edges (<= 16px) AND edge-anchored non-circle accent blocks within <= 4px of
    // canvas boundaries (x=0, y=0, right=1280, bottom=720) flush to exact 0 / 1280 / 720
    // (eliminates 1px corner gaps like (1,1) and 3px right hairlines like right=1277!).
    if (c.kind !== 'circle') {
      const explicitBleed = c.bleedMode && c.bleedMode !== 'none' ? c.bleedMode : undefined;
      const leftSnapTol =
        explicitBleed === 'full-left' || explicitBleed === 'full-width' || explicitBleed === 'full-canvas'
          ? 16
          : 4;
      const rightSnapTol =
        explicitBleed === 'full-right' || explicitBleed === 'full-width' || explicitBleed === 'full-canvas'
          ? 16
          : 4;
      const topSnapTol =
        explicitBleed === 'full-top' || explicitBleed === 'full-canvas' ? 16 : 4;
      const bottomSnapTol =
        explicitBleed === 'full-bottom' || explicitBleed === 'full-canvas' ? 16 : 4;

      if (x > 0 && x <= leftSnapTol) {
        w += x;
        x = 0;
      }
      if (y > 0 && y <= topSnapTol) {
        h += y;
        y = 0;
      }
      if (x + w < 1280 && 1280 - (x + w) <= rightSnapTol) {
        w = 1280 - x;
      }
      if (y + h < 720 && 720 - (y + h) <= bottomSnapTol) {
        h = 720 - y;
      }
    }

    const containerBleed = resolveContainerBleedMode(c.bleedMode, { x, y, w, h }, 'shape');
    const isEdgeStrip = Boolean(containerBleed && containerBleed !== 'none');

    // Radius & Corner-Radii Sovereignty: NEVER override explicit VLM `c.cornerRadii` or `c.radiusPx` with Python estimates!
    const measuredCr = snapped && m?.cornerRadii && m.cornerRadii.length === 4 ? m.cornerRadii : undefined;
    const vlmExplicitAsymCr =
      c.cornerRadii && isAsymmetricCornerRadii(c.cornerRadii, false) ? c.cornerRadii : undefined;
    const vlmExplicitUniformCr =
      c.cornerRadii && c.cornerRadii.length === 4 && !vlmExplicitAsymCr
        ? Math.round(c.cornerRadii.reduce((s, v) => s + Math.max(0, Number(v) || 0), 0) / 4)
        : undefined;
    const effectiveCornerRadii: [number, number, number, number] | undefined = vlmExplicitAsymCr
      ? vlmExplicitAsymCr
      : c.radiusPx !== undefined || vlmExplicitUniformCr !== undefined
        ? undefined
        : measuredCr && isAsymmetricCornerRadii(measuredCr, true)
          ? measuredCr
          : undefined;

    const vlmExplicitRadius = c.radiusPx ?? vlmExplicitUniformCr;
    const measuredRadius =
      isTuckedBackCap && c.kind === 'pill'
        ? Math.round(h / 2)
        : vlmExplicitRadius !== undefined
          ? vlmExplicitRadius
          : snapped && typeof m?.radiusPx === 'number'
            ? m.radiusPx
            : undefined;
    const rawRadius =
      measuredRadius ??
      (isEdgeStrip ? 0 : c.kind === 'pill' ? Math.round(h / 2) : c.kind === 'card' ? 12 : 8);
    const nonRoundedKinds = new Set([
      'chevron',
      'homePlate',
      'right-arrow',
      'triangle',
      'diamond',
      'hexagon',
      'star',
      'parallelogram',
      'trapezoid',
      'star4',
      'arc',
      'snip2SameRect',
    ]);
    const radiusPx = nonRoundedKinds.has(c.kind) ? 0 : Math.max(0, Math.min(64, Math.round(rawRadius)));

    let shapeKind: FreeformElement['shapeKind'];
    let customSvgPath: string | undefined;
    switch (c.kind) {
      case 'chevron':
        shapeKind = 'chevron';
        break;
      case 'homePlate':
        shapeKind = 'homePlate';
        break;
      case 'pill':
        shapeKind = 'pill';
        break;
      case 'ellipse':
      case 'circle':
        shapeKind = 'ellipse';
        break;
      case 'right-arrow':
        shapeKind = 'rightArrow';
        break;
      case 'triangle':
        shapeKind = 'triangle';
        break;
      case 'diamond':
        shapeKind = 'diamond';
        break;
      case 'hexagon':
        shapeKind = 'hexagon';
        break;
      case 'star':
        shapeKind = 'star5';
        break;
      case 'star4':
        shapeKind = 'star4';
        break;
      case 'parallelogram':
        shapeKind = 'parallelogram';
        break;
      case 'trapezoid':
        shapeKind = 'trapezoid';
        break;
      case 'arc':
        shapeKind = 'arc';
        break;
      case 'snip2SameRect':
        shapeKind = 'snip2SameRect';
        break;
      case 'donut':
        shapeKind = 'donut';
        break;
      case 'callout':
        shapeKind = 'calloutRoundRect';
        break;
      case 'tab-block':
      case 'card':
      case 'banner':
      default:
        if (effectiveCornerRadii) {
          shapeKind = 'svgPath';
          customSvgPath = buildAsymmetricRoundedRectSvgPath(w, h, effectiveCornerRadii);
        } else {
          shapeKind = radiusPx > 0 ? 'roundRect' : 'rect';
        }
        break;
    }

    // Build DSL v2 fill (none / linear gradient / solid)
    let fillFields: Partial<FreeformElement>;
    if (isHollowFill) {
      fillFields = { fill: { type: 'none' as const } };
    } else if (c.fillGradient) {
      const gradAngle = c.fillGradient.angleDeg ?? 135;
      const rawGradStops = c.fillGradient.stops && c.fillGradient.stops.length >= 2 ? c.fillGradient.stops : null;
      const maxGradPos = rawGradStops
        ? rawGradStops.reduce((m, st) => Math.max(m, Number(st.pos) || 0), 0)
        : 0;
      const gradPosScale = maxGradPos > 0 && maxGradPos <= 1.001 ? 100 : 1;
      const gradStops: GradientStop[] = rawGradStops
        ? rawGradStops.map((st) => ({
            pos: clamp(Math.round(st.pos * gradPosScale), 0, 100),
            colorHex: normalizeHex6(st.colorHex) || fillHex,
            alpha: st.alpha !== undefined ? clamp(st.alpha, 0, 1) : effectiveFillAlpha,
          }))
        : [
            { pos: 0, colorHex: normalizeHex6(c.fillGradient.fromHex) || fillHex, alpha: effectiveFillAlpha },
            { pos: 100, colorHex: normalizeHex6(c.fillGradient.toHex) || fillHex, alpha: effectiveFillAlpha },
          ];
      fillFields = {
        fillHex: gradStops[0].colorHex,
        gradientFrom: gradStops[0].colorHex,
        gradientTo: gradStops[gradStops.length - 1].colorHex,
        gradientAngle: gradAngle,
        gradientStops: gradStops,
        fill: { type: 'linear' as const, angleDeg: gradAngle, stops: gradStops },
      };
    } else if (effectiveFillAlpha < 0.99) {
      fillFields = {
        fillHex,
        fillAlpha: effectiveFillAlpha,
        fill: { type: 'solid' as const, colorHex: fillHex, alpha: effectiveFillAlpha },
      };
    } else {
      fillFields = { fillHex };
    }

    const containerShadow = resolveShadowPreset(c.shadow);
    const isCapsuleOrStep = c.kind === 'pill' || c.kind === 'banner' || c.kind === 'chevron' || c.kind === 'homePlate';
    const elId = `vlm_cont_${c.kind}_${c.id}`;
    const containerEl: FreeformElement = {
      id: elId,
      name:
        isCapsuleOrStep && h >= 28 && h <= 110
          ? '蓝图胶囊标题条'
          : c.kind === 'chevron' || c.kind === 'homePlate'
            ? `流程步骤箭头_${c.id}`
            : c.kind === 'tab-block'
              ? `双色分栏标签_${c.id}`
              : c.kind === 'banner'
                ? `原生横幅_${c.id}`
                : c.kind === 'circle' || c.kind === 'ellipse'
                  ? `原生圆形徽章_${c.id}`
                  : `原生卡片_${c.id}`,
      kind: 'shape',
      layoutRole: c.kind === 'card' && !isEdgeStrip ? 'card-container' : undefined,
      ...(containerBleed ? { bleedMode: containerBleed } : {}),
      shapeKind,
      ...(customSvgPath ? { svgPath: customSvgPath } : {}),
      x,
      y,
      w,
      h,
      zIndex: resolvedZ,
      opacity: elemOpacity,
      ...(typeof c.rotationDeg === 'number' && Number.isFinite(c.rotationDeg) && c.rotationDeg !== 0
        ? { rotationDeg: c.rotationDeg }
        : {}),
      ...fillFields,
      radiusPx: customSvgPath ? 0 : radiusPx,
      ...(containerShadow ? { shadow: containerShadow } : {}),
      ...(c.surfacePreset ? { surfacePreset: c.surfacePreset } : {}),
      ...(c.accentBar
        ? {
            accentBar: {
              side: c.accentBar.side,
              widthPx: clamp(c.accentBar.widthPx ?? 4, 1, 32),
              colorHex: normalizeHex6(c.accentBar.colorHex) || effectiveDs.palette.accent,
            },
          }
        : {}),
      ...(borderHex && borderW > 0
        ? {
            borderHex,
            borderWidthPx: borderW,
            borderAlpha: 0.95,
            ...(c.borderDash ? { borderDash: c.borderDash } : {}),
            ...(validBorderGradientStops
              ? {
                  borderGradientStops: validBorderGradientStops,
                  borderGradientAngle,
                }
              : {}),
          }
        : { borderWidthPx: 0 }),
    };
    elements.push(containerEl);
    containerElementById.set(elId, containerEl);
    if (snapped) {
      snappedContainerElIds.add(elId);
    }
    rawContainerIdToElId.set(c.id, elId);
    containerKindByElId.set(elId, c.kind);
    containerApproxBoxByElId.set(elId, { ...c.approxBox });
    if (c.styleGroup?.trim()) {
      containerStyleGroupByElId.set(elId, c.styleGroup.trim());
    }
    if (effectiveCornerRadii) {
      cornerRadiiByElId.set(elId, effectiveCornerRadii);
    }
    if (parentElId) {
      explicitChildParentContainerMap.set(elId, parentElId);
    }
    for (const tid of c.labelTextIds || []) {
      rawTextIdToContainerElId.set(tid.trim().toUpperCase(), elId);
    }
  }

  // If a caliper-snapped header pill expanded rightward past its VLM `approxBox`, keep any unsnapped
  // adjacent decorative accent shape (`w <= 36`, e.g. `kicker_slash`) shifted cleanly outside it.
  for (const pillEl of containerElementById.values()) {
    if (!snappedContainerElIds.has(pillEl.id)) continue;
    const isHeaderPill =
      pillEl.shapeKind === 'pill' ||
      ((pillEl.id.startsWith('vlm_cont_pill_') || pillEl.id.startsWith('vlm_cont_banner_')) &&
        pillEl.h <= 116);
    if (!isHeaderPill || pillEl.w >= 1100) continue;
    const approx = containerApproxBoxByElId.get(pillEl.id);
    if (!approx) continue;
    const origRight = approx.x + approx.w;
    if (pillEl.x + pillEl.w - origRight > 4) {
      shiftAdjacentHeaderPillDecorations(elements, pillEl, approx.x, origRight, {
        skipElementIds: snappedContainerElIds,
      });
    }
  }

  // Spatial Parent-Child Auto-Grouping Fallback:
  // When a fast VLM omits `parentId` on a small badge/pill/tag (`h <= 64`) cleanly enclosed inside a card
  // (`containment >= 0.75`), infer the parent card so downstream `vlm_grp_*` native grouping & z-order bind cleanly.
  {
    const explicitZLayerContainerElIds = new Set<string>();
    for (const c of orderedContainers) {
      if (typeof c.zLayer === 'number') {
        const mappedId = rawContainerIdToElId.get(c.id);
        if (mappedId) explicitZLayerContainerElIds.add(mappedId);
      }
    }
    const spatiallyInferred = inferSpatialChildParentLinks(
      elements,
      explicitChildParentContainerMap,
      containerStyleGroupByElId,
    );
    for (const [childId, parentId] of spatiallyInferred.entries()) {
      if (explicitChildParentContainerMap.has(childId)) continue;
      explicitChildParentContainerMap.set(childId, parentId);
      const childEl = containerElementById.get(childId);
      const parentEl = containerElementById.get(parentId);
      if (
        childEl &&
        parentEl &&
        !explicitZLayerContainerElIds.has(childId) &&
        (childEl.zIndex ?? 0) <= (parentEl.zIndex ?? 0)
      ) {
        childEl.zIndex = Math.max(childEl.zIndex ?? 0, (parentEl.zIndex ?? 2) + 1);
      }
    }
  }

  // ── 4) Apply Authoritative textDirectives on Lossless OCR Boxes (T1..Tn) ──
  // Case-insensitive textBindings lookup so VLM lowercase keys ("t5") match raw OCR IDs ("T5") reliably
  const textBindingByUpperId = new Map<string, PlannedTextBinding>();
  for (const [bk, bv] of Object.entries(plan.textBindings || {})) {
    const normEntry = normalizeTextBindingEntry(bv);
    if (normEntry) {
      textBindingByUpperId.set(bk.trim().toUpperCase(), normEntry);
    }
  }
  const getTextBinding = (id: string): PlannedTextBinding | null =>
    textBindingByUpperId.get(id.trim().toUpperCase()) ?? null;
  const droppedTextCount = Array.from(dropIdSet).filter((id) => ocrById.has(id)).length;
  const consumedOcrIds = new Set<string>();
  const explicitLabelContainerMap = new Map<string, string>();
  const textElByRawId = new Map<string, FreeformElement>();
  const nestedPillAssetBoxOverrides = new Map<string, { x: number; y: number; w: number; h: number }>();

  const defaultHeadingStyle = plan.typographySystem?.headingStyle || 'sans';
  const defaultBodyStyle = plan.typographySystem?.bodyStyle || 'sans';

  const findEnclosingContainer = (
    x: number,
    y: number,
    w: number,
    h: number,
    rawIds: string[],
  ): FreeformElement | undefined => {
    const cx = x + w * 0.5;
    const cy = y + h * 0.5;
    const areaSelf = Math.max(1, w * h);
    let geoBest: FreeformElement | undefined;
    let bestArea = Infinity;
    for (const cEl of containerElementById.values()) {
      if (cx >= cEl.x - 4 && cx <= cEl.x + cEl.w + 4 && cy >= cEl.y - 4 && cy <= cEl.y + cEl.h + 4) {
        const area = cEl.w * cEl.h;
        if (area < bestArea) {
          bestArea = area;
          geoBest = cEl;
        }
      }
    }
    const geoBestIoa = geoBest
      ? (Math.max(0, Math.min(x + w, geoBest.x + geoBest.w) - Math.max(x, geoBest.x)) *
          Math.max(0, Math.min(y + h, geoBest.y + geoBest.h) - Math.max(y, geoBest.y))) /
        areaSelf
      : 0;
    for (const rid of rawIds) {
      const explicitCid = rawTextIdToContainerElId.get(rid.toUpperCase());
      const expEl = explicitCid ? containerElementById.get(explicitCid) : undefined;
      if (!expEl) continue;
      const expCenterInside =
        cx >= expEl.x - 4 && cx <= expEl.x + expEl.w + 4 && cy >= expEl.y - 4 && cy <= expEl.y + expEl.h + 4;
      const expIoa =
        (Math.max(0, Math.min(x + w, expEl.x + expEl.w) - Math.max(x, expEl.x)) *
          Math.max(0, Math.min(y + h, expEl.y + expEl.h) - Math.max(y, expEl.y))) /
        areaSelf;
      // Reject mis-bound labelTextIds pointing to a disjoint sibling card when another container physically encloses the text
      if (!expCenterInside && expIoa < 0.25 && geoBest && geoBest.id !== expEl.id && geoBestIoa >= 0.5) {
        continue;
      }
      return expEl;
    }
    return geoBest;
  };

  const buildTextElementFromBoxes = async (
    boxes: RawOcrTextBox[],
    directive?: PlannedTextMergeGroup,
  ): Promise<FreeformElement | null> => {
    const validBoxes = boxes.filter((b) => !dropIdSet.has(b.id.toUpperCase()) && b.text.trim().length > 0);
    if (validBoxes.length === 0) return null;

    // Sort top-to-bottom, then left-to-right within same visual row
    const sorted = [...validBoxes].sort((a, b) => {
      const aCy = a.y + a.h * 0.5;
      const bCy = b.y + b.h * 0.5;
      const rowTol = Math.max(8, Math.min(a.h, b.h) * 0.5);
      if (Math.abs(aCy - bCy) <= rowTol) return a.x - b.x;
      return a.y - b.y;
    });

    // Partition into horizontal rows so same-row spans (e.g. "02 |" + "标题") merge onto 1 line
    const rows: RawOcrTextBox[][] = [];
    for (const box of sorted) {
      const bCy = box.y + box.h * 0.5;
      const lastRow = rows[rows.length - 1];
      if (lastRow) {
        const ref = lastRow[0];
        const refCy = ref.y + ref.h * 0.5;
        const rowTol = Math.max(8, Math.min(ref.h, box.h) * 0.55);
        if (Math.abs(bCy - refCy) <= rowTol) {
          lastRow.push(box);
          lastRow.sort((u, v) => u.x - v.x);
          continue;
        }
      }
      rows.push([box]);
    }

    const x0 = Math.min(...sorted.map((b) => b.x));
    const y0 = Math.min(...sorted.map((b) => b.y));
    const x1 = Math.max(...sorted.map((b) => b.x + b.w));
    const y1 = Math.max(...sorted.map((b) => b.y + b.h));
    let boxW = clamp(Math.round(x1 - x0 + 12), 16, 1280 - Math.max(0, Math.round(x0)));
    const boxH = clamp(Math.round(y1 - y0 + 6), 16, 720 - Math.max(0, Math.round(y0)));
    const rawIds = sorted.map((b) => b.id);
    // Cap padded compact single-line OCR box (e.g. "01"/"02"/"03") against any same-row right-adjacent OCR box
    // when its measured text width fits cleanly, preventing empty-box overlap with the adjacent heading.
    let compactSingleLineRightCap: number | undefined;
    if (rows.length === 1) {
      const compactRawText = rows[0].map((b) => (b.text || '').trim()).join('');
      if (compactRawText.length > 0 && compactRawText.length <= 4) {
        const ownIdSet = new Set(rawIds.map((id) => id.toUpperCase()));
        const curCy = (y0 + y1) * 0.5;
        let nearestRightX = Infinity;
        for (const ob of rawPerception.ocrBoxes) {
          const obUp = ob.id.toUpperCase();
          if (dropIdSet.has(obUp) || ownIdSet.has(obUp) || !ob.text.trim()) continue;
          if (ob.x <= x0 + 16) continue;
          const obCy = ob.y + ob.h * 0.5;
          const vOv = Math.min(y1, ob.y + ob.h) - Math.max(y0, ob.y);
          if (
            Math.abs(obCy - curCy) <= Math.max(12, Math.min(y1 - y0, ob.h) * 0.6) &&
            vOv >= Math.min(y1 - y0, ob.h) * 0.35 &&
            ob.x < nearestRightX
          ) {
            nearestRightX = ob.x;
          }
        }
        if (Number.isFinite(nearestRightX)) {
          const compactFs = Math.round(sorted[0].fontSizePx || 16);
          const minCompactW = Math.max(16, Math.ceil(estLineVisualW(compactRawText, compactFs) + 4));
          const cappedRight = Math.round(nearestRightX - 6);
          const availW = Math.round(cappedRight - x0);
          if (availW >= minCompactW) {
            boxW = Math.min(boxW, availW);
            compactSingleLineRightCap = cappedRight;
          }
        }
      }
    }
    const parentCont = findEnclosingContainer(x0, y0, boxW, boxH, rawIds);

    // Compute robust primary font size:
    // - On single-row horizontal merges (e.g. "01 |" + "游戏核心玩法"), weight by character length so
    //   a tall narrow separator "|" does NOT hijack the entire headline to 81px!
    // - On multi-row `title`/`heading` merges with near-equal rows (`maxFs / minFs <= 1.18`), unify per-row
    //   fontSizePx to remove OCR ascender/glyph-height jitter (e.g. 63.9px vs 71.1px on a 2-line cover title),
    //   while preserving genuinely tiered multi-row merges (`maxFs / minFs > 1.18`).
    const rowPrimaryFsList = rows.map((r) => {
      if (r.length === 1) return Math.round(r[0].fontSizePx || 16);
      const longest = [...r].sort((a, b) => (b.text?.length || 0) - (a.text?.length || 0))[0];
      const sortedFs = [...r.map((b) => b.fontSizePx || 16)].sort((a, b) => a - b);
      const medFs = sortedFs[Math.floor(sortedFs.length / 2)];
      return Math.round(longest && (longest.text?.length || 0) >= 3 ? longest.fontSizePx || medFs : medFs);
    });
    const rowCharLens = rows.map((r) =>
      r
        .map((b) => (b.text || '').trim())
        .join('')
        .length,
    );
    // Repair tiny trailing orphan line OCR `ink_h` shrink (e.g. 2-char "倍。" measuring 15px below 20px body rows)
    const cleanRowFsList = [...rowPrimaryFsList];
    if (rows.length >= 2) {
      const lastIdx = rows.length - 1;
      const prevRowFs = cleanRowFsList[lastIdx - 1];
      if (
        rowCharLens[lastIdx] > 0 &&
        rowCharLens[lastIdx] <= 4 &&
        prevRowFs <= 28 &&
        cleanRowFsList[lastIdx] < prevRowFs * 0.92
      ) {
        cleanRowFsList[lastIdx] = prevRowFs;
      }
    }
    const substantialFsList = cleanRowFsList.filter(
      (fs, idx) =>
        !(
          rows.length >= 2 &&
          idx === rows.length - 1 &&
          rowCharLens[idx] <= 4 &&
          cleanRowFsList.some((other, oi) => oi < idx && other > fs)
        ),
    );
    const fsPool = substantialFsList.length > 0 ? substantialFsList : cleanRowFsList;
    const minRowFs = Math.min(...fsPool);
    const maxRowFs = Math.max(...fsPool);
    const normRole = normalizeSemanticTextRole(directive?.role);
    const unifyTitleRows =
      rows.length >= 2 &&
      Boolean(normRole && /^(primary-title|card-title|subtitle)$/.test(normRole)) &&
      maxRowFs / Math.max(1, minRowFs) <= 1.18;
    const isBodyLikeMerge =
      Boolean(normRole && /^(card-body|bullet|kpi-label|caption|header|footer)$/.test(normRole)) ||
      (!normRole && maxRowFs <= 26);
    const unifyBodyRows =
      rows.length >= 2 && isBodyLikeMerge && maxRowFs / Math.max(1, minRowFs) <= (normRole ? 1.3 : 1.25);
    const unifyMergedRows = unifyTitleRows || unifyBodyRows;
    const avgRowFs = Math.round(
      fsPool.reduce((acc, v) => acc + v, 0) / Math.max(1, fsPool.length),
    );
    const sortedPool = [...fsPool].sort((a, b) => a - b);
    const medianRowFs = sortedPool[Math.floor(sortedPool.length / 2)];
    let bodyDominantFs = medianRowFs;
    if (unifyBodyRows) {
      const charWeightByFs = new Map<number, number>();
      for (let ri = 0; ri < rows.length; ri++) {
        const w = rowCharLens[ri];
        if (w <= 3 && rows.length >= 2) continue;
        const rfs = cleanRowFsList[ri];
        charWeightByFs.set(rfs, (charWeightByFs.get(rfs) || 0) + Math.max(1, w));
      }
      if (charWeightByFs.size > 0) {
        const ranked = [...charWeightByFs.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
        bodyDominantFs = ranked[0][0];
      }
    }
    let effectiveFs = Math.round(
      unifyTitleRows
        ? avgRowFs
        : unifyBodyRows
          ? bodyDominantFs
          : rows.length >= 2
            ? medianRowFs
            : cleanRowFsList[0] || 16,
    );

    // AGENTS.md #6: cap oversized stacked display titles proportionally by vertical line spacing
    if (rows.length >= 2 && effectiveFs >= 42) {
      const rowCenters = rows.map((r) => r.reduce((s, b) => s + b.y + b.h * 0.5, 0) / r.length);
      let minStep = Infinity;
      for (let ri = 1; ri < rowCenters.length; ri++) {
        minStep = Math.min(minStep, Math.max(12, rowCenters[ri] - rowCenters[ri - 1]));
      }
      if (Number.isFinite(minStep) && effectiveFs > minStep * 0.92) {
        effectiveFs = Math.max(24, Math.round(minStep * 0.88));
      }
    }
    effectiveFs = clamp(effectiveFs, 10, 220);
    const ocrBaseFs = effectiveFs;

    // Read textBindings across ALL `sorted[0..n]` spans (not just `sorted[0]`) so multi-line / split merges
    // never drop VLM fontFamily, fontSizePx, fontWeight, align, valign, lineHeightRatio, letterSpacingPx, dx/dy, rotationDeg, or rich styles!
    const allSpanBindings = sorted
      .map((b) => getTextBinding(b.id))
      .filter((b): b is PlannedTextBinding => Boolean(b));
    const bindingFontFamily = allSpanBindings.find((b) => Boolean(b.fontFamily))?.fontFamily;
    const bindingFontWeight = allSpanBindings.find((b) => b.fontWeight !== undefined)?.fontWeight;
    const bindingAlign = allSpanBindings.find((b) => Boolean(b.align))?.align;
    const bindingValign =
      allSpanBindings.find((b) => Boolean(b.valign))?.valign ||
      allSpanBindings.flatMap((b) => b.runs || []).find((r) => Boolean(r.valign))?.valign;
    const bindingLineHeight = allSpanBindings.find((b) => b.lineHeightRatio !== undefined)?.lineHeightRatio;
    const bindingLetterSpacing = allSpanBindings.find((b) => b.letterSpacingPx !== undefined)?.letterSpacingPx;
    const bindingDx = allSpanBindings.find((b) => b.dx !== undefined)?.dx;
    const bindingDy = allSpanBindings.find((b) => b.dy !== undefined)?.dy;
    const bindingRotationDeg = allSpanBindings.find(
      (b) => typeof b.rotationDeg === 'number' && Number.isFinite(b.rotationDeg),
    )?.rotationDeg;
    const bindingItalic = allSpanBindings.find((b) => b.italic !== undefined)?.italic;
    const bindingUnderline = allSpanBindings.find((b) => b.underline !== undefined)?.underline;
    const bindingHighlightHex = allSpanBindings.find((b) => Boolean(b.highlightHex))?.highlightHex;
    const bindingBaselineShiftPct = allSpanBindings.find((b) => b.baselineShiftPct !== undefined)?.baselineShiftPct;
    const bindingTextShadow = allSpanBindings.find((b) => b.textShadow !== undefined)?.textShadow;

    const rawJoinedText = sorted.map((b) => b.text).join('').trim();

    // Detect when VLM merged >=2 OCR spans AND supplied the authoritative whole-group replacement copy
    // in `textBindings[sorted[0].id]` (via `.runs` or `.text`), while subsequent spans `sorted[1..n]`
    // have no explicit text/runs binding — prevents 2x duplication of merged bios, Polaroid captions, and headers!
    const normCompactText = (s: string): string =>
      s
        .replace(/[\s·•・—\-–―─━:：,，、;；.。!！?？"'“”‘’()（）【】[\]「」『』《》|｜/／]+/g, '')
        .toLowerCase();
    const leadSpan = sorted[0];
    const leadBinding = getTextBinding(leadSpan.id);
    const leadHasRuns = Boolean(leadBinding?.runs && leadBinding.runs.some((r) => r.text.trim().length > 0));
    const leadFullBoundText = leadHasRuns
      ? leadBinding!.runs!.map((r) => r.text).join('')
      : leadBinding?.text || '';
    const subsequentSpansUnbound =
      sorted.length >= 2 &&
      sorted.slice(1).every((s) => {
        const b = getTextBinding(s.id);
        const hasRuns = Boolean(b?.runs && b.runs.some((r) => r.text.trim().length > 0));
        const hasText = Boolean(b?.text && b.text.trim().length > 0);
        return !hasRuns && !hasText;
      });
    const useWholeGroupLeadBinding = (() => {
      if (sorted.length < 2 || !subsequentSpansUnbound || !leadFullBoundText.trim()) return false;
      if (leadFullBoundText.includes('\n')) return true;
      const normLead = normCompactText(leadFullBoundText);
      const normRawJoined = normCompactText(rawJoinedText);
      const normLeadOrig = normCompactText(leadSpan.text);
      if (!normLead) return false;
      // Check if lead binding covers multi-row group length:
      // 1) >= 70% of joined OCR and substantially longer than lead OCR (> +1 / 1.35x), OR
      // 2) clean multi-row rewritten replacement of garbled OCR (>= 45% of joined OCR AND > max(lead + 3, lead * 1.45))!
      if (
        normRawJoined.length >= 4 &&
        (((rows.length >= 2 || normLeadOrig.length <= 4) &&
          normLead.length >= normRawJoined.length * 0.7 &&
          normLead.length > Math.max(normLeadOrig.length + 1, normLeadOrig.length * 1.35)) ||
          (rows.length >= 2 &&
            normLead.length >= normRawJoined.length * 0.45 &&
            normLead.length > Math.max(normLeadOrig.length + 3, normLeadOrig.length * 1.45)))
      ) {
        return true;
      }
      // Check if lead binding subsumes sibling OCR tokens (including tail text or >=40% character overlap on OCR typos)
      const tailFromLead =
        normLeadOrig.length > 0 && normLead.startsWith(normLeadOrig)
          ? normLead.slice(normLeadOrig.length)
          : normLead;
      for (const sib of sorted.slice(1)) {
        const normSib = normCompactText(sib.text);
        if (normSib.length < 2) continue;
        const tailTok = normSib.length >= 4 ? normSib.slice(-4) : normSib;
        if (
          (normLead.includes(normSib) && !normLeadOrig.includes(normSib)) ||
          (tailTok.length >= 2 && normLead.includes(tailTok) && !normLeadOrig.includes(tailTok))
        ) {
          return true;
        }
        // Fuzzy OCR-typo sibling overlap (e.g. OCR "一主音言他" vs VLM "主音吉他")
        if (tailFromLead.length >= 2 && normSib.length >= 3) {
          let sharedChars = 0;
          for (const ch of normSib) {
            if (tailFromLead.includes(ch)) sharedChars++;
          }
          if (sharedChars / normSib.length >= 0.5 && normLead.length >= normRawJoined.length * 0.65) {
            return true;
          }
        }
      }
      return false;
    })();

    // Honor explicit VLM `textBindings[].fontSizePx` (and uniform `runs[].fontSizePx`) on `effectiveFs`
    // BEFORE box sizing and `textEl.fontSizePx` assignment — guarded by `resolveOcrAnchoredFontSizePx`
    // so fast-VLM PowerPoint `pt`-scale guesses (e.g. 40/22/14pt on 53/32/20px OCR) NEVER shrink slide text!
    const getBoundSpanText = (b: RawOcrTextBox): string | undefined => {
      const bind = getTextBinding(b.id);
      if (!bind) return undefined;
      return bind.runs && bind.runs.length > 0 ? bind.runs.map((r) => r.text).join('') : bind.text;
    };
    const guardedLeadFs = useWholeGroupLeadBinding
      ? resolveOcrAnchoredFontSizePx({
          vlmFontSizePx: leadBinding?.fontSizePx,
          ocrFontSizePx: ocrBaseFs,
          ocrBoxH: y1 - y0,
          lineCount: rows.length,
          origText: rawJoinedText,
          boundText: leadFullBoundText,
        })
      : undefined;
    const explicitSpanFontSizes = useWholeGroupLeadBinding
      ? guardedLeadFs !== undefined
        ? [guardedLeadFs]
        : []
      : sorted
          .map((b) =>
            resolveOcrAnchoredFontSizePx({
              vlmFontSizePx: getTextBinding(b.id)?.fontSizePx,
              ocrFontSizePx: b.fontSizePx || ocrBaseFs,
              ocrBoxH: b.h,
              lineCount: 1,
              origText: b.text,
              boundText: getBoundSpanText(b),
            }),
          )
          .filter((fs): fs is number => typeof fs === 'number' && Number.isFinite(fs));
    if (
      explicitSpanFontSizes.length > 0 &&
      (sorted.length === 1 || explicitSpanFontSizes.length === sorted.length || useWholeGroupLeadBinding)
    ) {
      effectiveFs = clamp(Math.round(medianNumber(explicitSpanFontSizes)), 10, 220);
    } else if (sorted.length === 1 || useWholeGroupLeadBinding) {
      const targetRuns = leadBinding?.runs?.filter((r) => r.text.length > 0) || [];
      const runSizes = targetRuns
        .map((r) => r.fontSizePx)
        .filter((fs): fs is number => typeof fs === 'number' && Number.isFinite(fs));
      if (targetRuns.length > 0 && runSizes.length === targetRuns.length) {
        const distinctRunSizes = new Set(runSizes.map((s) => Math.round(s)));
        if (distinctRunSizes.size === 1) {
          const guardedUniformRunFs = resolveOcrAnchoredFontSizePx({
            vlmFontSizePx: runSizes[0],
            ocrFontSizePx: ocrBaseFs,
            ocrBoxH: y1 - y0,
            lineCount: rows.length,
            origText: rawJoinedText,
            boundText: leadFullBoundText,
          });
          if (guardedUniformRunFs !== undefined) {
            effectiveFs = clamp(Math.round(guardedUniformRunFs), 10, 220);
          }
        } else {
          effectiveFs = clamp(Math.round(medianNumber(runSizes)), 10, 220);
        }
      }
    }

    const isBracketedKicker =
      normRole === 'badge' ||
      (effectiveFs <= 36 && /^[「『【\[].+[」』】\]]$/.test(rawJoinedText));
    const isKickerUppercaseTracked =
      isBracketedKicker && plan.typographySystem?.kickerStyle === 'uppercase-tracked';
    const numeralCheckText = (leadFullBoundText || rawJoinedText).trim();
    const isStandaloneNumeral =
      normRole === 'kpi-number' ||
      isStandaloneKpiNumeralText(numeralCheckText);
    const isTitleRole =
      !isBracketedKicker &&
      !isStandaloneNumeral &&
      (normRole === 'primary-title' ||
        normRole === 'card-title' ||
        effectiveFs >= 36);
    const hasExplicitDirectiveStroke = Boolean(normalizeHex6(directive?.strokeHex));
    const isDisplayOutlined = directive?.fontFamilyStyle === 'display-outlined';
    const isOutlined = isDisplayOutlined || hasExplicitDirectiveStroke;
    const defaultKickerStyle: 'sans' | 'serif' =
      plan.typographySystem?.kickerStyle === 'serif'
        ? 'serif'
        : plan.typographySystem?.kickerStyle === 'sans' ||
            plan.typographySystem?.kickerStyle === 'uppercase-tracked'
          ? 'sans'
          : defaultBodyStyle;
    const numeralOverrideStyle: 'sans' | 'serif' | undefined =
      isStandaloneNumeral && plan.typographySystem?.numeralStyle
        ? plan.typographySystem.numeralStyle === 'serif'
          ? 'serif'
          : 'sans'
        : undefined;
    const parseBindingFontFamilyStyle = (
      rawFam?: string,
    ): 'sans' | 'serif' | 'calligraphy' | 'mono' | 'display-outlined' | undefined => {
      if (!rawFam) return undefined;
      const f = rawFam.trim().toLowerCase();
      if (f === 'display-outlined') return 'display-outlined';
      if (f === 'sans' || /yahei|pingfang|noto sans|heiti|sans-serif|arial|helvetica|inter/i.test(f)) return 'sans';
      if (f === 'calligraphy' || /kaiti|stkaiti|楷|fangsong|仿宋/i.test(f)) return 'calligraphy';
      if (f === 'serif' || f === 'editorial-serif' || /serif|song|宋体|明体|georgia|garamond|playfair/i.test(f)) return 'serif';
      if (f === 'mono' || /mono|consolas|courier/i.test(f)) return 'mono';
      return undefined;
    };
    const bindingFamStyle =
      parseBindingFontFamilyStyle(bindingFontFamily) || parseBindingFontFamilyStyle(directive?.fontFamily);
    // Respect per-slide `mergeGroup.fontFamilyStyle`, explicit `textBindings[].fontFamily`, `typographySystem.numeralStyle`,
    // `kickerStyle`, and `headingStyle` over deck-level cover serif!
    // When `typographySystem.numeralStyle` is active on a standalone KPI numeral, honor it over generic serif/sans drift
    // (preserving intentional specialty display styles like 'display-outlined' or 'calligraphy').
    const explicitFamStyle = directive?.fontFamilyStyle || bindingFamStyle;
    const resolvedFamStyle =
      numeralOverrideStyle &&
      explicitFamStyle !== 'display-outlined' &&
      explicitFamStyle !== 'calligraphy'
        ? numeralOverrideStyle
        : explicitFamStyle || numeralOverrideStyle;
    const fontFamily = resolveFontStackFromStyle(
      resolvedFamStyle,
      effectiveDs,
      isBracketedKicker ? defaultKickerStyle : isTitleRole ? defaultHeadingStyle : defaultBodyStyle,
    );
    const maxStrokeRatio = Math.max(...sorted.map((b) => b.strokeRatio || 0));
    const fontWeight =
      bindingFontWeight !== undefined
        ? clamp(Math.round(bindingFontWeight / 100) * 100, 100, 900)
        : resolveWeightFromDirective(
            directive?.fontWeight,
            maxStrokeRatio,
            effectiveFs,
            normRole,
          );
    const siblingFlankBoxes: Array<{ x: number; y: number; w: number; h: number }> | undefined =
      !bindingAlign && !directive?.align && parentCont
        ? [
            ...Array.from(containerElementById.values())
              .filter((cEl) => cEl !== parentCont)
              .map((cEl) => ({ x: cEl.x, y: cEl.y, w: cEl.w, h: cEl.h })),
            ...nonTableTrappedForegroundAssets
              .map((fa) => {
                const sm = measuredByKey.get(`asset:${fa.id}`);
                return sm?.snapped
                  ? { x: sm.x, y: sm.y, w: sm.w, h: sm.h }
                  : fa.approxBox;
              })
              .filter((ab) => ab && ab.w <= 140 && ab.h <= 140),
          ]
        : undefined;
    const rawIdUpperSet = new Set(rawIds.map((rid) => rid.toUpperCase()));
    const siblingTextBoxesInParent: Array<{ x: number; y: number; w: number; h: number }> | undefined =
      !bindingAlign && !directive?.align && parentCont
        ? rawPerception.ocrBoxes
            .filter((b) => {
              const up = b.id.toUpperCase();
              if (dropIdSet.has(up) || rawIdUpperSet.has(up) || !b.text.trim()) return false;
              const bCx = b.x + b.w * 0.5;
              const bCy = b.y + b.h * 0.5;
              return (
                bCx >= parentCont.x - 4 &&
                bCx <= parentCont.x + parentCont.w + 4 &&
                bCy >= parentCont.y - 4 &&
                bCy <= parentCont.y + parentCont.h + 4
              );
            })
            .map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h }))
        : undefined;
    let align =
      bindingAlign ||
      directive?.align ||
      inferBoxAlignment(
        x0,
        Math.max(1, x1 - x0),
        parentCont,
        { y: y0, h: Math.max(1, y1 - y0) },
        siblingFlankBoxes,
        siblingTextBoxesInParent,
      );

    let computedOcrLineHeight = 1.24;
    if (rows.length >= 2) {
      const rowCenters = rows.map((r) => r.reduce((s, b) => s + b.y + b.h * 0.5, 0) / r.length);
      const avgStep = (rowCenters[rowCenters.length - 1] - rowCenters[0]) / (rows.length - 1);
      computedOcrLineHeight = clamp(Number((avgStep / Math.max(12, effectiveFs)).toFixed(2)), 1.05, 1.85);
    }
    const lineHeightRatio = clamp(
      bindingLineHeight ?? directive?.lineHeightRatio ?? computedOcrLineHeight,
      0.9,
      2.4,
    );
    const letterSpacingPx =
      bindingLetterSpacing !== undefined
        ? clamp(bindingLetterSpacing, 0, 32)
        : directive?.letterSpacingPx !== undefined
          ? clamp(directive.letterSpacingPx, 0, 32)
          : isKickerUppercaseTracked
            ? Math.max(1.5, Number((effectiveFs * 0.14).toFixed(1)))
            : undefined;
    const elItalic = bindingItalic ?? directive?.italic;
    const elUnderline = bindingUnderline ?? directive?.underline;
    const elHighlightHex = normalizeHex6(bindingHighlightHex || directive?.highlightHex) || undefined;
    const elBaselineShiftPct = bindingBaselineShiftPct ?? directive?.baselineShiftPct;
    const elTextShadowFlag = bindingTextShadow ?? directive?.textShadow;
    const defaultTextShadowSpec: ElementShadow | undefined =
      elTextShadowFlag === true
        ? { colorHex: '#000000', alpha: 0.42, blurPx: 8, offsetX: 0, offsetY: 2 }
        : undefined;
    const formatKickerText = (s: string): string =>
      isKickerUppercaseTracked ? s.replace(/[a-z]+/g, (m) => m.toUpperCase()) : s;

    // Honor explicit VLM `runs[].bold` boolean (`false` MUST NEVER be overridden by `fontWeight >= 600`!),
    // keeping `fontWeight <= 500` when `bold === false` and `>= 600` when `bold === true` for HTML/OOXML parity.
    const resolveVlmRunWeightAndBold = (
      vr: { bold?: boolean; fontWeight?: number },
      fallbackWeight: number,
    ): { fontWeight: number; bold: boolean } => {
      const rawWeight =
        vr.fontWeight !== undefined
          ? clamp(Math.round(vr.fontWeight / 100) * 100, 100, 900)
          : vr.bold === true
            ? 700
            : vr.bold === false
              ? 400
              : fallbackWeight;
      const resolvedBold = vr.bold !== undefined ? vr.bold : rawWeight >= 600;
      const resolvedWeight =
        vr.bold === false
          ? Math.min(rawWeight, 500)
          : vr.bold === true
            ? Math.max(rawWeight, 600)
            : rawWeight;
      return { fontWeight: resolvedWeight, bold: resolvedBold };
    };

    // Build rich paragraphs preserving exact OCR text + per-span color differentiation (e.g. colored "02 |" + dark title)
    // AND native VLM-declared inline `runs[]` (zero regex guessing — VLM owns inline partial color/weight/style!).
    const paragraphs: RichTextParagraph[] = [];
    const plainLines: string[] = [];

    if (useWholeGroupLeadBinding && leadBinding) {
      // Authoritative whole-group replacement from `textBindings[sorted[0].id]`: split `\n` into native paragraphs
      // WITHOUT re-appending subsumed raw OCR sibling spans `sorted[1..n]`!
      const leadDefaultColor = resolveVlmArbitratedColor(
        leadBinding.colorHex || directive?.colorHex,
        leadSpan.inkHex,
        planIsDark ? '#F8FAFC' : '#181A1F',
      );
      const leadRunFs = clamp(Math.round(guardedLeadFs ?? effectiveFs), 10, 220);
      const leadWeight =
        leadBinding.fontWeight !== undefined
          ? clamp(Math.round(leadBinding.fontWeight / 100) * 100, 100, 900)
          : fontWeight;
      const leadFamStyle = parseBindingFontFamilyStyle(leadBinding.fontFamily);
      const leadFontFamily = leadFamStyle
        ? resolveFontStackFromStyle(leadFamStyle, effectiveDs)
        : fontFamily;
      const leadItalic = leadBinding.italic ?? elItalic;
      const leadUnderline = leadBinding.underline ?? elUnderline;
      const leadHighlight = normalizeHex6(leadBinding.highlightHex || elHighlightHex) || undefined;
      const leadBaselineShift = leadBinding.baselineShiftPct ?? elBaselineShiftPct;
      const leadShadowSpec: ElementShadow | undefined =
        leadBinding.textShadow === true
          ? { colorHex: '#000000', alpha: 0.42, blurPx: 8, offsetX: 0, offsetY: 2 }
          : leadBinding.textShadow === false
            ? undefined
            : defaultTextShadowSpec;

      // Preserve Stage-0 OCR `\n` row-break boundaries when VLM binds flat multi-row copy onto the lead span
      // while keeping mid-word flowing body paragraphs unwrapped for natural box wrapping.
      const ocrLeadBreakIndices: number[] | null = (() => {
        if (leadFullBoundText.includes('\n') || rows.length < 2) return null;
        const ocrRowTexts = rows
          .map((row) => {
            let out = '';
            for (let ri = 0; ri < row.length; ri++) {
              const t = (row[ri].text || '').trim();
              if (!t) continue;
              const needSp =
                ri > 0 &&
                out.length > 0 &&
                (/[A-Za-z0-9|｜]$/.test(out) ||
                  /^[A-Za-z0-9|｜]/.test(t) ||
                  row[ri].x - (row[ri - 1].x + row[ri - 1].w) >= effectiveFs * 0.35);
              out += needSp ? ` ${t}` : t;
            }
            return out.trim();
          })
          .filter((s) => s.length > 0);
        if (ocrRowTexts.length < 2) return null;
        const hasClausePunctuationBreaks = ocrRowTexts
          .slice(0, -1)
          .every((r) => /[，,：:；;。！？!?、—–\-]$/.test(r));
        if (isBodyLikeMerge && !hasClausePunctuationBreaks) return null;
        const rowNorms = ocrRowTexts.map(normCompactText);
        if (rowNorms.some((rn) => rn.length === 0)) return null;
        const compactPositions: number[] = [];
        let normLead = '';
        for (let ci = 0; ci < leadFullBoundText.length; ci++) {
          const nc = normCompactText(leadFullBoundText[ci]);
          if (!nc) continue;
          for (let k = 0; k < nc.length; k++) compactPositions.push(ci);
          normLead += nc;
        }
        const normJoined = rowNorms.join('');
        const resolveSplitAtCompactBoundary = (cumCompact: number): number | null => {
          if (cumCompact <= 0 || cumCompact >= compactPositions.length) return null;
          let splitIdx = compactPositions[cumCompact - 1] + 1;
          const nextPos = compactPositions[cumCompact];
          while (splitIdx < nextPos && !/[\s（(\[【「『《“‘]/.test(leadFullBoundText[splitIdx])) {
            splitIdx++;
          }
          return splitIdx > 0 && splitIdx < leadFullBoundText.length ? splitIdx : null;
        };
        if (normLead === normJoined) {
          const indices: number[] = [];
          let cum = 0;
          for (let ri = 0; ri < rowNorms.length - 1; ri++) {
            cum += rowNorms[ri].length;
            const idx = resolveSplitAtCompactBoundary(cum);
            if (idx === null) return null;
            indices.push(idx);
          }
          return indices;
        }
        if (
          rowNorms.length === 2 &&
          Math.abs(normLead.length - normJoined.length) <= Math.max(2, Math.round(normJoined.length * 0.15))
        ) {
          if (normLead.startsWith(rowNorms[0]) && normLead.length - rowNorms[0].length >= 2) {
            const idx = resolveSplitAtCompactBoundary(rowNorms[0].length);
            return idx !== null ? [idx] : null;
          }
          if (normLead.endsWith(rowNorms[1]) && normLead.length - rowNorms[1].length >= 2) {
            const idx = resolveSplitAtCompactBoundary(normLead.length - rowNorms[1].length);
            return idx !== null ? [idx] : null;
          }
        }
        return null;
      })();

      if (leadHasRuns && leadBinding.runs) {
        const leadNonEmptyRuns = leadBinding.runs.filter((r) => Boolean(r.text));
        const leadRunExplicitSizes = leadNonEmptyRuns
          .map((r) => r.fontSizePx)
          .filter((fs): fs is number => typeof fs === 'number' && Number.isFinite(fs));
        const leadRunsUniformSize =
          leadRunExplicitSizes.length > 0 &&
          new Set(leadRunExplicitSizes.map((s) => Math.round(s))).size === 1;
        let curRuns: RichTextRun[] = [];
        let curPlain = '';
        let paraIdx = 0;
        const flushPara = () => {
          if (curRuns.length > 0) {
            paragraphs.push({ align, lineHeightRatio, runs: curRuns });
            plainLines.push(curPlain);
            curRuns = [];
            curPlain = '';
            paraIdx++;
          }
        };
        let runCharOffset = 0;
        for (const vr of leadBinding.runs) {
          if (!vr.text) continue;
          const runStart = runCharOffset;
          const runEnd = runStart + vr.text.length;
          runCharOffset = runEnd;
          let vrText = vr.text;
          if (ocrLeadBreakIndices && ocrLeadBreakIndices.length > 0) {
            const localBreaks = ocrLeadBreakIndices
              .filter((idx) => idx >= runStart && idx < runEnd && idx > 0)
              .map((idx) => idx - runStart);
            if (localBreaks.length > 0) {
              let rebuilt = '';
              let prev = 0;
              for (const lb of localBreaks) {
                rebuilt += vrText.slice(prev, lb) + '\n';
                prev = lb;
              }
              vrText = (rebuilt + vrText.slice(prev)).replace(/\n[ \t]+/g, '\n');
            }
          }
          const vrColor = vr.colorHex
            ? leadNonEmptyRuns.length === 1
              ? resolveVlmArbitratedColor(vr.colorHex, leadSpan.inkHex, leadDefaultColor)
              : vr.colorHex.toUpperCase()
            : leadDefaultColor;
          const { fontWeight: vrWeight, bold: vrBold } = resolveVlmRunWeightAndBold(vr, leadWeight);
          const vrFamStyle = parseBindingFontFamilyStyle(vr.fontFamily);
          const vrFontFamily = vrFamStyle
            ? resolveFontStackFromStyle(vrFamStyle, effectiveDs)
            : leadFontFamily;
          const vrItalic = vr.italic ?? leadItalic;
          const vrUnderline = vr.underline ?? leadUnderline;
          const vrHighlight = normalizeHex6(vr.highlightHex || leadHighlight) || undefined;
          const vrShift = vr.baselineShiftPct ?? leadBaselineShift;
          const vrShadow: ElementShadow | undefined =
            vr.textShadow === true
              ? { colorHex: '#000000', alpha: 0.42, blurPx: 8, offsetX: 0, offsetY: 2 }
              : vr.textShadow === false
                ? undefined
                : leadShadowSpec;
          const parts = vrText.replace(/\r\n/g, '\n').split('\n');
          for (let pi = 0; pi < parts.length; pi++) {
            if (pi > 0) flushPara();
            const partText = parts[pi];
            if (!partText) continue;
            const fallbackParaFs =
              guardedLeadFs === undefined && rows.length >= 2 && !unifyMergedRows && paraIdx < cleanRowFsList.length
                ? clamp(cleanRowFsList[paraIdx] || leadRunFs, 10, 220)
                : leadRunFs;
            const resolvedVrFs =
              vr.fontSizePx !== undefined && leadRunsUniformSize
                ? resolveOcrAnchoredFontSizePx({
                    vlmFontSizePx: vr.fontSizePx,
                    ocrFontSizePx: fallbackParaFs,
                    ocrBoxH: y1 - y0,
                    lineCount: rows.length,
                    origText: rawJoinedText,
                    boundText: leadFullBoundText,
                  }) ?? fallbackParaFs
                : vr.fontSizePx ?? fallbackParaFs;
            const vrFs = clamp(Math.round(resolvedVrFs), 8, 240);
            const chunk = formatKickerText(partText);
            curPlain += chunk;
            curRuns.push({
              text: chunk,
              fontFamily: vrFontFamily,
              fontSizePx: vrFs,
              fontWeight: vrWeight,
              bold: vrBold,
              ...(vrItalic ? { italic: true } : {}),
              ...(vrUnderline ? { underline: true } : {}),
              ...(vrHighlight ? { highlightHex: vrHighlight } : {}),
              ...(vrShift !== undefined ? { baselineShiftPct: vrShift } : {}),
              ...(letterSpacingPx !== undefined ? { letterSpacingPx } : {}),
              ...(vrShadow ? { shadow: vrShadow } : {}),
              colorHex: vrColor,
            });
          }
        }
        flushPara();
      } else {
        let effectiveLeadText = leadFullBoundText;
        if (ocrLeadBreakIndices && ocrLeadBreakIndices.length > 0) {
          let rebuilt = '';
          let prev = 0;
          for (const idx of ocrLeadBreakIndices) {
            rebuilt += effectiveLeadText.slice(prev, idx) + '\n';
            prev = idx;
          }
          effectiveLeadText = rebuilt + effectiveLeadText.slice(prev);
        }
        const splitLines = effectiveLeadText
          .replace(/\r\n/g, '\n')
          .split('\n')
          .map((ln) => formatKickerText(ln.trim()))
          .filter((ln) => ln.length > 0);
        for (let li = 0; li < splitLines.length; li++) {
          const lineFs =
            guardedLeadFs !== undefined
              ? leadRunFs
              : rows.length >= 2 && !unifyMergedRows && li < cleanRowFsList.length
                ? clamp(cleanRowFsList[li] || effectiveFs, 10, 220)
                : effectiveFs;
          paragraphs.push({
            align,
            lineHeightRatio,
            runs: [
              {
                text: splitLines[li],
                fontFamily: leadFontFamily,
                fontSizePx: lineFs,
                fontWeight: leadWeight,
                bold: leadWeight >= 600,
                ...(leadItalic ? { italic: true } : {}),
                ...(leadUnderline ? { underline: true } : {}),
                ...(leadHighlight ? { highlightHex: leadHighlight } : {}),
                ...(leadBaselineShift !== undefined ? { baselineShiftPct: leadBaselineShift } : {}),
                ...(letterSpacingPx !== undefined ? { letterSpacingPx } : {}),
                ...(leadShadowSpec ? { shadow: leadShadowSpec } : {}),
                colorHex: leadDefaultColor,
              },
            ],
          });
          plainLines.push(splitLines[li]);
        }
      }
    } else {
      for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
        const row = rows[rowIdx];
        const rowTargetFs =
          rows.length >= 2 && !unifyMergedRows
            ? clamp(cleanRowFsList[rowIdx] || effectiveFs, 10, 220)
            : effectiveFs;
        const runs: RichTextRun[] = [];
        let rowPlain = '';
        for (let ri = 0; ri < row.length; ri++) {
          const span = row[ri];
          const binding = getTextBinding(span.id);
          const spanDefaultColor = resolveVlmArbitratedColor(
            binding?.colorHex || directive?.colorHex,
            span.inkHex,
            planIsDark ? '#F8FAFC' : '#181A1F',
          );
          // Single-row merges unify to robust `rowTargetFs` (prevents 81px "01|" + 59px title jump unless explicit binding);
          // multi-row body/title merges unify uniform rows (`unifyMergedRows`), while tiered merges preserve distinct per-row sizes!
          const boundSpanText =
            binding?.runs && binding.runs.length > 0 ? binding.runs.map((r) => r.text).join('') : binding?.text;
          const guardedSpanFs = resolveOcrAnchoredFontSizePx({
            vlmFontSizePx: binding?.fontSizePx,
            ocrFontSizePx: unifyMergedRows ? rowTargetFs : (span.fontSizePx || rowTargetFs),
            ocrBoxH: span.h,
            lineCount: 1,
            origText: span.text,
            boundText: boundSpanText,
          });
          const runFs = clamp(
            Math.round(guardedSpanFs ?? rowTargetFs),
            10,
            220,
          );
          const spanWeight =
            binding?.fontWeight !== undefined
              ? clamp(Math.round(binding.fontWeight / 100) * 100, 100, 900)
              : fontWeight;
          const spanFamStyle = parseBindingFontFamilyStyle(binding?.fontFamily);
          const spanFontFamily = spanFamStyle
            ? resolveFontStackFromStyle(spanFamStyle, effectiveDs)
            : fontFamily;
          const spanItalic = binding?.italic ?? elItalic;
          const spanUnderline = binding?.underline ?? elUnderline;
          const spanHighlight = normalizeHex6(binding?.highlightHex || elHighlightHex) || undefined;
          const spanBaselineShift = binding?.baselineShiftPct ?? elBaselineShiftPct;
          const spanShadowSpec: ElementShadow | undefined =
            binding?.textShadow === true
              ? { colorHex: '#000000', alpha: 0.42, blurPx: 8, offsetX: 0, offsetY: 2 }
              : binding?.textShadow === false
                ? undefined
                : defaultTextShadowSpec;

          // Pure VLM-First inline rich-text runs[] (e.g. red "01 " + bold "2035年远景" + regular body, or inline "40%")
          if (binding?.runs && binding.runs.length >= 1) {
            const joinedRunText = binding.runs.map((r) => r.text).join('');
            if (joinedRunText.trim()) {
              const spanNonEmptyRuns = binding.runs.filter((r) => Boolean(r.text));
              const spanRunExplicitSizes = spanNonEmptyRuns
                .map((r) => r.fontSizePx)
                .filter((fs): fs is number => typeof fs === 'number' && Number.isFinite(fs));
              const spanRunsUniformSize =
                spanRunExplicitSizes.length > 0 &&
                new Set(spanRunExplicitSizes.map((s) => Math.round(s))).size === 1;
              const needSpace =
                ri > 0 &&
                rowPlain.length > 0 &&
                (/[A-Za-z0-9|｜]$/.test(rowPlain) ||
                  /^[A-Za-z0-9|｜]/.test(joinedRunText) ||
                  span.x - (row[ri - 1].x + row[ri - 1].w) >= effectiveFs * 0.35);
              for (let vri = 0; vri < binding.runs.length; vri++) {
                const vr = binding.runs[vri];
                if (!vr.text) continue;
                const rawChunk = vri === 0 && needSpace ? ` ${vr.text}` : vr.text;
                const chunk = formatKickerText(rawChunk);
                rowPlain += chunk;
                const vrColor = vr.colorHex
                  ? spanNonEmptyRuns.length === 1
                    ? resolveVlmArbitratedColor(vr.colorHex, span.inkHex, spanDefaultColor)
                    : vr.colorHex.toUpperCase()
                  : spanDefaultColor;
                const { fontWeight: vrWeight, bold: vrBold } = resolveVlmRunWeightAndBold(vr, spanWeight);
                const resolvedVrFs =
                  vr.fontSizePx !== undefined && spanRunsUniformSize
                    ? resolveOcrAnchoredFontSizePx({
                        vlmFontSizePx: vr.fontSizePx,
                        ocrFontSizePx: span.fontSizePx || runFs,
                        ocrBoxH: span.h,
                        lineCount: 1,
                        origText: span.text,
                        boundText: joinedRunText,
                      }) ?? runFs
                    : vr.fontSizePx ?? runFs;
                const vrFs = clamp(Math.round(resolvedVrFs), 8, 240);
                const vrFamStyle = parseBindingFontFamilyStyle(vr.fontFamily);
                const vrFontFamily = vrFamStyle
                  ? resolveFontStackFromStyle(vrFamStyle, effectiveDs)
                  : spanFontFamily;
                const vrItalic = vr.italic ?? spanItalic;
                const vrUnderline = vr.underline ?? spanUnderline;
                const vrHighlight = normalizeHex6(vr.highlightHex || spanHighlight) || undefined;
                const vrShift = vr.baselineShiftPct ?? spanBaselineShift;
                const vrShadow: ElementShadow | undefined =
                  vr.textShadow === true
                    ? { colorHex: '#000000', alpha: 0.42, blurPx: 8, offsetX: 0, offsetY: 2 }
                    : vr.textShadow === false
                      ? undefined
                      : spanShadowSpec;
                runs.push({
                  text: chunk,
                  fontFamily: vrFontFamily,
                  fontSizePx: vrFs,
                  fontWeight: vrWeight,
                  bold: vrBold,
                  ...(vrItalic ? { italic: true } : {}),
                  ...(vrUnderline ? { underline: true } : {}),
                  ...(vrHighlight ? { highlightHex: vrHighlight } : {}),
                  ...(vrShift !== undefined ? { baselineShiftPct: vrShift } : {}),
                  ...(letterSpacingPx !== undefined ? { letterSpacingPx } : {}),
                  ...(vrShadow ? { shadow: vrShadow } : {}),
                  colorHex: vrColor,
                });
              }
              continue;
            }
          }

          const spanText = formatKickerText((binding?.text || span.text || '').trim());
          if (!spanText) continue;
          const needSpace =
            ri > 0 &&
            rowPlain.length > 0 &&
            (/[A-Za-z0-9|｜]$/.test(rowPlain) || /^[A-Za-z0-9|｜]/.test(spanText) || span.x - (row[ri - 1].x + row[ri - 1].w) >= effectiveFs * 0.35);
          const textChunk = needSpace ? ` ${spanText}` : spanText;
          rowPlain += textChunk;
          const runColor = spanDefaultColor;
          const prevRun = runs[runs.length - 1];
          if (
            prevRun &&
            prevRun.colorHex &&
            hexRgbDist(prevRun.colorHex, runColor) < 36 &&
            Math.abs((prevRun.fontSizePx ?? effectiveFs) - runFs) <= 2 &&
            (prevRun.fontWeight ?? fontWeight) === spanWeight &&
            (prevRun.fontFamily ?? fontFamily) === spanFontFamily &&
            Boolean(prevRun.italic) === Boolean(spanItalic) &&
            Boolean(prevRun.underline) === Boolean(spanUnderline) &&
            (prevRun.highlightHex || '') === (spanHighlight || '') &&
            (prevRun.baselineShiftPct ?? 0) === (spanBaselineShift ?? 0)
          ) {
            prevRun.text += textChunk;
          } else {
            runs.push({
              text: textChunk,
              fontFamily: spanFontFamily,
              fontSizePx: runFs,
              fontWeight: spanWeight,
              bold: spanWeight >= 600,
              ...(spanItalic ? { italic: true } : {}),
              ...(spanUnderline ? { underline: true } : {}),
              ...(spanHighlight ? { highlightHex: spanHighlight } : {}),
              ...(spanBaselineShift !== undefined ? { baselineShiftPct: spanBaselineShift } : {}),
              ...(letterSpacingPx !== undefined ? { letterSpacingPx } : {}),
              ...(spanShadowSpec ? { shadow: spanShadowSpec } : {}),
              colorHex: runColor,
            });
          }
        }
        if (runs.length > 0) {
          paragraphs.push({
            align,
            lineHeightRatio,
            runs,
          });
          plainLines.push(rowPlain);
        }
      }
    }

    if (paragraphs.length === 0) return null;
    // Choose element-level primaryColor, effectiveFs & effectiveElFontWeight from built runs so explicit `binding.runs`
    // weights/sizes propagate cleanly to `el.fontSizePx`/`el.fontWeight`/`el.bold` while a 2-char red
    // prefix NEVER hijacks `el.colorHex` during downstream contrast/QA/sibling passes!
    const allBuiltRuns = paragraphs.flatMap((p) => p.runs).filter((r) => (r.text || '').trim().length > 0);
    const builtRunSizes = allBuiltRuns
      .map((r) => r.fontSizePx)
      .filter((fs): fs is number => typeof fs === 'number' && Number.isFinite(fs));
    const distinctBuiltSizes = new Set(builtRunSizes);
    if (distinctBuiltSizes.size === 1) {
      effectiveFs = clamp(Math.round(builtRunSizes[0]), 10, 220);
    }
    const joinedPlainTrimmed = plainLines.join('\n').trim();
    const isPageCounterPlain = /^\d{1,2}\s*[/|｜]\s*\d{1,2}$/.test(joinedPlainTrimmed);
    const dominantColorRun =
      allBuiltRuns.length >= 2
        ? isPageCounterPlain
          ? (allBuiltRuns.find((r) => /^\d{1,2}(?:\s*[/|｜]\s*)?$/.test((r.text || '').trim())) ??
              allBuiltRuns[0])
          : [...allBuiltRuns].sort((a, b) => (b.text || '').trim().length - (a.text || '').trim().length)[0]
        : allBuiltRuns[0];
    const primaryColor = (
      dominantColorRun?.colorHex ||
      paragraphs[0].runs[0].colorHex ||
      resolveVlmArbitratedColor(directive?.colorHex, sorted[0].inkHex, planIsDark ? '#F8FAFC' : '#181A1F')
    ).toUpperCase();
    const builtRunWeights = allBuiltRuns.map((r) => r.fontWeight ?? (r.bold ? 700 : fontWeight));
    const distinctBuiltWeights = new Set(builtRunWeights);
    const effectiveElFontWeight =
      distinctBuiltWeights.size === 1
        ? builtRunWeights[0]
        : dominantColorRun?.fontWeight ?? (dominantColorRun?.bold ? 700 : fontWeight);
    const effectiveElFontFamily =
      (isPageCounterPlain && dominantColorRun?.fontFamily) || fontFamily;

    // Expand boxW with CJK font-metric breathing slack & account for `textBindings` text-length changes
    // (e.g. OCR typo repair "农业" -> "现代农业", or tight OCR bbox causing premature 3rd-line wrap).
    const maxBoundLineW = Math.max(
      ...plainLines.map((ln, idx) => {
        const paraRuns = paragraphs[idx]?.runs;
        if (paraRuns && paraRuns.length >= 2) {
          return paraRuns.reduce(
            (sum, r) => sum + estLineVisualW(r.text || '', r.fontSizePx ?? effectiveFs),
            0,
          );
        }
        const lineFs = paraRuns?.[0]?.fontSizePx ?? effectiveFs;
        return estLineVisualW(ln, lineFs);
      }),
    );
    const hasBindingLengthGrowth = useWholeGroupLeadBinding
      ? plainLines.join('').length > rawJoinedText.length
      : sorted.some((b) => {
          const bind = getTextBinding(b.id);
          return Boolean(bind?.text && bind.text.trim().length > b.text.trim().length);
        });
    const padSlack = Math.min(54, Math.max(18, Math.round(effectiveFs * 0.45)));
    const isWrappedSingleOcrParagraph =
      plainLines.length === 1 &&
      ((useWholeGroupLeadBinding && rows.length >= 2) ||
        (boxH >= effectiveFs * 2.1 && maxBoundLineW > boxW * 1.15));
    // Detect body/description replacements where a `textBinding` replaced a short OCR span with a >1.35x wider string:
    // wrap cleanly inside the sibling column pitch / left-feather readable core instead of shooting horizontally across the slide!
    const isExpandedBodyWrap = Boolean(
      plainLines.length === 1 &&
        !isTitleRole &&
        !isBracketedKicker &&
        effectiveFs <= 36 &&
        hasBindingLengthGrowth &&
        maxBoundLineW > boxW * 1.35,
    );
    const slackW =
      (effectiveFs >= 90 && !hasBindingLengthGrowth) || isWrappedSingleOcrParagraph
        ? boxW
        : Math.ceil(maxBoundLineW + padSlack);
    let finalX = clamp(Math.round(x0), 0, 1268);
    const ocrLeadFs = cleanRowFsList[0] || effectiveFs;
    const bindingShrankSingleLine =
      plainLines.length === 1 &&
      !isWrappedSingleOcrParagraph &&
      effectiveFs < ocrLeadFs * 0.9 &&
      slackW < boxW - 12;
    let finalW = bindingShrankSingleLine ? Math.max(48, slackW) : Math.max(boxW, slackW);
    if (bindingShrankSingleLine) {
      if (align === 'center') {
        finalX = clamp(Math.round(x0 + (boxW - finalW) * 0.5), 0, Math.max(0, 1280 - finalW));
      } else if (align === 'right') {
        finalX = clamp(Math.round(x0 + (boxW - finalW)), 0, Math.max(0, 1280 - finalW));
      }
    }
    const isBoundedCardParent =
      parentCont &&
      !parentCont.id.startsWith('bp_frame_inner_canvas') &&
      parentCont.w < 1100 &&
      !(parentCont.shapeKind === 'ellipse' && (x1 - x0 > parentCont.w - 14 || plainLines.length >= 2));
    // Prevent single-line pill/banner headings (e.g. "02 | 建造与红石科技") from wrapping 1 orphan char
    // onto a second line when textBindings/merge added characters slightly wider than the measured pill,
    // while exempting compact number/index badges (w<=64 && h<=64 or <=3 chars) from symmetric widening
    // and never widening any pill horizontally into an adjacent same-band sibling text box!
    const trimmedSingleLine = plainLines.length === 1 ? plainLines[0].trim() : '';
    const isCompactBadgePill = Boolean(
      parentCont &&
        ((parentCont.w <= 64 && parentCont.h <= 64) ||
          (trimmedSingleLine.length > 0 && trimmedSingleLine.length <= 3)),
    );
    const isSingleLineHeaderPill = Boolean(
      isBoundedCardParent &&
        parentCont &&
        plainLines.length === 1 &&
        (parentCont.shapeKind === 'pill' ||
          ((parentCont.id.startsWith('vlm_cont_banner_') || parentCont.id.startsWith('vlm_cont_pill_')) &&
            parentCont.h <= 116)),
    );
    let nestedRightBadgeMaxTextRight: number | undefined;
    if (isSingleLineHeaderPill && !isCompactBadgePill && parentCont) {
      const pillTop = parentCont.y;
      const pillBot = parentCont.y + parentCont.h;
      const pillRight = parentCont.x + parentCont.w;
      const pillCx = parentCont.x + parentCont.w * 0.5;
      const isNestedRightFlankBadgeCandidate = (
        id: string,
        bx: number,
        by: number,
        bw: number,
        bh: number,
        explicitParentId?: string,
      ): boolean => {
        if (bw <= 0 || bh <= 0 || bw > 56 || bh > 56) return false;
        if (bw >= parentCont.w * 0.45 || bh > parentCont.h + 10) return false;
        const vOv = Math.min(pillBot, by + bh) - Math.max(pillTop, by);
        if (vOv < Math.min(parentCont.h, bh) * 0.4) return false;
        const isExplicitChild = explicitParentId === parentCont.id;
        if (!isExplicitChild) {
          const ix = Math.max(0, Math.min(pillRight + 4, bx + bw) - Math.max(parentCont.x - 4, bx));
          const iy = Math.max(0, Math.min(pillBot + 4, by + bh) - Math.max(pillTop - 4, by));
          if ((ix * iy) / Math.max(1, bw * bh) < 0.55) return false;
        }
        const bCx = bx + bw * 0.5;
        const onRightHalfOrTextEnd =
          bCx >= pillCx ||
          (bx >= x0 + (x1 - x0) * 0.4 && bx <= x1 + 24 && bx + bw <= pillRight + 10);
        if (!onRightHalfOrTextEnd) return false;
        const hostsOtherOcrText = rawPerception.ocrBoxes.some((ob) => {
          const obUp = ob.id.toUpperCase();
          if (dropIdSet.has(obUp) || rawIdUpperSet.has(obUp) || !ob.text.trim()) return false;
          const obCx = ob.x + ob.w * 0.5;
          const obCy = ob.y + ob.h * 0.5;
          return obCx >= bx - 2 && obCx <= bx + bw + 2 && obCy >= by - 2 && obCy <= by + bh + 2;
        });
        return !hostsOtherOcrText;
      };

      const nestedRightShapes: FreeformElement[] = [];
      const nestedRightAssets: Array<{ faId: string; box: NestedPillRightBadgeBox }> = [];
      for (const cEl of containerElementById.values()) {
        if (cEl === parentCont || cEl.kind !== 'shape' || isScrimShape(cEl)) continue;
        if (
          isNestedRightFlankBadgeCandidate(
            cEl.id,
            cEl.x,
            cEl.y,
            cEl.w,
            cEl.h,
            explicitChildParentContainerMap.get(cEl.id),
          )
        ) {
          nestedRightShapes.push(cEl);
        }
      }
      for (const fa of nonTableTrappedForegroundAssets) {
        if (!fa.approxBox) continue;
        const prevOverride = nestedPillAssetBoxOverrides.get(fa.id);
        const sm = measuredByKey.get(`asset:${fa.id}`);
        const fb = prevOverride
          ? prevOverride
          : sm?.snapped
            ? { x: Math.round(sm.x), y: Math.round(sm.y), w: Math.round(sm.w), h: Math.round(sm.h) }
            : fa.approxBox;
        const faParentElId = fa.parentId ? rawContainerIdToElId.get(fa.parentId) : undefined;
        if (isNestedRightFlankBadgeCandidate(fa.id, fb.x, fb.y, fb.w, fb.h, faParentElId)) {
          nestedRightAssets.push({
            faId: fa.id,
            box: { id: fa.id, x: Math.round(fb.x), y: Math.round(fb.y), w: Math.round(fb.w), h: Math.round(fb.h) },
          });
        }
      }

      const outerPid = explicitChildParentContainerMap.get(parentCont.id);
      const outerCont = outerPid ? containerElementById.get(outerPid) : undefined;
      const computePillSiblingBounds = () => {
        let minAllowedLeft = outerCont ? Math.max(16, Math.round(outerCont.x + 6)) : 16;
        let maxAllowedRight = outerCont
          ? Math.min(1280 - 16, Math.round(outerCont.x + outerCont.w - 6))
          : 1280 - 16;
        let rightBlockedBySibling = false;
        for (const ob of rawPerception.ocrBoxes) {
          const obUp = ob.id.toUpperCase();
          if (dropIdSet.has(obUp) || rawIdUpperSet.has(obUp) || !ob.text.trim()) continue;
          const vOv = Math.min(pillBot, ob.y + ob.h) - Math.max(pillTop, ob.y);
          if (vOv < Math.min(parentCont.h, ob.h) * 0.25) continue;
          if (ob.x >= pillRight - 8) {
            const sibRightBound = Math.round(ob.x - 6);
            if (sibRightBound < maxAllowedRight) {
              maxAllowedRight = sibRightBound;
              rightBlockedBySibling = true;
            }
          } else if (ob.x + ob.w <= parentCont.x + 8) {
            minAllowedLeft = Math.max(minAllowedLeft, Math.round(ob.x + ob.w + 6));
          }
        }
        return { minAllowedLeft, maxAllowedRight, rightBlockedBySibling };
      };

      if (nestedRightShapes.length > 0 || nestedRightAssets.length > 0) {
        const { minAllowedLeft, maxAllowedRight } = computePillSiblingBounds();
        const badgeBoxes: NestedPillRightBadgeBox[] = [
          ...nestedRightShapes.map((s) => ({ id: s.id, x: s.x, y: s.y, w: s.w, h: s.h })),
          ...nestedRightAssets.map((a) => a.box),
        ];
        const nestedRes = layoutHeaderPillWithNestedRightBadges({
          pill: parentCont,
          badges: badgeBoxes,
          textX: finalX,
          textVisualW: maxBoundLineW,
          fontSizePx: effectiveFs,
          minAllowedLeft,
          maxAllowedRight,
        });
        if (nestedRes) {
          const boxById = new Map(badgeBoxes.map((b) => [b.id, b]));
          for (const s of nestedRightShapes) {
            const nb = boxById.get(s.id);
            if (nb) {
              s.x = nb.x;
              s.y = nb.y;
            }
          }
          for (const a of nestedRightAssets) {
            const nb = boxById.get(a.faId);
            if (nb) {
              nestedPillAssetBoxOverrides.set(a.faId, { x: nb.x, y: nb.y, w: nb.w, h: nb.h });
            }
          }
          if (nestedRes.pillChanged) {
            shiftAdjacentHeaderPillDecorations(
              elements,
              parentCont,
              nestedRes.origPillLeft,
              nestedRes.origPillRight,
              {
                minLeft: outerCont ? Math.max(16, Math.round(outerCont.x + 4)) : 16,
                maxRight: outerCont ? Math.min(1280 - 16, Math.round(outerCont.x + outerCont.w - 4)) : 1280 - 16,
                skipElementIds: new Set(nestedRightShapes.map((s) => s.id)),
              },
            );
          }
          if (parentCont.x < nestedRes.origPillLeft) {
            finalX = Math.max(Math.round(parentCont.x + 8), finalX - (nestedRes.origPillLeft - parentCont.x));
          }
          align = 'left';
          paragraphs.forEach((p) => {
            p.align = 'left';
          });
          nestedRightBadgeMaxTextRight = nestedRes.maxTextRight;
        }
      } else {
        const neededPillW = Math.ceil(maxBoundLineW + Math.max(28, Math.round(effectiveFs * 0.65)));
        if (neededPillW > parentCont.w) {
          const { minAllowedLeft, maxAllowedRight, rightBlockedBySibling } = computePillSiblingBounds();
          const grow = Math.min(96, neededPillW - parentCont.w);
          const maxGrowRight = Math.max(0, maxAllowedRight - pillRight);
          const maxGrowLeft = Math.max(0, parentCont.x - minAllowedLeft);
          const desiredHalfLeft = Math.floor(grow * 0.5);
          const desiredHalfRight = grow - desiredHalfLeft;
          const growRight = Math.min(desiredHalfRight, maxGrowRight);
          const growLeft = rightBlockedBySibling
            ? Math.min(desiredHalfLeft, maxGrowLeft)
            : Math.min(grow - growRight, maxGrowLeft);
          const finalGrowRight = Math.min(grow - growLeft, maxGrowRight);
          const nextPillW = Math.min(1180, parentCont.w + growLeft + finalGrowRight);
          if (nextPillW > parentCont.w) {
            const origPillLeft = parentCont.x;
            const origPillRight = pillRight;
            const appliedGrow = nextPillW - parentCont.w;
            const appliedLeft = Math.min(growLeft, appliedGrow);
            parentCont.x = Math.max(minAllowedLeft, parentCont.x - appliedLeft);
            parentCont.w = Math.min(nextPillW, Math.max(parentCont.w, maxAllowedRight - parentCont.x));
            shiftAdjacentHeaderPillDecorations(elements, parentCont, origPillLeft, origPillRight, {
              minLeft: outerCont ? Math.max(16, Math.round(outerCont.x + 4)) : 16,
              maxRight: outerCont ? Math.min(1280 - 16, Math.round(outerCont.x + outerCont.w - 4)) : 1280 - 16,
            });
          }
        }
      }
    }
    const nestedChildContainers: FreeformElement[] = [];
    if (parentCont) {
      const pArea = Math.max(1, parentCont.w * parentCont.h);
      for (const cEl of containerElementById.values()) {
        if (cEl === parentCont || cEl.kind !== 'shape') continue;
        const isExplicitChild = explicitChildParentContainerMap.get(cEl.id) === parentCont.id;
        let isSpatialChild = false;
        if (!isExplicitChild) {
          const cArea = cEl.w * cEl.h;
          if (cArea > 0 && cArea < pArea * 0.85) {
            const ix = Math.max(
              0,
              Math.min(parentCont.x + parentCont.w, cEl.x + cEl.w) - Math.max(parentCont.x, cEl.x),
            );
            const iy = Math.max(
              0,
              Math.min(parentCont.y + parentCont.h, cEl.y + cEl.h) - Math.max(parentCont.y, cEl.y),
            );
            isSpatialChild = (ix * iy) / cArea >= 0.6;
          }
        }
        if (isExplicitChild || isSpatialChild) {
          nestedChildContainers.push(cEl);
        }
      }
    }
    const parentHasNestedSubContainer = nestedChildContainers.length > 0;
    const parentHasSameRowSiblingText = Boolean(
      parentCont &&
        rawPerception.ocrBoxes.some((ob) => {
          const obUp = ob.id.toUpperCase();
          if (dropIdSet.has(obUp) || rawIdUpperSet.has(obUp) || !ob.text.trim()) return false;
          const obCx = ob.x + ob.w * 0.5;
          const obCy = ob.y + ob.h * 0.5;
          if (
            obCx < parentCont.x - 4 ||
            obCx > parentCont.x + parentCont.w + 4 ||
            obCy < parentCont.y - 4 ||
            obCy > parentCont.y + parentCont.h + 4
          ) {
            return false;
          }
          const curCy = (y0 + y1) * 0.5;
          return Math.abs(obCy - curCy) <= Math.max(18, Math.min(boxH, ob.h) * 0.65);
        }),
    );
    let minLeftBound = isBoundedCardParent ? Math.max(4, parentCont.x + 6) : 4;
    let maxRightBound = isBoundedCardParent
      ? Math.min(1272, parentCont.x + parentCont.w - 8)
      : 1272;
    // Symmetrical right margin for wide standalone non-chrome subtitle/body text (e.g. x=54 -> maxRight=1226)
    // so subtitles align cleanly with card right edges instead of stretching to 1272 over edge flares.
    if (
      !isBoundedCardParent &&
      !isTitleRole &&
      y0 > 92 &&
      y0 < 636 &&
      x0 >= 24 &&
      x0 <= 96
    ) {
      const symRight = Math.min(1272, 1280 - Math.min(64, Math.max(24, Math.round(x0))));
      maxRightBound = Math.min(maxRightBound, symRight);
    }
    if (isBoundedCardParent && parentCont && nestedChildContainers.length > 0) {
      for (const childCont of nestedChildContainers) {
        const vOv = Math.min(y1, childCont.y + childCont.h) - Math.max(y0, childCont.y);
        if (vOv < Math.min(boxH, childCont.h) * 0.25) continue;
        if (childCont.x + childCont.w <= x0 + 6) {
          minLeftBound = Math.max(
            minLeftBound,
            Math.min(Math.round(x0), Math.round(childCont.x + childCont.w + 4)),
          );
        } else if (childCont.x >= x1 - 6) {
          maxRightBound = Math.min(
            maxRightBound,
            Math.max(Math.round(x1), Math.round(childCont.x - 4)),
          );
        }
      }
    }
    if (nestedRightBadgeMaxTextRight !== undefined) {
      maxRightBound = Math.min(maxRightBound, Math.round(nestedRightBadgeMaxTextRight));
    }
    if (
      compactSingleLineRightCap !== undefined &&
      plainLines.length === 1 &&
      trimmedSingleLine.length > 0 &&
      trimmedSingleLine.length <= 4 &&
      compactSingleLineRightCap - finalX >= Math.ceil(maxBoundLineW + 4)
    ) {
      maxRightBound = Math.min(maxRightBound, compactSingleLineRightCap);
    }
    let cappedByColumnOrFeatherWrap = false;
    if (!isBoundedCardParent && finalW > boxW) {
      // (a) Sibling-column horizontal pitch cap for expanded body/description bindings:
      // if >= 2 peer columns exist in the same horizontal band, cap to `peerPitch - 16` so longer outline
      // descriptions wrap cleanly onto 2-3 lines inside their column instead of invading adjacent columns/photos!
      if (isExpandedBodyWrap) {
        const bandTol = Math.max(24, Math.round(boxH * 0.65));
        const colAnchorXs: number[] = [Math.round(x0)];
        for (const ob of rawPerception.ocrBoxes) {
          const obUp = ob.id.toUpperCase();
          if (dropIdSet.has(obUp) || rawIdUpperSet.has(obUp) || !ob.text.trim()) continue;
          if (Math.abs(ob.y - y0) > bandTol) continue;
          const obFs = ob.fontSizePx || effectiveFs;
          const fsRatio = Math.min(obFs, effectiveFs) / Math.max(1, Math.max(obFs, effectiveFs));
          if (fsRatio < 0.72) continue;
          if (!colAnchorXs.some((cx) => Math.abs(cx - ob.x) <= 28)) {
            colAnchorXs.push(Math.round(ob.x));
          }
        }
        colAnchorXs.sort((a, b) => a - b);
        if (colAnchorXs.length >= 2) {
          const nextColX = colAnchorXs.find((cx) => cx > x0 + 40);
          if (nextColX !== undefined) {
            const nextBound = Math.max(Math.round(x1), Math.round(nextColX - 16));
            if (nextBound < maxRightBound) {
              maxRightBound = nextBound;
              cappedByColumnOrFeatherWrap = true;
            }
          }
          const pitches: number[] = [];
          for (let ci = 1; ci < colAnchorXs.length; ci++) {
            const p = colAnchorXs[ci] - colAnchorXs[ci - 1];
            if (p >= 96 && p <= 620) pitches.push(p);
          }
          if (pitches.length >= 1) {
            const peerPitch = Math.round(medianNumber(pitches));
            const pitchRight = Math.max(Math.round(x1), Math.round(x0 + peerPitch - 16));
            if (pitchRight < maxRightBound) {
              maxRightBound = pitchRight;
              cappedByColumnOrFeatherWrap = true;
            }
          }
        }
      }

      // (b) Never let breathing-slack expansion cross into an adjacent non-feathered photo OR shoot past a
      // left-feathered photo's opaque readable core (`photo.x + featherReadableW`) onto the unfeathered subject!
      for (const fa of nonTableTrappedForegroundAssets) {
        if (!fa.approxBox) continue;
        const snappedM = measuredByKey.get(`asset:${fa.id}`);
        const rawAb = snappedM?.snapped
          ? { x: snappedM.x, y: snappedM.y, w: snappedM.w, h: snappedM.h }
          : fa.approxBox;
        const ab =
          snappedM?.snapped && fa.bleedMode && fa.bleedMode !== 'none'
            ? clampBleedEdgesOnSnappedBox(fa.approxBox, rawAb, fa.bleedMode)
            : rawAb;
        if (ab.w < 100 || ab.h < 80) continue;
        const vOverlap = Math.min(y1, ab.y + ab.h) - Math.max(y0, ab.y);
        if (vOverlap < Math.min(boxH, ab.h) * 0.25) continue;

        if (fa.edgeFade?.left?.mode === 'fade') {
          const maxCov = Math.min(Math.round(ab.w * 0.42), ab.w >= 1100 ? 460 : 340);
          const minSmoothCov =
            ab.w >= 460 && ab.h >= 460 ? Math.min(Math.round(ab.w * 0.28), 220) : 24;
          const reqCov = fa.edgeFade.left.coveragePx;
          const featherCov =
            reqCov !== undefined
              ? Math.round(clamp(Math.max(reqCov, minSmoothCov), 24, Math.max(minSmoothCov, maxCov)))
              : Math.round(clamp(Math.max(ab.w * 0.28, minSmoothCov), 24, Math.max(minSmoothCov, maxCov)));
          const featherReadableW = Math.round(featherCov * 0.78);
          const featherReadableRight = Math.min(1272, Math.round(ab.x + featherReadableW));
          if (x0 < featherReadableRight - 40 && x1 <= featherReadableRight + 40) {
            const nextBound = Math.max(Math.round(x1), featherReadableRight);
            if (nextBound < maxRightBound) {
              maxRightBound = nextBound;
              if (isExpandedBodyWrap) cappedByColumnOrFeatherWrap = true;
            }
          }
          continue;
        }
        if (ab.x >= x1 - 6) {
          maxRightBound = Math.min(maxRightBound, Math.max(Math.round(x1), Math.round(ab.x - 6)));
        }
      }
      for (const cEl of containerElementById.values()) {
        if (cEl === parentCont || cEl.kind !== 'shape' || cEl.w < 120 || cEl.h < 100 || cEl.w >= 960) continue;
        const vOverlap = Math.min(y1, cEl.y + cEl.h) - Math.max(y0, cEl.y);
        if (vOverlap >= Math.min(boxH, cEl.h) * 0.25 && cEl.x >= x1 - 6) {
          maxRightBound = Math.min(maxRightBound, Math.max(Math.round(x1), Math.round(cEl.x - 6)));
        }
      }
    }
    // Vertical `kind === 'line'` dividers act as strict column right-bound barriers (`line.x - 14`)
    // so borderless column body text (e.g. S1 T11) never crosses a vertical column divider.
    let cappedByVerticalDivider = false;
    for (const lineEl of elements) {
      if (lineEl.kind !== 'line' || lineEl.points?.length) continue;
      if (lineEl.h <= lineEl.w * 2) continue;
      if (lineEl.x < x0 + 40) continue;
      if (isBoundedCardParent && parentCont && lineEl.x >= parentCont.x + parentCont.w - 16) continue;
      if (x1 > lineEl.x + 80) continue;
      const vOverlap = Math.min(y1, lineEl.y + lineEl.h) - Math.max(y0, lineEl.y);
      if (vOverlap < Math.min(boxH, lineEl.h) * 0.25) continue;
      const dividerBound = Math.round(lineEl.x - 14);
      if (
        dividerBound < maxRightBound &&
        dividerBound - finalX >= 60 &&
        (finalW > boxW || x1 > lineEl.x - 6)
      ) {
        maxRightBound = dividerBound;
        cappedByVerticalDivider = true;
        cappedByColumnOrFeatherWrap = true;
      }
    }
    const canSnapToParentPillCenter = Boolean(
      isSingleLineHeaderPill &&
        align === 'center' &&
        parentCont &&
        !parentHasNestedSubContainer &&
        !parentHasSameRowSiblingText,
    );
    if (
      canSnapToParentPillCenter ||
      finalW > boxW ||
      (cappedByVerticalDivider && finalX + finalW > maxRightBound) ||
      (nestedRightBadgeMaxTextRight !== undefined && finalX + finalW > maxRightBound)
    ) {
      if (align === 'center') {
        const origCenter = canSnapToParentPillCenter && parentCont
          ? parentCont.x + parentCont.w * 0.5
          : x0 + (x1 - x0) * 0.5;
        const leftLimit = canSnapToParentPillCenter && parentCont
          ? Math.max(4, parentCont.x + 2)
          : minLeftBound;
        const rightLimit = canSnapToParentPillCenter && parentCont
          ? Math.min(1272, parentCont.x + parentCont.w - 2)
          : maxRightBound;
        const maxAvailW = Math.max(16, rightLimit - leftLimit);
        finalW = Math.min(finalW, maxAvailW);
        finalX = clamp(
          Math.round(origCenter - finalW * 0.5),
          leftLimit,
          Math.max(leftLimit, rightLimit - finalW),
        );
      } else if (align === 'right') {
        const origRight = Math.min(maxRightBound, Math.round(x1 + 6));
        const maxAvailW = Math.max(16, origRight - minLeftBound);
        finalW = Math.min(finalW, maxAvailW);
        finalX = Math.max(minLeftBound, origRight - finalW);
      } else {
        const maxAvailW = Math.max(16, maxRightBound - finalX);
        finalW = Math.min(finalW, maxAvailW);
      }
    }
    const isRightBandPageCounter = Boolean(
      !isBoundedCardParent &&
        plainLines.length === 1 &&
        (y0 <= 92 || y0 >= 636) &&
        x0 >= 880 &&
        /^\d{1,2}\s*[/|｜]\s*\d{1,2}$/.test(trimmedSingleLine) &&
        !bindingAlign &&
        !directive?.align,
    );
    if (isRightBandPageCounter) {
      const anchoredRight = Math.min(1272, Math.round(x1));
      finalX = Math.max(800, Math.round(anchoredRight - finalW));
    } else if (
      !isBoundedCardParent &&
      plainLines.length === 1 &&
      (y0 <= 92 || y0 >= 636) &&
      finalX + finalW > 1272 &&
      finalX >= 800
    ) {
      finalX = Math.max(800, Math.round(1272 - finalW));
    }
    finalW = clamp(Math.round(finalW), 16, 1280 - finalX);

    // Honest initial text boxH: match rendered CSS line-height (`lines * fs * lh + 4`) so Chromium
    // `measureAndRepairSlide` stops false-triggering 10-30% pre-QA font shrinks (including wrapped column replacements!).
    const estWrappedLineCount =
      cappedByColumnOrFeatherWrap && plainLines.length === 1 && maxBoundLineW > finalW - 8
        ? Math.max(1, Math.ceil(maxBoundLineW / Math.max(48, finalW - 8)))
        : Math.max(1, plainLines.length);
    const honestBoxH = clamp(
      Math.max(boxH, Math.ceil(estWrappedLineCount * effectiveFs * lineHeightRatio + 4)),
      16,
      720 - Math.max(0, Math.round(y0)),
    );
    let finalY = clamp(Math.round(y0), 0, 704);
    let finalH = honestBoxH;
    let finalAlign = isRightBandPageCounter ? 'right' : align;
    if (isRightBandPageCounter) {
      paragraphs.forEach((p) => {
        p.align = 'right';
      });
    }
    const isSmallCircleBadgeParent = Boolean(
      parentCont &&
        parentCont.shapeKind === 'ellipse' &&
        parentCont.w <= 96 &&
        parentCont.h <= 96 &&
        plainLines.length === 1 &&
        plainLines[0].length <= 8,
    );
    if (isSmallCircleBadgeParent && parentCont) {
      // Center short single-line labels (e.g. 4-digit year badges "2019".."2030") cleanly inside small circles
      // and cap fontSizePx so digits NEVER wrap mid-number ("201\n9") outside the circle!
      finalAlign = 'center';
      finalX = Math.max(0, Math.round(parentCont.x + 2));
      finalY = Math.max(0, Math.round(parentCont.y + 2));
      finalW = Math.max(16, Math.round(parentCont.w - 4));
      finalH = Math.max(16, Math.round(parentCont.h - 4));
      const innerAvailW = Math.max(12, parentCont.w - 8);
      const visWAtCurFs = estLineVisualW(plainLines[0], effectiveFs);
      const maxSingleLineFs =
        visWAtCurFs > innerAvailW
          ? Math.max(11, Math.floor((effectiveFs * innerAvailW) / Math.max(1, visWAtCurFs)))
          : effectiveFs;
      const circleCapFs = Math.min(maxSingleLineFs, Math.max(11, Math.floor(parentCont.h * 0.42)));
      if (circleCapFs < effectiveFs) {
        effectiveFs = circleCapFs;
      }
      paragraphs.forEach((p) => {
        p.align = 'center';
        p.runs.forEach((r) => {
          if ((r.fontSizePx ?? effectiveFs) > effectiveFs) r.fontSizePx = effectiveFs;
        });
      });
    }

    // Apply explicit VLM `textBindings[T#].dx` / `dy` nudge cleanly within canvas bounds
    if (bindingDx) {
      finalX = clamp(Math.round(finalX + bindingDx), 0, Math.max(0, 1280 - finalW));
    }
    if (bindingDy) {
      finalY = clamp(Math.round(finalY + bindingDy), 0, Math.max(0, 720 - finalH));
    }

    const isMiddleValignParent = Boolean(
      parentCont &&
        (parentCont.name === '蓝图胶囊标题条' ||
          parentCont.shapeKind === 'pill' ||
          parentCont.shapeKind === 'chevron' ||
          parentCont.shapeKind === 'homePlate' ||
          parentCont.shapeKind === 'ellipse' ||
          ((parentCont.id.startsWith('vlm_cont_tab-block_') || parentCont.id.startsWith('vlm_cont_banner_')) &&
            parentCont.h <= 76 &&
            plainLines.length === 1)),
    );
    const resolvedValign: 'top' | 'middle' | 'bottom' =
      bindingValign || directive?.valign || (isMiddleValignParent ? 'middle' : 'top');

    // Wire explicit VLM text `rotationDeg` (binding -> directive), defaulting to rotated parent card's `rotationDeg`
    // when bound via `labelTextIds` to a rotated container (or sitting inside a gently tilted card/Polaroid host)!
    const explicitTextRotationDeg =
      bindingRotationDeg !== undefined
        ? bindingRotationDeg
        : typeof directive?.rotationDeg === 'number' && Number.isFinite(directive.rotationDeg)
          ? directive.rotationDeg
          : undefined;
    const explicitBoundContId = rawIds
      .map((rid) => rawTextIdToContainerElId.get(rid.toUpperCase()))
      .find((cid): cid is string => Boolean(cid && containerElementById.has(cid)));
    const explicitBoundCont = explicitBoundContId ? containerElementById.get(explicitBoundContId) : undefined;
    const inheritedContRotationDeg = (() => {
      if (explicitBoundCont) {
        if (
          explicitBoundCont.shapeKind !== 'ellipse' &&
          typeof explicitBoundCont.rotationDeg === 'number' &&
          Math.abs(explicitBoundCont.rotationDeg) >= 0.5
        ) {
          return explicitBoundCont.rotationDeg;
        }
        const outerPid = explicitChildParentContainerMap.get(explicitBoundCont.id);
        const outerCont = outerPid ? containerElementById.get(outerPid) : undefined;
        if (
          outerCont &&
          outerCont.shapeKind !== 'ellipse' &&
          typeof outerCont.rotationDeg === 'number' &&
          Math.abs(outerCont.rotationDeg) >= 0.5
        ) {
          return outerCont.rotationDeg;
        }
        return undefined;
      }
      if (
        parentCont &&
        (parentCont.id.startsWith('vlm_cont_card_') ||
          parentCont.id.startsWith('vlm_cont_tab-block_') ||
          parentCont.id.startsWith('vlm_cont_banner_') ||
          parentCont.id.startsWith('vlm_cont_pill_')) &&
        typeof parentCont.rotationDeg === 'number' &&
        Math.abs(parentCont.rotationDeg) >= 0.5 &&
        Math.abs(parentCont.rotationDeg) <= 25
      ) {
        return parentCont.rotationDeg;
      }
      return undefined;
    })();
    const resolvedTextRotationDeg =
      explicitTextRotationDeg !== undefined ? explicitTextRotationDeg : inheritedContRotationDeg;

    const elId = sorted[0].id;
    const textEl: FreeformElement = {
      id: elId,
      name: normRole ? `文本_${normRole}_${elId}` : `文本_${elId}`,
      kind: 'text',
      ...(normRole ? { textRole: normRole } : {}),
      x: finalX,
      y: finalY,
      w: finalW,
      h: finalH,
      zIndex: parentCont && (parentCont.zIndex ?? 0) >= 4 ? 14 : 13,
      opacity: 1,
      ...(typeof resolvedTextRotationDeg === 'number' &&
      Number.isFinite(resolvedTextRotationDeg) &&
      Math.abs(resolvedTextRotationDeg) >= 0.5
        ? { rotationDeg: resolvedTextRotationDeg }
        : {}),
      text: plainLines.join('\n'),
      paragraphs,
      fontFamily: effectiveElFontFamily,
      fontSizePx: effectiveFs,
      fontWeight: effectiveElFontWeight,
      bold: effectiveElFontWeight >= 600,
      ...(elItalic ? { italic: true } : {}),
      ...(elUnderline ? { underline: true } : {}),
      ...(elHighlightHex ? { highlightHex: elHighlightHex } : {}),
      ...(elBaselineShiftPct !== undefined ? { baselineShiftPct: elBaselineShiftPct } : {}),
      ...(letterSpacingPx !== undefined ? { letterSpacingPx } : {}),
      ...(defaultTextShadowSpec ? { textShadow: defaultTextShadowSpec } : {}),
      colorHex: primaryColor,
      align: finalAlign,
      valign: resolvedValign,
      lineHeightRatio,
      ...(sorted.length === 1 && sorted[0].isVertical ? { verticalText: true } : {}),
    };

    // AGENTS.md #6: Outlined / 3D display titles use solid core fill + textStroke, NEVER dark-edge textGradient!
    if (isOutlined) {
      if (!isDisplayOutlined && hasExplicitDirectiveStroke) {
        // Explicit `directive.strokeHex` on a regular (non-3D) sans/pixel label: apply clean `textStroke`
        // WITHOUT forcing unwanted 3D hard shadow unless VLM explicitly set `textShadow: true`!
        const strokeHex = (normalizeHex6(directive?.strokeHex) || '#141414').toUpperCase();
        const strokeW = clamp(directive?.strokeWidthPx ?? (effectiveFs >= 42 ? 3 : 2), 1, 8);
        delete textEl.textGradient;
        textEl.textStroke = { colorHex: strokeHex, widthPx: strokeW, alpha: 1 };
        textEl.paragraphs?.forEach((p) =>
          p.runs.forEach((r) => {
            delete r.gradient;
            r.textStroke = { colorHex: strokeHex, widthPx: strokeW, alpha: 1 };
          }),
        );
      } else {
        let strokeHex = directive?.strokeHex || sorted.find((b) => b.textStroke?.colorHex)?.textStroke?.colorHex;
        let strokeW = directive?.strokeWidthPx ?? sorted.find((b) => b.textStroke?.widthPx)?.textStroke?.widthPx;
        let fillHex = directive?.colorHex || primaryColor;
        let hasHardShadow = false;
        let shadowHex = '#111111';
        let shadowOffset = 4;

        // Always probe Python outlined-text caliper on raster reference so 3D hard shadow (`hasHardShadow` /
        // `shadowHex` / `shadowOffsetPx`) is ALWAYS captured even when VLM already supplied `strokeHex`!
        const explicitVlmOutlinedFill =
          directive?.colorHex || allSpanBindings.find((b) => Boolean(b.colorHex))?.colorHex;
        if (isRasterDataUrl(referenceImageDataUrl)) {
          try {
            const measuredOut = await measureOutlinedTextStyleViaPython({
              imageBase64: referenceImageDataUrl,
              box: { x: textEl.x, y: textEl.y, w: textEl.w, h: textEl.h },
            });
            fillHex = resolveVlmArbitratedColor(explicitVlmOutlinedFill, measuredOut.fillHex, fillHex);
            strokeHex = strokeHex || measuredOut.strokeHex || '#141414';
            strokeW = strokeW ?? (measuredOut.strokeWidthPx > 0 ? measuredOut.strokeWidthPx : 3);
            const vlmOptedOutlinedOrShadow =
              directive?.fontFamilyStyle === 'display-outlined' || elTextShadowFlag === true;
            hasHardShadow =
              elTextShadowFlag === false
                ? false
                : vlmOptedOutlinedOrShadow && Boolean(measuredOut.hasHardShadow);
            shadowHex = measuredOut.shadowHex || '#111111';
            shadowOffset = measuredOut.shadowOffsetPx || 4;
          } catch {
            strokeHex = strokeHex || '#141414';
            strokeW = strokeW ?? 3;
          }
        }
        strokeHex = (strokeHex || '#141414').toUpperCase();
        strokeW = clamp(strokeW ?? 3, 1, 8);
        // Preserve distinct per-run `colorHex` when multi-color `runs[]` were authored on an outlined display title!
        const distinctRunColors = new Set(
          allBuiltRuns.map((r) => normalizeHex6(r.colorHex)).filter((c): c is string => Boolean(c)),
        );
        const hasMultiColorRuns = distinctRunColors.size >= 2;
        if (!hasMultiColorRuns) {
          textEl.colorHex = fillHex;
        }
        textEl.fontWeight = Math.max(textEl.fontWeight ?? 800, 800);
        textEl.bold = true;
        delete textEl.textGradient;
        textEl.textStroke = { colorHex: strokeHex, widthPx: strokeW, alpha: 1 };
        const effectiveShadowHex =
          planIsDark && hexRgbDist(shadowHex, backgroundColor) < 28 ? '#040404' : shadowHex;
        const shadowSpec = hasHardShadow
          ? {
              colorHex: effectiveShadowHex,
              alpha: 0.92,
              blurPx: 0,
              offsetX: Math.max(2, Math.round(shadowOffset * 0.55)),
              offsetY: Math.max(3, Math.round(shadowOffset * 1.1)),
            }
          : undefined;
        if (shadowSpec) textEl.textShadow = shadowSpec;
        textEl.paragraphs?.forEach((p) =>
          p.runs.forEach((r) => {
            if (!hasMultiColorRuns || !normalizeHex6(r.colorHex)) {
              r.colorHex = fillHex;
            }
            r.fontWeight = textEl.fontWeight;
            r.bold = true;
            delete r.gradient;
            r.textStroke = { colorHex: strokeHex!, widthPx: strokeW!, alpha: 1 };
            if (shadowSpec) r.shadow = shadowSpec;
          }),
        );
      }
    }

    if (parentCont) {
      explicitLabelContainerMap.set(textEl.id, parentCont.id);
    }
    if (directive?.styleGroup?.trim()) {
      textStyleGroupByElId.set(textEl.id, directive.styleGroup.trim());
    }
    for (const b of sorted) {
      textElByRawId.set(b.id.toUpperCase(), textEl);
    }
    return textEl;
  };

  // 4a) Build VLM-declared mergeGroups first
  for (const mg of plan.textDirectives?.mergeGroups || []) {
    const groupBoxes: RawOcrTextBox[] = [];
    for (const rawId of mg.ids || []) {
      const key = rawId.trim().toUpperCase();
      if (dropIdSet.has(key) || consumedOcrIds.has(key)) continue;
      const found = ocrById.get(key);
      if (found) {
        groupBoxes.push(found);
        consumedOcrIds.add(key);
      }
    }
    if (groupBoxes.length > 0) {
      const mergedEl = await buildTextElementFromBoxes(groupBoxes, mg);
      if (mergedEl) elements.push(mergedEl);
    }
  }

  // 4b) Emit every remaining non-dropped, non-merged raw OCR box losslessly
  for (const box of rawPerception.ocrBoxes) {
    const key = box.id.toUpperCase();
    if (dropIdSet.has(key) || consumedOcrIds.has(key)) continue;
    consumedOcrIds.add(key);
    const singleEl = await buildTextElementFromBoxes([box]);
    if (singleEl) elements.push(singleEl);
  }

  // 4c) Apply any extra typographyAdjustments (prefixFix / outlined-3d / explicit weight / family)
  for (const adj of plan.typographyAdjustments || []) {
    const key = (adj.textId || adj.textTag || '').trim().toUpperCase();
    if (!key) continue;
    const tEl = textElByRawId.get(key);
    if (!tEl) continue;
    if (adj.prefixFix && adj.prefixFix.length > 0 && tEl.text && !tEl.text.trimStart().startsWith(adj.prefixFix.trim())) {
      tEl.text = `${adj.prefixFix}${tEl.text}`;
      if (tEl.paragraphs?.[0]?.runs?.[0]) {
        tEl.paragraphs[0].runs[0].text = `${adj.prefixFix}${tEl.paragraphs[0].runs[0].text}`;
      }
    }
    if (adj.fontFamilyHint) {
      const fam = resolveFontStackFromStyle(adj.fontFamilyHint, effectiveDs);
      tEl.fontFamily = fam;
      tEl.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.fontFamily = fam; }));
    }
    if (typeof adj.fontSizePxHint === 'number' && Number.isFinite(adj.fontSizePxHint)) {
      const prevElFs = tEl.fontSizePx || 16;
      const nextFs = clamp(Math.round(adj.fontSizePxHint), 10, 240);
      const allRuns = (tEl.paragraphs || []).flatMap((p) => p.runs);
      const runSizes = allRuns
        .map((r) => r.fontSizePx)
        .filter((fs): fs is number => typeof fs === 'number' && Number.isFinite(fs));
      const distinctRunSizes = new Set(runSizes);
      tEl.fontSizePx = nextFs;
      if (allRuns.length > 0) {
        if (distinctRunSizes.size <= 1) {
          // Uniform single-size / single-run text: assign directly (ZERO double-scaling!)
          for (const r of allRuns) r.fontSizePx = nextFs;
        } else {
          // Multi-tier runs: anchor scale ratio on actual run sizes (not stale OCR prevFs) and never re-scale runs already at nextFs!
          const baseRunFs = Math.max(...runSizes);
          const ratio = baseRunFs > 0 ? nextFs / baseRunFs : 1;
          if (Math.abs(ratio - 1) > 0.02) {
            for (const r of allRuns) {
              const curR = r.fontSizePx ?? baseRunFs;
              if (Math.abs(curR - nextFs) <= 1) continue;
              r.fontSizePx = clamp(Math.round(curR * ratio), 10, 240);
            }
          }
        }
      }
      // Trim stale trailing box whitespace when a single-line heading/title shrinks so its empty right tail
      // never grazes an adjacent light/dark card and triggers false contrast failures!
      if (nextFs < prevElFs && tEl.text && !tEl.text.includes('\n')) {
        const lineStr = tEl.text.trim();
        if (lineStr.length > 0 && tEl.h < prevElFs * 2.1) {
          const p0Runs = tEl.paragraphs?.[0]?.runs;
          const rawW =
            p0Runs && p0Runs.length >= 2
              ? p0Runs.reduce((sum, r) => sum + estLineVisualW(r.text || '', r.fontSizePx ?? nextFs), 0)
              : estLineVisualW(lineStr, nextFs);
          const lsExtra = (tEl.letterSpacingPx ?? 0) * Math.max(0, lineStr.length - 1);
          const compactW = Math.max(48, Math.ceil(rawW + lsExtra + Math.min(36, Math.max(18, Math.round(nextFs * 0.35)))));
          if (compactW < tEl.w - 8) {
            if (tEl.align === 'center') {
              tEl.x = clamp(Math.round(tEl.x + (tEl.w - compactW) * 0.5), 0, Math.max(0, 1280 - compactW));
            } else if (tEl.align === 'right') {
              tEl.x = clamp(Math.round(tEl.x + (tEl.w - compactW)), 0, Math.max(0, 1280 - compactW));
            }
            tEl.w = compactW;
          }
        }
      }
    }
    if (typeof adj.fontWeight === 'number' && Number.isFinite(adj.fontWeight)) {
      const nw = clamp(Math.round(adj.fontWeight / 100) * 100, 100, 900);
      tEl.fontWeight = nw;
      tEl.bold = nw >= 600;
      tEl.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.fontWeight = nw; r.bold = nw >= 600; }));
    }
    if (adj.align) {
      tEl.align = adj.align;
      tEl.paragraphs?.forEach((p) => { p.align = adj.align; });
    }
    if (adj.colorHex) {
      tEl.colorHex = adj.colorHex;
      tEl.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.colorHex = adj.colorHex; }));
    }
    if (adj.preserveTrailingPunctuation === false && tEl.text) {
      tEl.text = tEl.text.replace(/[，。；、,.]+$/u, '');
      const lastP = tEl.paragraphs?.[tEl.paragraphs.length - 1];
      const lastR = lastP?.runs?.[lastP.runs.length - 1];
      if (lastR?.text) lastR.text = lastR.text.replace(/[，。；、,.]+$/u, '');
    }
    if (adj.styleMode === 'outlined-3d') {
      const fillHex = adj.fillHexHint || tEl.colorHex || '#F4AE2E';
      const strokeHex = adj.strokeHexHint || '#141414';
      const strokeW = clamp(adj.strokeWidthPx ?? 3.5, 1.5, 8);
      tEl.colorHex = fillHex;
      delete tEl.textGradient;
      tEl.textStroke = { colorHex: strokeHex, widthPx: strokeW, alpha: 1 };
      const hardShadow = adj.hasHardShadow
        ? { colorHex: '#111111', alpha: 0.9, blurPx: 0, offsetX: 3, offsetY: 5 }
        : undefined;
      if (hardShadow) tEl.textShadow = hardShadow;
      tEl.paragraphs?.forEach((p) =>
        p.runs.forEach((r) => {
          r.colorHex = fillHex;
          delete r.gradient;
          r.textStroke = { colorHex: strokeHex, widthPx: strokeW, alpha: 1 };
          if (hardShadow) r.shadow = hardShadow;
        }),
      );
    } else if (adj.hasHardShadow) {
      const hardShadow = { colorHex: '#111111', alpha: 0.88, blurPx: 0, offsetX: 2, offsetY: 4 };
      tEl.textShadow = hardShadow;
      tEl.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.shadow = hardShadow; }));
    }
  }

  // ── 5) Native Charts (<c:chart>) & Native Tables (<a:tbl>) with Snapped-Only Caliper Coordinates ──
  for (const nc of (plan.nativeCharts || []).slice(0, 4)) {
    const labels = nc.labels.map((l) => String(l || '').trim()).filter(Boolean);
    if (labels.length === 0) continue;
    const series = nc.series
      .map((s) => ({
        name: String(s.name || 'Series').trim() || 'Series',
        values: Array.from({ length: labels.length }, (_, idx) =>
          typeof s.values[idx] === 'number' && Number.isFinite(s.values[idx]) ? s.values[idx] : 0,
        ),
      }))
      .filter((s) => s.values.length > 0);
    if (series.length === 0) continue;
    const chartSrcBox = nc.approxBox;
    const cx = clamp(Math.round(chartSrcBox.x), 0, 1220);
    const cy = clamp(Math.round(chartSrcBox.y), 0, 660);
    const cw = clamp(Math.round(chartSrcBox.w), 120, 1280 - cx);
    const ch = clamp(Math.round(chartSrcBox.h), 80, 720 - cy);
    const chartEl: FreeformElement = {
      id: `bp_plan_chart_${nc.id}`,
      name: nc.title ? `原生可编辑图表：${nc.title.slice(0, 20)}` : `原生可编辑图表_${nc.id}`,
      kind: 'chart',
      x: cx,
      y: cy,
      w: cw,
      h: ch,
      zIndex: 6,
      opacity: 1,
      chart: {
        type: nc.chartType,
        ...(nc.title ? { title: nc.title } : {}),
        labels,
        series,
        ...(nc.unit ? { unit: nc.unit } : {}),
        ...(nc.barDir ? { barDir: nc.barDir } : {}),
        ...(nc.grouping ? { grouping: nc.grouping } : {}),
        ...(nc.seriesColors && nc.seriesColors.length > 0 ? { seriesColors: nc.seriesColors } : {}),
        ...(nc.showLegend !== undefined ? { showLegend: nc.showLegend } : {}),
        ...(nc.showDataLabels !== undefined ? { showDataLabels: nc.showDataLabels } : {}),
        ...(typeof (nc as { showUnitInDataLabels?: boolean }).showUnitInDataLabels === 'boolean'
          ? { showUnitInDataLabels: (nc as { showUnitInDataLabels?: boolean }).showUnitInDataLabels }
          : {}),
      },
    };
    elements.push(chartEl);
    nativeChartCount++;

    // Doughnut / Pie Floating Center-Hole Title Protection:
    // If any text element sits inside the radial chart's inner region (`|dx| < 0.32*w, |dy| < 0.32*h`),
    // ensure side legend NEVER shifts the ring off-center onto the title, and align the title cleanly inside the center hole!
    if ((nc.chartType === 'doughnut' || nc.chartType === 'pie') && chartEl.chart) {
      const chartCx = cx + cw * 0.5;
      const chartCy = cy + ch * 0.5;
      const centerTexts = elements.filter((el) => {
        if (el.kind !== 'text' || el.verticalText || !(el.text || '').trim()) return false;
        const txc = el.x + el.w * 0.5;
        const tyc = el.y + el.h * 0.5;
        return (
          Math.abs(txc - chartCx) < cw * 0.32 &&
          Math.abs(tyc - chartCy) < ch * 0.32 &&
          el.w <= cw * 0.72 &&
          el.h <= ch * 0.55
        );
      });
      if (centerTexts.length > 0) {
        const useBottomLegend = nc.showLegend === true;
        if (!useBottomLegend) {
          chartEl.chart.showLegend = false;
        } else {
          (chartEl.chart as typeof chartEl.chart & { legendPos?: 'bottom' | 'right' }).legendPos = 'bottom';
        }
        // Match svg-chart.ts ring geometry exactly (`cx = cw * 0.5`, `cy = useBottomLegend ? (ch - 48) * 0.5 : ch * 0.5`)
        const showDL = chartEl.chart.showDataLabels ?? true;
        const isCompactChart = cw <= 320 || ch <= 210;
        const padW = showDL ? (isCompactChart ? 56 : 76) : 28;
        const padH = showDL ? (isCompactChart ? 40 : 52) : 28;
        const availW = Math.max(40, cw - padW);
        const availH = useBottomLegend
          ? Math.max(40, ch - 48 - (showDL ? (isCompactChart ? 32 : 44) : 20))
          : Math.max(40, ch - padH);
        const outerR = Math.min(availW, availH) * 0.44;
        const innerR = nc.chartType === 'doughnut' ? outerR * 0.56 : outerR * 0.52;
        const innerHoleDiam = innerR * 2;
        const maxTitleW = Math.max(64, Math.round(innerHoleDiam * 0.88));
        const maxHoleH = Math.max(40, Math.round(innerHoleDiam * 0.86));
        const targetCx = cx + cw * 0.5;
        const targetCy = cy + (useBottomLegend ? (ch - 48) * 0.5 : ch * 0.5);

        const orderedCenter = [...centerTexts].sort((a, b) => a.y - b.y);
        for (const ct of orderedCenter) {
          const nextW = Math.min(ct.w, maxTitleW);
          ct.w = clamp(Math.round(nextW), 48, 1280);
          let curFs = ct.fontSizePx ?? ct.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 18;
          const lh = ct.lineHeightRatio ?? 1.24;
          const rawLines = (ct.text || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
          const computeWrappedH = (fs: number): number => {
            const usableW = Math.max(36, ct.w - 6);
            const wrappedCount = rawLines.reduce(
              (sum, ln) => sum + Math.max(1, Math.ceil(estLineVisualW(ln, fs) / usableW)),
              0,
            );
            return Math.ceil(Math.max(1, wrappedCount) * fs * lh + 8);
          };
          let neededH = computeWrappedH(curFs);
          while (neededH > maxHoleH && curFs > 13) {
            curFs = Math.max(13, curFs - 1);
            neededH = computeWrappedH(curFs);
          }
          if (curFs !== (ct.fontSizePx ?? curFs)) {
            ct.fontSizePx = curFs;
            ct.paragraphs?.forEach((p) =>
              p.runs.forEach((r) => {
                r.fontSizePx = curFs;
              }),
            );
          }
          ct.h = clamp(Math.max(ct.h, Math.min(maxHoleH, neededH)), 24, 720);
          ct.align = 'center';
          ct.valign = 'middle';
          ct.paragraphs?.forEach((p) => {
            p.align = 'center';
          });
          if ((ct.zIndex ?? 0) <= (chartEl.zIndex ?? 6)) {
            ct.zIndex = (chartEl.zIndex ?? 6) + 2;
          }
        }

        const totalStackH =
          orderedCenter.reduce((acc, t) => acc + t.h, 0) + Math.max(0, orderedCenter.length - 1) * 4;
        let curY = Math.round(targetCy - totalStackH * 0.5);
        for (const ct of orderedCenter) {
          ct.x = clamp(Math.round(targetCx - ct.w * 0.5), 0, 1280 - ct.w);
          if (orderedCenter.length === 1) {
            ct.y = clamp(Math.round(targetCy - ct.h * 0.5), 0, 720 - ct.h);
          } else {
            ct.y = clamp(curY, 0, 720 - ct.h);
            curY += ct.h + 4;
          }
        }
      }
    }
  }

  for (const nt of (plan.nativeTables || []).slice(0, 4)) {
    const rawHeaders = (nt.headers || []).map((h) => String(h ?? '').trim());
    const isHeaderless = nt.noHeaderRow === true || rawHeaders.length === 0;
    const colCount =
      rawHeaders.length > 0
        ? rawHeaders.length
        : Math.max(0, ...(nt.rows || []).map((r) => (Array.isArray(r) ? r.length : 0)));
    if (colCount === 0) continue;
    if (!isHeaderless && rawHeaders.length === 0) continue;
    const headers = isHeaderless && rawHeaders.length === 0 ? [] : rawHeaders;
    const normRows = nt.rows.map((r) =>
      Array.from({ length: colCount }, (_, ci) => String(r[ci] ?? '').trim()),
    );
    if (normRows.length === 0) continue;
    const tableM = measuredByKey.get(`table:${nt.id}`);
    const tableSrcBox = tableM?.snapped ? tableM : nt.approxBox;
    if (tableM?.snapped) snappedAssetCount++;
    const tx = clamp(Math.round(tableSrcBox.x), 0, 1220);
    const ty = clamp(Math.round(tableSrcBox.y), 0, 660);
    const tw = clamp(Math.round(tableSrcBox.w), 80, 1280 - tx);
    const th = clamp(Math.round(tableSrcBox.h), 48, 720 - ty);
    const totalTableRows = isHeaderless ? normRows.length : 1 + normRows.length;
    const estRowH = th / Math.max(2, totalTableRows);
    let resolvedTableFontSizePx: number | undefined =
      typeof nt.fontSizePx === 'number' && Number.isFinite(nt.fontSizePx)
        ? clamp(Math.round(nt.fontSizePx), 10, 34)
        : undefined;
    if (resolvedTableFontSizePx === undefined) {
      // Infer clean proportional table body font size from overlapping REF OCR cell boxes inside the table rect
      // (preferring body rows below the header band so headers don't inflate body text),
      // falling back to row-height-aware sizing [17..24px] so HTML & PPTX match REF legibility.
      const headerBandBottom = isHeaderless ? ty : ty + estRowH;
      const insideOcrBoxes = (rawPerception.ocrBoxes || []).filter((b) => {
        const cx = b.x + b.w * 0.5;
        const cy = b.y + b.h * 0.5;
        return (
          cx >= tx - 4 &&
          cx <= tx + tw + 4 &&
          cy >= ty - 4 &&
          cy <= ty + th + 4 &&
          typeof b.fontSizePx === 'number' &&
          Number.isFinite(b.fontSizePx) &&
          b.fontSizePx >= 10 &&
          b.fontSizePx <= 42 &&
          b.h <= estRowH * 0.92
        );
      });
      const bodyOcrBoxes = insideOcrBoxes.filter((b) => b.y + b.h * 0.5 >= headerBandBottom - 2);
      const sampleBoxes = bodyOcrBoxes.length >= 2 ? bodyOcrBoxes : insideOcrBoxes;
      const rowHeightFallback =
        estRowH >= 48
          ? Math.round(clamp(estRowH * 0.24, 17, 24))
          : Math.round(clamp(estRowH * 0.34, 12, 17));
      if (sampleBoxes.length >= 2) {
        const sortedFs = sampleBoxes.map((b) => b.fontSizePx).sort((a, b) => a - b);
        const medianOcrFs = sortedFs[Math.floor(sortedFs.length / 2)];
        const maxSafeRowFs = Math.max(12, Math.floor(estRowH * 0.36));
        resolvedTableFontSizePx = Math.round(clamp(medianOcrFs, 12, Math.min(26, maxSafeRowFs)));
      } else {
        resolvedTableFontSizePx = rowHeightFallback;
      }
    }
    // Column-width & anti-orphan cell-fit guard (runs for both OCR-inferred and explicit fontSizePx):
    // keeps headers (at fsHdr = fs + 2) and short <=6-CJK-char col-0/body labels single-line with zero 1-char orphans!
    const plannedColWidths =
      Array.isArray(nt.colWidthsPct) && nt.colWidthsPct.length === colCount
        ? nt.colWidthsPct
        : undefined;
    const fitColWidthsPct = resolveTableColumnWidthsPct({
      headers,
      rows: normRows,
      style: {
        noHeaderRow: isHeaderless,
        ...(plannedColWidths ? { colWidthsPct: plannedColWidths } : {}),
      },
    });
    resolvedTableFontSizePx = fitNativeTableFontSizePx({
      initialFontSizePx: resolvedTableFontSizePx,
      tableWidthPx: tw,
      tableHeightPx: th,
      headers,
      rows: normRows,
      colWidthsPct: fitColWidthsPct,
      noHeaderRow: isHeaderless,
    });
    const resolvedColAligns =
      Array.isArray(nt.colAligns) && nt.colAligns.length === colCount ? nt.colAligns : undefined;
    const resolvedColWidthsPct =
      Array.isArray(nt.colWidthsPct) && nt.colWidthsPct.length === colCount
        ? resolveTableColumnWidthsPct({
            headers,
            rows: normRows,
            style: { noHeaderRow: isHeaderless, colWidthsPct: nt.colWidthsPct },
          })
        : undefined;
    // Guard against synthetic outline `highlightCol` overwriting a physically uniform table in Image 1:
    // keep `nt.highlightCol` ONLY when it is a valid column index AND Stage-0 OCR localBgHex probes inside
    // the table's header/body bands do NOT prove uniform identical background color across all columns!
    let resolvedHighlightCol: number | undefined =
      typeof nt.highlightCol === 'number' &&
      Number.isInteger(nt.highlightCol) &&
      nt.highlightCol >= 0 &&
      nt.highlightCol < colCount
        ? nt.highlightCol
        : undefined;
    if (resolvedHighlightCol !== undefined && !isHeaderless && colCount >= 2) {
      const colWidthsPct = resolveTableColumnWidthsPct({
        headers,
        rows: normRows,
        style: {
          noHeaderRow: isHeaderless,
          ...(resolvedColWidthsPct ? { colWidthsPct: resolvedColWidthsPct } : {}),
        },
      });
      const colRanges: Array<{ x0: number; x1: number }> = [];
      let accX = tx;
      for (const pct of colWidthsPct) {
        const cw = (tw * pct) / 100;
        colRanges.push({ x0: accX, x1: accX + cw });
        accX += cw;
      }
      const headerBandBottom = ty + estRowH;
      const hiHeaderBgs: string[] = [];
      const otherHeaderBgs: string[] = [];
      const hiBodyBgs: string[] = [];
      const otherBodyBgs: string[] = [];
      for (const b of rawPerception.ocrBoxes || []) {
        const bg = normalizeHex6(b.localBgHex);
        if (!bg) continue;
        const cx = b.x + b.w * 0.5;
        const cy = b.y + b.h * 0.5;
        if (cx < tx - 2 || cx > tx + tw + 2 || cy < ty - 2 || cy > ty + th + 2) continue;
        const cIdx = colRanges.findIndex((r) => cx >= r.x0 - 2 && cx <= r.x1 + 2);
        if (cIdx < 0) continue;
        if (cy < headerBandBottom) {
          if (cIdx === resolvedHighlightCol) hiHeaderBgs.push(bg);
          else otherHeaderBgs.push(bg);
        } else {
          if (cIdx === resolvedHighlightCol) hiBodyBgs.push(bg);
          else otherBodyBgs.push(bg);
        }
      }
      const isBandUniform = (aList: string[], bList: string[], maxDist: number): boolean => {
        if (aList.length === 0 || bList.length === 0) return false;
        const avgRgb = (list: string[]): [number, number, number] => {
          let r = 0;
          let g = 0;
          let b = 0;
          for (const h of list) {
            r += parseInt(h.slice(1, 3), 16);
            g += parseInt(h.slice(3, 5), 16);
            b += parseInt(h.slice(5, 7), 16);
          }
          return [r / list.length, g / list.length, b / list.length];
        };
        const [ar, ag, ab] = avgRgb(aList);
        const [br, bg, bb] = avgRgb(bList);
        return Math.hypot(ar - br, ag - bg, ab - bb) <= maxDist;
      };
      const headerUniform = isBandUniform(hiHeaderBgs, otherHeaderBgs, 14);
      const bodyHasBoth = hiBodyBgs.length > 0 && otherBodyBgs.length > 0;
      const bodyUniform = !bodyHasBoth || isBandUniform(hiBodyBgs, otherBodyBgs, 12);
      if (headerUniform && bodyUniform) {
        resolvedHighlightCol = undefined;
      }
    }

    elements.push({
      id: `bp_plan_table_${nt.id}`,
      name: `原生可编辑表格 (${colCount}列)`,
      kind: 'table',
      x: tx,
      y: ty,
      w: tw,
      h: th,
      zIndex: 6,
      opacity: 1,
      table: {
        headers,
        rows: normRows,
        ...(resolvedHighlightCol !== undefined ? { highlightCol: resolvedHighlightCol } : {}),
        style: {
          ...(isHeaderless ? { noHeaderRow: true } : nt.noHeaderRow !== undefined ? { noHeaderRow: nt.noHeaderRow } : {}),
          allBorders: nt.allBorders ?? true,
          ...(nt.headerFillHex ? { headerFillHex: nt.headerFillHex } : {}),
          ...(nt.headerTextColorHex ? { headerTextColorHex: nt.headerTextColorHex } : {}),
          ...(nt.cellFillHex ? { cellFillHex: nt.cellFillHex } : {}),
          ...(nt.altRowFillHex ? { altRowFillHex: nt.altRowFillHex } : {}),
          ...(nt.borderHex ? { borderHex: nt.borderHex } : {}),
          ...(nt.textColorHex ? { textColorHex: nt.textColorHex } : {}),
          ...(resolvedTableFontSizePx !== undefined ? { fontSizePx: resolvedTableFontSizePx } : {}),
          ...(resolvedColAligns ? { colAligns: resolvedColAligns } : {}),
          ...(resolvedColWidthsPct ? { colWidthsPct: resolvedColWidthsPct } : {}),
        },
      },
    });
    nativeTableCount++;
  }

  // ── 6) Batched Native Vector SVG Generation for ALL svg-icon foreground assets (chunked <=16/batch!) ──
  const materializedNativeTableBoxes = elements
    .filter((e) => e.kind === 'table')
    .map((e) => ({ x: e.x, y: e.y, w: e.w, h: e.h }));
  const effectiveNativeTableBoxes =
    materializedNativeTableBoxes.length > 0 ? materializedNativeTableBoxes : preSnapNativeTableBoxes;

  const svgForegroundAssets = nonTableTrappedForegroundAssets.filter((fa) => {
    if (fa.source !== 'svg-icon') return false;
    const m = measuredByKey.get(`asset:${fa.id}`);
    const box = m?.snapped ? { x: m.x, y: m.y, w: m.w, h: m.h } : fa.approxBox;
    return (
      !isBoxContainedInNativeTables(box, effectiveNativeTableBoxes, 0.65) &&
      !isBoxContainedInNativeTables(fa.approxBox, effectiveNativeTableBoxes, 0.65)
    );
  });
  if (svgForegroundAssets.length > 0) {
    const svgRequests: SvgAssetRequest[] = svgForegroundAssets.map((fa) => {
      const m = measuredByKey.get(`asset:${fa.id}`);
      const box = m?.snapped ? { x: m.x, y: m.y, w: m.w, h: m.h } : fa.approxBox;
      // VLM Sovereignty: NEVER regex-rewrite `kind` to `chevron`/`badge`, and NEVER fall back to `m?.fillHex`
      // (which is the container background color behind the icon, causing invisible same-color icons on colored pills)!
      const iconPrimaryColor =
        normalizeHex6(fa.colorHex) ||
        normalizeHex6(m?.foregroundIconHex) ||
        effectiveDs.palette.accent;
      return {
        id: fa.id,
        kind: 'svg-icon',
        description: fa.description,
        w: Math.max(16, Math.round(box.w)),
        h: Math.max(16, Math.round(box.h)),
        primaryColorHex: iconPrimaryColor,
        secondaryColorHex: '#FFFFFF',
        ...(fa.borderHex ? { strokeColorHex: fa.borderHex } : m?.snapped && m.borderHex && m.borderWidthPx > 0 ? { strokeColorHex: m.borderHex } : {}),
        bgColorHex: backgroundColor,
      };
    });

    const svgAssetsMap = await generateNativeSvgAssetsBatch({
      requests: svgRequests,
      slideContext: {
        deckTitle,
        slideTitle: spec.title,
        visualStyle: plan.visualStyle,
        palette: {
          bg: backgroundColor,
          accent: effectiveDs.palette.accent,
          accentAlt: effectiveDs.palette.accentAlt,
          textPrimary: effectiveDs.palette.textPrimary,
        },
      },
      referenceImageDataUrl: params.vlmReferenceImageDataUrl || referenceImageDataUrl,
      aiConfig,
      batchOverride: params.batchSvgOverride,
    });

    for (const fa of svgForegroundAssets) {
      const generated = svgAssetsMap.get(fa.id);
      if (!generated) continue;
      const m = measuredByKey.get(`asset:${fa.id}`);
      if (m?.snapped) snappedAssetCount++;
      const pillBoxOverride = nestedPillAssetBoxOverrides.get(fa.id);
      const snappedBox = pillBoxOverride
        ? pillBoxOverride
        : m?.snapped
          ? { x: Math.round(m.x), y: Math.round(m.y), w: Math.round(m.w), h: Math.round(m.h) }
          : fa.approxBox;
      const instances =
        fa.repeatedInstances && fa.repeatedInstances.length >= 2 ? fa.repeatedInstances : [snappedBox];
      const iconParentElId = fa.parentId ? rawContainerIdToElId.get(fa.parentId) : undefined;
      const iconParentEl = iconParentElId ? containerElementById.get(iconParentElId) : undefined;
      const iconShadow = resolveShadowPreset(fa.shadow);
      for (let rIdx = 0; rIdx < instances.length; rIdx++) {
        const b = instances[rIdx];
        if (isBoxContainedInNativeTables(b, effectiveNativeTableBoxes, 0.65)) continue;
        const ix = clamp(Math.round(b.x), 0, 1264);
        const iy = clamp(Math.round(b.y), 0, 704);
        const iw = clamp(Math.round(b.w), 12, 1280 - ix);
        const ih = clamp(Math.round(b.h), 12, 720 - iy);
        const isWideBackdropArtwork =
          iw >= 460 &&
          ih >= 150 &&
          elements.some(
            (e) =>
              (e.kind === 'shape' && (e.zIndex ?? 0) >= 2 && !e.id.startsWith('bp_frame_inner_canvas') && rectsIou2d(e, { x: ix, y: iy, w: iw, h: ih }) > 0.01) ||
              (e.kind === 'text' && rectsIou2d(e, { x: ix, y: iy, w: iw, h: ih }) > 0.01),
          );
        const svgElId = instances.length > 1 ? `bp_plan_svg_${fa.id}_${rIdx + 1}` : `bp_plan_svg_${fa.id}`;
        const svgZ =
          typeof fa.zLayer === 'number'
            ? clamp(Math.round(fa.zLayer), 0, 15)
            : isWideBackdropArtwork
              ? 2
              : iconParentEl
                ? Math.max(8, (iconParentEl.zIndex ?? 2) + 1)
                : 8;
        elements.push({
          id: svgElId,
          name: `原生矢量图标：${fa.description.slice(0, 18)}`,
          kind: 'image',
          x: ix,
          y: iy,
          w: iw,
          h: ih,
          zIndex: svgZ,
          opacity: fa.opacity !== undefined ? clamp(fa.opacity, 0.05, 1) : 1,
          ...(typeof fa.rotationDeg === 'number' && Number.isFinite(fa.rotationDeg) && fa.rotationDeg !== 0
            ? { rotationDeg: fa.rotationDeg }
            : {}),
          ...(iconShadow ? { shadow: iconShadow } : {}),
          fit: 'contain',
          transparentAsset: true,
          svgMarkup: generated.svgMarkup,
          src: generated.dataUrl,
          imageSource: 'svg',
        });
        if (iconParentElId) {
          explicitChildParentContainerMap.set(svgElId, iconParentElId);
        }
        usedSvgIcons++;
      }
    }
  }

  // ── 7) Prepare web-photo & i2i-sheet Foreground Slots with Honest Snapped-Only Coordinates ──
  const allowWebForSlide = enableWebSearch && plan.allowWebSearchForSlide !== false;
  const snappedAssetElIds = new Set<string>();
  for (const fa of nonTableTrappedForegroundAssets) {
    if (fa.source === 'svg-icon') continue;
    const skipSnap = shouldSkipForegroundRoiSnap(fa);
    const m = skipSnap ? undefined : measuredByKey.get(`asset:${fa.id}`);
    // NEVER mutate `fa.approxBox` in-place — compute local `resolvedBox` cleanly!
    const pillBoxOverride = nestedPillAssetBoxOverrides.get(fa.id);
    const rawResolvedBox = pillBoxOverride
      ? { ...pillBoxOverride }
      : m?.snapped
        ? {
            x: clamp(Math.round(m.x), 0, 1272),
            y: clamp(Math.round(m.y), 0, 712),
            w: clamp(Math.round(m.w), 16, 1280),
            h: clamp(Math.round(m.h), 16, 720),
          }
        : { ...fa.approxBox };
    const resolvedBox =
      !pillBoxOverride && m?.snapped && fa.bleedMode && fa.bleedMode !== 'none'
        ? clampBleedEdgesOnSnappedBox(fa.approxBox, rawResolvedBox, fa.bleedMode)
        : rawResolvedBox;
    if (
      isBoxContainedInNativeTables(resolvedBox, effectiveNativeTableBoxes, 0.65) ||
      isBoxContainedInNativeTables(fa.approxBox, effectiveNativeTableBoxes, 0.65)
    ) {
      continue;
    }
    if (m?.snapped) {
      snappedAssetCount++;
    }
    if (m) {
      const edgeDriftPx = Math.max(
        Math.abs(m.x - fa.approxBox.x),
        Math.abs(m.y - fa.approxBox.y),
        Math.abs(m.x + m.w - (fa.approxBox.x + fa.approxBox.w)),
        Math.abs(m.y + m.h - (fa.approxBox.y + fa.approxBox.h)),
      );
      snappedAssetMetaById.set(fa.id, {
        ...(m.snapped && m.radiusPx !== undefined ? { radiusPx: m.radiusPx } : {}),
        ...(m.snapped && m.borderHex ? { borderHex: m.borderHex } : {}),
        ...(m.snapped && m.borderWidthPx !== undefined ? { borderWidthPx: m.borderWidthPx } : {}),
        snapped: Boolean(m.snapped),
        edgeDriftPx: Math.round(edgeDriftPx),
      });
    }

    const inferredBleed =
      fa.kind === 'illustration-cutout'
        ? 'none'
        : resolveElementBleedMode({
            kind: 'image',
            ...resolvedBox,
            ...(fa.bleedMode ? { bleedMode: fa.bleedMode } : {}),
          });
    const elId = `bp_vlm_panel_${fa.id}`;
    if (m?.snapped) {
      snappedAssetElIds.add(elId);
    }
    if (inferredBleed !== 'none') {
      plannedBleedByPanelId.set(elId, inferredBleed);
      plannedBleedByPanelId.set(fa.id, inferredBleed);
    }
    if (fa.edgeFade) {
      plannedEdgeFadeByPanelId.set(elId, fa.edgeFade);
      plannedEdgeFadeByPanelId.set(fa.id, fa.edgeFade);
    }

    const assetParentElId = fa.parentId ? rawContainerIdToElId.get(fa.parentId) : undefined;
    const assetParentEl = assetParentElId ? containerElementById.get(assetParentElId) : undefined;
    const isEdgePhoto = inferredBleed !== 'none';
    const assetZ =
      typeof fa.zLayer === 'number'
        ? clamp(Math.round(fa.zLayer), 0, 15)
        : isEdgePhoto
          ? 2
          : assetParentEl
            ? Math.max(7, (assetParentEl.zIndex ?? 2) + 1)
            : 7;

    if (fa.source === 'web-photo' && allowWebForSlide) {
      const query = fa.webQuery?.trim() || plan.imageQueries?.[fa.id]?.trim() || fa.description;
      if (query) plannedWebQueryByPanelId.set(elId, query);

      // Default unmeasured sharp photos to `radiusPx = 0` (NEVER arbitrary `10`!) unless VLM explicitly
      // declared `fa.radiusPx`, `fa.cornerRadii`, or `plan.photoFraming.cornerStyle` ('soft-rounded' / 'pill')!
      const framingRadius =
        plan.photoFraming?.cornerStyle === 'sharp'
          ? 0
          : plan.photoFraming?.cornerStyle === 'soft-rounded'
            ? 10
            : plan.photoFraming?.cornerStyle === 'pill'
              ? 24
              : undefined;
      const faCornerRadiusFallback =
        fa.cornerRadii && fa.cornerRadii.length === 4
          ? Math.max(0, Math.round(Math.max(...fa.cornerRadii.map((v) => Number(v) || 0))))
          : undefined;
      const explicitVlmRoundRadius =
        fa.radiusPx !== undefined
          ? Math.max(0, Math.round(fa.radiusPx))
          : faCornerRadiusFallback !== undefined
            ? faCornerRadiusFallback
            : m?.snapped && m.radiusPx !== undefined && m.radiusPx > 0
              ? Math.max(0, Math.round(m.radiusPx))
              : undefined;
      const radiusPx =
        fa.clipShape === 'rect'
          ? 0
          : fa.clipShape === 'roundRect'
            ? explicitVlmRoundRadius && explicitVlmRoundRadius > 0
              ? explicitVlmRoundRadius
              : framingRadius && framingRadius > 0
                ? framingRadius
                : 12
            : isEdgePhoto
              ? 0
              : fa.radiusPx !== undefined
                ? Math.max(0, Math.round(fa.radiusPx))
                : faCornerRadiusFallback !== undefined
                  ? faCornerRadiusFallback
                  : m?.snapped && m.radiusPx !== undefined
                    ? Math.max(0, Math.round(m.radiusPx))
                    : framingRadius ?? 0;

      // Photo border sovereignty belongs 100% to VLM: Python CV NEVER fabricates a photo border
      // unless VLM explicitly declared one!
      const vlmRequestsPhotoBorder =
        fa.hasBorder === true ||
        (fa.hasBorder !== false &&
          (Boolean(fa.borderHex) || (fa.borderWidthPx !== undefined && fa.borderWidthPx > 0)));
      const resolvedPhotoBorderHex =
        !isEdgePhoto && vlmRequestsPhotoBorder
          ? resolveVlmArbitratedColor(fa.borderHex, m?.snapped ? m.borderHex : undefined, effectiveDs.palette.border)
          : undefined;
      const resolvedPhotoBorderW =
        !isEdgePhoto && vlmRequestsPhotoBorder
          ? clamp(
              fa.borderWidthPx ?? (m?.snapped && m.borderWidthPx > 0 ? Math.min(4, m.borderWidthPx) : 1.5),
              1,
              6,
            )
          : 0;
      const assetShadow = resolveShadowPreset(fa.shadow);
      const slotLayoutRole = resolveImageLayoutRole({
        kind: 'image',
        ...resolvedBox,
        transparentAsset: false,
        ...(inferredBleed !== 'none' ? { bleedMode: inferredBleed } : {}),
      });
      const clampedPhotoRect = clampFramedPhotoInsideBorderedParent(
        resolvedBox,
        assetParentEl,
        assetZ,
        slotLayoutRole,
      );

      const slotEl: FreeformElement = {
        id: elId,
        name: `VLM实景配图：${fa.description.slice(0, 18)}`,
        kind: 'image',
        layoutRole: slotLayoutRole,
        ...(inferredBleed !== 'none' ? { bleedMode: inferredBleed } : {}),
        x: Math.round(clampedPhotoRect.x),
        y: Math.round(clampedPhotoRect.y),
        w: Math.round(clampedPhotoRect.w),
        h: Math.round(clampedPhotoRect.h),
        zIndex: assetZ,
        opacity: fa.opacity !== undefined ? clamp(fa.opacity, 0.05, 1) : 1,
        ...(typeof fa.rotationDeg === 'number' && Number.isFinite(fa.rotationDeg) && fa.rotationDeg !== 0
          ? { rotationDeg: fa.rotationDeg }
          : {}),
        fit: 'cover',
        ...(fa.clipShape ? { clipShape: fa.clipShape } : {}),
        radiusPx,
        ...(assetShadow ? { shadow: assetShadow } : {}),
        transparentAsset: false,
        imageSlotPrompt: query,
        ...(resolvedPhotoBorderHex && resolvedPhotoBorderW > 0
          ? { borderHex: resolvedPhotoBorderHex, borderWidthPx: resolvedPhotoBorderW, borderAlpha: 0.9 }
          : {}),
      };
      elements.push(slotEl);
      if (assetParentElId) {
        explicitChildParentContainerMap.set(elId, assetParentElId);
      }
    } else {
      const i2iRole =
        fa.kind === 'illustration-cutout'
          ? 'cutout-asset'
          : resolveImageLayoutRole({
              kind: 'image',
              ...resolvedBox,
              transparentAsset: false,
              ...(inferredBleed !== 'none' ? { bleedMode: inferredBleed } : {}),
            });
      const clampedI2iBox = clampFramedPhotoInsideBorderedParent(
        resolvedBox,
        assetParentEl,
        assetZ,
        i2iRole,
      );
      plannedI2IAssets.push({ ...fa, approxBox: clampedI2iBox });
    }
  }

  // Register explicit VLM `siblingGroups` into `textStyleGroupByElId` so Step 7.5 honors them cleanly
  (plan.siblingGroups || []).forEach((sg, sgIdx) => {
    const grpKey = `vlm_sg_${sg.id?.trim() || sgIdx}`;
    const rawIds = [...(sg.textIds || []), ...(sg.textTags || [])];
    for (const rid of rawIds) {
      const tEl = textElByRawId.get(rid.trim().toUpperCase());
      if (tEl && !textStyleGroupByElId.has(tEl.id)) {
        textStyleGroupByElId.set(tEl.id, grpKey);
      }
    }
  });

  // ── 7.5) Same-Slide Sibling Component Harmonization (STRICTLY explicit VLM `styleGroup` / `siblingGroups` ONLY!) ──
  harmonizeSameSlideSiblingComponents(elements, {
    containerStyleGroupByElId,
    textStyleGroupByElId,
    containerKindByElId,
    cornerRadiiByElId,
    explicitChildParentContainerMap,
    explicitLabelContainerMap,
    containerApproxBoxByElId,
    explicitOnly: true,
  });

  // Symmetrize un-snapped decorative photo-mat frames around caliper-snapped `framed-photo` children,
  // then re-verify bordered parent frame inset and close 1..3px accent-bar anti-alias seams.
  symmetrizeUnsnappedPhotoMatFrames(elements, {
    snappedContainerIds: snappedContainerElIds,
    snappedAssetIds: snappedAssetElIds,
    explicitChildParentMap: explicitChildParentContainerMap,
  });

  // Re-apply bordered parent frame inset guard after sibling harmonization (e.g. paired photo frames sharing styleGroup)
  for (const el of elements) {
    if (el.kind !== 'image' || el.layoutRole !== 'framed-photo') continue;
    const pid = explicitChildParentContainerMap.get(el.id);
    if (!pid) continue;
    const parentEl = containerElementById.get(pid);
    const clamped = clampFramedPhotoInsideBorderedParent(el, parentEl, el.zIndex ?? 7, el.layoutRole);
    el.x = Math.round(clamped.x);
    el.y = Math.round(clamped.y);
    el.w = Math.round(clamped.w);
    el.h = Math.round(clamped.h);
  }

  closeAdjacentAccentBarSeams(elements, explicitChildParentContainerMap);
  const plannedInsetPhotoBoxes = plannedI2IAssets
    .filter(
      (fa) =>
        fa.kind !== 'small-icon' &&
        (!fa.bleedMode || fa.bleedMode === 'none') &&
        fa.approxBox.w >= 48 &&
        fa.approxBox.h >= 48,
    )
    .map((fa) => fa.approxBox);
  clearChartsFromSiblingInsetPhotos(elements, plannedInsetPhotoBoxes);
  centerRadialChartsInEnclosingCards(elements);

  // ── 7.6) Inline Horizontal Divider Breathing-Gap Trim against FINAL rendered text widths ──
  // Trimming against raw OCR boxes (Step 2) can miss cases where desktop fonts render slightly wider than
  // raw OCR bounds (e.g. "三大核心内涵与战略支柱 ———— 02 / 03"). Use final text x/w/fontSizePx/align here,
  // while NEVER destroying the left half of a symmetric centered divider straddling a middle heading!
  {
    const singleLineTexts = elements.filter(
      (el) => el.kind === 'text' && (el.text || '').trim().length > 0 && !(el.text || '').includes('\n'),
    );
    const HEADER_OR_FOOTER_RULE_ID_RE = /(?:header|footer)_?(?:rule|line|divider)/i;
    for (const ln of elements) {
      if (ln.kind !== 'line' || ln.lineDirection !== 'horizontal' || ln.w < 80) continue;
      if (ln.points && ln.points.length >= 2) continue;
      if (ln.connectorType === 'elbow' || ln.connectorType === 'curved') continue;
      if (ln.w >= 960 || HEADER_OR_FOOTER_RULE_ID_RE.test(ln.id)) continue;
      const lnCy = ln.y + ln.h * 0.5;
      for (const t of singleLineTexts) {
        const tCy = t.y + t.h * 0.5;
        // Only inline dividers passing through the vertical center band of the text (never underlines/top-rules)
        if (Math.abs(lnCy - tCy) > Math.max(8, t.h * 0.42)) continue;
        const p0Runs = t.paragraphs?.[0]?.runs;
        const rawVisW =
          p0Runs && p0Runs.length >= 2
            ? p0Runs.reduce(
                (sum, r) =>
                  sum +
                  estLineVisualW(r.text || '', r.fontSizePx ?? t.fontSizePx ?? 16) *
                    ((r.fontWeight ?? (r.bold ? 700 : 400)) >= 600 ? 1.03 : 1),
                0,
              )
            : estLineVisualW((t.text || '').trim(), t.fontSizePx || 16) *
              ((t.fontWeight ?? (t.bold ? 700 : 400)) >= 600 ? 1.03 : 1);
        const lsExtra = (t.letterSpacingPx ?? 0) * Math.max(0, (t.text || '').trim().length - 1);
        const visW = Math.min(t.w + 8, rawVisW + lsExtra);
        const textLeft =
          t.align === 'right'
            ? t.x + Math.max(0, t.w - visW)
            : t.align === 'center'
              ? t.x + Math.max(0, (t.w - visW) * 0.5)
              : t.x;
        const textRight = textLeft + visW;
        // Skip centered labels straddling the middle of a single decorative rule (both sides >48px)
        if (textLeft > ln.x + 48 && textRight < ln.x + ln.w - 48) continue;
        const gap = 16;
        if (textLeft <= ln.x + 48 && textRight + gap > ln.x && textRight + gap < ln.x + ln.w - 32) {
          const nextX = Math.round(textRight + gap);
          const shift = nextX - ln.x;
          if (shift > 0 && ln.w - shift >= 32) {
            ln.x = nextX;
            ln.w -= shift;
          }
        } else if (textRight >= ln.x + ln.w - 48 && textLeft - gap < ln.x + ln.w && textLeft - gap > ln.x + 32) {
          const nextW = Math.round(textLeft - gap) - ln.x;
          if (nextW >= 32) {
            ln.w = nextW;
          }
        }
      }
    }
  }

  // ── 7.7) Omit top/bottom margin strip shapes whose enclosed raw OCR boxes were 100% dropped by VLM (`dropIds`/`dropContainerIds`) + flush companion rule ──
  if (vlmDropOcrIdsUpper.size > 0 || vlmDropContainerIds.size > 0) {
    const isMarginStripGeometry = (b: { x: number; y: number; w: number; h: number }): boolean =>
      (b.y <= 72 || b.y + b.h >= 660) && b.w >= 800 && b.h <= 84;
    const stripEnclosesBox = (
      strip: { x: number; y: number; w: number; h: number },
      inner: { x: number; y: number; w: number; h: number },
    ): boolean => {
      const cx = inner.x + inner.w * 0.5;
      const cy = inner.y + inner.h * 0.5;
      return (
        cx >= strip.x - 4 &&
        cx <= strip.x + strip.w + 4 &&
        cy >= strip.y - 4 &&
        cy <= strip.y + strip.h + 4
      );
    };
    const stripHasZeroSurvivingText = (strip: { x: number; y: number; w: number; h: number }, stripElId?: string): boolean =>
      !elements.some(
        (el) =>
          el.kind === 'text' &&
          (el.text || '').trim().length > 0 &&
          ((stripElId && explicitLabelContainerMap.get(el.id) === stripElId) || stripEnclosesBox(strip, el)),
      );
    const stripEnclosedOcrAllDroppedByVlm = (strip: { x: number; y: number; w: number; h: number }): boolean => {
      const enclosedOcr = (rawPerception.ocrBoxes || []).filter(
        (ob) => ob.text.trim().length > 0 && stripEnclosesBox(strip, ob),
      );
      return (
        enclosedOcr.length >= 1 &&
        enclosedOcr.every((ob) => {
          const cleanId = ob.id.trim();
          return vlmDropOcrIds.has(cleanId) || vlmDropOcrIdsUpper.has(cleanId.toUpperCase());
        })
      );
    };

    const omitMarginIds = new Set<string>();
    const omittedStripBoxes: Array<{ x: number; y: number; w: number; h: number }> = [];

    for (const bar of elements) {
      if (bar.kind !== 'shape' || isScrimShape(bar) || bar.id.startsWith('bp_frame_')) continue;
      if (!isMarginStripGeometry(bar)) continue;
      if (!stripEnclosedOcrAllDroppedByVlm(bar)) continue;
      if (!stripHasZeroSurvivingText(bar, bar.id)) continue;
      omitMarginIds.add(bar.id);
      omittedStripBoxes.push({ x: bar.x, y: bar.y, w: bar.w, h: bar.h });
    }

    for (const c of rawNativeContainers) {
      const wasDroppedOrPruned = isVlmDroppedContainerId(c.id) || prunedGhostContainerIds.has(c.id);
      if (!wasDroppedOrPruned) continue;
      if (!isMarginStripGeometry(c.approxBox)) continue;
      if (!isVlmDroppedContainerId(c.id) && !stripEnclosedOcrAllDroppedByVlm(c.approxBox)) continue;
      if (!stripHasZeroSurvivingText(c.approxBox)) continue;
      omittedStripBoxes.push(c.approxBox);
    }

    if (omittedStripBoxes.length > 0) {
      for (const bar of omittedStripBoxes) {
        for (const line of elements) {
          if (line.kind !== 'line' || line.lineDirection === 'vertical') continue;
          const hOverlap = Math.min(line.x + line.w, bar.x + bar.w) - Math.max(line.x, bar.x);
          if (hOverlap < Math.min(line.w, bar.w) * 0.5) continue;
          if (Math.abs(line.y - (bar.y + bar.h)) <= 16 || Math.abs(line.y - bar.y) <= 16) {
            omitMarginIds.add(line.id);
          }
        }
      }
      if (omitMarginIds.size > 0) {
        const kept = elements.filter((el) => !omitMarginIds.has(el.id));
        elements.splice(0, elements.length, ...kept);
      }
    }
  }

  // ── 8) Parent-Child Hierarchy GroupId Assignment (deferred when orchestrator runs ONE unified pass after Tier 3 hydration!) ──
  if (containerStyleGroupByElId.size > 0) {
    rememberContainerStyleGroupsForGrouping(elements, containerStyleGroupByElId);
  }
  const finalElements = params.deferGrouping
    ? elements
    : assignContainerAndCardGroupIds(
        elements,
        explicitLabelContainerMap,
        explicitChildParentContainerMap,
        containerStyleGroupByElId,
      );

  return {
    elements: finalElements,
    backgroundColor,
    effectiveDs,
    usedSvgIcons,
    snappedAssetCount,
    nativeChartCount,
    nativeTableCount,
    droppedTextCount,
    plannedWebQueryByPanelId,
    plannedEdgeFadeByPanelId,
    plannedBleedByPanelId,
    plannedI2IAssets,
    snappedAssetMetaById,
    explicitLabelContainerMap,
    explicitChildParentContainerMap,
    rawContainerIdToElId,
    containerStyleGroupByElId,
    ...(measuredInnerBoardBox ? { measuredInnerBoardBox } : {}),
  };
}
