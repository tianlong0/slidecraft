'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Layers, Lock, Trash2, Type } from 'lucide-react';
import {
  buildBottomGlowGradientCss,
  buildCssFontStack,
  buildFreeformElementTransformCss,
  buildFreeformShapeBackgroundCss,
  buildFreeformShapeShadowCss,
  buildSvgDropShadowFilterCss,
  buildGradientStopsCss,
  computeCoverSrcRect,
  hexToRgba,
  readRasterImageDimensions,
  resolveBottomGlowHeight,
  resolveConnectorSvgPath,
  resolveElementAssetSrc,
  resolveFreeformShapePath,
  resolveGlassMaterial,
  resolveMasterTemplateElements,
  resolveTextPadding,
  resolveTextWeight,
  shouldShowMasterChrome,
} from '@/lib/renderer/slide-html';
import { renderSvgChartPreview, shouldShowInlineChartTitle } from '@/lib/renderer/svg-chart';
import type {
  DeckAssetLibrary,
  DesignSystem,
  FreeformElement,
  RichTextRun,
  SlideSpec,
} from '@/lib/schema/slide-spec';
import type { FreeformLiveCraftView } from '@/components/LiveCraftingOverlay';

export type { FreeformLiveCraftView };

interface FreeformCanvasEditorProps {
  slide: SlideSpec;
  designSystem: DesignSystem;
  slideIndex?: number;
  totalSlides?: number;
  deckTitle?: string;
  assets?: DeckAssetLibrary;
  scale: number;
  selectedIds: string[];
  onSelectedIdsChange: (ids: string[]) => void;
  showOriginalOverlay: boolean;
  onChange: (updated: SlideSpec, coalesce?: boolean) => void;
  onMasterChromeTextCommit?: (elId: string, nextText: string) => void;
  onMasterChromePatch?: (elId: string, patch: Partial<FreeformElement>, coalesce?: boolean) => void;
  onMasterChromeDelete?: (elId: string) => void;
  onDetachMasterChrome?: (focusElId?: string) => void;
  onCopyPasteFeedback?: (msg: string) => void;
  onRequestInspector?: (el: FreeformElement) => void;
  readOnly?: boolean;
  liveGhostUnderlayUrl?: string;
  liveCraftView?: FreeformLiveCraftView;
}

type DragMode =
  | {
      kind: 'move';
      startX: number;
      startY: number;
      items: Array<{ id: string; origX: number; origY: number; w: number; h: number }>;
      clickedId: string;
      clickedGroupId?: string;
      moved: boolean;
    }
  | {
      kind: 'resize';
      id: string;
      handle: 'nw' | 'ne' | 'sw' | 'se';
      startX: number;
      startY: number;
      origX: number;
      origY: number;
      origW: number;
      origH: number;
    }
  | {
      kind: 'master-move';
      id: string;
      startX: number;
      startY: number;
      origX: number;
      origY: number;
      moved: boolean;
    }
  | {
      kind: 'master-resize';
      id: string;
      handle: 'nw' | 'ne' | 'sw' | 'se';
      startX: number;
      startY: number;
      origX: number;
      origY: number;
      origW: number;
      origH: number;
    }
  | {
      kind: 'marquee';
      startCanvasX: number;
      startCanvasY: number;
      curCanvasX: number;
      curCanvasY: number;
      additive: boolean;
      baseSelectedIds: string[];
    };

// Module-level clipboard so elements can be copied/pasted within or across slides
let canvasElementClipboard: FreeformElement[] = [];

const SNAP_THRESHOLD_PX = 5;

function flattenRichText(el: FreeformElement): string {
  if (el.paragraphs && el.paragraphs.length > 0) {
    return el.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join('\n');
  }
  return el.text || '';
}

function buildReactTextShadow(
  shadow?: FreeformElement['textShadow'],
  glow?: FreeformElement['textGlow'],
): string | undefined {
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
  return parts.length > 0 ? parts.join(', ') : undefined;
}

function buildReactRunStyle(
  run: RichTextRun,
  parentEl: FreeformElement,
  ds: DesignSystem,
): React.CSSProperties {
  const fs = run.fontSizePx ?? parentEl.fontSizePx ?? 18;
  const fw = resolveTextWeight({
    fontWeight:
      run.fontWeight ??
      (run.bold !== undefined ? (run.bold ? 700 : 400) : parentEl.fontWeight),
    bold: run.bold ?? parentEl.bold,
  });
  const deco: string[] = [];
  if (run.underline ?? parentEl.underline) deco.push('underline');
  if (run.strike ?? parentEl.strike) deco.push('line-through');
  const ls = run.letterSpacingPx ?? parentEl.letterSpacingPx;
  const baseShift = run.baselineShiftPct ?? parentEl.baselineShiftPct;
  const hl = run.highlightHex ?? parentEl.highlightHex;
  const grad = run.gradient ?? parentEl.textGradient;
  const stroke = run.textStroke ?? parentEl.textStroke;
  const textShadow = buildReactTextShadow(
    run.shadow ?? parentEl.textShadow,
    run.glow ?? parentEl.textGlow,
  );
  const baseColor = run.colorHex ?? parentEl.colorHex ?? ds.palette.textPrimary;
  const color =
    run.alpha !== undefined && run.alpha < 1 ? hexToRgba(baseColor, run.alpha) : baseColor;

  const style: React.CSSProperties = {
    fontSize: `${fs}px`,
    fontWeight: fw,
    fontStyle:
      (run.italic ?? parentEl.italic)
        ? 'italic'
        : run.italic === false && parentEl.italic
          ? 'normal'
          : undefined,
    textDecoration: deco.length > 0 ? deco.join(' ') : undefined,
    letterSpacing: ls !== undefined && Math.abs(ls) > 0.01 ? `${ls}px` : undefined,
    ...(baseShift !== undefined && Math.abs(baseShift) > 0.5
      ? {
          position: 'relative',
          verticalAlign: 'baseline',
          top: `${(-baseShift * 0.01).toFixed(2)}em`,
        }
      : {}),
    ...(hl ? { background: hl, padding: '0 2px', borderRadius: '2px' } : {}),
    ...(grad && grad.stops.length >= 2
      ? {
          background: buildGradientStopsCss(grad.stops, grad.angleDeg ?? 180),
          WebkitBackgroundClip: 'text',
          backgroundClip: 'text',
          WebkitTextFillColor: 'transparent',
          display: 'inline-block',
        }
      : { color }),
    ...(stroke
      ? {
          WebkitTextStroke: `${stroke.widthPx}px ${hexToRgba(stroke.colorHex, stroke.alpha ?? 1)}`,
          paintOrder: 'stroke fill',
        }
      : {}),
    ...(textShadow ? { textShadow } : {}),
    ...(run.fontFamily
      ? {
          fontFamily: buildCssFontStack(run.fontFamily, ds),
        }
      : {}),
  };
  return style;
}

