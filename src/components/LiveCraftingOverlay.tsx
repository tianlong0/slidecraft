'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  BarChart3,
  Crosshair,
  Image as ImageIcon,
  MousePointer2,
  SlidersHorizontal,
} from 'lucide-react';
import type { FreeformElement, SlideSpec } from '@/lib/schema/slide-spec';

export type LiveCraftTool = 'select' | 'shape' | 'text' | 'image' | 'chart' | 'align';

export type LiveCraftSlideStage =
  | 'queued'
  | 'perceiving'
  | 'skeleton'
  | 'hydrating'
  | 'polishing'
  | 'done';

export interface LivePerceptionBox {
  x: number;
  y: number;
  w: number;
  h: number;
  kind?: 'text' | 'region' | 'image';
}

export interface FreeformLiveCraftView {
  revealedIds?: Set<string>;
  activeElId?: string | null;
  typingElId?: string | null;
  typingCharCount?: number;
  drawingElId?: string | null;
  drawingProgress?: number;
  drawingDurationMs?: number;
  settlingElId?: string | null;
  snapGuides?: { x: number | null; y: number | null };
  animateGeometry?: boolean;
}

export interface LiveCursorState {
  x: number;
  y: number;
  visible: boolean;
  tool: LiveCraftTool;
  actionLabel: string;
  clicking: boolean;
  clickSeq: number;
  dragging: boolean;
  transitionMs: number;
}

export interface LiveMarqueeState {
  x: number;
  y: number;
  w: number;
  h: number;
  kind?: 'text' | 'region' | 'image';
  active: boolean;
}

export interface UseLiveCraftingChoreographerParams {
  enabled: boolean;
  slide: SlideSpec | undefined;
  slideIndex: number;
  liveStage: LiveCraftSlideStage | undefined;
  perceptionBoxes?: LivePerceptionBox[];
  unifyingDeck?: boolean;
}

export interface LiveCraftingChoreographerResult {
  craftView: FreeformLiveCraftView;
  cursor: LiveCursorState;
  marquee: LiveMarqueeState | null;
  activeTool: LiveCraftTool;
  liveActionSummary: string;
}

type CraftTask =
  | { key: string; kind: 'author'; elId: string }
  | { key: string; kind: 'hydrate-bg' }
  | { key: string; kind: 'hydrate-image'; elId: string }
  | { key: string; kind: 'polish'; elId: string };

interface ElementSnapshot {
  x: number;
  y: number;
  w: number;
  h: number;
  fontSizePx?: number;
  src?: string;
  hasRaster: boolean;
}

interface SlideCraftMemory {
  revealedIds: Set<string>;
  knownIds: Set<string>;
  snapshots: Map<string, ElementSnapshot>;
  lastBgUrl?: string;
  perceiveIdx: number;
  ambientIdx: number;
  lastAmbientElId: string | null;
  hadRealPerceptionBoxes: boolean;
}

interface AmbientPolishStep {
  el: FreeformElement;
  tool: LiveCraftTool;
  actionLabel: string;
  showGuides: boolean;
  clickOnFocus: boolean;
}

const FALLBACK_EDITORIAL_BOXES: LivePerceptionBox[] = [
  { x: 56, y: 36, w: 420, h: 36, kind: 'text' },
  { x: 56, y: 92, w: 680, h: 98, kind: 'text' },
  { x: 56, y: 222, w: 560, h: 204, kind: 'region' },
  { x: 56, y: 448, w: 560, h: 196, kind: 'region' },
  { x: 656, y: 186, w: 568, h: 458, kind: 'image' },
];

const EMPTY_REVEALED_SET = new Set<string>();

const DEFAULT_CURSOR: LiveCursorState = {
  x: 180,
  y: 140,
  visible: false,
  tool: 'select',
  actionLabel: '框选识读版式',
  clicking: false,
  clickSeq: 0,
  dragging: false,
  transitionMs: 320,
};

function clampX(x: number): number {
  return Math.max(14, Math.min(1266, Math.round(x)));
}

function clampY(y: number): number {
  return Math.max(14, Math.min(706, Math.round(y)));
}

function isRasterImageUrl(src?: string): boolean {
  if (!src || src === '__SC_KEEP_PREV__') return false;
  if (src.startsWith('data:image/svg+xml')) return false;
  return (
    src.startsWith('data:image/') ||
    src.startsWith('http://') ||
    src.startsWith('https://') ||
    src.startsWith('/api/')
  );
}

function countElementTextChars(el: FreeformElement): number {
  if (el.paragraphs && el.paragraphs.length > 0) {
    const joined = el.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join('\n');
    return Array.from(joined).length;
  }
  return Array.from(el.text || '').length;
}

function getAuthoringBucket(el: FreeformElement): number {
  const area = Math.max(0, el.w) * Math.max(0, el.h);
  if (el.kind === 'shape') {
    if (
      /scrim|backdrop|bg_|_bg|background|canvas_frame/i.test(el.id) ||
      area >= 320000 ||
      ((el.zIndex ?? 1) <= 2 && area >= 120000)
    ) {
      return 0;
    }
    if (area >= 18000) return 1;
    return 2;
  }
  if (el.kind === 'line' || el.kind === 'connector') return 2;
  if (el.kind === 'text') return 3;
  if (el.kind === 'chart' || el.kind === 'table') return 4;
  return 5; // image
}

function sortElementsForAuthoring(els: FreeformElement[]): FreeformElement[] {
  return [...els].sort((a, b) => {
    const ba = getAuthoringBucket(a);
    const bb = getAuthoringBucket(b);
    if (ba !== bb) return ba - bb;
    if (ba === 3) {
      // Text: top-to-bottom bands, then left-to-right (headlines before body)
      const rowA = Math.floor(a.y / 64);
      const rowB = Math.floor(b.y / 64);
      if (rowA !== rowB) return rowA - rowB;
      if (Math.abs(a.x - b.x) > 16) return a.x - b.x;
      return (b.fontSizePx ?? 16) - (a.fontSizePx ?? 16);
    }
    const za = a.zIndex ?? 1;
    const zb = b.zIndex ?? 1;
    if (za !== zb) return za - zb;
    const rowA = Math.floor(a.y / 80);
    const rowB = Math.floor(b.y / 80);
    if (rowA !== rowB) return rowA - rowB;
    return a.x - b.x;
  });
}

