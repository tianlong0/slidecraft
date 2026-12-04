import {
  canUseI2IAssetExtraction,
  generateLayeredVisualAsset,
  generateTransparentAsset,
  hasExternalImageProvider,
  svgMarkupToDataUrl,
} from '@/lib/ai/image-provider';
import { applyDeckAssetSwap } from '@/lib/ai/visual-decompiler';
import {
  alignWebPhotoToReferenceViaPython,
  calibrateBackdropScrimViaPython,
  locatePhotoInReferenceViaPython,
  type LocatePhotoInReferenceResult,
} from '@/lib/python/bridge';
import type { VisualSlidePlan } from '@/lib/ai/visual-planner';
import {
  buildSlideRealPhotoQuery,
  fetchBestWebImageForQuery,
  type ImageOrientation,
  type WebImageDataResult,
} from '@/lib/ai/web-search';
import type { AiProviderConfig } from '@/lib/ai/config';
import type {
  DeckAssetLibrary,
  DesignSystem,
  ElementBleedMode,
  FreeformElement,
  OutlineSlide,
  SlideSpec,
} from '@/lib/schema/slide-spec';
import { svgToDataUrl } from '@/lib/visuals/svg-art';
import type { BackdropPlan, ForwardAuthorSlideParams } from './types';
import {
  clamp,
  hexLuma,
  isBlueprintSplitPanelImage,
  isEdgeSplitOrFullBleedPhoto,
  isRasterDataUrl,
  isScrimShape,
  rectsIou2d,
} from './layout-contract';
import { scoreStringCharOverlap } from './copy-reconcile';

export interface CleanMediaSlotPlaceholderOptions {
  width: number;
  height: number;
  radiusPx?: number;
  isDark: boolean;
  accentHex?: string;
}

/**
 * Clean, minimal, theme-adaptive rounded wireframe placeholder SVG (A4):
 * Strictly 100% OOXML `<a:custGeom>`-safe (`<rect>` + `<circle>` only — ZERO fake mountains,
 * ZERO stick-figure scenes, ZERO `<text>`). Used for complex `i2i-sheet` / unhydrated Track 1
 * media slots when web search is disabled or no image-generation API key is configured.
 */
