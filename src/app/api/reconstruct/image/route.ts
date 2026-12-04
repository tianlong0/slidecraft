import { NextRequest, NextResponse } from 'next/server';
import {
  hasUsableVisionConfig,
  isPermanentVisionApiError,
  isProtectedServerKeyError,
  resolveAiConfig,
  type AiProviderConfig,
} from '@/lib/ai/config';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';
import { canUseGeminiImageEdit } from '@/lib/ai/image-provider';
import {
  auditAndRefineSlideAgainstReference,
  forwardAuthorSlideFromGrid,
  planStoryboardBackdropAllocation,
  VisionKeyRequiredError,
  VlmPlanningError,
} from '@/lib/ai/forward-author';
import { rebuildAsymmetricSvgPathForElement } from '@/lib/ai/forward-author/typography-guard';
import {
  createDeckDesignMemory,
  finalizeDeckDesignMemoryAcrossSlides,
  planDeckVisualStrategyViaVlm,
  updateDeckDesignMemoryFromSlide,
  type DeckSlideRole,
  type DeckVisualPlan,
  type VisualSlidePlan,
} from '@/lib/ai/visual-planner';
import { repairInvisibleLowContrastTextRuns } from '@/lib/ai/visual-decompiler';
import {
  buildReconstructedDeckFromResults,
  extractMasterTemplateFromGrid,
  reconstructImageWithOptionalGemini,
  resolveStoryboardWebPhotoPolicy,
} from '@/lib/ai/pipeline';
import { measureAndRepairSlide } from '@/lib/compiler/layout-measurer';
import { createShowcaseDemoDeck } from '@/lib/demo/showcase-deck';
import {
  detectGridLayoutViaPython,
  extractRawPerceptionViaPython,
  reconstructImageViaPython,
  reconstructPdfViaPython,
  renderPdfPagesViaPython,
  sliceStoryboardGridViaPython,
  stitchPagesGridViaPython,
  type RawSlidePerceptionResult,
  type ReconstructedSlideResult,
} from '@/lib/python/bridge';
import type { DeckSpec, FreeformElement, SlideSpec } from '@/lib/schema/slide-spec';
import { saveDeck } from '@/lib/storage/deck-store';
import { cloneThemePreset } from '@/lib/themes/presets';

export const runtime = 'nodejs';

type ReconstructMode = 'layer-4' | 'vlm-decompile';
type DetectedGridLayout = 'single' | '2x1' | '3x1' | '2x2' | '3x2' | '3x3';
type GridSheetLayout = 'auto' | DetectedGridLayout;

function parseGridDimensions(layout: DetectedGridLayout): [number, number] | null {
  switch (layout) {
    case '2x1':
      return [2, 1];
    case '3x1':
      return [3, 1];
    case '2x2':
      return [2, 2];
    case '3x2':
      return [3, 2];
    case '3x3':
      return [3, 3];
    default:
      return null;
  }
}

type ReconstructProgressEvent =
  | {
      type: 'progress';
      percent: number;
      phase: 'detect' | 'plan' | 'build' | 'refine' | 'save';
      message: string;
      currentSlide?: number;
      totalSlides?: number;
    }
  | {
      type: 'layout_detected';
      layout: DetectedGridLayout | 'multi' | 'pdf';
      totalSlides: number;
    }
  | {
      type: 'slide_done';
      slideIndex: number;
      totalSlides: number;
      title: string;
      compositeFidelity?: number;
    };

class ReconstructAbortError extends Error {
  constructor() {
    super('已取消参考图还原');
    this.name = 'ReconstructAbortError';
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ReconstructAbortError();
  }
}

function createSseReconstructResponse(
  reqSignal: AbortSignal,
  runner: (
    emit: (event: ReconstructProgressEvent) => void,
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>>,
): Response {
  const encoder = new TextEncoder();
  const streamAbort = new AbortController();
  const abortStream = () => {
    if (!streamAbort.signal.aborted) {
      streamAbort.abort();
    }
  };
  if (reqSignal.aborted) {
    abortStream();
  } else {
    reqSignal.addEventListener('abort', abortStream, { once: true });
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const safeEnqueue = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const sendEvent = (payload: Record<string, unknown>) => {
        safeEnqueue(`data: ${JSON.stringify(payload)}\n\n`);
      };
      const keepalive = setInterval(() => {
        safeEnqueue(': keepalive\n\n');
      }, 12000);
      const onAbort = () => {
        clearInterval(keepalive);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      };
      streamAbort.signal.addEventListener('abort', onAbort, { once: true });

      try {
        const result = await runner((ev) => sendEvent(ev), streamAbort.signal);
        if (!streamAbort.signal.aborted) {
          sendEvent({ type: 'done', ...result });
        }
      } catch (err) {
        if (!(err instanceof ReconstructAbortError) && !streamAbort.signal.aborted) {
          const message = err instanceof Error ? err.message : '参考图还原失败';
          const code =
            err instanceof VisionKeyRequiredError
              ? err.code
              : err instanceof VlmPlanningError
                ? 'VLM_FAILED'
                : undefined;
          const model = err instanceof VlmPlanningError ? err.visionModelUsed : undefined;
          sendEvent({
            type: 'error',
            message,
            ...(code ? { code } : {}),
            ...(model ? { model } : {}),
          });
        }
      } finally {
        clearInterval(keepalive);
        reqSignal.removeEventListener('abort', abortStream);
        streamAbort.signal.removeEventListener('abort', onAbort);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      }
    },
    cancel() {
      abortStream();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    },
  });
}

function detectSupportedRasterMime(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  // GIF: GIF87a / GIF89a
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      buf.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return 'image/gif';
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  // TIFF: II*\0 or MM\0*
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return 'image/tiff';
  }
  // AVIF (ISO BMFF ftyp box)
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, Math.min(buf.length, 32)).toString('ascii');
    if (/(?:avif|avis|mif1)/i.test(brand)) {
      return 'image/avif';
    }
  }
  return null;
}

function hasPdfMagicHeader(buf: Buffer): boolean {
  if (buf.length < 5) return false;
  const head = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1');
  return head.includes('%PDF-');
}

function formatPdfErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || '');
  if (/password|encrypt/i.test(raw)) {
    return '该 PDF 文件已加密，请先解除密码保护后再上传';
  }
  if (/empty|broken|failed to open|cannot open|invalid/i.test(raw)) {
    return 'PDF 文件解析失败，请确认文件完整且未损坏';
  }
  return raw && /[\u4e00-\u9fff]/.test(raw)
    ? raw
    : 'PDF 文件解析失败，请确认文件未损坏或未加密后重试';
}

function isOpaqueFilenameTitle(raw: string): boolean {
  const s = (raw || '').trim();
  if (!s) return true;
  if (/^(?:media|img|image|photo|pic|screenshot|screen|capture|slide|ppt|doc|file|upload|untitled|wx|mmexport)[_\-\s\d\w]*$/i.test(s) && !/[\u4e00-\u9fff]/.test(s)) {
    return true;
  }
  if (/^[a-z0-9_\-]{6,}$/i.test(s) && /\d{4,}|_/.test(s)) {
    return true;
  }
  return false;
}

type ReconstructQualityTier = 'vlm-full' | 'vlm-failed';

const VISION_KEY_REQUIRED_MSG =
  '请先在右上角「模型设置」配置支持多模态看图的视觉大模型 API Key（如 gemini-3.8-flash / qwen-vl-max / gpt-4o）';

const CLOSING_SLIDE_TEXT_RE =
  /(?:感谢聆听|谢谢观看|感谢观看|汇报完毕|敬请指正|联系我们|合作洽谈|THANK\s*YOU|THANKS\s+FOR\s+WATCHING|Q\s*&\s*A|CONTACT\s+US)/i;

const NUMBERED_CONTENT_HEADING_RE =
  /^(?:0?[1-9]\s*[\/|｜·、.\-—\s]\s*[\u4e00-\u9fffA-Za-z]|第[一二三四五六七八九十\d]+[章部分节步]|(?:一|二|三|四|五|六|七|八|九|十)[、.．])/;