function findLiveSnapGuides(
  target: FreeformElement,
  peers: FreeformElement[],
  revealedIds: Set<string>,
  threshold = 6,
): { x: number | null; y: number | null } {
  const tXs = [target.x, target.x + target.w / 2, target.x + target.w];
  const tYs = [target.y, target.y + target.h / 2, target.y + target.h];

  const refXs: number[] = [640, 48, 56, 64, 72, 1208, 1216, 1224, 1232];
  const refYs: number[] = [360, 48, 56, 64, 656, 664, 672];
  for (const p of peers) {
    if (p.id === target.id || p.hidden || !revealedIds.has(p.id)) continue;
    if (p.w >= 1240 && p.h >= 680) continue;
    refXs.push(p.x, p.x + p.w / 2, p.x + p.w);
    refYs.push(p.y, p.y + p.h / 2, p.y + p.h);
  }

  let bestX: number | null = null;
  let bestDx = threshold + 0.01;
  for (const tx of tXs) {
    for (const rx of refXs) {
      if (rx <= 4 || rx >= 1276) continue;
      const d = Math.abs(tx - rx);
      if (d < bestDx) {
        bestDx = d;
        bestX = Math.round(rx);
      }
    }
  }

  let bestY: number | null = null;
  let bestDy = threshold + 0.01;
  for (const ty of tYs) {
    for (const ry of refYs) {
      if (ry <= 4 || ry >= 716) continue;
      const d = Math.abs(ty - ry);
      if (d < bestDy) {
        bestDy = d;
        bestY = Math.round(ry);
      }
    }
  }

  return { x: bestX, y: bestY };
}

function buildAmbientPolishTour(
  allEls: FreeformElement[],
  stage: LiveCraftSlideStage | undefined,
  unifyingDeck: boolean,
): AmbientPolishStep[] {
  const spatial = [...allEls].sort((a, b) => {
    const rowA = Math.floor(a.y / 90);
    const rowB = Math.floor(b.y / 90);
    if (rowA !== rowB) return rowA - rowB;
    return a.x - b.x;
  });

  const alignLabel = unifyingDeck
    ? '跨页视觉校准'
    : stage === 'polishing'
      ? '微调对齐间距'
      : '对齐检查';

  const alignTrack: AmbientPolishStep[] = spatial
    .filter(
      (e) =>
        (e.kind === 'shape' && e.w * e.h >= 12000 && getAuthoringBucket(e) !== 0) ||
        e.kind === 'chart' ||
        e.kind === 'table' ||
        (e.kind === 'text' && (e.fontSizePx ?? 16) >= 22),
    )
    .map((el) => ({
      el,
      tool: 'align',
      actionLabel: alignLabel,
      showGuides: true,
      clickOnFocus: true,
    }));

  const textTrack: AmbientPolishStep[] = spatial
    .filter((e) => e.kind === 'text')
    .map((el) => ({
      el,
      tool: 'text',
      actionLabel: '校核字号间距',
      showGuides: false,
      clickOnFocus: false,
    }));

  const realImages = spatial.filter((e) => e.kind === 'image');
  const mediaEls =
    realImages.length > 0
      ? realImages
      : spatial.filter(
          (e) =>
            e.kind === 'shape' &&
            e.w * e.h >= 18000 &&
            (/img|photo|hero|visual|slot|frame|media|illus/i.test(e.id) ||
              getAuthoringBucket(e) === 0),
        );
  const mediaTrack: AmbientPolishStep[] = mediaEls.map((el) => {
    const hasRaster = el.kind === 'image' && isRasterImageUrl(el.src);
    return {
      el,
      tool: 'image',
      actionLabel:
        stage === 'hydrating'
          ? hasRaster
            ? '校验配图构图'
            : '精绘与置入配图'
          : hasRaster
            ? '校验配图构图'
            : '预留配图区',
      showGuides: true,
      clickOnFocus: false,
    };
  });

  const dataTrack: AmbientPolishStep[] = spatial
    .filter((e) => e.kind === 'chart' || e.kind === 'table')
    .map((el) => ({
      el,
      tool: 'chart',
      actionLabel: el.kind === 'chart' ? '校核图表刻度' : '校核表格列宽',
      showGuides: true,
      clickOnFocus: false,
    }));

  const tracks =
    stage === 'hydrating'
      ? [mediaTrack, alignTrack, textTrack, dataTrack]
      : stage === 'polishing' || unifyingDeck
        ? [alignTrack, textTrack, dataTrack, mediaTrack]
        : [alignTrack, textTrack, mediaTrack, dataTrack];

  const nonEmptyTracks = tracks.filter((t) => t.length > 0);
  if (nonEmptyTracks.length === 0) {
    return spatial.map((el) => ({
      el,
      tool: 'align',
      actionLabel: alignLabel,
      showGuides: true,
      clickOnFocus: false,
    }));
  }

  const maxLen = Math.max(...nonEmptyTracks.map((t) => t.length));
  const merged: AmbientPolishStep[] = [];
  const cursors = nonEmptyTracks.map(() => 0);
  const totalCap = Math.min(18, Math.max(maxLen * nonEmptyTracks.length, 6));

  for (let round = 0; round < maxLen && merged.length < totalCap; round++) {
    for (let tIdx = 0; tIdx < nonEmptyTracks.length && merged.length < totalCap; tIdx++) {
      const track = nonEmptyTracks[tIdx];
      if (cursors[tIdx] >= track.length) continue;
      let candidate = track[cursors[tIdx]];
      const prevId = merged.length > 0 ? merged[merged.length - 1].el.id : null;
      if (prevId && candidate.el.id === prevId && cursors[tIdx] + 1 < track.length) {
        const swap = track[cursors[tIdx] + 1];
        track[cursors[tIdx] + 1] = candidate;
        candidate = swap;
      }
      cursors[tIdx] += 1;
      if (!prevId || candidate.el.id !== prevId || spatial.length <= 1) {
        merged.push(candidate);
      }
    }
  }

  return merged.length > 0 ? merged : nonEmptyTracks[0];
}

function getNormalizedPerceptionBoxes(boxes?: LivePerceptionBox[]): LivePerceptionBox[] {
  if (!boxes || boxes.length === 0) return FALLBACK_EDITORIAL_BOXES;
  const valid = boxes
    .filter(
      (b) =>
        Number.isFinite(b.x) &&
        Number.isFinite(b.y) &&
        Number.isFinite(b.w) &&
        Number.isFinite(b.h) &&
        b.w >= 28 &&
        b.h >= 14,
    )
    .map((b) => ({
      x: Math.max(8, Math.min(1240, Math.round(b.x))),
      y: Math.max(8, Math.min(690, Math.round(b.y))),
      w: Math.max(28, Math.min(1264, Math.round(b.w))),
      h: Math.max(14, Math.min(704, Math.round(b.h))),
      kind: b.kind,
    }))
    .sort((a, b) => {
      const ra = Math.floor(a.y / 110);
      const rb = Math.floor(b.y / 110);
      if (ra !== rb) return ra - rb;
      return a.x - b.x;
    })
    .slice(0, 10);
  return valid.length > 0 ? valid : FALLBACK_EDITORIAL_BOXES;
}