export function buildCleanMediaSlotPlaceholderSvg(opts: CleanMediaSlotPlaceholderOptions): string {
  const w = Math.max(24, Math.round(opts.width || 240));
  const h = Math.max(24, Math.round(opts.height || 160));
  const rx = Math.max(2, Math.min(16, Math.round(opts.radiusPx ?? 10), Math.floor(Math.min(w, h) * 0.25)));
  const bgHex = opts.isDark ? '#181C24' : '#F1F4F8';
  const bgAlpha = opts.isDark ? '0.46' : '0.78';
  const validAccent = opts.accentHex && /^#[0-9a-f]{6}$/i.test(opts.accentHex.trim()) ? opts.accentHex.trim().toUpperCase() : undefined;
  const strokeHex = opts.isDark ? validAccent || '#64748B' : '#CBD5E1';
  const strokeAlpha = opts.isDark && validAccent ? '0.55' : '0.82';
  const iconHex = opts.isDark ? validAccent || '#94A3B8' : '#94A3B8';
  const iconAlpha = opts.isDark && validAccent ? '0.68' : '0.9';
  const cx = Math.round(w / 2);
  const cy = Math.round(h / 2);
  const gSize = Math.max(10, Math.min(34, Math.round(Math.min(w, h) * 0.24)));
  const gx = cx - Math.round(gSize * 0.65);
  const gy = cy - Math.round(gSize * 0.48);
  const gw = Math.max(10, Math.round(gSize * 1.3));
  const gh = Math.max(8, Math.round(gSize * 0.96));
  const inset = Math.max(3, Math.min(10, Math.round(Math.min(w, h) * 0.06)));
  const innerRx = Math.max(1, rx - 3);
  const lensR = Math.max(2, Math.round(gSize * 0.22));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="${rx}" fill="${bgHex}" fill-opacity="${bgAlpha}" stroke="${strokeHex}" stroke-opacity="${strokeAlpha}" stroke-width="1.5"/><rect x="${inset}" y="${inset}" width="${Math.max(8, w - inset * 2)}" height="${Math.max(8, h - inset * 2)}" rx="${innerRx}" fill="none" stroke="${strokeHex}" stroke-opacity="0.35" stroke-width="1"/><rect x="${gx}" y="${gy}" width="${gw}" height="${gh}" rx="4" fill="none" stroke="${iconHex}" stroke-opacity="${iconAlpha}" stroke-width="1.6"/><circle cx="${cx}" cy="${cy}" r="${lensR}" fill="none" stroke="${iconHex}" stroke-opacity="${iconAlpha}" stroke-width="1.6"/></svg>`;
}

export function resolveLocalSlotHostIsDark(
  slot: { x: number; y: number; w: number; h: number; zIndex?: number },
  elements: FreeformElement[],
  fallbackIsDark: boolean,
): boolean {
  const slotCx = slot.x + slot.w * 0.5;
  const slotCy = slot.y + slot.h * 0.5;
  let hostFill: string | undefined;
  let hostArea = Infinity;
  for (const cand of elements) {
    if (
      cand.kind !== 'shape' ||
      isScrimShape(cand) ||
      !cand.fillHex ||
      cand.fill?.type === 'none' ||
      (cand.opacity ?? 1) < 0.65 ||
      (cand.zIndex ?? 0) > (slot.zIndex ?? 7)
    ) {
      continue;
    }
    if (slotCx >= cand.x && slotCx <= cand.x + cand.w && slotCy >= cand.y && slotCy <= cand.y + cand.h) {
      const area = cand.w * cand.h;
      if (area < hostArea) {
        hostArea = area;
        hostFill = cand.fillHex;
      }
    }
  }
  const hostLum = hostFill ? hexLuma(hostFill) : -1;
  return hostLum >= 0 ? hostLum < 128 : fallbackIsDark;
}

function findUnshieldedOverlaidTextsForSlot(
  slot: FreeformElement,
  elements: FreeformElement[],
): FreeformElement[] {
  const slotZ = slot.zIndex ?? 0;
  return elements.filter((t) => {
    if (t.kind !== 'text') return false;
    const textContent = (t.text || t.paragraphs?.map((p) => p.runs.map((r) => r.text).join('')).join('') || '').trim();
    if (!textContent) return false;
    const tz = t.zIndex ?? 13;
    if (tz < slotZ) return false;
    const ix = Math.max(0, Math.min(t.x + t.w, slot.x + slot.w) - Math.max(t.x, slot.x));
    const iy = Math.max(0, Math.min(t.y + t.h, slot.y + slot.h) - Math.max(t.y, slot.y));
    const tArea = Math.max(1, t.w * t.h);
    if (ix <= 4 || iy <= 4 || (ix * iy) / tArea < 0.15) return false;
    const shieldedByOpaqueCard = elements.some((sh) => {
      if (sh.kind !== 'shape' || isScrimShape(sh) || sh.fill?.type === 'none') return false;
      const sz = sh.zIndex ?? 1;
      if (sz <= slotZ || sz > tz) return false;
      if ((sh.fillAlpha ?? 1) * (sh.opacity ?? 1) < 0.55) return false;
      const sx = Math.max(0, Math.min(t.x + t.w, sh.x + sh.w) - Math.max(t.x, sh.x));
      const sy = Math.max(0, Math.min(t.y + t.h, sh.y + sh.h) - Math.max(t.y, sh.y));
      return (sx * sy) / tArea >= 0.6;
    });
    return !shieldedByOpaqueCard;
  });
}

export function isUnhydratedTextBackedCardBackground(
  slot: FreeformElement,
  elements: FreeformElement[],
): boolean {
  if (findUnshieldedOverlaidTextsForSlot(slot, elements).length === 0) return false;
  const slotArea = Math.max(1, slot.w * slot.h);
  const slotZ = slot.zIndex ?? 7;
  return elements.some((cand) => {
    if (
      cand.kind !== 'shape' ||
      isScrimShape(cand) ||
      cand.id.startsWith('bp_frame_') ||
      cand.id.startsWith('bp_offline_') ||
      cand.fill?.type === 'none' ||
      (cand.zIndex ?? 0) > slotZ
    ) {
      return false;
    }
    if (cand.w * cand.h >= 1280 * 720 * 0.55) return false;
    const baseFillAlpha =
      cand.fill?.type === 'solid'
        ? (cand.fill.alpha ?? cand.fillAlpha ?? 1)
        : cand.fill?.type === 'linear' || cand.fill?.type === 'radial'
          ? Math.max(...(cand.fill.stops || []).map((st) => st.alpha ?? 1), 0)
          : (cand.fillAlpha ?? 1);
    const effectiveAlpha = (cand.opacity ?? 1) * baseFillAlpha;
    if (effectiveAlpha < 0.55 || (!cand.fillHex && !cand.fill)) return false;
    const ix = Math.max(0, Math.min(slot.x + slot.w, cand.x + cand.w) - Math.max(slot.x, cand.x));
    const iy = Math.max(0, Math.min(slot.y + slot.h, cand.y + cand.h) - Math.max(slot.y, cand.y));
    return (ix * iy) / slotArea >= 0.7;
  });
}

function resolveTextRelativeZoneInSlot(
  t: Pick<FreeformElement, 'x' | 'y' | 'w' | 'h'>,
  slot: { x: number; y: number; w: number; h: number },
): string {
  const ix1 = Math.max(t.x, slot.x);
  const ix2 = Math.min(t.x + t.w, slot.x + slot.w);
  const iy1 = Math.max(t.y, slot.y);
  const iy2 = Math.min(t.y + t.h, slot.y + slot.h);
  const cx = ix2 > ix1 ? (ix1 + ix2) * 0.5 : t.x + t.w * 0.5;
  const cy = iy2 > iy1 ? (iy1 + iy2) * 0.5 : t.y + t.h * 0.5;
  const slotW = Math.max(1, slot.w);
  const slotH = Math.max(1, slot.h);
  const relX = (cx - slot.x) / slotW;
  const relY = (cy - slot.y) / slotH;
  const spansW = ix2 - ix1 >= slotW * 0.72;
  const spansH = iy2 - iy1 >= slotH * 0.72;
  const vBand = spansH ? '' : relY <= 0.34 ? 'top' : relY >= 0.66 ? 'bottom' : '';
  const hBand = spansW ? '' : relX <= 0.34 ? 'left' : relX >= 0.66 ? 'right' : '';
  if (vBand && hBand) return `${vBand}-${hBand}`;
  return vBand || hBand || 'center';
}

export function buildOverlaidTextHint(
  overlaidTexts: FreeformElement[],
  slot?: { x: number; y: number; w: number; h: number },
): string | undefined {
  if (overlaidTexts.length === 0) return undefined;
  const items: string[] = [];
  const seen = new Set<string>();
  for (const t of overlaidTexts) {
    const role = (t.textRole || t.layoutRole || 'text').trim();
    const rawColor = (t.colorHex || t.paragraphs?.[0]?.runs?.[0]?.colorHex || '').trim().toUpperCase();
    const label = /^#[0-9A-F]{6}$/.test(rawColor) ? `${role}(${rawColor})` : role;
    const entry = slot ? `${resolveTextRelativeZoneInSlot(t, slot)}: ${label}` : label;
    if (!seen.has(entry)) {
      seen.add(entry);
      items.push(entry);
      if (items.length >= 6) break;
    }
  }
  return items.length > 0 ? items.join(', ') : undefined;
}

function applyCuratorTextContrastDecision(
  overlaidTexts: FreeformElement[],
  webImg: WebImageDataResult,
): void {
  if (overlaidTexts.length === 0) return;
  const rawHex = typeof webImg.recommendedTextColorHex === 'string' ? webImg.recommendedTextColorHex.trim().toUpperCase() : '';
  const recHex = /^#[0-9A-F]{6}$/.test(rawHex) ? rawHex : undefined;
  const recShadow = typeof webImg.recommendedTextShadow === 'boolean' ? webImg.recommendedTextShadow : undefined;
  if (!recHex && recShadow === undefined) return;
  const shadowSpec =
    recShadow === true ? { colorHex: '#000000', alpha: 0.45, blurPx: 8, offsetX: 0, offsetY: 2 } : undefined;
  for (const t of overlaidTexts) {
    if (recHex) {
      t.colorHex = recHex;
      t.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.colorHex = recHex; }));
    }
    if (recShadow === true && shadowSpec) {
      t.textShadow = shadowSpec;
      t.paragraphs?.forEach((p) => p.runs.forEach((r) => { r.shadow = shadowSpec; }));
    } else if (recShadow === false) {
      delete t.textShadow;
      t.paragraphs?.forEach((p) => p.runs.forEach((r) => { delete r.shadow; }));
    }
  }
}

export interface SlotPhotoResolutionFloor {
  isLargeHeroSlot: boolean;
  minEdge: number;
  minWidth?: number;
}

/**
 * Scales the minimum acceptable web-photo resolution from slot geometry so large
 * split-panel / full-bleed hero slots reject blurry low-res thumbnails while
 * smaller inset card/thumbnail slots keep a practical floor.
 */
export function computeSlotPhotoResolutionFloor(slot: { w: number; h: number }): SlotPhotoResolutionFloor {
  const w = Math.max(0, Number(slot.w) || 0);
  const h = Math.max(0, Number(slot.h) || 0);
  const maxDim = Math.max(w, h);
  const area = w * h;
  if (maxDim >= 560 && area >= 240_000) {
    return {
      isLargeHeroSlot: true,
      minEdge: 540,
      ...(w >= 640 && w > h ? { minWidth: 800 } : {}),
    };
  }
  return {
    isLargeHeroSlot: false,
    minEdge: area >= 45_000 || maxDim >= 260 ? 220 : 180,
  };
}

function parseSlotRasterDataUrlDims(dataUrl?: string): { width: number; height: number } | null {
  if (!dataUrl || !dataUrl.startsWith('data:image/')) return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx <= 0) return null;
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  if (!header.includes(';base64') || header.includes('svg')) return null;
  try {
    const buf = Buffer.from(dataUrl.slice(commaIdx + 1, commaIdx + 1 + 87384), 'base64');
    if (buf.length < 24) return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) {
          i++;
          continue;
        }
        while (i < buf.length && buf[i] === 0xff) i++;
        if (i >= buf.length) break;
        const m = buf[i++];
        if (m === 0xc0 || m === 0xc1 || m === 0xc2 || m === 0xc3) {
          if (i + 7 <= buf.length) {
            const height = buf.readUInt16BE(i + 3);
            const width = buf.readUInt16BE(i + 5);
            return width > 0 && height > 0 ? { width, height } : null;
          }
          break;
        }
        if (m === 0xd8 || m === 0xd9 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
        if (i + 2 > buf.length) break;
        const segLen = buf.readUInt16BE(i);
        if (segLen < 2) break;
        i += segLen;
      }
      return null;
    }
    if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = buf.toString('ascii', 12, 16);
      let width = 0;
      let height = 0;
      if (chunk === 'VP8X') {
        width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      } else if (chunk === 'VP8 ') {
        width = buf.readUInt16LE(26) & 0x3fff;
        height = buf.readUInt16LE(28) & 0x3fff;
      } else if (chunk === 'VP8L') {
        const bits = buf.readUInt32LE(21);
        width = (bits & 0x3fff) + 1;
        height = ((bits >> 14) & 0x3fff) + 1;
      }
      return width > 0 && height > 0 ? { width, height } : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function meetsSlotPhotoResolutionFloor(
  candidate: { width?: number; height?: number; dataUrl?: string },
  slot: { w: number; h: number },
): boolean {
  let width =
    typeof candidate.width === 'number' && Number.isFinite(candidate.width) && candidate.width > 0
      ? candidate.width
      : undefined;
  let height =
    typeof candidate.height === 'number' && Number.isFinite(candidate.height) && candidate.height > 0
      ? candidate.height
      : undefined;
  if (width === undefined || height === undefined) {
    const parsed = parseSlotRasterDataUrlDims(candidate.dataUrl);
    if (parsed) {
      width = parsed.width;
      height = parsed.height;
    }
  }
  if (width === undefined || height === undefined) return true;
  const floor = computeSlotPhotoResolutionFloor(slot);
  if (Math.min(width, height) < floor.minEdge) return false;
  if (floor.minWidth !== undefined && width < floor.minWidth) return false;
  return true;
}

export interface SiftDiptychSplitResult {
  matchedBox: { x: number; y: number; w: number; h: number };
  remainderBox: { x: number; y: number; w: number; h: number };
  anchorSide: 'left' | 'right';
  matchedBleedMode?: ElementBleedMode;
  remainderBleedMode?: ElementBleedMode;
}

function adjustDiptychHalfBleedMode(
  origBleed: ElementBleedMode | undefined,
  box: { x: number; y: number; w: number; h: number },
): ElementBleedMode | undefined {
  if (!origBleed || origBleed === 'none') return origBleed;
  const touchesLeft = box.x <= 12;
  const touchesRight = box.x + box.w >= 1268;
  const touchesTop = box.y <= 12;
  const touchesBottom = box.y + box.h >= 708;
  if (origBleed === 'full-left') return touchesLeft ? 'full-left' : 'none';
  if (origBleed === 'full-right') return touchesRight ? 'full-right' : 'none';
  if (origBleed === 'full-canvas') {
    if (touchesLeft && !touchesRight) return 'full-left';
    if (touchesRight && !touchesLeft) return 'full-right';
    return 'none';
  }
  if (origBleed === 'full-top') return touchesTop ? 'full-top' : 'none';
  if (origBleed === 'full-bottom') return touchesBottom ? 'full-bottom' : 'none';
  return origBleed;
}

/**
 * Detects when a SIFT-localized web photo (`locBox`) matches a flush left or right half-panel
 * inside a wider merged diptych slot (`slot`), returning exact trimmed matched + sibling remainder
 * boxes so one photo is never extrapolated/stretched across both panels.
 */
export function computeSiftDiptychSplit(
  slot: { x: number; y: number; w: number; h: number; bleedMode?: ElementBleedMode },
  locBox: { x: number; y: number; w: number; h: number },
): SiftDiptychSplitResult | null {
  if (slot.w < 320 || slot.h < 120) return null;
  if (locBox.w < 160 || locBox.w >= slot.w * 0.72 || locBox.h < slot.h * 0.85) return null;

  const slotRight = slot.x + slot.w;
  const slotBottom = slot.y + slot.h;
  const locRight = locBox.x + locBox.w;
  const locBottom = locBox.y + locBox.h;
  const ix = Math.max(0, Math.min(slotRight, locRight) - Math.max(slot.x, locBox.x));
  const iy = Math.max(0, Math.min(slotBottom, locBottom) - Math.max(slot.y, locBox.y));
  const locContain = (ix * iy) / Math.max(1, locBox.w * locBox.h);
  if (locContain < 0.85 || iy < slot.h * 0.85) return null;

  const flushLeft = Math.abs(locBox.x - slot.x) <= 24;
  const flushRight = Math.abs(locRight - slotRight) <= 24;
  if (flushLeft === flushRight) return null;

  const anchorSide: 'left' | 'right' = flushLeft ? 'left' : 'right';
  const slotX = Math.round(slot.x);
  const slotY = Math.round(slot.y);
  const slotR = Math.round(slotRight);
  const slotH = Math.round(slot.h);
  const seamX = anchorSide === 'left' ? Math.round(locRight) : Math.round(locBox.x);
  const matchedBox =
    anchorSide === 'left'
      ? { x: slotX, y: slotY, w: seamX - slotX, h: slotH }
      : { x: seamX, y: slotY, w: slotR - seamX, h: slotH };
  const remainderBox =
    anchorSide === 'left'
      ? { x: seamX, y: slotY, w: slotR - seamX, h: slotH }
      : { x: slotX, y: slotY, w: seamX - slotX, h: slotH };

  if (
    matchedBox.w < 160 ||
    matchedBox.w >= slot.w * 0.72 ||
    remainderBox.w < 160 ||
    remainderBox.w < slot.w * 0.25
  ) {
    return null;
  }

  return {
    matchedBox,
    remainderBox,
    anchorSide,
    matchedBleedMode: adjustDiptychHalfBleedMode(slot.bleedMode, matchedBox),
    remainderBleedMode: adjustDiptychHalfBleedMode(slot.bleedMode, remainderBox),
  };
}

/**
 * Trims a SIFT-matched diptych slot to its localized half-panel and spawns a clean sibling slot
 * for the uncovered remainder half into `elements` and `pendingImageSlots` so standard curator /
 * I2I hydration fills the second panel without stretching the first photo.
 */
export function applySiftDiptychSplit(args: {
  slot: FreeformElement;
  locBox: { x: number; y: number; w: number; h: number };
  elements: FreeformElement[];
  pendingImageSlots: FreeformElement[];
  plannedWebQueryByPanelId?: Map<string, string>;
  candidatePf?: { width?: number; height?: number; dataUrl?: string };
}): { split: SiftDiptychSplitResult; spawnedSlot: FreeformElement | null } | null {
  const { slot, locBox, elements, pendingImageSlots, plannedWebQueryByPanelId, candidatePf } = args;
  const split = computeSiftDiptychSplit(slot, locBox);
  if (!split) return null;
  if (candidatePf && !meetsSlotPhotoResolutionFloor(candidatePf, split.matchedBox)) return null;

  const remArea = Math.max(1, split.remainderBox.w * split.remainderBox.h);
  const alreadyCovered = elements.some((other) => {
    if (other === slot || other.id === slot.id || other.kind !== 'image') return false;
    const ix = Math.max(
      0,
      Math.min(other.x + other.w, split.remainderBox.x + split.remainderBox.w) -
        Math.max(other.x, split.remainderBox.x),
    );
    const iy = Math.max(
      0,
      Math.min(other.y + other.h, split.remainderBox.y + split.remainderBox.h) -
        Math.max(other.y, split.remainderBox.y),
    );
    return (ix * iy) / remArea >= 0.55;
  });

  let spawnedSlot: FreeformElement | null = null;
  if (!alreadyCovered) {
    let remId = `${slot.id}_diptych_rem`;
    let suffix = 2;
    while (elements.some((e) => e.id === remId)) {
      remId = `${slot.id}_diptych_rem_${suffix++}`;
    }
    const remSlot: FreeformElement = {
      ...slot,
      id: remId,
      name: `${slot.name || '配图'}_${split.anchorSide === 'left' ? '联图右幅' : '联图左幅'}`.slice(0, 32),
      x: split.remainderBox.x,
      y: split.remainderBox.y,
      w: split.remainderBox.w,
      h: split.remainderBox.h,
    };
    delete remSlot.src;
    delete remSlot.svgMarkup;
    delete remSlot.assetRef;
    delete remSlot.cropRect;
    delete remSlot.sourceUrl;
    delete remSlot.sourceHost;
    delete remSlot.sourceTitle;
    delete remSlot.imageSource;
    if (split.remainderBleedMode !== undefined) {
      remSlot.bleedMode = split.remainderBleedMode;
    } else {
      delete remSlot.bleedMode;
    }
    const slotIdxInElements = elements.indexOf(slot);
    if (slotIdxInElements >= 0) {
      elements.splice(slotIdxInElements + 1, 0, remSlot);
    } else {
      elements.push(remSlot);
    }
    pendingImageSlots.push(remSlot);
    if (plannedWebQueryByPanelId?.has(slot.id)) {
      plannedWebQueryByPanelId.set(remId, plannedWebQueryByPanelId.get(slot.id)!);
    }
    spawnedSlot = remSlot;
  }

  slot.x = split.matchedBox.x;
  slot.y = split.matchedBox.y;
  slot.w = split.matchedBox.w;
  slot.h = split.matchedBox.h;
  if (split.matchedBleedMode !== undefined) {
    slot.bleedMode = split.matchedBleedMode;
  } else {
    delete slot.bleedMode;
  }

  return { split, spawnedSlot };
}

export interface ImageSlotHydrationParams {
  elements: FreeformElement[];
  spec: SlideSpec;
  outlineSlide?: OutlineSlide;
  deckTitle: string;
  slideIndex: number;
  language: 'zh-CN' | 'en-US';
  ds: DesignSystem;
  effectiveDs: DesignSystem;
  deckAssets?: DeckAssetLibrary;
  gridCellRefUrl?: string;
  gridCellVlmRefUrl?: string;
  isDirectBlueprintCell?: boolean;
  coverAnchorUrl?: string;
  bespokeBackdropUrl?: string;
  bespokeBackdropSource?: 'web' | 'ai' | 'blueprint' | 'svg';
  backdropPlan: BackdropPlan;
  visualSlidePlan: VisualSlidePlan | null;
  plannedWebQueryByPanelId: Map<string, string>;
  effectiveEnableWebSearch: boolean;
  hasVision: boolean;
  aiConfig: AiProviderConfig;
  initialSvgIcons: number;
  params: ForwardAuthorSlideParams;
}

export interface ImageSlotHydrationResult {
  elements: FreeformElement[];
  swappedAssetCount: number;
  usedTransparentAiAssets: number;
  usedWebImages: number;
  usedSvgIcons: number;
  curatedWebPhotoCount: number;
  curatedWebRejectedCount: number;
  firstTransparentAssetUrl?: string;
  failedWebUrls: Set<string>;
  prefetchedPool: WebImageDataResult[];
  consumedPrefetchUrls: Set<string>;
  siftAttemptedAndFailedUrls: Set<string>;
  siftSlotBinding: Map<string, { pf: WebImageDataResult; loc: LocatePhotoInReferenceResult }>;
  deferredSiftPlacements: Array<{ pf: WebImageDataResult; loc: LocatePhotoInReferenceResult }>;
  verifiedFullBleedHeroMatch?: WebImageDataResult;
  deferredPlaceholderIds: Set<string>;
  tryConsumePrefetchedWebPhoto: (
    targetRatio: number,
    allowLooseAspect?: boolean,
    slotHint?: string,
    minTitleAffinity?: number,
    slotDims?: { w: number; h: number },
  ) => WebImageDataResult | null;
}

/**
 * Pass B (Shared Deck Asset Swap) + Pass C0 (SIFT-first photo reservation) +
 * Pass C (bounded-concurrency slot hydration: SVG icons, SIFT/prefetched/live web photos,
 * AI raster/transparent assets, and offline native vector fallback).
 *
 * Strictly preserves `initialSvgIcons` from Track 1 `vlm-author-engine` without
 * resetting to 0 or double-counting existing SVG elements.
 */
export async function runImageSlotHydrationPass(
  input: ImageSlotHydrationParams,
): Promise<ImageSlotHydrationResult> {
  const {
    spec,
    outlineSlide,
    deckTitle,
    slideIndex,
    language,
    ds,
    effectiveDs,
    deckAssets,
    gridCellRefUrl,
    gridCellVlmRefUrl,
    isDirectBlueprintCell,
    coverAnchorUrl,
    bespokeBackdropUrl,
    bespokeBackdropSource,
    backdropPlan,
    visualSlidePlan,
    plannedWebQueryByPanelId,
    effectiveEnableWebSearch,
    hasVision,
    aiConfig,
    initialSvgIcons,
    params,
  } = input;

  // Pass B: Shared Deck Asset Swap (zero redraw, bit-identical assetRef binding)
  // VLM Sovereignty: NEVER let fuzzy shared-cutout deck-asset swap hijack explicit VLM `web-photo` slots!
  const isProtectedVlmWebSlot = (el: FreeformElement): boolean =>
    el.kind === 'image' &&
    !el.src &&
    !el.svgMarkup &&
    !el.assetRef &&
    (el.id.startsWith('bp_vlm_panel_') || plannedWebQueryByPanelId.has(el.id));
  const swappableIndices: number[] = [];
  const swappableSubset: FreeformElement[] = [];
  input.elements.forEach((el, idx) => {
    if (!isProtectedVlmWebSlot(el)) {
      swappableIndices.push(idx);
      swappableSubset.push(el);
    }
  });
  const assetSwapped = applyDeckAssetSwap(swappableSubset, deckAssets);
  let elements = [...input.elements];
  swappableIndices.forEach((origIdx, subIdx) => {
    elements[origIdx] = assetSwapped.elements[subIdx];
  });
  const swappedAssetCount = assetSwapped.swappedCount;

  // Pass C: Hydrate remaining unswapped image slots (STRICTLY ZERO reference slot cropping!)
  let usedTransparentAiAssets = 0;
  let usedWebImages = 0;
  let preExistingSvgCount = 0;
  let newlyHydratedSvgCount = 0;
  let curatedWebPhotoCount = 0;
  let curatedWebRejectedCount = 0;
  const failedWebUrls = new Set<string>();
  let activeTransparentAnchor = params.transparentStyleAnchorUrl;
  let firstTransparentAssetUrl: string | undefined;

  const prefetchedPool: WebImageDataResult[] = [];
  const seenPrefetchKeys = new Set<string>();
  for (const cand of [
    ...(params.prefetchedWebPhotos || []),
    ...(params.prefetchedWebPhoto ? [params.prefetchedWebPhoto] : []),
  ]) {
    if (!cand?.dataUrl || !cand?.sourceUrl) continue;
    const normUrlKey = cand.sourceUrl.split('?')[0].toLowerCase();
    if (seenPrefetchKeys.has(cand.sourceUrl) || seenPrefetchKeys.has(normUrlKey)) continue;
    seenPrefetchKeys.add(cand.sourceUrl);
    seenPrefetchKeys.add(normUrlKey);
    prefetchedPool.push(cand);
  }
  const consumedPrefetchUrls = new Set<string>();
  const siftAttemptedAndFailedUrls = new Set<string>();

  const tryConsumePrefetchedWebPhoto = (
    targetRatio: number,
    allowLooseAspect = false,
    slotHint?: string,
    minTitleAffinity = 0,
    slotDims?: { w: number; h: number },
  ): WebImageDataResult | null => {
    const limit = allowLooseAspect ? 2.75 : 1.95;
    let bestPf: WebImageDataResult | null = null;
    let bestScore = -1;
    for (let idx = 0; idx < prefetchedPool.length; idx++) {
      const pf = prefetchedPool[idx];
      if (consumedPrefetchUrls.has(pf.sourceUrl) || siftAttemptedAndFailedUrls.has(pf.sourceUrl)) continue;
      if (slotDims && !meetsSlotPhotoResolutionFloor(pf, slotDims)) continue;
      let distortion = 1.0;
      if (pf.width && pf.height && targetRatio > 0) {
        const pfAr = pf.width / Math.max(1, pf.height);
        distortion = Math.max(pfAr / targetRatio, targetRatio / pfAr);
        if (distortion > limit) continue;
      }
      const rawOverlap = slotHint && pf.title ? scoreStringCharOverlap(slotHint, pf.title) : 0;
      if (minTitleAffinity > 0 && rawOverlap < minTitleAffinity) continue;
      const affinity = rawOverlap * 3.0;
      const aspectScore = 1.5 / Math.max(1, distortion);
      const orderBonus = idx === 0 ? 0.15 : 0;
      const sc = affinity + aspectScore + orderBonus;
      if (sc > bestScore) {
        bestScore = sc;
        bestPf = pf;
      }
    }
    if (!bestPf && allowLooseAspect && minTitleAffinity <= 0) {
      const canDeferFailedSiftToI2I =
        isDirectBlueprintCell &&
        (canUseI2IAssetExtraction(aiConfig) || Boolean(params.extractAssetSheetOverride));
      const passesRes = (pf: WebImageDataResult) => !slotDims || meetsSlotPhotoResolutionFloor(pf, slotDims);
      bestPf =
        prefetchedPool.find(
          (pf) =>
            !consumedPrefetchUrls.has(pf.sourceUrl) &&
            !siftAttemptedAndFailedUrls.has(pf.sourceUrl) &&
            passesRes(pf),
        ) ||
        (!canDeferFailedSiftToI2I
          ? prefetchedPool.find((pf) => !consumedPrefetchUrls.has(pf.sourceUrl) && passesRes(pf)) || null
          : null);
    }
    if (!bestPf) return null;
    consumedPrefetchUrls.add(bestPf.sourceUrl);
    if (params.usedWebImageUrls && bestPf.sourceUrl) {
      params.usedWebImageUrls.add(bestPf.sourceUrl);
      params.usedWebImageUrls.add(bestPf.sourceUrl.split('?')[0].toLowerCase());
    }
    return bestPf;
  };

  const pendingImageSlots: FreeformElement[] = [];
  for (const el of elements) {
    if (el.kind !== 'image') continue;
    // Firewall: never allow the storyboard reference cell to be embedded directly as an image element
    if (gridCellRefUrl && el.src === gridCellRefUrl) {
      delete el.src;
    }
    if (el.assetRef && deckAssets?.[el.assetRef]) continue;
    if (el.svgMarkup) {
      if (!el.src) el.src = svgMarkupToDataUrl(el.svgMarkup);
      if (!el.imageSource) el.imageSource = 'svg';
      preExistingSvgCount++;
      continue;
    }
    if (el.src) continue;
    pendingImageSlots.push(el);
  }

  // Pass C0: SIFT-first reservation
  const siftSlotBinding = new Map<string, { pf: WebImageDataResult; loc: LocatePhotoInReferenceResult }>();
  const deferredSiftPlacements: Array<{ pf: WebImageDataResult; loc: LocatePhotoInReferenceResult }> = [];
  let verifiedFullBleedHeroMatch: WebImageDataResult | undefined;
  if (
    effectiveEnableWebSearch &&
    (prefetchedPool.length > 0 || (params.deckPrefetchedWebPhotos && params.deckPrefetchedWebPhotos.length > 0)) &&
    gridCellRefUrl &&
    isRasterDataUrl(gridCellRefUrl) &&
    !(bespokeBackdropUrl && bespokeBackdropSource === 'web')
  ) {
    const siftTextBoxes = elements
      .filter((e) => e.kind === 'text')
      .map((t) => ({ x: t.x, y: t.y, w: t.w, h: t.h }));
    const siftOccupiedBoxes = elements
      .filter(
        (e) =>
          e.kind !== 'text' &&
          e.kind !== 'line' &&
          !/^scrim_/i.test(e.id) &&
          !(e.kind === 'image' && !e.src && !e.svgMarkup) &&
          e.w * e.h < 1280 * 720 * 0.5,
      )
      .map((e) => ({ x: e.x, y: e.y, w: e.w, h: e.h }));

    const trySiftMatchPhoto = async (pf: WebImageDataResult, minInliers = 12): Promise<boolean> => {
      if (consumedPrefetchUrls.has(pf.sourceUrl) || !isRasterDataUrl(pf.dataUrl)) return false;
      try {
        const loc = await locatePhotoInReferenceViaPython({
          referenceBase64: gridCellRefUrl,
          webPhotoBase64: pf.dataUrl,
          textBoxes: siftTextBoxes,
          occupiedBoxes: siftOccupiedBoxes,
        });
        if (loc.ok && loc.box && (loc.inliers ?? 0) >= minInliers) {
          if ((loc.coverage ?? 1) > 0.8) {
            if (backdropPlan.mode === 'bespoke-hero-bg') {
              if (!verifiedFullBleedHeroMatch) verifiedFullBleedHeroMatch = pf;
              consumedPrefetchUrls.add(pf.sourceUrl);
              if (params.usedWebImageUrls && pf.sourceUrl) {
                params.usedWebImageUrls.add(pf.sourceUrl);
                params.usedWebImageUrls.add(pf.sourceUrl.split('?')[0].toLowerCase());
              }
              return true;
            }
          } else {
            let bestSlot: FreeformElement | null = null;
            let bestScore = 0;
            for (const slot of pendingImageSlots) {
              if ((slot.w <= 96 && slot.h <= 96) || siftSlotBinding.has(slot.id)) continue;
              const ov = rectsIou2d(slot, loc.box);
              const ix = Math.max(0, Math.min(slot.x + slot.w, loc.box.x + loc.box.w) - Math.max(slot.x, loc.box.x));
              const iy = Math.max(0, Math.min(slot.y + slot.h, loc.box.y + loc.box.h) - Math.max(slot.y, loc.box.y));
              const inter = ix * iy;
              const contain = inter / Math.max(1, Math.min(slot.w * slot.h, loc.box.w * loc.box.h));
              const score = Math.max(ov, contain >= 0.55 ? contain : 0);
              if (score > bestScore) {
                bestScore = score;
                bestSlot = slot;
              }
            }
            if (bestSlot && bestScore >= 0.25) {
              applySiftDiptychSplit({
                slot: bestSlot,
                locBox: loc.box,
                elements,
                pendingImageSlots,
                plannedWebQueryByPanelId,
                candidatePf: pf,
              });
              siftSlotBinding.set(bestSlot.id, { pf, loc });
            } else {
              deferredSiftPlacements.push({ pf, loc });
            }
            consumedPrefetchUrls.add(pf.sourceUrl);
            if (params.usedWebImageUrls && pf.sourceUrl) {
              params.usedWebImageUrls.add(pf.sourceUrl);
              params.usedWebImageUrls.add(pf.sourceUrl.split('?')[0].toLowerCase());
            }
            return true;
          }
        }
        if (backdropPlan.mode === 'bespoke-hero-bg') {
          try {
            let heroVerified = false;
            const alignHero = await alignWebPhotoToReferenceViaPython({
              referenceBase64: gridCellRefUrl,
              webPhotoBase64: pf.dataUrl,
              mode: 'hero',
            });
            const minHeroNcc = minInliers <= 12 ? 0.45 : 0.65;
            if ((alignHero.ncc ?? 0) >= minHeroNcc) {
              heroVerified = true;
            } else if (minInliers <= 12) {
              const calHeroCheck = await calibrateBackdropScrimViaPython({
                referenceBase64: gridCellRefUrl,
                backdropBase64: pf.dataUrl,
                textBoxes: siftTextBoxes.map((tb, tIdx) => ({
                  id: `sift_tb_${tIdx}`,
                  x: tb.x,
                  y: tb.y,
                  w: tb.w,
                  h: tb.h,
                })),
                isDarkTheme: ds.isDark,
                fallbackColorHex: ds.palette.bg,
              });
              if ((calHeroCheck.samePhotoScore ?? 0) >= 0.56) {
                heroVerified = true;
              }
            }
            if (heroVerified) {
              if (!verifiedFullBleedHeroMatch) verifiedFullBleedHeroMatch = pf;
              consumedPrefetchUrls.add(pf.sourceUrl);
              if (params.usedWebImageUrls && pf.sourceUrl) {
                params.usedWebImageUrls.add(pf.sourceUrl);
                params.usedWebImageUrls.add(pf.sourceUrl.split('?')[0].toLowerCase());
              }
              return true;
            }
          } catch {
            // Non-fatal
          }
        }
        siftAttemptedAndFailedUrls.add(pf.sourceUrl);
      } catch {
        // Non-fatal
      }
      return false;
    };

    for (const pf of prefetchedPool) {
      await trySiftMatchPhoto(pf, 12);
    }

    if (
      siftSlotBinding.size === 0 &&
      deferredSiftPlacements.length === 0 &&
      !verifiedFullBleedHeroMatch &&
      params.deckPrefetchedWebPhotos &&
      params.deckPrefetchedWebPhotos.length > 0
    ) {
      for (const pf of params.deckPrefetchedWebPhotos) {
        if (siftAttemptedAndFailedUrls.has(pf.sourceUrl) || consumedPrefetchUrls.has(pf.sourceUrl)) continue;
        const matched = await trySiftMatchPhoto(pf, 18);
        if (matched) break;
      }
    }
  }

  const primaryPhotoSlotId = pendingImageSlots
    .filter((e) => e.w > 96 || e.h > 96)
    .sort((a, b) => {
      const aPri = (isBlueprintSplitPanelImage(a) ? 2 : 1) * a.w * a.h;
      const bPri = (isBlueprintSplitPanelImage(b) ? 2 : 1) * b.w * b.h;
      return bPri - aPri;
    })[0]?.id;

  const deferredPlaceholderIds = new Set<string>();
  const hydrateImageSlot = async (el: FreeformElement, slotIdx: number): Promise<void> => {
    const slotPrompt = (
      el.imageSlotPrompt ||
      spec.visual?.prompt ||
      outlineSlide?.visualIdea ||
      spec.title
    ).trim();

    // VLM Sovereignty: NEVER hijack small (<=96x96) VLM `web-photo` slots (avatars/thumbnails/stamps)
    // into vector SVGs! Flat icons are already explicitly routed by VLM via `source: 'svg-icon'` in Tier 2.

    const wantsTransparentCutout =
      Boolean(el.transparentAsset) &&
      !effectiveEnableWebSearch;
    const ratio = el.w / Math.max(1, el.h);
    const slotResFloor = computeSlotPhotoResolutionFloor(el);
    const isLandscapeOrSquareHero = slotResFloor.isLargeHeroSlot && el.w >= el.h * 0.95;
    const orientation: ImageOrientation =
      ratio >= 1.25 || isLandscapeOrSquareHero
        ? 'landscape'
        : ratio <= 0.85
          ? 'portrait'
          : 'square';
    const slotToneDark = effectiveDs.isDark;
    const defaultPhotoRadius =
      isEdgeSplitOrFullBleedPhoto(el)
        ? 0
        : visualSlidePlan?.photoFraming?.cornerStyle === 'soft-rounded'
          ? 10
          : visualSlidePlan?.photoFraming?.cornerStyle === 'pill'
            ? 24
            : 0;

    // 1) Web Search Real Photograph Mode
    if (effectiveEnableWebSearch && !wantsTransparentCutout) {
      const siftBound = siftSlotBinding.get(el.id);
      if (siftBound && meetsSlotPhotoResolutionFloor(siftBound.pf, el)) {
        const { pf, loc } = siftBound;
        el.src = pf.dataUrl;
        el.imageSource = 'web';
        el.sourceUrl = pf.sourceUrl;
        el.sourceHost = pf.host;
        el.sourceTitle = pf.title;
        el.name = (pf.title || el.name || '联网实景图').slice(0, 28);
        el.fit = el.fit || 'cover';
        el.radiusPx = el.radiusPx ?? defaultPhotoRadius;
        el.transparentAsset = false;
        delete el.imageSlotPrompt;
        let usedSiftCrop = false;
        if (loc.ok && loc.box && loc.cropRect && loc.box.w >= 48 && loc.box.h >= 48) {
          const u0 = loc.cropRect.left;
          const u1 = 1 - loc.cropRect.right;
          const v0 = loc.cropRect.top;
          const v1 = 1 - loc.cropRect.bottom;
          if (u1 - u0 > 0.08 && v1 - v0 > 0.08) {
            const rawSu0 = u0 + ((el.x - loc.box.x) / loc.box.w) * (u1 - u0);
            const rawSu1 = u0 + ((el.x + el.w - loc.box.x) / loc.box.w) * (u1 - u0);
            const rawSv0 = v0 + ((el.y - loc.box.y) / loc.box.h) * (v1 - v0);
            const rawSv1 = v0 + ((el.y + el.h - loc.box.y) / loc.box.h) * (v1 - v0);
            const su0 = clamp(rawSu0, 0, 0.92);
            const su1 = clamp(rawSu1, su0 + 0.06, 1);
            const sv0 = clamp(rawSv0, 0, 0.92);
            const sv1 = clamp(rawSv1, sv0 + 0.06, 1);
            el.src = pf.dataUrl;
            el.cropRect = {
              left: Number(su0.toFixed(5)),
              top: Number(sv0.toFixed(5)),
              right: Number(Math.max(0, 1 - su1).toFixed(5)),
              bottom: Number(Math.max(0, 1 - sv1).toFixed(5)),
            };
            usedSiftCrop = true;
          }
        }
        if (!usedSiftCrop && gridCellRefUrl && isRasterDataUrl(pf.dataUrl) && el.w >= 96 && el.h >= 96) {
          try {
            const alignedPanel = await alignWebPhotoToReferenceViaPython({
              referenceBase64: gridCellRefUrl,
              webPhotoBase64: pf.dataUrl,
              mode: 'panel',
              panelBox: { x: el.x, y: el.y, w: el.w, h: el.h },
            });
            if (alignedPanel.cropRect) {
              el.cropRect = alignedPanel.cropRect;
            }
          } catch {
            // Non-fatal
          }
        }
        usedWebImages++;
        return;
      }

      const isPrimarySlot = Boolean(primaryPhotoSlotId && el.id === primaryPhotoSlotId);
      const hasExplicitVlmQuery = plannedWebQueryByPanelId.has(el.id) || el.id.startsWith('bp_vlm_panel_');
      // For explicit VLM `webQuery` slots that were NOT SIFT-matched to the grid cell, require genuine semantic
      // title affinity (>= 0.25) before consuming a prefetched photo — preventing unrelated prefetched photos from
      // preempting VLM's explicit per-slot `webQuery` + curator while still honoring genuine Option-2 cell matches!
      const preHit =
        isPrimarySlot || pendingImageSlots.length === 1 || prefetchedPool.length > 1
          ? tryConsumePrefetchedWebPhoto(
              ratio,
              !hasExplicitVlmQuery && (isPrimarySlot || pendingImageSlots.length === 1),
              slotPrompt,
              hasExplicitVlmQuery ? 0.25 : 0,
              el,
            )
          : null;
      if (preHit?.dataUrl) {
        el.src = preHit.dataUrl;
        el.imageSource = 'web';
        el.sourceUrl = preHit.sourceUrl;
        el.sourceHost = preHit.host;
        el.sourceTitle = preHit.title;
        el.name = (preHit.title || el.name || '联网实景图').slice(0, 28);
        el.fit = el.fit || 'cover';
        el.radiusPx = el.radiusPx ?? defaultPhotoRadius;
        el.transparentAsset = false;
        delete el.imageSlotPrompt;
        if (gridCellRefUrl && isRasterDataUrl(preHit.dataUrl) && el.w >= 96 && el.h >= 96) {
          try {
            const alignedPanel = await alignWebPhotoToReferenceViaPython({
              referenceBase64: gridCellRefUrl,
              webPhotoBase64: preHit.dataUrl,
              mode: 'panel',
              panelBox: { x: el.x, y: el.y, w: el.w, h: el.h },
            });
            if (alignedPanel.cropRect) {
              el.cropRect = alignedPanel.cropRect;
            }
          } catch {
            // Non-fatal
          }
        }
        usedWebImages++;
        return;
      }

      const matchedPlannedAsset = (visualSlidePlan?.foregroundAssets || []).find(
        (fa) =>
          (fa.panelTag && el.id === `bp_panel_${fa.panelTag.replace(/^P/i, '')}`) ||
          el.id === `bp_vlm_panel_${fa.id}` ||
          rectsIou2d(el, fa.approxBox) >= 0.45,
      );
      const vlmPrefersI2IOrSvg = Boolean(
        matchedPlannedAsset &&
          (matchedPlannedAsset.source === 'i2i-sheet' ||
            matchedPlannedAsset.source === 'svg-icon' ||
            matchedPlannedAsset.kind === 'illustration-cutout' ||
            matchedPlannedAsset.kind === 'small-icon'),
      );
      const isVlmCuratedWebSlot = Boolean(
        !vlmPrefersI2IOrSvg &&
          visualSlidePlan &&
          visualSlidePlan.assetStrategy !== 'i2i-asset-sheet' &&
          (plannedWebQueryByPanelId.has(el.id) || el.id.startsWith('bp_vlm_panel_')) &&
          params.enableVlmPhotoCurator !== false &&
          (hasVision || Boolean(params.vlmCuratorOverride)),
      );
      const deferSlotToI2I =
        (vlmPrefersI2IOrSvg ||
          (!isVlmCuratedWebSlot && isDirectBlueprintCell && siftAttemptedAndFailedUrls.size > 0)) &&
        (canUseI2IAssetExtraction(aiConfig) || Boolean(params.extractAssetSheetOverride));
      if (deferSlotToI2I) {
        deferredPlaceholderIds.add(el.id);
      }
      if (!deferSlotToI2I) {
        let vlmCuratorRejectedSlot = false;
        try {
          const primaryBudgetMs = 12000;
          const retryBudgetMs = 8000;
          const hasExplicitSlotQuery = plannedWebQueryByPanelId.has(el.id) || el.id.startsWith('bp_vlm_panel_');
          const rejectIfBelowSlotResFloor = (cand: WebImageDataResult | null): WebImageDataResult | null => {
            if (!cand?.dataUrl || meetsSlotPhotoResolutionFloor(cand, el)) return cand;
            if (cand.sourceUrl) {
              failedWebUrls.add(cand.sourceUrl);
              failedWebUrls.add(cand.sourceUrl.split('?')[0].toLowerCase());
            }
            return null;
          };
          const overlaidTexts = findUnshieldedOverlaidTextsForSlot(el, elements);
          const overlaidTextHint = buildOverlaidTextHint(overlaidTexts, el);
          const fetchOpts = {
            deckTitle,
            slideTitle: spec.title,
            ...(hasExplicitSlotQuery ? { strictSlotQuery: true } : {}),
            ...(overlaidTextHint ? { overlaidTextHint } : {}),
            orientation,
            language,
            excludeUrls: params.usedWebImageUrls,
            failedUrls: failedWebUrls,
            timeoutBudgetMs: primaryBudgetMs,
            maxEdge: Math.max(1080, Math.min(1600, Math.round(Math.max(el.w, el.h) * 2.2))),
            minEdge: slotResFloor.minEdge,
            ...(slotResFloor.minWidth && slotResFloor.minWidth > 0 ? { minWidth: slotResFloor.minWidth } : {}),
            harmonizeTheme: (slotToneDark ? 'dark' : 'light') as 'dark' | 'light',
            surfaceHex: effectiveDs.palette.surface,
            aiConfig,
            enableVlmCurator: params.enableVlmPhotoCurator,
            referenceImageDataUrl: gridCellVlmRefUrl || gridCellRefUrl,
            vlmCuratorOverride: params.vlmCuratorOverride,
            onCuratorDecision: (d: { decision: 'selected' | 'none' | 'skipped' }) => {
              if (d.decision === 'selected') curatedWebPhotoCount++;
              else if (d.decision === 'none') {
                curatedWebRejectedCount++;
                vlmCuratorRejectedSlot = true;
              }
            },
          };
          let webPhoto = rejectIfBelowSlotResFloor(await fetchBestWebImageForQuery(slotPrompt, fetchOpts));
          // Only fall back to ONE broader retry query when the primary query returned empty/timed out
          // (NEVER when VLM curator explicitly rejected all candidates — preserves vlmRejectedAll short-circuit!).
          // Give the retry its own bounded timeoutBudgetMs while sharing `failedUrls` negative cache so
          // a slow primary query cannot starve the single fallback query to 0ms.
          if (!webPhoto?.dataUrl && !vlmCuratorRejectedSlot) {
            let retryQuery = '';
            if (hasExplicitSlotQuery) {
              // Keep retry strictly anchored to the VLM's specific slot subject (never fall back to generic deckTitle,
              // which would pollute e.g. an "engineering office" slot on a "China Dream" deck with ancient palaces!).
              const tokens = slotPrompt
                .replace(/[,，、。；;|/]+/g, ' ')
                .split(/\s+/)
                .map((t) => t.trim())
                .filter((t) => t.length >= 2 && !/^(摄影|实景|实景摄影|高清|无文字|photography|photo|scene)$/i.test(t));
              if (tokens.length >= 2) {
                retryQuery = tokens.slice(0, Math.min(3, tokens.length - 1)).join(' ');
              }
            } else {
              retryQuery = buildSlideRealPhotoQuery({
                deckTitle,
                slideTitle: spec.title,
                itemTitles: (spec.items || []).map((it) => it.title),
                archetype: spec.archetype,
                language,
                slotIndex: slideIndex + slotIdx + 2,
                harmonizeTheme: slotToneDark ? 'dark' : 'light',
              });
            }
            if (retryQuery && retryQuery !== slotPrompt) {
              webPhoto = rejectIfBelowSlotResFloor(
                await fetchBestWebImageForQuery(retryQuery, {
                  ...fetchOpts,
                  orientation: ratio >= 2.0 || isLandscapeOrSquareHero ? 'landscape' : 'any',
                  timeoutBudgetMs: retryBudgetMs,
                }),
              );
            }
          }
          if (webPhoto?.dataUrl) {
            el.src = webPhoto.dataUrl;
            el.imageSource = 'web';
            el.sourceUrl = webPhoto.sourceUrl;
            el.sourceHost = webPhoto.host;
            el.sourceTitle = webPhoto.title;
            el.name = (webPhoto.title || el.name || '联网实景图').slice(0, 28);
            el.fit = el.fit || 'cover';
            el.radiusPx = el.radiusPx ?? defaultPhotoRadius;
            el.transparentAsset = false;
            delete el.imageSlotPrompt;
            applyCuratorTextContrastDecision(overlaidTexts, webPhoto);
            usedWebImages++;
            return;
          }
          if (
            isDirectBlueprintCell &&
            (canUseI2IAssetExtraction(aiConfig) || Boolean(params.extractAssetSheetOverride))
          ) {
            deferredPlaceholderIds.add(el.id);
          }
        } catch (err) {
          console.warn('[forward-author:web-search] slot fetch failed:', err instanceof Error ? err.message : err);
        }
      }

      if (!deferSlotToI2I && isUnhydratedTextBackedCardBackground(el, elements)) {
        deferredPlaceholderIds.delete(el.id);
        delete el.svgMarkup;
        delete el.src;
        return;
      }

      const slotRx = el.radiusPx ?? 10;
      const slotIsDark = resolveLocalSlotHostIsDark(el, elements, effectiveDs.isDark);
      const cleanSlotSvg = buildCleanMediaSlotPlaceholderSvg({
        width: el.w,
        height: el.h,
        radiusPx: slotRx,
        isDark: slotIsDark,
        accentHex: slotIsDark ? effectiveDs.palette.accent : undefined,
      });
      el.svgMarkup = cleanSlotSvg;
      el.src = svgToDataUrl(cleanSlotSvg);
      el.imageSource = 'svg';
      el.fit = 'cover';
      el.radiusPx = slotRx;
      el.transparentAsset = false;
      return;
    }

    // 2) Photographic rectangular slot (Web Search OFF) -> fresh editorial raster via AI image provider
    if (!wantsTransparentCutout && hasExternalImageProvider(aiConfig)) {
      const photoRes = await generateLayeredVisualAsset(
        {
          kind: orientation === 'landscape' ? 'cover-bg' : 'editorial-illustration',
          prompt: slotPrompt,
          designSystem: ds,
          seed: `${deckTitle}-${spec.id}-slot-${slotIdx}`,
          variantIndex: slideIndex + slotIdx,
          styleReferenceDataUrl: coverAnchorUrl,
          allowGeminiLlmFallback: true,
        },
        aiConfig,
      );
      if (photoRes.dataUrl && photoRes.source === 'ai') {
        el.src = photoRes.dataUrl;
        el.imageSource = 'ai';
        el.fit = el.fit || 'cover';
        el.radiusPx = el.radiusPx ?? 12;
        el.transparentAsset = false;
        delete el.imageSlotPrompt;
        return;
      }
    }

    // 3) Isolated 3D / cutout foreground slot -> Dedicated Transparent Engine OR Gemini Dual-BG Difference Matting
    if (wantsTransparentCutout && hasExternalImageProvider(aiConfig)) {
      const refChain: string[] = [];
      if (coverAnchorUrl && isRasterDataUrl(coverAnchorUrl)) refChain.push(coverAnchorUrl);
      if (activeTransparentAnchor && isRasterDataUrl(activeTransparentAnchor)) {
        refChain.push(activeTransparentAnchor);
      }
      const aiAsset = await generateTransparentAsset(
        {
          prompt: slotPrompt,
          referenceImageDataUrls: refChain.length > 0 ? refChain : undefined,
          designSystem: ds,
          allowGeminiMatting: true,
        },
        aiConfig,
      );
      if (aiAsset.dataUrl) {
        el.src = aiAsset.dataUrl;
        el.imageSource = 'ai';
        el.fit = el.fit || 'contain';
        el.transparentAsset = true;
        delete el.imageSlotPrompt;
        usedTransparentAiAssets++;
        if (!firstTransparentAssetUrl) firstTransparentAssetUrl = aiAsset.dataUrl;
        if (!activeTransparentAnchor) activeTransparentAnchor = aiAsset.dataUrl;
        return;
      }
    }

    if (isUnhydratedTextBackedCardBackground(el, elements)) {
      deferredPlaceholderIds.delete(el.id);
      delete el.svgMarkup;
      delete el.src;
      return;
    }

    // 4) Track 1 VLM slot explicit hard circuit-breaker (A4):
    // Emit a clean, refined, host-polarity-adaptive rounded wireframe placeholder slot (100% OOXML <a:custGeom>-safe)
    // whenever web search is disabled or no image-generation provider hydrated the slot.
    const rx = Math.max(4, Math.min(16, Math.round(el.radiusPx ?? 10)));
    const slotIsDark = resolveLocalSlotHostIsDark(el, elements, effectiveDs.isDark);
    const placeholderSvg = buildCleanMediaSlotPlaceholderSvg({
      width: el.w,
      height: el.h,
      radiusPx: rx,
      isDark: slotIsDark,
      accentHex: slotIsDark ? effectiveDs.palette.accent : undefined,
    });
    el.svgMarkup = placeholderSvg;
    el.src = svgToDataUrl(placeholderSvg);
    el.imageSource = 'svg';
    el.fit = 'cover';
    el.radiusPx = el.radiusPx ?? rx;
    el.transparentAsset = false;
  };

  // Run slot hydrations with bounded concurrency (4)
  const slotConcurrency = Math.min(4, pendingImageSlots.length);
  let slotCursor = 0;
  await Promise.all(
    Array.from({ length: slotConcurrency }, async () => {
      while (slotCursor < pendingImageSlots.length) {
        const idx = slotCursor++;
        await hydrateImageSlot(pendingImageSlots[idx], idx);
      }
    }),
  );

  // Drop any dangling image element that somehow still lacks src & svgMarkup
  elements = elements.filter(
    (e) =>
      e.kind !== 'image' ||
      Boolean(e.src) ||
      Boolean(e.svgMarkup) ||
      Boolean(e.assetRef && deckAssets?.[e.assetRef]),
  );

  // Preserve Track 1 VLM-First `usedSvgIcons` without discarding or double-counting!
  const usedSvgIcons = Math.max(initialSvgIcons, preExistingSvgCount) + newlyHydratedSvgCount;

  return {
    elements,
    swappedAssetCount,
    usedTransparentAiAssets,
    usedWebImages,
    usedSvgIcons,
    curatedWebPhotoCount,
    curatedWebRejectedCount,
    firstTransparentAssetUrl,
    failedWebUrls,
    prefetchedPool,
    consumedPrefetchUrls,
    siftAttemptedAndFailedUrls,
    siftSlotBinding,
    deferredSiftPlacements,
    verifiedFullBleedHeroMatch,
    deferredPlaceholderIds,
    tryConsumePrefetchedWebPhoto,
  };
}