function isLikelyContentLastSlide(params: {
  texts: string[];
  cardCount?: number;
}): boolean {
  const cleanTexts = params.texts.map((t) => (t || '').trim()).filter(Boolean);
  const joined = cleanTexts.join(' ');
  if (CLOSING_SLIDE_TEXT_RE.test(joined) && (params.cardCount ?? 0) < 2 && cleanTexts.length <= 5) {
    return false;
  }
  if (cleanTexts.some((t) => NUMBERED_CONTENT_HEADING_RE.test(t))) {
    return true;
  }
  if ((params.cardCount ?? 0) >= 2) {
    return true;
  }
  if (cleanTexts.length >= 6) {
    return true;
  }
  return false;
}

const PURE_KPI_OR_NUM_RE = /^[\d\s.,+\-–—/:：|%×xXkKmMbB]+$/;

function getFreeformTextPlain(el: FreeformElement): string {
  if (el.text?.trim()) return el.text.trim();
  if (el.paragraphs && el.paragraphs.length > 0) {
    return el.paragraphs
      .map((p) => p.runs.map((r) => r.text).join(''))
      .join('\n')
      .trim();
  }
  return '';
}

function getEffectiveTextFontSize(el: FreeformElement): number {
  const runMax = el.paragraphs?.[0]?.runs?.reduce(
    (mx, r) => Math.max(mx, typeof r.fontSizePx === 'number' ? r.fontSizePx : 0),
    0,
  );
  if (runMax && runMax > 0) return runMax;
  return typeof el.fontSizePx === 'number' && Number.isFinite(el.fontSizePx) ? el.fontSizePx : 16;
}

/**
 * Post-VLM slide title resolver: derives `slide.title` strictly from surviving non-dropped
 * primary top heading/title text elements (discarding any pre-VLM raw OCR hallucinations
 * on stars/ornaments that VLM `textDirectives.dropIds` removed).
 */
function deriveCleanTitleFromSlideElements(
  slide: SlideSpec,
  isCoverOrDivider: boolean,
): string | undefined {
  const els = slide.freeform?.elements;
  if (!els || els.length === 0) return undefined;

  const buildCandidates = (allowVertical: boolean) =>
    els
      .filter((el) => el.kind === 'text' && !el.hidden && (allowVertical || !el.verticalText))
      .map((el) => {
        const plain = getFreeformTextPlain(el);
        const lines = plain
          .split('\n')
          .map((ln) => ln.trim())
          .filter(Boolean);
        const firstLine = lines[0] || '';
        const fs = getEffectiveTextFontSize(el);
        return { el, plain, firstLine, fs };
      })
      .filter(({ firstLine, el }) => {
        if (firstLine.length < 2) return false;
        if (!/[\u4e00-\u9fffA-Za-z]/.test(firstLine)) return false;
        if (PURE_KPI_OR_NUM_RE.test(firstLine)) return false;
        if (el.y >= 640 && el.h <= 40) return false;
        return true;
      });

  const horizCandidates = buildCandidates(false);
  const candidates = horizCandidates.length > 0 ? horizCandidates : buildCandidates(true);

  if (candidates.length === 0) return undefined;

  const scoreCandidate = (c: (typeof candidates)[number]): number => {
    const { el, firstLine, plain, fs } = c;
    let score = fs * 2.2;
    if (isCoverOrDivider) {
      if (el.y <= 480) score += 24;
      if (el.y <= 60 && fs <= 18) score -= 35;
    } else {
      if (el.y <= 170 && fs >= 22) {
        score += 65;
      } else if (el.y <= 240 && fs >= 22) {
        score += 32;
      } else if (el.y > 320) {
        score -= 35;
      }
      if (el.y <= 56 && fs <= 17) {
        score -= 40;
      }
    }
    if (plain.length > 56 && fs <= 22) score -= 45;
    if (firstLine.length >= 2 && firstLine.length <= 28) score += 10;
    score -= el.y * 0.04;
    return score;
  };

  candidates.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
  return candidates[0]?.firstLine.slice(0, 26).trim() || undefined;
}

