'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  CONTENT_DENSITY_META,
  CONTENT_DENSITY_OPTIONS,
  type ContentDensity,
  type DeckOutline,
  type OutlineSlide,
} from '@/lib/schema/slide-spec';

interface OutlineEditorProps {
  outline: DeckOutline;
  enableWebSearch?: boolean;
  onEnableWebSearchChange?: (enabled: boolean) => void;
  onRegenerateOutlineWithDensity?: (nextDensity: ContentDensity) => void;
  isRegeneratingOutline?: boolean;
  missingDeckKeyLabels?: string[];
  onOpenSettings?: () => void;
  onChange: (next: DeckOutline) => void;
  onBack: () => void;
  onReturnToDeck?: () => void;
  onGenerateDeck: (cleanedOutline?: DeckOutline) => void;
  generating: boolean;
}

function formatConciseArtName(rawName: string): string {
  const clean = rawName.trim();
  const zhPart = clean.split(/[·•|｜/]/)[0]?.trim();
  if (zhPart && /[\u4e00-\u9fff]/.test(zhPart) && zhPart.length >= 2) {
    return zhPart;
  }
  return clean.slice(0, 18);
}

interface AutoResizeTextareaProps {
  value: string;
  onChange: (next: string) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  placeholder?: string;
  className?: string;
  inputRef?: (el: HTMLTextAreaElement | null) => void;
  ariaLabel?: string;
  testId?: string;
}

