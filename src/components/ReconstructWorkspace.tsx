'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  FileText,
  Image as ImageIcon,
  Loader2,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import { hasUsableVisionConfig, type AiProviderConfig } from '@/lib/ai/config';
import { checkAuthRequiredResponse } from '@/components/UserMenu';
import type { DeckSpec } from '@/lib/schema/slide-spec';

const MAX_IMAGES = 15;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_PDF_BYTES = 40 * 1024 * 1024;

export const RECONSTRUCT_FILE_ACCEPT =
  'image/png,image/jpeg,image/webp,image/bmp,image/gif,image/avif,.png,.jpg,.jpeg,.webp,.bmp,.gif,.avif,.pdf';

const SUPPORTED_RASTER_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/bmp',
  'image/gif',
  'image/avif',
]);

const UNSUPPORTED_IMAGE_EXT_RE = /\.(?:svgz?|ico|heic|heif|tiff?)$/i;
const SUPPORTED_RASTER_EXT_RE = /\.(?:png|jpe?g|webp|bmp|gif|avif)$/i;

type ReconstructPhase = 'detect' | 'plan' | 'build' | 'refine' | 'save';
type ReconstructQualityTier = 'vlm-full' | 'vlm-failed';

interface CompletedSlideBadge {
  slideIndex: number;
  title: string;
  compositeFidelity?: number;
}

export interface ReconstructWorkspaceProps {
  files: File[];
  onFilesChange: React.Dispatch<React.SetStateAction<File[]>>;
  brandName: string;
  aiConfig: AiProviderConfig;
  errorMsg: string | null;
  infoNotice: string | null;
  onError: (msg: string | null) => void;
  onNotice: (msg: string | null) => void;
  onDeckReady: (deck: DeckSpec) => void;
  onReconstructingChange?: (reconstructing: boolean) => void;
  onOpenSettings?: () => void;
  pasteEnabled: boolean;
}