async function runGridSheetBlueprintDeck(params: {
  gridDataUrl?: string;
  pageDataUrls?: string[];
  rows: number;
  cols: number;
  title: string;
  aiConfig: AiProviderConfig;
  enableWebSearch: boolean;
  applyMasterChrome: boolean;
  brandName?: string;
  onProgress?: (event: ReconstructProgressEvent) => void;
  signal?: AbortSignal;
}): Promise<{
  deck: DeckSpec;
  stats: Array<Record<string, unknown>>;
  removalSummary: Record<string, unknown>;
  reconstructQualityTier: ReconstructQualityTier;
}> {
  const emit = params.onProgress;
  throwIfAborted(params.signal);

  const hasVisionKey = hasUsableVisionConfig(params.aiConfig);
  if (!hasVisionKey) {
    throw new VisionKeyRequiredError(VISION_KEY_REQUIRED_MSG);
  }
  const visionModelUsed =
    params.aiConfig.visionModel?.trim() || params.aiConfig.llmModel?.trim() || undefined;

  let cells: Array<{ dataUrl: string; vlmRefDataUrl?: string }> = [];
  let gridSliceResult: Awaited<ReturnType<typeof sliceStoryboardGridViaPython>> | undefined;
  let ds = cloneThemePreset('editorial-ivory', {
    brandName: params.brandName || params.title || 'SlideCraft AI',
  });
  let referenceHasChrome = false;

  if (params.pageDataUrls && params.pageDataUrls.length > 0) {
    cells = params.pageDataUrls.map((u) => ({ dataUrl: u, vlmRefDataUrl: u }));
    emit?.({
      type: 'progress',
      percent: 12,
      phase: 'plan',
      message: `正在分析 ${cells.length} 页参考图版式与结构基准...`,
      totalSlides: cells.length,
    });
  } else if (params.gridDataUrl) {
    emit?.({
      type: 'progress',
      percent: 12,
      phase: 'detect',
      message: `正在切分 ${params.rows}×${params.cols} 宫格画布并提取风格基准...`,
      totalSlides: params.rows * params.cols,
    });
    const sliceResult = await sliceStoryboardGridViaPython({
      imageBase64: params.gridDataUrl,
      rows: params.rows,
      cols: params.cols,
      eraseChromeOnContent: false,
    });
    throwIfAborted(params.signal);
    gridSliceResult = sliceResult;
    ds.storyboardGridUrl = sliceResult.compressedGridDataUrl || params.gridDataUrl;
    if (sliceResult.extractedPalette) {
      ds = {
        ...ds,
        isDark:
          typeof sliceResult.extractedIsDark === 'boolean'
            ? sliceResult.extractedIsDark
            : ds.isDark,
        palette: { ...ds.palette, ...sliceResult.extractedPalette },
      };
    }
    const cp = sliceResult.chromePalette;
    // Detect strictly whether the uploaded reference grid image itself contains header/footer chrome
    // (NEVER tie referenceHasChrome to params.applyMasterChrome, or chromeless grids lose top headlines!)
    referenceHasChrome = cp
      ? Boolean(
          cp.hasHeaderRule ||
            cp.hasFooterRule ||
            (cp.progressBarStyle && cp.progressBarStyle !== 'none') ||
            cp.hasLeftMonogramPipe,
        )
      : false;
    const rawCells = sliceResult.cells || [];
    const nonBlankCells = rawCells.filter((c) => !c.isBlankSpacer);
    cells = nonBlankCells.length > 0 ? nonBlankCells : rawCells;
    if (cells.length !== rawCells.length) {
      const detectedTag = `${params.rows}x${params.cols}` as DetectedGridLayout;
      if (parseGridDimensions(detectedTag)) {
        emit?.({
          type: 'layout_detected',
          layout: detectedTag,
          totalSlides: cells.length,
        });
      }
    }
  }

  // ── INVERTED VLM-FIRST CONTROL FLOW: Run VLM Deck Plan FIRST across grids, multi-image uploads & PDFs! ──
  let deckVisualPlan: DeckVisualPlan | null = null;
  let deckPlanError: string | undefined;
  let deckPlanGridUrl = params.gridDataUrl;
  if (hasVisionKey && !deckPlanGridUrl && cells.length >= 2) {
    try {
      const stitched = await stitchPagesGridViaPython({
        images: cells.map((c) => c.dataUrl),
      });
      if (stitched.dataUrl) {
        deckPlanGridUrl = stitched.dataUrl;
      }
    } catch {
      // Non-fatal: per-slide VLM planner still runs independently
    }
  }
  if (hasVisionKey && deckPlanGridUrl && cells.length >= 2) {
    throwIfAborted(params.signal);
    emit?.({
      type: 'progress',
      percent: 18,
      phase: 'plan',
      message: '正在由视觉大模型规划整套版式角色、风格路由与共享素材策略...',
      totalSlides: cells.length,
    });
    try {
      deckVisualPlan = await planDeckVisualStrategyViaVlm({
        gridImageDataUrl: deckPlanGridUrl,
        slideCount: cells.length,
        deckTitle: isOpaqueFilenameTitle(params.title) ? undefined : params.title.trim(),
        aiConfig: params.aiConfig,
        onError: (reason) => {
          deckPlanError = reason;
        },
      });
    } catch (err) {
      deckVisualPlan = null;
      deckPlanError = err instanceof Error ? err.message : String(err);
    }
  }

  // Deck-level permanent Vision circuit-breaker: if the deck planner already hit a permanent
  // 4xx/auth/non-vision error (e.g. 401 invalid key or 400 model does not support image_url),
  // fail fast immediately without wasting per-slide Vision calls or degrading to CV skeleton!
  if (deckPlanError && isPermanentVisionApiError(deckPlanError)) {
    throw new VlmPlanningError(
      `视觉大模型（${visionModelUsed || '未指定视觉模型'}）调用失败：${deckPlanError}`,
      { visionModelUsed, plannerError: deckPlanError },
    );
  }

  const prelimSpecs: SlideSpec[] = [];
  const precomputedRawPerceptions: Array<RawSlidePerceptionResult | undefined> = new Array(cells.length);
  const resolvedSlideRoles: Array<DeckSlideRole | undefined> = new Array(cells.length);
  const allOcrSnippets: string[] = [];
  let inferredDeckTitle = isOpaqueFilenameTitle(params.title) ? '' : params.title.trim();
  let cjkCharTotal = 0;
  let latinCharTotal = 0;
  let lockedInteriorDs = false;
  // When applyMasterChrome=false (faithful reference reconstruction), preserve ALL native header/footer
  // text, rules, and page counters from the uploaded reference instead of stripping them and replacing
  // them with generic MasterTemplate overlays ("CHAPTER 02" / mismatched page totals)!
  const shouldStripRefChromeForMaster = Boolean(params.applyMasterChrome && referenceHasChrome);

  // ── Pure Single-Track VLM-First: Lossless Raw Perception per slide (zero semantic guesswork) ──
  for (let i = 0; i < cells.length; i++) {
    throwIfAborted(params.signal);
    const cell = cells[i];
    let inferredTitle = inferredDeckTitle ? `${inferredDeckTitle} ${i + 1}` : `第 ${i + 1} 页`;
    const vlmRole = deckVisualPlan?.slideRoles?.[i];
    let archetype: SlideSpec['archetype'] =
      vlmRole ?? (i === 0 ? 'hero-cover' : 'bento-grid');
    try {
      const rawP = await extractRawPerceptionViaPython({
        imageBase64: cell.dataUrl,
        includeSomOverlay: true,
      });
      precomputedRawPerceptions[i] = rawP;
      const rawTexts: string[] = [];
      for (const tb of rawP.ocrBoxes) {
        const txt = tb.text || '';
        rawTexts.push(txt);
        cjkCharTotal += (txt.match(/[\u4e00-\u9fff]/g) || []).length;
        latinCharTotal += (txt.match(/[A-Za-z]/g) || []).length;
        if (txt.trim().length >= 2 && allOcrSnippets.length < 40) {
          allOcrSnippets.push(txt.trim().slice(0, 32));
        }
      }
      const firstClean = rawP.ocrBoxes
        .filter(
          (tb) =>
            !tb.isVertical &&
            (tb.text || '').trim().length >= 2 &&
            /[\u4e00-\u9fffA-Za-z]/.test(tb.text || '') &&
            !PURE_KPI_OR_NUM_RE.test((tb.text || '').trim()),
        )
        .sort((a, b) => (b.fontSizePx || 16) - (a.fontSizePx || 16))[0];
      if (firstClean?.text) {
        inferredTitle = firstClean.text.split('\n')[0].trim().slice(0, 26);
        if (i === 0 && (!inferredDeckTitle || isOpaqueFilenameTitle(inferredDeckTitle))) {
          inferredDeckTitle = inferredTitle;
        }
      }
      if (!vlmRole && i === cells.length - 1 && cells.length >= 2) {
        archetype = isLikelyContentLastSlide({ texts: rawTexts }) ? 'bento-grid' : 'closing-cta';
      }
      // Seed interior ds polarity/bg ONLY from an interior slide (or single-slide deck), NEVER Cover Slide 0!
      const isTrueInterior =
        (i > 0 && archetype !== 'closing-cta') || cells.length === 1;
      if (isTrueInterior && !lockedInteriorDs) {
        const interiorIsDark =
          deckVisualPlan?.interiorCanvasPolarity !== undefined
            ? deckVisualPlan.interiorCanvasPolarity === 'dark'
            : rawP.isDarkEstimate;
        const interiorBg =
          deckVisualPlan?.interiorBackgroundHex || rawP.dominantBgHex || ds.palette.bg;
        ds = {
          ...ds,
          isDark: interiorIsDark,
          palette: { ...ds.palette, bg: interiorBg },
        };
        lockedInteriorDs = true;
      }
    } catch {
      // Non-fatal: forwardAuthorSlideFromGrid will re-run extractRawPerceptionViaPython
    }
    resolvedSlideRoles[i] = vlmRole ?? (archetype as DeckSlideRole);
    prelimSpecs.push({
      id: `grid_slide_${i + 1}`,
      archetype,
      title: inferredTitle,
      visual: {
        mode: 'bespoke-illustration',
        prompt: `${inferredDeckTitle || params.title} ${inferredTitle}`.trim(),
      },
    });
  }

  const detectedLanguage: 'zh-CN' | 'en-US' =
    cjkCharTotal === 0 && latinCharTotal >= 18 ? 'en-US' : 'zh-CN';
  let effectiveDeckTitle = inferredDeckTitle || params.title || '参考图全原生可编辑演示文稿';
  ds.deckTitle = effectiveDeckTitle;
  if (!params.brandName || isOpaqueFilenameTitle(params.brandName)) {
    ds.brandName = effectiveDeckTitle;
  }

  // Style-aware web-photo firewall:
  // When VLM DeckVisualPlan is present, enforce whole-deck `allowWebSearchDefault !== false` strictly.
  const reconWebPhotoPolicy = resolveStoryboardWebPhotoPolicy({
    enableWebSearch: params.enableWebSearch,
    deckTitle: `${effectiveDeckTitle} ${allOcrSnippets.slice(0, 40).join(' ')}`,
  });
  const deckAllowsWebSearch =
    deckVisualPlan !== null
      ? Boolean(params.enableWebSearch) && deckVisualPlan.allowWebSearchDefault !== false
      : Boolean(reconWebPhotoPolicy.allowWebPhotosForGrid);

  const alloc = planStoryboardBackdropAllocation(prelimSpecs);
  const usedWebImageUrls = new Set<string>();
  const builtSlides: SlideSpec[] = new Array(cells.length);
  const stats: Array<Record<string, unknown>> = new Array(cells.length);
  let coverBgUrl: string | undefined;
  let sharedCleanFramePlateUrl: string | undefined;
  let sharedCleanFrameBoardBox:
    | { x: number; y: number; w: number; h: number; topPerimeterHex?: string }
    | undefined;
  // Harmonize starter typography with the observed deck visual plan so sans-serif uploads never inherit serif defaults
  if (deckVisualPlan?.typographySystem) {
    const wantSerifHead = deckVisualPlan.typographySystem.headingStyle === 'serif';
    const wantSerifBody = deckVisualPlan.typographySystem.bodyStyle === 'serif';
    ds = {
      ...ds,
      typography: {
        headingFont: wantSerifHead ? 'Noto Serif SC' : 'Microsoft YaHei',
        bodyFont: wantSerifBody ? 'Noto Serif SC' : 'Microsoft YaHei',
        editorialFont: wantSerifHead ? 'Noto Serif SC' : 'Microsoft YaHei',
      },
    };
  }
  if ((gridSliceResult || (params.applyMasterChrome && cells.length >= 2)) && !ds.masterTemplate) {
    ds.masterTemplate = await extractMasterTemplateFromGrid({
      ...(params.gridDataUrl ? { gridDataUrl: params.gridDataUrl } : {}),
      ...(gridSliceResult ? { slice: gridSliceResult } : {}),
      ds,
      deckTitle: effectiveDeckTitle,
      aiConfig: params.aiConfig,
      deckVisualPlan,
    });
  }
  let deckDesignMemory = createDeckDesignMemory(deckVisualPlan, ds, ds.masterTemplate);

  // Process cover (0) and designated shared-frame anchor slide first so DeckDesignMemory
  // and shared Layer-0 frame plates lock before dependent slides, while keeping output in exact 0..N-1 order.
  const processOrder: number[] = [];
  if (cells.length > 0) processOrder.push(0);
  const anchorFrameIdx = deckVisualPlan?.sharedFrameAnchorSlideIndex;
  if (
    typeof anchorFrameIdx === 'number' &&
    anchorFrameIdx > 0 &&
    anchorFrameIdx < cells.length &&
    !processOrder.includes(anchorFrameIdx)
  ) {
    processOrder.push(anchorFrameIdx);
  }
  for (let idx = 0; idx < cells.length; idx++) {
    if (!processOrder.includes(idx)) processOrder.push(idx);
  }

  const slidePlansByIdx = new Map<number, VisualSlidePlan | null>();
  for (let stepIdx = 0; stepIdx < processOrder.length; stepIdx++) {
    const i = processOrder[stepIdx];
    throwIfAborted(params.signal);
    const spec = prelimSpecs[i];
    const cell = cells[i];
    const isClosing = spec.archetype === 'closing-cta';
    const isContent = i > 0 && !isClosing && spec.archetype !== 'hero-cover';
    const slideStartPct = Math.round(24 + (stepIdx / Math.max(1, cells.length)) * 68);
    const slideMidPct = Math.round(24 + ((stepIdx + 0.65) / Math.max(1, cells.length)) * 68);
    emit?.({
      type: 'progress',
      percent: slideStartPct,
      phase: 'build',
      message:
        cells.length > 1
          ? `正在原生重构第 ${i + 1} / ${cells.length} 页：文字、版式与视觉元素`
          : '正在原生重构参考图：文字、版式与视觉元素',
      currentSlide: stepIdx + 1,
      totalSlides: cells.length,
    });
    const sharesDeckFrame = Boolean(
      deckVisualPlan?.sharedTexturedFrameSlideIndices.includes(i) ||
        (sharedCleanFramePlateUrl && i > 0),
    );
    const authored = await forwardAuthorSlideFromGrid({
      spec,
      deckTitle: effectiveDeckTitle,
      slideIndex: i,
      totalSlides: cells.length,
      language: detectedLanguage,
      designSystem: ds,
      gridCellRefUrl: cell.dataUrl,
      gridCellVlmRefUrl: cell.vlmRefDataUrl || cell.dataUrl,
      isDirectBlueprintCell: true,
      precomputedRawPerception: precomputedRawPerceptions[i],
      slideRole: resolvedSlideRoles[i],
      reconstructQualityTier: 'vlm-full',
      coverAnchorUrl: coverBgUrl || cells[0]?.dataUrl,
      plannedBackdrop: alloc.get(i),
      allowBespokeHeroBg: alloc.get(i)?.mode === 'bespoke-hero-bg',
      enableWebSearch: deckAllowsWebSearch,
      referenceHasChrome: isContent ? shouldStripRefChromeForMaster : false,
      usedWebImageUrls,
      deckVisualPlan,
      deckDesignMemory,
      sharedCleanFramePlateUrl: sharesDeckFrame ? sharedCleanFramePlateUrl : undefined,
      sharedCleanFrameBoardBox: sharesDeckFrame ? sharedCleanFrameBoardBox : undefined,
      aiConfig: params.aiConfig,
    });
    throwIfAborted(params.signal);
    slidePlansByIdx.set(i, authored.visualSlidePlan || null);
    if (authored.generatedSharedFramePlateUrl && !sharedCleanFramePlateUrl) {
      sharedCleanFramePlateUrl = authored.generatedSharedFramePlateUrl;
      sharedCleanFrameBoardBox = authored.generatedSharedFrameBoardBox;
    }
    const slide = authored.slide;
    // Post-VLM clean title sync: replace any pre-VLM raw OCR hallucination (e.g. decorative stars)
    // with the surviving non-dropped primary top heading/title text element!
    const isCoverOrDividerSlide =
      spec.archetype === 'hero-cover' ||
      spec.archetype === 'section-divider' ||
      spec.archetype === 'closing-cta';
    const syncSlideTitleFromSurvivingElements = () => {
      const cleanTitle = deriveCleanTitleFromSlideElements(slide, isCoverOrDividerSlide);
      if (!cleanTitle) return;
      slide.title = cleanTitle;
      if (i === 0 && (!params.title || isOpaqueFilenameTitle(params.title))) {
        effectiveDeckTitle = cleanTitle;
        ds.deckTitle = cleanTitle;
        if (!params.brandName || isOpaqueFilenameTitle(params.brandName)) {
          ds.brandName = cleanTitle;
        }
      }
    };
    syncSlideTitleFromSurvivingElements();
    // Never double-stack MasterTemplate chrome on a slide whose reference already reconstructed native running chrome!
    const alreadyHasNativeChrome = referenceHasChrome && slide.masterChrome === 'hide';
    if (params.applyMasterChrome && isContent && !alreadyHasNativeChrome) {
      slide.masterChrome = 'show';
      // When enabling master chrome over a chromeless reference grid, gently fit non-scrim
      // elements into [safeTop, safeBottom] so top headlines are preserved AND never collide with the header bar!
      if (!referenceHasChrome && slide.freeform && slide.freeform.elements.length > 0) {
        const safeTop = (ds.masterTemplate?.headerHeightPx ?? 46) + 10;
        const safeBottom = 720 - (ds.masterTemplate?.footerHeightPx ?? 40) - 10;
        const contentEls = slide.freeform.elements.filter(
          (el) =>
            !el.id.startsWith('scrim_') &&
            !(el.kind === 'shape' && el.y <= 4 && el.h >= 700),
        );
        if (contentEls.length > 0) {
          const minY = Math.min(...contentEls.map((e) => e.y));
          const maxY = Math.max(...contentEls.map((e) => e.y + e.h));
          if (minY < safeTop || maxY > safeBottom) {
            const span = Math.max(1, maxY - minY);
            const avail = Math.max(200, safeBottom - safeTop);
            if (span <= avail) {
              const dy =
                minY < safeTop
                  ? Math.min(safeTop - minY, Math.max(0, safeBottom - maxY))
                  : -(maxY - safeBottom);
              if (dy !== 0) {
                for (const el of contentEls) {
                  el.y = Math.round(el.y + dy);
                }
              }
            } else {
              const sy = avail / span;
              const fontSy = sy < 0.96 ? Math.max(0.82, sy) : 1;
              for (const el of contentEls) {
                const prevW = el.w;
                const prevH = el.h;
                const nextY = safeTop + (el.y - minY) * sy;
                const nextH = Math.max(el.kind === 'line' ? 1 : 18, el.h * sy);
                const isCircularOrSquareBadge =
                  (el.kind === 'shape' && el.shapeKind === 'ellipse') ||
                  (el.id.includes('badge') && Math.abs(el.w - el.h) <= Math.max(6, el.h * 0.14));
                if (isCircularOrSquareBadge && el.h > 0) {
                  const cx = el.x + el.w / 2;
                  const nextW = Math.max(12, el.w * sy);
                  el.x = Math.round(cx - nextW / 2);
                  el.w = Math.round(nextW);
                }
                if (el.kind === 'text' && fontSy < 0.995) {
                  if (typeof el.fontSizePx === 'number' && Number.isFinite(el.fontSizePx)) {
                    el.fontSizePx = Math.max(11, Math.min(136, Math.round(el.fontSizePx * fontSy)));
                  }
                  if (el.paragraphs && el.paragraphs.length > 0) {
                    el.paragraphs = el.paragraphs.map((p) => ({
                      ...p,
                      runs: p.runs.map((r) => ({
                        ...r,
                        ...(typeof r.fontSizePx === 'number' && Number.isFinite(r.fontSizePx)
                          ? { fontSizePx: Math.max(11, Math.min(136, Math.round(r.fontSizePx * fontSy))) }
                          : {}),
                      })),
                    }));
                  }
                }
                if ((el.kind === 'line' || el.kind === 'connector') && el.points && el.points.length >= 2) {
                  el.points = el.points.map((pt) => ({
                    x: pt.x,
                    y: Number((pt.y * sy).toFixed(1)),
                  }));
                }
                el.y = Math.round(nextY);
                el.h = Math.round(nextH);
                if (el.kind === 'shape' && (el.w !== prevW || el.h !== prevH)) {
                  rebuildAsymmetricSvgPathForElement(el, prevW, prevH);
                }
              }
            }
          }
        }
      }
    }
    if (i === 0 && slide.freeform?.backgroundDataUrl) {
      coverBgUrl = slide.freeform.backgroundDataUrl;
      ds.masterCoverBg = coverBgUrl;
    }
    emit?.({
      type: 'progress',
      percent: slideMidPct,
      phase: 'refine',
      message:
        cells.length > 1
          ? `正在核验并精修第 ${i + 1} / ${cells.length} 页还原精度...`
          : '正在像素级核验并精修还原精度...',
      currentSlide: stepIdx + 1,
      totalSlides: cells.length,
    });
    const audit = await measureAndRepairSlide(slide, ds, i, cells.length, {
      deckTitle: effectiveDeckTitle,
      repairFreeformOverflow: true,
      captureScreenshot: true,
      deviceScaleFactor: 1,
    });
    throwIfAborted(params.signal);
    // Lock cross-slide DeckDesignMemory AFTER DOM overflow repair and BEFORE Vision QA
    // (exact parity with `pipeline.ts`) so Vision QA can NEVER poison deck memory!
    deckDesignMemory = updateDeckDesignMemoryFromSlide(
      deckDesignMemory,
      slide,
      authored.visualSlidePlan || null,
      i,
      authored.generatedSharedFramePlateUrl
        ? {
            plateUrl: authored.generatedSharedFramePlateUrl,
            innerBoardBox: authored.generatedSharedFrameBoardBox,
          }
        : undefined,
    );
    const effectiveSlideWebSearchForQa =
      deckAllowsWebSearch &&
      deckVisualPlan?.allowWebSearchDefault !== false;
    const initialOverflowElementIds = (audit.audit.warnings || [])
      .filter((w) => !w.resolved && Boolean(w.elementId))
      .map((w) => w.elementId);
    const fidRes = audit.screenshotBase64
      ? await auditAndRefineSlideAgainstReference({
          slide,
          ds,
          gridCellRefUrl: cell.dataUrl,
          gridCellVlmRefUrl: cell.vlmRefDataUrl || cell.dataUrl,
          slideIndex: i,
          totalSlides: cells.length,
          deckTitle: effectiveDeckTitle,
          aiConfig: params.aiConfig,
          referenceHasChrome: isContent ? shouldStripRefChromeForMaster : false,
          initialScreenshotBase64: audit.screenshotBase64,
          initialOverflows: audit.audit.remainingOverflows,
          initialOverflowElementIds,
          targetFidelity: 90,
          enableWebSearch: effectiveSlideWebSearchForQa,
          language: detectedLanguage,
          usedWebImageUrls,
        })
      : undefined;
    // Re-sync slide.title after Vision QA in case QA corrected any OCR typo on the primary heading
    syncSlideTitleFromSurvivingElements();
    builtSlides[i] = slide;
    emit?.({
      type: 'slide_done',
      slideIndex: i,
      totalSlides: cells.length,
      title: slide.title || spec.title || `第 ${i + 1} 页`,
      ...(fidRes?.fidelityReport
        ? { compositeFidelity: fidRes.fidelityReport.compositeFidelity }
        : {}),
    });
    stats[i] = {
      slideIndex: i + 1,
      archetype: spec.archetype,
      elements: slide.freeform?.elements.length || 0,
      remainingOverflows: audit.audit.remainingOverflows,
      usedWebImages: authored.usedWebImages,
      ...(fidRes?.fidelityReport
        ? {
            compositeFidelity: fidRes.fidelityReport.compositeFidelity,
            passedTarget: fidRes.fidelityReport.passedTarget,
            photoLockedMode: fidRes.fidelityReport.photoLockedMode,
          }
        : {}),
    };
  }

  if (deckDesignMemory.lockedFromSlideIndices.length > 0) {
    const finalMem = finalizeDeckDesignMemoryAcrossSlides(
      builtSlides,
      deckDesignMemory,
      ds,
      slidePlansByIdx,
    );
    for (const idx of finalMem.changedSlideIndices) {
      const slide = builtSlides[idx];
      if (!slide?.freeform) continue;
      slide.freeform.elements = repairInvisibleLowContrastTextRuns(slide.freeform.elements, {
        canvasBgHex: slide.freeform.backgroundColor || ds.palette.bg,
        hasFullCanvasBgImage: Boolean(slide.freeform.backgroundDataUrl),
      }).elements;
      if (finalMem.fontOrSizeChangedIndices.includes(idx)) {
        const reAudit = await measureAndRepairSlide(slide, ds, idx, cells.length, {
          deckTitle: effectiveDeckTitle,
          repairFreeformOverflow: true,
        });
        if (stats[idx]) {
          stats[idx].remainingOverflows = reAudit.audit.remainingOverflows;
        }
      }
    }
  }

  emit?.({
    type: 'progress',
    percent: 96,
    phase: 'save',
    message: '正在封装原生可编辑演示文稿...',
    totalSlides: cells.length,
  });

  const fidelityScores = stats
    .map((st) => (typeof st.compositeFidelity === 'number' ? st.compositeFidelity : null))
    .filter((v): v is number => v !== null);
  const avgCompositeFidelity =
    fidelityScores.length > 0
      ? Math.round((fidelityScores.reduce((a, b) => a + b, 0) / fidelityScores.length) * 10) / 10
      : undefined;

  const anySlideVlmOk = builtSlides.some(
    (s) =>
      s.freeform?.vlmAudit?.authoritativeMode === 'vlm-director' ||
      s.freeform?.vlmAudit?.plannerStatus === 'ok' ||
      s.freeform?.vlmAudit?.plannerStatus === 'override',
  );
  const firstSlidePlannerError = builtSlides.find((s) => s.freeform?.vlmAudit?.plannerError)?.freeform
    ?.vlmAudit?.plannerError;
  const effectiveVlmError = firstSlidePlannerError || deckPlanError;
  const reconstructQualityTier: ReconstructQualityTier = anySlideVlmOk ? 'vlm-full' : 'vlm-failed';

  const now = new Date().toISOString();
  const isGridSheet = params.rows > 1 || params.cols > 1;
  const deck: DeckSpec = {
    id: `grid_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    title: effectiveDeckTitle,
    subtitle: isGridSheet
      ? `已基于 ${params.rows}×${params.cols} 参考图全原生重构为 ${builtSlides.length} 页完全可编辑演示文稿（零参考图裁切）`
      : `已基于参考图全原生重构为 ${builtSlides.length} 页完全可编辑演示文稿（零参考图裁切）`,
    language: detectedLanguage,
    themeId: ds.themeId,
    creationMode: 'storyboard-grid',
    designSystem: ds,
    visualPlanAudit: {
      status: anySlideVlmOk || deckVisualPlan ? 'ok' : 'failed',
      qualityTier: reconstructQualityTier,
      ...(visionModelUsed ? { visionModelUsed } : {}),
      ...(reconstructQualityTier === 'vlm-failed'
        ? { error: (effectiveVlmError || '视觉大模型调用失败').slice(0, 220) }
        : {}),
      ...(deckVisualPlan?.visualStyle ? { visualStyle: deckVisualPlan.visualStyle } : {}),
      ...(deckVisualPlan ? { allowWebSearchDefault: deckVisualPlan.allowWebSearchDefault } : {}),
      ...(deckVisualPlan?.sharedTexturedFrameSlideIndices
        ? { sharedFrameSlideIndices: deckVisualPlan.sharedTexturedFrameSlideIndices }
        : {}),
      ...(deckVisualPlan?.headerStyleHint?.fontFamily
        ? { headerFontFamily: deckVisualPlan.headerStyleHint.fontFamily }
        : {}),
      ...(typeof deckVisualPlan?.headerStyleHint?.fontSizePx === 'number'
        ? { headerFontSizePx: deckVisualPlan.headerStyleHint.fontSizePx }
        : {}),
      ...(deckDesignMemory.lockedFromSlideIndices.length > 0
        ? { designMemoryLockedFromSlides: deckDesignMemory.lockedFromSlideIndices }
        : {}),
      ...(typeof deckDesignMemory.cardStyle.radiusPx === 'number'
        ? { lockedCardRadiusPx: deckDesignMemory.cardStyle.radiusPx }
        : {}),
      ...(deckDesignMemory.typography.numeralStyle
        ? { lockedNumeralStyle: deckDesignMemory.typography.numeralStyle }
        : {}),
      ...(deckDesignMemory.headerMetrics || deckDesignMemory.footerMetrics
        ? {
            lockedChromeMemory: {
              hasHeader: Boolean(
                deckDesignMemory.headerMetrics && deckDesignMemory.headerMetrics.style !== 'none',
              ),
              hasFooter: Boolean(
                deckDesignMemory.footerMetrics && deckDesignMemory.footerMetrics.style !== 'none',
              ),
              ...(typeof deckDesignMemory.headerMetrics?.heightPx === 'number'
                ? { headerHeightPx: deckDesignMemory.headerMetrics.heightPx }
                : {}),
              ...(typeof deckDesignMemory.footerMetrics?.heightPx === 'number'
                ? { footerHeightPx: deckDesignMemory.footerMetrics.heightPx }
                : {}),
              ...(deckDesignMemory.headerMetrics?.textColorHex
                ? { headerTextColorHex: deckDesignMemory.headerMetrics.textColorHex }
                : {}),
              ...(deckDesignMemory.footerMetrics?.textColorHex
                ? { footerTextColorHex: deckDesignMemory.footerMetrics.textColorHex }
                : {}),
              ...(typeof deckDesignMemory.headerMetrics?.hasRule === 'boolean'
                ? { hasHeaderRule: deckDesignMemory.headerMetrics.hasRule }
                : {}),
              ...(typeof deckDesignMemory.footerMetrics?.hasRule === 'boolean'
                ? { hasFooterRule: deckDesignMemory.footerMetrics.hasRule }
                : {}),
              ...(deckDesignMemory.footerMetrics?.progressBarStyle
                ? { progressBarStyle: deckDesignMemory.footerMetrics.progressBarStyle }
                : {}),
            },
          }
        : {}),
    },
    slides: builtSlides,
    createdAt: now,
    updatedAt: now,
  };

  return {
    deck,
    stats,
    reconstructQualityTier,
    removalSummary: {
      reconstructMode: 'zero-crop-native-blueprint',
      reconstructQualityTier,
      gridLayout: `${params.rows}x${params.cols}`,
      enableWebSearch: params.enableWebSearch,
      slideCount: builtSlides.length,
      ...(avgCompositeFidelity !== undefined ? { avgCompositeFidelity } : {}),
    },
  };
}

function parseAiConfigField(raw: FormDataEntryValue | null): Partial<AiProviderConfig> | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as Partial<AiProviderConfig>;
  } catch {
    return undefined;
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  if (auth.isGuest) {
    const rateLimited = enforceGuestApiRateLimit(req);
    if (rateLimited) return rateLimited;
  }

  const ownerId = auth.ownerId;
  const allowEnvKeys = auth.allowServerKeys;

  try {
    const contentType = req.headers.get('content-type') || '';
    const wantsStream =
      (req.headers.get('accept') || '').includes('text/event-stream') ||
      req.nextUrl.searchParams.get('stream') === '1';

    // Support JSON trigger for 1-click zero-upload demo reconstruction
    if (contentType.includes('application/json')) {
      const body = (await req.json().catch(() => ({}))) as {
        useDemoSample?: boolean;
        reconstructMode?: ReconstructMode;
        enableWebSearch?: boolean;
        extractGraphics?: boolean;
        useAiTextRemoval?: boolean;
        applyMasterChrome?: boolean;
        brandName?: string;
        aiConfig?: Partial<AiProviderConfig>;
      };
      if (!body.useDemoSample) {
        return NextResponse.json({ error: '请上传参考图或 PDF 文件' }, { status: 400 });
      }
      const aiConfig = resolveAiConfig(body.aiConfig, { allowEnvKeys });
      if (!hasUsableVisionConfig(aiConfig)) {
        return NextResponse.json(
          { error: VISION_KEY_REQUIRED_MSG, code: 'VISION_KEY_REQUIRED' },
          { status: 400 },
        );
      }
      const reconstructMode: ReconstructMode =
        body.reconstructMode === 'layer-4' ? 'layer-4' : 'vlm-decompile';
      const demoWebSearch =
        typeof body.enableWebSearch === 'boolean'
          ? body.enableWebSearch
          : Boolean(aiConfig.enableWebSearch);
      const wantGemini = Boolean(body.useAiTextRemoval);
      const applyMasterChrome = Boolean(body.applyMasterChrome);
      const demo = createShowcaseDemoDeck('obsidian-gold', body.brandName || '参考图全原生重构');
      const targetIndices = [0, 4];

      if (reconstructMode === 'vlm-decompile' && wantsStream) {
        return createSseReconstructResponse(req.signal, async (emit, streamSignal) => {
          emit({
            type: 'progress',
            percent: 6,
            phase: 'detect',
            message: '正在准备示例参考图...',
            totalSlides: targetIndices.length,
          });
          const previews: string[] = [];
          for (const idx of targetIndices) {
            throwIfAborted(streamSignal);
            const shot = await measureAndRepairSlide(
              demo.slides[idx],
              demo.designSystem,
              idx,
              demo.slides.length,
              {
                captureScreenshot: true,
                deviceScaleFactor: 1,
                deckTitle: demo.title,
              },
            );
            if (shot.screenshotBase64) {
              previews.push(`data:image/png;base64,${shot.screenshotBase64}`);
            }
          }
          throwIfAborted(streamSignal);
          emit({ type: 'layout_detected', layout: 'multi', totalSlides: previews.length });
          const bpOut = await runGridSheetBlueprintDeck({
            pageDataUrls: previews,
            rows: 1,
            cols: 1,
            title: '参考图原生还原示例',
            aiConfig,
            enableWebSearch: demoWebSearch,
            applyMasterChrome,
            brandName: body.brandName,
            onProgress: emit,
            signal: streamSignal,
          });
          throwIfAborted(streamSignal);
          const saved = await saveDeck(bpOut.deck, ownerId);
          return {
            deck: saved,
            reconstructQualityTier: bpOut.reconstructQualityTier,
            webSearchEnabled: demoWebSearch,
            stats: bpOut.stats,
            removalSummary: bpOut.removalSummary,
          };
        });
      }

      const previews: string[] = [];

      for (const idx of targetIndices) {
        const shot = await measureAndRepairSlide(
          demo.slides[idx],
          demo.designSystem,
          idx,
          demo.slides.length,
          {
            captureScreenshot: true,
            deviceScaleFactor: 1,
            deckTitle: demo.title,
          },
        );
        if (shot.screenshotBase64) {
          previews.push(`data:image/png;base64,${shot.screenshotBase64}`);
        }
      }

      if (reconstructMode === 'vlm-decompile') {
        const bpOut = await runGridSheetBlueprintDeck({
          pageDataUrls: previews,
          rows: 1,
          cols: 1,
          title: '参考图原生还原示例',
          aiConfig,
          enableWebSearch: demoWebSearch,
          applyMasterChrome,
          brandName: body.brandName,
        });
        const saved = await saveDeck(bpOut.deck, ownerId);
        return NextResponse.json({
          deck: saved,
          reconstructQualityTier: bpOut.reconstructQualityTier,
          webSearchEnabled: demoWebSearch,
          stats: bpOut.stats,
          removalSummary: bpOut.removalSummary,
        });
      }

      const results: ReconstructedSlideResult[] = [];
      let geminiPages = 0;
      let fallbackReason: string | undefined;

      for (const dataUrl of previews) {
        if (wantGemini) {
          const wrapped = await reconstructImageWithOptionalGemini(dataUrl, aiConfig, {
            useGeminiTextRemoval: true,
            extractGraphics: body.extractGraphics ?? true,
            stripMarginChrome: applyMasterChrome,
          });
          if (wrapped.usedGeminiI2I) geminiPages++;
          if (wrapped.geminiFallbackReason && !fallbackReason) {
            fallbackReason = wrapped.geminiFallbackReason;
          }
          results.push(wrapped.result);
        } else {
          const b64 = dataUrl.split(',')[1] || dataUrl;
          const recon = await reconstructImageViaPython(b64, {
            extractGraphics: body.extractGraphics ?? true,
            stripMarginChrome: applyMasterChrome,
          });
          results.push(recon);
        }
      }

      const deck = await saveDeck(
        buildReconstructedDeckFromResults({
          title: '参考图 4 层逆向还原示范（全文字与图层可编辑）',
          results,
          originalPreviews: previews,
          brandName: body.brandName,
          applyMasterChrome,
        }),
        ownerId,
      );
      return NextResponse.json({
        deck,
        stats: results.map((r) => r.stats),
        removalSummary: {
          geminiPages,
          opencvPages: results.length - geminiPages,
          ...(fallbackReason ? { fallbackReason } : {}),
        },
      });
    }

    const formData = await req.formData();
    const reconstructMode: ReconstructMode =
      String(formData.get('reconstructMode') || 'vlm-decompile') === 'layer-4'
        ? 'layer-4'
        : 'vlm-decompile';
    const rawGridLayout = String(formData.get('gridLayout') || 'auto');
    const gridLayout: GridSheetLayout =
      rawGridLayout === '2x1' ||
      rawGridLayout === '3x1' ||
      rawGridLayout === '2x2' ||
      rawGridLayout === '3x2' ||
      rawGridLayout === '3x3' ||
      rawGridLayout === 'single'
        ? rawGridLayout
        : 'auto';
    const rawEnableWeb = formData.get('enableWebSearch');
    const extractGraphics = formData.get('extractGraphics') !== 'false';
    const rawAiRemoval = String(formData.get('useAiTextRemoval') || '');
    const applyMasterChrome = formData.get('applyMasterChrome') === 'true';
    const skipSave = formData.get('skipSave') === 'true';
    const brandName = String(formData.get('brandName') || '').trim() || undefined;
    const aiConfig = resolveAiConfig(parseAiConfigField(formData.get('aiConfig')), {
      allowEnvKeys,
    });
    const enableWebSearch =
      rawEnableWeb !== null
        ? String(rawEnableWeb) === 'true'
        : Boolean(aiConfig.enableWebSearch);
    if (!hasUsableVisionConfig(aiConfig)) {
      return NextResponse.json(
        { error: VISION_KEY_REQUIRED_MSG, code: 'VISION_KEY_REQUIRED' },
        { status: 400 },
      );
    }
    const useAiTextRemoval =
      rawAiRemoval === 'true' ||
      (rawAiRemoval === 'auto' && canUseGeminiImageEdit(aiConfig));
    const rawFiles = formData.getAll('files').filter((f): f is File => f instanceof File);
    const singleFile = formData.get('file');
    if (singleFile instanceof File && !rawFiles.includes(singleFile)) {
      rawFiles.push(singleFile);
    }

    if (rawFiles.length === 0) {
      return NextResponse.json({ error: '请先选择参考图片或 PDF 文件' }, { status: 400 });
    }

    const persistIfNeeded = async (deck: DeckSpec): Promise<DeckSpec> =>
      skipSave ? deck : await saveDeck(deck, ownerId);

    const pdfCandidate = rawFiles.find(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'),
    );

    if (pdfCandidate) {
      if (pdfCandidate.size === 0) {
        return NextResponse.json({ error: '所选 PDF 文件为空，请重新选择' }, { status: 400 });
      }
      if (pdfCandidate.size > 40 * 1024 * 1024) {
        return NextResponse.json({ error: 'PDF 文件大小请控制在 40MB 以内' }, { status: 400 });
      }
      const pdfBuf = Buffer.from(await pdfCandidate.arrayBuffer());
      if (!hasPdfMagicHeader(pdfBuf)) {
        return NextResponse.json(
          { error: '无法解析该 PDF 文件，请确认文件完整且未损坏' },
          { status: 400 },
        );
      }

      const renderPdfSafely = async () => {
        let rendered: Awaited<ReturnType<typeof renderPdfPagesViaPython>>;
        try {
          rendered = await renderPdfPagesViaPython(pdfBuf.toString('base64'), {
            maxPages: 15,
          });
        } catch (err) {
          throw new Error(formatPdfErrorMessage(err));
        }
        if (!rendered.pages || rendered.pages.length === 0) {
          throw new Error('该 PDF 不包含可还原的页面，请确认文件未损坏或未加密');
        }
        return rendered;
      };

      if (reconstructMode === 'vlm-decompile') {
        if (wantsStream) {
          return createSseReconstructResponse(req.signal, async (emit, streamSignal) => {
            emit({
              type: 'progress',
              percent: 8,
              phase: 'detect',
              message: '正在逐页解析 PDF 文档...',
            });
            const rendered = await renderPdfSafely();
            throwIfAborted(streamSignal);
            emit({
              type: 'layout_detected',
              layout: 'pdf',
              totalSlides: rendered.pages.length,
            });
            const bpOut = await runGridSheetBlueprintDeck({
              pageDataUrls: rendered.pages,
              rows: 1,
              cols: 1,
              title: pdfCandidate.name.replace(/\.pdf$/i, ''),
              aiConfig,
              enableWebSearch,
              applyMasterChrome,
              brandName,
              onProgress: emit,
              signal: streamSignal,
            });
            throwIfAborted(streamSignal);
            const saved = await persistIfNeeded(bpOut.deck);
            return {
              deck: saved,
              reconstructQualityTier: bpOut.reconstructQualityTier,
              totalPages: rendered.totalPages,
              processedPages: rendered.processedPages,
              stats: bpOut.stats,
              removalSummary: bpOut.removalSummary,
            };
          });
        }
        let rendered: Awaited<ReturnType<typeof renderPdfPagesViaPython>>;
        try {
          rendered = await renderPdfSafely();
        } catch (err) {
          return NextResponse.json(
            { error: err instanceof Error ? err.message : 'PDF 文件解析失败' },
            { status: 400 },
          );
        }
        const bpOut = await runGridSheetBlueprintDeck({
          pageDataUrls: rendered.pages,
          rows: 1,
          cols: 1,
          title: pdfCandidate.name.replace(/\.pdf$/i, ''),
          aiConfig,
          enableWebSearch,
          applyMasterChrome,
          brandName,
        });
        const saved = await persistIfNeeded(bpOut.deck);
        return NextResponse.json({
          deck: saved,
          reconstructQualityTier: bpOut.reconstructQualityTier,
          totalPages: rendered.totalPages,
          processedPages: rendered.processedPages,
          stats: bpOut.stats,
          removalSummary: bpOut.removalSummary,
        });
      }

      // When Gemini I2I removal is enabled & configured, render PDF pages and process with Gemini + Pixel-Diff
      if (useAiTextRemoval && canUseGeminiImageEdit(aiConfig)) {
        const rendered = await renderPdfSafely();
        const results: ReconstructedSlideResult[] = [];
        let geminiPages = 0;
        let fallbackReason: string | undefined;

        for (const pageDataUrl of rendered.pages) {
          const wrapped = await reconstructImageWithOptionalGemini(pageDataUrl, aiConfig, {
            useGeminiTextRemoval: true,
            extractGraphics,
            stripMarginChrome: applyMasterChrome,
          });
          if (wrapped.usedGeminiI2I) geminiPages++;
          if (wrapped.geminiFallbackReason && !fallbackReason) {
            fallbackReason = wrapped.geminiFallbackReason;
          }
          results.push(wrapped.result);
        }

        const deck = await persistIfNeeded(
          buildReconstructedDeckFromResults({
            title: `${pdfCandidate.name.replace(/\.pdf$/i, '')} · 4层可编辑还原`,
            results,
            originalPreviews: rendered.pages,
            brandName,
            applyMasterChrome,
          }),
        );

        return NextResponse.json({
          deck,
          totalPages: rendered.totalPages,
          processedPages: rendered.processedPages,
          stats: results.map((s) => s.stats),
          removalSummary: {
            geminiPages,
            opencvPages: results.length - geminiPages,
            ...(fallbackReason ? { fallbackReason } : {}),
          },
        });
      }

      const pdfRes = await reconstructPdfViaPython(pdfBuf.toString('base64'), {
        maxPages: 15,
        extractGraphics,
        stripMarginChrome: applyMasterChrome,
      });

      const deck = await persistIfNeeded(
        buildReconstructedDeckFromResults({
          title: `${pdfCandidate.name.replace(/\.pdf$/i, '')} · 4层可编辑还原`,
          results: pdfRes.slides,
          originalPreviews: pdfRes.originalPreviews,
          brandName,
          applyMasterChrome,
        }),
      );

      return NextResponse.json({
        deck,
        totalPages: pdfRes.totalPages,
        processedPages: pdfRes.processedPages,
        stats: pdfRes.slides.map((s) => s.stats),
        removalSummary: {
          geminiPages: 0,
          opencvPages: pdfRes.slides.length,
          ...(useAiTextRemoval
            ? { fallbackReason: '未配置 Gemini API Key，已自动使用本地 OpenCV 笔画级擦字' }
            : {}),
        },
      });
    }

    // Multiple images -> multi-slide reconstructed deck (strict raster magic-byte validation, reject SVG/corrupt with HTTP 400)
    const validImages: Array<{ b64: string; dataUrl: string; name: string }> = [];
    for (const imgFile of rawFiles.slice(0, 15)) {
      if (imgFile.size === 0 || imgFile.size > 20 * 1024 * 1024) continue;
      const fileType = (imgFile.type || '').toLowerCase();
      if (fileType === 'image/svg+xml' || fileType === 'image/x-icon' || fileType === 'image/vnd.microsoft.icon') {
        continue;
      }
      const buf = Buffer.from(await imgFile.arrayBuffer());
      const detectedMime = detectSupportedRasterMime(buf);
      if (!detectedMime) continue;
      const b64 = buf.toString('base64');
      validImages.push({
        b64,
        dataUrl: `data:${detectedMime};base64,${b64}`,
        name: imgFile.name,
      });
    }

    if (validImages.length === 0) {
      return NextResponse.json(
        { error: '请上传有效的图片文件（PNG / JPG / WebP）或 PDF 文件（不支持 SVG 或已损坏的文件）' },
        { status: 400 },
      );
    }

    const baseName = validImages[0].name.replace(/\.[^.]+$/, '');

    if (wantsStream && reconstructMode === 'vlm-decompile') {
      return createSseReconstructResponse(req.signal, async (emit, streamSignal) => {
        emit({
          type: 'progress',
          percent: 6,
          phase: 'detect',
          message:
            validImages.length === 1
              ? '正在自动识别画布结构（单页 / 宫格）...'
              : `已载入 ${validImages.length} 张参考图，正在准备解析...`,
          totalSlides: validImages.length,
        });

        let resolvedLayout: DetectedGridLayout =
          gridLayout === 'auto' ? 'single' : gridLayout;
        if (gridLayout === 'auto' && validImages.length === 1) {
          try {
            const detected = await detectGridLayoutViaPython(validImages[0].dataUrl);
            if (parseGridDimensions(detected.layout)) {
              resolvedLayout = detected.layout;
            }
          } catch {
            resolvedLayout = 'single';
          }
        }
        throwIfAborted(streamSignal);

        const resolvedGridDims = parseGridDimensions(resolvedLayout);
        if (resolvedGridDims) {
          const [rows, cols] = resolvedGridDims;
          emit({
            type: 'layout_detected',
            layout: resolvedLayout,
            totalSlides: rows * cols,
          });
          const gridOut = await runGridSheetBlueprintDeck({
            gridDataUrl: validImages[0].dataUrl,
            rows,
            cols,
            title: baseName || '参考图多页原生还原',
            aiConfig,
            enableWebSearch,
            applyMasterChrome,
            brandName,
            onProgress: emit,
            signal: streamSignal,
          });
          throwIfAborted(streamSignal);
          const saved = await persistIfNeeded(gridOut.deck);
          return {
            deck: saved,
            reconstructQualityTier: gridOut.reconstructQualityTier,
            detectedGridLayout: resolvedLayout,
            webSearchEnabled: enableWebSearch,
            stats: gridOut.stats,
            removalSummary: gridOut.removalSummary,
          };
        }

        emit({
          type: 'layout_detected',
          layout: validImages.length > 1 ? 'multi' : 'single',
          totalSlides: validImages.length,
        });
        const bpOut = await runGridSheetBlueprintDeck({
          pageDataUrls: validImages.map((v) => v.dataUrl),
          rows: 1,
          cols: 1,
          title: baseName || '参考图原生可编辑稿',
          aiConfig,
          enableWebSearch,
          applyMasterChrome,
          brandName,
          onProgress: emit,
          signal: streamSignal,
        });
        throwIfAborted(streamSignal);
        const saved = await persistIfNeeded(bpOut.deck);
        return {
          deck: saved,
          reconstructQualityTier: bpOut.reconstructQualityTier,
          detectedGridLayout: resolvedLayout,
          webSearchEnabled: enableWebSearch,
          stats: bpOut.stats,
          removalSummary: bpOut.removalSummary,
        };
      });
    }

    let resolvedLayout: DetectedGridLayout =
      gridLayout === 'auto' ? 'single' : gridLayout;
    if (gridLayout === 'auto' && validImages.length === 1) {
      try {
        const detected = await detectGridLayoutViaPython(validImages[0].dataUrl);
        if (parseGridDimensions(detected.layout)) {
          resolvedLayout = detected.layout;
        }
      } catch {
        resolvedLayout = 'single';
      }
    }

    const nonStreamGridDims = parseGridDimensions(resolvedLayout);
    if (nonStreamGridDims) {
      const [rows, cols] = nonStreamGridDims;
      const gridOut = await runGridSheetBlueprintDeck({
        gridDataUrl: validImages[0].dataUrl,
        rows,
        cols,
        title: baseName || '参考图多页全原生还原',
        aiConfig,
        enableWebSearch,
        applyMasterChrome,
        brandName,
      });
      const saved = await persistIfNeeded(gridOut.deck);
      return NextResponse.json({
        deck: saved,
        reconstructQualityTier: gridOut.reconstructQualityTier,
        detectedGridLayout: resolvedLayout,
        webSearchEnabled: enableWebSearch,
        stats: gridOut.stats,
        removalSummary: gridOut.removalSummary,
      });
    }
    if (reconstructMode === 'vlm-decompile') {
      const bpOut = await runGridSheetBlueprintDeck({
        pageDataUrls: validImages.map((v) => v.dataUrl),
        rows: 1,
        cols: 1,
        title: baseName || '参考图全原生可编辑稿',
        aiConfig,
        enableWebSearch,
        applyMasterChrome,
        brandName,
      });
      const saved = await persistIfNeeded(bpOut.deck);
      return NextResponse.json({
        deck: saved,
        reconstructQualityTier: bpOut.reconstructQualityTier,
        detectedGridLayout: resolvedLayout,
        webSearchEnabled: enableWebSearch,
        stats: bpOut.stats,
        removalSummary: bpOut.removalSummary,
      });
    }

    const results: ReconstructedSlideResult[] = [];
    const previews: string[] = [];
    let geminiPages = 0;
    let fallbackReason: string | undefined;

    for (const { b64, dataUrl } of validImages) {
      previews.push(dataUrl);
      if (useAiTextRemoval) {
        const wrapped = await reconstructImageWithOptionalGemini(dataUrl, aiConfig, {
          useGeminiTextRemoval: true,
          extractGraphics,
          stripMarginChrome: applyMasterChrome,
        });
        if (wrapped.usedGeminiI2I) geminiPages++;
        if (wrapped.geminiFallbackReason && !fallbackReason) {
          fallbackReason = wrapped.geminiFallbackReason;
        }
        results.push(wrapped.result);
      } else {
        const recon = await reconstructImageViaPython(b64, {
          extractGraphics,
          stripMarginChrome: applyMasterChrome,
        });
        results.push(recon);
      }
    }

    const deck = await persistIfNeeded(
      buildReconstructedDeckFromResults({
        title:
          results.length === 1
            ? `${baseName} · 4层还原可编辑稿`
            : `${baseName} 等 ${results.length} 页 · 4层还原可编辑稿`,
        results,
        originalPreviews: previews,
        brandName,
        applyMasterChrome,
      }),
    );

    return NextResponse.json({
      deck,
      stats: results.map((r) => r.stats),
      removalSummary: {
        geminiPages,
        opencvPages: results.length - geminiPages,
        ...(fallbackReason ? { fallbackReason } : {}),
      },
    });
  } catch (err) {
    if (isProtectedServerKeyError(err)) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 403 });
    }
    const message = err instanceof Error ? err.message : '参考图还原失败';
    if (err instanceof VisionKeyRequiredError) {
      return NextResponse.json({ error: message, code: err.code }, { status: 400 });
    }
    if (err instanceof VlmPlanningError) {
      return NextResponse.json(
        {
          error: message,
          code: 'VLM_FAILED',
          ...(err.visionModelUsed ? { model: err.visionModelUsed } : {}),
        },
        { status: 502 },
      );
    }
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
