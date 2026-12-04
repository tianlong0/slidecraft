'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Globe, Loader2, Search, X } from 'lucide-react';
import type { ImageOrientation, WebImageResult } from '@/lib/ai/web-search';

interface WebImageSearchModalProps {
  open: boolean;
  initialQuery?: string;
  initialOrientation?: ImageOrientation;
  title?: string;
  onSelect: (
    dataUrl: string,
    meta: { title: string; host: string; sourceUrl?: string; width?: number; height?: number },
  ) => void;
  onClose: () => void;
}

const ORIENTATION_OPTIONS: Array<{ value: ImageOrientation; label: string }> = [
  { value: 'any', label: '全部比例' },
  { value: 'landscape', label: '横图 16:9' },
  { value: 'square', label: '方图 1:1' },
  { value: 'portrait', label: '竖图 3:4' },
];

const SOURCE_LABELS: Record<WebImageResult['source'], string> = {
  bing: 'Bing',
  baidu: '百度',
  wikimedia: 'Wikimedia',
};

export function WebImageSearchModal({
  open,
  initialQuery = '',
  initialOrientation = 'any',
  title = '联网搜索真实图片',
  onSelect,
  onClose,
}: WebImageSearchModalProps) {
  const [query, setQuery] = useState(initialQuery);
  const [orientation, setOrientation] = useState<ImageOrientation>(initialOrientation);
  const [results, setResults] = useState<WebImageResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [fetchingUrl, setFetchingUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [failedPreviewUrls, setFailedPreviewUrls] = useState<Set<string>>(new Set());
  const searchAbortRef = useRef<AbortController | null>(null);

  const runSearch = useCallback(async (q: string, orient: ImageOrientation) => {
    const trimmed = q.trim();
    if (!trimmed) return;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    setLoading(true);
    setErrorMsg(null);
    setFailedPreviewUrls(new Set());
    try {
      const res = await fetch('/api/search/images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          mode: 'search',
          query: trimmed,
          orientation: orient,
          limit: 15,
        }),
      });
      const data = await res.json();
      if (controller.signal.aborted) return;
      if (!res.ok) throw new Error(data.error || '搜索图片失败');
      setResults(Array.isArray(data.results) ? data.results : []);
      if (!data.results || data.results.length === 0) {
        setErrorMsg('未找到匹配的实景图，请尝试更精简的关键词（如「三星堆 青铜大立人像」）');
      }
    } catch (err) {
      if ((err instanceof DOMException || err instanceof Error) && err.name === 'AbortError') {
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : '联网搜图请求异常');
    } finally {
      if (searchAbortRef.current === controller) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) {
      searchAbortRef.current?.abort();
      return;
    }
    setQuery(initialQuery);
    setOrientation(initialOrientation);
    setErrorMsg(null);
    setFetchingUrl(null);
    if (initialQuery.trim()) {
      void runSearch(initialQuery, initialOrientation);
    } else {
      setResults([]);
    }
    return () => {
      searchAbortRef.current?.abort();
    };
  }, [open, initialQuery, initialOrientation, runSearch]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handlePick = async (item: WebImageResult) => {
    if (fetchingUrl) return;
    setFetchingUrl(item.url);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/search/images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'fetch',
          url: item.url,
          thumbUrl: item.thumbUrl,
          source: item.source,
          maxEdge: orientation === 'landscape' ? 1600 : 1280,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.dataUrl) {
        throw new Error(data.error || '原图下载失败，请换一张重试');
      }
      const resolvedSourceUrl = String(data.sourceUrl || data.usedUrl || item.url);
      let resolvedHost = item.host;
      try {
        resolvedHost = new URL(resolvedSourceUrl).hostname.replace(/^www\./, '') || item.host;
      } catch {
        // Keep item.host fallback
      }
      onSelect(data.dataUrl, {
        title: item.title || query,
        host: resolvedHost,
        sourceUrl: resolvedSourceUrl,
        width: data.width ?? item.width,
        height: data.height ?? item.height,
      });
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '下载图片失败');
    } finally {
      setFetchingUrl(null);
    }
  };

  return (
    <div
      data-testid="web-image-search-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-md dark:bg-black/75"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-[22px] border border-black/[0.08] bg-white shadow-[0_28px_80px_rgba(0,0,0,0.22)] dark:border-white/[0.12] dark:bg-[#141418] dark:shadow-[0_32px_90px_rgba(0,0,0,0.85)]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-black/[0.06] px-5 py-3.5 dark:border-white/[0.08]">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-black/[0.06] bg-[#F5F5F7] text-[#0071E3] dark:border-white/[0.1] dark:bg-[#1F1F25] dark:text-amber-400">
              <Globe className="h-4 w-4" strokeWidth={1.75} />
            </div>
            <div>
              <h2 className="text-[14.5px] font-semibold tracking-[-0.01em] text-[#1D1D1F] dark:text-[#F5F5F7]">
                {title}
              </h2>
              <p className="text-[11px] text-[#6E6E73] dark:text-[#8E8E93]">
                自动过滤常见水印图库，下载并转为本地无外链高清位图，完美兼容 PowerPoint / WPS 导出
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭联网搜图"
            className="rounded-full p-1.5 text-[#6E6E73] transition hover:bg-black/[0.05] hover:text-[#1D1D1F] dark:text-[#8E8E93] dark:hover:bg-white/[0.08] dark:hover:text-white"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Search Bar + Orientation Pills */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(query, orientation);
          }}
          className="space-y-2.5 border-b border-black/[0.06] bg-[#FAFAFC] px-5 py-3.5 dark:border-white/[0.07] dark:bg-[#101014]"
        >
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8E8E93]" />
              <input
                autoFocus
                data-testid="web-image-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="输入真实事物、文物、建筑或产品名称，如：三星堆 青铜大立人像..."
                className="w-full rounded-xl border border-black/[0.1] bg-white py-2 pl-9 pr-3 text-xs text-[#1D1D1F] outline-none transition focus:border-[#0071E3] focus:ring-2 focus:ring-[#0071E3]/15 dark:border-white/[0.1] dark:bg-[#18181E] dark:text-[#F5F5F7] dark:focus:border-white/35"
              />
            </div>
            <button
              type="submit"
              disabled={loading || !query.trim()}
              data-testid="web-image-search-submit"
              className="inline-flex h-[34px] shrink-0 items-center gap-1.5 rounded-xl bg-[#0071E3] px-4 text-xs font-medium text-white transition hover:bg-[#0077ED] disabled:opacity-50 dark:bg-white dark:font-semibold dark:text-[#0A0A0C] dark:hover:bg-[#EBEBF0]"
            >
              {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
              <span>搜索实图</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {ORIENTATION_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  setOrientation(opt.value);
                  if (query.trim()) void runSearch(query, opt.value);
                }}
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                  orientation === opt.value
                    ? 'bg-[#0071E3]/12 text-[#0071E3] dark:bg-white/15 dark:text-white'
                    : 'bg-black/[0.04] text-[#6E6E73] hover:text-[#1D1D1F] dark:bg-white/[0.06] dark:text-[#8E8E93] dark:hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </form>

        {/* Results Grid */}
        <div className="flex-1 overflow-y-auto p-5">
          {errorMsg && (
            <div className="mb-3 rounded-xl border border-rose-500/25 bg-rose-50/90 px-3.5 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
              {errorMsg}
            </div>
          )}

          {loading ? (
            <div className="flex flex-col items-center justify-center py-16 text-xs text-[#6E6E73] dark:text-[#8E8E93]">
              <Loader2 className="mb-2.5 h-6 w-6 animate-spin text-[#0071E3] dark:text-white" />
              <span>正在联网检索真实高清摄影图片...</span>
            </div>
          ) : (() => {
            const visibleResults = results.filter((item) => !failedPreviewUrls.has(item.url));
            if (visibleResults.length === 0) {
              return (
                <div className="flex flex-col items-center justify-center py-16 text-center text-xs text-[#8E8E93]">
                  {results.length > 0
                    ? '候选图片预览均加载失败，请换一个关键词或切换比例重试'
                    : '输入关键词点击「搜索实图」，即可选用真实摄影位图'}
                </div>
              );
            }
            return (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {visibleResults.map((item, idx) => {
                  const isDownloading = fetchingUrl === item.url;
                  // Backend probeReachableWebImages already verified/promoted item.url -> previewing item.url avoids mismatch AND warms the server byte cache!
                  const previewSrc = `/api/search/images?url=${encodeURIComponent(item.url)}&source=${item.source}${
                    item.thumbUrl && item.thumbUrl !== item.url
                      ? `&thumb=${encodeURIComponent(item.thumbUrl)}`
                      : ''
                  }`;
                  return (
                    <button
                      key={item.url}
                      type="button"
                      data-testid={`web-image-result-${idx}`}
                      disabled={Boolean(fetchingUrl)}
                      onClick={() => void handlePick(item)}
                      className="group relative flex flex-col overflow-hidden rounded-xl border border-black/[0.08] bg-[#F8F8FA] text-left transition hover:border-[#0071E3] hover:shadow-md disabled:opacity-60 dark:border-white/[0.09] dark:bg-[#1A1A21] dark:hover:border-amber-400"
                    >
                      <div className="relative aspect-[4/3] w-full overflow-hidden bg-black/5 dark:bg-black/40">
                        <img
                          src={previewSrc}
                          alt={item.title || '搜索结果'}
                          referrerPolicy="no-referrer"
                          loading="lazy"
                          onError={() => {
                            setFailedPreviewUrls((prev) => {
                              const next = new Set(prev);
                              next.add(item.url);
                              return next;
                            });
                          }}
                          className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                        />
                        <span className="absolute left-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-[9.5px] font-medium text-white backdrop-blur-sm">
                          {SOURCE_LABELS[item.source]}
                        </span>
                        {item.width && item.height && (
                          <span className="absolute bottom-1.5 right-1.5 rounded bg-black/60 px-1.5 py-0.5 text-[9.5px] tabular-nums text-white backdrop-blur-sm">
                            {item.width}×{item.height}
                          </span>
                        )}
                        {isDownloading && (
                          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/65 text-[11px] font-medium text-white backdrop-blur-xs">
                            <Loader2 className="mb-1 h-5 w-5 animate-spin" />
                            <span>下载并嵌入...</span>
                          </div>
                        )}
                      </div>
                      <div className="px-2.5 py-2">
                        <div className="truncate text-[11px] font-medium text-[#1D1D1F] dark:text-[#E5E5EA]">
                          {item.title || item.host}
                        </div>
                        <div className="mt-0.5 truncate text-[10px] text-[#8E8E93]">{item.host}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            );
          })()}
        </div>
      </div>
    </div>
  );
}