function renderReactRichTextBody(
  el: FreeformElement,
  ds: DesignSystem,
  typingLimit?: { maxChars: number; showCaret: boolean },
): React.ReactNode {
  const defaultAlign = el.align || 'left';
  const defaultLh = el.lineHeightRatio ?? 1.32;
  const caretNode = typingLimit?.showCaret ? (
    <span
      data-testid="live-typing-caret"
      aria-hidden="true"
      style={{
        display: 'inline-block',
        width: '2px',
        height: '1em',
        marginLeft: '1px',
        verticalAlign: '-0.12em',
        backgroundColor: '#0071E3',
        boxShadow: '0 0 6px rgba(0, 113, 227, 0.55)',
        animation: 'scLiveCaretBlink 0.72s steps(2, start) infinite',
      }}
    />
  ) : null;

  if (el.paragraphs && el.paragraphs.length > 0) {
    if (typingLimit) {
      let remaining = Math.max(0, Math.floor(typingLimit.maxChars));
      const renderedParas: Array<{
        pIdx: number;
        para: NonNullable<FreeformElement['paragraphs']>[number];
        slicedRuns: Array<{ run: RichTextRun; rIdx: number; text: string }>;
      }> = [];

      for (let pIdx = 0; pIdx < el.paragraphs.length; pIdx++) {
        if (pIdx > 0 && remaining <= 0) break;
        const para = el.paragraphs[pIdx];
        const slicedRuns: Array<{ run: RichTextRun; rIdx: number; text: string }> = [];
        for (let rIdx = 0; rIdx < para.runs.length; rIdx++) {
          const run = para.runs[rIdx];
          if (remaining <= 0) {
            if (pIdx === 0 && rIdx === 0) {
              slicedRuns.push({ run, rIdx, text: '' });
            }
            break;
          }
          const chars = Array.from(run.text || '');
          const take = Math.min(chars.length, remaining);
          remaining -= take;
          slicedRuns.push({ run, rIdx, text: chars.slice(0, take).join('') });
        }
        renderedParas.push({ pIdx, para, slicedRuns });
        if (pIdx < el.paragraphs.length - 1 && remaining > 0) {
          remaining -= 1;
        }
      }

      return renderedParas.map(({ pIdx, para, slicedRuns }, idxInVisible) => {
        const isLastVisiblePara = idxInVisible === renderedParas.length - 1;
        const pAlign = para.align || defaultAlign;
        const pLh = para.lineHeightRatio ?? defaultLh;
        const mb = para.spaceAfterPx ?? (pIdx < (el.paragraphs?.length ?? 0) - 1 ? 2 : 0);
        const mt = para.spaceBeforePx ?? 0;
        return (
          <div
            key={pIdx}
            style={{
              textAlign: pAlign,
              lineHeight: pLh,
              marginTop: `${mt}px`,
              marginBottom: `${mb}px`,
              ...(para.indentLeftPx && para.indentLeftPx > 0
                ? { paddingLeft: `${Math.round(para.indentLeftPx)}px` }
                : {}),
            }}
          >
            {para.bullet && para.bullet !== 'none' && (
              <span style={{ marginRight: '6px', opacity: 0.88 }}>
                {para.bullet === 'disc' ? '•' : para.bullet === 'dash' ? '–' : `${pIdx + 1}.`}
              </span>
            )}
            {slicedRuns.length > 0
              ? slicedRuns.map(({ run, rIdx, text }) => {
                  const nextHangingIndent =
                    pIdx === 0 && (el.paragraphs?.[1]?.indentLeftPx ?? 0) >= 24
                      ? Math.round(el.paragraphs![1].indentLeftPx!)
                      : 0;
                  const isHangingLead =
                    nextHangingIndent > 0 &&
                    rIdx === 0 &&
                    para.runs.length >= 2 &&
                    /^(?:[•·●▪▫]\s*|0?\d{1,2}[\s.、:：]*)$/.test((run.text || '').trim());
                  return (
                    <span
                      key={rIdx}
                      style={{
                        ...buildReactRunStyle(run, el, ds),
                        ...(isHangingLead
                          ? { display: 'inline-block', minWidth: `${nextHangingIndent}px` }
                          : {}),
                      }}
                    >
                      {text}
                    </span>
                  );
                })
              : '\u00A0'}
            {isLastVisiblePara ? caretNode : null}
          </div>
        );
      });
    }

    return el.paragraphs.map((para, pIdx) => {
      const pAlign = para.align || defaultAlign;
      const pLh = para.lineHeightRatio ?? defaultLh;
      const mb = para.spaceAfterPx ?? (pIdx < (el.paragraphs?.length ?? 0) - 1 ? 2 : 0);
      const mt = para.spaceBeforePx ?? 0;
      return (
        <div
          key={pIdx}
          style={{
            textAlign: pAlign,
            lineHeight: pLh,
            marginTop: `${mt}px`,
            marginBottom: `${mb}px`,
            ...(para.indentLeftPx && para.indentLeftPx > 0
              ? { paddingLeft: `${Math.round(para.indentLeftPx)}px` }
              : {}),
          }}
        >
          {para.bullet && para.bullet !== 'none' && (
            <span style={{ marginRight: '6px', opacity: 0.88 }}>
              {para.bullet === 'disc' ? '•' : para.bullet === 'dash' ? '–' : `${pIdx + 1}.`}
            </span>
          )}
          {para.runs.length > 0
            ? para.runs.map((run, rIdx) => {
                const nextHangingIndent =
                  pIdx === 0 && (el.paragraphs?.[1]?.indentLeftPx ?? 0) >= 24
                    ? Math.round(el.paragraphs![1].indentLeftPx!)
                    : 0;
                const isHangingLead =
                  nextHangingIndent > 0 &&
                  rIdx === 0 &&
                  para.runs.length >= 2 &&
                  /^(?:[•·●▪▫]\s*|0?\d{1,2}[\s.、:：]*)$/.test((run.text || '').trim());
                return (
                  <span
                    key={rIdx}
                    style={{
                      ...buildReactRunStyle(run, el, ds),
                      ...(isHangingLead
                        ? { display: 'inline-block', minWidth: `${nextHangingIndent}px` }
                        : {}),
                    }}
                  >
                    {run.text}
                  </span>
                );
              })
            : '\u00A0'}
        </div>
      );
    });
  }

  const rawText = el.text || '';
  const displayText = typingLimit
    ? Array.from(rawText).slice(0, Math.max(0, Math.floor(typingLimit.maxChars))).join('')
    : rawText;

  const needsInnerSpan = Boolean(
    el.textGradient ||
      el.textStroke ||
      el.highlightHex ||
      (el.baselineShiftPct && Math.abs(el.baselineShiftPct) > 0.5),
  );
  if (needsInnerSpan) {
    const syntheticRun: RichTextRun = {
      text: displayText,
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
    return (
      <span>
        <span style={buildReactRunStyle(syntheticRun, el, ds)}>{displayText}</span>
        {caretNode}
      </span>
    );
  }
  if (typingLimit) {
    return (
      <span>
        {displayText}
        {caretNode}
      </span>
    );
  }
  return el.text;
}

function resolveLiveDrawScales(
  el: FreeformElement,
  progress: number,
): { sx: number; sy: number } {
  const p = Math.max(0.06, Math.min(1, progress));
  if (el.kind === 'line' || el.kind === 'connector') {
    if (el.h <= 10 && el.w > el.h * 2) return { sx: p, sy: 1 };
    if (el.w <= 10 && el.h > el.w * 2) return { sx: 1, sy: p };
  }
  return { sx: p, sy: p };
}

export function FreeformCanvasEditor({
  slide,
  designSystem,
  slideIndex = 0,
  totalSlides = 1,
  deckTitle,
  assets,
  scale,
  selectedIds,
  onSelectedIdsChange,
  showOriginalOverlay,
  onChange,
  onMasterChromeTextCommit,
  onMasterChromePatch,
  onMasterChromeDelete,
  onDetachMasterChrome,
  onCopyPasteFeedback,
  onRequestInspector,
  readOnly = false,
  liveGhostUnderlayUrl,
  liveCraftView,
}: FreeformCanvasEditorProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [selectedMasterId, setSelectedMasterId] = useState<string | null>(null);
  const [editingMasterId, setEditingMasterId] = useState<string | null>(null);
  const [editingMasterDraft, setEditingMasterDraft] = useState<string>('');
  const [hoveredMasterId, setHoveredMasterId] = useState<string | null>(null);
  const [snapGuides, setSnapGuides] = useState<{ x: number | null; y: number | null }>({
    x: null,
    y: null,
  });
  const [marqueeRect, setMarqueeRect] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);
  const dragRef = useRef<DragMode | null>(null);

  const canEditMaster =
    !readOnly && Boolean(onMasterChromeTextCommit || onMasterChromePatch || onDetachMasterChrome);

  useEffect(() => {
    setSelectedMasterId(null);
    setEditingMasterId(null);
    setEditingTextId(null);
    if (readOnly) {
      dragRef.current = null;
      setHoveredMasterId(null);
      setSnapGuides({ x: null, y: null });
      setMarqueeRect(null);
    }
  }, [slide.id, readOnly]);

  useEffect(() => {
    if (selectedIds.length > 0) {
      setSelectedMasterId(null);
      setEditingMasterId(null);
    }
  }, [selectedIds]);

  const ff = slide.freeform || {
    backgroundColor: designSystem.palette.bg,
    elements: [],
  };

  const showMasterChrome = shouldShowMasterChrome(slide, designSystem);
  const resolvedMasterTemplate = useMemo(
    () =>
      showMasterChrome
        ? resolveMasterTemplateElements(slide, designSystem, slideIndex, totalSlides, deckTitle)
        : null,
    [showMasterChrome, slide, designSystem, slideIndex, totalSlides, deckTitle],
  );
  const masterElements = useMemo(
    () =>
      resolvedMasterTemplate
        ? [...resolvedMasterTemplate.allElements].sort((a, b) => (a.zIndex ?? 800) - (b.zIndex ?? 800))
        : [],
    [resolvedMasterTemplate],
  );
  const selectedMasterEl = useMemo(
    () => (selectedMasterId ? masterElements.find((el) => el.id === selectedMasterId) || null : null),
    [masterElements, selectedMasterId],
  );

  const elements = useMemo(
    () => [...(ff.elements || [])].sort((a, b) => (a.zIndex ?? 1) - (b.zIndex ?? 1)),
    [ff.elements],
  );
  const visibleElements = useMemo(
    () => elements.filter((el) => !el.hidden),
    [elements],
  );

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedElements = useMemo(
    () => visibleElements.filter((el) => selectedSet.has(el.id)),
    [visibleElements, selectedSet],
  );

  const getSelectionUnit = (el: FreeformElement): string[] => {
    if (el.groupId) {
      const groupedIds = visibleElements
        .filter((other) => other.groupId === el.groupId && !other.locked)
        .map((other) => other.id);
      if (groupedIds.length > 0) return groupedIds;
    }
    return [el.id];
  };

  const updateElements = (nextEls: FreeformElement[], coalesce = true) => {
    onChange(
      {
        ...slide,
        freeform: {
          ...ff,
          elements: nextEls,
        },
      },
      coalesce,
    );
  };

  const updateOne = (id: string, patch: Partial<FreeformElement>, coalesce = true) => {
    updateElements(
      ff.elements.map((e) => (e.id === id ? { ...e, ...patch } : e)),
      coalesce,
    );
  };

  const toCanvasCoords = (clientX: number, clientY: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    const safeScale = Math.max(0.15, scale);
    return {
      x: (clientX - rect.left) / safeScale,
      y: (clientY - rect.top) / safeScale,
    };
  };

  useEffect(() => {
    const handleMove = (ev: PointerEvent) => {
      if (readOnly) return;
      const d = dragRef.current;
      if (!d) return;
      const safeScale = Math.max(0.15, scale);

      if (d.kind === 'marquee') {
        const pt = toCanvasCoords(ev.clientX, ev.clientY);
        d.curCanvasX = pt.x;
        d.curCanvasY = pt.y;
        const dist = Math.hypot(pt.x - d.startCanvasX, pt.y - d.startCanvasY);
        if (dist > 4) {
          const mx = Math.min(d.startCanvasX, pt.x);
          const my = Math.min(d.startCanvasY, pt.y);
          const mw = Math.abs(pt.x - d.startCanvasX);
          const mh = Math.abs(pt.y - d.startCanvasY);
          setMarqueeRect({ x: mx, y: my, w: mw, h: mh });

          const matched = new Set<string>(d.additive ? d.baseSelectedIds : []);
          for (const el of visibleElements) {
            if (el.locked) continue;
            const overlaps =
              el.x < mx + mw && el.x + el.w > mx && el.y < my + mh && el.y + el.h > my;
            if (overlaps) {
              for (const uid of getSelectionUnit(el)) matched.add(uid);
            }
          }
          onSelectedIdsChange(Array.from(matched));
        }
        return;
      }

      const rawDx = (ev.clientX - d.startX) / safeScale;
      const rawDy = (ev.clientY - d.startY) / safeScale;

      if (d.kind === 'move') {
        if (Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) > 2) {
          d.moved = true;
        }
        if (d.items.length === 0) return;

        const baseMinX = Math.min(...d.items.map((it) => it.origX));
        const baseMaxX = Math.max(...d.items.map((it) => it.origX + it.w));
        const baseMinY = Math.min(...d.items.map((it) => it.origY));
        const baseMaxY = Math.max(...d.items.map((it) => it.origY + it.h));

        const dragLeft = baseMinX + rawDx;
        const dragRight = baseMaxX + rawDx;
        const dragCx = (dragLeft + dragRight) / 2;
        const dragTop = baseMinY + rawDy;
        const dragBottom = baseMaxY + rawDy;
        const dragCy = (dragTop + dragBottom) / 2;

        const movingSet = new Set(d.items.map((it) => it.id));
        const refXs: number[] = [640, 54, 1226];
        const refYs: number[] = [360, 66, 674];
        for (const other of visibleElements) {
          if (movingSet.has(other.id)) continue;
          refXs.push(other.x, other.x + other.w / 2, other.x + other.w);
          refYs.push(other.y, other.y + other.h / 2, other.y + other.h);
        }

        let bestSnapDx = 0;
        let bestDistX = SNAP_THRESHOLD_PX + 0.001;
        let guideX: number | null = null;
        for (const edge of [dragLeft, dragCx, dragRight]) {
          for (const rx of refXs) {
            const diff = Math.abs(edge - rx);
            if (diff < bestDistX) {
              bestDistX = diff;
              bestSnapDx = rx - edge;
              guideX = Math.round(rx);
            }
          }
        }

        let bestSnapDy = 0;
        let bestDistY = SNAP_THRESHOLD_PX + 0.001;
        let guideY: number | null = null;
        for (const edge of [dragTop, dragCy, dragBottom]) {
          for (const ry of refYs) {
            const diff = Math.abs(edge - ry);
            if (diff < bestDistY) {
              bestDistY = diff;
              bestSnapDy = ry - edge;
              guideY = Math.round(ry);
            }
          }
        }

        setSnapGuides({ x: guideX, y: guideY });

        const finalDx = Math.round(rawDx + (guideX !== null ? bestSnapDx : 0));
        const finalDy = Math.round(rawDy + (guideY !== null ? bestSnapDy : 0));
        const posById = new Map(
          d.items.map((it) => [
            it.id,
            {
              x: Math.max(-80, Math.min(1260, it.origX + finalDx)),
              y: Math.max(-40, Math.min(705, it.origY + finalDy)),
            },
          ]),
        );

        updateElements(
          ff.elements.map((el) => {
            const pos = posById.get(el.id);
            return pos ? { ...el, x: pos.x, y: pos.y } : el;
          }),
          true,
        );
      } else if (d.kind === 'master-move') {
        if (Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) > 2) {
          d.moved = true;
        }
        const nx = Math.max(0, Math.min(1260, Math.round(d.origX + rawDx)));
        const ny = Math.max(0, Math.min(716, Math.round(d.origY + rawDy)));
        onMasterChromePatch?.(d.id, { x: nx, y: ny }, true);
      } else if (d.kind === 'master-resize') {
        let x = d.origX;
        let y = d.origY;
        let w = d.origW;
        let h = d.origH;
        if (d.handle.includes('e')) {
          w = Math.max(16, Math.round(d.origW + rawDx));
        }
        if (d.handle.includes('s')) {
          h = Math.max(1, Math.round(d.origH + rawDy));
        }
        if (d.handle.includes('w')) {
          const nw = Math.max(16, Math.round(d.origW - rawDx));
          x = Math.round(d.origX + (d.origW - nw));
          w = nw;
        }
        if (d.handle.includes('n')) {
          const nh = Math.max(1, Math.round(d.origH - rawDy));
          y = Math.round(d.origY + (d.origH - nh));
          h = nh;
        }
        onMasterChromePatch?.(d.id, { x, y, w, h }, true);
      } else {
        setSnapGuides({ x: null, y: null });
        let x = d.origX;
        let y = d.origY;
        let w = d.origW;
        let h = d.origH;
        if (d.handle.includes('e')) {
          w = Math.max(24, Math.round(d.origW + rawDx));
        }
        if (d.handle.includes('s')) {
          h = Math.max(16, Math.round(d.origH + rawDy));
        }
        if (d.handle.includes('w')) {
          const nw = Math.max(24, Math.round(d.origW - rawDx));
          x = Math.round(d.origX + (d.origW - nw));
          w = nw;
        }
        if (d.handle.includes('n')) {
          const nh = Math.max(16, Math.round(d.origH - rawDy));
          y = Math.round(d.origY + (d.origH - nh));
          h = nh;
        }
        updateOne(d.id, { x, y, w, h }, true);
      }
    };

    const handleUp = (ev: PointerEvent) => {
      if (readOnly) return;
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = null;
      setSnapGuides({ x: null, y: null });
      setMarqueeRect(null);

      if (d.kind === 'marquee') {
        const pt = toCanvasCoords(ev.clientX, ev.clientY);
        const dist = Math.hypot(pt.x - d.startCanvasX, pt.y - d.startCanvasY);
        if (dist <= 4 && !d.additive) {
          onSelectedIdsChange([]);
          setEditingTextId(null);
          setSelectedMasterId(null);
          setEditingMasterId(null);
        }
      } else if (d.kind === 'move' && !d.moved && !ev.shiftKey) {
        if (!d.clickedGroupId && selectedIds.length > 1 && selectedSet.has(d.clickedId)) {
          onSelectedIdsChange([d.clickedId]);
        }
      }
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (readOnly) return;
      if (editingTextId || editingMasterId) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const activeTag = (activeEl?.tagName || '').toLowerCase();
      if (
        activeTag === 'input' ||
        activeTag === 'textarea' ||
        activeTag === 'select' ||
        activeEl?.isContentEditable
      ) {
        return;
      }

      if (selectedMasterEl && selectedIds.length === 0) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setSelectedMasterId(null);
          setEditingMasterId(null);
          return;
        }
        if (e.key === 'Enter' && selectedMasterEl.kind === 'text' && onMasterChromeTextCommit) {
          e.preventDefault();
          setEditingMasterId(selectedMasterEl.id);
          setEditingMasterDraft(flattenRichText(selectedMasterEl));
          return;
        }
        if ((e.key === 'Delete' || e.key === 'Backspace') && onMasterChromeDelete) {
          e.preventDefault();
          onMasterChromeDelete(selectedMasterEl.id);
          setSelectedMasterId(null);
          return;
        }
        if (
          (e.key === 'ArrowLeft' ||
            e.key === 'ArrowRight' ||
            e.key === 'ArrowUp' ||
            e.key === 'ArrowDown') &&
          onMasterChromePatch
        ) {
          e.preventDefault();
          const step = e.shiftKey ? 8 : 1;
          const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
          const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
          onMasterChromePatch(
            selectedMasterEl.id,
            {
              x: Math.max(0, Math.min(1260, Math.round(selectedMasterEl.x + dx))),
              y: Math.max(0, Math.min(716, Math.round(selectedMasterEl.y + dy))),
            },
            true,
          );
          return;
        }
      }

      const key = e.key.toLowerCase();

      // Paste does not require a current selection
      if ((e.ctrlKey || e.metaKey) && key === 'v' && canvasElementClipboard.length > 0) {
        e.preventDefault();
        const maxZ = elements.reduce((m, el) => Math.max(m, el.zIndex ?? 1), 0);
        const groupMap = new Map<string, string>();
        const ts = Date.now().toString(36);
        const pasted = canvasElementClipboard.map((orig, idx) => {
          const clone: FreeformElement = JSON.parse(JSON.stringify(orig));
          clone.id = `${clone.kind}_${ts}_${idx}`;
          clone.locked = false;
          clone.hidden = false;
          clone.x = Math.min(1220, Math.round(clone.x + 20));
          clone.y = Math.min(680, Math.round(clone.y + 20));
          clone.zIndex = maxZ + 1 + idx;
          if (clone.groupId) {
            if (!groupMap.has(clone.groupId)) {
              groupMap.set(clone.groupId, `grp_${ts}_${groupMap.size + 1}`);
            }
            clone.groupId = groupMap.get(clone.groupId);
          }
          return clone;
        });
        updateElements([...ff.elements, ...pasted], false);
        onSelectedIdsChange(pasted.map((p) => p.id));
        onCopyPasteFeedback?.(`已粘贴 ${pasted.length} 个图层`);
        return;
      }

      if (selectedIds.length === 0) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        onSelectedIdsChange([]);
        return;
      }

      const selectedUnlocked = selectedElements.filter((el) => !el.locked);

      if ((e.ctrlKey || e.metaKey) && key === 'c' && selectedElements.length > 0) {
        e.preventDefault();
        canvasElementClipboard = selectedElements.map((el) => JSON.parse(JSON.stringify(el)));
        onCopyPasteFeedback?.(`已复制 ${canvasElementClipboard.length} 个图层，可按 Ctrl+V 粘贴`);
        return;
      }

      if ((e.ctrlKey || e.metaKey) && key === 'g') {
        e.preventDefault();
        if (e.shiftKey) {
          updateElements(
            ff.elements.map((el) =>
              selectedSet.has(el.id) ? { ...el, groupId: undefined } : el,
            ),
            false,
          );
          onCopyPasteFeedback?.('已取消组合');
        } else if (selectedUnlocked.length >= 2) {
          const newGid = `grp_${Date.now().toString(36)}`;
          const unlockedIds = new Set(selectedUnlocked.map((el) => el.id));
          updateElements(
            ff.elements.map((el) =>
              unlockedIds.has(el.id) ? { ...el, groupId: newGid } : el,
            ),
            false,
          );
          onCopyPasteFeedback?.(`已将 ${selectedUnlocked.length} 个图层组合`);
        }
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedUnlocked.length === 0) return;
        e.preventDefault();
        const delIds = new Set(selectedUnlocked.map((el) => el.id));
        updateElements(
          ff.elements.filter((el) => !delIds.has(el.id)),
          false,
        );
        onSelectedIdsChange([]);
        return;
      }

      if (
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown'
      ) {
        if (selectedUnlocked.length === 0) return;
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        const moveIds = new Set(selectedUnlocked.map((el) => el.id));
        updateElements(
          ff.elements.map((el) =>
            moveIds.has(el.id)
              ? {
                  ...el,
                  x: Math.max(-80, Math.min(1260, Math.round(el.x + dx))),
                  y: Math.max(-40, Math.min(705, Math.round(el.y + dy))),
                }
              : el,
          ),
          true,
        );
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const stageW = Math.max(320, Math.round(1280 * scale));
  const stageH = Math.max(180, Math.round(720 * scale));
  const isLiveCraftMode = Boolean(readOnly && liveCraftView);
  const effectiveSnapGuides =
    isLiveCraftMode && liveCraftView?.snapGuides ? liveCraftView.snapGuides : snapGuides;
  const liveActiveEl = useMemo(() => {
    if (!isLiveCraftMode || !liveCraftView?.activeElId) return null;
    const found = visibleElements.find((e) => e.id === liveCraftView.activeElId) || null;
    if (!found) return null;
    if (liveCraftView.revealedIds && !liveCraftView.revealedIds.has(found.id)) return null;
    return found;
  }, [isLiveCraftMode, liveCraftView?.activeElId, liveCraftView?.revealedIds, visibleElements]);
  const hideLiveGhostUnderlay = useMemo(() => {
    if (!liveGhostUnderlayUrl) return false;
    if (ff.backgroundDataUrl) return true;
    const revealed = liveCraftView?.revealedIds;
    if (!revealed) return false;
    if (revealed.size >= 2) return true;
    if (liveCraftView?.typingElId) return true;
    if (
      revealed.size > 0 &&
      visibleElements.some((el) => el.kind === 'text' && revealed.has(el.id))
    ) {
      return true;
    }
    return false;
  }, [
    liveGhostUnderlayUrl,
    ff.backgroundDataUrl,
    liveCraftView?.revealedIds,
    liveCraftView?.typingElId,
    visibleElements,
  ]);

  // Combined bounding box for multi-selection or group
  const groupBounds = useMemo(() => {
    const isGroupedSingle =
      selectedElements.length === 1 && Boolean(selectedElements[0]?.groupId);
    if (selectedElements.length < 2 && !isGroupedSingle) return null;
    const minX = Math.min(...selectedElements.map((e) => e.x));
    const minY = Math.min(...selectedElements.map((e) => e.y));
    const maxX = Math.max(...selectedElements.map((e) => e.x + e.w));
    const maxY = Math.max(...selectedElements.map((e) => e.y + e.h));
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }, [selectedElements]);

  return (
    <div
      ref={stageRef}
      data-testid="freeform-stage"
      style={{
        width: `${stageW}px`,
        height: `${stageH}px`,
        backgroundColor: ff.backgroundColor || designSystem.palette.bg,
      }}
      className="relative overflow-hidden rounded-xl ring-1 ring-black/[0.1] shadow-[0_18px_50px_rgba(0,0,0,0.14)] select-none dark:ring-white/[0.1] dark:shadow-[0_24px_80px_rgba(0,0,0,0.68)]"
    >
      <div
        data-testid="freeform-canvas-1280"
        style={{
          width: '1280px',
          height: '720px',
          position: 'absolute',
          top: 0,
          left: 0,
          transform: `scale(${scale})`,
          transformOrigin: 'top left',
          fontFamily: buildCssFontStack(designSystem.typography.bodyFont, designSystem),
          cursor: readOnly ? 'default' : undefined,
        }}
        onPointerDown={(e) => {
          if (readOnly) return;
          if (e.target !== e.currentTarget) return;
          const pt = toCanvasCoords(e.clientX, e.clientY);
          setEditingTextId(null);
          dragRef.current = {
            kind: 'marquee',
            startCanvasX: pt.x,
            startCanvasY: pt.y,
            curCanvasX: pt.x,
            curCanvasY: pt.y,
            additive: e.shiftKey,
            baseSelectedIds: selectedIds,
          };
        }}
      >
        {/* Clean Background Layer (pointer-events-none so marquee clicks hit stage cleanly) */}
        {ff.backgroundDataUrl && (
          <img
            src={ff.backgroundDataUrl}
            alt=""
            draggable={false}
            style={{
              position: 'absolute',
              inset: 0,
              width: '1280px',
              height: '720px',
              objectFit: 'cover',
              pointerEvents: 'none',
              zIndex: 0,
            }}
          />
        )}

        {/* Transient Live-Build Reference Ghost Underlay (pure UI, zero SlideSpec mutation) */}
        {liveGhostUnderlayUrl && (
          <img
            src={liveGhostUnderlayUrl}
            alt=""
            draggable={false}
            data-testid="live-ghost-underlay"
            data-hidden={hideLiveGhostUnderlay ? 'true' : 'false'}
            className={`pointer-events-none absolute inset-0 h-full w-full select-none object-cover transition-opacity duration-300 ${
              hideLiveGhostUnderlay ? 'opacity-0' : 'opacity-[0.14]'
            }`}
            style={{ zIndex: 0 }}
          />
        )}

        {/* Optional Original Reference Ghost Overlay */}
        {showOriginalOverlay && ff.originalPreviewUrl && (
          <img
            src={ff.originalPreviewUrl}
            alt="Original Design"
            draggable={false}
            style={{
              position: 'absolute',
              inset: 0,
              width: '1280px',
              height: '720px',
              objectFit: 'cover',
              zIndex: 999,
              opacity: 0.92,
              pointerEvents: 'none',
            }}
          />
        )}

        {/* Consistent Interactive Master Header & Footer Overlay */}
        {masterElements.length > 0 && (
          <div
            data-testid="freeform-master-template-chrome"
            style={{ position: 'absolute', inset: 0, zIndex: 800, pointerEvents: 'none' }}
          >
            {masterElements.map((cel) => {
              const tCss = buildFreeformElementTransformCss(cel);
              const isPbFillWithTrack =
                (cel.id === 'mt_pb_fill' && masterElements.some((m) => m.id === 'mt_pb_track')) ||
                (cel.id === 'mc_ftr_pb_fill' &&
                  masterElements.some((m) => m.id === 'mc_ftr_pb_track'));
              const isInteractiveEl = canEditMaster && !isPbFillWithTrack;
              const isMasterSel = isInteractiveEl && selectedMasterId === cel.id;
              const isMasterHover = isInteractiveEl && hoveredMasterId === cel.id && !isMasterSel;
              const isMasterEdit =
                isInteractiveEl && editingMasterId === cel.id && cel.kind === 'text';
              const isThinHorizBar = cel.kind === 'shape' && cel.h <= 6;
              const isThinVertBar = cel.kind === 'shape' && cel.w <= 6;
              const hitPadY = isThinHorizBar ? Math.max(4, Math.ceil((12 - cel.h) / 2)) : 0;
              const hitPadX = isThinVertBar ? Math.max(4, Math.ceil((12 - cel.w) / 2)) : 0;

              const commitMasterText = () => {
                if (!isMasterEdit) return;
                onMasterChromeTextCommit?.(cel.id, editingMasterDraft);
                setEditingMasterId(null);
              };

              const wrapStyle: React.CSSProperties = {
                position: 'absolute',
                left: `${cel.x - hitPadX}px`,
                top: `${cel.y - hitPadY}px`,
                width: `${cel.w + hitPadX * 2}px`,
                height: `${cel.h + hitPadY * 2}px`,
                zIndex: isMasterSel || isMasterEdit ? 890 : (cel.zIndex ?? 801),
                opacity: cel.opacity ?? 1,
                pointerEvents: isInteractiveEl ? 'auto' : 'none',
                cursor: !isInteractiveEl
                  ? 'default'
                  : isMasterEdit
                    ? 'text'
                    : 'move',
                outline: isMasterSel
                  ? '1.5px solid #F59E0B'
                  : isMasterHover
                    ? '1px dashed rgba(245, 158, 11, 0.72)'
                    : 'none',
                outlineOffset: isThinHorizBar || isThinVertBar ? '1px' : '2px',
                borderRadius: isMasterSel || isMasterHover ? '4px' : undefined,
                ...(tCss ? { transform: tCss, transformOrigin: 'center center' } : {}),
              };

              const interactiveHandlers = isInteractiveEl
                ? {
                    onMouseEnter: () => setHoveredMasterId(cel.id),
                    onMouseLeave: () =>
                      setHoveredMasterId((prev) => (prev === cel.id ? null : prev)),
                    onPointerDown: (e: React.PointerEvent) => {
                      if (isMasterEdit) return;
                      e.stopPropagation();
                      onSelectedIdsChange([]);
                      setEditingTextId(null);
                      setSelectedMasterId(cel.id);
                      if (onMasterChromePatch) {
                        dragRef.current = {
                          kind: 'master-move',
                          id: cel.id,
                          startX: e.clientX,
                          startY: e.clientY,
                          origX: cel.x,
                          origY: cel.y,
                          moved: false,
                        };
                      }
                    },
                    onDoubleClick: (e: React.MouseEvent) => {
                      if (cel.kind !== 'text' || !onMasterChromeTextCommit) return;
                      e.stopPropagation();
                      setSelectedMasterId(cel.id);
                      setEditingMasterId(cel.id);
                      setEditingMasterDraft(flattenRichText(cel));
                    },
                  }
                : {};

              const renderResizeHandles = () =>
                isMasterSel && !isMasterEdit && onMasterChromePatch ? (
                  <>
                    {(['nw', 'ne', 'sw', 'se'] as const).map((handle) => (
                      <div
                        key={handle}
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          dragRef.current = {
                            kind: 'master-resize',
                            id: cel.id,
                            handle,
                            startX: e.clientX,
                            startY: e.clientY,
                            origX: cel.x,
                            origY: cel.y,
                            origW: cel.w,
                            origH: cel.h,
                          };
                        }}
                        style={{
                          position: 'absolute',
                          width: '8px',
                          height: '8px',
                          borderRadius: '2px',
                          background: '#FFFFFF',
                          border: '1.5px solid #F59E0B',
                          left: handle.includes('w') ? '-5px' : undefined,
                          right: handle.includes('e') ? '-5px' : undefined,
                          top: handle.includes('n') ? '-5px' : undefined,
                          bottom: handle.includes('s') ? '-5px' : undefined,
                          cursor:
                            handle === 'nw' || handle === 'se' ? 'nwse-resize' : 'nesw-resize',
                          zIndex: 910,
                        }}
                      />
                    ))}
                  </>
                ) : null;

              let innerContent: React.ReactNode = null;

              if (cel.kind === 'image') {
                const resolved = resolveElementAssetSrc(cel, assets);
                if (!resolved.src) return null;
                innerContent = (
                  <img
                    src={resolved.src}
                    alt=""
                    draggable={false}
                    style={{
                      width: '100%',
                      height: '100%',
                      objectFit: cel.fit || 'contain',
                      borderRadius: `${cel.radiusPx ?? 0}px`,
                      display: 'block',
                      pointerEvents: 'none',
                    }}
                  />
                );
              } else if (cel.kind === 'line' || cel.kind === 'connector') {
                const isBentOrCurved =
                  cel.connectorType === 'elbow' || cel.connectorType === 'curved';
                const dir =
                  cel.lineDirection ||
                  (isBentOrCurved && cel.w >= 12 && cel.h >= 12
                    ? 'diag-down'
                    : cel.h > cel.w * 2
                      ? 'vertical'
                      : 'horizontal');
                const stroke = cel.borderHex || cel.colorHex || cel.fillHex || designSystem.palette.border;
                innerContent = (
                  <svg
                    style={{
                      width: '100%',
                      height: '100%',
                      overflow: 'visible',
                      display: 'block',
                      pointerEvents: 'none',
                    }}
                  >
                    <path
                      d={resolveConnectorSvgPath(cel.w, cel.h, dir, cel.connectorType)}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={Math.max(1, cel.borderWidthPx ?? 1)}
                      strokeLinecap="round"
                    />
                  </svg>
                );
              } else if (cel.kind === 'text') {
                const pad = resolveTextPadding(cel.paddingPx);
                const valign = cel.valign || 'middle';
                const fontFamilyCss = cel.fontFamily
                  ? buildCssFontStack(cel.fontFamily, designSystem)
                  : 'inherit';
                innerContent = isMasterEdit ? (
                  <input
                    autoFocus
                    data-testid={`master-chrome-input-${cel.id}`}
                    value={editingMasterDraft}
                    onChange={(e) => setEditingMasterDraft(e.target.value)}
                    onBlur={commitMasterText}
                    onPointerDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitMasterText();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingMasterId(null);
                      }
                    }}
                    style={{
                      width: '100%',
                      height: '100%',
                      background: designSystem.isDark
                        ? 'rgba(15, 18, 26, 0.92)'
                        : 'rgba(255, 255, 255, 0.96)',
                      color: cel.colorHex || designSystem.palette.textPrimary,
                      fontSize: `${cel.fontSizePx ?? 12}px`,
                      fontWeight: resolveTextWeight(cel),
                      letterSpacing:
                        cel.letterSpacingPx !== undefined
                          ? `${cel.letterSpacingPx}px`
                          : undefined,
                      textAlign: cel.align || 'left',
                      fontFamily: fontFamilyCss,
                      border: 'none',
                      outline: 'none',
                      padding: '0 4px',
                      borderRadius: '3px',
                    }}
                  />
                ) : (
                  <div
                    style={{
                      width: '100%',
                      height: '100%',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent:
                        valign === 'middle'
                          ? 'center'
                          : valign === 'bottom'
                            ? 'flex-end'
                            : 'flex-start',
                      padding: `${pad.top}px ${pad.right}px ${pad.bottom}px ${pad.left}px`,
                      fontSize: `${cel.fontSizePx ?? 12}px`,
                      fontWeight: resolveTextWeight(cel),
                      color: cel.colorHex || designSystem.palette.textMuted,
                      lineHeight: cel.lineHeightRatio ?? 1.25,
                      textAlign: cel.align || 'left',
                      letterSpacing:
                        cel.letterSpacingPx !== undefined
                          ? `${cel.letterSpacingPx}px`
                          : undefined,
                      fontFamily: fontFamilyCss,
                      whiteSpace: 'pre-wrap',
                      overflow: 'hidden',
                    }}
                  >
                    {renderReactRichTextBody(cel, designSystem)}
                  </div>
                );
              } else {
                const customPath = resolveFreeformShapePath(cel);
                const isHollow = cel.fill?.type === 'none';
                const resolvedBorder =
                  cel.borderHex && (cel.borderWidthPx ?? 1) > 0
                    ? cel.borderAlpha !== undefined && cel.borderAlpha < 1
                      ? hexToRgba(cel.borderHex, cel.borderAlpha)
                      : cel.borderHex
                    : undefined;
                innerContent = customPath ? (
                  <svg
                    viewBox="0 0 100 100"
                    preserveAspectRatio="none"
                    width="100%"
                    height="100%"
                    style={{ display: 'block', overflow: 'visible', pointerEvents: 'none' }}
                  >
                    <path
                      d={customPath}
                      fill={isHollow ? 'none' : cel.fillHex || designSystem.palette.accent}
                      stroke={resolvedBorder || 'none'}
                      strokeWidth={resolvedBorder ? Math.max(1, cel.borderWidthPx ?? 1.5) : 0}
                      vectorEffect="non-scaling-stroke"
                      strokeLinecap="square"
                      strokeLinejoin="miter"
                    />
                  </svg>
                ) : (
                  <div
                    style={{
                      position: isThinHorizBar || isThinVertBar ? 'absolute' : 'relative',
                      top: isThinHorizBar || isThinVertBar ? `${hitPadY}px` : undefined,
                      left: isThinHorizBar || isThinVertBar ? `${hitPadX}px` : 0,
                      width: `${cel.w}px`,
                      height: `${cel.h}px`,
                      background: buildFreeformShapeBackgroundCss(cel, designSystem),
                      borderRadius:
                        cel.shapeKind === 'ellipse'
                          ? '50%'
                          : cel.shapeKind === 'pill'
                            ? '9999px'
                            : `${cel.radiusPx ?? 0}px`,
                      border: resolvedBorder
                        ? `${cel.borderWidthPx ?? 1}px solid ${resolvedBorder}`
                        : undefined,
                      pointerEvents: 'none',
                    }}
                  />
                );
              }

              return (
                <div
                  key={cel.id}
                  data-master-chrome-id={cel.id}
                  title={
                    canEditMaster
                      ? cel.kind === 'text'
                        ? '母版页眉/页脚 · 单击选中拖动，双击直接编辑文字'
                        : '母版装饰元素 · 单击选中拖动或删除'
                      : undefined
                  }
                  style={wrapStyle}
                  {...interactiveHandlers}
                >
                  {innerContent}
                  {renderResizeHandles()}
                </div>
              );
            })}

            {/* Floating Quick Action Toolbar for Selected Master Chrome Element */}
            {canEditMaster && selectedMasterEl && !editingMasterId && (() => {
              const isHeaderBand = selectedMasterEl.y + selectedMasterEl.h / 2 < 360;
              const toolbarTop = isHeaderBand
                ? Math.min(660, selectedMasterEl.y + selectedMasterEl.h + 10)
                : Math.max(12, selectedMasterEl.y - 44);
              const toolbarLeft = Math.max(
                16,
                Math.min(820, selectedMasterEl.x),
              );
              return (
                <div
                  data-testid="master-chrome-toolbar"
                  onPointerDown={(e) => e.stopPropagation()}
                  style={{
                    position: 'absolute',
                    left: `${toolbarLeft}px`,
                    top: `${toolbarTop}px`,
                    zIndex: 920,
                    pointerEvents: 'auto',
                  }}
                  className="flex items-center gap-1 rounded-full border border-amber-400/40 bg-[#18181D]/95 px-2.5 py-1 text-[11px] font-medium text-white shadow-[0_8px_24px_rgba(0,0,0,0.38)] backdrop-blur-md"
                >
                  <span className="rounded-full bg-amber-400/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                    {isHeaderBand ? '母版页眉' : '母版页脚'}
                  </span>

                  {selectedMasterEl.kind === 'text' && onMasterChromeTextCommit && (
                    <button
                      type="button"
                      data-testid="master-chrome-edit-text-btn"
                      onClick={() => {
                        setEditingMasterId(selectedMasterEl.id);
                        setEditingMasterDraft(flattenRichText(selectedMasterEl));
                      }}
                      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-white/90 transition hover:bg-white/15"
                    >
                      <Type className="h-3 w-3" />
                      <span>编辑文字</span>
                    </button>
                  )}

                  {selectedMasterEl.kind === 'text' && onMasterChromePatch && (
                    <>
                      <button
                        type="button"
                        title="缩小字号"
                        onClick={() =>
                          onMasterChromePatch(
                            selectedMasterEl.id,
                            { fontSizePx: Math.max(9, Math.round((selectedMasterEl.fontSizePx ?? 12) - 1)) },
                            false,
                          )
                        }
                        className="rounded-full px-1.5 py-0.5 text-white/85 transition hover:bg-white/15"
                      >
                        A-
                      </button>
                      <span className="tabular-nums text-[10px] text-white/60">
                        {Math.round(selectedMasterEl.fontSizePx ?? 12)}
                      </span>
                      <button
                        type="button"
                        title="增大字号"
                        onClick={() =>
                          onMasterChromePatch(
                            selectedMasterEl.id,
                            { fontSizePx: Math.min(28, Math.round((selectedMasterEl.fontSizePx ?? 12) + 1)) },
                            false,
                          )
                        }
                        className="rounded-full px-1.5 py-0.5 text-white/85 transition hover:bg-white/15"
                      >
                        A+
                      </button>
                      <label
                        title="文字颜色"
                        className="relative inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-white/25"
                        style={{ backgroundColor: selectedMasterEl.colorHex || '#E5E5EA' }}
                      >
                        <input
                          type="color"
                          value={(selectedMasterEl.colorHex || '#E5E5EA').toLowerCase()}
                          onChange={(e) =>
                            onMasterChromePatch(
                              selectedMasterEl.id,
                              { colorHex: e.target.value.toUpperCase() },
                              true,
                            )
                          }
                          className="absolute inset-0 cursor-pointer opacity-0"
                        />
                      </label>
                    </>
                  )}

                  {onDetachMasterChrome && (
                    <button
                      type="button"
                      data-testid="master-chrome-detach-btn"
                      onClick={() => {
                        const targetId = selectedMasterEl.id;
                        setSelectedMasterId(null);
                        onDetachMasterChrome(targetId);
                      }}
                      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-amber-200 transition hover:bg-white/15"
                      title="将本页所有母版页眉页脚转为可独立编辑的自由图层"
                    >
                      <Layers className="h-3 w-3" />
                      <span>拆为本页图层</span>
                    </button>
                  )}

                  {onMasterChromeDelete && (
                    <button
                      type="button"
                      data-testid="master-chrome-delete-btn"
                      onClick={() => {
                        onMasterChromeDelete(selectedMasterEl.id);
                        setSelectedMasterId(null);
                      }}
                      className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-rose-300 transition hover:bg-rose-500/20"
                      title="从母版中删除此元素"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              );
            })()}
          </div>
        )}

        {/* Visible Interactive Layers */}
        {visibleElements.map((el) => {
          const isSelected = !readOnly && selectedSet.has(el.id);
          const isSingleSelected = isSelected && selectedElements.length === 1;
          const isEditing = !readOnly && el.id === editingTextId;
          const isLocked = Boolean(el.locked);
          const isLiveRevealed =
            !isLiveCraftMode || !liveCraftView?.revealedIds || liveCraftView.revealedIds.has(el.id);
          const isLiveActive = Boolean(isLiveCraftMode && liveCraftView?.activeElId === el.id);
          const isLiveDrawing = Boolean(isLiveCraftMode && liveCraftView?.drawingElId === el.id);
          const isLiveTyping = Boolean(
            isLiveCraftMode && liveCraftView?.typingElId === el.id && el.kind === 'text',
          );
          const isLiveSettling = Boolean(isLiveCraftMode && liveCraftView?.settlingElId === el.id);
          const isLiveDrawInit = Boolean(
            isLiveDrawing && (liveCraftView?.drawingProgress ?? 1) < 0.5,
          );
          const liveDrawDurMs = liveCraftView?.drawingDurationMs ?? 280;
          const baseTransformCss = buildFreeformElementTransformCss(el);
          let resolvedTransformCss = baseTransformCss;
          let resolvedTransformOrigin: string | undefined = baseTransformCss
            ? 'center center'
            : undefined;
          if (isLiveDrawing) {
            const { sx, sy } = resolveLiveDrawScales(el, liveCraftView?.drawingProgress ?? 1);
            const scaleExpr = `scale(${sx}, ${sy})`;
            resolvedTransformCss = baseTransformCss ? `${baseTransformCss} ${scaleExpr}` : scaleExpr;
            resolvedTransformOrigin = 'top left';
          } else if (isLiveSettling) {
            resolvedTransformCss = baseTransformCss
              ? `${baseTransformCss} scale(0.955)`
              : 'scale(0.955)';
            resolvedTransformOrigin = 'center center';
          }

          return (
            <div
              key={el.id}
              data-freeform-id={el.id}
              data-live-revealed={isLiveCraftMode ? (isLiveRevealed ? 'true' : 'false') : undefined}
              data-live-active={isLiveActive ? 'true' : undefined}
              onPointerDown={(e) => {
                if (readOnly) return;
                if (isEditing || isLocked) return;
                e.stopPropagation();

                const unit = getSelectionUnit(el);
                let activeIds = selectedIds;

                if (e.shiftKey) {
                  const hasAny = unit.some((uid) => selectedSet.has(uid));
                  const next = new Set(selectedIds);
                  if (hasAny) {
                    unit.forEach((uid) => next.delete(uid));
                  } else {
                    unit.forEach((uid) => next.add(uid));
                  }
                  activeIds = Array.from(next);
                  onSelectedIdsChange(activeIds);
                  if (hasAny) return;
                } else if (!selectedSet.has(el.id)) {
                  activeIds = unit;
                  onSelectedIdsChange(activeIds);
                }

                const activeSet = new Set(activeIds);
                const dragTargets = visibleElements.filter(
                  (item) => activeSet.has(item.id) && !item.locked,
                );
                dragRef.current = {
                  kind: 'move',
                  startX: e.clientX,
                  startY: e.clientY,
                  items: dragTargets.map((item) => ({
                    id: item.id,
                    origX: item.x,
                    origY: item.y,
                    w: item.w,
                    h: item.h,
                  })),
                  clickedId: el.id,
                  clickedGroupId: el.groupId,
                  moved: false,
                };
              }}
              onDoubleClick={(e) => {
                if (readOnly) return;
                if (isLocked) return;
                if (el.kind === 'text') {
                  e.stopPropagation();
                  onSelectedIdsChange([el.id]);
                  setEditingTextId(el.id);
                } else if (el.kind === 'chart' || el.kind === 'table') {
                  e.stopPropagation();
                  onSelectedIdsChange([el.id]);
                  onRequestInspector?.(el);
                }
              }}
              style={{
                position: 'absolute',
                left: `${el.x}px`,
                top: `${el.y}px`,
                width: `${el.w}px`,
                height: `${el.h}px`,
                zIndex: el.zIndex ?? 1,
                opacity: isLiveRevealed ? (el.opacity ?? 1) : 0,
                ...(resolvedTransformCss
                  ? {
                      transform: resolvedTransformCss,
                      transformOrigin: resolvedTransformOrigin || 'center center',
                    }
                  : {}),
                ...(isLiveCraftMode && liveCraftView?.animateGeometry
                  ? isLiveDrawInit
                    ? { transition: 'none' }
                    : isLiveDrawing
                      ? {
                          transition: `opacity 120ms ease, transform ${liveDrawDurMs}ms cubic-bezier(0.22,1,0.36,1)`,
                        }
                      : isLiveSettling
                        ? {
                            transition: 'opacity 140ms ease, transform 120ms ease-out',
                          }
                        : isLiveRevealed
                          ? {
                              transition:
                                'left 300ms cubic-bezier(0.22,1,0.36,1), top 300ms cubic-bezier(0.22,1,0.36,1), width 300ms cubic-bezier(0.22,1,0.36,1), height 300ms cubic-bezier(0.22,1,0.36,1), opacity 200ms ease, transform 220ms cubic-bezier(0.22,1,0.36,1)',
                            }
                          : {}
                  : {}),
                cursor: readOnly || isLocked ? 'default' : isEditing ? 'text' : 'move',
                pointerEvents:
                  !isLiveRevealed || readOnly || (isLocked && !isSelected) ? 'none' : 'auto',
                outline: readOnly
                  ? 'none'
                  : isSelected
                    ? isLocked
                      ? '1.5px dashed #94A3B8'
                      : '2px solid #FBBF24'
                    : '1px dashed transparent',
                outlineOffset: '2px',
              }}
              className={readOnly || isLocked ? '' : 'hover:!outline-amber-400/50'}
            >
              {el.kind === 'image' && (() => {
                const resolvedImg = resolveElementAssetSrc(el, assets);
                if (!resolvedImg.src) return null;
                const imgRadius =
                  el.clipShape === 'ellipse'
                    ? '50%'
                    : el.clipShape === 'rect'
                      ? '0px'
                      : `${el.radiusPx ?? 0}px`;
                const imgClipPath =
                  el.clipShape === 'diamond'
                    ? 'polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)'
                    : el.clipShape === 'hexagon'
                      ? 'polygon(25% 0%, 75% 0%, 100% 50%, 75% 100%, 25% 100%, 0% 50%)'
                      : undefined;
                const imgBorder =
                  el.borderHex && (el.borderWidthPx ?? 1) > 0
                    ? `${el.borderWidthPx ?? 1}px ${
                        el.borderDash === 'dashed'
                          ? 'dashed'
                          : el.borderDash === 'dotted'
                            ? 'dotted'
                            : 'solid'
                      } ${
                        el.borderAlpha !== undefined && el.borderAlpha < 1
                          ? hexToRgba(el.borderHex, el.borderAlpha)
                          : el.borderHex
                      }`
                    : undefined;
                const imgShadow = buildFreeformShapeShadowCss(el);
                const crop = el.cropRect;
                const hasCrop = Boolean(
                  crop &&
                    (crop.left > 0.001 ||
                      crop.top > 0.001 ||
                      crop.right > 0.001 ||
                      crop.bottom > 0.001) &&
                    crop.left + crop.right < 0.96 &&
                    crop.top + crop.bottom < 0.96,
                );
                if (hasCrop && crop) {
                  const dims = readRasterImageDimensions(resolvedImg.src);
                  const effCrop = dims
                    ? (computeCoverSrcRect(
                        dims.width,
                        dims.height,
                        Math.max(4, el.w),
                        Math.max(4, el.h),
                        crop,
                      ) ?? crop)
                    : crop;
                  const visW = Math.max(0.05, 1 - effCrop.left - effCrop.right);
                  const visH = Math.max(0.05, 1 - effCrop.top - effCrop.bottom);
                  return (
                    <div
                      style={{
                        position: 'relative',
                        width: '100%',
                        height: '100%',
                        overflow: 'hidden',
                        borderRadius: imgRadius,
                        clipPath: imgClipPath,
                        border: imgBorder,
                        boxShadow: imgShadow,
                        pointerEvents: 'none',
                      }}
                    >
                      <img
                        src={resolvedImg.src}
                        alt=""
                        draggable={false}
                        style={{
                          position: 'absolute',
                          left: `${(-(effCrop.left / visW) * 100).toFixed(3)}%`,
                          top: `${(-(effCrop.top / visH) * 100).toFixed(3)}%`,
                          width: `${(100 / visW).toFixed(3)}%`,
                          height: `${(100 / visH).toFixed(3)}%`,
                          maxWidth: 'none',
                          maxHeight: 'none',
                          objectFit: 'cover',
                          display: 'block',
                          pointerEvents: 'none',
                        }}
                      />
                    </div>
                  );
                }
                return (
                  <img
                    src={resolvedImg.src}
                    alt=""
                    draggable={false}
                    style={{
                      width: '100%',
                      height: '100%',
                      objectFit: el.fit || 'contain',
                      borderRadius: imgRadius,
                      clipPath: imgClipPath,
                      border: imgBorder,
                      boxShadow: imgShadow,
                      pointerEvents: 'none',
                    }}
                  />
                );
              })()}

              {el.kind === 'shape' && (() => {
                const customPath = resolveFreeformShapePath(el);
                const mat = resolveGlassMaterial(el, designSystem);
                const shadowCss = buildFreeformShapeShadowCss(el, designSystem);
                const sKind = el.shapeKind || ((el.radiusPx ?? 0) > 0 ? 'roundRect' : 'rect');
                const isHollow = el.fill?.type === 'none';
                const isBackdropSlice = el.fill?.type === 'backdrop-blur-slice';
                const resolvedSvg = el.svgMarkup || (el.assetRef && assets?.[el.assetRef]?.svgMarkup);
                const resolvedBorderColor =
                  el.borderHex && el.borderAlpha !== undefined && el.borderAlpha < 1
                    ? hexToRgba(el.borderHex, el.borderAlpha)
                    : el.borderHex;
                const cssBorderStyle =
                  el.borderDash === 'dashed'
                    ? 'dashed'
                    : el.borderDash === 'dotted'
                      ? 'dotted'
                      : 'solid';

                if (customPath) {
                  const safeSvgId = el.id.replace(/[^a-zA-Z0-9_-]/g, '_');
                  const gid = `ed_sg_${safeSvgId}`;
                  const borderGid = `ed_sg_bdr_${safeSvgId}`;
                  const specGid = `ed_sg_spec_${safeSvgId}`;
                  const hasBorderGradient = Boolean(
                    mat.borderGradientStops && mat.borderGradientStops.length >= 2,
                  );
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
                  const isArcOpen = sKind === 'arc';
                  const glowH = resolveBottomGlowHeight(el.h);
                  const gradAngle =
                    el.fill?.type === 'linear'
                      ? (el.fill.angleDeg ?? mat.gradientAngle)
                      : mat.gradientAngle;
                  const dashSvg =
                    el.borderDash === 'dashed'
                      ? '6 4'
                      : el.borderDash === 'dotted'
                        ? '2 3'
                        : undefined;
                  return (
                    <div
                      data-surface-preset={mat.surfacePreset || 'flat'}
                      style={{
                        position: 'relative',
                        width: '100%',
                        height: '100%',
                        pointerEvents: 'none',
                      }}
                    >
                      {mat.bottomGlowHex && (
                        <div
                          style={{
                            position: 'absolute',
                            left: '12%',
                            right: '12%',
                            bottom: `${Math.round(-glowH * 0.34)}px`,
                            height: `${glowH}px`,
                            borderRadius: '9999px',
                            pointerEvents: 'none',
                            zIndex: -1,
                            filter: 'blur(8px)',
                            background: buildBottomGlowGradientCss(
                              mat.bottomGlowHex,
                              mat.bottomGlowAlpha,
                            ),
                          }}
                        />
                      )}
                      <svg
                        viewBox="0 0 100 100"
                        preserveAspectRatio="none"
                        width="100%"
                        height="100%"
                        style={{
                          position: 'relative',
                          display: 'block',
                          overflow: 'visible',
                          ...(() => {
                            const svgFilter = buildSvgDropShadowFilterCss(el, designSystem);
                            return svgFilter ? { filter: svgFilter } : {};
                          })(),
                        }}
                      >
                        {(stops || hasBorderGradient || mat.specularHighlight) && (
                          <defs>
                            {stops && !isHollow && !isArcOpen &&
                              (isRadialFill && el.fill?.type === 'radial' ? (
                                <radialGradient
                                  id={gid}
                                  cx={`${Math.round((el.fill.centerX ?? 0.5) * 100)}%`}
                                  cy={`${Math.round((el.fill.centerY ?? 0.5) * 100)}%`}
                                  r="60%"
                                >
                                  {stops
                                    .slice()
                                    .sort((a, b) => a.pos - b.pos)
                                    .map((s, sIdx) => (
                                      <stop
                                        key={sIdx}
                                        offset={`${s.pos}%`}
                                        stopColor={s.colorHex}
                                        stopOpacity={s.alpha ?? 1}
                                      />
                                    ))}
                                </radialGradient>
                              ) : (
                                <linearGradient
                                  id={gid}
                                  x1="0%"
                                  y1="0%"
                                  x2="100%"
                                  y2="0%"
                                  gradientTransform={`rotate(${(((gradAngle - 90) % 360) + 360) % 360} .5 .5)`}
                                >
                                  {stops
                                    .slice()
                                    .sort((a, b) => a.pos - b.pos)
                                    .map((s, sIdx) => (
                                      <stop
                                        key={sIdx}
                                        offset={`${s.pos}%`}
                                        stopColor={s.colorHex}
                                        stopOpacity={s.alpha ?? 1}
                                      />
                                    ))}
                                </linearGradient>
                              ))}
                            {hasBorderGradient && mat.borderGradientStops && (
                              <linearGradient
                                id={borderGid}
                                x1="0%"
                                y1="0%"
                                x2="100%"
                                y2="0%"
                                gradientTransform={`rotate(${(((mat.borderGradientAngle - 90) % 360) + 360) % 360} .5 .5)`}
                              >
                                {mat.borderGradientStops
                                  .slice()
                                  .sort((a, b) => a.pos - b.pos)
                                  .map((s, sIdx) => (
                                    <stop
                                      key={sIdx}
                                      offset={`${s.pos}%`}
                                      stopColor={s.colorHex}
                                      stopOpacity={s.alpha ?? 1}
                                    />
                                  ))}
                              </linearGradient>
                            )}
                            {mat.specularHighlight && !isHollow && !isArcOpen && (
                              <linearGradient
                                id={specGid}
                                x1="0%"
                                y1="0%"
                                x2="100%"
                                y2="0%"
                                gradientTransform="rotate(45 .5 .5)"
                              >
                                <stop offset="0%" stopColor="#FFFFFF" stopOpacity={0} />
                                <stop offset="32%" stopColor="#FFFFFF" stopOpacity={0} />
                                <stop offset="47%" stopColor="#FFFFFF" stopOpacity={0.2} />
                                <stop offset="58%" stopColor="#FFFFFF" stopOpacity={0.06} />
                                <stop offset="72%" stopColor="#FFFFFF" stopOpacity={0} />
                                <stop offset="100%" stopColor="#FFFFFF" stopOpacity={0} />
                              </linearGradient>
                            )}
                          </defs>
                        )}
                        <path
                          d={customPath}
                          fill={
                            isHollow || isArcOpen
                              ? 'none'
                              : stops
                                ? `url(#${gid})`
                                : el.fill?.type === 'solid'
                                  ? el.fill.colorHex
                                  : el.fillHex || designSystem.palette.surface
                          }
                          fillOpacity={
                            !isHollow && !isArcOpen && !stops
                              ? el.fill?.type === 'solid'
                                ? (el.fill.alpha ?? el.fillAlpha ?? 1)
                                : (el.fillAlpha ?? 1)
                              : undefined
                          }
                          fillRule={sKind === 'donut' ? 'evenodd' : undefined}
                          stroke={
                            hasBorderGradient
                              ? `url(#${borderGid})`
                              : resolvedBorderColor && (mat.borderWidthPx || isArcOpen)
                                ? resolvedBorderColor
                                : isArcOpen
                                  ? el.fillHex || designSystem.palette.accent
                                  : undefined
                          }
                          strokeWidth={
                            hasBorderGradient
                              ? Math.max(1, mat.borderWidthPx ?? 1.5)
                              : resolvedBorderColor && (mat.borderWidthPx || isArcOpen)
                                ? Math.max(1, mat.borderWidthPx ?? (isArcOpen ? 3 : 1))
                                : isArcOpen
                                  ? 3
                                  : undefined
                          }
                          strokeDasharray={dashSvg}
                          strokeLinecap={isArcOpen ? 'round' : undefined}
                          vectorEffect="non-scaling-stroke"
                        />
                        {mat.specularHighlight && !isHollow && !isArcOpen && (
                          <path d={customPath} fill={`url(#${specGid})`} stroke="none" />
                        )}
                      </svg>
                    </div>
                  );
                }
                if (resolvedSvg && !el.fillHex && !el.fill && !mat.isGlass) {
                  return (
                    <div
                      style={{ width: '100%', height: '100%', pointerEvents: 'none' }}
                      dangerouslySetInnerHTML={{ __html: resolvedSvg }}
                    />
                  );
                }
                const borderRadius =
                  sKind === 'ellipse'
                    ? '50%'
                    : sKind === 'pill'
                      ? '9999px'
                      : sKind === 'rect'
                        ? '0px'
                        : `${el.radiusPx ?? 0}px`;
                const hasBorderGradient = Boolean(
                  mat.borderGradientStops && mat.borderGradientStops.length >= 2,
                );
                const glowH = resolveBottomGlowHeight(el.h);
                return (
                  <div
                    data-surface-preset={mat.surfacePreset || 'flat'}
                    style={{
                      position: 'relative',
                      width: '100%',
                      height: '100%',
                      background: isBackdropSlice
                        ? 'transparent'
                        : buildFreeformShapeBackgroundCss(el, designSystem),
                      border:
                        !hasBorderGradient && resolvedBorderColor && mat.borderWidthPx
                          ? `${mat.borderWidthPx}px ${cssBorderStyle} ${resolvedBorderColor}`
                          : undefined,
                      borderRadius,
                      ...(mat.isGlass && !isBackdropSlice && !isHollow
                        ? { backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)' }
                        : {}),
                      ...(el.softEdgePx && el.softEdgePx > 0
                        ? { filter: `blur(${Math.min(18, el.softEdgePx * 0.5)}px)` }
                        : {}),
                      ...(shadowCss ? { boxShadow: shadowCss } : {}),
                      pointerEvents: 'none',
                    }}
                  >
                    {/* P0 #3: bottomGlow first / lowest z-order underneath card & border */}
                    {mat.bottomGlowHex && (
                      <div
                        style={{
                          position: 'absolute',
                          left: '12%',
                          right: '12%',
                          bottom: `${Math.round(-glowH * 0.34)}px`,
                          height: `${glowH}px`,
                          borderRadius: '9999px',
                          pointerEvents: 'none',
                          zIndex: -1,
                          filter: 'blur(8px)',
                          background: buildBottomGlowGradientCss(
                            mat.bottomGlowHex,
                            mat.bottomGlowAlpha,
                          ),
                        }}
                      />
                    )}
                    {isBackdropSlice && el.fill?.type === 'backdrop-blur-slice' && el.fill.sliceDataUrl && (
                      <div
                        style={{
                          position: 'absolute',
                          inset: 0,
                          borderRadius: 'inherit',
                          overflow: 'hidden',
                          pointerEvents: 'none',
                          zIndex: 0,
                        }}
                      >
                        <img
                          src={el.fill.sliceDataUrl}
                          alt=""
                          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                        />
                        {el.fill.tintHex && (
                          <div
                            style={{
                              position: 'absolute',
                              inset: 0,
                              background: hexToRgba(el.fill.tintHex, el.fill.tintAlpha ?? 0.22),
                            }}
                          />
                        )}
                      </div>
                    )}
                    {mat.specularHighlight && !isHollow && (
                      <div
                        style={{
                          position: 'absolute',
                          inset: 0,
                          borderRadius: 'inherit',
                          overflow: 'hidden',
                          pointerEvents: 'none',
                          zIndex: 1,
                          background:
                            'linear-gradient(135deg, rgba(255,255,255,0) 32%, rgba(255,255,255,0.20) 47%, rgba(255,255,255,0.06) 58%, rgba(255,255,255,0) 72%)',
                        }}
                      />
                    )}
                    {hasBorderGradient && mat.borderGradientStops && (
                      <div
                        style={{
                          position: 'absolute',
                          inset: 0,
                          borderRadius: 'inherit',
                          padding: `${Math.max(1, mat.borderWidthPx ?? 1.5)}px`,
                          pointerEvents: 'none',
                          zIndex: 2,
                          background: buildGradientStopsCss(
                            mat.borderGradientStops,
                            mat.borderGradientAngle,
                          ),
                          WebkitMask:
                            'linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)',
                          WebkitMaskComposite: 'xor',
                          maskComposite: 'exclude',
                        }}
                      />
                    )}
                    {el.accentBar && (() => {
                      const ab = el.accentBar;
                      const inset = ab.insetPx ?? 0;
                      return (
                        <div
                          style={{
                            position: 'absolute',
                            ...(ab.side === 'left'
                              ? { left: inset, top: inset, bottom: inset, width: `${ab.widthPx}px` }
                              : ab.side === 'right'
                                ? { right: inset, top: inset, bottom: inset, width: `${ab.widthPx}px` }
                                : ab.side === 'bottom'
                                  ? { left: inset, right: inset, bottom: inset, height: `${ab.widthPx}px` }
                                  : { left: inset, right: inset, top: inset, height: `${ab.widthPx}px` }),
                            borderRadius: `${ab.radiusPx ?? 0}px`,
                            background: ab.gradientTo
                              ? `linear-gradient(${ab.side === 'left' || ab.side === 'right' ? '180deg' : '90deg'}, ${ab.colorHex}, ${ab.gradientTo})`
                              : ab.colorHex,
                            pointerEvents: 'none',
                            zIndex: 3,
                          }}
                        />
                      );
                    })()}
                  </div>
                );
              })()}

              {(el.kind === 'line' || el.kind === 'connector') && (() => {
                const hasPoints = Boolean(el.points && el.points.length >= 2);
                const effectiveType = hasPoints ? 'polyline' : el.connectorType;
                const isBentOrCurved =
                  effectiveType === 'elbow' || effectiveType === 'curved';
                const dir =
                  el.lineDirection ||
                  (isBentOrCurved && el.w >= 12 && el.h >= 12
                    ? 'diag-down'
                    : el.h > el.w * 2
                      ? 'vertical'
                      : 'horizontal');
                const pathD = resolveConnectorSvgPath(el.w, el.h, dir, effectiveType, el.points);
                const stroke = el.borderHex || el.colorHex || el.fillHex || designSystem.palette.accent;
                const strokeW = Math.max(1, el.borderWidthPx ?? 2);
                const lStyle = el.lineStyle || 'solid';
                const startArrow = el.startArrow || 'none';
                const endArrow = el.endArrow || (el.kind === 'connector' && !hasPoints ? 'triangle' : 'none');
                const dasharray =
                  lStyle === 'dashed'
                    ? `${strokeW * 3} ${strokeW * 2}`
                    : lStyle === 'dotted'
                      ? `${strokeW} ${strokeW * 1.5}`
                      : undefined;
                const safeLineId = el.id.replace(/[^a-zA-Z0-9_-]/g, '_');
                const mStart = `ed_ms_${safeLineId}`;
                const mEnd = `ed_me_${safeLineId}`;
                return (
                  <svg
                    width="100%"
                    height="100%"
                    style={{ display: 'block', overflow: 'visible', pointerEvents: 'none' }}
                  >
                    <defs>
                      {startArrow !== 'none' &&
                        (startArrow === 'oval' ? (
                          <marker
                            id={mStart}
                            markerWidth="6"
                            markerHeight="6"
                            refX="3"
                            refY="3"
                            orient="auto"
                          >
                            <circle cx="3" cy="3" r="2.2" fill={stroke} />
                          </marker>
                        ) : (
                          <marker
                            id={mStart}
                            markerWidth="10"
                            markerHeight="10"
                            refX="2"
                            refY="5"
                            orient="auto"
                            markerUnits="strokeWidth"
                          >
                            <path d="M 9 1 L 1 5 L 9 9 Z" fill={stroke} />
                          </marker>
                        ))}
                      {endArrow !== 'none' &&
                        (endArrow === 'oval' ? (
                          <marker
                            id={mEnd}
                            markerWidth="6"
                            markerHeight="6"
                            refX="3"
                            refY="3"
                            orient="auto"
                          >
                            <circle cx="3" cy="3" r="2.2" fill={stroke} />
                          </marker>
                        ) : (
                          <marker
                            id={mEnd}
                            markerWidth="10"
                            markerHeight="10"
                            refX="8"
                            refY="5"
                            orient="auto"
                            markerUnits="strokeWidth"
                          >
                            <path d="M 1 1 L 9 5 L 1 9 Z" fill={stroke} />
                          </marker>
                        ))}
                    </defs>
                    <path
                      d={pathD}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={strokeW}
                      strokeLinecap={hasPoints ? 'square' : 'round'}
                      strokeLinejoin={hasPoints ? 'miter' : 'round'}
                      strokeDasharray={dasharray}
                      markerStart={startArrow !== 'none' ? `url(#${mStart})` : undefined}
                      markerEnd={endArrow !== 'none' ? `url(#${mEnd})` : undefined}
                    />
                  </svg>
                );
              })()}

              {el.kind === 'chart' && el.chart && (
                <div style={{ position: 'relative', width: '100%', height: '100%' }}>
                  <div
                    style={{ width: '100%', height: '100%', pointerEvents: 'none' }}
                    dangerouslySetInnerHTML={{
                      __html: renderSvgChartPreview(
                        el.chart,
                        designSystem,
                        Math.max(240, Math.round(el.w)),
                        Math.max(160, Math.round(el.h)),
                        { showTitle: shouldShowInlineChartTitle(el, visibleElements) },
                      ),
                    }}
                  />
                  {isSelected && !isLocked && (
                    <div
                      style={{
                        position: 'absolute',
                        top: 8,
                        right: 10,
                        padding: '3px 10px',
                        borderRadius: 999,
                        background: 'rgba(15, 23, 42, 0.86)',
                        color: '#FBBF24',
                        border: '1px solid rgba(251, 191, 36, 0.45)',
                        fontSize: 11,
                        fontWeight: 600,
                        pointerEvents: 'none',
                      }}
                    >
                      双击编辑图表数据
                    </div>
                  )}
                </div>
              )}

              {el.kind === 'table' && el.table && (() => {
                const st = el.table.style;
                const colCount = Math.max(1, el.table.headers.length);
                const borderHex = st?.borderHex || designSystem.palette.border;
                const borderW = st?.borderWidthPx ?? 1;
                const cellFill = st?.cellFillHex || designSystem.palette.surface;
                const altFill = st?.altRowFillHex || (st?.cellFillHex ? st.cellFillHex : designSystem.palette.surfaceAlt);
                const hdrFill = st?.headerFillHex || designSystem.palette.surfaceAlt;
                const txtColor = st?.textColorHex || designSystem.palette.textPrimary;
                const hexLumaUi = (hex: string): number => {
                  const c = hex.replace('#', '').trim();
                  if (c.length !== 6) return 200;
                  return (
                    0.299 * parseInt(c.slice(0, 2), 16) +
                    0.587 * parseInt(c.slice(2, 4), 16) +
                    0.114 * parseInt(c.slice(4, 6), 16)
                  );
                };
                const ensureContrastUi = (pref: string, bg: string): string => {
                  const bgL = hexLumaUi(bg);
                  const pL = hexLumaUi(pref);
                  if (Math.abs(pL - bgL) >= 85) return pref;
                  return bgL < 128 ? '#FFFFFF' : '#111827';
                };
                const hdrTxtColor = ensureContrastUi(txtColor, hdrFill);
                const hiHdrTxtColor = ensureContrastUi(
                  designSystem.isDark ? '#0B0D12' : '#FFFFFF',
                  designSystem.palette.accent,
                );
                const rawBodyRows = st?.noHeaderRow ? [el.table.headers, ...el.table.rows] : el.table.rows;
                const bodyRows = rawBodyRows.map((row) =>
                  Array.from({ length: colCount }, (_, ci) => String(row?.[ci] ?? '')),
                );
                const padCell = st?.cellPaddingPx !== undefined ? `${st.cellPaddingPx}px` : '8px 10px';
                return (
                <div style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden' }}>
                  <div style={{ width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none' }}>
                    <table
                      style={{
                        width: '100%',
                        height: '100%',
                        borderCollapse: 'collapse',
                        tableLayout: 'fixed',
                        fontSize: st?.fontSizePx ?? 13,
                        border: st?.allBorders ? `${borderW}px solid ${borderHex}` : undefined,
                      }}
                    >
                      {!st?.noHeaderRow && (
                        <thead>
                          <tr>
                            {el.table.headers.map((h, ci) => (
                              <th
                                key={ci}
                                style={{
                                  padding: padCell,
                                  background:
                                    el.table?.highlightCol === ci
                                      ? designSystem.palette.accent
                                      : hdrFill,
                                  color:
                                    el.table?.highlightCol === ci
                                      ? hiHdrTxtColor
                                      : hdrTxtColor,
                                  border: st?.allBorders ? `${borderW}px solid ${borderHex}` : undefined,
                                }}
                              >
                                {h}
                              </th>
                            ))}
                          </tr>
                        </thead>
                      )}
                      <tbody>
                        {bodyRows.map((r, ri) => (
                          <tr key={ri}>
                            {r.map((c, ci) => {
                              const cBg =
                                el.table?.highlightCol === ci
                                  ? designSystem.palette.accentSoft
                                  : ri % 2 === 1
                                    ? altFill
                                    : cellFill;
                              return (
                              <td
                                key={ci}
                                style={{
                                  padding: padCell,
                                  background: cBg,
                                  color: ensureContrastUi(txtColor, cBg),
                                  border: st?.allBorders ? `${borderW}px solid ${borderHex}` : undefined,
                                  borderBottom: st?.allBorders ? undefined : `${borderW}px solid ${borderHex}`,
                                }}
                              >
                                {c}
                              </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {isSelected && !isLocked && (
                    <div
                      style={{
                        position: 'absolute',
                        top: 8,
                        right: 10,
                        padding: '3px 10px',
                        borderRadius: 999,
                        background: 'rgba(15, 23, 42, 0.86)',
                        color: '#FBBF24',
                        border: '1px solid rgba(251, 191, 36, 0.45)',
                        fontSize: 11,
                        fontWeight: 600,
                        pointerEvents: 'none',
                      }}
                    >
                      双击编辑表格数据
                    </div>
                  )}
                </div>
                );
              })()}

              {el.kind === 'text' && (() => {
                const pad = resolveTextPadding(el.paddingPx);
                const valign = el.valign || 'top';
                const justifyContent =
                  valign === 'middle' ? 'center' : valign === 'bottom' ? 'flex-end' : 'flex-start';
                const weight = resolveTextWeight(el);
                const deco: string[] = [];
                if (el.underline) deco.push('underline');
                if (el.strike) deco.push('line-through');
                const shadowOnInner = Boolean(
                  (el.paragraphs && el.paragraphs.length > 0) ||
                    el.textGradient ||
                    el.textStroke ||
                    el.highlightHex ||
                    (el.baselineShiftPct && Math.abs(el.baselineShiftPct) > 0.5),
                );
                const textShadow = shadowOnInner ? undefined : buildReactTextShadow(el.textShadow, el.textGlow);
                if (isEditing) {
                  return (
                    <textarea
                      autoFocus
                      value={flattenRichText(el)}
                      onChange={(e) =>
                        updateOne(el.id, { text: e.target.value, paragraphs: undefined }, true)
                      }
                      onBlur={() => setEditingTextId(null)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setEditingTextId(null);
                        }
                      }}
                      style={{
                        width: '100%',
                        height: '100%',
                        resize: 'none',
                        border: 'none',
                        outline: 'none',
                        background: 'rgba(245, 158, 11, 0.14)',
                        padding: `${pad.top}px ${pad.right}px ${pad.bottom}px ${pad.left}px`,
                        fontSize: `${el.fontSizePx ?? 18}px`,
                        fontWeight: weight,
                        fontStyle: el.italic ? 'italic' : undefined,
                        textDecoration: deco.length > 0 ? deco.join(' ') : undefined,
                        letterSpacing:
                          el.letterSpacingPx !== undefined ? `${el.letterSpacingPx}px` : undefined,
                        color: el.colorHex || designSystem.palette.textPrimary,
                        lineHeight: el.lineHeightRatio ?? 1.32,
                        textAlign: el.align || 'left',
                        fontFamily: el.fontFamily
                          ? buildCssFontStack(el.fontFamily, designSystem)
                          : 'inherit',
                      }}
                    />
                  );
                }
                return (
                  <div
                    style={{
                      width: '100%',
                      height: '100%',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent,
                      padding: `${pad.top}px ${pad.right}px ${pad.bottom}px ${pad.left}px`,
                      fontSize: `${el.fontSizePx ?? 18}px`,
                      fontWeight: weight,
                      fontStyle: el.italic ? 'italic' : undefined,
                      textDecoration: deco.length > 0 ? deco.join(' ') : undefined,
                      letterSpacing:
                        el.letterSpacingPx !== undefined ? `${el.letterSpacingPx}px` : undefined,
                      textShadow,
                      color: el.colorHex || designSystem.palette.textPrimary,
                      lineHeight: el.lineHeightRatio ?? 1.32,
                      textAlign: el.align || 'left',
                      fontFamily: el.fontFamily
                        ? buildCssFontStack(el.fontFamily, designSystem)
                        : 'inherit',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {renderReactRichTextBody(
                      el,
                      designSystem,
                      isLiveTyping
                        ? {
                            maxChars: liveCraftView?.typingCharCount ?? 0,
                            showCaret: true,
                          }
                        : undefined,
                    )}
                  </div>
                );
              })()}

              {/* Lock badge when locked item is selected from Layers panel */}
              {isSelected && isLocked && (
                <div
                  style={{
                    position: 'absolute',
                    top: '-10px',
                    right: '-10px',
                    width: '20px',
                    height: '20px',
                    borderRadius: '9999px',
                    background: '#334155',
                    color: '#FFFFFF',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    pointerEvents: 'none',
                  }}
                >
                  <Lock className="h-3 w-3" />
                </div>
              )}

              {/* Corner Resize Handles (single unlocked selection only) */}
              {isSingleSelected && !isEditing && !isLocked && (
                <>
                  {(['nw', 'ne', 'sw', 'se'] as const).map((handle) => {
                    const posStyle: React.CSSProperties = {
                      position: 'absolute',
                      width: '10px',
                      height: '10px',
                      background: '#FBBF24',
                      border: '1.5px solid #090B10',
                      borderRadius: '2px',
                      cursor: handle === 'nw' || handle === 'se' ? 'nwse-resize' : 'nesw-resize',
                      ...(handle.includes('n') ? { top: '-5px' } : { bottom: '-5px' }),
                      ...(handle.includes('w') ? { left: '-5px' } : { right: '-5px' }),
                    };
                    return (
                      <div
                        key={handle}
                        style={posStyle}
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          dragRef.current = {
                            kind: 'resize',
                            id: el.id,
                            handle,
                            startX: e.clientX,
                            startY: e.clientY,
                            origX: el.x,
                            origY: el.y,
                            origW: el.w,
                            origH: el.h,
                          };
                        }}
                      />
                    );
                  })}
                </>
              )}
            </div>
          );
        })}

        {/* Live-Craft Active Element Studio Selection Chrome (pure UI, zero SlideSpec mutation) */}
        {isLiveCraftMode && liveCraftView?.typingElId && (
          <style>{`@keyframes scLiveCaretBlink { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0; } }`}</style>
        )}
        {isLiveCraftMode && liveActiveEl && (() => {
          const isDrawingActive = liveCraftView?.drawingElId === liveActiveEl.id;
          const isDrawInitFrame = Boolean(
            isDrawingActive && (liveCraftView?.drawingProgress ?? 1) < 0.5,
          );
          const drawDurMs = liveCraftView?.drawingDurationMs ?? 280;
          const { sx, sy } = isDrawingActive
            ? resolveLiveDrawScales(liveActiveEl, liveCraftView?.drawingProgress ?? 1)
            : { sx: 1, sy: 1 };
          const boxW = Math.max(12, Math.round(liveActiveEl.w * sx));
          const boxH = Math.max(10, Math.round(liveActiveEl.h * sy));
          const rotTransform = !isDrawingActive
            ? buildFreeformElementTransformCss(liveActiveEl)
            : undefined;
          const badgeBelow = liveActiveEl.y < 30;
          const badgeInside = badgeBelow && liveActiveEl.y + boxH > 690;
          return (
            <div
              key={liveActiveEl.id}
              data-testid="live-active-selection-frame"
              style={{
                position: 'absolute',
                left: `${liveActiveEl.x}px`,
                top: `${liveActiveEl.y}px`,
                width: `${boxW}px`,
                height: `${boxH}px`,
                outline: '1.5px solid #0071E3',
                outlineOffset: '1px',
                borderRadius: '2px',
                boxShadow: '0 0 0 1px rgba(255, 255, 255, 0.35)',
                pointerEvents: 'none',
                zIndex: 935,
                ...(rotTransform
                  ? { transform: rotTransform, transformOrigin: 'center center' }
                  : {}),
                transition: isDrawInitFrame
                  ? 'none'
                  : isDrawingActive
                    ? `width ${drawDurMs}ms cubic-bezier(0.22,1,0.36,1), height ${drawDurMs}ms cubic-bezier(0.22,1,0.36,1)`
                    : 'left 260ms cubic-bezier(0.22,1,0.36,1), top 260ms cubic-bezier(0.22,1,0.36,1), width 260ms cubic-bezier(0.22,1,0.36,1), height 260ms cubic-bezier(0.22,1,0.36,1)',
              }}
            >
              {(['nw', 'ne', 'sw', 'se'] as const).map((handle) => (
                <div
                  key={handle}
                  style={{
                    position: 'absolute',
                    width: '10px',
                    height: '10px',
                    background: '#FBBF24',
                    border: '1.5px solid #090B10',
                    borderRadius: '2px',
                    ...(handle.includes('n') ? { top: '-5px' } : { bottom: '-5px' }),
                    ...(handle.includes('w') ? { left: '-5px' } : { right: '-5px' }),
                  }}
                />
              ))}
              <div
                data-testid="live-selection-size-badge"
                style={{
                  position: 'absolute',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  ...(badgeInside
                    ? { top: '10px' }
                    : badgeBelow
                      ? { bottom: '-24px' }
                      : { top: '-24px' }),
                  whiteSpace: 'nowrap',
                  padding: '2px 7px',
                  borderRadius: '9999px',
                  background: '#0071E3',
                  color: '#FFFFFF',
                  fontSize: '10.5px',
                  fontWeight: 600,
                  fontVariantNumeric: 'tabular-nums',
                  boxShadow: '0 3px 10px rgba(0, 113, 227, 0.35)',
                }}
              >
                {Math.round(boxW)} × {Math.round(boxH)}
              </div>
            </div>
          );
        })()}

        {/* Combined Group / Multi-Selection Bounds */}
        {!readOnly && groupBounds && (
          <div
            data-testid="canvas-group-bounds"
            style={{
              position: 'absolute',
              left: `${groupBounds.x - 4}px`,
              top: `${groupBounds.y - 4}px`,
              width: `${groupBounds.w + 8}px`,
              height: `${groupBounds.h + 8}px`,
              border: '1.5px dashed #0071E3',
              borderRadius: '4px',
              pointerEvents: 'none',
              zIndex: 920,
            }}
          />
        )}

        {/* Drag Marquee Box */}
        {!readOnly && marqueeRect && (
          <div
            data-testid="canvas-marquee"
            style={{
              position: 'absolute',
              left: `${marqueeRect.x}px`,
              top: `${marqueeRect.y}px`,
              width: `${marqueeRect.w}px`,
              height: `${marqueeRect.h}px`,
              border: '1.5px solid #0071E3',
              background: 'rgba(0, 113, 227, 0.12)',
              borderRadius: '2px',
              pointerEvents: 'none',
              zIndex: 940,
            }}
          />
        )}

        {/* 5px Align Snap Guides */}
        {effectiveSnapGuides.x !== null && (
          <div
            data-testid="snap-guide-x"
            style={{
              position: 'absolute',
              left: `${effectiveSnapGuides.x}px`,
              top: 0,
              bottom: 0,
              width: '1.5px',
              background: '#FF3B30',
              pointerEvents: 'none',
              zIndex: 950,
            }}
          />
        )}
        {effectiveSnapGuides.y !== null && (
          <div
            data-testid="snap-guide-y"
            style={{
              position: 'absolute',
              top: `${effectiveSnapGuides.y}px`,
              left: 0,
              right: 0,
              height: '1.5px',
              background: '#FF3B30',
              pointerEvents: 'none',
              zIndex: 950,
            }}
          />
        )}
      </div>
    </div>
  );
}
