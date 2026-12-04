'use client';

import React, { useState } from 'react';
import { ChevronRight, Image as ImageIcon, Loader2, Upload, X } from 'lucide-react';
import type { AiProviderConfig } from '@/lib/ai/config';
import type { DesignSystem, ThemeId } from '@/lib/schema/slide-spec';
import { MANUAL_THEME_LIST } from '@/lib/themes/presets';

interface ThemePickerProps {
  selectedThemeId: ThemeId;
  onSelectTheme: (themeId: ThemeId) => void;
  customStylePrompt: string;
  onCustomStylePromptChange: (val: string) => void;
  brandName: string;
  onBrandNameChange: (val: string) => void;
  brandLogoDataUrl?: string;
  onBrandLogoChange: (dataUrl?: string) => void;
  customDesignSystem?: DesignSystem | null;
  onCustomDesignSystemChange: (ds: DesignSystem | null) => void;
  aiConfig: AiProviderConfig;
  showExtractGraphics?: boolean;
  dualExtractGraphics?: boolean;
  onDualExtractGraphicsChange?: (val: boolean) => void;
  compact?: boolean;
  children?: React.ReactNode;
}

export function ThemePicker({
  selectedThemeId,
  onSelectTheme,
  customStylePrompt,
  onCustomStylePromptChange,
  brandName,
  onBrandNameChange,
  brandLogoDataUrl,
  onBrandLogoChange,
  customDesignSystem,
  onCustomDesignSystemChange,
  aiConfig,
  showExtractGraphics = false,
  dualExtractGraphics = true,
  onDualExtractGraphicsChange,
  children,
}: ThemePickerProps) {
  const [analyzingRef, setAnalyzingRef] = useState(false);
  const [refStatus, setRefStatus] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const readFileAsDataUrl = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const url = await readFileAsDataUrl(file);
    onBrandLogoChange(url);
    e.target.value = '';
  };

  const handleReferenceUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    setAnalyzingRef(true);
    setRefStatus('正在从参考图中提取色板与光影氛围...');
    try {
      const imageDataUrl = await readFileAsDataUrl(file);
      const res = await fetch('/api/ai/analyze-reference', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageDataUrl,
          fallbackThemeId: selectedThemeId,
          aiConfig,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '提取失败');
      onCustomDesignSystemChange(data.designSystem);
      setRefStatus(`已锁定参考图定制风格「${data.designSystem.name}」`);
    } catch (err) {
      setRefStatus(
        err instanceof Error
          ? `${err.message}（若未配视觉 Key，可直接选用色板预设）`
          : '参考图解析失败',
      );
    } finally {
      setAnalyzingRef(false);
    }
  };

  const isAutoSelected = !customDesignSystem && selectedThemeId === 'auto-adaptive';
  const trimmedCustomStyle = customStylePrompt.trim();
  const hasCustomStyle = trimmedCustomStyle.length > 0;
  const brandSummary = [
    brandName.trim() || '无署名',
    brandLogoDataUrl ? '已设 Logo' : null,
    customDesignSystem ? customDesignSystem.name.split(' · ')[0] : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="space-y-3">
      {/* Compact Color Palette Pills + Optional Single-Line Style Input */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11.5px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
            视觉配色
          </span>
          <div className="flex items-center gap-2.5">
            {hasCustomStyle && (
              <span
                data-testid="custom-style-active-badge"
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#0071E3] dark:text-[#64B5FF]"
              >
                <span aria-hidden="true">✦</span>
                <span>已启用自定义画风</span>
              </span>
            )}
            {customDesignSystem && (
              <button
                type="button"
                onClick={() => {
                  onCustomDesignSystemChange(null);
                  setRefStatus(null);
                }}
                className="text-[11.5px] font-medium text-[#0071E3] hover:underline dark:text-[#0A84FF]"
              >
                恢复预设色板
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            data-testid="theme-card-auto-adaptive"
            onClick={() => {
              onCustomDesignSystemChange(null);
              onSelectTheme('auto-adaptive');
            }}
            className={`inline-flex h-[30px] items-center gap-1.5 rounded-full border px-3 text-[12px] transition-all ${
              isAutoSelected
                ? 'border-[#0071E3] bg-[#0071E3]/[0.08] font-medium text-[#0071E3] dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.16] dark:text-[#64B5FF]'
                : 'border-black/[0.08] bg-[#F5F5F7]/80 text-[#1D1D1F] hover:border-black/[0.16] dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:hover:border-white/[0.18]'
            }`}
          >
            <span aria-hidden="true" className="text-[11.5px] leading-none">
              ✨
            </span>
            <span>{hasCustomStyle ? 'AI 随画风配色' : 'AI 随题配色'}</span>
          </button>

          {MANUAL_THEME_LIST.map((theme) => {
            const active = !customDesignSystem && selectedThemeId === theme.themeId;
            const shortTitle = theme.name.split(' · ')[0];
            return (
              <button
                key={theme.themeId}
                type="button"
                data-testid={`theme-card-${theme.themeId}`}
                title={`${theme.name} — ${theme.tagline}`}
                onClick={() => {
                  onCustomDesignSystemChange(null);
                  onSelectTheme(theme.themeId);
                }}
                className={`inline-flex h-[30px] items-center gap-1.5 rounded-full border px-2.5 text-[12px] transition-all ${
                  active
                    ? 'border-[#0071E3] bg-[#0071E3]/[0.08] font-medium text-[#0071E3] dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.16] dark:text-[#64B5FF]'
                    : 'border-black/[0.08] bg-[#F5F5F7]/80 text-[#1D1D1F] hover:border-black/[0.16] dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:hover:border-white/[0.18]'
                }`}
              >
                <span
                  className="h-3 w-3 shrink-0 rounded-full border border-black/15 dark:border-white/20"
                  style={{
                    background: `linear-gradient(135deg, ${theme.palette.bg} 52%, ${theme.palette.accent} 52%)`,
                  }}
                />
                <span>{shortTitle}</span>
              </button>
            );
          })}
        </div>

        <div className="relative flex items-center pt-0.5">
          {hasCustomStyle && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-3 text-[11.5px] leading-none text-[#0071E3] dark:text-[#64B5FF]"
            >
              ✦
            </span>
          )}
          <input
            id="custom-style-prompt-input"
            data-testid="custom-style-input"
            value={customStylePrompt}
            onChange={(e) => onCustomStylePromptChange(e.target.value)}
            placeholder="可选：自定义画风，如水墨国风、极简杂志..."
            className={`h-8 w-full rounded-full border text-[12px] outline-none transition placeholder:text-[#86868B] dark:placeholder:text-[#6E6E73] ${
              hasCustomStyle
                ? 'border-[#0071E3]/65 bg-[#0071E3]/[0.06] pl-7 pr-12 font-medium text-[#0071E3] focus:border-[#0071E3] focus:bg-white focus:text-[#1D1D1F] dark:border-[#0A84FF]/70 dark:bg-[#0A84FF]/[0.14] dark:text-[#64B5FF] dark:focus:border-[#0A84FF] dark:focus:bg-[#1C1C1E] dark:focus:text-[#F5F5F7]'
                : 'border-black/[0.08] bg-[#F5F5F7]/80 px-3.5 pr-11 text-[#1D1D1F] focus:border-[#0071E3] focus:bg-white dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:focus:border-[#0A84FF]'
            }`}
          />
          {hasCustomStyle && (
            <button
              type="button"
              onClick={() => onCustomStylePromptChange('')}
              className="absolute right-3 text-[11px] font-medium text-[#0071E3] hover:underline dark:text-[#64B5FF]"
            >
              清空
            </button>
          )}
        </div>
      </div>

      {children}

      {/* Flat Hairline Disclosure: Brand & Advanced Options */}
      <div className="border-t border-black/[0.06] pt-2.5 dark:border-white/[0.08]">
        <button
          type="button"
          data-testid="advanced-brand-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-2 py-0.5 text-left transition-opacity hover:opacity-80"
        >
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
            <ChevronRight
              className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${
                advancedOpen ? 'rotate-90' : ''
              }`}
            />
            <span>品牌与高级选项</span>
          </span>
          <span className="min-w-0 truncate text-[11.5px] text-[#86868B] dark:text-[#6E6E73]">
            {brandSummary}
          </span>
        </button>

        {advancedOpen && (
          <div className="space-y-3 pt-2.5">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-[11px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                    页脚署名
                  </label>
                  {brandName.trim() && (
                    <button
                      type="button"
                      onClick={() => onBrandNameChange('')}
                      className="text-[11px] text-[#0071E3] hover:underline dark:text-[#0A84FF]"
                    >
                      清空
                    </button>
                  )}
                </div>
                <input
                  value={brandName}
                  onChange={(e) => onBrandNameChange(e.target.value)}
                  placeholder="留空则不显示"
                  className="h-8 w-full rounded-[10px] border border-black/[0.08] bg-[#F5F5F7]/80 px-2.5 text-xs text-[#1D1D1F] outline-none transition focus:border-[#0071E3] focus:bg-white dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:focus:border-[#0A84FF]"
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-[11px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                    品牌 Logo
                  </label>
                  {brandLogoDataUrl && (
                    <button
                      type="button"
                      onClick={() => onBrandLogoChange(undefined)}
                      className="inline-flex items-center gap-0.5 text-[11px] text-rose-500 hover:underline"
                    >
                      <X className="h-3 w-3" />
                      移除
                    </button>
                  )}
                </div>
                <label className="flex h-8 cursor-pointer items-center justify-between gap-1.5 rounded-[10px] border border-dashed border-black/[0.14] bg-[#F5F5F7]/60 px-2.5 text-xs text-[#1D1D1F] transition hover:border-black/[0.26] dark:border-white/[0.16] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]">
                  <span className="flex min-w-0 items-center gap-1.5">
                    {brandLogoDataUrl && (
                      <img
                        src={brandLogoDataUrl}
                        alt=""
                        className="h-3.5 w-3.5 shrink-0 rounded object-contain"
                      />
                    )}
                    <span className="truncate">{brandLogoDataUrl ? '已设 Logo' : '上传图片'}</span>
                  </span>
                  <Upload className="h-3.5 w-3.5 shrink-0 text-[#86868B]" strokeWidth={1.65} />
                  <input type="file" accept="image/*" onChange={handleLogoUpload} className="hidden" />
                </label>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                  参考图提色
                </label>
                <label className="flex h-8 cursor-pointer items-center justify-between gap-1.5 rounded-[10px] border border-dashed border-black/[0.14] bg-[#F5F5F7]/60 px-2.5 text-xs text-[#1D1D1F] transition hover:border-black/[0.26] dark:border-white/[0.16] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]">
                  <span className="truncate">
                    {analyzingRef
                      ? '提取中...'
                      : customDesignSystem
                        ? customDesignSystem.name.split(' · ')[0]
                        : '上传参考图'}
                  </span>
                  {analyzingRef ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#0071E3] dark:text-[#0A84FF]" />
                  ) : (
                    <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[#86868B]" strokeWidth={1.65} />
                  )}
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handleReferenceUpload}
                    className="hidden"
                    disabled={analyzingRef}
                  />
                </label>
              </div>
            </div>

            {showExtractGraphics && onDualExtractGraphicsChange && (
              <div className="flex items-center justify-between gap-3 pt-0.5">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-[12px] font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                    智能主体抠图
                  </span>
                  <span className="truncate text-[11px] text-[#86868B] dark:text-[#6E6E73]">
                    分离前景插画以便自由拖拽
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={dualExtractGraphics}
                  onClick={() => onDualExtractGraphicsChange(!dualExtractGraphics)}
                  className={`relative inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full transition-colors duration-200 ${
                    dualExtractGraphics
                      ? 'bg-[#0071E3] dark:bg-[#0A84FF]'
                      : 'bg-black/[0.16] dark:bg-white/[0.20]'
                  }`}
                >
                  <span
                    className={`inline-block h-[18px] w-[18px] rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.22)] transition-transform duration-200 ${
                      dualExtractGraphics ? 'translate-x-[18px]' : 'translate-x-[2px]'
                    }`}
                  />
                </button>
              </div>
            )}

            {refStatus && (
              <div className="rounded-[10px] bg-[#0071E3]/[0.07] px-3 py-1.5 text-[11.5px] text-[#005BB8] dark:bg-[#0A84FF]/[0.12] dark:text-[#7CC0FF]">
                {refStatus}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