export function isPdfFile(file: File): boolean {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

export function isSupportedRasterImageFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase();
  if (mime) {
    if (SUPPORTED_RASTER_MIMES.has(mime)) return true;
    return false;
  }
  if (UNSUPPORTED_IMAGE_EXT_RE.test(file.name)) return false;
  return SUPPORTED_RASTER_EXT_RE.test(file.name);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatLayoutTag(layout: string | null): string | null {
  switch (layout) {
    case '2x1':
      return '2×1 双页宫格';
    case '3x1':
      return '3×1 三页宫格';
    case '2x2':
      return '2×2 四宫格';
    case '3x2':
      return '3×2 六宫格';
    case '3x3':
      return '3×3 九宫格';
    case 'pdf':
      return 'PDF 多页';
    case 'multi':
      return '多页参考图';
    case 'single':
      return '单页参考图';
    default:
      return null;
  }
}

export function ReconstructWorkspace({
  files,
  onFilesChange,
  brandName,
  aiConfig,
  errorMsg,
  infoNotice,
  onError,
  onNotice,
  onDeckReady,
  onReconstructingChange,
  onOpenSettings,
  pasteEnabled,
}: ReconstructWorkspaceProps) {
  const [dragOver, setDragOver] = useState(false);
  const [reconstructing, setReconstructing] = useState(false);
  const [percent, setPercent] = useState(0);
  const [phase, setPhase] = useState<ReconstructPhase>('detect');
  const [statusMessage, setStatusMessage] = useState('正在识别参考图结构...');
  const [detectedLayout, setDetectedLayout] = useState<string | null>(null);
  const [currentSlide, setCurrentSlide] = useState<number | null>(null);
  const [totalSlides, setTotalSlides] = useState<number | null>(null);
  const [completedSlides, setCompletedSlides] = useState<CompletedSlideBadge[]>([]);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [previewMap, setPreviewMap] = useState<Map<File, string>>(() => new Map());
  const [singleDims, setSingleDims] = useState<{ url: string; w: number; h: number } | null>(null);
  const [hasEnvVisionKey, setHasEnvVisionKey] = useState(false);
  const [lastQualityTier, setLastQualityTier] = useState<ReconstructQualityTier | null>(null);
  const [lastVlmError, setLastVlmError] = useState<string | null>(null);
  const [lastVlmModel, setLastVlmModel] = useState<string | null>(null);
  const [vlmBannerDismissed, setVlmBannerDismissed] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const pasteCounterRef = useRef(1);
  const urlCacheRef = useRef<Map<File, string>>(new Map());

  const hasPdf = files.length === 1 && isPdfFile(files[0]);
  const hasConfiguredVisionKey = Boolean(hasUsableVisionConfig(aiConfig) || hasEnvVisionKey);

  useEffect(() => {
    let active = true;
    fetch('/api/health', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { hasEnvVisionKey?: boolean } | null) => {
        if (active) {
          setHasEnvVisionKey(Boolean(data?.hasEnvVisionKey));
        }
      })
      .catch(() => {
        // Non-fatal: fall back to client aiConfig key detection
      });
    return () => {
      active = false;
    };
  }, []);

  const handleOpenAiSettings = useCallback(() => {
    if (onOpenSettings) {
      onOpenSettings();
      return;
    }
    const headerButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('header button'));
    const settingsBtn = headerButtons.find((btn) => btn.textContent?.trim() === '模型设置');
    settingsBtn?.click();
  }, [onOpenSettings]);

  useEffect(() => {
    return () => {
      onReconstructingChange?.(false);
    };
  }, [onReconstructingChange]);

  // Zero-flash, StrictMode-safe blob URL cache keyed by File identity
  useEffect(() => {
    const cache = urlCacheRef.current;
    const activeSet = new Set(files);
    let mutated = false;

    for (const [file, url] of cache.entries()) {
      if (!activeSet.has(file)) {
        URL.revokeObjectURL(url);
        cache.delete(file);
        mutated = true;
      }
    }

    for (const file of files) {
      if (!isPdfFile(file) && !cache.has(file)) {
        cache.set(file, URL.createObjectURL(file));
        mutated = true;
      }
    }

    if (mutated || previewMap.size !== cache.size) {
      setPreviewMap(new Map(cache));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files]);

  // Revoke all remaining blob URLs on unmount (StrictMode re-populates on remount via effect above)
  useEffect(() => {
    const cache = urlCacheRef.current;
    return () => {
      for (const url of cache.values()) {
        URL.revokeObjectURL(url);
      }
      cache.clear();
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!reconstructing) {
      setElapsedSec(0);
      return;
    }
    setElapsedSec(0);
    const timer = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [reconstructing]);

  const ingestFiles = useCallback(
    (incoming: File[], options?: { replace?: boolean; fromPaste?: boolean }) => {
      if (incoming.length === 0) return;
      onError(null);

      const pdf = incoming.find(isPdfFile);
      if (pdf) {
        if (pdf.size === 0) {
          onError('所选 PDF 文件为空，请重新选择');
          return;
        }
        if (pdf.size > MAX_PDF_BYTES) {
          onError('PDF 文件大小请控制在 40MB 以内');
          return;
        }
        const hadExistingImages = !options?.replace && files.length > 0 && !hasPdf;
        const ignoredIncoming = incoming.length - 1;
        onFilesChange([pdf]);
        if (ignoredIncoming > 0) {
          onNotice(
            `已载入 PDF「${pdf.name}」，其余 ${ignoredIncoming} 个文件已忽略（单次支持整份 PDF 或多张参考图二选一）`,
          );
        } else if (hadExistingImages) {
          onNotice(`已切换为 PDF 文档「${pdf.name}」，原参考图已清空`);
        } else {
          onNotice(null);
        }
        return;
      }

      const validImages: File[] = [];
      let skippedInvalid = 0;
      let skippedOversize = 0;
      let skippedEmpty = 0;

      for (const file of incoming) {
        if (!isSupportedRasterImageFile(file)) {
          skippedInvalid++;
          continue;
        }
        if (file.size === 0) {
          skippedEmpty++;
          continue;
        }
        if (file.size > MAX_IMAGE_BYTES) {
          skippedOversize++;
          continue;
        }
        validImages.push(file);
      }

      if (validImages.length === 0) {
        if (skippedOversize > 0) {
          onError('单张参考图大小请控制在 20MB 以内');
        } else if (skippedEmpty > 0) {
          onError('所选图片文件为空，请重新选择');
        } else {
          onError('仅支持 PNG、JPG、WebP 等位图图片或 PDF 文档（不支持 SVG）');
        }
        return;
      }

      const base = options?.replace || hasPdf ? [] : files;
      const merged = [...base, ...validImages];
      const truncated = merged.length > MAX_IMAGES;
      const next = merged.slice(0, MAX_IMAGES);
      onFilesChange(next);

      if (truncated) {
        onNotice(`单次最多支持 ${MAX_IMAGES} 张参考图，已自动保留前 ${MAX_IMAGES} 张`);
      } else if (skippedOversize > 0) {
        onNotice(`已跳过 ${skippedOversize} 个超过 20MB 的图片文件`);
      } else if (skippedInvalid + skippedEmpty > 0) {
        onNotice(`已忽略 ${skippedInvalid + skippedEmpty} 个不支持或空文件`);
      } else if (options?.fromPaste) {
        onNotice(`已从剪贴板粘贴 ${validImages.length} 张参考图`);
      } else {
        onNotice(null);
      }
    },
    [files, hasPdf, onError, onFilesChange, onNotice],
  );

  // Native desktop feel: Ctrl+V / ⌘V clipboard image paste right on the reconstruct page
  useEffect(() => {
    if (!pasteEnabled || reconstructing) return;

    const handlePaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      const pastedFiles: File[] = [];
      const items = Array.from(e.clipboardData?.items || []);
      for (const item of items) {
        if (item.kind === 'file' && SUPPORTED_RASTER_MIMES.has(item.type.toLowerCase())) {
          const raw = item.getAsFile();
          if (raw) {
            const ext = (raw.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
            const isGeneric = !raw.name || /^image\.\w+$/i.test(raw.name);
            const named = isGeneric
              ? new File([raw], `剪贴板参考图_${pasteCounterRef.current++}.${ext}`, {
                  type: raw.type || 'image/png',
                })
              : raw;
            pastedFiles.push(named);
          }
        }
      }

      if (pastedFiles.length === 0 && e.clipboardData?.files?.length) {
        for (const f of Array.from(e.clipboardData.files)) {
          if (isSupportedRasterImageFile(f)) pastedFiles.push(f);
        }
      }

      if (pastedFiles.length > 0) {
        e.preventDefault();
        ingestFiles(pastedFiles, { fromPaste: true });
      }
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [ingestFiles, pasteEnabled, reconstructing]);

  const handleMoveFile = (idx: number, delta: -1 | 1) => {
    onFilesChange((prev) => {
      const targetIdx = idx + delta;
      if (idx < 0 || idx >= prev.length || targetIdx < 0 || targetIdx >= prev.length) {
        return prev;
      }
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(targetIdx, 0, moved);
      return next;
    });
  };

  const handleRemoveFile = (idx: number) => {
    onFilesChange((prev) => prev.filter((_, i) => i !== idx));
    onError(null);
  };

  const handleCorruptImage = useCallback(
    (badFile: File) => {
      onFilesChange((prev) => prev.filter((f) => f !== badFile));
      onNotice(null);
      onError(`图片「${badFile.name}」无法解析或已损坏，请更换有效的 PNG / JPG / WebP 参考图`);
    },
    [onError, onFilesChange, onNotice],
  );

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const handleStartReconstruct = async () => {
    if (reconstructing || abortRef.current) return;
    if (files.length === 0) {
      onError('请先拖入、选择或粘贴参考图（或 PDF 文档）');
      return;
    }
    if (!hasConfiguredVisionKey) {
      onError(
        '请先在「模型设置」配置支持多模态看图的视觉大模型 API Key（如 gemini-3.8-flash / qwen-vl-max / gpt-4o）',
      );
      handleOpenAiSettings();
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;

    setReconstructing(true);
    onReconstructingChange?.(true);
    setPercent(6);
    setPhase('detect');
    setDetectedLayout(null);
    setCurrentSlide(null);
    setTotalSlides(hasPdf ? null : files.length);
    setCompletedSlides([]);
    setStatusMessage(hasPdf ? '正在解析 PDF 页面...' : '正在自动识别画布结构...');
    onError(null);
    onNotice(null);

    try {
      const fd = new FormData();
      files.forEach((f) => fd.append('files', f));
      fd.append('reconstructMode', 'vlm-decompile');
      fd.append('gridLayout', 'auto');
      fd.append('enableWebSearch', 'true');
      fd.append('applyMasterChrome', 'false');
      fd.append('brandName', brandName);
      fd.append('aiConfig', JSON.stringify(aiConfig));
      const res = await fetch('/api/reconstruct/image?stream=1', {
        method: 'POST',
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
        body: fd,
      });

      const contentType = res.headers.get('content-type') || '';
      if (!res.ok) {
        const errPayload = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          model?: string;
        };
        if (checkAuthRequiredResponse(res, errPayload)) {
          return;
        }
        if (errPayload.code === 'VISION_KEY_REQUIRED') {
          handleOpenAiSettings();
        } else if (errPayload.code === 'VLM_FAILED') {
          setLastQualityTier('vlm-failed');
          setLastVlmModel(errPayload.model || aiConfig.visionModel || aiConfig.llmModel || null);
          setLastVlmError(errPayload.error || '视觉大模型调用失败');
          setVlmBannerDismissed(false);
        }
        throw new Error(errPayload.error || '参考图还原失败');
      }

      // Graceful fallback if response is JSON instead of SSE
      if (!contentType.includes('text/event-stream') || !res.body) {
        const data = (await res.json()) as {
          deck?: DeckSpec;
          error?: string;
          reconstructQualityTier?: ReconstructQualityTier;
          removalSummary?: { reconstructQualityTier?: ReconstructQualityTier };
        };
        if (controller.signal.aborted) {
          onNotice('已取消参考图还原');
          return;
        }
        if (!data.deck) throw new Error(data.error || '参考图还原失败');
        const resolvedTier: ReconstructQualityTier | undefined =
          data.reconstructQualityTier ||
          data.removalSummary?.reconstructQualityTier ||
          (data.deck.visualPlanAudit?.qualityTier === 'vlm-failed' ||
          data.deck.visualPlanAudit?.status === 'failed'
            ? 'vlm-failed'
            : data.deck.visualPlanAudit?.qualityTier === 'vlm-full'
              ? 'vlm-full'
              : undefined);
        if (resolvedTier) {
          setLastQualityTier(resolvedTier);
          if (resolvedTier === 'vlm-failed') {
            setLastVlmModel(
              data.deck.visualPlanAudit?.visionModelUsed || aiConfig.visionModel || aiConfig.llmModel || null,
            );
            setLastVlmError(
              data.deck.visualPlanAudit?.error ||
                data.deck.slides.find((s) => s.freeform?.vlmAudit?.plannerError)?.freeform?.vlmAudit
                  ?.plannerError ||
                '视觉大模型调用失败',
            );
            setVlmBannerDismissed(false);
          } else {
            setLastVlmError(null);
          }
        }
        setPercent(100);
        onDeckReady(data.deck);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const sseResult: { deck: DeckSpec | null; tier?: ReconstructQualityTier } = {
        deck: null,
        tier: undefined,
      };

      const processSseBlock = (block: string) => {
        const lines = block.split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr) continue;
          const ev = JSON.parse(jsonStr) as {
            type?: string;
            percent?: number;
            phase?: ReconstructPhase;
            message?: string;
            code?: string;
            model?: string;
            layout?: string;
            currentSlide?: number;
            totalSlides?: number;
            slideIndex?: number;
            title?: string;
            compositeFidelity?: number;
            reconstructQualityTier?: ReconstructQualityTier;
            removalSummary?: { reconstructQualityTier?: ReconstructQualityTier };
            deck?: DeckSpec;
          };

          if (ev.type === 'progress') {
            if (typeof ev.percent === 'number') setPercent(ev.percent);
            if (ev.phase) setPhase(ev.phase);
            if (ev.message) setStatusMessage(ev.message);
            if (typeof ev.currentSlide === 'number') setCurrentSlide(ev.currentSlide);
            if (typeof ev.totalSlides === 'number') setTotalSlides(ev.totalSlides);
          } else if (ev.type === 'layout_detected') {
            if (ev.layout) setDetectedLayout(ev.layout);
            if (typeof ev.totalSlides === 'number') setTotalSlides(ev.totalSlides);
          } else if (ev.type === 'slide_done' && typeof ev.slideIndex === 'number') {
            setCompletedSlides((prev) =>
              [
                ...prev.filter((item) => item.slideIndex !== ev.slideIndex),
                {
                  slideIndex: ev.slideIndex!,
                  title: ev.title || `第 ${ev.slideIndex! + 1} 页`,
                  compositeFidelity: ev.compositeFidelity,
                },
              ].sort((a, b) => a.slideIndex - b.slideIndex),
            );
          } else if (ev.type === 'done' && ev.deck) {
            setPercent(100);
            setPhase('save');
            sseResult.tier =
              ev.reconstructQualityTier ||
              ev.removalSummary?.reconstructQualityTier ||
              (ev.deck.visualPlanAudit?.qualityTier === 'vlm-failed' ||
              ev.deck.visualPlanAudit?.status === 'failed'
                ? 'vlm-failed'
                : 'vlm-full');
            sseResult.deck = ev.deck;
          } else if (ev.type === 'error') {
            if (ev.code === 'VISION_KEY_REQUIRED') {
              handleOpenAiSettings();
            } else if (ev.code === 'VLM_FAILED') {
              setLastQualityTier('vlm-failed');
              setLastVlmModel(ev.model || aiConfig.visionModel || aiConfig.llmModel || null);
              setLastVlmError(ev.message || '视觉大模型调用失败');
              setVlmBannerDismissed(false);
            }
            throw new Error(ev.message || '参考图还原失败');
          }
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer.trim()) {
            processSseBlock(buffer);
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        const chunks = buffer.split(/\r?\n\r?\n/);
        buffer = chunks.pop() || '';
        for (const chunk of chunks) {
          if (chunk.trim()) processSseBlock(chunk);
        }
      }

      if (controller.signal.aborted) {
        onNotice('已取消参考图还原');
      } else if (sseResult.deck) {
        const finalDeck = sseResult.deck;
        if (sseResult.tier) {
          setLastQualityTier(sseResult.tier);
          if (sseResult.tier === 'vlm-failed') {
            setLastVlmModel(
              finalDeck.visualPlanAudit?.visionModelUsed || aiConfig.visionModel || aiConfig.llmModel || null,
            );
            setLastVlmError(
              finalDeck.visualPlanAudit?.error ||
                finalDeck.slides.find((s) => s.freeform?.vlmAudit?.plannerError)?.freeform?.vlmAudit
                  ?.plannerError ||
                '视觉大模型调用失败',
            );
            setVlmBannerDismissed(false);
          } else {
            setLastVlmError(null);
          }
        }
        onDeckReady(finalDeck);
      } else {
        throw new Error('还原连接意外中断，请重试');
      }
    } catch (err) {
      const isAbort =
        controller.signal.aborted ||
        ((err instanceof DOMException || err instanceof Error) && err.name === 'AbortError');
      if (isAbort) {
        onNotice('已取消参考图还原');
      } else {
        onError(err instanceof Error ? err.message : '参考图还原失败');
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setReconstructing(false);
      onReconstructingChange?.(false);
    }
  };

  const singlePreviewUrl = files.length === 1 && !hasPdf ? previewMap.get(files[0]) || '' : '';
  const activeSingleDims =
    singlePreviewUrl && singleDims?.url === singlePreviewUrl ? singleDims : null;
  const isLowResSingle = Boolean(
    activeSingleDims && activeSingleDims.w > 0 && activeSingleDims.w < 720,
  );
  const layoutBadge = formatLayoutTag(detectedLayout);
  const isSingleSlideRun = !totalSlides || totalSlides <= 1;

  // Monotonic 3-stage milestone strip (never regresses to pending during refine/save!)
  const detectDone =
    phase === 'build' || phase === 'refine' || phase === 'save' || percent >= 24;
  const buildDone = isSingleSlideRun
    ? phase === 'refine' || phase === 'save' || percent >= 96
    : phase === 'save' ||
      percent >= 96 ||
      completedSlides.length >= totalSlides ||
      (phase === 'refine' && currentSlide !== null && currentSlide >= totalSlides);
  const refineDone = phase === 'save' || percent >= 96;

  const stageSteps: Array<{ id: string; label: string; done: boolean; active: boolean }> = [
    {
      id: 'detect',
      label: '结构识别',
      done: detectDone,
      active: !detectDone && (phase === 'detect' || phase === 'plan'),
    },
    {
      id: 'build',
      label: '原生重构',
      done: buildDone,
      active: !buildDone && (phase === 'build' || phase === 'refine'),
    },
    {
      id: 'refine',
      label: '像素精修',
      done: refineDone,
      active: !refineDone && phase === 'refine',
    },
  ];

  const activePreviewUrls = files
    .map((f) => previewMap.get(f) || '')
    .filter(Boolean);

  return (
    <div
      data-testid="reconstruct-workspace"
      className="mx-auto flex max-w-[680px] flex-col items-center px-5 pt-11 sm:pt-14"
    >
      {/* Apple-Grade Minimalist Hero Copy */}
      <div className="mx-auto max-w-[640px] text-center">
        <h1 className="text-[28px] font-bold leading-[1.16] tracking-[-0.035em] text-[#1D1D1F] sm:text-[48px] md:text-[52px] dark:bg-gradient-to-b dark:from-[#FFFFFF] dark:via-[#F5F5F7] dark:to-[#A1A1A6] dark:bg-clip-text dark:text-transparent">
          <span className="whitespace-nowrap">拖入参考图，</span>
          <span className="whitespace-nowrap">原生可编辑。</span>
        </h1>
        <p className="mx-auto mt-3.5 max-w-[520px] text-balance text-[14px] leading-relaxed tracking-[-0.01em] text-[#6E6E73] dark:text-[#A1A1A6] sm:mt-4 sm:text-[15.5px]">
          自动识别单页、多图与宫格长图，一比一重构文字、矢量与配图。
        </p>
      </div>

      {/* Hidden File Input (strict raster images + PDF) */}
      <input
        ref={fileInputRef}
        data-testid="reconstruct-file-input"
        type="file"
        multiple
        accept={RECONSTRUCT_FILE_ACCEPT}
        onChange={(e) => {
          const picked = Array.from(e.target.files || []);
          if (picked.length > 0) {
            ingestFiles(picked);
          }
          e.target.value = '';
        }}
        className="hidden"
      />

      {/* Central Floating Apple Frosted Bezel Card */}
      <div className="mt-8 w-full sm:mt-9">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (reconstructing) return;
            setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) {
              setDragOver(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (reconstructing) return;
            const dropped = Array.from(e.dataTransfer.files || []);
            if (dropped.length > 0) {
              ingestFiles(dropped);
            }
          }}
          className={`relative overflow-hidden rounded-[24px] border bg-white/95 p-3 shadow-[0_18px_52px_-14px_rgba(0,0,0,0.09),0_2px_8px_rgba(0,0,0,0.03)] backdrop-blur-xl transition-all duration-200 dark:bg-[#141416]/95 dark:shadow-[0_28px_72px_-14px_rgba(0,0,0,0.88),inset_0_1px_0_rgba(255,255,255,0.06)] ${
            dragOver
              ? 'border-[#0071E3] ring-2 ring-[#0071E3]/15 dark:border-[#0A84FF] dark:ring-[#0A84FF]/20'
              : 'border-black/[0.08] dark:border-white/[0.09]'
          }`}
        >
          {/* STATE C: Live Streaming Progress Inside Card */}
          {reconstructing ? (
            <div
              data-testid="reconstruct-progress-card"
              className="rounded-[16px] border border-black/[0.08] bg-[#F5F5F7] px-5 py-7 dark:border-white/[0.09] dark:bg-[#1C1C1E] sm:px-6"
            >
              <div className="flex items-start justify-between gap-4">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[#0071E3]/10 text-[#0071E3] dark:bg-[#0A84FF]/15 dark:text-[#0A84FF]">
                    <Loader2 className="h-[18px] w-[18px] animate-spin" strokeWidth={2} />
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-[14.5px] font-semibold tracking-[-0.015em] text-[#1D1D1F] dark:text-[#F5F5F7]">
                      {statusMessage}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-[#6E6E73] dark:text-[#A1A1A6]">
                      <span className="tabular-nums font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                        {percent}%
                      </span>
                      <span>·</span>
                      <span className="tabular-nums">已用时 {elapsedSec}s</span>
                      {layoutBadge && (
                        <>
                          <span>·</span>
                          <span>{layoutBadge}</span>
                        </>
                      )}
                      {totalSlides && totalSlides > 1 && (
                        <>
                          <span>·</span>
                          <span className="tabular-nums">
                            {currentSlide ? `第 ${currentSlide} / ${totalSlides} 页` : `共 ${totalSlides} 页`}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  data-testid="reconstruct-cancel-btn"
                  onClick={handleCancel}
                  className="shrink-0 rounded-full border border-black/[0.09] bg-white px-3.5 py-1.5 text-[12px] font-medium text-[#1D1D1F] shadow-sm transition hover:bg-[#EFEFF4] dark:border-white/[0.1] dark:bg-[#141416] dark:text-[#F5F5F7] dark:hover:bg-[#26262A]"
                >
                  取消
                </button>
              </div>

              {/* Apple Thin Progress Track */}
              <div className="mt-5 h-[5px] w-full overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/[0.09]">
                <div
                  className="h-full rounded-full bg-[#0071E3] transition-all duration-500 ease-out dark:bg-[#0A84FF]"
                  style={{ width: `${Math.max(4, Math.min(100, percent))}%` }}
                />
              </div>

              {/* 3-Stage Monotonic Milestone Strip */}
              <div className="mt-4 grid grid-cols-3 gap-2">
                {stageSteps.map((step) => (
                  <div
                    key={step.id}
                    data-stage={step.id}
                    data-state={step.done ? 'done' : step.active ? 'active' : 'pending'}
                    className={`flex items-center gap-1.5 rounded-xl px-3 py-2 text-[11.5px] font-medium transition-colors ${
                      step.done
                        ? 'bg-emerald-500/[0.09] text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                        : step.active
                          ? 'bg-[#0071E3]/[0.09] text-[#0071E3] dark:bg-[#0A84FF]/15 dark:text-[#0A84FF]'
                          : 'bg-black/[0.035] text-[#6E6E73] dark:bg-white/[0.04] dark:text-[#A1A1A6]'
                    }`}
                  >
                    {step.done ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                    ) : (
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          step.active
                            ? 'animate-pulse bg-[#0071E3] dark:bg-[#0A84FF]'
                            : 'bg-black/20 dark:bg-white/20'
                        }`}
                      />
                    )}
                    <span className="truncate">{step.label}</span>
                  </div>
                ))}
              </div>

              {/* Per-Slide Completion Pills */}
              {completedSlides.length > 0 && (
                <div className="mt-4 flex flex-wrap gap-1.5 border-t border-black/[0.06] pt-3.5 dark:border-white/[0.07]">
                  {completedSlides.map((item) => (
                    <span
                      key={item.slideIndex}
                      className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.06] bg-white px-2.5 py-1 text-[11px] font-medium text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.04)] dark:border-white/[0.09] dark:bg-[#141416] dark:text-[#F5F5F7]"
                    >
                      <CheckCircle2 className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                      <span>第 {item.slideIndex + 1} 页</span>
                      {typeof item.compositeFidelity === 'number' && (
                        <span className="tabular-nums text-[#6E6E73] dark:text-[#A1A1A6]">
                          {item.compositeFidelity.toFixed(0)}%
                        </span>
                      )}
                    </span>
                  ))}
                </div>
              )}

              {/* Subtle Reference Thumbnail Context While Reconstructing User Uploads */}
              {!hasPdf && activePreviewUrls.length > 0 && (
                <div className="mt-4 flex items-center gap-2.5 overflow-x-auto border-t border-black/[0.06] pt-3.5 dark:border-white/[0.07]">
                  {activePreviewUrls.slice(0, 6).map((url, idx) => (
                    <div
                      key={url || idx}
                      className="h-9 w-16 shrink-0 overflow-hidden rounded-md border border-black/[0.08] bg-white dark:border-white/[0.09] dark:bg-[#0A0A0C]"
                    >
                      <img src={url} alt="" className="h-full w-full object-contain" />
                    </div>
                  ))}
                  {files.length === 1 && (
                    <span className="truncate text-[11.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                      {files[0].name}
                    </span>
                  )}
                  {activePreviewUrls.length > 6 && (
                    <span className="shrink-0 text-[11px] text-[#6E6E73] dark:text-[#A1A1A6]">
                      +{activePreviewUrls.length - 6}
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : files.length === 0 ? (
            /* STATE A: Serene Empty Dropzone */
            <button
              type="button"
              data-testid="reconstruct-dropzone"
              onClick={() => fileInputRef.current?.click()}
              className={`group flex min-h-[240px] w-full cursor-pointer flex-col items-center justify-center gap-3.5 rounded-[16px] border border-dashed px-6 py-10 text-center transition-all duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]/40 dark:focus-visible:ring-[#0A84FF]/40 ${
                dragOver
                  ? 'border-[#0071E3] bg-[#0071E3]/[0.04] dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.08]'
                  : 'border-black/[0.12] bg-[#F5F5F7]/75 hover:border-[#0071E3]/40 hover:bg-[#F5F5F7] dark:border-white/[0.12] dark:bg-[#1C1C1E]/80 dark:hover:border-[#0A84FF]/45 dark:hover:bg-[#1C1C1E]'
              }`}
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-[14px] border border-black/[0.08] bg-white text-[#1D1D1F] shadow-[0_2px_10px_rgba(0,0,0,0.05)] transition-transform duration-200 group-hover:scale-[1.04] dark:border-white/[0.09] dark:bg-[#141416] dark:text-[#F5F5F7] dark:shadow-[0_4px_16px_rgba(0,0,0,0.45)]">
                <ImageIcon className="h-[21px] w-[21px]" strokeWidth={1.55} />
              </div>

              <div className="space-y-1.5">
                <div className="text-[15px] font-semibold tracking-[-0.015em] text-[#1D1D1F] dark:text-[#F5F5F7]">
                  拖入或选择参考图，或直接粘贴截图
                </div>
                <p className="text-balance text-[12.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                  支持 PNG / JPG / WebP / PDF · 最多 15 页
                </p>
              </div>

              <span className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.08] bg-white/90 px-3 py-1 text-[11px] font-medium text-[#6E6E73] dark:border-white/[0.09] dark:bg-[#141416]/90 dark:text-[#A1A1A6]">
                按 ⌘V / Ctrl+V 快速粘贴
              </span>
            </button>
          ) : (
            /* STATE B: Visual Preview Stage */
            <div
              data-testid="reconstruct-preview-stage"
              className="rounded-[16px] border border-black/[0.08] bg-[#F5F5F7] p-4 dark:border-white/[0.09] dark:bg-[#0A0A0C]"
            >
              {/* Top Meta Bar */}
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[12.5px] font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                  <span>
                    {hasPdf
                      ? '已载入 PDF 文档'
                      : files.length === 1
                        ? '已载入 1 张参考图'
                        : `已载入 ${files.length} / ${MAX_IMAGES} 张参考图`}
                  </span>
                  {activeSingleDims && (
                    <span className="rounded-full bg-black/[0.05] px-2 py-0.5 text-[11px] font-normal tabular-nums text-[#6E6E73] dark:bg-white/[0.08] dark:text-[#A1A1A6]">
                      {activeSingleDims.w} × {activeSingleDims.h}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-3">
                  {/* Show "+ 添加图片" in header only in single-image mode (multi-image gallery has its own dashed add tile) */}
                  {!hasPdf && files.length === 1 && (
                    <button
                      type="button"
                      data-testid="reconstruct-add-more-btn"
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 text-[12px] font-medium text-[#0071E3] transition hover:opacity-80 dark:text-[#0A84FF]"
                    >
                      <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                      <span>添加图片</span>
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="reconstruct-clear-btn"
                    onClick={() => {
                      onFilesChange([]);
                      onError(null);
                      onNotice(null);
                    }}
                    className="text-[12px] text-[#6E6E73] transition hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]"
                  >
                    清空
                  </button>
                </div>
              </div>

              {/* Case B3: PDF Document Card */}
              {hasPdf ? (
                <div className="flex items-center justify-between gap-3 rounded-[14px] border border-black/[0.08] bg-white px-4 py-4 dark:border-white/[0.09] dark:bg-[#1C1C1E]">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-500/[0.09] text-rose-600 dark:bg-rose-500/15 dark:text-rose-300">
                      <FileText className="h-5 w-5" strokeWidth={1.65} />
                    </div>
                    <div className="min-w-0">
                      <div className="truncate text-[13.5px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                        {files[0].name}
                      </div>
                      <div className="mt-0.5 text-[11.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                        {formatBytes(files[0].size)} · 自动逐页还原（单次最多 15 页）
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="rounded-full border border-black/[0.09] bg-[#F5F5F7] px-3 py-1 text-[11.5px] font-medium text-[#1D1D1F] transition hover:bg-[#EAEAEF] dark:border-white/[0.1] dark:bg-[#141416] dark:text-[#F5F5F7] dark:hover:bg-[#26262A]"
                    >
                      更换
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemoveFile(0)}
                      aria-label={`移除 ${files[0].name}`}
                      className="rounded-full p-1.5 text-[#6E6E73] transition hover:bg-black/[0.05] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ) : files.length === 1 ? (
                /* Case B1: Single Image Framed Studio Preview */
                <div>
                  <div className="relative flex max-h-[260px] min-h-[168px] items-center justify-center overflow-hidden rounded-[14px] border border-black/[0.08] bg-white p-2.5 dark:border-white/[0.09] dark:bg-[#141416]">
                    {singlePreviewUrl && (
                      <img
                        src={singlePreviewUrl}
                        alt={files[0].name}
                        onLoad={(e) => {
                          const img = e.currentTarget;
                          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                            setSingleDims({
                              url: singlePreviewUrl,
                              w: img.naturalWidth,
                              h: img.naturalHeight,
                            });
                          }
                        }}
                        onError={() => handleCorruptImage(files[0])}
                        className="max-h-[240px] w-auto max-w-full rounded-[10px] object-contain shadow-[0_4px_20px_rgba(0,0,0,0.06)]"
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => handleRemoveFile(0)}
                      aria-label={`移除 ${files[0].name}`}
                      className="absolute right-2.5 top-2.5 flex h-7 w-7 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-md transition hover:bg-black/75"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                    <span className="max-w-[340px] truncate">
                      {files[0].name} · {formatBytes(files[0].size)}
                    </span>
                    {isLowResSingle && (
                      <span className="font-medium text-amber-600 dark:text-amber-400">
                        分辨率偏低，建议上传高清原图
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                /* Case B2: Multi-Image Visual Gallery with Reorder Controls */
                <div className="grid max-h-[280px] grid-cols-2 gap-2.5 overflow-y-auto pr-0.5 sm:grid-cols-3">
                  {files.map((file, idx) => {
                    const thumbUrl = previewMap.get(file) || '';
                    return (
                      <div
                        key={`${file.name}-${file.size}-${file.lastModified}-${idx}`}
                        data-testid={`reconstruct-thumb-${idx}`}
                        className="group relative overflow-hidden rounded-[14px] border border-black/[0.08] bg-white dark:border-white/[0.09] dark:bg-[#1C1C1E]"
                      >
                        <div className="relative aspect-video w-full overflow-hidden bg-[#F5F5F7] dark:bg-[#141416]">
                          {thumbUrl && (
                            <img
                              src={thumbUrl}
                              alt={file.name}
                              onError={() => handleCorruptImage(file)}
                              className="h-full w-full object-contain"
                            />
                          )}
                          <span className="absolute left-1.5 top-1.5 rounded-md bg-black/55 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-white backdrop-blur-sm">
                            {String(idx + 1).padStart(2, '0')}
                          </span>

                          {/* Always visible on touch/mobile (< sm); hover-revealed on desktop */}
                          <div className="absolute right-1.5 top-1.5 flex items-center gap-1 opacity-100 transition-opacity duration-150 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100">
                            {idx > 0 && (
                              <button
                                type="button"
                                onClick={() => handleMoveFile(idx, -1)}
                                aria-label={`前移 ${file.name}`}
                                title="前移一页"
                                className="flex h-6 w-6 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm transition hover:bg-black/80"
                              >
                                <ArrowLeft className="h-3 w-3" />
                              </button>
                            )}
                            {idx < files.length - 1 && (
                              <button
                                type="button"
                                onClick={() => handleMoveFile(idx, 1)}
                                aria-label={`后移 ${file.name}`}
                                title="后移一页"
                                className="flex h-6 w-6 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm transition hover:bg-black/80"
                              >
                                <ArrowRight className="h-3 w-3" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleRemoveFile(idx)}
                              aria-label={`移除 ${file.name}`}
                              title="移除"
                              className="flex h-6 w-6 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm transition hover:bg-rose-600"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                        <div className="truncate px-2 py-1.5 text-[10.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                          {file.name}
                        </div>
                      </div>
                    );
                  })}

                  {files.length < MAX_IMAGES && (
                    <button
                      type="button"
                      data-testid="reconstruct-add-more-btn"
                      onClick={() => fileInputRef.current?.click()}
                      className="flex h-full min-h-[112px] flex-col items-center justify-center gap-1.5 rounded-[14px] border border-dashed border-black/[0.12] bg-white/75 text-[11.5px] font-medium text-[#6E6E73] transition hover:border-[#0071E3]/40 hover:bg-white hover:text-[#1D1D1F] dark:border-white/[0.12] dark:bg-[#1C1C1E]/60 dark:text-[#A1A1A6] dark:hover:border-[#0A84FF]/45 dark:hover:bg-[#1C1C1E] dark:hover:text-[#F5F5F7]"
                    >
                      <Plus className="h-4 w-4" strokeWidth={1.75} />
                      <span>添加图片</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Clean Bottom Action Bar (Zero Cluttered Options) */}
          {!reconstructing && (
            <div className="mt-3 flex items-center justify-between gap-3 px-2 pb-0.5">
              {files.length === 0 ? (
                <div />
              ) : (
                <span className="truncate text-[12px] text-[#6E6E73] dark:text-[#A1A1A6]">
                  {hasPdf
                    ? '将按原始页面顺序逐页原生还原'
                    : files.length < MAX_IMAGES
                      ? '可继续拖入或按 ⌘V / Ctrl+V 追加参考图'
                      : `已达单次 ${MAX_IMAGES} 张参考图上限`}
                </span>
              )}

              <button
                type="button"
                data-testid="reconstruct-start-btn"
                onClick={() => handleStartReconstruct()}
                disabled={files.length === 0}
                className="ml-auto inline-flex h-[38px] shrink-0 items-center justify-center gap-1.5 rounded-full bg-[#0071E3] px-6 text-[13.5px] font-medium text-white shadow-[0_2px_10px_rgba(0,113,227,0.28)] transition hover:bg-[#0077ED] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 dark:bg-[#0A84FF] dark:text-white dark:shadow-[0_2px_12px_rgba(10,132,255,0.3)] dark:hover:bg-[#2997FF] dark:disabled:bg-white/[0.14] dark:disabled:text-white/40 dark:disabled:opacity-100 dark:disabled:shadow-none"
              >
                <span>开始还原</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            </div>
          )}

          {/* Drag-Over Frosted Veil */}
          {dragOver && !reconstructing && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-[24px] bg-white/90 text-[14px] font-medium text-[#0071E3] backdrop-blur-sm dark:bg-[#141416]/90 dark:text-[#0A84FF]">
              松开以载入参考图或 PDF
            </div>
          )}
        </div>

        {/* Inline Validation / Status Feedback */}
        {errorMsg && (
          <div
            data-testid="reconstruct-error"
            className="mt-3 rounded-[14px] border border-rose-500/25 bg-rose-50/90 px-4 py-2.5 text-center text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300"
          >
            {errorMsg}
          </div>
        )}
        {infoNotice && (
          <div
            data-testid="reconstruct-notice"
            className="mt-3 rounded-[14px] border border-black/[0.08] bg-[#F5F5F7] px-4 py-2 text-center text-xs text-[#1D1D1F] dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]"
          >
            {infoNotice}
          </div>
        )}

        {/* Transparent VLM Failure Alert Banner (pure single-track fail-fast alert) */}
        {!reconstructing && !vlmBannerDismissed && lastQualityTier === 'vlm-failed' && (
          <div
            data-testid="reconstruct-vlm-failed-banner"
            className="mt-3.5 flex flex-wrap items-center justify-between gap-2.5 rounded-[16px] border border-rose-500/25 bg-rose-50/95 px-3.5 py-2.5 text-left shadow-[0_1px_4px_rgba(225,29,72,0.08)] backdrop-blur-md dark:border-rose-500/30 dark:bg-rose-950/45"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2 text-[12px] leading-snug text-rose-800 dark:text-rose-200">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-rose-500/15 text-rose-600 dark:bg-rose-400/20 dark:text-rose-300">
                <Sparkles className="h-3.5 w-3.5" strokeWidth={1.8} />
              </span>
              <span className="min-w-0">
                {`视觉大模型（${lastVlmModel || aiConfig.visionModel || aiConfig.llmModel || '未命名'}）调用失败：${lastVlmError || '请检查模型是否支持多模态看图或密钥是否有效'}。`}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                data-testid="reconstruct-vlm-settings-btn"
                onClick={handleOpenAiSettings}
                className="inline-flex items-center rounded-full bg-rose-600 px-3 py-1 text-[11.5px] font-medium text-white transition hover:bg-rose-700 dark:bg-rose-500 dark:hover:bg-rose-400"
              >
                配置 AI 设置
              </button>
              <button
                type="button"
                data-testid="reconstruct-vlm-dismiss-btn"
                aria-label="关闭提示"
                onClick={() => setVlmBannerDismissed(true)}
                className="rounded-full p-1 text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Whisper-Quiet Capability Trio */}
        <div className="mt-6 flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5 text-[12px] text-[#6E6E73] dark:text-[#A1A1A6]">
          <span>文字矢量全可改</span>
          <span aria-hidden="true" className="hidden opacity-40 sm:inline">
            ·
          </span>
          <span>单页 / 宫格自动识别</span>
          <span aria-hidden="true" className="hidden opacity-40 sm:inline">
            ·
          </span>
          <span>导出即改 .pptx</span>
        </div>
      </div>
    </div>
  );
}