function getActionLabelForElement(el: FreeformElement): { tool: LiveCraftTool; label: string } {
  if (el.kind === 'text') {
    const fs = el.fontSizePx ?? 18;
    return {
      tool: 'text',
      label: fs >= 26 ? '输入标题文案' : '输入正文文案',
    };
  }
  if (el.kind === 'chart') {
    return { tool: 'chart', label: '生成原生图表' };
  }
  if (el.kind === 'table') {
    return { tool: 'chart', label: '构建对比表格' };
  }
  if (el.kind === 'image') {
    return {
      tool: 'image',
      label: isRasterImageUrl(el.src) ? '置入高清配图' : '预留配图画框',
    };
  }
  if (el.kind === 'line' || el.kind === 'connector') {
    return { tool: 'shape', label: '绘制连线导引' };
  }
  const bucket = getAuthoringBucket(el);
  if (bucket === 0) return { tool: 'shape', label: '铺设画布底板' };
  if (bucket === 1) return { tool: 'shape', label: '拖拽绘制容器' };
  return { tool: 'shape', label: '绘制装饰徽章' };
}

function createEmptySlideMemory(): SlideCraftMemory {
  return {
    revealedIds: new Set<string>(),
    knownIds: new Set<string>(),
    snapshots: new Map<string, ElementSnapshot>(),
    lastBgUrl: undefined,
    perceiveIdx: 0,
    ambientIdx: 0,
    lastAmbientElId: null,
    hadRealPerceptionBoxes: false,
  };
}

