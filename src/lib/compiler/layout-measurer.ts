import { withChromiumPage } from '@/lib/compiler/browser-pool';
import { rebuildAsymmetricSvgPathForElement } from '@/lib/ai/forward-author/typography-guard';
import { renderSlideHtml, shouldShowMasterChrome } from '@/lib/renderer/slide-html';
import type {
  DeckAssetLibrary,
  DesignSystem,
  LayoutAudit,
  LayoutAuditWarning,
  SlideSpec,
} from '@/lib/schema/slide-spec';

export interface MeasuredTextRun {
  text: string;
  fontSizePx: number;
  bold: boolean;
  colorHex: string;
}

export interface MeasuredElementBase {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MeasuredImageElement extends MeasuredElementBase {
  type: 'image';
  src: string;
  role: 'bg' | 'illustration' | 'logo';
  fit: 'cover' | 'contain';
  radiusPx: number;
  assetRef?: string;
  svgMarkup?: string;
}

export interface MeasuredShapeElement extends MeasuredElementBase {
  type: 'shape';
  shapeId: string;
  shapeKind?: 'rect' | 'roundRect' | 'ellipse' | 'pill' | 'chevron' | 'diamond' | 'svgPath';
  svgPath?: string;
  svgMarkup?: string;
  fillHex: string;
  fillAlpha: number;
  borderHex?: string;
  borderWidthPx?: number;
  radiusPx: number;
  gradientFrom?: string;
  gradientTo?: string;
  gradientAngle?: number;
  gradientStops?: Array<{ pos: number; colorHex: string; alpha?: number }>;
  surfacePreset?: 'flat' | 'glass-specular' | 'elevated-card';
  borderGradientStops?: Array<{ pos: number; colorHex: string; alpha?: number }>;
  borderGradientAngle?: number;
  specularHighlight?: boolean;
  bottomGlowHex?: string;
  bottomGlowAlpha?: number;
  shadow?: {
    colorHex: string;
    alpha: number;
    blurPx: number;
    offsetX: number;
    offsetY: number;
  };
}

export interface MeasuredLineElement extends MeasuredElementBase {
  type: 'line';
  strokeHex: string;
  strokeWidthPx: number;
  alpha: number;
  lineStyle: 'solid' | 'dashed' | 'dotted';
  lineDirection: 'horizontal' | 'vertical' | 'diag-down' | 'diag-up';
  startArrow: 'none' | 'triangle' | 'oval' | 'stealth';
  endArrow: 'none' | 'triangle' | 'oval' | 'stealth';
}

export interface MeasuredTextElement extends MeasuredElementBase {
  type: 'text';
  role: string;
  runs: MeasuredTextRun[];
  plainText: string;
  fontFamily: string;
  fontSizePx: number;
  bold: boolean;
  colorHex: string;
  alpha: number;
  lineHeightRatio: number;
  align: 'left' | 'center' | 'right';
  valign: 'top' | 'middle' | 'bottom';
}

export interface MeasuredChartElement extends MeasuredElementBase {
  type: 'chart';
  elementId?: string;
}

export interface MeasuredTableElement extends MeasuredElementBase {
  type: 'table';
  elementId?: string;
}

export type MeasuredElement =
  | MeasuredImageElement
  | MeasuredShapeElement
  | MeasuredLineElement
  | MeasuredTextElement
  | MeasuredChartElement
  | MeasuredTableElement;

export interface SlideMeasurementResult {
  elements: MeasuredElement[];
  audit: LayoutAudit;
  screenshotBase64?: string;
  parentCardsExpanded?: number;
  /** Number of text elements whose font size was severely shrunk (cumulative scale < 0.85) during DOM overflow repair. */
  actualFontShrinkCount?: number;
  /** Number of benign width/height box nudges performed during DOM overflow repair (distinct from font shrinkage). */
  boxNudgeCount?: number;
}

interface FreeformRepairMutation {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  fontSizePx?: number;
  lineHeightRatio?: number;
  fontScaleFactor?: number;
  runFontSizes?: Record<string, number>;
  paraLineHeights?: Record<string, number>;
}

export async function measureAndRepairSlide(
  slide: SlideSpec,
  ds: DesignSystem,
  slideIndex: number,
  totalSlides: number,
  options?: {
    captureScreenshot?: boolean;
    deviceScaleFactor?: number;
    deckTitle?: string;
    assets?: DeckAssetLibrary;
    omitMasterStatic?: boolean;
    repairFreeformOverflow?: boolean;
  },
): Promise<SlideMeasurementResult> {
  const html = renderSlideHtml(slide, ds, slideIndex, totalSlides, {
    deckTitle: options?.deckTitle,
    assets: options?.assets,
    omitMasterStatic: options?.omitMasterStatic,
  });
  const wantShot = Boolean(options?.captureScreenshot);
  const dpr = wantShot ? options?.deviceScaleFactor ?? 1.5 : 1;
  const shouldRepairFreeform =
    slide.archetype === 'freeform-canvas' &&
    Boolean(
      options?.repairFreeformOverflow ??
        slide.freeform?.cleanTextRemovalSource === 'storyboard-forward-dsl',
    );
  const hasMasterChrome = shouldShowMasterChrome(slide, ds);
  const safeTopPx = hasMasterChrome ? (ds.masterTemplate?.headerHeightPx ?? 46) + 8 : 4;
  const safeBottomPx = hasMasterChrome ? 720 - (ds.masterTemplate?.footerHeightPx ?? 40) - 8 : 716;

  // Compact per-element groupId & textRole metadata for containment and peer cohesion
  const ffMetaById: Record<string, { groupId?: string; textRole?: string }> = {};
  if (shouldRepairFreeform && slide.freeform?.elements) {
    for (const el of slide.freeform.elements) {
      if (el.hidden || (!el.groupId && !el.textRole)) continue;
      ffMetaById[el.id] = { ...(el.groupId ? { groupId: el.groupId } : {}), ...(el.textRole ? { textRole: el.textRole } : {}) };
    }
  }
  const ffMetaJson = JSON.stringify(ffMetaById)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  return withChromiumPage({ width: 1280, height: 720, deviceScaleFactor: dpr }, async (page) => {
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(async () => {
      await document.fonts.ready;
      const imgs = Array.from(document.querySelectorAll('img'));
      await Promise.all(
        imgs.map(
          (img) =>
            new Promise<void>((resolve) => {
              if (img.complete) return resolve();
              img.addEventListener('load', () => resolve(), { once: true });
              img.addEventListener('error', () => resolve(), { once: true });
              setTimeout(resolve, 2500);
            }),
        ),
      );
    });

    // Tier-1 Deterministic Auto-Overflow Repair Loop (Declarative + Forward-DSL Freeform with Parent-Card Coupling)
    const repairStats = (await page.evaluate(`(() => {
      let fixedCount = 0;
      let boxNudgeCount = 0;
      let parentCardsExpanded = 0;
      const warnings = [];
      const isFreeform = ${slide.archetype === 'freeform-canvas' ? 'true' : 'false'};
      const repairFreeform = ${shouldRepairFreeform ? 'true' : 'false'};
      const safeTop = ${safeTopPx};
      const safeBottom = ${safeBottomPx};
      const ffMetaById = ${ffMetaJson};
      const mutated = {};

      function recordMutation(el, extra) {
        const id = el.getAttribute('data-pptx-el-id');
        if (!id) return;
        const prev = mutated[id] || {};
        mutated[id] = {
          ...prev,
          x: Math.round(parseFloat(el.style.left) || el.offsetLeft || 0),
          y: Math.round(parseFloat(el.style.top) || el.offsetTop || 0),
          w: Math.round(parseFloat(el.style.width) || el.offsetWidth || 0),
          h: Math.round(parseFloat(el.style.height) || el.offsetHeight || 0),
          ...(extra || {}),
        };
      }

      function shrinkTextEl(el) {
        if (el.getAttribute('data-pptx-shrinkable') === 'false') return false;
        const cs = getComputedStyle(el);
        const curSize = parseFloat(cs.fontSize);
        if (!Number.isFinite(curSize) || curSize <= 10.5) return false;
        const nextSize = Math.max(10.5, Number((curSize * 0.9).toFixed(2)));
        if (nextSize >= curSize) return false;
        el.style.fontSize = nextSize + 'px';
        const prevScale = Number(el.getAttribute('data-sc-font-scale') || '1');
        el.setAttribute('data-sc-font-scale', String(Number((prevScale * (nextSize / curSize)).toFixed(4))));
        const curLh = parseFloat(cs.lineHeight);
        if (Number.isFinite(curLh) && curSize > 0) {
          const ratio = curLh / curSize;
          if (ratio > 1.25) {
            el.style.lineHeight = String(Math.max(1.22, Number((ratio * 0.96).toFixed(2))));
          }
        }
        return true;
      }

      if (isFreeform && repairFreeform) {
        const ffAll = Array.from(document.querySelectorAll('[data-pptx-freeform-el="true"]'));
        const ffTexts = ffAll.filter((el) => el.getAttribute('data-pptx-type') === 'text');
        const ffShapes = ffAll.filter((sh) => {
          if (sh.getAttribute('data-pptx-type') !== 'shape') return false;
          const id = sh.getAttribute('data-pptx-el-id') || '';
          const x = parseFloat(sh.style.left) || sh.offsetLeft || 0;
          const w = parseFloat(sh.style.width) || sh.offsetWidth || 0;
          const h = parseFloat(sh.style.height) || sh.offsetHeight || 0;
          const isFullWidthStageBand = x <= 16 && x + w >= 1264 && (h >= 500 || h <= 260);
          if (id.startsWith('scrim_') || id.startsWith('bg_ambient') || id.startsWith('bp_band_') || isFullWidthStageBand || (w >= 1120 && h >= 500)) return false;
          return w >= 120 && h >= 28;
        });
        const ffAllContainerShapes = ffAll.filter((sh) => {
          if (sh.getAttribute('data-pptx-type') !== 'shape') return false;
          const id = sh.getAttribute('data-pptx-el-id') || '';
          const x = parseFloat(sh.style.left) || sh.offsetLeft || 0;
          const w = parseFloat(sh.style.width) || sh.offsetWidth || 0;
          const h = parseFloat(sh.style.height) || sh.offsetHeight || 0;
          const isFullWidthStageBand = x <= 16 && x + w >= 1264 && (h >= 500 || h <= 260);
          if (id.startsWith('scrim_') || id.startsWith('bg_ambient') || id.startsWith('bp_band_') || isFullWidthStageBand || (w >= 1120 && h >= 500)) return false;
          return w >= 28 && h >= 20;
        });
        const ffStandaloneObstacles = ffAll.filter((el) => {
          const t = el.getAttribute('data-pptx-type');
          if (t === 'text' || t === 'chart' || t === 'table') return true;
          if (t === 'line') {
            const w = parseFloat(el.style.width) || el.offsetWidth || 0;
            const h = parseFloat(el.style.height) || el.offsetHeight || 0;
            return w <= 8 && h >= 40;
          }
          if (t === 'image') {
            const w = parseFloat(el.style.width) || el.offsetWidth || 0;
            const h = parseFloat(el.style.height) || el.offsetHeight || 0;
            return !(w >= 960 && h >= 380);
          }
          if (t === 'shape') {
            const id = el.getAttribute('data-pptx-el-id') || '';
            if (id.startsWith('scrim_') || id.startsWith('bg_ambient') || id.startsWith('bp_band_')) return false;
            const x = parseFloat(el.style.left) || el.offsetLeft || 0;
            const w = parseFloat(el.style.width) || el.offsetWidth || 0;
            const h = parseFloat(el.style.height) || el.offsetHeight || 0;
            const isFullWidthStageBand = x <= 16 && x + w >= 1264 && (h >= 500 || h <= 260);
            if (isFullWidthStageBand || (w >= 1120 && h >= 500)) return false;
            return w >= 28 && h >= 20;
          }
          return false;
        });
        const ffCardSet = new Set(ffShapes);
        const ffCardChildrenPool = ffAll.filter((el) => {
          if (ffCardSet.has(el)) return false;
          const t = el.getAttribute('data-pptx-type');
          if (t === 'text' || t === 'line' || t === 'image') return true;
          if (t === 'shape') {
            const id = el.getAttribute('data-pptx-el-id') || '';
            if (id.startsWith('scrim_') || id.startsWith('bg_ambient')) return false;
            const w = parseFloat(el.style.width) || el.offsetWidth || 0;
            const h = parseFloat(el.style.height) || el.offsetHeight || 0;
            return h <= 14 || w < 120 || h < 28;
          }
          return false;
        });

        function boxOf(el) {
          const x = parseFloat(el.style.left) || el.offsetLeft || 0;
          const y = parseFloat(el.style.top) || el.offsetTop || 0;
          const w = parseFloat(el.style.width) || el.offsetWidth || 0;
          const h = parseFloat(el.style.height) || el.offsetHeight || 0;
          const z = Number(el.getAttribute('data-pptx-z') || 1);
          return { x, y, w, h, z, right: x + w, bottom: y + h };
        }

        function isStackedAbove(cardEl, childEl, cb, chb) {
          if (chb.z > cb.z) return true;
          if (chb.z < cb.z) return false;
          return (cardEl.compareDocumentPosition(childEl) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        }

        function measureNeededHeight(el) {
          const cs = getComputedStyle(el);
          const padV = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
          let childrenH = 0;
          for (const child of Array.from(el.children)) {
            const cCs = getComputedStyle(child);
            const mt = parseFloat(cCs.marginTop) || 0;
            const mb = parseFloat(cCs.marginBottom) || 0;
            childrenH += child.getBoundingClientRect().height + mt + mb;
          }
          return Math.max(el.scrollHeight, Math.ceil(childrenH + padV));
        }

        function measureIntrinsicTextHeight(el) {
          const cs = getComputedStyle(el);
          const padV = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
          let childrenH = 0;
          for (const child of Array.from(el.children)) {
            const cCs = getComputedStyle(child);
            const mt = parseFloat(cCs.marginTop) || 0;
            const mb = parseFloat(cCs.marginBottom) || 0;
            childrenH += child.getBoundingClientRect().height + mt + mb;
          }
          if (childrenH > 0) return Math.ceil(childrenH + padV);
          const prevH = el.style.height;
          el.style.height = 'auto';
          const autoH = Math.ceil(el.scrollHeight);
          el.style.height = prevH;
          return autoH;
        }

        function findGroupedParentShape(el, shapePool) {
          const elId = el.getAttribute('data-pptx-el-id') || '';
          const meta = ffMetaById[elId];
          const gid = meta && meta.groupId;
          if (!gid) return null;
          const tb = boxOf(el);
          let best = null;
          let bestArea = Infinity;
          for (const sh of shapePool) {
            const shId = sh.getAttribute('data-pptx-el-id') || '';
            if (shId.startsWith('bp_frame_') || shId.startsWith('bp_offline_')) continue;
            const shMeta = ffMetaById[shId];
            if (!shMeta || shMeta.groupId !== gid) continue;
            const sb = boxOf(sh);
            if (sb.w >= 900 || sb.w < 40 || sb.h < 20) continue;
            if (!isStackedAbove(sh, el, sb, tb)) continue;
            if (tb.x < sb.x - 12) continue;
            const hOv = Math.min(tb.right, sb.right) - Math.max(tb.x, sb.x);
            const vOv = Math.min(tb.bottom, sb.bottom) - Math.max(tb.y, sb.y);
            if (hOv < Math.min(tb.w, sb.w) * 0.4 || vOv < Math.min(tb.h, sb.h) * 0.4) continue;
            if (sb.w < Math.min(tb.w * 0.5, 60)) continue;
            const area = sb.w * sb.h;
            if (area < bestArea) {
              bestArea = area;
              best = sh;
            }
          }
          return best;
        }

        function findEnclosingShape(txtEl, shapePool) {
          const tb = boxOf(txtEl);
          const cx = tb.x + tb.w / 2;
          const cy = tb.y + tb.h / 2;
          let best = null;
          let bestArea = Infinity;
          for (const sh of shapePool) {
            const sb = boxOf(sh);
            if (!isStackedAbove(sh, txtEl, sb, tb)) continue;
            const centerInside = cx >= sb.x - 4 && cx <= sb.right + 4 && cy >= sb.y - 4 && cy <= sb.bottom + 4;
            const ix1 = Math.max(tb.x, sb.x);
            const iy1 = Math.max(tb.y, sb.y);
            const ix2 = Math.min(tb.right, sb.right);
            const iy2 = Math.min(tb.bottom, sb.bottom);
            const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
            const ratio = inter / Math.max(1, tb.w * tb.h);
            if (centerInside || ratio >= 0.58) {
              const area = sb.w * sb.h;
              if (area < bestArea) {
                bestArea = area;
                best = sh;
              }
            }
          }
          return best;
        }

        function findEnclosingCard(txtEl) {
          return findEnclosingShape(txtEl, ffShapes);
        }

        function findChildrenInCard(cardEl) {
          const cb = boxOf(cardEl);
          return ffCardChildrenPool.filter((ch) => {
            const chb = boxOf(ch);
            if (!isStackedAbove(cardEl, ch, cb, chb)) return false;
            const cx = chb.x + chb.w / 2;
            const cy = chb.y + chb.h / 2;
            return cx >= cb.x - 4 && cx <= cb.right + 4 && cy >= cb.y - 4 && cy <= cb.bottom + 4;
          });
        }

        function measureTextLineMetrics(el, curSize) {
          const blocks = el.children.length > 0 ? Array.from(el.children) : [el];
          const yTol = Math.max(3, curSize * 0.25);
          let totalLines = 0;
          let maxLineW = 0;
          let hasCjkOrphan = false;
          for (const blk of blocks) {
            const walker = document.createTreeWalker(blk, NodeFilter.SHOW_TEXT);
            const lines = [];
            let tn;
            while ((tn = walker.nextNode())) {
              if (!tn.nodeValue || !tn.nodeValue.trim()) continue;
              const range = document.createRange();
              range.selectNodeContents(tn);
              for (const cr of Array.from(range.getClientRects())) {
                if (cr.width <= 0.5 || cr.height <= 0.5) continue;
                const g = lines.find((ln) => Math.abs(ln.top - cr.top) <= yTol);
                if (g) {
                  g.minX = Math.min(g.minX, cr.left);
                  g.maxX = Math.max(g.maxX, cr.right);
                  g.w = g.maxX - g.minX;
                } else {
                  lines.push({ top: cr.top, minX: cr.left, maxX: cr.right, w: cr.right - cr.left });
                }
              }
            }
            lines.sort((a, b) => a.top - b.top);
            totalLines += lines.length;
            for (const ln of lines) if (ln.w > maxLineW) maxLineW = ln.w;
            if (lines.length >= 2 && ((blk.textContent || '').match(/[\\u4e00-\\u9fff]/g) || []).length >= 4) {
              const lastW = lines[lines.length - 1].w;
              if (lastW <= curSize * 1.35 && lastW < lines[lines.length - 2].w * 0.35) hasCjkOrphan = true;
            }
          }
          return { totalLines, maxLineW, hasCjkOrphan };
        }

        function syncCardHeightWithCaps(cardEl, oldTop, oldH, newH) {
          const oldCard = boxOf(cardEl);
          cardEl.style.height = newH + 'px';
          recordMutation(cardEl);
          const cardId = cardEl.getAttribute('data-pptx-el-id') || '';
          const cardGid = (ffMetaById[cardId] && ffMetaById[cardId].groupId) || null;
          for (const cand of ffAll) {
            if (cand === cardEl || cand.getAttribute('data-pptx-type') !== 'shape') continue;
            const cid = cand.getAttribute('data-pptx-el-id') || '';
            if (cid.startsWith('scrim_') || cid.startsWith('bg_ambient') || cid.startsWith('bp_band_')) continue;
            const cb = boxOf(cand);
            if (Math.abs(cb.y - oldTop) > 4 || Math.abs(cb.h - oldH) > 4) continue;
            const flushLeft = Math.abs(cb.x - oldCard.x) <= 4;
            const flushRight = Math.abs(cb.right - oldCard.right) <= 4;
            const insideCardX = cb.x >= oldCard.x - 4 && cb.right <= oldCard.right + 4;
            const touchesOuterEdge = Math.abs(cb.right - oldCard.x) <= 4 || Math.abs(cb.x - oldCard.right) <= 4;
            const candGid = (ffMetaById[cid] && ffMetaById[cid].groupId) || null;
            const sameGroup = Boolean(cardGid && candGid && cardGid === candGid);
            const matchesGroupedCap = sameGroup && insideCardX && (flushLeft || flushRight);
            const matchesNarrowBar = cb.w <= 48 && ((insideCardX && (flushLeft || flushRight)) || touchesOuterEdge);
            if (matchesGroupedCap || matchesNarrowBar) {
              cand.style.height = newH + 'px';
              recordMutation(cand);
            }
          }
        }

        function computeInCardHorizontalBounds(boundCard, el, cardPadRight) {
          const cb = boxOf(boundCard);
          const tb = boxOf(el);
          let sibMaxRight = Infinity;
          let minLeft = cb.x + 8;
          const seen = new Set([el, boundCard]);
          const parentAncSet = new Set((enclosingAncestorsByShape.get(boundCard) || []).map((a) => a.el));
          for (const other of [...(initialChildrenByCard.get(boundCard) || []), ...ffStandaloneObstacles]) {
            if (seen.has(other) || parentAncSet.has(other)) continue;
            seen.add(other);
            const ob = boxOf(other);
            if (Math.min(cb.right, ob.right) - Math.max(cb.x, ob.x) <= 2 || Math.min(cb.bottom, ob.bottom) - Math.max(cb.y, ob.y) <= 2) continue;
            if (tb.x >= ob.x - 4 && tb.right <= ob.right + 4 && tb.y >= ob.y - 4 && tb.bottom <= ob.bottom + 4) continue;
            if (Math.min(tb.bottom, ob.bottom) - Math.max(tb.y, ob.y) <= 2) continue;
            if (ob.x >= tb.right - 4 || (ob.x > tb.x + tb.w * 0.5 && ob.right > tb.right)) {
              sibMaxRight = Math.min(sibMaxRight, ob.x - 10);
            } else if (ob.right <= tb.x + 4 || (ob.right < tb.x + tb.w * 0.5 && ob.x < tb.x)) {
              minLeft = Math.max(minLeft, ob.right + 10);
            }
          }
          let maxRight = Math.floor(Math.min(cb.right - Math.max(6, cardPadRight), sibMaxRight));
          if (cb.right >= 1272) {
            const elId = el.getAttribute('data-pptx-el-id') || '';
            const elRole = (ffMetaById[elId] && ffMetaById[elId].textRole) || '';
            const elMeta = initialTextMeta.get(el);
            const initTb = elMeta ? elMeta.box : tb;
            const peerRights = [];
            for (const other of ffTexts) {
              if (other === el) continue;
              const oMeta = initialTextMeta.get(other);
              const ob = oMeta ? oMeta.box : boxOf(other);
              if (Math.abs(ob.x - initTb.x) > 24 || Math.abs(ob.y - initTb.y) <= 24) continue;
              if (ob.right > 1260) continue;
              const oid = other.getAttribute('data-pptx-el-id') || '';
              const oRole = (ffMetaById[oid] && ffMetaById[oid].textRole) || '';
              if (elRole && oRole) {
                if (oRole !== elRole) continue;
              } else if (ob.w < initTb.w * 0.75 || ob.right < cb.x + cb.w * 0.72) {
                continue;
              }
              peerRights.push(ob.right);
            }
            const safeFullBleedCap =
              peerRights.length > 0
                ? Math.min(1252, Math.round(Math.max(...peerRights) + 8))
                : 1252;
            const effectiveFullBleedRight = Math.max(Math.round(tb.right), safeFullBleedCap);
            maxRight = Math.min(maxRight, effectiveFullBleedRight);
          }
          return { cb, tb, maxRight, sibMaxRight: Math.floor(sibMaxRight), minLeft: Math.ceil(minLeft) };
        }

        function tryBoundedInCardWiden(el, parentCard, tightContainer, curSize, tolY, mode) {
          const cs = getComputedStyle(el);
          if ((cs.writingMode || '').startsWith('vertical')) return false;
          const align = (el.style.textAlign || cs.textAlign || 'left').toLowerCase();
          if (align === 'right' || align === 'end' || align === 'center') return false;

          const boundCard = tightContainer && tightContainer !== parentCard ? tightContainer : parentCard;
          const basePadRight = boxOf(boundCard).right - boxOf(el).right <= 10 ? 8 : 10;
          const { cb, tb, maxRight, sibMaxRight, minLeft } = computeInCardHorizontalBounds(boundCard, el, basePadRight);
          const beforeNeedH = measureNeededHeight(el);
          const beforeMetrics = measureTextLineMetrics(el, curSize);
          if (mode === 'orphan' && !beforeMetrics.hasCjkOrphan) return false;

          const rightOnlyExtra = Math.max(0, maxRight - Math.round(tb.right));
          const leftInset = tb.x - cb.x;
          const maxLeftShift =
            (el.textContent || '').trim().length >= 8 && leftInset >= 16 && leftInset <= 40
              ? Math.max(0, Math.min(6, Math.floor(tb.x - Math.max(cb.x + 12, minLeft))))
              : 0;
          const tightRightExtra =
            basePadRight === 8 && cb.right < 1272
              ? Math.max(0, Math.min(2, Math.floor(Math.min(cb.right - 6, sibMaxRight)) - Math.max(Math.round(tb.right), maxRight)))
              : 0;
          const maxExtraW = rightOnlyExtra + maxLeftShift + tightRightExtra;
          if (maxExtraW < 2) return false;

          const prevW = el.style.width;
          const prevL = el.style.left;
          const applyExtra = (extraW) => {
            const useRight = Math.min(extraW, rightOnlyExtra);
            const useLeft = Math.min(Math.max(0, extraW - useRight), maxLeftShift);
            const useTight = Math.min(Math.max(0, extraW - useRight - useLeft), tightRightExtra);
            el.style.left = Math.round(tb.x - useLeft) + 'px';
            el.style.width = Math.round(tb.w + useRight + useLeft + useTight) + 'px';
          };

          applyExtra(maxExtraW);
          const atMaxNeedH = measureNeededHeight(el);
          const atMaxMetrics = measureTextLineMetrics(el, curSize);
          const targetNeedH = Math.max(tb.h + tolY, atMaxNeedH + 1);
          const checkOk = () => {
            if (mode === 'hOverflow') return el.scrollWidth <= el.clientWidth + 4;
            if (mode === 'orphan') {
              const m = measureTextLineMetrics(el, curSize);
              return m.totalLines < beforeMetrics.totalLines && !m.hasCjkOrphan;
            }
            return (
              measureNeededHeight(el) <= targetNeedH &&
              (atMaxMetrics.totalLines < beforeMetrics.totalLines
                ? measureTextLineMetrics(el, curSize).totalLines <= atMaxMetrics.totalLines
                : true)
            );
          };
          const improved =
            mode === 'hOverflow'
              ? el.scrollWidth <= el.clientWidth + 4
              : mode === 'orphan'
                ? atMaxMetrics.totalLines < beforeMetrics.totalLines && !atMaxMetrics.hasCjkOrphan
                : atMaxNeedH < beforeNeedH - 3 || atMaxMetrics.totalLines < beforeMetrics.totalLines;
          if (!improved) {
            el.style.width = prevW;
            el.style.left = prevL;
            return false;
          }

          let lo = 1;
          let hi = maxExtraW;
          while (lo < hi) {
            const mid = Math.floor((lo + hi) * 0.5);
            applyExtra(mid);
            if (checkOk()) hi = mid;
            else lo = mid + 1;
          }
          const safetyBuf = lo > rightOnlyExtra ? 2 : Math.min(10, Math.max(4, Math.round(curSize * 0.25)));
          const safeCap = lo <= rightOnlyExtra + maxLeftShift ? rightOnlyExtra + maxLeftShift : maxExtraW;
          applyExtra(Math.min(safeCap, lo + safetyBuf));
          recordMutation(el);
          boxNudgeCount++;
          fixedCount++;
          return true;
        }

        function shrinkFreeformText(el, factor) {
          const cs = getComputedStyle(el);
          const curSize = parseFloat(el.style.fontSize) || parseFloat(cs.fontSize) || 14;
          const runSpans = Array.from(el.querySelectorAll('span[data-pptx-run-idx]'));
          const allSpans = runSpans.length > 0 ? runSpans : Array.from(el.querySelectorAll('span'));
          const paraDivs = Array.from(el.querySelectorAll('div[data-pptx-para-idx]'));

          let anyMutated = false;
          let outerShrunk = false;
          let spanMinRatio = 1;
          let nextOuterSize = curSize;
          if (Number.isFinite(curSize) && curSize > 10.5) {
            const candidate = Math.max(10.5, Number((curSize * factor).toFixed(2)));
            if (candidate < curSize - 0.05) {
              nextOuterSize = candidate;
              el.style.fontSize = nextOuterSize + 'px';
              const prevScale = Number(el.getAttribute('data-sc-font-scale') || '1');
              el.setAttribute('data-sc-font-scale', String(Number((prevScale * (nextOuterSize / curSize)).toFixed(4))));
              outerShrunk = true;
              anyMutated = true;
            }
          }

          // Scale EVERY inline rich-text run span independently even if outer el.style.fontSize already reached 10.5px!
          const runFontSizes = {};
          for (const sp of allSpans) {
            const spFs = parseFloat(sp.style.fontSize) || parseFloat(getComputedStyle(sp).fontSize);
            if (Number.isFinite(spFs) && spFs > 10.5) {
              const nextSp = Math.max(10.5, Number((spFs * factor).toFixed(2)));
              if (nextSp < spFs - 0.05) {
                sp.style.fontSize = nextSp + 'px';
                spanMinRatio = Math.min(spanMinRatio, nextSp / spFs);
                anyMutated = true;
              }
            }
            const rKey = sp.getAttribute('data-pptx-run-idx');
            const finalSp = parseFloat(sp.style.fontSize);
            if (rKey && Number.isFinite(finalSp)) {
              runFontSizes[rKey] = Number(finalSp.toFixed(1));
            }
          }
          if (!outerShrunk && spanMinRatio < 0.995) {
            const prevScale = Number(el.getAttribute('data-sc-font-scale') || '1');
            el.setAttribute('data-sc-font-scale', String(Number((prevScale * spanMinRatio).toFixed(4))));
          }

          // Tighten outer line-height AND each inner rich-text paragraph's inline line-height
          let nextLhRatio = undefined;
          const rawLh = parseFloat(el.style.lineHeight);
          if (Number.isFinite(rawLh) && rawLh > 1.16) {
            nextLhRatio = Math.max(1.14, Number((rawLh * 0.95).toFixed(2)));
            if (nextLhRatio < rawLh - 0.005) {
              el.style.lineHeight = String(nextLhRatio);
              anyMutated = true;
            }
          }

          const paraLineHeights = {};
          for (const pd of paraDivs) {
            const pIdx = pd.getAttribute('data-pptx-para-idx');
            const pLh = parseFloat(pd.style.lineHeight);
            if (Number.isFinite(pLh) && pLh > 1.15) {
              const nextPLh = Math.max(1.14, Number((pLh * 0.95).toFixed(2)));
              if (nextPLh < pLh - 0.005) {
                pd.style.lineHeight = String(nextPLh);
                anyMutated = true;
              }
            }
            const pMb = parseFloat(pd.style.marginBottom);
            if (Number.isFinite(pMb) && pMb > 1) {
              pd.style.marginBottom = Math.max(0, Math.floor(pMb - 1)) + 'px';
              anyMutated = true;
            }
            const finalPLh = parseFloat(pd.style.lineHeight);
            if (pIdx !== null && Number.isFinite(finalPLh)) {
              paraLineHeights[pIdx] = Number(finalPLh.toFixed(2));
            }
          }

          if (!anyMutated) return false;

          const extra = {
            fontSizePx: Number(nextOuterSize.toFixed(1)),
            fontScaleFactor: Number(el.getAttribute('data-sc-font-scale') || '1'),
            ...(nextLhRatio !== undefined ? { lineHeightRatio: nextLhRatio } : {}),
            ...(Object.keys(runFontSizes).length > 0 ? { runFontSizes } : {}),
            ...(Object.keys(paraLineHeights).length > 0 ? { paraLineHeights } : {}),
          };
          recordMutation(el, extra);
          return true;
        }

        function getRunSpansAndSizes(el) {
          const r = Array.from(el.querySelectorAll('span[data-pptx-run-idx]'));
          const spans = r.length > 0 ? r : Array.from(el.querySelectorAll('span'));
          const sizes = spans
            .map((sp) => parseFloat(sp.style.fontSize) || parseFloat(getComputedStyle(sp).fontSize))
            .filter((v) => Number.isFinite(v));
          return { spans, sizes };
        }

        function syncFreeformTextFontSize(el, targetSize, targetLhRatio, allowGrow) {
          const cs = getComputedStyle(el);
          const curSize = parseFloat(el.style.fontSize) || parseFloat(cs.fontSize) || 14;
          if (!Number.isFinite(curSize) || !Number.isFinite(targetSize)) return false;
          const nextOuterSize = Math.max(10.5, Number(targetSize.toFixed(1)));
          const { spans: allSpans, sizes: spanSizes } = getRunSpansAndSizes(el);
          const isUniformRuns =
            spanSizes.length <= 1 ||
            (Math.max(...spanSizes) - Math.min(...spanSizes) <= 2 &&
              Math.max(...spanSizes) <= curSize + 2 &&
              Math.min(...spanSizes) >= curSize - 2);
          const hasStrandedRun = isUniformRuns && spanSizes.some((s) => Math.abs(s - nextOuterSize) >= 0.2);
          const ratio = nextOuterSize / Math.max(1, curSize);
          if (!hasStrandedRun && ((!allowGrow && targetSize >= curSize - 0.1) || (allowGrow && Math.abs(targetSize - curSize) < 0.1) || Math.abs(ratio - 1) < 0.005)) {
            return false;
          }
          el.style.fontSize = nextOuterSize + 'px';
          const prevScale = Number(el.getAttribute('data-sc-font-scale') || '1');
          el.setAttribute('data-sc-font-scale', String(Number((prevScale * ratio).toFixed(4))));

          const runFontSizes = {};
          for (const sp of allSpans) {
            const spFs = parseFloat(sp.style.fontSize) || parseFloat(getComputedStyle(sp).fontSize);
            if (Number.isFinite(spFs) && (spFs > 10.5 || (allowGrow && ratio >= 1 && spFs >= 10.5))) {
              sp.style.fontSize = (isUniformRuns ? nextOuterSize : Math.max(10.5, Number((spFs * ratio).toFixed(1)))) + 'px';
            }
            const rKey = sp.getAttribute('data-pptx-run-idx');
            const finalSp = parseFloat(sp.style.fontSize);
            if (rKey && Number.isFinite(finalSp)) runFontSizes[rKey] = Number(finalSp.toFixed(1));
          }

          let nextLhRatio = undefined;
          const rawLh = parseFloat(el.style.lineHeight);
          if (Number.isFinite(targetLhRatio) && Number.isFinite(rawLh) && targetLhRatio < rawLh - 0.005) {
            nextLhRatio = Math.max(1.14, Number(targetLhRatio.toFixed(2)));
            el.style.lineHeight = String(nextLhRatio);
          }

          const paraDivs = Array.from(el.querySelectorAll('div[data-pptx-para-idx]'));
          const paraLineHeights = {};
          for (const pd of paraDivs) {
            const pIdx = pd.getAttribute('data-pptx-para-idx');
            const pLh = parseFloat(pd.style.lineHeight);
            if (Number.isFinite(targetLhRatio) && Number.isFinite(pLh) && targetLhRatio < pLh - 0.005) {
              const nextPLh = Math.max(1.14, Number(targetLhRatio.toFixed(2)));
              pd.style.lineHeight = String(nextPLh);
            }
            const finalPLh = parseFloat(pd.style.lineHeight);
            if (pIdx !== null && Number.isFinite(finalPLh)) {
              paraLineHeights[pIdx] = Number(finalPLh.toFixed(2));
            }
          }

          const extra = {
            fontSizePx: nextOuterSize,
            fontScaleFactor: Number(el.getAttribute('data-sc-font-scale') || '1'),
            ...(nextLhRatio !== undefined ? { lineHeightRatio: nextLhRatio } : {}),
            ...(Object.keys(runFontSizes).length > 0 ? { runFontSizes } : {}),
            ...(Object.keys(paraLineHeights).length > 0 ? { paraLineHeights } : {}),
          };
          recordMutation(el, extra);
          return true;
        }

        function stepDownFreeformTextBy1Px(el) {
          const cs = getComputedStyle(el);
          const curSize = parseFloat(el.style.fontSize) || parseFloat(cs.fontSize) || 14;
          const runSpans = Array.from(el.querySelectorAll('span[data-pptx-run-idx]'));
          const allSpans = runSpans.length > 0 ? runSpans : Array.from(el.querySelectorAll('span'));

          let anyMutated = false;
          let outerShrunk = false;
          let nextOuterSize = curSize;
          let ratio = 1;
          if (Number.isFinite(curSize) && curSize > 10.5) {
            const candidate = Math.max(10.5, Number((curSize - 1).toFixed(1)));
            if (candidate < curSize - 0.05) {
              ratio = candidate / curSize;
              nextOuterSize = candidate;
              el.style.fontSize = nextOuterSize + 'px';
              const prevScale = Number(el.getAttribute('data-sc-font-scale') || '1');
              el.setAttribute('data-sc-font-scale', String(Number((prevScale * ratio).toFixed(4))));
              outerShrunk = true;
              anyMutated = true;
            }
          }
          if (!outerShrunk && allSpans.length > 0) {
            let maxSpanFs = 0;
            for (const sp of allSpans) {
              const spFs = parseFloat(sp.style.fontSize) || parseFloat(getComputedStyle(sp).fontSize);
              if (Number.isFinite(spFs) && spFs > maxSpanFs) maxSpanFs = spFs;
            }
            if (maxSpanFs > 10.5) {
              ratio = Math.max(10.5, Number((maxSpanFs - 1).toFixed(1))) / maxSpanFs;
            }
          }

          const runFontSizes = {};
          let spanMinRatio = 1;
          if (ratio < 0.999) {
            for (const sp of allSpans) {
              const spFs = parseFloat(sp.style.fontSize) || parseFloat(getComputedStyle(sp).fontSize);
              if (Number.isFinite(spFs) && spFs > 10.5) {
                const nextSp = Math.max(10.5, Number((spFs * ratio).toFixed(1)));
                if (nextSp < spFs - 0.05) {
                  sp.style.fontSize = nextSp + 'px';
                  spanMinRatio = Math.min(spanMinRatio, nextSp / spFs);
                  anyMutated = true;
                }
              }
              const rKey = sp.getAttribute('data-pptx-run-idx');
              const finalSp = parseFloat(sp.style.fontSize);
              if (rKey && Number.isFinite(finalSp)) {
                runFontSizes[rKey] = Number(finalSp.toFixed(1));
              }
            }
          }
          if (!outerShrunk && spanMinRatio < 0.995) {
            const prevScale = Number(el.getAttribute('data-sc-font-scale') || '1');
            el.setAttribute('data-sc-font-scale', String(Number((prevScale * spanMinRatio).toFixed(4))));
          }
          if (!anyMutated) return false;

          const extra = {
            fontSizePx: Number(nextOuterSize.toFixed(1)),
            fontScaleFactor: Number(el.getAttribute('data-sc-font-scale') || '1'),
            ...(Object.keys(runFontSizes).length > 0 ? { runFontSizes } : {}),
          };
          recordMutation(el, extra);
          return true;
        }

        // Snapshot initial text geometry & font sizes before overflow repair passes
        const initialTextMeta = new Map();
        for (const el of ffTexts) {
          const cs = getComputedStyle(el);
          const fs = parseFloat(el.style.fontSize) || parseFloat(cs.fontSize) || 14;
          initialTextMeta.set(el, { box: boxOf(el), fontSize: fs });
        }

        // Lock initial card->children ownership ONCE so expanding a card can NEVER swallow a lower bar/text on pass 2!
        // Prioritize explicit groupId parent shape ownership before spatial containment fallback.
        const initialOwnerByChild = new Map();
        const initialChildrenByCard = new Map();
        for (const sh of ffShapes) initialChildrenByCard.set(sh, []);
        for (const ch of ffCardChildrenPool) {
          const owner = findGroupedParentShape(ch, ffShapes) || findEnclosingCard(ch);
          initialOwnerByChild.set(ch, owner);
          if (owner) {
            initialChildrenByCard.get(owner).push(ch);
          }
        }
        const initialTightContainerByText = new Map();
        for (const el of ffTexts) {
          initialTightContainerByText.set(
            el,
            findGroupedParentShape(el, ffAllContainerShapes) || findEnclosingShape(el, ffAllContainerShapes),
          );
        }

        // Lock initial strictly-enclosing outer ancestor cards (innermost -> outermost) and their bottom inset margins
        // so expanding a nested inner card/border (e.g. hollow inset border c_bio_inset) propagates cleanly upward
        // to every enclosing outer ancestor card (e.g. c_bio_card) and never pokes out below it!
        const initialShapeBox = new Map();
        const enclosingAncestorsByShape = new Map();
        const enclosedDescendantsByShape = new Map();
        for (const sh of ffShapes) {
          initialShapeBox.set(sh, boxOf(sh));
          enclosedDescendantsByShape.set(sh, new Set());
        }
        for (const inner of ffShapes) {
          const ib = initialShapeBox.get(inner);
          const ancestors = [];
          for (const outer of ffShapes) {
            if (outer === inner) continue;
            const outerId = outer.getAttribute('data-pptx-el-id') || '';
            if (outerId.startsWith('bp_frame_') || outerId.startsWith('bp_offline_')) continue;
            if (outer.getAttribute('data-pptx-shape-kind') === 'ellipse') continue;
            const ob = initialShapeBox.get(outer);
            if (!isStackedAbove(outer, inner, ob, ib)) continue;
            const strictlyLarger = ob.w * ob.h > ib.w * ib.h + 1 && (ob.w > ib.w || ob.h > ib.h);
            const encloses =
              ib.x >= ob.x - 4 &&
              ib.right <= ob.right + 4 &&
              ib.y >= ob.y - 4 &&
              ib.bottom <= ob.bottom + 4;
            if (strictlyLarger && encloses) {
              ancestors.push({
                el: outer,
                origBottomInset: Math.max(0, Math.round(ob.bottom - ib.bottom)),
              });
              enclosedDescendantsByShape.get(outer).add(inner);
            }
          }
          ancestors.sort((a, b) => {
            const ab = initialShapeBox.get(a.el);
            const bb = initialShapeBox.get(b.el);
            return ab.w * ab.h - bb.w * bb.h;
          });
          enclosingAncestorsByShape.set(inner, ancestors);
        }

        function hasEqualWidthHorizontalPeer(cardEl) {
          const cb = initialShapeBox.get(cardEl) || boxOf(cardEl);
          const ancSet = new Set((enclosingAncestorsByShape.get(cardEl) || []).map((a) => a.el));
          const descSet = enclosedDescendantsByShape.get(cardEl) || new Set();
          for (const other of ffShapes) {
            if (other === cardEl || ancSet.has(other) || descSet.has(other)) continue;
            const ob = initialShapeBox.get(other) || boxOf(other);
            if (Math.abs(cb.y - ob.y) > 10 || Math.abs(cb.h - ob.h) > 12 || Math.abs(cb.w - ob.w) > 12) continue;
            const hOv = Math.min(cb.right, ob.right) - Math.max(cb.x, ob.x);
            if (hOv > 8) continue;
            const gapX = cb.x <= ob.x ? ob.x - cb.right : cb.x - ob.right;
            if (gapX >= 4 && gapX <= 180) return true;
          }
          return false;
        }

        function computeMaxCleanCardRight(cardEl) {
          const cb = boxOf(cardEl);
          const cardId = cardEl.getAttribute('data-pptx-el-id') || '';
          const cardGid = (ffMetaById[cardId] && ffMetaById[cardId].groupId) || null;
          const childSet = new Set(initialChildrenByCard.get(cardEl) || []);
          const ancList = enclosingAncestorsByShape.get(cardEl) || [];
          const ancSet = new Set(ancList.map((a) => a.el));
          const descSet = enclosedDescendantsByShape.get(cardEl) || new Set();
          let maxRight = 1264;
          for (const ancInfo of ancList) {
            const ab = boxOf(ancInfo.el);
            maxRight = Math.min(maxRight, Math.floor(ab.right - 8));
          }
          for (const other of [...ffAllContainerShapes, ...ffStandaloneObstacles]) {
            if (other === cardEl || childSet.has(other) || ancSet.has(other) || descSet.has(other)) continue;
            const oid = other.getAttribute('data-pptx-el-id') || '';
            if (cardGid && ffMetaById[oid] && ffMetaById[oid].groupId === cardGid) continue;
            const ob = boxOf(other);
            const enclosesCard =
              cb.x >= ob.x - 4 && cb.right <= ob.right + 4 && cb.y >= ob.y - 4 && cb.bottom <= ob.bottom + 4;
            if (enclosesCard) continue;
            const vOv = Math.min(cb.bottom, ob.bottom) - Math.max(cb.y, ob.y);
            if (vOv > 6 && ob.x >= cb.right - 4) {
              maxRight = Math.min(maxRight, Math.floor(ob.x - 10));
            }
          }
          return maxRight;
        }

        // Pre-loop Parent-Pill/Card Containment Guard (AGENTS.md §5):
        // Detect any grouped or card-enclosed text that ALREADY extends past parentCard.right - 4.
        // First check if glyphs already fit when clamped; else expand solo parentCard into free sibling gap
        // (leaving >= 10px before next sibling, <= 1264, preserving symmetric peer card rows);
        // if capped by a sibling pill/card, clamp text.w inside parentCard (right - 8) and step down fontSizePx 1px at a time!
        for (const el of ffTexts) {
          const cs = getComputedStyle(el);
          if ((cs.writingMode || '').startsWith('vertical')) continue;
          let tb = boxOf(el);
          const groupedParent = findGroupedParentShape(el, ffAllContainerShapes);
          let parentCont = groupedParent;
          if (!parentCont) {
            const spatialParent = initialTightContainerByText.get(el) || initialOwnerByChild.get(el) || null;
            if (spatialParent) {
              const sb = boxOf(spatialParent);
              const cx = tb.x + tb.w * 0.5;
              const cy = tb.y + tb.h * 0.5;
              const centerIn = cx >= sb.x - 4 && cx <= sb.right + 4 && cy >= sb.y - 4 && cy <= sb.bottom + 4;
              if (centerIn && sb.w < 900 && sb.w >= 100 && sb.w >= tb.w * 0.6 && tb.x >= sb.x - 8) {
                parentCont = spatialParent;
              }
            }
          }
          if (!parentCont) continue;
          const pId = parentCont.getAttribute('data-pptx-el-id') || '';
          if (
            pId.startsWith('bp_frame_') ||
            pId.startsWith('bp_offline_') ||
            parentCont.getAttribute('data-pptx-shape-kind') === 'ellipse'
          ) {
            continue;
          }
          let cb = boxOf(parentCont);
          if (cb.w >= 900 || tb.right <= cb.right - 4) continue;

          const curSize = parseFloat(el.style.fontSize) || parseFloat(cs.fontSize) || 14;
          const beforeMetrics = measureTextLineMetrics(el, curSize);
          const targetLines = Math.max(1, beforeMetrics.totalLines);
          if (tb.x < cb.x + 2) {
            el.style.left = Math.ceil(cb.x + 6) + 'px';
            tb = boxOf(el);
          }

          const fitsStrictlyInCard = () => {
            const fsNow = parseFloat(el.style.fontSize) || parseFloat(getComputedStyle(el).fontSize) || 14;
            const tolNow = Math.min(4, Math.max(3, Math.round(fsNow * 0.10)));
            const hNow = parseFloat(el.style.height) || el.clientHeight || tb.h;
            return (
              el.scrollWidth <= el.clientWidth + 2 &&
              measureNeededHeight(el) <= hNow + tolNow &&
              measureTextLineMetrics(el, fsNow).totalLines <= targetLines
            );
          };

          let clampedW = Math.max(24, Math.floor(cb.right - tb.x - 8));
          el.style.width = clampedW + 'px';
          if (fitsStrictlyInCard()) {
            recordMutation(el);
            boxNudgeCount++;
            fixedCount++;
            continue;
          }

          // Text genuinely exceeds parentCont inner width at current fontSizePx:
          // Expand solo non-peer parentCont into free rightward gap (leaving >= 10px before next sibling, <= 1264)
          if (!hasEqualWidthHorizontalPeer(parentCont)) {
            const neededW = Math.ceil(Math.max(beforeMetrics.maxLineW + 10, clampedW + 4));
            const neededCardRight = Math.ceil(tb.x + neededW + 8);
            const maxCardRight = computeMaxCleanCardRight(parentCont);
            if (maxCardRight > cb.right + 4) {
              const newCardRight = Math.min(maxCardRight, neededCardRight);
              parentCont.style.width = Math.round(newCardRight - cb.x) + 'px';
              recordMutation(parentCont);
              parentCardsExpanded++;
              cb = boxOf(parentCont);
              clampedW = Math.max(24, Math.floor(cb.right - tb.x - 8));
              el.style.width = clampedW + 'px';
            }
          }

          recordMutation(el);
          boxNudgeCount++;
          fixedCount++;

          // If still wrapping/overflowing inside clamped parentCard width, step fontSizePx down 1px at a time via Chromium!
          for (let step = 0; step < 24 && !fitsStrictlyInCard(); step++) {
            if (!stepDownFreeformTextBy1Px(el)) break;
            fixedCount++;
          }
        }

        for (let pass = 0; pass < 14; pass++) {
          let changedInPass = false;
          ffTexts.sort((a, b) => boxOf(a).y - boxOf(b).y);

          for (const el of ffTexts) {
            let tb = boxOf(el);
            const curSize = parseFloat(el.style.fontSize) || parseFloat(getComputedStyle(el).fontSize) || 14;
            const baseTolY = Math.min(4, Math.max(3, Math.round(curSize * 0.10)));
            let needH = measureNeededHeight(el);
            const intrinsicH = measureIntrinsicTextHeight(el);
            const plainTxt = (el.textContent || '').trim();
            const parentCard = initialOwnerByChild.get(el) || null;
            const tightContainer = initialTightContainerByText.get(el) || parentCard;

            // Single-line kicker / pill protection: detect genuine intrinsic 2-line wrap using
            // measureIntrinsicTextHeight (NOT scrollHeight, which equals fixed pill height on 1 line!).
            const isShortSingleLabel =
              plainTxt.length >= 2 &&
              plainTxt.length <= 14 &&
              !plainTxt.includes(String.fromCharCode(10)) &&
              tb.w < 240 &&
              intrinsicH > curSize * 1.65;

            // Category C4: Tighten vertical overflow tolerance to <= 2px when parent card has clean
            // internal headroom for vertical growth (e.g. scrollH=116 > clientH=112 -> +4..5px growth),
            // eliminating residual 3-4px DOM clips WITHOUT shrinking font size!
            let tolY = baseTolY;
            if (parentCard && needH > tb.h + 2 && needH <= tb.h + baseTolY) {
              const cb = boxOf(parentCard);
              const isSingleLineBadgeOrHeading =
                isShortSingleLabel ||
                cb.h <= 56 ||
                (plainTxt.length <= 16 && !plainTxt.includes(String.fromCharCode(10)) && curSize >= 24);
              if (!isSingleLineBadgeOrHeading) {
                const cardChildren = initialChildrenByCard.get(parentCard) || [];
                let tightInternalMaxBottom = cb.bottom - 4;
                for (const sib of cardChildren) {
                  if (sib === el) continue;
                  const ob = boxOf(sib);
                  if (ob.y < tb.y + Math.max(6, tb.h - 8)) continue;
                  const hOv = Math.min(tb.right, ob.right) - Math.max(tb.x, ob.x);
                  const isCardWideDivider = ob.h <= 14 && ob.w >= cb.w * 0.65;
                  if (hOv > 4 || isCardWideDivider) {
                    tightInternalMaxBottom = Math.min(tightInternalMaxBottom, ob.y - 4);
                  }
                }
                const tightAvailH = Math.floor(tightInternalMaxBottom - tb.y);
                const minNeededH = Math.ceil(needH);
                if (tightAvailH >= minNeededH) {
                  tolY = 2;
                  const targetTightH = Math.min(tightAvailH, minNeededH + 1);
                  if (targetTightH > tb.h) {
                    el.style.height = targetTightH + 'px';
                    recordMutation(el);
                    boxNudgeCount++;
                    fixedCount++;
                    changedInPass = true;
                    continue;
                  }
                }
              }
            } else if (!parentCard && !isShortSingleLabel && needH > tb.h + 2 && needH <= tb.h + baseTolY) {
              // Unobstructed standalone heading/title tight-overflow repair: expand downward/upward
              // into open headroom (zero font shrink!) to eliminate 3-10px residual DOM clips.
              const minNeededH = Math.ceil(needH);
              const extraNeeded = Math.max(1, minNeededH + 1 - Math.round(tb.h));
              let maxBottom = safeBottom;
              let minTop = safeTop;
              for (const other of ffStandaloneObstacles) {
                if (other === el) continue;
                const ob = boxOf(other);
                const hOv = Math.min(tb.right, ob.right) - Math.max(tb.x, ob.x);
                if (hOv <= 4) continue;
                const gapBelow = ob.y - tb.bottom;
                if (gapBelow >= -2) {
                  const keepGap = Math.max(2, Math.min(6, gapBelow));
                  maxBottom = Math.min(maxBottom, ob.y - keepGap);
                }
                const gapAbove = tb.y - ob.bottom;
                if (gapAbove >= -2) {
                  const keepGap = Math.max(2, Math.min(6, gapAbove));
                  minTop = Math.max(minTop, ob.bottom + keepGap);
                }
              }
              const downRoom = Math.max(0, Math.floor(maxBottom - tb.bottom));
              const upRoom = Math.max(0, Math.floor(tb.y - minTop));
              if (downRoom + upRoom >= extraNeeded) {
                const useDown = Math.min(extraNeeded, downRoom);
                const useUp = extraNeeded - useDown;
                if (useUp > 0) {
                  el.style.top = Math.round(tb.y - useUp) + 'px';
                }
                el.style.height = Math.round(tb.h + extraNeeded) + 'px';
                recordMutation(el);
                boxNudgeCount++;
                fixedCount++;
                changedInPass = true;
                continue;
              }
            }

            const vOverflow = needH > tb.h + tolY;
            const hOverflow = el.scrollWidth > el.clientWidth + 6;
            const hasGenuineShortWrap =
              isShortSingleLabel &&
              (vOverflow ||
                hOverflow ||
                (tightContainer && boxOf(tightContainer).h <= 46 && intrinsicH > curSize * 1.65));
            if (hasGenuineShortWrap) {
              let maxRight = 1230;
              for (const other of [...ffTexts, ...ffAllContainerShapes]) {
                if (other === el || other === parentCard || other === tightContainer) continue;
                const ob = boxOf(other);
                const enclosesEl =
                  tb.x >= ob.x - 4 && tb.right <= ob.right + 4 && tb.y >= ob.y - 4 && tb.bottom <= ob.bottom + 4;
                if (enclosesEl) continue;
                const vOv = Math.min(tb.bottom, ob.bottom) - Math.max(tb.y, ob.y);
                if (vOv > 6 && ob.x >= tb.right - 4) {
                  maxRight = Math.min(maxRight, ob.x - 10);
                }
              }
              // Clamp widened width cleanly inside enclosing pill cap / parentCard bounds (>= 6px pad) so compact pill text NEVER escapes!
              let expandSoloPillTarget = null;
              if (tightContainer) {
                const tcBox = boxOf(tightContainer);
                const tcPad = tightContainer === parentCard && tcBox.h > 64 ? 8 : 6;
                let tcLimit = tcBox.right - tcPad;
                if (
                  tcBox.w < 900 &&
                  !hasEqualWidthHorizontalPeer(tightContainer) &&
                  tb.x + tb.w + curSize * 2.2 > tcLimit
                ) {
                  const maxCleanRight = computeMaxCleanCardRight(tightContainer);
                  if (maxCleanRight > tcBox.right + 4) {
                    tcLimit = maxCleanRight - tcPad;
                    expandSoloPillTarget = { container: tightContainer, pad: tcPad, origRight: tcBox.right, origX: tcBox.x };
                  }
                }
                maxRight = Math.min(maxRight, tcLimit);
              }
              if (parentCard && parentCard !== tightContainer) {
                maxRight = Math.min(maxRight, boxOf(parentCard).right - 8);
              }
              const availW = Math.floor(maxRight - tb.x);
              const desiredW = Math.min(availW, Math.round(tb.w + curSize * 2.2));
              if (desiredW >= tb.w + 8) {
                el.style.width = desiredW + 'px';
                if (expandSoloPillTarget && tb.x + desiredW + expandSoloPillTarget.pad > expandSoloPillTarget.origRight) {
                  const nextCardW = Math.round(tb.x + desiredW + expandSoloPillTarget.pad - expandSoloPillTarget.origX);
                  expandSoloPillTarget.container.style.width = nextCardW + 'px';
                  recordMutation(expandSoloPillTarget.container);
                  parentCardsExpanded++;
                }
                recordMutation(el);
                boxNudgeCount++;
                fixedCount++;
                changedInPass = true;
                needH = measureNeededHeight(el);
                if (needH <= tb.h + tolY && measureIntrinsicTextHeight(el) <= curSize * 1.65) continue;
              } else if (curSize > 12 && shrinkFreeformText(el, 0.9)) {
                // Blocked on the right by a sibling or container boundary -> gently shrink font size so short kicker/tag stays on 1 clean line!
                fixedCount++;
                changedInPass = true;
                needH = measureNeededHeight(el);
                if (needH <= tb.h + tolY && measureIntrinsicTextHeight(el) <= curSize * 1.65) continue;
              }
            }

            if (vOverflow) {
              let extraNeeded = Math.ceil(needH - tb.h + 4);

              if (parentCard) {
                // Bounded in-card horizontal widen-before-shrink: use unused card width (strictly respecting
                // same-row card siblings & cardRight - 8/10) BEFORE expanding parentCard or shrinking fontSizePx!
                if (tryBoundedInCardWiden(el, parentCard, tightContainer, curSize, tolY, 'overflow')) {
                  tb = boxOf(el);
                  needH = measureNeededHeight(el);
                  changedInPass = true;
                  if (needH <= tb.h + tolY) continue;
                  extraNeeded = Math.ceil(needH - tb.h + 4);
                }
                const cb = boxOf(parentCard);
                // Use locked initial children so lower unrelated bars/text are NEVER swallowed!
                const cardChildren = initialChildrenByCard.get(parentCard) || [];
                const cardChildSet = new Set(cardChildren);
                const belowChildren = cardChildren
                  .filter((o) => {
                    if (o === el) return false;
                    const ob = boxOf(o);
                    if (ob.y < tb.y + tb.h - 10) return false;
                    const hOv = Math.min(tb.right, ob.right) - Math.max(tb.x, ob.x);
                    const sameColumn = hOv > Math.min(tb.w, ob.w) * 0.2;
                    const isCardWideDivider = ob.h <= 14 && ob.w >= cb.w * 0.65;
                    return sameColumn || isCardWideDivider;
                  })
                  .sort((a, b) => boxOf(a).y - boxOf(b).y);

                // Find closest barrier strictly below parentCard AND below any strictly enclosing outer ancestor cards
                const parentAncestors = enclosingAncestorsByShape.get(parentCard) || [];
                const parentAncestorSet = new Set(parentAncestors.map((a) => a.el));
                const parentDescSet = enclosedDescendantsByShape.get(parentCard) || new Set();
                let cardMaxBottom = safeBottom;
                for (const otherCard of ffShapes) {
                  if (
                    otherCard === parentCard ||
                    parentAncestorSet.has(otherCard) ||
                    parentDescSet.has(otherCard)
                  ) {
                    continue;
                  }
                  const ob = boxOf(otherCard);
                  const hOv = Math.min(cb.right, ob.right) - Math.max(cb.x, ob.x);
                  if (hOv > Math.min(cb.w, ob.w) * 0.2 && ob.y >= cb.bottom - 8) {
                    cardMaxBottom = Math.min(cardMaxBottom, ob.y - 10);
                  }
                }
                for (const otherTxt of ffTexts) {
                  if (otherTxt === el || cardChildSet.has(otherTxt)) continue;
                  const ob = boxOf(otherTxt);
                  const hOv = Math.min(cb.right, ob.right) - Math.max(cb.x, ob.x);
                  if (hOv > Math.min(cb.w, ob.w) * 0.2 && ob.y >= cb.bottom - 8) {
                    cardMaxBottom = Math.min(cardMaxBottom, ob.y - 10);
                  }
                }
                for (const ancInfo of parentAncestors) {
                  const anc = ancInfo.el;
                  const ab = boxOf(anc);
                  const ancDescSet = enclosedDescendantsByShape.get(anc) || new Set();
                  const ancChildSet = new Set(initialChildrenByCard.get(anc) || []);
                  let ancMaxBottom = safeBottom;
                  for (const otherCard of ffShapes) {
                    if (
                      otherCard === anc ||
                      otherCard === parentCard ||
                      parentAncestorSet.has(otherCard) ||
                      ancDescSet.has(otherCard)
                    ) {
                      continue;
                    }
                    const ob = boxOf(otherCard);
                    const hOv = Math.min(ab.right, ob.right) - Math.max(ab.x, ob.x);
                    if (hOv > Math.min(ab.w, ob.w) * 0.2 && ob.y >= ab.bottom - 8) {
                      ancMaxBottom = Math.min(ancMaxBottom, ob.y - 10);
                    }
                  }
                  for (const otherTxt of ffTexts) {
                    if (otherTxt === el || cardChildSet.has(otherTxt) || ancChildSet.has(otherTxt)) continue;
                    const txtOwner = initialOwnerByChild.get(otherTxt);
                    if (txtOwner && ancDescSet.has(txtOwner)) continue;
                    const ob = boxOf(otherTxt);
                    const hOv = Math.min(ab.right, ob.right) - Math.max(ab.x, ob.x);
                    if (hOv > Math.min(ab.w, ob.w) * 0.2 && ob.y >= ab.bottom - 8) {
                      ancMaxBottom = Math.min(ancMaxBottom, ob.y - 10);
                    }
                  }
                  cardMaxBottom = Math.min(cardMaxBottom, ancMaxBottom - ancInfo.origBottomInset);
                }

                // Compute required shift for ALL lower children (divider lines, icons, and lower texts) inside the same card
                let shiftDown = 0;
                if (belowChildren.length > 0) {
                  const firstBelowY = boxOf(belowChildren[0]).y;
                  const desiredNextY = tb.y + tb.h + extraNeeded + 6;
                  if (desiredNextY > firstBelowY) {
                    shiftDown = desiredNextY - firstBelowY;
                  }
                }
                const lowestChildBottom = Math.max(
                  tb.y + tb.h + extraNeeded,
                  ...belowChildren.map((bc) => boxOf(bc).bottom + shiftDown),
                );
                const desiredCardBottom = Math.max(cb.bottom, lowestChildBottom + 12);

                // Compute unused internal vertical headroom already available inside parentCard
                // (strictly avoiding any sibling element below this text box in the same card).
                const padBot = 8;
                let internalMaxBottom = cb.bottom - padBot;
                for (const sib of cardChildren) {
                  if (sib === el) continue;
                  const ob = boxOf(sib);
                  if (ob.y < tb.y + Math.max(6, tb.h - 8)) continue;
                  const hOv = Math.min(tb.right, ob.right) - Math.max(tb.x, ob.x);
                  const isCardWideDivider = ob.h <= 14 && ob.w >= cb.w * 0.65;
                  if (hOv > 4 || isCardWideDivider) {
                    internalMaxBottom = Math.min(internalMaxBottom, ob.y - 6);
                  }
                }
                const availH = Math.floor(internalMaxBottom - tb.y);
                const isSingleLineBadgeOrHeading =
                  isShortSingleLabel ||
                  cb.h <= 56 ||
                  (plainTxt.length <= 16 && !plainTxt.includes(String.fromCharCode(10)) && curSize >= 24);
                const canUseInternalHeadroom = !isSingleLineBadgeOrHeading && availH > tb.h + 6;
                const needsCardGrowth = desiredCardBottom > cb.bottom + 1;

                if ((!needsCardGrowth || desiredCardBottom <= cardMaxBottom) && extraNeeded <= 160) {
                  el.style.height = Math.round(tb.h + extraNeeded) + 'px';
                  recordMutation(el);

                  if (shiftDown > 0) {
                    for (const bc of belowChildren) {
                      const bcb = boxOf(bc);
                      bc.style.top = Math.round(bcb.y + shiftDown) + 'px';
                      recordMutation(bc);
                    }
                  }

                  if (desiredCardBottom > cb.bottom + 1) {
                    const newCardH = Math.round(desiredCardBottom - cb.y);
                    const oldTop = cb.y;
                    const oldH = cb.h;
                    syncCardHeightWithCaps(parentCard, oldTop, oldH, newCardH);
                    parentCardsExpanded++;

                    // Keep same-row horizontal sibling cards symmetrical when they also have clear headroom
                    // (strictly excluding enclosing ancestors / enclosed descendants so nested borders never confuse outer cards!)
                    for (const sib of ffShapes) {
                      if (
                        sib === parentCard ||
                        parentAncestorSet.has(sib) ||
                        parentDescSet.has(sib)
                      ) {
                        continue;
                      }
                      const sb = boxOf(sib);
                      const sibHov = Math.min(cb.right, sb.right) - Math.max(cb.x, sb.x);
                      if (sibHov > 8) continue;
                      const sibWRatio = Math.max(cb.w, sb.w) / Math.max(1, Math.min(cb.w, sb.w));
                      if (Math.abs(sb.y - oldTop) <= 14 && Math.abs(sb.h - oldH) <= 28 && sibWRatio <= 1.25 && sb.y + newCardH <= safeBottom) {
                        const blocked = ffShapes.some((oc) => {
                          if (oc === sib || oc === parentCard || parentAncestorSet.has(oc)) return false;
                          const ocb = boxOf(oc);
                          const hOv = Math.min(sb.right, ocb.right) - Math.max(sb.x, ocb.x);
                          return hOv > Math.min(sb.w, ocb.w) * 0.2 && ocb.y >= sb.bottom - 8 && ocb.y < sb.y + newCardH + 10;
                        });
                        if (!blocked) {
                          syncCardHeightWithCaps(sib, sb.y, sb.h, newCardH);
                        }
                      }
                    }

                    // Propagate bottom expansion upward to every strictly enclosing outer ancestor card
                    // (preserving each ancestor's original bottom inset margin so hollow inner borders never poke out!)
                    const newParentBottom = cb.y + newCardH;
                    for (const ancInfo of parentAncestors) {
                      const anc = ancInfo.el;
                      const ab = boxOf(anc);
                      const requiredAncBottom = Math.min(
                        safeBottom,
                        newParentBottom + ancInfo.origBottomInset,
                      );
                      if (requiredAncBottom > ab.bottom + 1) {
                        const oldAncTop = ab.y;
                        const oldAncH = ab.h;
                        const newAncH = Math.round(requiredAncBottom - ab.y);
                        syncCardHeightWithCaps(anc, oldAncTop, oldAncH, newAncH);
                        parentCardsExpanded++;

                        const ancDescSet = enclosedDescendantsByShape.get(anc) || new Set();
                        for (const sib of ffShapes) {
                          if (
                            sib === anc ||
                            sib === parentCard ||
                            parentAncestorSet.has(sib) ||
                            ancDescSet.has(sib)
                          ) {
                            continue;
                          }
                          const sb = boxOf(sib);
                          const sibHov = Math.min(ab.right, sb.right) - Math.max(ab.x, sb.x);
                          if (sibHov > 8) continue;
                          if (Math.abs(sb.y - oldAncTop) <= 14 && Math.abs(sb.h - oldAncH) <= 16 && sb.y + newAncH <= safeBottom) {
                            const blocked = ffShapes.some((oc) => {
                              if (oc === sib || oc === anc || oc === parentCard || parentAncestorSet.has(oc)) return false;
                              const ocb = boxOf(oc);
                              const hOv = Math.min(sb.right, ocb.right) - Math.max(sb.x, ocb.x);
                              return hOv > Math.min(sb.w, ocb.w) * 0.2 && ocb.y >= sb.bottom - 8 && ocb.y < sb.y + newAncH + 10;
                            });
                            if (!blocked) {
                              syncCardHeightWithCaps(sib, sb.y, sb.h, newAncH);
                            }
                          }
                        }
                      }
                    }
                  }
                  boxNudgeCount++;
                  fixedCount++;
                  changedInPass = true;
                  needH = measureNeededHeight(el);
                } else if (canUseInternalHeadroom) {
                  // Full card expansion is blocked (e.g. tall bottom card near safeBottom or large restored body prose):
                  // expand el.h vertically into parentCard's unused internal headroom FIRST, and only shrink fontSizePx
                  // for any remaining overflow beyond availH!
                  const targetInternalH = Math.min(Math.round(tb.h + extraNeeded), availH);
                  if (targetInternalH > tb.h + 2) {
                    el.style.height = targetInternalH + 'px';
                    recordMutation(el);
                    boxNudgeCount++;
                    fixedCount++;
                    changedInPass = true;
                    needH = measureNeededHeight(el);
                  }
                }
              } else {
                // Standalone text box:
                // 1) Horizontal Widen-Before-Shrink on unobstructed standalone headings/subtitles (no explicit newline,
                //    non-card-enclosed, non-pill): widen el.w into clear horizontal headroom FIRST before touching fontSizePx!
                let curTb = tb;
                const csEl = getComputedStyle(el);
                const textAlign = (el.style.textAlign || csEl.textAlign || 'left').toLowerCase();
                const rawWeight = (el.style.fontWeight || csEl.fontWeight || '400').toLowerCase();
                const curWeight =
                  rawWeight === 'bold'
                    ? 700
                    : rawWeight === 'normal'
                      ? 400
                      : parseInt(rawWeight, 10) || 400;
                const isStandaloneHeadingOrSub =
                  !tightContainer &&
                  !isShortSingleLabel &&
                  !plainTxt.includes(String.fromCharCode(10)) &&
                  (curTb.y < 240 ||
                    (curWeight >= 600 &&
                      curSize >= 24 &&
                      plainTxt.length <= 36 &&
                      curTb.h <= curSize * 3.2));
                if (isStandaloneHeadingOrSub) {
                  let clearRightX = 1224;
                  let clearLeftX = 56;
                  for (const other of ffStandaloneObstacles) {
                    if (other === el) continue;
                    const ob = boxOf(other);
                    const enclosesEl =
                      curTb.x >= ob.x - 4 &&
                      curTb.right <= ob.right + 4 &&
                      curTb.y >= ob.y - 4 &&
                      curTb.bottom <= ob.bottom + 4;
                    if (enclosesEl) continue;
                    const vOv = Math.min(curTb.bottom, ob.bottom) - Math.max(curTb.y, ob.y);
                    if (vOv <= 6) continue;
                    const elMidX = curTb.x + curTb.w * 0.5;
                    if (ob.x >= elMidX) {
                      clearRightX = Math.min(clearRightX, ob.x - 16);
                    } else if (ob.right <= elMidX) {
                      clearLeftX = Math.max(clearLeftX, ob.right + 16);
                    }
                  }
                  const isRightAlign = textAlign === 'right' || textAlign === 'end';
                  const isCenterAlign = textAlign === 'center';
                  const maxAvailW = isCenterAlign
                    ? Math.round(
                        curTb.w +
                          Math.max(0, Math.floor(Math.min(clearRightX - curTb.right, curTb.x - clearLeftX))) * 2,
                      )
                    : isRightAlign
                      ? Math.floor(curTb.right - clearLeftX)
                      : Math.floor(clearRightX - curTb.x);
                  if (maxAvailW > curTb.w + 16) {
                    const prevWStyle = el.style.width;
                    const prevLStyle = el.style.left;
                    const applyProbeW = (wVal) => {
                      const nextW = Math.round(wVal);
                      el.style.width = nextW + 'px';
                      if (isCenterAlign) {
                        el.style.left = Math.round(curTb.x - (nextW - curTb.w) * 0.5) + 'px';
                      } else if (isRightAlign) {
                        el.style.left = Math.round(curTb.right - nextW) + 'px';
                      }
                    };
                    applyProbeW(maxAvailW);
                    const needHAtMax = measureNeededHeight(el);
                    if (needHAtMax < needH - 2) {
                      const targetNeedH = Math.max(curTb.h + tolY, needHAtMax + 1);
                      let lo = Math.ceil(curTb.w + 16);
                      let hi = maxAvailW;
                      for (let bi = 0; bi < 8 && lo < hi; bi++) {
                        const mid = Math.floor((lo + hi) * 0.5);
                        applyProbeW(mid);
                        if (measureNeededHeight(el) <= targetNeedH) {
                          hi = mid;
                        } else {
                          lo = mid + 1;
                        }
                      }
                      const safetyBuf = Math.min(28, Math.max(12, Math.round(curSize * 0.55)));
                      const chosenW = Math.min(maxAvailW, lo + safetyBuf);
                      applyProbeW(chosenW);
                      curTb = boxOf(el);
                      needH = measureNeededHeight(el);
                      // Trim grazing bottom box height if widening resolved wrapping and old box bottom barely grazed a lower card
                      if (needH <= curTb.h + tolY) {
                        const newIntrinsicH = measureIntrinsicTextHeight(el);
                        let minBelowTop = Infinity;
                        for (const other of ffStandaloneObstacles) {
                          if (other === el) continue;
                          const ob = boxOf(other);
                          const hOv = Math.min(curTb.right, ob.right) - Math.max(curTb.x, ob.x);
                          if (hOv > 4 && ob.y >= curTb.bottom - 6 && ob.y <= curTb.bottom + 4) {
                            minBelowTop = Math.min(minBelowTop, ob.y);
                          }
                        }
                        if (Number.isFinite(minBelowTop)) {
                          const safeTrimH = Math.round(minBelowTop - 6 - curTb.y);
                          if (safeTrimH >= Math.ceil(newIntrinsicH + 4) && safeTrimH < curTb.h) {
                            el.style.height = safeTrimH + 'px';
                            curTb = boxOf(el);
                            needH = measureNeededHeight(el);
                          }
                        }
                      }
                      recordMutation(el);
                      boxNudgeCount++;
                      fixedCount++;
                      changedInPass = true;
                    } else {
                      el.style.width = prevWStyle;
                      el.style.left = prevLStyle;
                    }
                  }
                }

                // 2) Vertical expansion downward (and upward into open headroom if still overflowing after horizontal widen)
                const extraNeededNow = Math.ceil(needH - curTb.h + 4);
                if (needH > curTb.h + tolY && extraNeededNow > 0) {
                  let maxAllowedBottom = safeBottom;
                  let minAllowedTop = safeTop;
                  for (const other of ffStandaloneObstacles) {
                    if (other === el) continue;
                    const ob = boxOf(other);
                    const hOv = Math.min(curTb.right, ob.right) - Math.max(curTb.x, ob.x);
                    if (hOv <= Math.min(curTb.w, ob.w) * 0.2) continue;
                    if (ob.y >= curTb.bottom - 6) {
                      const keepGap = Math.max(2, Math.min(8, ob.y - curTb.bottom));
                      maxAllowedBottom = Math.min(maxAllowedBottom, ob.y - keepGap);
                    }
                    if (curTb.y - ob.bottom >= -2) {
                      const keepGap = Math.max(2, Math.min(8, curTb.y - ob.bottom));
                      minAllowedTop = Math.max(minAllowedTop, ob.bottom + keepGap);
                    }
                  }
                  for (const ln of ffAll) {
                    if (ln.getAttribute('data-pptx-type') !== 'line') continue;
                    const lb = boxOf(ln);
                    if (lb.h > 8 || lb.y > 110 || lb.bottom > curTb.y) continue;
                    const hOv = Math.min(curTb.right, lb.right) - Math.max(curTb.x, lb.x);
                    if (hOv > 20) {
                      minAllowedTop = Math.max(minAllowedTop, lb.bottom + 6);
                    }
                  }
                  const downRoom = Math.max(0, Math.floor(maxAllowedBottom - curTb.bottom));
                  const upRoom = Math.min(24, Math.max(0, Math.floor(curTb.y - minAllowedTop)));
                  if (downRoom + upRoom >= extraNeededNow && extraNeededNow <= 120) {
                    const useDown = Math.min(extraNeededNow, downRoom);
                    const useUp = extraNeededNow - useDown;
                    if (useUp > 0) {
                      el.style.top = Math.round(curTb.y - useUp) + 'px';
                    }
                    el.style.height = Math.round(curTb.h + extraNeededNow) + 'px';
                    recordMutation(el);
                    boxNudgeCount++;
                    fixedCount++;
                    changedInPass = true;
                    needH = measureNeededHeight(el);
                  }
                }
              }

              // If still overflowing after expansion attempt, smoothly shrink font size & rich-text runs/line-heights
              const curHNow = parseFloat(el.style.height) || el.clientHeight || tb.h;
              if (needH > curHNow + tolY) {
                const shrinkRatio = needH > curHNow * 1.45 ? 0.86 : 0.9;
                if (shrinkFreeformText(el, shrinkRatio)) {
                  fixedCount++;
                  changedInPass = true;
                }
              }
            } else if (hOverflow) {
              let widenedH = false;
              if (parentCard) {
                if (tryBoundedInCardWiden(el, parentCard, tightContainer, curSize, tolY, 'hOverflow')) {
                  changedInPass = true;
                  widenedH = true;
                }
              } else if (!tightContainer) {
                let clearRightX = 1224;
                for (const other of ffStandaloneObstacles) {
                  if (other === el) continue;
                  const ob = boxOf(other);
                  const vOv = Math.min(tb.bottom, ob.bottom) - Math.max(tb.y, ob.y);
                  if (vOv > 6 && ob.x >= tb.x + tb.w * 0.5) {
                    clearRightX = Math.min(clearRightX, ob.x - 16);
                  }
                }
                const targetW = Math.min(Math.floor(clearRightX - tb.x), Math.ceil(el.scrollWidth + 16));
                if (targetW > tb.w + 4) {
                  el.style.width = targetW + 'px';
                  recordMutation(el);
                  boxNudgeCount++;
                  fixedCount++;
                  changedInPass = true;
                  widenedH = true;
                }
              }
              if (!widenedH && shrinkFreeformText(el, 0.9)) {
                fixedCount++;
                changedInPass = true;
              }
            } else if (parentCard && !isShortSingleLabel) {
              if (tryBoundedInCardWiden(el, parentCard, tightContainer, curSize, tolY, 'orphan')) {
                changedInPass = true;
              }
            }
          }

          if (!changedInPass) break;
        }

        // Post-shrink sibling card typography cohesion (vertical stacks, horizontal rows & 2x2 Bento grids)
        // + post-repair same-row card height equalization:
        {
          const getTextRole = (el) => (ffMetaById[el.getAttribute('data-pptx-el-id') || ''] || {}).textRole || '';
          const entryHasStrandedUniformRun = (el, targetFs) => {
            const { sizes } = getRunSpansAndSizes(el);
            return sizes.length >= 2 && Math.max(...sizes) - Math.min(...sizes) <= 2 && sizes.some((v) => Math.abs(v - targetFs) >= 0.2);
          };
          const stackCandidates = ffShapes.filter((sh) => {
            const id = sh.getAttribute('data-pptx-el-id') || '';
            if (id.startsWith('bp_frame_') || id.startsWith('bp_offline_') || sh.getAttribute('data-pptx-shape-kind') === 'ellipse') return false;
            const ib = initialShapeBox.get(sh) || boxOf(sh);
            const descList = Array.from(enclosedDescendantsByShape.get(sh) || []);
            const isOuterWrapper =
              descList.some((d) => { const db = initialShapeBox.get(d) || boxOf(d); return db.w * db.h > ib.w * ib.h * 0.45 && db.w >= 140 && db.h >= 60; }) ||
              descList.filter((d) => { const db = initialShapeBox.get(d) || boxOf(d); return db.w >= 120 && db.h >= 60; }).length >= 2;
            if (isOuterWrapper || ib.w < 120 || ib.h < 44) return false;
            return (initialChildrenByCard.get(sh) || []).some((ch) => ch.getAttribute('data-pptx-type') === 'text' && (ch.textContent || '').trim().length > 0);
          });
          stackCandidates.sort((a, b) => {
            const ab = initialShapeBox.get(a) || boxOf(a);
            const bb = initialShapeBox.get(b) || boxOf(b);
            return ab.y - bb.y || ab.x - bb.x;
          });

          const isVerticalPeerPair = (a, b) => {
            const ab = initialShapeBox.get(a) || boxOf(a);
            const bb = initialShapeBox.get(b) || boxOf(b);
            if (Math.abs(ab.x - bb.x) > 24 || Math.abs(ab.w - bb.w) > 24) return false;
            const topB = ab.y <= bb.y ? ab : bb;
            const botB = ab.y <= bb.y ? bb : ab;
            const gapY = botB.y - topB.bottom;
            const hRatio = Math.max(ab.h, bb.h) / Math.max(1, Math.min(ab.h, bb.h));
            return gapY >= -8 && gapY <= Math.max(80, Math.min(ab.h, bb.h) * 0.9) && hRatio <= 1.65;
          };
          const isHorizontalPeerPair = (a, b) => {
            const ab = initialShapeBox.get(a) || boxOf(a);
            const bb = initialShapeBox.get(b) || boxOf(b);
            if (Math.abs(ab.y - bb.y) > 16) return false;
            const hOv = Math.min(ab.right, bb.right) - Math.max(ab.x, bb.x);
            if (hOv > 8) return false;
            const leftB = ab.x <= bb.x ? ab : bb;
            const rightB = ab.x <= bb.x ? bb : ab;
            const gapX = rightB.x - leftB.right;
            const wRatio = Math.max(ab.w, bb.w) / Math.max(1, Math.min(ab.w, bb.w));
            const hRatio = Math.max(ab.h, bb.h) / Math.max(1, Math.min(ab.h, bb.h));
            return gapX >= -8 && gapX <= Math.max(120, Math.min(ab.w, bb.w) * 0.9) && wRatio <= 1.25 && hRatio <= 1.65;
          };

          // Build connected peer card groups (unifying vertical stacks, horizontal rows, and 2x2 Bento grids)
          const visitedPeerCards = new Set();
          const peerGroups = [];
          for (const seed of stackCandidates) {
            if (visitedPeerCards.has(seed)) continue;
            const comp = [];
            const queue = [seed];
            visitedPeerCards.add(seed);
            while (queue.length > 0) {
              const cur = queue.shift();
              comp.push(cur);
              for (const cand of stackCandidates) {
                if (visitedPeerCards.has(cand)) continue;
                if (isVerticalPeerPair(cur, cand) || isHorizontalPeerPair(cur, cand)) {
                  visitedPeerCards.add(cand);
                  queue.push(cand);
                }
              }
            }
            if (comp.length >= 2) {
              comp.sort((a, b) => {
                const ab = initialShapeBox.get(a) || boxOf(a);
                const bb = initialShapeBox.get(b) || boxOf(b);
                return ab.y - bb.y || ab.x - bb.x;
              });
              peerGroups.push(comp);
            }
          }

          const computeEntryInternalAvailH = (card, el) => {
            const tb = boxOf(el);
            const cb = card ? boxOf(card) : null;
            let internalMaxBottom = cb ? cb.bottom - 8 : safeBottom;
            const kids = card ? (initialChildrenByCard.get(card) || []) : ffTexts;
            for (const sib of kids) {
              if (sib === el) continue;
              const ob = boxOf(sib);
              if (ob.y < tb.y + Math.max(6, tb.h - 8)) continue;
              const hOv = Math.min(tb.right, ob.right) - Math.max(tb.x, ob.x);
              const isCardWideDivider = Boolean(cb && ob.h <= 14 && ob.w >= cb.w * 0.65);
              if (hOv > 4 || isCardWideDivider) {
                internalMaxBottom = Math.min(internalMaxBottom, ob.y - 5);
              }
            }
            return Math.max(Math.round(tb.h), Math.floor(internalMaxBottom - tb.y));
          };

          const computeEntryMaxSafeW = (card, el) => {
            const tb = boxOf(el);
            const cs = getComputedStyle(el);
            if (!card || (cs.writingMode || '').startsWith('vertical')) return Math.round(tb.w);
            const align = (el.style.textAlign || cs.textAlign || 'left').toLowerCase();
            if (align === 'right' || align === 'end' || align === 'center') return Math.round(tb.w);
            const tight = initialTightContainerByText.get(el) || card;
            const boundCard = tight && tight !== card ? tight : card;
            const { maxRight } = computeInCardHorizontalBounds(boundCard, el, 10);
            return Math.max(Math.round(tb.w), Math.floor(maxRight - tb.x));
          };

          const probeEntryFitsFontSize = (ent, testFs, testLh, probeW) => {
            const el = ent.el;
            const cs = getComputedStyle(el);
            const curFs = parseFloat(el.style.fontSize) || parseFloat(cs.fontSize) || 14;
            const ratio = testFs / Math.max(1, curFs);
            const prevFs = el.style.fontSize;
            const prevLh = el.style.lineHeight;
            const prevH = el.style.height;
            const prevW = el.style.width;
            const runSpans = Array.from(el.querySelectorAll('span[data-pptx-run-idx]'));
            const allSpans = runSpans.length > 0 ? runSpans : Array.from(el.querySelectorAll('span'));
            const savedSpans = allSpans.map((sp) => ({
              sp,
              fs: sp.style.fontSize,
              cur: parseFloat(sp.style.fontSize) || parseFloat(getComputedStyle(sp).fontSize),
            }));
            const paraDivs = Array.from(el.querySelectorAll('div[data-pptx-para-idx]'));
            const savedParas = paraDivs.map((pd) => ({ pd, lh: pd.style.lineHeight }));

            if (typeof probeW === 'number' && probeW > boxOf(el).w) {
              el.style.width = Math.round(probeW) + 'px';
            }
            el.style.fontSize = testFs + 'px';
            if (Number.isFinite(testLh)) {
              el.style.lineHeight = String(Number(testLh.toFixed(2)));
              for (const p of savedParas) {
                if (p.pd.style.lineHeight) p.pd.style.lineHeight = String(Number(testLh.toFixed(2)));
              }
            }
            for (const s of savedSpans) {
              if (Number.isFinite(s.cur)) {
                s.sp.style.fontSize = Math.max(10.5, Number((s.cur * ratio).toFixed(1))) + 'px';
              }
            }
            el.style.height = ent.availH + 'px';
            const contentH = measureIntrinsicTextHeight(el);
            const scrollH = el.scrollHeight;
            const hOv = el.scrollWidth > el.clientWidth + 4;
            const singleLineBroken = ent.wasSingleLine && contentH > testFs * 1.68;

            el.style.fontSize = prevFs;
            el.style.lineHeight = prevLh;
            el.style.height = prevH;
            el.style.width = prevW;
            for (const s of savedSpans) s.sp.style.fontSize = s.fs;
            for (const p of savedParas) p.pd.style.lineHeight = p.lh;

            const hLimit = ent.wasSingleLine ? ent.availH : ent.availH - 1;
            return !hOv && !singleLineBroken && contentH <= hLimit && scrollH <= ent.availH + 1;
          };

          const isBadgeText = (plain, initW) =>
            (plain.length <= 4 && initW <= 120) ||
            (/^(?:0?\\d|[1-9]\\d)\\s*[|\\/.\\-]?$/.test(plain) && initW <= 140);
          const isSingleLineText = (el, plain, curFs) =>
            el.querySelectorAll('div[data-pptx-para-idx]').length <= 1 &&
            !plain.includes(String.fromCharCode(10)) &&
            measureIntrinsicTextHeight(el) <= curFs * 1.65;

          const widenUpscaledPeerEntry = (ent, targetFs) => {
            const tbNow = boxOf(ent.el);
            const curW = Math.round(tbNow.w);
            if (ent.maxSafeW <= curW + 2) return;
            const curNeedH = measureNeededHeight(ent.el);
            const curLm = measureTextLineMetrics(ent.el, targetFs);
            const curHOv = ent.el.scrollWidth > ent.el.clientWidth + 2;
            const curSB = ent.wasSingleLine && measureIntrinsicTextHeight(ent.el) > targetFs * 1.65;
            if (curNeedH <= tbNow.h + 2 && curNeedH <= ent.availH && !curHOv && !curSB && !curLm.hasCjkOrphan) {
              if (ent.wasSingleLine && curLm.maxLineW > curW - 10 && ent.maxSafeW > curW + 4) {
                ent.el.style.width = Math.min(ent.maxSafeW, Math.ceil(curLm.maxLineW + 14)) + 'px';
                recordMutation(ent.el);
              }
              return;
            }
            const prevW = ent.el.style.width;
            ent.el.style.width = ent.maxSafeW + 'px';
            const maxNeedH = measureNeededHeight(ent.el);
            const maxLm = measureTextLineMetrics(ent.el, targetFs);
            const maxHOv = ent.el.scrollWidth > ent.el.clientWidth + 2;
            const maxSB = ent.wasSingleLine && measureIntrinsicTextHeight(ent.el) > targetFs * 1.65;
            if (maxNeedH >= curNeedH - 3 && (maxHOv || !curHOv) && (maxSB || !curSB) && (maxLm.hasCjkOrphan || !curLm.hasCjkOrphan)) {
              ent.el.style.width = prevW;
              return;
            }
            const wantNoOrphan = !maxLm.hasCjkOrphan && curLm.hasCjkOrphan;
            let lo = curW + 1;
            let hi = ent.maxSafeW;
            while (lo < hi) {
              const mid = Math.floor((lo + hi) * 0.5);
              ent.el.style.width = mid + 'px';
              const ok =
                measureNeededHeight(ent.el) <= maxNeedH + 1 &&
                ent.el.scrollWidth <= ent.el.clientWidth + 2 &&
                !(ent.wasSingleLine && measureIntrinsicTextHeight(ent.el) > targetFs * 1.65) &&
                (!wantNoOrphan || !measureTextLineMetrics(ent.el, targetFs).hasCjkOrphan);
              if (ok) hi = mid;
              else lo = mid + 1;
            }
            ent.el.style.width = Math.min(ent.maxSafeW, lo + Math.min(10, Math.max(4, Math.round(targetFs * 0.25)))) + 'px';
            recordMutation(ent.el);
          };

          const harmonizePeerSlots = (slots, downFloorRatio) => {
            let anySynced = false;
            for (const sl of slots) {
              if (sl.entries.length < 2) continue;
              const curSizes = sl.entries.map(
                (ent) => parseFloat(ent.el.style.fontSize) || parseFloat(getComputedStyle(ent.el).fontSize) || 14,
              );
              const minFs = Math.min(...curSizes);
              const maxFs = Math.max(...curSizes);
              const anyStrandedRun = sl.entries.some((ent) => entryHasStrandedUniformRun(ent.el, maxFs));
              if (maxFs - minFs < 0.5 && !anyStrandedRun) continue;

              for (const ent of sl.entries) {
                ent.availH = computeEntryInternalAvailH(ent.card, ent.el);
                ent.maxSafeW = computeEntryMaxSafeW(ent.card, ent.el);
              }
              const peerLhs = sl.entries
                .map((ent) => parseFloat(ent.el.style.lineHeight))
                .filter((lh) => Number.isFinite(lh) && lh >= 1.14);
              const targetLh = peerLhs.length > 0 ? Math.min(...peerLhs) : undefined;
              const entryFits = (ent, idx, candFs) =>
                curSizes[idx] >= candFs - 0.05 ||
                probeEntryFitsFontSize(ent, candFs, targetLh) ||
                (ent.maxSafeW > boxOf(ent.el).w + 2 && probeEntryFitsFontSize(ent, candFs, targetLh, ent.maxSafeW));

              // Find the highest unified font size in [minFs, maxFs] that fits EVERY peer inside its
              // available internal height (and bounded safe in-card width when recovering crushed outliers!)
              let bestUnifiedFs = minFs;
              if (sl.entries.every((ent, idx) => entryFits(ent, idx, maxFs))) {
                bestUnifiedFs = maxFs;
              } else {
                let lo = Math.ceil(minFs * 2);
                let hi = Math.floor(maxFs * 2);
                while (lo <= hi) {
                  const mid = Math.floor((lo + hi) * 0.5);
                  if (sl.entries.every((ent, idx) => entryFits(ent, idx, mid * 0.5))) {
                    bestUnifiedFs = mid * 0.5;
                    lo = mid + 1;
                  } else {
                    hi = mid - 1;
                  }
                }
              }

              const allowGrowSlot = bestUnifiedFs >= minFs + 0.5;
              const targetFs = Math.max(
                10.5,
                Number((allowGrowSlot ? bestUnifiedFs : Math.max(minFs, maxFs * downFloorRatio)).toFixed(1)),
              );

              for (let idx = 0; idx < sl.entries.length; idx++) {
                const ent = sl.entries[idx];
                const curFs = curSizes[idx];
                const needsDown = curFs > targetFs + 0.1;
                const needsUp = allowGrowSlot && curFs < targetFs - 0.1;
                const needsRunSync = entryHasStrandedUniformRun(ent.el, targetFs);
                if ((needsDown || needsUp || needsRunSync) && syncFreeformTextFontSize(ent.el, targetFs, targetLh, needsUp || needsRunSync)) {
                  anySynced = true;
                  fixedCount++;
                  if (needsUp || targetFs >= curFs * 0.85) boxNudgeCount++;
                  if (needsUp) {
                    widenUpscaledPeerEntry(ent, targetFs);
                    const tbNow = boxOf(ent.el);
                    const needNow = measureNeededHeight(ent.el);
                    if (needNow > tbNow.h + 2) {
                      const grownH = Math.min(ent.availH, Math.ceil(needNow + 3));
                      if (grownH > tbNow.h) {
                        ent.el.style.height = grownH + 'px';
                        recordMutation(ent.el);
                      }
                    }
                  }
                }
              }
            }
            return anySynced;
          };

          // Same-card multi-column peer font cohesion (e.g., parallel 01/02 columns inside a single Bento card)
          for (const card of stackCandidates) {
            const kids = (initialChildrenByCard.get(card) || []).filter(
              (ch) => ch.getAttribute('data-pptx-type') === 'text' && (ch.textContent || '').trim().length > 0,
            );
            if (kids.length < 2) continue;

            const items = kids
              .map((t) => {
                const meta = initialTextMeta.get(t);
                const initTb = meta ? meta.box : boxOf(t);
                const cs = getComputedStyle(t);
                const origFs = meta ? meta.fontSize : parseFloat(t.style.fontSize) || parseFloat(cs.fontSize) || 14;
                const curFs = parseFloat(t.style.fontSize) || parseFloat(cs.fontSize) || origFs;
                const rawW = (t.style.fontWeight || cs.fontWeight || '400').toLowerCase();
                const weight = rawW === 'bold' ? 700 : rawW === 'normal' ? 400 : parseInt(rawW, 10) || 400;
                const rawAlign = (t.style.textAlign || cs.textAlign || 'left').toLowerCase();
                const plain = (t.textContent || '').trim();
                const compact = plain.replace(/\\s+/g, '');
                const isBadge = isBadgeText(plain, initTb.w);
                const isNumericMetric =
                  !isBadge &&
                  compact.length > 0 &&
                  compact.length <= 16 &&
                  /\\d/.test(compact) &&
                  (compact.match(/[\\u4e00-\\u9fff]/g) || []).length <= 2 &&
                  /^[+\\-~$¥€£]?\\d[\\d.,:\\/\\-+%‰℃°㎡²³A-Za-z\\u4e00-\\u9fff]*$/.test(compact);
                return {
                  card,
                  el: t,
                  initTb,
                  origFs,
                  isBold: weight >= 600,
                  isRight: rawAlign === 'right' || rawAlign === 'end',
                  plainLen: compact.length,
                  isBadge,
                  isNumericMetric,
                  role: getTextRole(t),
                  wasSingleLine: isSingleLineText(t, plain, curFs),
                  availH: 0,
                  maxSafeW: Math.round(boxOf(t).w),
                };
              })
              .sort((a, b) => a.initTb.y - b.initTb.y || a.initTb.x - b.initTb.x);

            const sameCardSlots = [];
            for (const it of items) {
              let matched = null;
              let bestScore = Infinity;
              for (const sl of sameCardSlots) {
                const rep = sl.rep;
                if (it.role && rep.role && it.role !== rep.role) continue;
                if (it.isBadge !== rep.isBadge || it.isNumericMetric !== rep.isNumericMetric || it.isBold !== rep.isBold || it.isRight !== rep.isRight) continue;
                if (Math.abs(it.initTb.y - rep.initTb.y) > 14) continue;
                if (sl.entries.some((e) => Math.min(it.initTb.right, e.initTb.right) - Math.max(it.initTb.x, e.initTb.x) > 8)) continue;
                const origRatio = Math.max(it.origFs, rep.origFs) / Math.max(1, Math.min(it.origFs, rep.origFs));
                if (origRatio > 1.60) continue;
                if (!it.isBadge && !it.isNumericMetric) {
                  const lenRatio = Math.max(it.plainLen, rep.plainLen) / Math.max(1, Math.min(it.plainLen, rep.plainLen));
                  const wRatio = Math.max(it.initTb.w, rep.initTb.w) / Math.max(1, Math.min(it.initTb.w, rep.initTb.w));
                  if (wRatio > 2.2 && Math.abs(it.initTb.w - rep.initTb.w) > 80) continue;
                  if (lenRatio > 3.0 && (Math.min(it.plainLen, rep.plainLen) < 8 || wRatio > 1.6 || origRatio > 1.25)) continue;
                }
                const score = Math.abs(it.initTb.y - rep.initTb.y) + Math.abs(Math.log(Math.max(1, it.origFs) / Math.max(1, rep.origFs))) * 10;
                if (score < bestScore) {
                  bestScore = score;
                  matched = sl;
                }
              }
              if (matched) matched.entries.push(it);
              else sameCardSlots.push({ rep: it, entries: [it] });
            }

            if (harmonizePeerSlots(sameCardSlots, 0.65)) {
              for (const sl of sameCardSlots) {
                if (sl.entries.length < 2) continue;
                for (const ent of sl.entries) {
                  const tb = boxOf(ent.el);
                  const needH = measureNeededHeight(ent.el);
                  const curFs = parseFloat(ent.el.style.fontSize) || parseFloat(getComputedStyle(ent.el).fontSize) || 14;
                  if (needH > tb.h + Math.min(4, Math.max(3, Math.round(curFs * 0.10)))) {
                    ent.el.style.height = Math.min(computeEntryInternalAvailH(ent.card, ent.el), Math.ceil(needH + 4)) + 'px';
                    recordMutation(ent.el);
                  }
                }
              }
            }
          }

          for (const groupCards of peerGroups) {
            const slots = [];
            for (const card of groupCards) {
              const initCb = initialShapeBox.get(card) || boxOf(card);
              const kids = (initialChildrenByCard.get(card) || [])
                .filter((ch) => ch.getAttribute('data-pptx-type') === 'text' && (ch.textContent || '').trim().length > 0)
                .sort((a, b) => {
                  const am = initialTextMeta.get(a);
                  const bm = initialTextMeta.get(b);
                  return (am ? am.box.y : boxOf(a).y) - (bm ? bm.box.y : boxOf(b).y);
                });
              for (const t of kids) {
                const meta = initialTextMeta.get(t);
                const initTb = meta ? meta.box : boxOf(t);
                const origFs = meta
                  ? meta.fontSize
                  : parseFloat(t.style.fontSize) || parseFloat(getComputedStyle(t).fontSize) || 14;
                const relX = (initTb.x - initCb.x) / Math.max(1, initCb.w);
                const relY = (initTb.y - initCb.y) / Math.max(1, initCb.h);
                const plain = (t.textContent || '').trim();
                const isBadge = isBadgeText(plain, initTb.w);
                const role = getTextRole(t);
                let matchedSlot = null;
                let bestScore = Infinity;
                for (const sl of slots) {
                  if (sl.cards.has(card)) continue;
                  const roleMatched = Boolean(role && sl.role && role === sl.role);
                  if (role && sl.role && !roleMatched) continue;
                  if (!roleMatched && sl.isBadge !== isBadge) continue;
                  const dx = Math.abs(relX - sl.relX);
                  const dy = Math.abs(relY - sl.relY);
                  if (dx > (roleMatched ? 0.25 : 0.16) || dy > (roleMatched ? 0.35 : 0.25)) continue;
                  const origRatio = Math.max(origFs, sl.origFs) / Math.max(1, Math.min(origFs, sl.origFs));
                  if (origRatio > 1.60) continue;
                  const score = (roleMatched ? 0 : 1) + dy * 2 + dx + Math.abs(Math.log(Math.max(1, origFs) / Math.max(1, sl.origFs))) * 0.35;
                  if (score < bestScore) {
                    bestScore = score;
                    matchedSlot = sl;
                  }
                }
                const curFs = parseFloat(t.style.fontSize) || parseFloat(getComputedStyle(t).fontSize) || 14;
                const entry = { card, el: t, initTb, wasSingleLine: isSingleLineText(t, plain, curFs), availH: 0, maxSafeW: Math.round(boxOf(t).w) };
                if (matchedSlot) {
                  matchedSlot.cards.add(card);
                  matchedSlot.entries.push(entry);
                } else {
                  slots.push({ role, isBadge, relX, relY, origFs, cards: new Set([card]), entries: [entry] });
                }
              }
            }

            const groupAnySynced = harmonizePeerSlots(slots, 0.72);

            if (groupAnySynced) {
              // 1) Re-verify text box heights inside each synced slot (relax over-expanded boxes & guarantee zero clip)
              for (const sl of slots) {
                if (sl.entries.length < 2) continue;
                const sortedHs = sl.entries.map((ent) => boxOf(ent.el).h).sort((a, b) => a - b);
                const lowerMedH = sortedHs[Math.floor((sortedHs.length - 1) / 2)];
                for (const ent of sl.entries) {
                  const tb = boxOf(ent.el);
                  const needH = measureNeededHeight(ent.el);
                  const intrinsicH = measureIntrinsicTextHeight(ent.el);
                  const curFs =
                    parseFloat(ent.el.style.fontSize) || parseFloat(getComputedStyle(ent.el).fontSize) || 14;
                  const tolY = Math.min(4, Math.max(3, Math.round(curFs * 0.10)));
                  if (needH > tb.h + tolY) {
                    const maxAvailH = computeEntryInternalAvailH(ent.card, ent.el);
                    ent.el.style.height = Math.min(maxAvailH, Math.ceil(needH + 4)) + 'px';
                    recordMutation(ent.el);
                  } else if (tb.h > Math.max(Math.ceil(intrinsicH + 6), lowerMedH) + 6) {
                    const relaxedH = Math.max(Math.ceil(intrinsicH + 6), Math.min(tb.h, Math.round(lowerMedH)));
                    if (relaxedH < tb.h - 2) {
                      ent.el.style.height = relaxedH + 'px';
                      recordMutation(ent.el);
                    }
                  }
                }
              }

              // 2) Pull back any card children that were pushed down only by now-relaxed upper text boxes
              for (const card of groupCards) {
                const kids = (initialChildrenByCard.get(card) || []).slice().sort((a, b) => boxOf(a).y - boxOf(b).y);
                for (const ch of kids) {
                  const meta = initialTextMeta.get(ch);
                  if (!meta) continue;
                  const chb = boxOf(ch);
                  if (chb.y <= meta.box.y + 2) continue;
                  let maxAboveBottom = meta.box.y - 6;
                  for (const other of kids) {
                    if (other === ch) continue;
                    const ob = boxOf(other);
                    if (ob.y >= chb.y) continue;
                    const hOv = Math.min(chb.right, ob.right) - Math.max(chb.x, ob.x);
                    if (hOv > Math.min(chb.w, ob.w) * 0.2) {
                      maxAboveBottom = Math.max(maxAboveBottom, ob.bottom);
                    }
                  }
                  const restoredY = Math.max(meta.box.y, Math.ceil(maxAboveBottom + 6));
                  if (restoredY < chb.y - 2) {
                    ch.style.top = Math.round(restoredY) + 'px';
                    recordMutation(ch);
                  }
                }
              }

              // 3) Re-harmonize pure single-column stacked card heights when cards share a single x column
              const distinctCols = [];
              for (const card of groupCards) {
                const cb = initialShapeBox.get(card) || boxOf(card);
                let col = distinctCols.find((c) => Math.abs(c.x - cb.x) <= 24 && Math.abs(c.w - cb.w) <= 24);
                if (!col) {
                  col = { x: cb.x, w: cb.w, cards: [] };
                  distinctCols.push(col);
                }
                col.cards.push(card);
              }
              if (distinctCols.length === 1 && distinctCols[0].cards.length >= 2) {
                const colCards = distinctCols[0].cards;
                const colInfos = colCards.map((card) => {
                  const cb = boxOf(card);
                  const kids = initialChildrenByCard.get(card) || [];
                  const cardChildSet = new Set(kids);
                  const parentAncSet = new Set((enclosingAncestorsByShape.get(card) || []).map((a) => a.el));
                  const parentDescSet = enclosedDescendantsByShape.get(card) || new Set();
                  let maxChildBottom = cb.y + 44;
                  for (const ch of kids) {
                    const chb = boxOf(ch);
                    if (ch.getAttribute('data-pptx-type') === 'text') {
                      const intrinsicH = measureIntrinsicTextHeight(ch);
                      maxChildBottom = Math.max(maxChildBottom, chb.y + Math.max(chb.h, Math.ceil(intrinsicH + 4)));
                    } else {
                      maxChildBottom = Math.max(maxChildBottom, chb.bottom);
                    }
                  }
                  const minReqH = Math.max(44, Math.ceil(maxChildBottom - cb.y + 10));
                  let cardMaxBottom = safeBottom;
                  for (const otherCard of ffShapes) {
                    if (otherCard === card || parentAncSet.has(otherCard) || parentDescSet.has(otherCard)) continue;
                    const ob = boxOf(otherCard);
                    const hOv = Math.min(cb.right, ob.right) - Math.max(cb.x, ob.x);
                    if (hOv > Math.min(cb.w, ob.w) * 0.2 && ob.y >= cb.bottom - 8) {
                      cardMaxBottom = Math.min(cardMaxBottom, ob.y - 10);
                    }
                  }
                  for (const otherTxt of ffTexts) {
                    if (cardChildSet.has(otherTxt)) continue;
                    const ob = boxOf(otherTxt);
                    const hOv = Math.min(cb.right, ob.right) - Math.max(cb.x, ob.x);
                    if (hOv > Math.min(cb.w, ob.w) * 0.2 && ob.y >= cb.bottom - 8) {
                      cardMaxBottom = Math.min(cardMaxBottom, ob.y - 10);
                    }
                  }
                  return {
                    card,
                    cb,
                    initH: (initialShapeBox.get(card) || cb).h,
                    minReqH,
                    maxAllowedH: Math.floor(cardMaxBottom - cb.y),
                  };
                });

                const sortedInitHs = colInfos.map((x) => x.initH).sort((a, b) => a - b);
                const lowerMedInitH = sortedInitHs[Math.floor((sortedInitHs.length - 1) / 2)];
                const maxMinReqH = Math.max(...colInfos.map((x) => x.minReqH));
                const minMaxAllowedH = Math.min(...colInfos.map((x) => x.maxAllowedH));
                const desiredColH = Math.round(Math.max(lowerMedInitH, maxMinReqH));
                if (desiredColH <= minMaxAllowedH) {
                  for (const info of colInfos) {
                    if (Math.abs(info.cb.h - desiredColH) >= 2) {
                      syncCardHeightWithCaps(info.card, info.cb.y, info.cb.h, desiredColH);
                    }
                  }
                } else {
                  for (const info of colInfos) {
                    const clampedH = Math.round(Math.min(desiredColH, info.maxAllowedH));
                    if (clampedH >= info.minReqH && Math.abs(info.cb.h - clampedH) >= 2 && info.cb.h > desiredColH) {
                      syncCardHeightWithCaps(info.card, info.cb.y, info.cb.h, clampedH);
                    }
                  }
                }
              }
            }
          }

          // Borderless same-row peer columns (identical textRole & near-equal y, e.g. 01/02/03 strip)
          const borderlessSlots = [];
          for (const t of ffTexts) {
            if (initialOwnerByChild.get(t) || !(t.textContent || '').trim()) continue;
            const role = getTextRole(t);
            if (!role || role === 'primary-title' || role === 'subtitle' || role === 'watermark') continue;
            const meta = initialTextMeta.get(t);
            const initTb = meta ? meta.box : boxOf(t);
            const origFs = meta ? meta.fontSize : parseFloat(t.style.fontSize) || parseFloat(getComputedStyle(t).fontSize) || 14;
            const curFs = parseFloat(t.style.fontSize) || parseFloat(getComputedStyle(t).fontSize) || origFs;
            const sl = borderlessSlots.find(
              (s) =>
                s.role === role &&
                Math.abs(initTb.y - s.y) <= 16 &&
                Math.max(origFs, s.origFs) / Math.max(1, Math.min(origFs, s.origFs)) <= 1.45 &&
                s.entries.every((e) => Math.min(initTb.right, e.initTb.right) - Math.max(initTb.x, e.initTb.x) <= 8),
            );
            const entry = { card: null, el: t, initTb, wasSingleLine: isSingleLineText(t, (t.textContent || '').trim(), curFs), availH: 0, maxSafeW: Math.round(boxOf(t).w) };
            if (sl) sl.entries.push(entry);
            else borderlessSlots.push({ role, y: initTb.y, origFs, entries: [entry] });
          }
          harmonizePeerSlots(borderlessSlots, 0.72);

          // Post-repair same-row card height equalization:
          // when 2+ peer cards share the exact same top y (|y1 - y2| <= 6) and similar width (ratio <= 1.25)
          // in a horizontal row and differ in height by 6..28px, equalize their heights cleanly (preferring
          // trimming excess empty bottom padding or matching row bottom cleanly inside canvas)!
          const rowCandidates = stackCandidates.filter(
            (sh) => (enclosingAncestorsByShape.get(sh) || []).length === 0,
          );
          const visitedRowCards = new Set();
          for (const seed of rowCandidates) {
            if (visitedRowCards.has(seed)) continue;
            const row = [];
            const q = [seed];
            visitedRowCards.add(seed);
            while (q.length > 0) {
              const cur = q.shift();
              row.push(cur);
              const cb = boxOf(cur);
              for (const cand of rowCandidates) {
                if (visitedRowCards.has(cand)) continue;
                const ob = boxOf(cand);
                if (Math.abs(cb.y - ob.y) > 6) continue;
                const hOv = Math.min(cb.right, ob.right) - Math.max(cb.x, ob.x);
                if (hOv > 8) continue;
                const wRatio = Math.max(cb.w, ob.w) / Math.max(1, Math.min(cb.w, ob.w));
                if (wRatio > 1.25) continue;
                const leftB = cb.x <= ob.x ? cb : ob;
                const rightB = cb.x <= ob.x ? ob : cb;
                const gapX = rightB.x - leftB.right;
                if (gapX >= -8 && gapX <= Math.max(120, Math.min(cb.w, ob.w) * 0.9)) {
                  visitedRowCards.add(cand);
                  q.push(cand);
                }
              }
            }
            if (row.length < 2) continue;

            const rowInfos = row.map((card) => {
              const cb = boxOf(card);
              const kids = initialChildrenByCard.get(card) || [];
              const cardChildSet = new Set(kids);
              let maxChildBottom = cb.y + 44;
              for (const ch of kids) {
                const chb = boxOf(ch);
                if (ch.getAttribute('data-pptx-type') === 'text') {
                  const intrinsicH = measureIntrinsicTextHeight(ch);
                  maxChildBottom = Math.max(maxChildBottom, chb.y + Math.max(chb.h, Math.ceil(intrinsicH + 4)));
                } else {
                  maxChildBottom = Math.max(maxChildBottom, chb.bottom);
                }
              }
              const minReqH = Math.max(44, Math.ceil(maxChildBottom - cb.y + 10));
              let cardMaxBottom = safeBottom;
              for (const otherCard of ffShapes) {
                if (otherCard === card) continue;
                const ob = boxOf(otherCard);
                const hOv = Math.min(cb.right, ob.right) - Math.max(cb.x, ob.x);
                if (hOv > Math.min(cb.w, ob.w) * 0.2 && ob.y >= cb.bottom - 8) {
                  cardMaxBottom = Math.min(cardMaxBottom, ob.y - 10);
                }
              }
              for (const otherTxt of ffTexts) {
                if (cardChildSet.has(otherTxt)) continue;
                const ob = boxOf(otherTxt);
                const hOv = Math.min(cb.right, ob.right) - Math.max(cb.x, ob.x);
                if (hOv > Math.min(cb.w, ob.w) * 0.2 && ob.y >= cb.bottom - 8) {
                  cardMaxBottom = Math.min(cardMaxBottom, ob.y - 10);
                }
              }
              return {
                card,
                cb,
                minReqH,
                maxAllowedH: Math.floor(cardMaxBottom - cb.y),
              };
            });

            const hs = rowInfos.map((x) => x.cb.h);
            const minH = Math.min(...hs);
            const maxH = Math.max(...hs);
            const diffH = maxH - minH;
            if (diffH < 6 || diffH > 28) continue;

            const maxMinReqH = Math.max(...rowInfos.map((x) => x.minReqH));
            const targetRowH = Math.round(Math.min(maxH, Math.max(minH, maxMinReqH)));
            const rowTop = Math.min(...rowInfos.map((x) => x.cb.y));
            const targetBottom = rowTop + targetRowH;
            const canEqualize = rowInfos.every((info) => {
              const nextH = Math.round(targetBottom - info.cb.y);
              return nextH >= info.minReqH && nextH <= info.maxAllowedH;
            });
            if (canEqualize) {
              for (const info of rowInfos) {
                const nextH = Math.round(targetBottom - info.cb.y);
                if (Math.abs(info.cb.h - nextH) >= 1) {
                  syncCardHeightWithCaps(info.card, info.cb.y, info.cb.h, nextH);
                  boxNudgeCount++;
                  fixedCount++;
                }
              }
            }
          }
        }

        // Gentle right-edge safe-margin inward nudge: if a freeform text box sits slightly past 1272
        // (1272 < tb.right <= 1280) with safe room on the left (tb.x >= 4), pull x left so right <= 1272
        // without changing width, leaving an enclosing card, or colliding with a left neighbor text!
        for (const el of ffTexts) {
          const tb = boxOf(el);
          if (tb.right > 1272 && tb.right <= 1280 && tb.x >= 4) {
            const ownerCard = initialOwnerByChild.get(el);
            const minSafeX = ownerCard ? Math.max(4, Math.ceil(boxOf(ownerCard).x + 2)) : 4;
            const shift = Math.ceil(tb.right - 1272);
            const nextX = Math.max(minSafeX, Math.round(tb.x - shift));
            if (nextX < tb.x) {
              const collidesLeft = ffTexts.some((other) => {
                if (other === el) return false;
                const ob = boxOf(other);
                const vOv = Math.min(tb.bottom, ob.bottom) - Math.max(tb.y, ob.y);
                return vOv > 4 && ob.right > nextX - 4 && ob.x < tb.x;
              });
              if (!collidesLeft) {
                el.style.left = nextX + 'px';
                recordMutation(el);
                boxNudgeCount++;
              }
            }
          }
        }

        // Final verification sweep for forward-authored freeform slides (REAL audit, zero skipped checks!)
        let remainingOverflows = 0;
        let actualFontShrinkCount = 0;
        for (const el of ffTexts) {
          const sc = Number(el.getAttribute('data-sc-font-scale') || '1');
          if (Number.isFinite(sc) && sc < 0.85) {
            actualFontShrinkCount++;
          }
          const tb = boxOf(el);
          const curSize = parseFloat(el.style.fontSize) || parseFloat(getComputedStyle(el).fontSize) || 14;
          const tolY = Math.min(4, Math.max(3, Math.round(curSize * 0.10)));
          const needH = measureNeededHeight(el);
          const isClipped = needH > tb.h + tolY;
          const isOutOfBounds = tb.right > 1276 || tb.bottom > safeBottom + 4 || tb.x < 6 || tb.y < safeTop - 4;
          if (isClipped || isOutOfBounds) {
            remainingOverflows++;
            warnings.push({
              elementId: el.getAttribute('data-pptx-el-id') || 'freeform-text',
              issue: isOutOfBounds
                ? '自由画布文本框超出安全边界 (' + Math.round(tb.right) + ', ' + Math.round(tb.bottom) + ')'
                : '自由画布文本框内容溢出 (' + needH + 'px > ' + Math.round(tb.h) + 'px)',
              resolved: false,
            });
          }
        }
        return { fixedCount, boxNudgeCount, actualFontShrinkCount, parentCardsExpanded, remainingOverflows, warnings, mutated };
      }

      for (let pass = 0; pass < 4; pass++) {
        let changedInPass = false;
        const textEls = Array.from(document.querySelectorAll('[data-pptx-type="text"]'));
        for (const el of textEls) {
          const cs = getComputedStyle(el);
          const curSize = parseFloat(cs.fontSize) || 14;
          const isNoWrap = cs.whiteSpace === 'nowrap';
          const tolY = Math.max(4, Math.round(curSize * 0.2));
          const vOverflow = el.scrollHeight > el.clientHeight + tolY;
          const hOverflow = isNoWrap ? el.scrollWidth > el.clientWidth + 4 : el.scrollWidth > el.clientWidth + 6;
          if (vOverflow || hOverflow) {
            if (shrinkTextEl(el)) {
              fixedCount++;
              changedInPass = true;
            }
          }
        }

        const shapeEls = Array.from(document.querySelectorAll('[data-pptx-type="shape"]'));
        for (const box of shapeEls) {
          if (box.getAttribute('data-pptx-skip-children') === 'true') continue;
          if (box.scrollHeight > box.clientHeight + 3 || box.scrollWidth > box.clientWidth + 4) {
            const kids = Array.from(
              box.querySelectorAll('[data-pptx-type="text"][data-pptx-shrinkable="true"]'),
            );
            for (const kid of kids) {
              if (shrinkTextEl(kid)) {
                fixedCount++;
                changedInPass = true;
              }
            }
          }
        }

        const root = document.querySelector('.slide-root');
        if (!isFreeform && root && (root.scrollHeight > 722 || root.scrollWidth > 1282)) {
          const shrinkables = Array.from(
            root.querySelectorAll('[data-pptx-type="text"][data-pptx-shrinkable="true"]'),
          );
          for (const kid of shrinkables) {
            if (shrinkTextEl(kid)) {
              fixedCount++;
              changedInPass = true;
            }
          }
        }

        if (!changedInPass) break;
      }

      let remainingOverflows = 0;
      const finalTexts = Array.from(document.querySelectorAll('[data-pptx-type="text"]'));
      finalTexts.forEach((el, idx) => {
        if (isFreeform) return;
        const cs = getComputedStyle(el);
        const curSize = parseFloat(cs.fontSize) || 14;
        const tolY = Math.max(4, Math.round(curSize * 0.2));
        const rect = el.getBoundingClientRect();
        const isOutOfBounds = rect.right > 1272 || rect.bottom > 714 || rect.left < 6 || rect.top < 6;
        const isClipped = el.scrollHeight > el.clientHeight + tolY;
        if (isClipped || isOutOfBounds) {
          remainingOverflows++;
          warnings.push({
            elementId: 'text-' + idx,
            issue: isOutOfBounds
              ? '元素接近或超出画布安全边界 (' + Math.round(rect.right) + ', ' + Math.round(rect.bottom) + ')'
              : '文本框内容高度略微溢出 (' + el.scrollHeight + 'px > ' + el.clientHeight + 'px)',
            resolved: false,
          });
        }
      });

      const finalShapes = Array.from(document.querySelectorAll('[data-pptx-type="shape"]'));
      finalShapes.forEach((box, idx) => {
        if (isFreeform || box.getAttribute('data-pptx-skip-children') === 'true') return;
        if (box.scrollHeight > box.clientHeight + 4) {
          remainingOverflows++;
          warnings.push({
            elementId: 'shape-' + idx,
            issue: '卡片容器内容溢出 (' + box.scrollHeight + 'px > ' + box.clientHeight + 'px)',
            resolved: false,
          });
        }
      });

      let actualFontShrinkCount = 0;
      for (const el of finalTexts) {
        const sc = Number(el.getAttribute('data-sc-font-scale') || '1');
        if (Number.isFinite(sc) && sc < 0.85) {
          actualFontShrinkCount++;
        }
      }
      return { fixedCount, boxNudgeCount, actualFontShrinkCount, parentCardsExpanded, remainingOverflows, warnings, mutated };
    })()`)) as {
      fixedCount: number;
      boxNudgeCount: number;
      actualFontShrinkCount: number;
      parentCardsExpanded: number;
      remainingOverflows: number;
      warnings: Array<{ elementId: string; issue: string; resolved: boolean }>;
      mutated: Record<string, FreeformRepairMutation>;
    };

    // Persist repaired freeform geometry & scaled rich-text fontSizes directly back onto slide.freeform.elements!
    const rebuiltSvgPaths: Array<{ id: string; svgPath: string }> = [];
    if (shouldRepairFreeform && slide.freeform?.elements && repairStats.mutated) {
      const mutMap = repairStats.mutated;
      for (const el of slide.freeform.elements) {
        const m = mutMap[el.id];
        if (!m) continue;
        const prevW = el.w;
        const prevH = el.h;
        if (typeof m.x === 'number' && Number.isFinite(m.x)) el.x = m.x;
        if (typeof m.y === 'number' && Number.isFinite(m.y)) el.y = m.y;
        if (typeof m.w === 'number' && Number.isFinite(m.w)) el.w = m.w;
        if (typeof m.h === 'number' && Number.isFinite(m.h)) el.h = m.h;
        if (
          el.kind === 'shape' &&
          (el.w !== prevW || el.h !== prevH) &&
          rebuildAsymmetricSvgPathForElement(el, prevW, prevH) &&
          el.svgPath
        ) {
          rebuiltSvgPaths.push({ id: el.id, svgPath: el.svgPath });
        }
        if (el.kind === 'text') {
          if (typeof m.fontSizePx === 'number' && Number.isFinite(m.fontSizePx)) {
            el.fontSizePx = m.fontSizePx;
          }
          if (typeof m.lineHeightRatio === 'number' && Number.isFinite(m.lineHeightRatio)) {
            el.lineHeightRatio = m.lineHeightRatio;
          }
          if (el.paragraphs && el.paragraphs.length > 0) {
            const hasExplicitRunSizes = Boolean(
              m.runFontSizes && Object.keys(m.runFontSizes).length > 0,
            );
            el.paragraphs.forEach((para, pIdx) => {
              const patchedLh = m.paraLineHeights?.[String(pIdx)];
              if (typeof patchedLh === 'number' && Number.isFinite(patchedLh)) {
                para.lineHeightRatio = patchedLh;
              }
              para.runs.forEach((run, rIdx) => {
                const runKey = `${pIdx}:${rIdx}`;
                const exactRunFs = m.runFontSizes?.[runKey];
                if (typeof exactRunFs === 'number' && Number.isFinite(exactRunFs)) {
                  run.fontSizePx = exactRunFs;
                } else if (
                  !hasExplicitRunSizes &&
                  typeof m.fontScaleFactor === 'number' &&
                  m.fontScaleFactor > 0.2 &&
                  Math.abs(m.fontScaleFactor - 1) > 0.005 &&
                  typeof run.fontSizePx === 'number' &&
                  run.fontSizePx >= 10.5
                ) {
                  run.fontSizePx = Math.max(
                    10.5,
                    Number((run.fontSizePx * m.fontScaleFactor).toFixed(1)),
                  );
                }
              });
            });
          }
        }
      }
    }

    // Sync rebuilt asymmetric rounded-corner svgPaths into the live DOM before extraction & screenshot!
    if (rebuiltSvgPaths.length > 0) {
      await page.evaluate((patches: Array<{ id: string; svgPath: string }>) => {
        for (const patch of patches) {
          const nodes = document.querySelectorAll('[data-pptx-el-id]');
          for (const node of Array.from(nodes)) {
            if (node.getAttribute('data-pptx-el-id') !== patch.id) continue;
            node.setAttribute('data-pptx-svg-path', patch.svgPath);
            for (const p of Array.from(node.querySelectorAll('svg path'))) {
              p.setAttribute('d', patch.svgPath);
            }
          }
        }
      }, rebuiltSvgPaths);
    }

    const elements = (await page.evaluate(`(() => {
      function parseColorToHexAndAlpha(raw) {
        if (!raw) return { hex: '000000', alpha: 0 };
        const trimmed = raw.trim();
        if (trimmed.startsWith('#')) {
          const clean = trimmed.slice(1).toUpperCase();
          if (clean.length === 3) {
            return {
              hex: clean.split('').map((c) => c + c).join(''),
              alpha: 1,
            };
          }
          if (clean.length === 6) return { hex: clean, alpha: 1 };
          if (clean.length === 8) {
            return {
              hex: clean.slice(0, 6),
              alpha: parseInt(clean.slice(6, 8), 16) / 255,
            };
          }
        }
        const m = trimmed.match(/rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/i);
        if (m) {
          const toHex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0').toUpperCase();
          return {
            hex: toHex(Number(m[1])) + toHex(Number(m[2])) + toHex(Number(m[3])),
            alpha: m[4] !== undefined ? Number(m[4]) : 1,
          };
        }
        return { hex: '000000', alpha: 1 };
      }

      function cleanFontName(family) {
        const first = family.split(',')[0]?.replace(/['"]/g, '').trim();
        return first || 'Microsoft YaHei';
      }

      function extractRuns(rootEl) {
        const rootStyle = getComputedStyle(rootEl);
        const defaultSize = parseFloat(rootStyle.fontSize) || 14;
        const defaultBold = Number(rootStyle.fontWeight) >= 600 || rootStyle.fontWeight === 'bold';
        const defaultColor = parseColorToHexAndAlpha(rootStyle.color).hex;

        const runs = [];

        function walkInline(node, inheritedStyle) {
          if (node.nodeType === Node.TEXT_NODE) {
            const rawText = (node.textContent || '').replace(/\\s+/g, ' ');
            if (rawText) {
              const size = parseFloat(inheritedStyle.fontSize) || defaultSize;
              const bold = Number(inheritedStyle.fontWeight) >= 600 || inheritedStyle.fontWeight === 'bold';
              const colorHex = parseColorToHexAndAlpha(inheritedStyle.color).hex;
              runs.push({ text: rawText, fontSizePx: size, bold, colorHex });
            }
            return;
          }
          if (node.nodeType === Node.ELEMENT_NODE) {
            const elem = node;
            if (elem.tagName === 'BR') {
              runs.push({ text: '\\n', fontSizePx: defaultSize, bold: defaultBold, colorHex: defaultColor });
              return;
            }
            const cs = getComputedStyle(elem);
            for (const child of Array.from(elem.childNodes)) {
              walkInline(child, cs);
            }
          }
        }

        for (const child of Array.from(rootEl.childNodes)) {
          walkInline(child, rootStyle);
        }

        if (runs.length > 0) {
          runs[0].text = runs[0].text.replace(/^\\s+/, '');
          runs[runs.length - 1].text = runs[runs.length - 1].text.replace(/\\s+$/, '');
        }
        const filtered = runs.filter((r) => r.text.length > 0);
        const plainText = filtered.map((r) => r.text).join('');
        return { runs: filtered, plainText, defaultSize, defaultBold, defaultColor };
      }

      const results = [];
      let shapeCounter = 0;

      function walk(node) {
        if (!(node instanceof HTMLElement)) return;
        const pType = node.getAttribute('data-pptx-type');

        if (pType) {
          const rect = node.getBoundingClientRect();
          if (rect.width > 0.5 && rect.height > 0.5) {
            const cs = getComputedStyle(node);
            if (pType === 'image') {
              const src = node.getAttribute('src') || node.currentSrc || '';
              if (src) {
                results.push({
                  type: 'image',
                  x: rect.left,
                  y: rect.top,
                  w: rect.width,
                  h: rect.height,
                  src,
                  role: node.getAttribute('data-pptx-img-role') || 'illustration',
                  fit: node.getAttribute('data-pptx-fit') || 'cover',
                  radiusPx: Number(node.getAttribute('data-pptx-radius') || parseFloat(cs.borderRadius) || 0),
                  assetRef: node.getAttribute('data-pptx-asset-ref') || undefined,
                  svgMarkup: node.getAttribute('data-pptx-svg-markup') || undefined,
                });
              }
            } else if (pType === 'shape') {
              shapeCounter++;
              const fillParsed = parseColorToHexAndAlpha(
                node.getAttribute('data-pptx-fill') || cs.backgroundColor,
              );
              const attrAlpha = node.getAttribute('data-pptx-alpha');
              const fillAlpha = attrAlpha !== null ? Number(attrAlpha) : fillParsed.alpha;
              const borderAttr = node.getAttribute('data-pptx-border');
              const borderWidthAttr = node.getAttribute('data-pptx-border-width');
              const borderParsed = borderAttr
                ? parseColorToHexAndAlpha(borderAttr)
                : parseColorToHexAndAlpha(cs.borderColor);
              const borderWidthPx = borderWidthAttr
                ? Number(borderWidthAttr)
                : parseFloat(cs.borderTopWidth) || 0;

              const gFromAttr = node.getAttribute('data-pptx-gradient-from');
              const gToAttr = node.getAttribute('data-pptx-gradient-to');
              const stopsAttr = node.getAttribute('data-pptx-gradient-stops');
              const borderStopsAttr = node.getAttribute('data-pptx-border-gradient-stops');
              const shadowAttr = node.getAttribute('data-pptx-shadow');
              const bottomGlowHexAttr = node.getAttribute('data-pptx-bottom-glow-hex');
              const bottomGlowAlphaAttr = node.getAttribute('data-pptx-bottom-glow-alpha');
              let gradientStops = undefined;
              let borderGradientStops = undefined;
              let shadow = undefined;
              if (stopsAttr) {
                try { gradientStops = JSON.parse(stopsAttr); } catch {}
              }
              if (borderStopsAttr) {
                try { borderGradientStops = JSON.parse(borderStopsAttr); } catch {}
              }
              if (shadowAttr) {
                try { shadow = JSON.parse(shadowAttr); } catch {}
              }

              results.push({
                type: 'shape',
                shapeId: 'shape_' + shapeCounter,
                shapeKind: node.getAttribute('data-pptx-shape-kind') || undefined,
                svgPath: node.getAttribute('data-pptx-svg-path') || undefined,
                svgMarkup: node.getAttribute('data-pptx-svg-markup') || undefined,
                x: rect.left,
                y: rect.top,
                w: rect.width,
                h: rect.height,
                fillHex: fillParsed.hex,
                fillAlpha: Number.isFinite(fillAlpha) ? fillAlpha : 1,
                borderHex: borderWidthPx > 0 && (borderAttr || parseFloat(cs.borderTopWidth) > 0) ? borderParsed.hex : undefined,
                borderWidthPx: borderWidthPx > 0 ? borderWidthPx : undefined,
                radiusPx: Number(node.getAttribute('data-pptx-radius') || parseFloat(cs.borderRadius) || 0),
                gradientFrom: gFromAttr ? parseColorToHexAndAlpha(gFromAttr).hex : undefined,
                gradientTo: gToAttr ? parseColorToHexAndAlpha(gToAttr).hex : undefined,
                gradientAngle: node.getAttribute('data-pptx-gradient-angle') !== null
                  ? Number(node.getAttribute('data-pptx-gradient-angle'))
                  : 90,
                gradientStops,
                surfacePreset: node.getAttribute('data-pptx-surface-preset') || undefined,
                borderGradientStops,
                borderGradientAngle: node.getAttribute('data-pptx-border-gradient-angle') !== null
                  ? Number(node.getAttribute('data-pptx-border-gradient-angle'))
                  : undefined,
                specularHighlight: node.getAttribute('data-pptx-specular-highlight') === 'true' ? true : undefined,
                bottomGlowHex: bottomGlowHexAttr ? parseColorToHexAndAlpha(bottomGlowHexAttr).hex : undefined,
                bottomGlowAlpha: bottomGlowAlphaAttr !== null ? Number(bottomGlowAlphaAttr) : undefined,
                shadow,
              });
            } else if (pType === 'line') {
              const strokeParsed = parseColorToHexAndAlpha(
                node.getAttribute('data-pptx-stroke') || '#D4AF37',
              );
              const lineAlphaAttr = node.getAttribute('data-pptx-alpha');
              results.push({
                type: 'line',
                x: rect.left,
                y: rect.top,
                w: rect.width,
                h: rect.height,
                strokeHex: strokeParsed.hex,
                strokeWidthPx: Number(node.getAttribute('data-pptx-stroke-width') || 2),
                alpha: lineAlphaAttr !== null ? Number(lineAlphaAttr) : strokeParsed.alpha,
                lineStyle: node.getAttribute('data-pptx-line-style') || 'solid',
                lineDirection: node.getAttribute('data-pptx-line-dir') || 'horizontal',
                startArrow: node.getAttribute('data-pptx-arrow-start') || 'none',
                endArrow: node.getAttribute('data-pptx-arrow-end') || 'none',
              });
            } else if (pType === 'text') {
              const { runs, plainText, defaultSize, defaultBold, defaultColor } = extractRuns(node);
              if (plainText.length > 0) {
                const lh = parseFloat(cs.lineHeight);
                const lineHeightRatio =
                  Number.isFinite(lh) && defaultSize > 0
                    ? Math.max(1.05, Math.min(2.0, lh / defaultSize))
                    : 1.35;
                const alignAttr = node.getAttribute('data-pptx-align');
                const align =
                  alignAttr === 'center' || alignAttr === 'right' || alignAttr === 'left'
                    ? alignAttr
                    : cs.textAlign === 'center' || cs.textAlign === 'right'
                      ? cs.textAlign
                      : 'left';
                const valignAttr = node.getAttribute('data-pptx-valign');
                const valign =
                  valignAttr === 'middle' || valignAttr === 'bottom' || valignAttr === 'top'
                    ? valignAttr
                    : 'top';

                results.push({
                  type: 'text',
                  role: node.getAttribute('data-pptx-role') || 'body',
                  x: rect.left,
                  y: rect.top,
                  w: rect.width,
                  h: rect.height,
                  runs,
                  plainText,
                  fontFamily: cleanFontName(cs.fontFamily),
                  fontSizePx: defaultSize,
                  bold: defaultBold,
                  colorHex: defaultColor,
                  alpha: parseColorToHexAndAlpha(cs.color).alpha,
                  lineHeightRatio,
                  align,
                  valign,
                });
              }
            } else if (pType === 'chart') {
              results.push({
                type: 'chart',
                elementId: node.getAttribute('data-pptx-el-id') || undefined,
                x: rect.left,
                y: rect.top,
                w: rect.width,
                h: rect.height,
              });
            } else if (pType === 'table') {
              results.push({
                type: 'table',
                elementId: node.getAttribute('data-pptx-el-id') || undefined,
                x: rect.left,
                y: rect.top,
                w: rect.width,
                h: rect.height,
              });
            }
          }
        }

        if (node.getAttribute('data-pptx-skip-children') === 'true') {
          return;
        }
        for (const child of Array.from(node.children)) {
          walk(child);
        }
      }

      const root = document.querySelector('.slide-root');
      if (root) {
        walk(root);
      }
      return results;
    })()`)) as unknown as MeasuredElement[];

    let screenshotBase64: string | undefined;
    if (wantShot) {
      const shot = await page.screenshot({ type: 'png' });
      screenshotBase64 = shot.toString('base64');
    }

    return {
      elements: elements as unknown as MeasuredElement[],
      audit: {
        slideId: slide.id,
        slideIndex,
        overflowFixedCount: repairStats.fixedCount,
        remainingOverflows: repairStats.remainingOverflows,
        warnings: repairStats.warnings as LayoutAuditWarning[],
      },
      screenshotBase64,
      parentCardsExpanded: repairStats.parentCardsExpanded,
      actualFontShrinkCount: repairStats.actualFontShrinkCount,
      boxNudgeCount: repairStats.boxNudgeCount,
    };
  });
}