function AutoResizeTextarea({
  value,
  onChange,
  onKeyDown,
  placeholder,
  className = '',
  inputRef,
  ariaLabel,
  testId,
}: AutoResizeTextareaProps) {
  const localRef = useRef<HTMLTextAreaElement | null>(null);

  const syncHeight = () => {
    const el = localRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(24, el.scrollHeight)}px`;
  };

  useLayoutEffect(() => {
    syncHeight();
  }, [value]);

  useEffect(() => {
    const onResize = () => syncHeight();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  return (
    <textarea
      ref={(node) => {
        localRef.current = node;
        inputRef?.(node);
      }}
      rows={1}
      data-testid={testId}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => {
        onChange(e.target.value.replace(/\r?\n/g, ''));
      }}
      onKeyDown={onKeyDown}
      placeholder={placeholder}
      className={`w-full resize-none overflow-hidden bg-transparent outline-none ${className}`}
    />
  );
}

export function OutlineEditor({
  outline,
  enableWebSearch = false,
  onEnableWebSearchChange,
  onRegenerateOutlineWithDensity,
  isRegeneratingOutline = false,
  missingDeckKeyLabels = [],
  onOpenSettings,
  onChange,
  onBack,
  onReturnToDeck,
  onGenerateDeck,
  generating,
}: OutlineEditorProps) {
  const bulletRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const activeDensity: ContentDensity = outline.contentDensity ?? 'balanced';
  const [committedDensity, setCommittedDensity] = useState<ContentDensity>(activeDensity);
  const prevRegeneratingRef = useRef(isRegeneratingOutline);
  const preRegenSlidesSnapshotRef = useRef<string | null>(null);

  useEffect(() => {
    if (prevRegeneratingRef.current && !isRegeneratingOutline) {
      const currentSnapshot = JSON.stringify(outline.slides);
      if (
        preRegenSlidesSnapshotRef.current === null ||
        currentSnapshot !== preRegenSlidesSnapshotRef.current
      ) {
        setCommittedDensity(outline.contentDensity ?? 'balanced');
      }
      preRegenSlidesSnapshotRef.current = null;
    }
    prevRegeneratingRef.current = isRegeneratingOutline;
  }, [isRegeneratingOutline, outline.contentDensity, outline.slides]);

  const isDensityModified = activeDensity !== committedDensity;

  const handleSelectDensity = (nextDensity: ContentDensity) => {
    if (generating || isRegeneratingOutline || nextDensity === activeDensity) return;
    onChange({ ...outline, contentDensity: nextDensity });
  };

  const handleRegenerateDensityClick = () => {
    if (!onRegenerateOutlineWithDensity || generating || isRegeneratingOutline) return;
    preRegenSlidesSnapshotRef.current = JSON.stringify(outline.slides);
    onRegenerateOutlineWithDensity(activeDensity);
  };

  const updateSlide = (idx: number, patch: Partial<OutlineSlide>) => {
    const nextSlides = outline.slides.map((s, i) => (i === idx ? { ...s, ...patch } : s));
    onChange({ ...outline, slides: nextSlides });
  };

  const syncCoverSubtitle = (nextSub: string) => {
    const nextSlides = outline.slides.map((s, i) =>
      i === 0 && s.archetype === 'hero-cover' ? { ...s, purpose: nextSub } : s,
    );
    onChange({ ...outline, subtitle: nextSub, slides: nextSlides });
  };

  const updateKeyPoint = (slideIdx: number, kpIdx: number, nextValue: string) => {
    const slide = outline.slides[slideIdx];
    if (!slide) return;
    const nextPoints = [...slide.keyPoints];
    nextPoints[kpIdx] = nextValue;
    updateSlide(slideIdx, { keyPoints: nextPoints });
  };

  const insertKeyPointAfter = (slideIdx: number, kpIdx: number) => {
    const slide = outline.slides[slideIdx];
    if (!slide || slide.keyPoints.length >= 8) return;
    const nextPoints = [...slide.keyPoints];
    const insertAt = slide.keyPoints.length === 0 ? 0 : kpIdx + 1;
    nextPoints.splice(insertAt, 0, '');
    updateSlide(slideIdx, { keyPoints: nextPoints });
    requestAnimationFrame(() => {
      bulletRefs.current[`${slide.id}:${insertAt}`]?.focus();
    });
  };

  const removeKeyPoint = (slideIdx: number, kpIdx: number) => {
    const slide = outline.slides[slideIdx];
    if (!slide || slide.keyPoints.length === 0) return;
    const nextPoints = slide.keyPoints.filter((_, i) => i !== kpIdx);
    updateSlide(slideIdx, { keyPoints: nextPoints });
    if (nextPoints.length > 0) {
      const focusIdx = Math.max(0, kpIdx - 1);
      requestAnimationFrame(() => {
        bulletRefs.current[`${slide.id}:${focusIdx}`]?.focus();
      });
    }
  };

  const commitSlides = (slides: OutlineSlide[]) =>
    onChange({ ...outline, slides: slides.map((s, i) => ({ ...s, order: i + 1 })) });

  const moveSlide = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= outline.slides.length) return;
    const copy = [...outline.slides];
    const [moved] = copy.splice(idx, 1);
    copy.splice(target, 0, moved);
    commitSlides(copy);
  };

  const deleteSlide = (idx: number) => {
    if (outline.slides.length <= 2) return;
    commitSlides(outline.slides.filter((_, i) => i !== idx));
  };

  const addSlide = () => {
    const newSlide: OutlineSlide = {
      id: `s_${Date.now().toString(36)}`,
      order: outline.slides.length + 1,
      archetype: 'magazine-asymmetric',
      title: '新增核心内容页',
      purpose: '提炼本页核心结论与关键依据',
      keyPoints: ['要点一：补充核心事实或指标', '要点二：补充支撑论据'],
      needsVisual: true,
    };
    const copy = [...outline.slides];
    copy.splice(Math.max(1, copy.length - 1), 0, newSlide);
    commitSlides(copy);
  };

  const resolvedCoverSubtitle =
    outline.subtitle ||
    (outline.slides[0]?.archetype === 'hero-cover' && outline.slides[0].purpose !== '核心观点阐述'
      ? outline.slides[0].purpose
      : '') ||
    '';

  const handleGenerateClick = () => {
    const cleanedSlides = outline.slides.map((s, idx) => ({
      ...s,
      ...(idx === 0 && s.archetype === 'hero-cover' && resolvedCoverSubtitle
        ? { purpose: resolvedCoverSubtitle }
        : {}),
      keyPoints: s.keyPoints.map((k) => k.trim()).filter(Boolean),
    }));
    const cleanedOutline: DeckOutline = {
      ...outline,
      ...(resolvedCoverSubtitle ? { subtitle: resolvedCoverSubtitle } : {}),
      contentDensity: activeDensity,
      slides: cleanedSlides,
    };
    onChange(cleanedOutline);
    onGenerateDeck(cleanedOutline);
  };

  const controlPillBase =
    'inline-flex h-[32px] items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition-colors';
  const controlPillIdle =
    'border-black/[0.08] bg-transparent text-[#6E6E73] hover:bg-black/[0.03] hover:text-[#1D1D1F] dark:border-white/[0.09] dark:text-[#A1A1A6] dark:hover:bg-white/[0.05] dark:hover:text-[#F5F5F7]';
  const controlPillActive =
    'border-[#0071E3]/25 bg-[#0071E3]/[0.08] text-[#0071E3] hover:bg-[#0071E3]/[0.13] dark:border-[#0A84FF]/30 dark:bg-[#0A84FF]/[0.14] dark:text-[#409CFF] dark:hover:bg-[#0A84FF]/[0.2]';
  const microPillCls =
    'inline-flex items-center gap-1.5 rounded-full border border-black/[0.07] bg-black/[0.025] px-2.5 py-0.5 text-[11px] font-medium text-[#424245] backdrop-blur-sm dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-[#D1D1D6]';
  const reorderBtnCls =
    'rounded-full p-1.5 text-[#6E6E73] transition-colors hover:bg-black/[0.05] hover:text-[#1D1D1F] disabled:opacity-25 dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]';

  const deckFieldBase =
    '-mx-3 w-[calc(100%+24px)] bg-transparent px-3 outline-none transition-colors placeholder:text-[#AEAEB2] hover:bg-black/[0.025] focus:bg-white focus:ring-1 focus:ring-black/[0.08] dark:placeholder:text-[#636366] dark:hover:bg-white/[0.035] dark:focus:bg-[#141416] dark:focus:ring-white/[0.12]';
  const cardFieldBase =
    '-mx-2.5 w-[calc(100%+20px)] rounded-[10px] bg-transparent px-2.5 outline-none transition-colors placeholder:text-[#AEAEB2] hover:bg-black/[0.025] focus:bg-[#F5F5F7] dark:placeholder:text-[#636366] dark:hover:bg-white/[0.035] dark:focus:bg-[#1C1C1E]';

  return (
    <div
      data-testid="outline-editor-root"
      className="mx-auto max-w-[820px] px-5 pb-24 pt-7 sm:px-6 sm:pt-9"
    >
      {/* Clean Apple Notes / Keynote Top Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex h-[34px] items-center gap-1.5 rounded-full px-3 text-[13px] font-medium text-[#6E6E73] transition-colors hover:bg-black/[0.045] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.07] dark:hover:text-[#F5F5F7]"
        >
          <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.85} />
          <span>返回</span>
        </button>

        <div className="flex flex-wrap items-center gap-2">
          {onReturnToDeck && (
            <button
              type="button"
              data-testid="outline-return-studio-btn"
              onClick={onReturnToDeck}
              className="inline-flex h-[34px] items-center gap-1.5 rounded-full border border-[#0071E3]/20 bg-[#0071E3]/[0.07] px-3.5 text-[12.5px] font-medium text-[#0071E3] transition-colors hover:bg-[#0071E3]/[0.12] dark:border-[#0A84FF]/25 dark:bg-[#0A84FF]/[0.12] dark:text-[#409CFF] dark:hover:bg-[#0A84FF]/[0.18]"
            >
              <span>返回当前文稿</span>
            </button>
          )}
          <button
            type="button"
            onClick={addSlide}
            disabled={generating || isRegeneratingOutline}
            className="inline-flex h-[34px] items-center gap-1.5 rounded-full border border-black/[0.08] bg-white px-3.5 text-[12.5px] font-medium text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:bg-[#F5F5F7] disabled:cursor-not-allowed disabled:opacity-45 dark:border-white/[0.09] dark:bg-[#141416] dark:text-[#F5F5F7] dark:shadow-none dark:hover:bg-[#1C1C1E]"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.85} />
            <span>新增一页</span>
          </button>
          <button
            type="button"
            data-testid="outline-generate-deck-btn"
            onClick={handleGenerateClick}
            disabled={generating || isRegeneratingOutline}
            className="inline-flex h-[36px] items-center gap-1.5 rounded-full bg-[#0071E3] px-5 text-[13px] font-medium text-white shadow-[0_2px_10px_rgba(0,113,227,0.24)] transition-all hover:bg-[#0077ED] active:scale-[0.985] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-[#0A84FF] dark:shadow-[0_2px_12px_rgba(10,132,255,0.28)] dark:hover:bg-[#2997FF]"
          >
            <span>生成文稿 ({outline.slides.length} 页)</span>
            <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        </div>
      </div>

      {/* Frameless Apple Notes Deck Title, Subtitle & Grouped Control Bar */}
      <section className="mt-8">
        <div className="space-y-1">
          <input
            aria-label="演示文稿主标题"
            data-testid="outline-deck-title-input"
            value={outline.title}
            onChange={(e) => onChange({ ...outline, title: e.target.value })}
            placeholder="输入演示文稿主标题"
            className={`${deckFieldBase} rounded-[14px] py-1.5 text-[28px] font-semibold leading-[1.18] tracking-[-0.025em] text-[#1D1D1F] dark:text-[#F5F5F7] sm:text-[32px]`}
          />
          <input
            aria-label="演示副标题"
            data-testid="outline-deck-subtitle-input"
            value={resolvedCoverSubtitle}
            onChange={(e) => syncCoverSubtitle(e.target.value)}
            placeholder="添加演示副标题（将直接呈现在封面页）"
            className={`${deckFieldBase} rounded-[12px] py-1 text-[15px] leading-[1.55] text-[#6E6E73] focus:text-[#1D1D1F] dark:text-[#A1A1A6] dark:focus:text-[#F5F5F7]`}
          />
        </div>

        {/* Serene Grouped Apple Control Bar */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-2.5 rounded-[16px] border border-black/[0.08] bg-white px-3.5 py-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.025)] dark:border-white/[0.09] dark:bg-[#141416] dark:shadow-none">
          <div className="flex flex-wrap items-center gap-2">
            <div
              data-testid="outline-content-density-group"
              className="inline-flex h-[32px] items-center gap-1.5 rounded-full bg-[#F5F5F7] pl-3 pr-1 dark:bg-[#1C1C1E]"
              title={CONTENT_DENSITY_META[activeDensity].shortDescription}
            >
              <span className="text-[11.5px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">内容密度</span>
              <div role="radiogroup" aria-label="内容密度" className="inline-flex items-center gap-0.5">
                {CONTENT_DENSITY_OPTIONS.map((level) => {
                  const selected = activeDensity === level;
                  const meta = CONTENT_DENSITY_META[level];
                  return (
                    <button
                      key={level}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-testid={`outline-density-${level}`}
                      disabled={generating || isRegeneratingOutline}
                      title={meta.shortDescription}
                      onClick={() => handleSelectDensity(level)}
                      className={`h-[24px] rounded-full px-2.5 text-[11.5px] font-medium transition-all disabled:cursor-not-allowed disabled:opacity-45 ${
                        selected
                          ? 'bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.08),0_0.5px_1px_rgba(0,0,0,0.04)] dark:bg-[#2C2C2E] dark:text-[#F5F5F7] dark:shadow-[0_1px_2px_rgba(0,0,0,0.3)]'
                          : 'text-[#6E6E73] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]'
                      }`}
                    >
                      {meta.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {onRegenerateOutlineWithDensity && (
              <button
                type="button"
                data-testid="outline-regenerate-density-btn"
                disabled={generating || isRegeneratingOutline}
                onClick={handleRegenerateDensityClick}
                title={`按「${CONTENT_DENSITY_META[activeDensity].label}」密度重新生成本套大纲（保留当前主题、页数与风格设置）`}
                className={`${controlPillBase} disabled:cursor-not-allowed disabled:opacity-50 ${
                  isDensityModified || isRegeneratingOutline ? controlPillActive : controlPillIdle
                }`}
              >
                {isRegeneratingOutline ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.85} />
                ) : (
                  <RefreshCw className="h-3 w-3" strokeWidth={1.85} />
                )}
                <span>{isRegeneratingOutline ? '重写大纲中...' : '按此密度重写大纲'}</span>
              </button>
            )}

            {onEnableWebSearchChange && (
              <>
                <span aria-hidden="true" className="mx-0.5 hidden h-4 w-px bg-black/[0.08] dark:bg-white/[0.09] sm:inline-block" />
                <button
                  type="button"
                  role="switch"
                  aria-checked={enableWebSearch}
                  data-testid="outline-web-search-toggle"
                  onClick={() => onEnableWebSearchChange(!enableWebSearch)}
                  title="开启后将联网检索真实高清摄影图用于封面、实景与卡片配图"
                  className={`${controlPillBase} ${enableWebSearch ? controlPillActive : controlPillIdle}`}
                >
                  <Globe className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>{enableWebSearch ? '联网配图 · 开' : '联网配图'}</span>
                </button>
              </>
            )}
          </div>

          {outline.artDirection && (
            <div
              data-testid="outline-art-direction-card"
              className="inline-flex h-[32px] items-center gap-2 rounded-full border border-black/[0.06] bg-[#F5F5F7]/80 px-3 text-[12px] dark:border-white/[0.08] dark:bg-[#1C1C1E]"
              title={`视觉美学方案：${outline.artDirection.name}`}
            >
              <div className="flex items-center -space-x-1">
                {[
                  outline.artDirection.palette.bg,
                  outline.artDirection.palette.surface,
                  outline.artDirection.palette.accent,
                  outline.artDirection.palette.accentAlt,
                ].map((hex, i) => (
                  <span
                    key={i}
                    className="h-2.5 w-2.5 rounded-full border border-black/15 ring-[1.5px] ring-[#F5F5F7] dark:border-white/25 dark:ring-[#1C1C1E]"
                    style={{ backgroundColor: hex }}
                  />
                ))}
              </div>
              <span className="font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                {formatConciseArtName(outline.artDirection.name)}
              </span>
              <span className="text-[11px] text-[#86868B] dark:text-[#A1A1A6]">
                {outline.artDirection.isDark ? '深色' : '浅色'}
              </span>
            </div>
          )}
        </div>

        {/* Dedicated Soft Callouts (Density Modified & Missing Keys) */}
        {isDensityModified && !isRegeneratingOutline && (
          <div
            data-testid="outline-density-modified-hint"
            className="mt-3 flex items-center gap-2.5 rounded-[14px] border border-[#0071E3]/20 bg-[#0071E3]/[0.06] px-4 py-2.5 text-[12.5px] leading-relaxed text-[#0071E3] dark:border-[#0A84FF]/25 dark:bg-[#0A84FF]/[0.1] dark:text-[#409CFF]"
          >
            <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#0071E3] dark:bg-[#0A84FF]" />
            <span>
              {onRegenerateOutlineWithDensity
                ? '已切换密度，点击「按此密度重写大纲」更新字数；直接生成将严格按当前可见文案出稿'
                : '直接生成将严格按当前大纲可见文案出稿'}
            </span>
          </div>
        )}

        {missingDeckKeyLabels.length > 0 && onOpenSettings && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-rose-500/20 bg-rose-500/[0.055] px-4 py-2.5 text-[12.5px] dark:border-rose-400/20 dark:bg-rose-500/[0.1]">
            <div className="flex items-center gap-2 text-rose-700 dark:text-rose-300">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
              <span>生成前需先配置：{missingDeckKeyLabels.join('、')}</span>
            </div>
            <button
              type="button"
              data-testid="outline-missing-keys-btn"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1 rounded-full bg-rose-600/10 px-3 py-1 text-[12px] font-medium text-rose-700 transition-colors hover:bg-rose-600/15 dark:bg-rose-400/15 dark:text-rose-200 dark:hover:bg-rose-400/25"
            >
              <span>去配置</span>
              <ArrowRight className="h-3 w-3" strokeWidth={2} />
            </button>
          </div>
        )}
      </section>

      {/* High-Craft Apple Minimalist Slide Cards */}
      <div
        aria-busy={isRegeneratingOutline || undefined}
        className={`mt-6 space-y-4 transition-opacity duration-200 ${
          isRegeneratingOutline ? 'pointer-events-none opacity-55' : ''
        }`}
      >
        {outline.slides.map((slide, idx) => {
          const isCoverSlide = idx === 0 && slide.archetype === 'hero-cover';
          const bullets = slide.keyPoints;
          const coverSubtitleValue =
            outline.subtitle ||
            (slide.purpose && slide.purpose !== '核心观点阐述' ? slide.purpose : '') ||
            '';
          return (
            <article
              key={slide.id}
              data-testid={`outline-slide-card-${idx + 1}`}
              className="group rounded-[20px] border border-black/[0.08] bg-white p-6 shadow-[0_1px_2px_rgba(0,0,0,0.03),0_10px_28px_-16px_rgba(0,0,0,0.06)] transition-colors hover:border-black/[0.14] dark:border-white/[0.09] dark:bg-[#141416] dark:shadow-none dark:hover:border-white/[0.16]"
            >
              {/* Quiet Meta Row: Tabular Index + Muted Glass Data/Table Badges + Hover Actions */}
              <div className="flex items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[12px] font-semibold tabular-nums tracking-[0.04em] text-[#86868B] dark:text-[#6E6E73]">
                    {String(idx + 1).padStart(2, '0')}
                  </span>
                  {(slide.needsChart || slide.archetype === 'data-chart') && (
                    <span data-testid={`outline-slide-${idx + 1}-chart-pill`} className={microPillCls}>
                      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#0071E3] dark:bg-[#0A84FF]" />
                      <span>含原生图表</span>
                    </span>
                  )}
                  {(slide.needsTable || slide.archetype === 'comparison-matrix') && (
                    <span data-testid={`outline-slide-${idx + 1}-table-pill`} className={microPillCls}>
                      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[#86868B] dark:bg-[#A1A1A6]" />
                      <span>含对比表格</span>
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-0.5 opacity-35 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                  <button type="button" onClick={() => moveSlide(idx, -1)} disabled={idx === 0} className={reorderBtnCls} title="上移一页">
                    <ArrowUp className="h-3.5 w-3.5" strokeWidth={1.8} />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveSlide(idx, 1)}
                    disabled={idx === outline.slides.length - 1}
                    className={reorderBtnCls}
                    title="下移一页"
                  >
                    <ArrowDown className="h-3.5 w-3.5" strokeWidth={1.8} />
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteSlide(idx)}
                    disabled={outline.slides.length <= 2}
                    className="rounded-full p-1.5 text-[#6E6E73] transition-colors hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-25 dark:text-[#A1A1A6] dark:hover:bg-rose-500/15 dark:hover:text-rose-400"
                    title="删除此页"
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.8} />
                  </button>
                </div>
              </div>

              {/* Seamless Slide Title & Subtitle (Cover card syncs two-way with top deck subtitle) */}
              <div className="mt-3 space-y-1">
                <input
                  aria-label={`第 ${idx + 1} 页主标题`}
                  value={slide.title}
                  onChange={(e) => updateSlide(idx, { title: e.target.value })}
                  placeholder="输入本页主标题"
                  className={`${cardFieldBase} py-1 text-[17.5px] font-semibold leading-snug tracking-[-0.018em] text-[#1D1D1F] dark:text-[#F5F5F7]`}
                />
                {isCoverSlide ? (
                  <input
                    aria-label="封面页副标题"
                    data-testid="outline-slide-1-subtitle-input"
                    value={coverSubtitleValue}
                    onChange={(e) => syncCoverSubtitle(e.target.value)}
                    placeholder="本页副标题（与顶部演示副标题同步展示在封面页）"
                    className={`${cardFieldBase} py-0.5 text-[13.5px] leading-relaxed text-[#6E6E73] focus:text-[#1D1D1F] dark:text-[#A1A1A6] dark:focus:text-[#F5F5F7]`}
                  />
                ) : (
                  <input
                    aria-label={`第 ${idx + 1} 页副标题或核心导语`}
                    data-testid={`outline-slide-${idx + 1}-subtitle-input`}
                    value={slide.purpose}
                    onChange={(e) => updateSlide(idx, { purpose: e.target.value })}
                    placeholder="本页副标题 / 核心导语"
                    className={`${cardFieldBase} py-0.5 text-[13.5px] leading-relaxed text-[#6E6E73] focus:text-[#1D1D1F] dark:text-[#A1A1A6] dark:focus:text-[#F5F5F7]`}
                  />
                )}
              </div>

              {/* Full-Visibility Auto-Wrapping Key Points or Serene Poster Empty State */}
              <div className="mt-4 space-y-1 border-t border-black/[0.06] pt-3.5 dark:border-white/[0.07]">
                {bullets.length === 0 ? (
                  <div
                    data-testid={`outline-slide-${idx + 1}-empty-keypoints`}
                    className="flex flex-wrap items-center justify-between gap-2 px-1 py-0.5"
                  >
                    <span className="text-[12.5px] text-[#86868B] dark:text-[#6E6E73]">
                      海报留白版面（仅展示主副标题，不堆砌要点卡片）
                    </span>
                    <button
                      type="button"
                      data-testid={`outline-slide-${idx + 1}-add-kp-btn`}
                      onClick={() => insertKeyPointAfter(idx, -1)}
                      className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium text-[#6E6E73] transition-colors hover:bg-black/[0.035] hover:text-[#0071E3] dark:text-[#A1A1A6] dark:hover:bg-white/[0.06] dark:hover:text-[#0A84FF]"
                    >
                      <Plus className="h-3 w-3" strokeWidth={2} />
                      <span>添加要点</span>
                    </button>
                  </div>
                ) : (
                  <>
                    {bullets.map((kp, kpIdx) => (
                      <div
                        key={`${slide.id}-kp-${kpIdx}`}
                        className="group/kp flex items-start gap-2.5 rounded-[10px] px-1.5 py-0.5 transition-colors hover:bg-black/[0.02] focus-within:bg-[#F5F5F7]/85 dark:hover:bg-white/[0.03] dark:focus-within:bg-[#1C1C1E]"
                      >
                        <span
                          aria-hidden="true"
                          className="mt-[9px] h-[4.5px] w-[4.5px] shrink-0 rounded-full bg-[#C7C7CC] transition-colors group-focus-within/kp:bg-[#0071E3] dark:bg-[#48484A] dark:group-focus-within/kp:bg-[#0A84FF]"
                        />
                        <AutoResizeTextarea
                          inputRef={(node) => {
                            bulletRefs.current[`${slide.id}:${kpIdx}`] = node;
                          }}
                          ariaLabel={`第 ${idx + 1} 页要点 ${kpIdx + 1}`}
                          testId={`outline-slide-${idx + 1}-kp-${kpIdx + 1}`}
                          value={kp}
                          onChange={(val) => updateKeyPoint(idx, kpIdx, val)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              insertKeyPointAfter(idx, kpIdx);
                            } else if (e.key === 'Backspace' && kp === '') {
                              e.preventDefault();
                              removeKeyPoint(idx, kpIdx);
                            }
                          }}
                          placeholder="短标题：核心说明（成稿将 100% 忠于此处文案）"
                          className="py-0.5 text-[13.5px] leading-[1.58] text-[#3A3A3C] placeholder:text-[#AEAEB2] dark:text-[#D1D1D6] dark:placeholder:text-[#636366]"
                        />
                        <button
                          type="button"
                          onClick={() => removeKeyPoint(idx, kpIdx)}
                          aria-label="移除该要点"
                          className="mt-1 shrink-0 rounded-full p-0.5 text-[#AEAEB2] opacity-0 transition hover:bg-black/[0.06] hover:text-[#1D1D1F] group-hover/kp:opacity-100 focus:opacity-100 dark:text-[#636366] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
                        >
                          <X className="h-3 w-3" strokeWidth={2} />
                        </button>
                      </div>
                    ))}

                    {bullets.length < 8 && (
                      <button
                        type="button"
                        data-testid={`outline-slide-${idx + 1}-add-kp-btn`}
                        onClick={() => insertKeyPointAfter(idx, bullets.length - 1)}
                        className="mt-1 inline-flex items-center gap-1 rounded-full px-2 py-1 text-[12px] font-medium text-[#86868B] transition-colors hover:bg-black/[0.03] hover:text-[#0071E3] dark:text-[#6E6E73] dark:hover:bg-white/[0.05] dark:hover:text-[#0A84FF]"
                      >
                        <Plus className="h-3 w-3" strokeWidth={2} />
                        <span>添加要点</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            </article>
          );
        })}
      </div>

      {/* Subtle Apple-style WYSIWYG reassurance footer */}
      <p className="mt-9 text-center text-[12px] text-[#86868B] dark:text-[#6E6E73]">
        大纲标题、副标题与要点将原样锁定至成稿幻灯片，进入工作台后每一处文字与页眉页脚仍可自由编辑。
      </p>
    </div>
  );
}