export function useLiveCraftingChoreographer({
  enabled,
  slide,
  slideIndex,
  liveStage,
  perceptionBoxes,
  unifyingDeck,
}: UseLiveCraftingChoreographerParams): LiveCraftingChoreographerResult {
  const [rawCraftView, setRawCraftView] = useState<FreeformLiveCraftView & { _slideIdx?: number }>({
    revealedIds: EMPTY_REVEALED_SET,
    animateGeometry: true,
    _slideIdx: -1,
  });
  const [cursor, setCursor] = useState<LiveCursorState>(DEFAULT_CURSOR);
  const [marquee, setMarquee] = useState<LiveMarqueeState | null>(null);

  const memoryBySlideRef = useRef<Map<number, SlideCraftMemory>>(new Map());
  const queueRef = useRef<CraftTask[]>([]);
  const queuedKeysRef = useRef<Set<string>>(new Set());
  const runningRef = useRef(false);
  const runTokenRef = useRef(0);
  const activeSlideIdxRef = useRef<number>(-1);
  const clickSeqRef = useRef(0);

  const enabledRef = useRef(enabled);
  const slideRef = useRef(slide);
  const slideIndexRef = useRef(slideIndex);
  const stageRef = useRef(liveStage);
  const perceptionBoxesRef = useRef(perceptionBoxes);
  const unifyingRef = useRef(Boolean(unifyingDeck));
  const wakeResolversRef = useRef<Array<() => void>>([]);
  const doneWakeResolversRef = useRef<Array<() => void>>([]);
  const activeTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  enabledRef.current = enabled;
  slideRef.current = slide;
  slideIndexRef.current = slideIndex;
  stageRef.current = liveStage;
  perceptionBoxesRef.current = perceptionBoxes;
  unifyingRef.current = Boolean(unifyingDeck);

  const setCraftView = (next: FreeformLiveCraftView) => {
    setRawCraftView({ ...next, _slideIdx: slideIndexRef.current });
  };

  const isStageDone = () => stageRef.current === 'done';

  const clearPendingTimers = () => {
    for (const tid of activeTimersRef.current) {
      clearTimeout(tid);
    }
    activeTimersRef.current.clear();
    const wakes = wakeResolversRef.current.splice(0);
    for (const fn of wakes) fn();
    const doneWakes = doneWakeResolversRef.current.splice(0);
    for (const fn of doneWakes) fn();
  };

  const wakeRunner = (isDone = false) => {
    const wakes = wakeResolversRef.current.splice(0);
    for (const fn of wakes) fn();
    if (isDone) {
      const doneWakes = doneWakeResolversRef.current.splice(0);
      for (const fn of doneWakes) fn();
    }
  };

  const getMemory = (idx: number): SlideCraftMemory => {
    let mem = memoryBySlideRef.current.get(idx);
    if (!mem) {
      mem = createEmptySlideMemory();
      memoryBySlideRef.current.set(idx, mem);
    }
    return mem;
  };

  const enqueueTask = (task: CraftTask) => {
    if (queuedKeysRef.current.has(task.key)) return;
    queuedKeysRef.current.add(task.key);
    queueRef.current.push(task);
  };

  const waitMs = (
    ms: number,
    token: number,
    mode: 'none' | 'ambient' | 'done-only' = 'none',
  ): Promise<boolean> => {
    if (token !== runTokenRef.current || !enabledRef.current) return Promise.resolve(false);
    if (mode === 'done-only' && stageRef.current === 'done') return Promise.resolve(true);
    if (ms <= 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(tid);
        activeTimersRef.current.delete(tid);
        resolve(token === runTokenRef.current && enabledRef.current);
      };
      const tid = setTimeout(done, ms);
      activeTimersRef.current.add(tid);
      if (mode === 'ambient') {
        wakeResolversRef.current.push(done);
      } else if (mode === 'done-only') {
        doneWakeResolversRef.current.push(done);
      }
    });
  };

  const moveCursor = (
    x: number,
    y: number,
    opts: {
      tool: LiveCraftTool;
      actionLabel: string;
      clicking?: boolean;
      click?: boolean;
      dragging?: boolean;
      transitionMs?: number;
    },
  ) => {
    if (opts.click) {
      clickSeqRef.current += 1;
    }
    const seq = clickSeqRef.current;
    setCursor({
      x: clampX(x),
      y: clampY(y),
      visible: true,
      tool: opts.tool,
      actionLabel: opts.actionLabel,
      clicking: Boolean(opts.clicking || opts.click),
      clickSeq: seq,
      dragging: Boolean(opts.dragging),
      transitionMs: opts.transitionMs ?? 280,
    });
  };

  const kickRunnerRef = useRef<() => void>(() => {});

  kickRunnerRef.current = () => {
    if (!enabledRef.current || runningRef.current) return;
    const token = runTokenRef.current;
    runningRef.current = true;

    const runLoop = async () => {
      try {
        while (token === runTokenRef.current && enabledRef.current) {
          const curSlide = slideRef.current;
          const curIdx = slideIndexRef.current;
          const curStage = stageRef.current;
          const mem = getMemory(curIdx);
          const allEls = (curSlide?.freeform?.elements || []).filter((e) => !e.hidden);

          // 1) Process queued tasks first
          const task = queueRef.current.shift();
          if (task) {
            queuedKeysRef.current.delete(task.key);
            const isFastCatchUp = curStage === 'done';
            const remainingLen = queueRef.current.length;

            if (task.kind === 'author') {
              const el = allEls.find((e) => e.id === task.elId);
              if (!el) continue;

              const { tool, label } = getActionLabelForElement(el);
              setMarquee(null);

              // Adaptive catch-up when stage === 'done': snappy 60ms hops, batch tiny extras
              if (isFastCatchUp) {
                const cx = el.x + el.w * 0.5;
                const cy = el.y + el.h * 0.5;
                mem.revealedIds.add(el.id);

                // If huge backlog left on done, also reveal 1 more item right away to keep <= 750ms
                if (remainingLen > 10) {
                  const extra = queueRef.current[0];
                  if (extra && extra.kind === 'author') {
                    queueRef.current.shift();
                    queuedKeysRef.current.delete(extra.key);
                    mem.revealedIds.add(extra.elId);
                  }
                }

                moveCursor(cx, cy, {
                  tool,
                  actionLabel: label,
                  click: true,
                  transitionMs: 65,
                });
                setCraftView({
                  revealedIds: new Set(mem.revealedIds),
                  activeElId: el.id,
                  snapGuides: findLiveSnapGuides(el, allEls, mem.revealedIds),
                  animateGeometry: true,
                });
                if (!(await waitMs(60, token))) break;
                continue;
              }

              // Human-designer crafting cadence: deliberate drawing & typing during skeleton,
              // gently scaling only on very dense slides or once hydration images arrive.
              const hasPendingHydrate = queueRef.current.some(
                (t) => t.kind === 'hydrate-image' || t.kind === 'hydrate-bg',
              );
              const paceFactor = hasPendingHydrate
                ? 0.72
                : remainingLen > 30
                  ? 0.78
                  : remainingLen > 22
                    ? 0.88
                    : 1.0;

              if (el.kind === 'text') {
                const totalChars = countElementTextChars(el);
                const startX =
                  el.align === 'center'
                    ? el.x + el.w * 0.5
                    : el.align === 'right'
                      ? el.x + Math.max(12, el.w - 18)
                      : el.x + 14;
                const startY = el.y + Math.min(26, Math.max(12, el.h * 0.45));

                // Glide to text box & click (~105ms)
                moveCursor(startX, startY, {
                  tool: 'text',
                  actionLabel: label,
                  transitionMs: Math.round(150 * paceFactor),
                });
                if (!(await waitMs(Math.round(105 * paceFactor), token, 'done-only'))) break;

                mem.revealedIds.add(el.id);
                const guides = findLiveSnapGuides(el, allEls, mem.revealedIds);
                moveCursor(startX, startY, {
                  tool: 'text',
                  actionLabel: label,
                  click: true,
                  transitionMs: 85,
                });

                if (totalChars <= 1) {
                  setCraftView({
                    revealedIds: new Set(mem.revealedIds),
                    activeElId: el.id,
                    typingElId: el.id,
                    typingCharCount: totalChars,
                    snapGuides: guides,
                    animateGeometry: true,
                  });
                  if (!(await waitMs(Math.round(140 * paceFactor), token, 'done-only'))) break;
                  setCraftView({
                    revealedIds: new Set(mem.revealedIds),
                    activeElId: el.id,
                    typingElId: null,
                    snapGuides: { x: null, y: null },
                    animateGeometry: true,
                  });
                  if (!(await waitMs(Math.round(65 * paceFactor), token, 'done-only'))) break;
                  continue;
                }

                // Multi-step smooth character streaming (~480–720ms total per text box)
                const totalTypeMs = Math.round(
                  Math.max(315, Math.min(540, 290 + totalChars * 5.2)) * paceFactor,
                );
                const steps = Math.max(5, Math.min(12, Math.ceil(totalChars / 2)));
                const stepMs = Math.max(36, Math.round(totalTypeMs / steps));
                const endCursorX =
                  el.align === 'right'
                    ? Math.max(el.x + 12, startX - Math.min(el.w * 0.65, 220))
                    : Math.min(el.x + el.w - 12, startX + Math.min(el.w * 0.72, 260));
                const multiLine = el.h >= 68 && totalChars > 22;

                for (let s = 1; s <= steps; s++) {
                  if (isStageDone()) {
                    // Instant finish typing if slide completes mid-sentence
                    break;
                  }
                  const frac = s / steps;
                  const charCount = Math.max(1, Math.round(totalChars * frac));
                  const lineFrac = multiLine
                    ? frac <= 0.55
                      ? frac / 0.55
                      : (frac - 0.55) / 0.45
                    : frac;
                  const curX = startX + (endCursorX - startX) * lineFrac;
                  const curY = multiLine
                    ? startY +
                      Math.min(el.h * 0.42, 34) * (frac > 0.55 ? (frac - 0.55) / 0.45 : 0)
                    : startY;
                  moveCursor(curX, curY, {
                    tool: 'text',
                    actionLabel: label,
                    transitionMs: stepMs + 22,
                  });
                  setCraftView({
                    revealedIds: new Set(mem.revealedIds),
                    activeElId: el.id,
                    typingElId: el.id,
                    typingCharCount: charCount,
                    snapGuides: s <= 2 ? guides : { x: null, y: null },
                    animateGeometry: true,
                  });
                  if (!(await waitMs(stepMs, token, 'done-only'))) break;
                }

                // Clear typing caret so final rich text settles cleanly
                setCraftView({
                  revealedIds: new Set(mem.revealedIds),
                  activeElId: el.id,
                  typingElId: null,
                  snapGuides: { x: null, y: null },
                  animateGeometry: true,
                });
                if (!(await waitMs(Math.round(65 * paceFactor), token, 'done-only'))) break;
              } else {
                // Shape / Line / Connector / Chart / Table / Image frame: ~420–560ms diagonal drag-draw
                const bucket = getAuthoringBucket(el);
                const isBgPanel = bucket === 0;
                const isSubstantial =
                  el.kind === 'chart' ||
                  el.kind === 'table' ||
                  el.kind === 'image' ||
                  bucket <= 1;
                const x0 = isBgPanel ? el.x + 28 : el.x;
                const y0 = isBgPanel ? el.y + 28 : el.y;
                const x1 = isBgPanel ? el.x + el.w - 28 : el.x + el.w;
                const y1 = isBgPanel ? el.y + el.h - 28 : el.y + el.h;
                const dragMs = Math.round((isSubstantial ? 305 : 235) * paceFactor);

                // Glide to top-left corner (~90–110ms)
                moveCursor(x0, y0, {
                  tool,
                  actionLabel: label,
                  transitionMs: Math.round((isSubstantial ? 160 : 125) * paceFactor),
                });
                if (
                  !(await waitMs(
                    Math.round((isSubstantial ? 110 : 90) * paceFactor),
                    token,
                    'done-only',
                  ))
                ) {
                  break;
                }

                // Press down + reveal at initial tiny scale (40ms = >=2 paint frames for crisp 0.1->1 expansion)
                mem.revealedIds.add(el.id);
                const guides = findLiveSnapGuides(el, allEls, mem.revealedIds);
                if (isStageDone()) {
                  setCraftView({
                    revealedIds: new Set(mem.revealedIds),
                    activeElId: el.id,
                    drawingElId: null,
                    snapGuides: { x: null, y: null },
                    animateGeometry: true,
                  });
                  continue;
                }
                moveCursor(x0, y0, {
                  tool,
                  actionLabel: label,
                  click: true,
                  dragging: true,
                  transitionMs: 55,
                });
                setCraftView({
                  revealedIds: new Set(mem.revealedIds),
                  activeElId: el.id,
                  drawingElId: el.id,
                  drawingProgress: 0.1,
                  drawingDurationMs: dragMs,
                  snapGuides: { x: null, y: null },
                  animateGeometry: true,
                });
                if (!(await waitMs(40, token, 'done-only'))) break;
                if (isStageDone()) {
                  setCraftView({
                    revealedIds: new Set(mem.revealedIds),
                    activeElId: el.id,
                    drawingElId: null,
                    snapGuides: { x: null, y: null },
                    animateGeometry: true,
                  });
                  continue;
                }

                // Drag diagonally to bottom-right while element & selection frame expand + flash #FF3B30 snap guides
                moveCursor(x1, y1, {
                  tool,
                  actionLabel: label,
                  dragging: true,
                  transitionMs: dragMs,
                });
                setCraftView({
                  revealedIds: new Set(mem.revealedIds),
                  activeElId: el.id,
                  drawingElId: el.id,
                  drawingProgress: 1,
                  drawingDurationMs: dragMs,
                  snapGuides: guides,
                  animateGeometry: true,
                });
                if (
                  !(await waitMs(dragMs + Math.round(35 * paceFactor), token, 'done-only'))
                ) {
                  break;
                }

                // Release drag & settle
                moveCursor(x1, y1, {
                  tool,
                  actionLabel: label,
                  dragging: false,
                  transitionMs: 110,
                });
                setCraftView({
                  revealedIds: new Set(mem.revealedIds),
                  activeElId: el.id,
                  drawingElId: null,
                  snapGuides: { x: null, y: null },
                  animateGeometry: true,
                });
                if (
                  !(await waitMs(
                    Math.round((isSubstantial ? 55 : 45) * paceFactor),
                    token,
                    'done-only',
                  ))
                ) {
                  break;
                }
              }
              continue;
            }

            if (task.kind === 'hydrate-bg') {
              setMarquee(null);
              const focusX = 640;
              const focusY = 330;
              if (isFastCatchUp) {
                moveCursor(focusX, focusY, {
                  tool: 'image',
                  actionLabel: '置入高清背景图',
                  click: true,
                  transitionMs: 65,
                });
                setCraftView({
                  revealedIds: new Set(mem.revealedIds),
                  activeElId: null,
                  animateGeometry: true,
                });
                if (!(await waitMs(60, token))) break;
                continue;
              }
              moveCursor(focusX, focusY, {
                tool: 'image',
                actionLabel: '置入高清背景图',
                transitionMs: 220,
              });
              if (!(await waitMs(170, token, 'done-only'))) break;
              moveCursor(focusX, focusY, {
                tool: 'image',
                actionLabel: '置入高清背景图',
                click: true,
                transitionMs: 95,
              });
              setCraftView({
                revealedIds: new Set(mem.revealedIds),
                activeElId: null,
                animateGeometry: true,
              });
              if (!(await waitMs(320, token, 'done-only'))) break;
              continue;
            }

            if (task.kind === 'hydrate-image') {
              const el = allEls.find((e) => e.id === task.elId);
              if (!el) continue;
              setMarquee(null);
              const cx = el.x + el.w * 0.5;
              const cy = el.y + el.h * 0.5;

              if (isFastCatchUp) {
                mem.revealedIds.add(el.id);
                moveCursor(cx, cy, {
                  tool: 'image',
                  actionLabel: '置入高清配图',
                  click: true,
                  transitionMs: 65,
                });
                setCraftView({
                  revealedIds: new Set(mem.revealedIds),
                  activeElId: el.id,
                  settlingElId: null,
                  snapGuides: findLiveSnapGuides(el, allEls, mem.revealedIds),
                  animateGeometry: true,
                });
                if (!(await waitMs(60, token))) break;
                continue;
              }

              // ~500ms tactile image drop-in: glide (150ms) -> click ripple + scale-in (130ms) -> crisp settle (220ms)
              moveCursor(cx, cy, {
                tool: 'image',
                actionLabel: '置入高清配图',
                transitionMs: 210,
              });
              if (!(await waitMs(150, token, 'done-only'))) break;

              mem.revealedIds.add(el.id);
              const guides = findLiveSnapGuides(el, allEls, mem.revealedIds);
              moveCursor(cx, cy, {
                tool: 'image',
                actionLabel: '置入高清配图',
                click: true,
                transitionMs: 90,
              });
              setCraftView({
                revealedIds: new Set(mem.revealedIds),
                activeElId: el.id,
                settlingElId: el.id,
                snapGuides: guides,
                animateGeometry: true,
              });
              if (!(await waitMs(130, token, 'done-only'))) break;

              setCraftView({
                revealedIds: new Set(mem.revealedIds),
                activeElId: el.id,
                settlingElId: null,
                snapGuides: { x: null, y: null },
                animateGeometry: true,
              });
              if (!(await waitMs(220, token, 'done-only'))) break;
              continue;
            }

            if (task.kind === 'polish') {
              const el = allEls.find((e) => e.id === task.elId);
              if (!el) continue;
              setMarquee(null);
              mem.revealedIds.add(el.id);
              const tx = el.x + el.w * 0.5;
              const ty = el.y + el.h * 0.5;
              const guides = findLiveSnapGuides(el, allEls, mem.revealedIds, 8);
              const alignLabel = unifyingRef.current ? '跨页视觉校准' : '微调对齐间距';

              if (isFastCatchUp) {
                moveCursor(tx, ty, {
                  tool: 'align',
                  actionLabel: alignLabel,
                  click: true,
                  transitionMs: 65,
                });
                setCraftView({
                  revealedIds: new Set(mem.revealedIds),
                  activeElId: el.id,
                  snapGuides: guides,
                  animateGeometry: true,
                });
                if (!(await waitMs(60, token))) break;
                continue;
              }

              moveCursor(tx, ty, {
                tool: 'align',
                actionLabel: alignLabel,
                transitionMs: 220,
              });
              if (!(await waitMs(120, token, 'done-only'))) break;

              moveCursor(tx, ty, {
                tool: 'align',
                actionLabel: alignLabel,
                click: true,
                transitionMs: 90,
              });
              setCraftView({
                revealedIds: new Set(mem.revealedIds),
                activeElId: el.id,
                snapGuides: guides,
                animateGeometry: true,
              });
              if (!(await waitMs(240, token, 'done-only'))) break;

              setCraftView({
                revealedIds: new Set(mem.revealedIds),
                activeElId: el.id,
                snapGuides: { x: null, y: null },
                animateGeometry: true,
              });
              if (!(await waitMs(70, token, 'done-only'))) break;
              continue;
            }
          }

          // 2) Queue is empty — run ambient phase-appropriate choreography!
          if (allEls.length === 0) {
            // Phase 1: Perceiving — continuously glide & drag Figma blue marquee across regions
            const boxes = getNormalizedPerceptionBoxes(perceptionBoxesRef.current);
            const box = boxes[mem.perceiveIdx % boxes.length];
            mem.perceiveIdx = (mem.perceiveIdx + 1) % boxes.length;

            const regionLabel =
              box.kind === 'image'
                ? '框选识读视觉区'
                : box.kind === 'text'
                  ? '框选识读文案区'
                  : '框选识读版式';

            setMarquee(null);
            moveCursor(box.x, box.y, {
              tool: 'select',
              actionLabel: regionLabel,
              transitionMs: 260,
            });
            if (!(await waitMs(230, token, 'ambient'))) break;
            if (queueRef.current.length > 0 || (slideRef.current?.freeform?.elements?.length ?? 0) > 0) {
              setMarquee(null);
              continue;
            }

            // Click & start marquee drag
            moveCursor(box.x, box.y, {
              tool: 'select',
              actionLabel: regionLabel,
              click: true,
              dragging: true,
              transitionMs: 60,
            });
            setMarquee({
              x: box.x,
              y: box.y,
              w: 18,
              h: 14,
              kind: box.kind,
              active: true,
            });
            if (!(await waitMs(40, token, 'ambient'))) break;
            if (queueRef.current.length > 0) {
              setMarquee(null);
              continue;
            }

            // Drag diagonally to expand marquee box
            moveCursor(box.x + box.w, box.y + box.h, {
              tool: 'select',
              actionLabel: regionLabel,
              dragging: true,
              transitionMs: 360,
            });
            setMarquee({
              x: box.x,
              y: box.y,
              w: box.w,
              h: box.h,
              kind: box.kind,
              active: true,
            });
            if (!(await waitMs(560, token, 'ambient'))) break;
            if (queueRef.current.length > 0) {
              setMarquee(null);
              continue;
            }

            moveCursor(box.x + box.w, box.y + box.h, {
              tool: 'select',
              actionLabel: regionLabel,
              dragging: false,
              transitionMs: 140,
            });
            if (!(await waitMs(180, token, 'ambient'))) break;
            continue;
          }

          // All native elements exist & queue is empty: ensure 100% revealed
          let missingReveal = false;
          for (const el of allEls) {
            if (!mem.revealedIds.has(el.id)) {
              mem.revealedIds.add(el.id);
              missingReveal = true;
            }
          }
          if (missingReveal) {
            setCraftView({
              revealedIds: new Set(mem.revealedIds),
              activeElId: null,
              animateGeometry: true,
            });
          }

          if (curStage === 'done' && !unifyingRef.current) {
            setMarquee(null);
            setCraftView({
              revealedIds: new Set(mem.revealedIds),
              activeElId: null,
              snapGuides: { x: null, y: null },
              animateGeometry: true,
            });
            moveCursor(1170, 646, {
              tool: 'select',
              actionLabel: '本页排版就绪',
              transitionMs: 280,
            });
            // Park until new slide/tasks wake us
            if (!(await waitMs(1400, token, 'ambient'))) break;
            continue;
          }

          // Purposeful varied ambient polish tour across real placed elements
          // (cycles align check with brief #FF3B30 snap guides + typography spacing + image slot check)
          const tour = buildAmbientPolishTour(allEls, curStage, unifyingRef.current);
          if (tour.length > 0) {
            let pickIdx = mem.ambientIdx % tour.length;
            if (tour.length > 1 && tour[pickIdx].el.id === mem.lastAmbientElId) {
              pickIdx = (pickIdx + 1) % tour.length;
            }
            mem.ambientIdx = pickIdx + 1;
            const step = tour[pickIdx];
            mem.lastAmbientElId = step.el.id;

            const tx =
              step.tool === 'text'
                ? step.el.align === 'center'
                  ? step.el.x + step.el.w * 0.5
                  : step.el.x + Math.min(Math.max(18, step.el.w * 0.35), 96)
                : step.el.x + step.el.w * 0.5;
            const ty =
              step.tool === 'text'
                ? step.el.y + Math.min(28, Math.max(14, step.el.h * 0.45))
                : step.el.y + step.el.h * 0.5;

            moveCursor(tx, ty, {
              tool: step.tool,
              actionLabel: step.actionLabel,
              transitionMs: 360,
            });
            if (!(await waitMs(280, token, 'ambient'))) break;
            if (queueRef.current.length > 0 || isStageDone()) continue;

            const guides = step.showGuides
              ? findLiveSnapGuides(step.el, allEls, mem.revealedIds, 10)
              : { x: null, y: null };
            if (step.clickOnFocus) {
              moveCursor(tx, ty, {
                tool: step.tool,
                actionLabel: step.actionLabel,
                click: true,
                transitionMs: 90,
              });
            }
            setCraftView({
              revealedIds: new Set(mem.revealedIds),
              activeElId: step.el.id,
              snapGuides: guides,
              animateGeometry: true,
            });
            if (!(await waitMs(460, token, 'ambient'))) break;
            if (queueRef.current.length > 0 || isStageDone()) continue;

            // Briefly clear snap guides so red alignment guides pulse cleanly
            setCraftView({
              revealedIds: new Set(mem.revealedIds),
              activeElId: step.el.id,
              snapGuides: { x: null, y: null },
              animateGeometry: true,
            });
            if (!(await waitMs(240, token, 'ambient'))) break;
          } else {
            if (!(await waitMs(500, token, 'ambient'))) break;
          }
        }
      } finally {
        if (token === runTokenRef.current) {
          runningRef.current = false;
        }
      }
    };

    void runLoop();
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      runTokenRef.current += 1;
      runningRef.current = false;
      clearPendingTimers();
    };
  }, []);

  // Main synchronization effect: handles enable/disable, slide switches, and incremental SSE diffs
  useEffect(() => {
    if (!enabled || !slide) {
      runTokenRef.current += 1;
      runningRef.current = false;
      clearPendingTimers();
      queueRef.current = [];
      queuedKeysRef.current.clear();
      memoryBySlideRef.current.clear();
      activeSlideIdxRef.current = -1;
      setMarquee(null);
      setCursor(DEFAULT_CURSOR);
      setRawCraftView({ animateGeometry: false, _slideIdx: -1 });
      return;
    }

    const slideChanged = activeSlideIdxRef.current !== slideIndex;
    if (slideChanged) {
      activeSlideIdxRef.current = slideIndex;
      runTokenRef.current += 1;
      runningRef.current = false;
      clearPendingTimers();
      queueRef.current = [];
      queuedKeysRef.current.clear();
      setMarquee(null);
    }

    const mem = getMemory(slideIndex);
    const visibleEls = (slide.freeform?.elements || []).filter((e) => !e.hidden);
    const bgUrl = slide.freeform?.backgroundDataUrl;

    // 1) Detect brand-new elements to author progressively (or drop-in newly hydrated raster images)
    const hadKnownBeforeBatch = mem.knownIds.size > 0;
    const newElements = visibleEls.filter((el) => !mem.knownIds.has(el.id));
    if (newElements.length > 0) {
      const ordered = sortElementsForAuthoring(newElements);
      for (const el of ordered) {
        mem.knownIds.add(el.id);
        mem.snapshots.set(el.id, {
          x: el.x,
          y: el.y,
          w: el.w,
          h: el.h,
          fontSizePx: el.fontSizePx,
          src: el.src,
          hasRaster: isRasterImageUrl(el.src),
        });
        if (hadKnownBeforeBatch && el.kind === 'image' && isRasterImageUrl(el.src)) {
          enqueueTask({
            key: `hydrate-img:${el.id}:${(el.src || '').slice(-16)}`,
            kind: 'hydrate-image',
            elId: el.id,
          });
        } else {
          enqueueTask({ key: `author:${el.id}`, kind: 'author', elId: el.id });
        }
      }
    }

    // 2) Detect backdrop hydration
    if (bgUrl && bgUrl !== '__SC_KEEP_PREV__' && bgUrl !== mem.lastBgUrl) {
      const hadPrevBg = Boolean(mem.lastBgUrl);
      mem.lastBgUrl = bgUrl;
      if (hadPrevBg || mem.revealedIds.size > 0 || visibleEls.length > 0) {
        enqueueTask({ key: `hydrate-bg:${bgUrl.slice(-24)}`, kind: 'hydrate-bg' });
      }
    }

    // 3) Detect hydrated image elements & geometry/typography polish adjustments on existing elements
    const polishCandidates: Array<{ elId: string; delta: number }> = [];
    for (const el of visibleEls) {
      const prevSnap = mem.snapshots.get(el.id);
      if (!prevSnap) continue;
      const nextHasRaster = isRasterImageUrl(el.src);

      // Image hydration (placeholder/empty -> raster, or raster changed)
      if (
        el.kind === 'image' &&
        nextHasRaster &&
        el.src !== prevSnap.src &&
        mem.revealedIds.has(el.id)
      ) {
        enqueueTask({
          key: `hydrate-img:${el.id}:${(el.src || '').slice(-16)}`,
          kind: 'hydrate-image',
          elId: el.id,
        });
      }

      // Geometry / fontSize adjustments for polishing / done glide
      const dx = Math.abs(el.x - prevSnap.x);
      const dy = Math.abs(el.y - prevSnap.y);
      const dw = Math.abs(el.w - prevSnap.w);
      const dh = Math.abs(el.h - prevSnap.h);
      const df = Math.abs((el.fontSizePx ?? 0) - (prevSnap.fontSizePx ?? 0));
      const totalDelta = dx + dy + dw + dh + df * 4;
      if (
        mem.revealedIds.has(el.id) &&
        (dx >= 2 || dy >= 2 || dw >= 2 || dh >= 2 || df >= 0.5)
      ) {
        polishCandidates.push({ elId: el.id, delta: totalDelta });
      }

      mem.snapshots.set(el.id, {
        x: el.x,
        y: el.y,
        w: el.w,
        h: el.h,
        fontSizePx: el.fontSizePx,
        src: el.src,
        hasRaster: nextHasRaster,
      });
    }

    if (polishCandidates.length > 0) {
      polishCandidates.sort((a, b) => b.delta - a.delta);
      for (const item of polishCandidates.slice(0, 3)) {
        enqueueTask({
          key: `polish:${item.elId}:${Math.round(item.delta)}`,
          kind: 'polish',
          elId: item.elId,
        });
      }
    }

    // Immediately sync revealedIds on slide switch or first element arrival so unrevealed elements don't flash!
    if (slideChanged || newElements.length > 0) {
      setRawCraftView((prev) => ({
        ...(slideChanged ? {} : prev),
        revealedIds: new Set(mem.revealedIds),
        ...(slideChanged
          ? {
              activeElId: null,
              typingElId: null,
              drawingElId: null,
              settlingElId: null,
              snapGuides: { x: null, y: null },
            }
          : {}),
        animateGeometry: true,
        _slideIdx: slideIndex,
      }));
    }

    const hasRealPerception = Boolean(perceptionBoxes && perceptionBoxes.length > 0);
    const perceptionBoxesJustArrived = hasRealPerception && !mem.hadRealPerceptionBoxes;
    if (perceptionBoxesJustArrived) {
      mem.hadRealPerceptionBoxes = true;
      mem.perceiveIdx = 0;
    }

    // Wake sleeping ambient step if new tasks, real perceptionBoxes, or stage='done' arrived
    if (queueRef.current.length > 0 || perceptionBoxesJustArrived || liveStage === 'done') {
      wakeRunner(liveStage === 'done');
    }

    kickRunnerRef.current();
  }, [enabled, slide, slideIndex, liveStage, perceptionBoxes, unifyingDeck]);

  const effectiveCraftView: FreeformLiveCraftView = !enabled
    ? { animateGeometry: false }
    : rawCraftView._slideIdx === slideIndex
      ? rawCraftView
      : {
          revealedIds: memoryBySlideRef.current.get(slideIndex)?.revealedIds ?? EMPTY_REVEALED_SET,
          activeElId: null,
          typingElId: null,
          drawingElId: null,
          settlingElId: null,
          snapGuides: { x: null, y: null },
          animateGeometry: true,
        };

  return {
    craftView: effectiveCraftView,
    cursor,
    marquee,
    activeTool: cursor.tool,
    liveActionSummary: cursor.actionLabel,
  };
}

interface LiveCraftingOverlayProps {
  scale: number;
  stageW: number;
  stageH: number;
  cursor: LiveCursorState;
  marquee: LiveMarqueeState | null;
}

function CursorToolSubBadge({ tool }: { tool: LiveCraftTool }) {
  if (tool === 'text') {
    return (
      <span className="font-serif text-[10px] font-bold leading-none text-white">I</span>
    );
  }
  if (tool === 'shape') {
    return <Crosshair className="h-2.5 w-2.5 text-white" strokeWidth={2.4} />;
  }
  if (tool === 'image') {
    return <ImageIcon className="h-2.5 w-2.5 text-white" strokeWidth={2.2} />;
  }
  if (tool === 'chart') {
    return <BarChart3 className="h-2.5 w-2.5 text-white" strokeWidth={2.2} />;
  }
  if (tool === 'align') {
    return <SlidersHorizontal className="h-2.5 w-2.5 text-white" strokeWidth={2.2} />;
  }
  return <MousePointer2 className="h-2.5 w-2.5 text-white" strokeWidth={2.2} />;
}

export function LiveCraftingOverlay({
  scale,
  stageW,
  stageH,
  cursor,
  marquee,
}: LiveCraftingOverlayProps) {
  const screenX = Math.round(cursor.x * scale);
  const screenY = Math.round(cursor.y * scale);
  const flipPillLeft = cursor.x > 960;
  const flipPillUp = cursor.y > 625;

  const marqueeRegionTag =
    marquee?.kind === 'image'
      ? '主视觉'
      : marquee?.kind === 'text'
        ? '文案区'
        : '版式区';

  return (
    <div
      data-testid="live-crafting-overlay"
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden select-none"
      style={{ width: `${stageW}px`, height: `${stageH}px` }}
    >
      <style>{`
        @keyframes scLiveClickRipple {
          0% {
            transform: translate(-50%, -50%) scale(0.32);
            opacity: 0.9;
          }
          100% {
            transform: translate(-50%, -50%) scale(2.25);
            opacity: 0;
          }
        }
        @keyframes scLiveCaretBlink {
          0%, 49% { opacity: 1; }
          50%, 100% { opacity: 0; }
        }
      `}</style>

      {/* Scaled 1280x720 Layer for Figma Blue Perceiving Marquee Box */}
      <div
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: '1280px',
          height: '720px',
          transform: `scale(${scale})`,
          transformOrigin: 'top left',
        }}
      >
        {marquee?.active && (
          <div
            data-testid="live-perceive-marquee"
            style={{
              position: 'absolute',
              left: `${marquee.x}px`,
              top: `${marquee.y}px`,
              width: `${marquee.w}px`,
              height: `${marquee.h}px`,
              backgroundColor: 'rgba(0, 113, 227, 0.12)',
              border: '1.5px solid #0071E3',
              borderRadius: '3px',
              boxShadow: '0 0 0 1px rgba(255, 255, 255, 0.35) inset',
              transition:
                'left 320ms cubic-bezier(0.22, 1, 0.36, 1), top 320ms cubic-bezier(0.22, 1, 0.36, 1), width 340ms cubic-bezier(0.22, 1, 0.36, 1), height 340ms cubic-bezier(0.22, 1, 0.36, 1)',
            }}
          >
            {/* 4 Corner Ticks */}
            {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
              <span
                key={corner}
                style={{
                  position: 'absolute',
                  width: '7px',
                  height: '7px',
                  backgroundColor: '#FFFFFF',
                  border: '1.5px solid #0071E3',
                  borderRadius: '1.5px',
                  ...(corner.includes('n') ? { top: '-4px' } : { bottom: '-4px' }),
                  ...(corner.includes('w') ? { left: '-4px' } : { right: '-4px' }),
                }}
              />
            ))}

            {/* Live W × H Readout Pill */}
            <div
              style={{
                position: 'absolute',
                left: 0,
                ...(marquee.y < 34 ? { bottom: '-26px' } : { top: '-26px' }),
                whiteSpace: 'nowrap',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                padding: '2px 8px',
                borderRadius: '9999px',
                backgroundColor: '#0071E3',
                color: '#FFFFFF',
                fontSize: '11px',
                fontWeight: 600,
                fontVariantNumeric: 'tabular-nums',
                boxShadow: '0 4px 14px rgba(0, 113, 227, 0.38)',
              }}
            >
              <span>{marqueeRegionTag}</span>
              <span style={{ opacity: 0.7 }}>·</span>
              <span>
                {Math.round(marquee.w)} × {Math.round(marquee.h)}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Screen-Space Crisp Virtual AI Designer Cursor */}
      {cursor.visible && (
        <div
          data-testid="live-virtual-cursor"
          data-live-tool={cursor.tool}
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            transform: `translate3d(${screenX}px, ${screenY}px, 0)`,
            transition: `transform ${cursor.transitionMs}ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease`,
            willChange: 'transform',
          }}
        >
          {/* Click Ripple Ring at exact pointer hotspot */}
          {cursor.clickSeq > 0 && (
            <span
              key={cursor.clickSeq}
              style={{
                position: 'absolute',
                left: '1px',
                top: '1px',
                width: '22px',
                height: '22px',
                borderRadius: '9999px',
                border: '2px solid #0071E3',
                backgroundColor: 'rgba(0, 113, 227, 0.16)',
                animation: 'scLiveClickRipple 420ms cubic-bezier(0.22, 1, 0.36, 1) forwards',
              }}
            />
          )}

          {/* Crisp macOS / Figma-style SVG Pointer Arrow */}
          <div
            style={{
              position: 'relative',
              transform: cursor.clicking ? 'scale(0.88)' : 'scale(1)',
              transformOrigin: 'top left',
              transition: 'transform 110ms ease-out',
              filter: 'drop-shadow(0 3px 7px rgba(0, 0, 0, 0.34))',
            }}
          >
            <svg
              width="24"
              height="26"
              viewBox="0 0 24 26"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              style={{ display: 'block', overflow: 'visible' }}
            >
              <path
                d="M2.2 1.8L2.2 21.1L7.4 16.4L10.8 23.8L13.9 22.4L10.5 15.1L17.6 15.1L2.2 1.8Z"
                fill="#141416"
                stroke="#FFFFFF"
                strokeWidth="1.85"
                strokeLinejoin="round"
              />
            </svg>

            {/* Contextual Tool Sub-Badge */}
            <div
              style={{
                position: 'absolute',
                left: '14px',
                top: '16px',
                width: '17px',
                height: '17px',
                borderRadius: '9999px',
                backgroundColor: '#0071E3',
                border: '1.5px solid #FFFFFF',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 2px 8px rgba(0, 113, 227, 0.45)',
              }}
            >
              <CursorToolSubBadge tool={cursor.tool} />
            </div>
          </div>

          {/* Floating Glass Action Pill */}
          <div
            data-testid="live-cursor-action-pill"
            style={{
              position: 'absolute',
              ...(flipPillLeft ? { right: '14px' } : { left: '28px' }),
              ...(flipPillUp ? { bottom: '18px' } : { top: '20px' }),
              whiteSpace: 'nowrap',
            }}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-[#18181B]/88 px-2.5 py-1 text-[11px] font-medium tracking-[-0.01em] text-white shadow-[0_6px_22px_rgba(0,0,0,0.3)] backdrop-blur-md"
          >
            <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[#0A84FF]" />
            <span>{cursor.actionLabel}</span>
          </div>
        </div>
      )}
    </div>
  );
}
