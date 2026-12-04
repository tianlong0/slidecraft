'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlignCenter,
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignLeft,
  AlignRight,
  AlignStartHorizontal,
  AlignStartVertical,
  ArrowDown,
  ArrowUp,
  Bold,
  CheckCircle2,
  Copy,
  Cpu,
  Eraser,
  Eye,
  EyeOff,
  Globe,
  Group,
  ImagePlus,
  Layers,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Ungroup,
  Unlock,
} from 'lucide-react';
import type { AiProviderConfig } from '@/lib/ai/config';
import type { ImageOrientation } from '@/lib/ai/web-search';
import {
  buildGlassTintMaterialPatch,
  resolveElementAssetSrc,
  resolveGlassTintHex,
} from '@/lib/renderer/slide-html';
import {
  ARCHETYPE_META,
  type DeckAssetLibrary,
  type DesignSystem,
  type FreeformElement,
  type GradientStop,
  type LayoutAudit,
  type MasterChromeMode,
  type ShapeKind,
  type SlideArchetype,
  type SlideChart,
  type SlideItem,
  type SlideSpec,
  type SlideTable,
  type SurfacePreset,
} from '@/lib/schema/slide-spec';

interface SlideInspectorProps {
  slide: SlideSpec;
  designSystem: DesignSystem;
  slideIndex: number;
  totalSlides: number;
  deckTitle?: string;
  assets?: DeckAssetLibrary;
  aiConfig?: AiProviderConfig;
  selectedIds?: string[];
  onSelectedIdsChange?: (ids: string[]) => void;
  showOriginalOverlay?: boolean;
  isReconstructedRef?: boolean;
  onToggleOriginalOverlay?: () => void;
  onOpenAiEditSlide?: () => void;
  onUpdateDesignSystem?: (updater: (prev: DesignSystem) => DesignSystem, coalesce?: boolean) => void;
  onDetachMasterChrome?: () => void;
  onOpenWebImageSearch?: (req: {
    target: 'element' | 'background';
    elementId?: string;
    initialQuery: string;
    orientation: ImageOrientation;
  }) => void;
  focusSection?: { section: 'chart' | 'table'; ts: number } | null;
  onChange: (updated: SlideSpec, coalesce?: boolean) => void;
}

const ARCHETYPE_LIST = Object.entries(ARCHETYPE_META) as Array<
  [SlideArchetype, (typeof ARCHETYPE_META)[SlideArchetype]]
>;

const FONT_OPTIONS = [
  { value: '', label: '继承设计系统默认字体' },
  { value: 'Microsoft YaHei', label: '微软雅黑 (Microsoft YaHei)' },
  { value: 'PingFang SC', label: '苹方 (PingFang SC)' },
  { value: 'Noto Sans SC', label: '思源黑体 (Noto Sans SC)' },
  { value: 'Noto Serif SC', label: '思源宋体 (Noto Serif SC)' },
  { value: 'SimSun', label: '宋体 (SimSun)' },
  { value: 'SF Pro Display', label: 'SF Pro Display' },
  { value: 'Inter', label: 'Inter' },
  { value: 'Georgia', label: 'Georgia Editorial' },
];

const KIND_LABELS: Record<FreeformElement['kind'], string> = {
  shape: '矢量形状',
  text: '文本框',
  image: '图片 / 素材',
  line: '线条',
  connector: '连接箭头',
  chart: '原生图表',
  table: '原生表格',
};

function ChartNumericInput({
  value,
  testId,
  className,
  onCommit,
}: {
  value: number;
  testId: string;
  className: string;
  onCommit: (nextVal: number) => void;
}) {
  const safeVal = Number.isFinite(value) ? value : 0;
  const [draft, setDraft] = useState<string>(String(safeVal));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setDraft(String(safeVal));
    }
  }, [safeVal, focused]);

  return (
    <input
      type="text"
      inputMode="decimal"
      data-testid={testId}
      value={focused ? draft : String(safeVal)}
      onFocus={() => {
        setFocused(true);
        setDraft(String(safeVal));
      }}
      onChange={(e) => {
        const raw = e.target.value;
        if (!/^-?\d*\.?\d*$/.test(raw)) return;
        setDraft(raw);
        if (raw !== '' && raw !== '-' && raw !== '.' && raw !== '-.') {
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) {
            onCommit(parsed);
          }
        }
      }}
      onBlur={() => {
        setFocused(false);
        const trimmed = draft.trim();
        if (trimmed === '' || trimmed === '-' || trimmed === '.' || trimmed === '-.') {
          if (trimmed === '' && safeVal !== 0) {
            onCommit(0);
          }
          setDraft(String(trimmed === '' ? 0 : safeVal));
        } else {
          const parsed = Number(trimmed);
          if (Number.isFinite(parsed)) {
            onCommit(parsed);
            setDraft(String(parsed));
          } else {
            setDraft(String(safeVal));
          }
        }
      }}
      className={className}
    />
  );
}

export function SlideInspector({
  slide,
  designSystem,
  slideIndex,
  totalSlides,
  deckTitle,
  assets,
  aiConfig,
  selectedIds = [],
  onSelectedIdsChange,
  showOriginalOverlay = false,
  isReconstructedRef = false,
  onToggleOriginalOverlay,
  onOpenAiEditSlide,
  onUpdateDesignSystem,
  onDetachMasterChrome,
  onOpenWebImageSearch,
  focusSection = null,
  onChange,
}: SlideInspectorProps) {
  const isFreeform = slide.archetype === 'freeform-canvas';
  const [activeTab, setActiveTab] = useState<'properties' | 'layers'>('properties');
  const chartSectionRef = useRef<HTMLDivElement>(null);
  const tableSectionRef = useRef<HTMLDivElement>(null);
  const [auditing, setAuditing] = useState(false);
  const [auditResult, setAuditResult] = useState<LayoutAudit | null>(null);
  const [visualPrompt, setVisualPrompt] = useState(slide.visual?.prompt || slide.title || '');
  const [genVisualLoading, setGenVisualLoading] = useState(false);
  const [visualMsg, setVisualMsg] = useState<string | null>(null);
  const [removingBg, setRemovingBg] = useState(false);
  const [removeBgMsg, setRemoveBgMsg] = useState<string | null>(null);
  const [dragLayerId, setDragLayerId] = useState<string | null>(null);
  const [gradStopsOpen, setGradStopsOpen] = useState(false);

  useEffect(() => {
    setVisualPrompt(slide.visual?.prompt || slide.title || '');
    setAuditResult(null);
    setRemoveBgMsg(null);
    if (!isFreeform && activeTab === 'layers') {
      setActiveTab('properties');
    }
  }, [slide.id, isFreeform, activeTab, slide.title, slide.visual?.prompt]);

  useEffect(() => {
    if (!focusSection) return;
    setActiveTab('properties');
    const targetRef = focusSection.section === 'chart' ? chartSectionRef : tableSectionRef;
    const timer = setTimeout(() => {
      targetRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
    return () => clearTimeout(timer);
  }, [focusSection]);

  const ff = slide.freeform;
  const freeformElements = useMemo(() => ff?.elements || [], [ff?.elements]);
  const sortedTopToBottom = useMemo(
    () =>
      [...freeformElements].sort((a, b) => (b.zIndex ?? 1) - (a.zIndex ?? 1)),
    [freeformElements],
  );
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedElements = useMemo(
    () => freeformElements.filter((el) => selectedSet.has(el.id)),
    [freeformElements, selectedSet],
  );
  const singleEl = selectedElements.length === 1 ? selectedElements[0] : null;

  const sectionCardCls =
    'space-y-3 rounded-xl border border-black/[0.08] bg-[#F8F8FA] p-3.5 dark:border-white/[0.08] dark:bg-[#141824]';
  const inputCls =
    'w-full rounded-lg border border-black/[0.1] bg-white px-2.5 py-1.5 text-xs text-[#1D1D1F] outline-none transition focus:border-[#0071E3] dark:border-white/[0.1] dark:bg-[#0B0E16] dark:text-[#F5F5F7] dark:focus:border-amber-400';
  const labelCls = 'mb-1 block text-[11px] font-medium text-[#6E6E73] dark:text-[#9CA3AF]';
  const subtleBtnCls =
    'inline-flex items-center justify-center gap-1 rounded-lg border border-black/[0.1] bg-white px-2.5 py-1.5 text-[11px] font-medium text-[#1D1D1F] transition hover:bg-[#F2F2F5] dark:border-white/[0.12] dark:bg-[#1C2130] dark:text-[#E5E7EB] dark:hover:bg-[#262C3D]';

  const updateFreeformElements = (nextEls: FreeformElement[], coalesce = false) => {
    if (!ff) return;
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

  const updateFreeformElement = (
    id: string,
    patch: Partial<FreeformElement>,
    coalesce = false,
  ) => {
    updateFreeformElements(
      freeformElements.map((el) => (el.id === id ? { ...el, ...patch } : el)),
      coalesce,
    );
  };

  const handleGroupSelected = () => {
    const unlocked = selectedElements.filter((e) => !e.locked);
    if (unlocked.length < 2) return;
    const gid = `grp_${Date.now().toString(36)}`;
    const ids = new Set(unlocked.map((e) => e.id));
    updateFreeformElements(
      freeformElements.map((e) => (ids.has(e.id) ? { ...e, groupId: gid } : e)),
      false,
    );
  };

  const handleUngroupSelected = () => {
    updateFreeformElements(
      freeformElements.map((e) =>
        selectedSet.has(e.id) ? { ...e, groupId: undefined } : e,
      ),
      false,
    );
  };

  const handleAlignSelected = (
    mode: 'left' | 'centerX' | 'right' | 'top' | 'centerY' | 'bottom',
  ) => {
    const targets = selectedElements.filter((e) => !e.locked);
    if (targets.length < 2) return;
    const minX = Math.min(...targets.map((e) => e.x));
    const maxX = Math.max(...targets.map((e) => e.x + e.w));
    const midX = (minX + maxX) / 2;
    const minY = Math.min(...targets.map((e) => e.y));
    const maxY = Math.max(...targets.map((e) => e.y + e.h));
    const midY = (minY + maxY) / 2;
    const idSet = new Set(targets.map((e) => e.id));

    updateFreeformElements(
      freeformElements.map((e) => {
        if (!idSet.has(e.id)) return e;
        if (mode === 'left') return { ...e, x: Math.round(minX) };
        if (mode === 'centerX') return { ...e, x: Math.round(midX - e.w / 2) };
        if (mode === 'right') return { ...e, x: Math.round(maxX - e.w) };
        if (mode === 'top') return { ...e, y: Math.round(minY) };
        if (mode === 'centerY') return { ...e, y: Math.round(midY - e.h / 2) };
        return { ...e, y: Math.round(maxY - e.h) };
      }),
      false,
    );
  };

  const handleReorderLayer = (sourceId: string, targetId: string) => {
    if (sourceId === targetId) return;
    const list = [...sortedTopToBottom];
    const fromIdx = list.findIndex((e) => e.id === sourceId);
    const toIdx = list.findIndex((e) => e.id === targetId);
    if (fromIdx === -1 || toIdx === -1) return;
    const [moved] = list.splice(fromIdx, 1);
    list.splice(toIdx, 0, moved);
    const total = list.length;
    const nextZById = new Map(list.map((el, i) => [el.id, total - i]));
    updateFreeformElements(
      freeformElements.map((el) => ({
        ...el,
        zIndex: nextZById.get(el.id) ?? el.zIndex ?? 1,
      })),
      false,
    );
  };

  const handleStepLayer = (id: string, dir: 'up' | 'down') => {
    const idx = sortedTopToBottom.findIndex((e) => e.id === id);
    if (idx === -1) return;
    const targetIdx = dir === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= sortedTopToBottom.length) return;
    handleReorderLayer(id, sortedTopToBottom[targetIdx].id);
  };

  const handleReplaceElementImage = (elId: string, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    const reader = new FileReader();
    reader.onload = () => {
      updateFreeformElement(
        elId,
        {
          src: String(reader.result || ''),
          imageSource: 'upload',
          sourceUrl: undefined,
          sourceHost: undefined,
          sourceTitle: undefined,
          assetRef: undefined,
          svgMarkup: undefined,
        },
        false,
      );
    };
    reader.readAsDataURL(file);
  };

  const handleRemoveBg = async (el: FreeformElement) => {
    const resolved = resolveElementAssetSrc(el, assets);
    if (!resolved.src) return;
    setRemovingBg(true);
    setRemoveBgMsg(null);
    try {
      const res = await fetch('/api/ai/remove-bg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: resolved.src }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '透明抠图失败');
      if (data.dataUrl) {
        updateFreeformElement(
          el.id,
          {
            src: data.dataUrl,
            assetRef: undefined,
            svgMarkup: undefined,
            transparentAsset: true,
          },
          false,
        );
        setRemoveBgMsg(
          data.fixedViaFallback
            ? data.detectedCheckerboard
              ? '已消除假透明棋盘格并生成真 RGBA 透明图'
              : '已自动去除纯色底色为透明通道 PNG'
            : '当前素材已具备真透明通道',
        );
      }
    } catch (err) {
      setRemoveBgMsg(err instanceof Error ? err.message : '透明抠图失败');
    } finally {
      setRemovingBg(false);
    }
  };

  const handleArchetypeChange = (nextArch: SlideArchetype) => {
    const patch: Partial<SlideSpec> = { archetype: nextArch };
    if (nextArch === 'data-chart' && !slide.chart) {
      patch.chart = {
        type: 'bar',
        title: `${slide.title}核心趋势`,
        labels: ['Q1', 'Q2', 'Q3', 'Q4'],
        series: [{ name: '核心指标', values: [35, 58, 86, 124] }],
        unit: '',
      };
    }
    if (nextArch === 'comparison-matrix' && !slide.table) {
      patch.table = {
        headers: ['评估维度', '传统方式', '推荐方案'],
        rows: [
          ['执行效率', '手工推进较慢', '自动化提效 3x+'],
          ['数据准确性', '容易出现错漏', '全流程系统校验'],
          ['复用维护成本', '一次性消耗品', '可沉淀为标准资产'],
        ],
        highlightCol: 2,
      };
    }
    onChange({ ...slide, ...patch }, false);
  };

  const updateItem = (idx: number, patch: Partial<SlideItem>) => {
    const items = [...(slide.items || [])];
    items[idx] = { ...items[idx], ...patch };
    onChange({ ...slide, items }, false);
  };

  const addItem = () => {
    const items = [...(slide.items || [])];
    items.push({
      tag: `ITEM 0${items.length + 1}`,
      title: '新增亮点标题',
      description: '补充精炼的业务说明与核心价值',
    });
    onChange({ ...slide, items }, false);
  };

  const removeItem = (idx: number) => {
    const items = (slide.items || []).filter((_, i) => i !== idx);
    onChange({ ...slide, items }, false);
  };

  const updateChart = (patch: Partial<SlideChart>) => {
    if (!slide.chart) return;
    onChange({ ...slide, chart: { ...slide.chart, ...patch } }, false);
  };

  const updateTable = (patch: Partial<SlideTable>) => {
    if (!slide.table) return;
    onChange({ ...slide, table: { ...slide.table, ...patch } }, false);
  };

  const handleUploadSlideImage = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      if (slide.archetype === 'freeform-canvas' && slide.freeform) {
        onChange(
          {
            ...slide,
            freeform: {
              ...slide.freeform,
              backgroundDataUrl: dataUrl,
              backgroundSource: 'upload',
              backgroundSourceUrl: undefined,
              backgroundSourceHost: undefined,
            },
          },
          false,
        );
      } else {
        onChange(
          {
            ...slide,
            visual: {
              ...slide.visual,
              mode:
                slide.archetype === 'split-editorial' ||
                slide.archetype === 'magazine-asymmetric' ||
                slide.archetype === 'section-divider'
                  ? 'bespoke-illustration'
                  : 'custom-bg',
              imageDataUrl: dataUrl,
            },
          },
          false,
        );
      }
    };
    reader.readAsDataURL(file);
  };

  const handleRegenerateVisual = async () => {
    setGenVisualLoading(true);
    setVisualMsg(null);
    try {
      const effectiveArch =
        slide.archetype === 'freeform-canvas' && slide.sourceArchetype
          ? slide.sourceArchetype
          : slide.archetype;
      const isIllust =
        slide.archetype !== 'freeform-canvas' &&
        (effectiveArch === 'split-editorial' ||
          effectiveArch === 'magazine-asymmetric' ||
          effectiveArch === 'section-divider');
      const kind = isIllust
        ? 'editorial-illustration'
        : effectiveArch === 'hero-cover' ||
            effectiveArch === 'fullbleed-visual' ||
            effectiveArch === 'closing-cta'
          ? 'cover-bg'
          : 'content-bg';

      const styleReferenceDataUrls = [
        designSystem.masterStyleAnchorUrl,
        designSystem.masterContentAnchorUrl,
      ].filter((u): u is string => Boolean(u));

      const res = await fetch('/api/ai/generate-visual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: visualPrompt || slide.title,
          kind,
          designSystem,
          variantIndex: Math.floor(Math.random() * 6),
          styleReferenceDataUrl: designSystem.masterStyleAnchorUrl,
          styleReferenceDataUrls,
          aiConfig,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '生图失败');

      if (slide.archetype === 'freeform-canvas' && slide.freeform) {
        onChange(
          {
            ...slide,
            freeform: {
              ...slide.freeform,
              backgroundDataUrl: data.imageDataUrl,
              backgroundSource: data.source === 'ai' ? 'ai' : 'svg',
              backgroundSourceUrl: undefined,
              backgroundSourceHost: undefined,
            },
          },
          false,
        );
      } else {
        onChange(
          {
            ...slide,
            visual: {
              ...slide.visual,
              mode: isIllust ? 'bespoke-illustration' : 'custom-bg',
              prompt: visualPrompt,
              imageDataUrl: data.imageDataUrl,
            },
          },
          false,
        );
      }
      setVisualMsg(
        data.source === 'ai'
          ? '已调用外部生图模型更新本页无字视觉'
          : '已生成全新工作室级无字矢量视觉',
      );
    } catch (err) {
      setVisualMsg(err instanceof Error ? err.message : '更换视觉失败');
    } finally {
      setGenVisualLoading(false);
    }
  };

  const runChromiumAudit = async () => {
    setAuditing(true);
    setAuditResult(null);
    try {
      const res = await fetch('/api/render/slide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slide,
          designSystem,
          slideIndex,
          totalSlides,
          deckTitle,
          assets,
          runAudit: true,
        }),
      });
      const data = await res.json();
      if (data.audit) {
        setAuditResult(data.audit);
      }
    } finally {
      setAuditing(false);
    }
  };

  const renderShapeEditor = (el: FreeformElement) => {
    const isGlass = el.surfacePreset === 'glass-specular';
    const resolvedGlassTint = resolveGlassTintHex(el, designSystem);
    const stops =
      el.fill?.type === 'linear' && el.fill.stops.length >= 2
        ? el.fill.stops
        : el.gradientStops || [];
    const currentGradAngle =
      el.fill?.type === 'linear' ? (el.fill.angleDeg ?? el.gradientAngle ?? 135) : (el.gradientAngle ?? 135);
    const applyGradientPatch = (
      nextStops: GradientStop[],
      nextAngle: number,
      coalesce = false,
    ) => {
      updateFreeformElement(
        el.id,
        {
          gradientStops: nextStops,
          gradientAngle: nextAngle,
          fill: {
            type: 'linear',
            angleDeg: nextAngle,
            stops: nextStops,
          },
        },
        coalesce,
      );
    };

    return (
      <div className={sectionCardCls}>
        <div className="text-[11.5px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
          形状与材质外观
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className={labelCls}>几何形状</label>
            <select
              data-testid="prop-shape-kind"
              value={el.shapeKind || ((el.radiusPx ?? 0) > 0 ? 'roundRect' : 'rect')}
              onChange={(e) =>
                updateFreeformElement(el.id, { shapeKind: e.target.value as ShapeKind }, false)
              }
              className={inputCls}
            >
              <option value="roundRect">圆角卡片</option>
              <option value="rect">直角矩形</option>
              <option value="pill">胶囊标签</option>
              <option value="ellipse">椭圆 / 圆形</option>
              <option value="chevron">流程箭头框</option>
              <option value="diamond">菱形节点</option>
              <option value="triangle">三角形</option>
              <option value="parallelogram">平行四边形</option>
              <option value="trapezoid">梯形</option>
              <option value="hexagon">六边形</option>
              <option value="star4">四角星标</option>
              <option value="star5">五角星标</option>
              <option value="donut">环形</option>
              <option value="arc">弧线</option>
              <option value="snip2SameRect">斜切角卡片</option>
              <option value="rightArrow">右指箭头</option>
              <option value="calloutRoundRect">圆角气泡框</option>
              {el.svgPath && <option value="svgPath">自定义路径</option>}
            </select>
          </div>
          <div>
            <label className={labelCls}>表面材质</label>
            <select
              data-testid="prop-surface-preset"
              value={el.surfacePreset || 'flat'}
              onChange={(e) => {
                const preset = e.target.value as SurfacePreset;
                const wasGlass = el.surfacePreset === 'glass-specular';
                if (preset === 'glass-specular') {
                  updateFreeformElement(
                    el.id,
                    {
                      surfacePreset: 'glass-specular',
                      shapeKind: !el.shapeKind || el.shapeKind === 'rect' ? 'roundRect' : el.shapeKind,
                      borderHex: undefined,
                      borderWidthPx: el.borderWidthPx ?? 1.5,
                      gradientFrom: undefined,
                      gradientTo: undefined,
                      gradientAngle: undefined,
                      gradientStops: undefined,
                      borderGradientAngle: undefined,
                      borderGradientStops: undefined,
                      specularHighlight: true,
                      bottomGlowHex: el.bottomGlowHex || designSystem.palette.accent,
                      bottomGlowAlpha: el.bottomGlowAlpha ?? (designSystem.isDark ? 0.54 : 0.34),
                      radiusPx: el.radiusPx && el.radiusPx >= 8 ? el.radiusPx : 16,
                    },
                    false,
                  );
                } else if (preset === 'elevated-card') {
                  updateFreeformElement(
                    el.id,
                    {
                      surfacePreset: 'elevated-card',
                      ...(wasGlass ? { gradientStops: undefined, shadow: undefined } : {}),
                      specularHighlight: false,
                      borderGradientAngle: undefined,
                      borderGradientStops: undefined,
                      bottomGlowHex: undefined,
                      bottomGlowAlpha: undefined,
                    },
                    false,
                  );
                } else {
                  updateFreeformElement(
                    el.id,
                    {
                      surfacePreset: 'flat',
                      ...(wasGlass ? { gradientStops: undefined } : {}),
                      specularHighlight: false,
                      borderGradientAngle: undefined,
                      borderGradientStops: undefined,
                      bottomGlowHex: undefined,
                      bottomGlowAlpha: undefined,
                      shadow: undefined,
                    },
                    false,
                  );
                }
              }}
              className={inputCls}
            >
              <option value="flat">标准填充</option>
              <option value="glass-specular">琉璃玻璃卡</option>
              <option value="elevated-card">柔光浮雕卡</option>
            </select>
          </div>
        </div>

        {/* Radius Slider */}
        {el.shapeKind !== 'pill' && el.shapeKind !== 'ellipse' && el.shapeKind !== 'rect' && (
          <div>
            <div className="mb-1 flex justify-between text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">
              <span>圆角半径</span>
              <span className="tabular-nums">{Math.round(el.radiusPx ?? 0)} px</span>
            </div>
            <input
              type="range"
              min={0}
              max={64}
              step={2}
              value={el.radiusPx ?? 0}
              onChange={(e) =>
                updateFreeformElement(el.id, { radiusPx: Number(e.target.value) }, true)
              }
              className="w-full accent-[#0071E3] dark:accent-amber-400"
            />
          </div>
        )}

        {/* Glass Specular Controls */}
        {isGlass ? (
          <div className="space-y-2.5 rounded-lg border border-black/[0.06] bg-white p-2.5 dark:border-white/[0.08] dark:bg-[#0D1018]">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[#1D1D1F] dark:text-[#E5E7EB]">
                琉璃主色调 (一键重染)
              </span>
              <input
                type="color"
                data-testid="prop-glass-tint"
                value={resolvedGlassTint.toLowerCase()}
                onChange={(e) =>
                  updateFreeformElement(
                    el.id,
                    buildGlassTintMaterialPatch(e.target.value, designSystem),
                    false,
                  )
                }
                className="h-6 w-8 cursor-pointer rounded border border-black/15 bg-transparent p-0 dark:border-white/20"
              />
            </div>

            <div className="flex items-center justify-between">
              <span className="text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">45° 斜向高光带</span>
              <input
                type="checkbox"
                checked={el.specularHighlight !== false}
                onChange={(e) =>
                  updateFreeformElement(el.id, { specularHighlight: e.target.checked }, false)
                }
                className="h-3.5 w-3.5 accent-[#0071E3] dark:accent-amber-400"
              />
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">
                <span>底边柔光微光强度</span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="color"
                    value={(el.bottomGlowHex || resolvedGlassTint).toLowerCase()}
                    onChange={(e) =>
                      updateFreeformElement(el.id, { bottomGlowHex: e.target.value }, false)
                    }
                    className="h-4 w-5 cursor-pointer rounded border border-black/15 bg-transparent p-0"
                  />
                  <span className="tabular-nums">
                    {Math.round((el.bottomGlowAlpha ?? 0.5) * 100)}%
                  </span>
                </div>
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={el.bottomGlowAlpha ?? (designSystem.isDark ? 0.54 : 0.34)}
                onChange={(e) =>
                  updateFreeformElement(el.id, { bottomGlowAlpha: Number(e.target.value) }, true)
                }
                className="w-full accent-[#0071E3] dark:accent-amber-400"
              />
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">纯色填充</span>
              <div className="flex items-center gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1 text-[10.5px] text-[#6E6E73] dark:text-[#9CA3AF]">
                  <input
                    type="checkbox"
                    data-testid="prop-shape-hollow"
                    checked={el.fill?.type === 'none'}
                    onChange={(e) =>
                      updateFreeformElement(
                        el.id,
                        e.target.checked
                          ? {
                              fill: { type: 'none' },
                              borderHex: el.borderHex || designSystem.palette.accent,
                              borderWidthPx: el.borderWidthPx && el.borderWidthPx > 0 ? el.borderWidthPx : 1.5,
                            }
                          : { fill: undefined },
                        false,
                      )
                    }
                    className="h-3 w-3 accent-[#0071E3] dark:accent-amber-400"
                  />
                  <span>空心无填充</span>
                </label>
                <input
                  type="color"
                  value={(el.fillHex || designSystem.palette.surface).toLowerCase()}
                  onChange={(e) =>
                    updateFreeformElement(
                      el.id,
                      {
                        fill: undefined,
                        fillHex: e.target.value,
                        gradientFrom: undefined,
                        gradientTo: undefined,
                        gradientStops: undefined,
                      },
                      false,
                    )
                  }
                  className="h-6 w-8 cursor-pointer rounded border border-black/15 bg-transparent p-0"
                />
                <button
                  type="button"
                  onClick={() => setGradStopsOpen((v) => !v)}
                  className="text-[11px] font-medium text-[#0071E3] hover:underline dark:text-amber-400"
                >
                  {gradStopsOpen ? '收起多段渐变' : '多段渐变'}
                </button>
              </div>
            </div>

            {gradStopsOpen && (
              <div className="space-y-1.5 rounded-lg border border-black/[0.06] bg-white p-2 dark:border-white/[0.08] dark:bg-[#0D1018]">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">角度 (°)</span>
                  <input
                    type="number"
                    min={0}
                    max={360}
                    value={currentGradAngle}
                    onChange={(e) => {
                      const nextAngle = Number(e.target.value) || 0;
                      const baseStops =
                        stops.length >= 2
                          ? stops
                          : [
                              {
                                pos: 0,
                                colorHex: el.gradientFrom || el.fillHex || designSystem.palette.gradientFrom,
                                alpha: 1,
                              },
                              {
                                pos: 100,
                                colorHex: el.gradientTo || designSystem.palette.gradientTo,
                                alpha: 1,
                              },
                            ];
                      applyGradientPatch(baseStops, nextAngle, false);
                    }}
                    className="w-16 rounded border border-black/10 bg-white px-1.5 py-0.5 text-right text-[11px] dark:border-white/10 dark:bg-[#141824]"
                  />
                </div>
                {(stops.length >= 2
                  ? stops
                  : [
                      {
                        pos: 0,
                        colorHex: el.gradientFrom || el.fillHex || designSystem.palette.gradientFrom,
                        alpha: 1,
                      },
                      {
                        pos: 100,
                        colorHex: el.gradientTo || designSystem.palette.gradientTo,
                        alpha: 1,
                      },
                    ]
                ).map((st, idx, arr) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <input
                      type="color"
                      value={st.colorHex}
                      onChange={(e) => {
                        const nextStops: GradientStop[] = arr.map((item, i) =>
                          i === idx ? { ...item, colorHex: e.target.value } : item,
                        );
                        applyGradientPatch(nextStops, currentGradAngle, false);
                      }}
                      className="h-5 w-6 cursor-pointer rounded border border-black/15 p-0"
                    />
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={st.pos}
                      onChange={(e) => {
                        const nextStops = arr.map((item, i) =>
                          i === idx ? { ...item, pos: Number(e.target.value) || 0 } : item,
                        );
                        applyGradientPatch(nextStops, currentGradAngle, false);
                      }}
                      className="w-12 rounded border border-black/10 bg-white px-1 py-0.5 text-[11px] dark:border-white/10 dark:bg-[#141824]"
                    />
                    <span className="text-[10px] text-[#6E6E73]">%</span>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={st.alpha ?? 1}
                      onChange={(e) => {
                        const nextStops = arr.map((item, i) =>
                          i === idx ? { ...item, alpha: Number(e.target.value) } : item,
                        );
                        applyGradientPatch(nextStops, currentGradAngle, true);
                      }}
                      className="flex-1 accent-[#0071E3] dark:accent-amber-400"
                    />
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    const baseStops =
                      stops.length >= 2
                        ? stops
                        : [
                            { pos: 0, colorHex: el.fillHex || designSystem.palette.accent, alpha: 1 },
                            { pos: 100, colorHex: designSystem.palette.surfaceAlt, alpha: 1 },
                          ];
                    applyGradientPatch(
                      [
                        ...baseStops.slice(0, -1),
                        { pos: 50, colorHex: designSystem.palette.accentAlt, alpha: 0.8 },
                        baseStops[baseStops.length - 1],
                      ],
                      currentGradAngle,
                      false,
                    );
                  }}
                  className="text-[11px] text-[#0071E3] hover:underline dark:text-amber-400"
                >
                  + 添加渐变停点
                </button>
              </div>
            )}
          </div>
        )}

        {/* Border + Shadow */}
        <div className="grid grid-cols-2 gap-2 pt-1">
          <div>
            <label className={labelCls}>描边颜色 & 线宽</label>
            <div className="flex items-center gap-1.5">
              <input
                type="color"
                value={(el.borderHex || designSystem.palette.border).toLowerCase()}
                onChange={(e) =>
                  updateFreeformElement(
                    el.id,
                    {
                      borderHex: e.target.value,
                      borderWidthPx: el.borderWidthPx ?? 1.5,
                      borderGradientStops: undefined,
                    },
                    false,
                  )
                }
                className="h-6 w-7 cursor-pointer rounded border border-black/15 p-0"
              />
              <input
                type="number"
                min={0}
                max={12}
                step={0.5}
                value={el.borderWidthPx ?? 0}
                onChange={(e) =>
                  updateFreeformElement(
                    el.id,
                    { borderWidthPx: Math.max(0, Number(e.target.value) || 0) },
                    false,
                  )
                }
                className={inputCls}
              />
            </div>
          </div>
          <div>
            <label className={labelCls}>柔化阴影</label>
            <button
              type="button"
              onClick={() =>
                updateFreeformElement(
                  el.id,
                  {
                    shadow: el.shadow
                      ? undefined
                      : { colorHex: '#000000', alpha: 0.28, blurPx: 20, offsetX: 0, offsetY: 8 },
                  },
                  false,
                )
              }
              className={`w-full ${subtleBtnCls}`}
            >
              {el.shadow ? '已开启 (点击关闭)' : '开启柔化阴影'}
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderTextEditor = (el: FreeformElement) => {
    const plainValue =
      el.paragraphs && el.paragraphs.length > 0
        ? el.paragraphs.map((p) => p.runs.map((r) => r.text).join('')).join('\n')
        : el.text || '';

    const updateRichTextStyle = (
      patch: Partial<FreeformElement>,
      coalesce = false,
    ) => {
      if (!el.paragraphs || el.paragraphs.length === 0) {
        updateFreeformElement(el.id, patch, coalesce);
        return;
      }
      const prevFs = el.fontSizePx ?? 18;
      const fsScale =
        typeof patch.fontSizePx === 'number' && prevFs > 0 ? patch.fontSizePx / prevFs : null;
      const syncedParagraphs = el.paragraphs.map((p) => ({
        ...p,
        ...(patch.align !== undefined ? { align: patch.align } : {}),
        ...(patch.lineHeightRatio !== undefined ? { lineHeightRatio: patch.lineHeightRatio } : {}),
        runs: p.runs.map((r) => ({
          ...r,
          ...(patch.fontFamily !== undefined ? { fontFamily: patch.fontFamily } : {}),
          ...(fsScale !== null
            ? { fontSizePx: Math.max(8, Math.min(136, Math.round((r.fontSizePx ?? prevFs) * fsScale))) }
            : {}),
          ...(patch.colorHex !== undefined ? { colorHex: patch.colorHex, gradient: undefined } : {}),
          ...(patch.fontWeight !== undefined ? { fontWeight: patch.fontWeight } : {}),
          ...(patch.bold !== undefined ? { bold: patch.bold } : {}),
          ...(patch.italic !== undefined ? { italic: patch.italic } : {}),
          ...(patch.underline !== undefined ? { underline: patch.underline } : {}),
          ...(patch.letterSpacingPx !== undefined ? { letterSpacingPx: patch.letterSpacingPx } : {}),
        })),
      }));
      updateFreeformElement(
        el.id,
        {
          ...patch,
          ...(patch.colorHex !== undefined ? { textGradient: undefined } : {}),
          paragraphs: syncedParagraphs,
        },
        coalesce,
      );
    };

    return (
    <div className={sectionCardCls}>
      <div className="text-[11.5px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
        文本排版样式
      </div>

      <div>
        <label className={labelCls}>文本内容</label>
        <textarea
          rows={3}
          value={plainValue}
          onChange={(e) =>
            updateFreeformElement(el.id, { text: e.target.value, paragraphs: undefined }, true)
          }
          className={inputCls}
        />
      </div>

      <div>
        <label className={labelCls}>字体</label>
        <select
          value={el.fontFamily || ''}
          onChange={(e) =>
            updateRichTextStyle({ fontFamily: e.target.value || undefined }, false)
          }
          className={inputCls}
        >
          {FONT_OPTIONS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
          {el.fontFamily && !FONT_OPTIONS.some((f) => f.value === el.fontFamily) && (
            <option value={el.fontFamily}>{el.fontFamily}</option>
          )}
        </select>
      </div>

      <div className="grid grid-cols-3 gap-2">
        <div>
          <label className={labelCls}>字号 (px)</label>
          <input
            type="number"
            min={10}
            max={136}
            value={Math.round(el.fontSizePx ?? 18)}
            onChange={(e) =>
              updateRichTextStyle(
                { fontSizePx: Math.max(10, Math.min(136, Number(e.target.value) || 18)) },
                false,
              )
            }
            className={inputCls}
          />
        </div>
        <div>
          <label className={labelCls}>字色</label>
          <input
            type="color"
            value={(el.colorHex || designSystem.palette.textPrimary).toLowerCase()}
            onChange={(e) => updateRichTextStyle({ colorHex: e.target.value }, false)}
            className="h-[30px] w-full cursor-pointer rounded-lg border border-black/15 bg-white p-0.5 dark:border-white/15 dark:bg-[#0B0E16]"
          />
        </div>
        <div>
          <label className={labelCls}>字重</label>
          <select
            data-testid="prop-text-weight"
            value={el.fontWeight ?? (el.bold ? 700 : 400)}
            onChange={(e) => {
              const fw = Number(e.target.value);
              updateRichTextStyle({ fontWeight: fw, bold: fw >= 600 }, false);
            }}
            className={inputCls}
          >
            <option value={300}>细体 300</option>
            <option value={400}>常规 400</option>
            <option value={500}>中等 500</option>
            <option value={600}>半粗 600</option>
            <option value={700}>粗体 700</option>
            <option value={800}>特粗 800</option>
            <option value={900}>极粗 900</option>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className={labelCls}>样式修饰</label>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                const nextBold = !el.bold;
                updateRichTextStyle(
                  { bold: nextBold, fontWeight: nextBold ? 700 : 400 },
                  false,
                );
              }}
              className={`flex-1 rounded-lg border p-1.5 ${
                el.bold || (el.fontWeight ?? 400) >= 600
                  ? 'border-[#0071E3] bg-[#0071E3]/10 text-[#0071E3] dark:border-amber-400 dark:bg-amber-500/20 dark:text-amber-300'
                  : 'border-black/10 bg-white text-[#6E6E73] dark:border-white/10 dark:bg-[#0B0E16]'
              }`}
              title="加粗"
            >
              <Bold className="mx-auto h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="prop-text-italic"
              onClick={() => updateRichTextStyle({ italic: !el.italic }, false)}
              className={`flex-1 rounded-lg border px-1.5 py-1 text-[11px] font-semibold italic ${
                el.italic
                  ? 'border-[#0071E3] bg-[#0071E3]/10 text-[#0071E3] dark:border-amber-400 dark:bg-amber-500/20 dark:text-amber-300'
                  : 'border-black/10 bg-white text-[#6E6E73] dark:border-white/10 dark:bg-[#0B0E16]'
              }`}
              title="斜体"
            >
              I
            </button>
            <button
              type="button"
              data-testid="prop-text-underline"
              onClick={() => updateRichTextStyle({ underline: !el.underline }, false)}
              className={`flex-1 rounded-lg border px-1.5 py-1 text-[11px] font-semibold underline ${
                el.underline
                  ? 'border-[#0071E3] bg-[#0071E3]/10 text-[#0071E3] dark:border-amber-400 dark:bg-amber-500/20 dark:text-amber-300'
                  : 'border-black/10 bg-white text-[#6E6E73] dark:border-white/10 dark:bg-[#0B0E16]'
              }`}
              title="下划线"
            >
              U
            </button>
          </div>
        </div>
        <div>
          <label className={labelCls}>垂直对齐 / 字距 (px)</label>
          <div className="flex items-center gap-1">
            <select
              data-testid="prop-text-valign"
              value={el.valign || 'top'}
              onChange={(e) =>
                updateFreeformElement(
                  el.id,
                  { valign: e.target.value as 'top' | 'middle' | 'bottom' },
                  false,
                )
              }
              className={inputCls}
            >
              <option value="top">顶对齐</option>
              <option value="middle">垂直居中</option>
              <option value="bottom">底对齐</option>
            </select>
            <input
              type="number"
              data-testid="prop-text-letter-spacing"
              min={-4}
              max={24}
              step={0.5}
              value={el.letterSpacingPx ?? 0}
              onChange={(e) =>
                updateRichTextStyle(
                  { letterSpacingPx: Number(e.target.value) || 0 },
                  false,
                )
              }
              title="字距 (px)"
              className="w-16 rounded-lg border border-black/10 bg-white px-1.5 py-1.5 text-xs text-[#1D1D1F] dark:border-white/10 dark:bg-[#0B0E16] dark:text-[#F5F5F7]"
            />
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          {(['left', 'center', 'right'] as const).map((al) => (
            <button
              key={al}
              type="button"
              onClick={() => updateRichTextStyle({ align: al }, false)}
              className={`rounded-lg border p-1.5 ${
                (el.align || 'left') === al
                  ? 'border-[#0071E3] bg-[#0071E3]/10 text-[#0071E3] dark:border-amber-400 dark:bg-amber-500/20 dark:text-amber-300'
                  : 'border-black/10 bg-white text-[#6E6E73] dark:border-white/10 dark:bg-[#0B0E16]'
              }`}
              title={al === 'left' ? '左对齐' : al === 'center' ? '居中' : '右对齐'}
            >
              {al === 'left' ? (
                <AlignLeft className="h-3.5 w-3.5" />
              ) : al === 'center' ? (
                <AlignCenter className="h-3.5 w-3.5" />
              ) : (
                <AlignRight className="h-3.5 w-3.5" />
              )}
            </button>
          ))}
        </div>
        <div className="flex flex-1 items-center gap-2">
          <span className="shrink-0 text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">行距</span>
          <input
            type="range"
            min={1}
            max={2}
            step={0.05}
            value={el.lineHeightRatio ?? 1.32}
            onChange={(e) =>
              updateRichTextStyle({ lineHeightRatio: Number(e.target.value) }, true)
            }
            className="w-full accent-[#0071E3] dark:accent-amber-400"
          />
          <span className="w-7 text-right text-[11px] tabular-nums">
            {(el.lineHeightRatio ?? 1.32).toFixed(2)}
          </span>
        </div>
      </div>
    </div>
    );
  };

  const renderImageEditor = (el: FreeformElement) => {
    const resolvedImg = resolveElementAssetSrc(el, assets);
    return (
      <div className={sectionCardCls}>
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-[11.5px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
            图片 / 透明前景资产
          </span>
          <div className="flex items-center gap-1">
            {el.imageSource === 'web' && (
              <span
                data-testid="inspector-web-image-badge"
                title={el.sourceUrl || el.sourceHost}
                className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
              >
                <Globe className="h-2.5 w-2.5" />
                <span>联网实图{el.sourceHost ? ` · ${el.sourceHost}` : ''}</span>
              </span>
            )}
            {el.assetRef && (
              <span className="rounded-full bg-[#0071E3]/10 px-2 py-0.5 text-[10px] font-medium text-[#0071E3] dark:bg-amber-500/15 dark:text-amber-300">
                共享资产: {assets?.[el.assetRef]?.label || el.assetRef}
              </span>
            )}
          </div>
        </div>

        {resolvedImg.src && (
          <div className="flex h-28 items-center justify-center overflow-hidden rounded-lg border border-black/[0.08] bg-white/80 p-2 dark:border-white/[0.08] dark:bg-[#0B0E16]">
            <img
              src={resolvedImg.src}
              alt=""
              className="max-h-full max-w-full object-contain"
            />
          </div>
        )}

        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className={labelCls}>填充模式</label>
            <select
              value={el.fit || 'contain'}
              onChange={(e) =>
                updateFreeformElement(
                  el.id,
                  { fit: e.target.value as 'contain' | 'cover' },
                  false,
                )
              }
              className={inputCls}
            >
              <option value="contain">完整适应 (Contain)</option>
              <option value="cover">裁剪铺满 (Cover)</option>
            </select>
          </div>
          <div>
            <label className={labelCls}>圆角 (px)</label>
            <input
              type="number"
              min={0}
              max={64}
              value={Math.round(el.radiusPx ?? 0)}
              onChange={(e) =>
                updateFreeformElement(el.id, { radiusPx: Number(e.target.value) || 0 }, false)
              }
              className={inputCls}
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <label className={`cursor-pointer ${subtleBtnCls}`}>
            <ImagePlus className="h-3.5 w-3.5" />
            <span>上传替换</span>
            <input
              type="file"
              accept="image/*"
              onChange={(e) => handleReplaceElementImage(el.id, e)}
              className="hidden"
            />
          </label>
          {onOpenWebImageSearch ? (
            <button
              type="button"
              data-testid="prop-web-replace-image-btn"
              onClick={() => {
                const ar = el.w / Math.max(1, el.h);
                const orient: ImageOrientation =
                  ar >= 1.25 ? 'landscape' : ar <= 0.85 ? 'portrait' : 'square';
                onOpenWebImageSearch({
                  target: 'element',
                  elementId: el.id,
                  initialQuery: (el.name || slide.title || deckTitle || '').replace(/\s*实景图$/, ''),
                  orientation: orient,
                });
              }}
              className={subtleBtnCls}
            >
              <Globe className="h-3.5 w-3.5 text-[#0071E3] dark:text-amber-400" />
              <span>联网搜图替换</span>
            </button>
          ) : null}
        </div>
        <button
          type="button"
          data-testid="prop-remove-bg-btn"
          onClick={() => handleRemoveBg(el)}
          disabled={removingBg || !resolvedImg.src}
          className={`w-full ${subtleBtnCls} disabled:opacity-50`}
        >
          {removingBg ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Eraser className="h-3.5 w-3.5" />
          )}
          <span>一键透明抠图</span>
        </button>

        {removeBgMsg && (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
            {removeBgMsg}
          </div>
        )}
      </div>
    );
  };

  const renderLineEditor = (el: FreeformElement) => (
    <div className={sectionCardCls}>
      <div className="text-[11.5px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
        连线与箭头属性
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className={labelCls}>方向</label>
          <select
            value={el.lineDirection || 'horizontal'}
            onChange={(e) =>
              updateFreeformElement(
                el.id,
                { lineDirection: e.target.value as FreeformElement['lineDirection'] },
                false,
              )
            }
            className={inputCls}
          >
            <option value="horizontal">水平</option>
            <option value="vertical">垂直</option>
            <option value="diag-down">右下斜线</option>
            <option value="diag-up">右上斜线</option>
          </select>
        </div>
        <div>
          <label className={labelCls}>线型</label>
          <select
            value={el.lineStyle || 'solid'}
            onChange={(e) =>
              updateFreeformElement(
                el.id,
                { lineStyle: e.target.value as FreeformElement['lineStyle'] },
                false,
              )
            }
            className={inputCls}
          >
            <option value="solid">实线</option>
            <option value="dashed">虚线</option>
            <option value="dotted">点线</option>
          </select>
        </div>
        <div>
          <label className={labelCls}>终点箭头</label>
          <select
            value={el.endArrow || (el.kind === 'connector' ? 'triangle' : 'none')}
            onChange={(e) =>
              updateFreeformElement(
                el.id,
                { endArrow: e.target.value as FreeformElement['endArrow'] },
                false,
              )
            }
            className={inputCls}
          >
            <option value="triangle">三角箭头</option>
            <option value="stealth">锐角箭头</option>
            <option value="oval">圆点端点</option>
            <option value="none">无箭头</option>
          </select>
        </div>
        <div>
          <label className={labelCls}>颜色 & 线宽</label>
          <div className="flex items-center gap-1.5">
            <input
              type="color"
              value={(el.borderHex || el.colorHex || designSystem.palette.accent).toLowerCase()}
              onChange={(e) =>
                updateFreeformElement(
                  el.id,
                  { borderHex: e.target.value, colorHex: e.target.value },
                  false,
                )
              }
              className="h-6 w-7 cursor-pointer rounded border border-black/15 p-0"
            />
            <input
              type="number"
              min={1}
              max={12}
              step={0.5}
              value={el.borderWidthPx ?? 2}
              onChange={(e) =>
                updateFreeformElement(
                  el.id,
                  { borderWidthPx: Math.max(1, Number(e.target.value) || 2) },
                  false,
                )
              }
              className={inputCls}
            />
          </div>
        </div>
      </div>
    </div>
  );

  const renderChartDataEditor = (
    chart: SlideChart,
    onPatch: (patch: Partial<SlideChart>) => void,
    sectionTitle: string,
    sectionRef?: React.RefObject<HTMLDivElement | null>,
  ) => (
    <div ref={sectionRef} data-testid="inspector-chart-editor" className={sectionCardCls}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[#0071E3] dark:text-amber-400">{sectionTitle}</span>
        <button
          type="button"
          data-testid="chart-add-series-btn"
          onClick={() => {
            const nextIdx = chart.series.length + 1;
            onPatch({
              series: [
                ...chart.series,
                {
                  name: `系列 ${nextIdx}`,
                  values: chart.labels.map(() => 0),
                },
              ],
            });
          }}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-[#0071E3] hover:underline dark:text-amber-400"
        >
          <Plus className="h-3 w-3" /> 添加系列
        </button>
      </div>

      <div>
        <label className={labelCls}>图表标题</label>
        <input
          data-testid="chart-title-input"
          value={chart.title || ''}
          onChange={(e) => onPatch({ title: e.target.value })}
          placeholder="输入图表标题..."
          className={inputCls}
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className={labelCls}>图表类型</label>
          <select
            data-testid="chart-type-select"
            value={chart.type}
            onChange={(e) => onPatch({ type: e.target.value as SlideChart['type'] })}
            className={inputCls}
          >
            <option value="bar">柱状图 (Bar)</option>
            <option value="line">折线图 (Line)</option>
            <option value="pie">饼图 (Pie)</option>
            <option value="doughnut">环形图 (Doughnut)</option>
          </select>
        </div>
        <div>
          <label className={labelCls}>数据单位</label>
          <input
            data-testid="chart-unit-input"
            value={chart.unit || ''}
            onChange={(e) => onPatch({ unit: e.target.value })}
            placeholder="如：%、亿元、万人"
            className={inputCls}
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <label className={`${labelCls} mb-0`}>横轴分类 ({chart.labels.length})</label>
          <button
            type="button"
            data-testid="chart-add-label-btn"
            onClick={() => {
              const nextLabels = [...chart.labels, `分类${chart.labels.length + 1}`];
              const nextSeries = chart.series.map((s) => ({
                ...s,
                values: [...s.values, 0],
              }));
              onPatch({ labels: nextLabels, series: nextSeries });
            }}
            className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[#0071E3] hover:underline dark:text-amber-400"
          >
            <Plus className="h-3 w-3" /> 添加分类
          </button>
        </div>
        <div className="space-y-1">
          {chart.labels.map((lbl, lIdx) => (
            <div key={lIdx} className="flex items-center gap-1">
              <span className="w-5 shrink-0 text-center text-[10px] tabular-nums text-[#6E6E73] dark:text-[#9CA3AF]">
                {lIdx + 1}
              </span>
              <input
                data-testid={`chart-label-${lIdx}`}
                value={lbl}
                onChange={(e) => {
                  const nextLabels = chart.labels.map((item, idx) =>
                    idx === lIdx ? e.target.value : item,
                  );
                  onPatch({ labels: nextLabels });
                }}
                className={inputCls}
              />
              {chart.labels.length > 1 && (
                <button
                  type="button"
                  title="删除该分类"
                  onClick={() => {
                    const nextLabels = chart.labels.filter((_, idx) => idx !== lIdx);
                    const nextSeries = chart.series.map((s) => ({
                      ...s,
                      values: s.values.filter((_, idx) => idx !== lIdx),
                    }));
                    onPatch({ labels: nextLabels, series: nextSeries });
                  }}
                  className="p-1 text-[#6E6E73] hover:text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <label className={`${labelCls} mb-0`}>数据系列 ({chart.series.length})</label>
        {chart.series.map((s, sIdx) => (
          <div
            key={sIdx}
            className="space-y-2 rounded-lg border border-black/10 bg-white p-2.5 dark:border-white/10 dark:bg-[#0B0E16]"
          >
            <div className="flex items-center gap-1.5">
              <input
                data-testid={`chart-series-name-${sIdx}`}
                value={s.name}
                onChange={(e) => {
                  const next = chart.series.map((item, idx) =>
                    idx === sIdx ? { ...item, name: e.target.value } : item,
                  );
                  onPatch({ series: next });
                }}
                placeholder="系列名称"
                className={`${inputCls} font-medium`}
              />
              {chart.series.length > 1 && (
                <button
                  type="button"
                  title="删除系列"
                  onClick={() =>
                    onPatch({ series: chart.series.filter((_, idx) => idx !== sIdx) })
                  }
                  className="p-1 text-[#6E6E73] hover:text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {chart.labels.map((lbl, vIdx) => (
                <div key={vIdx} className="space-y-0.5">
                  <span
                    title={lbl}
                    className="block truncate text-[10px] text-[#6E6E73] dark:text-[#9CA3AF]"
                  >
                    {lbl || `项 ${vIdx + 1}`}
                  </span>
                  <ChartNumericInput
                    testId={`chart-val-${sIdx}-${vIdx}`}
                    value={Number.isFinite(s.values[vIdx]) ? s.values[vIdx] : 0}
                    onCommit={(parsed) => {
                      const nextVals = chart.labels.map((_, idx) =>
                        idx === vIdx ? parsed : s.values[idx] ?? 0,
                      );
                      const nextSeries = chart.series.map((item, idx) =>
                        idx === sIdx ? { ...item, values: nextVals } : item,
                      );
                      onPatch({ series: nextSeries });
                    }}
                    className={`${inputCls} tabular-nums`}
                  />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );

  const renderTableDataEditor = (
    table: SlideTable,
    onPatch: (patch: Partial<SlideTable>) => void,
    sectionTitle: string,
    sectionRef?: React.RefObject<HTMLDivElement | null>,
  ) => (
    <div ref={sectionRef} data-testid="inspector-table-editor" className={sectionCardCls}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[#0071E3] dark:text-amber-400">{sectionTitle}</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="table-add-col-btn"
            onClick={() => {
              onPatch({
                headers: [...table.headers, `列 ${table.headers.length + 1}`],
                rows: table.rows.map((r) => [...r, '待补充']),
              });
            }}
            className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[#0071E3] hover:underline dark:text-amber-400"
          >
            <Plus className="h-3 w-3" /> 列
          </button>
          <button
            type="button"
            data-testid="table-add-row-btn"
            onClick={() => {
              const cols = table.headers.length;
              onPatch({
                rows: [
                  ...table.rows,
                  Array.from({ length: cols }, (_, c) => (c === 0 ? '新增维度' : '待补充')),
                ],
              });
            }}
            className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[#0071E3] hover:underline dark:text-amber-400"
          >
            <Plus className="h-3 w-3" /> 行
          </button>
        </div>
      </div>

      <div>
        <label className={labelCls}>高亮推荐列</label>
        <select
          data-testid="table-highlight-col-select"
          value={table.highlightCol === undefined ? '' : String(table.highlightCol)}
          onChange={(e) =>
            onPatch({
              highlightCol: e.target.value === '' ? undefined : Number(e.target.value),
            })
          }
          className={inputCls}
        >
          <option value="">不高亮</option>
          {table.headers.map((h, cIdx) => (
            <option key={cIdx} value={cIdx}>
              第 {cIdx + 1} 列 · {h || `列${cIdx + 1}`}
            </option>
          ))}
        </select>
      </div>

      <div className="space-y-1.5">
        <label className={`${labelCls} mb-0`}>表头 ({table.headers.length} 列)</label>
        <div className="space-y-1">
          {table.headers.map((h, cIdx) => (
            <div key={cIdx} className="flex items-center gap-1">
              <span className="w-5 shrink-0 text-center text-[10px] tabular-nums text-[#6E6E73] dark:text-[#9CA3AF]">
                C{cIdx + 1}
              </span>
              <input
                data-testid={`table-header-${cIdx}`}
                value={h}
                onChange={(e) => {
                  const nextHeaders = table.headers.map((item, idx) =>
                    idx === cIdx ? e.target.value : item,
                  );
                  onPatch({ headers: nextHeaders });
                }}
                className={`${inputCls} font-semibold`}
              />
              {table.headers.length > 2 && (
                <button
                  type="button"
                  title="删除列"
                  onClick={() => {
                    const nextHeaders = table.headers.filter((_, idx) => idx !== cIdx);
                    const nextRows = table.rows.map((r) => r.filter((_, idx) => idx !== cIdx));
                    const nextHi =
                      table.highlightCol === undefined
                        ? undefined
                        : table.highlightCol === cIdx
                          ? undefined
                          : table.highlightCol > cIdx
                            ? table.highlightCol - 1
                            : table.highlightCol;
                    onPatch({ headers: nextHeaders, rows: nextRows, highlightCol: nextHi });
                  }}
                  className="p-1 text-[#6E6E73] hover:text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <label className={`${labelCls} mb-0`}>表格行数据 ({table.rows.length} 行)</label>
        {table.rows.map((row, rIdx) => (
          <div
            key={rIdx}
            className="space-y-1.5 rounded-lg border border-black/10 bg-white p-2 dark:border-white/10 dark:bg-[#0B0E16]"
          >
            <div className="flex items-center justify-between">
              <span className="text-[10.5px] font-semibold text-[#6E6E73] dark:text-[#9CA3AF]">
                第 {rIdx + 1} 行
              </span>
              {table.rows.length > 1 && (
                <button
                  type="button"
                  title="删除该行"
                  onClick={() => onPatch({ rows: table.rows.filter((_, i) => i !== rIdx) })}
                  className="p-0.5 text-[#6E6E73] hover:text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <div className="space-y-1">
              {table.headers.map((header, cIdx) => (
                <div key={cIdx} className="space-y-0.5">
                  <span className="block truncate text-[10px] text-[#6E6E73] dark:text-[#9CA3AF]">
                    {header || `列 ${cIdx + 1}`}
                  </span>
                  <input
                    data-testid={`table-cell-${rIdx}-${cIdx}`}
                    value={row[cIdx] ?? ''}
                    onChange={(e) => {
                      const nextRows = table.rows.map((r, i) => {
                        if (i !== rIdx) return r;
                        const padded = table.headers.map((_, ci) =>
                          ci === cIdx ? e.target.value : r[ci] ?? '',
                        );
                        return padded;
                      });
                      onPatch({ rows: nextRows });
                    }}
                    className={inputCls}
                  />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );

  const renderChartElementEditor = (el: FreeformElement) => {
    const chartData: SlideChart = el.chart || {
      type: 'bar',
      title: '数据图表',
      labels: ['Q1', 'Q2', 'Q3', 'Q4'],
      series: [{ name: '指标', values: [24, 38, 52, 68] }],
    };
    return renderChartDataEditor(
      chartData,
      (patch) =>
        updateFreeformElement(
          el.id,
          { chart: { ...chartData, ...patch } },
          false,
        ),
      '自由画布原生图表数据',
      chartSectionRef,
    );
  };

  const renderTableElementEditor = (el: FreeformElement) => {
    const tableData: SlideTable = el.table || {
      headers: ['维度', '方案 A', '方案 B'],
      rows: [['核心表现', '标准', '领先']],
      highlightCol: 2,
    };
    return renderTableDataEditor(
      tableData,
      (patch) =>
        updateFreeformElement(
          el.id,
          { table: { ...tableData, ...patch } },
          false,
        ),
      '自由画布原生表格数据',
      tableSectionRef,
    );
  };

  const renderLayersTab = () => (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">
        <span>按层级从上到下排列 · 拖拽或点击调整遮挡关系</span>
        <span className="tabular-nums">{sortedTopToBottom.length} 项</span>
      </div>

      {sortedTopToBottom.length === 0 ? (
        <div className="rounded-xl border border-dashed border-black/10 p-6 text-center text-xs text-[#6E6E73] dark:border-white/10 dark:text-[#9CA3AF]">
          当前画布暂无自由图层，请使用顶部工具栏插入文本框或形状。
        </div>
      ) : (
        <div className="space-y-1.5">
          {sortedTopToBottom.map((el, idx) => {
            const isSel = selectedSet.has(el.id);
            const displayLabel =
              el.name ||
              (el.text ? el.text.replace(/\s+/g, ' ').slice(0, 18) : null) ||
              `${KIND_LABELS[el.kind]} · ${el.id.slice(-4)}`;

            return (
              <div
                key={el.id}
                draggable
                data-testid={`layer-row-${el.id}`}
                onDragStart={() => setDragLayerId(el.id)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => {
                  if (dragLayerId && dragLayerId !== el.id) {
                    handleReorderLayer(dragLayerId, el.id);
                  }
                  setDragLayerId(null);
                }}
                onClick={(e) => {
                  if (!onSelectedIdsChange) return;
                  if (e.shiftKey) {
                    const next = new Set(selectedIds);
                    if (next.has(el.id)) next.delete(el.id);
                    else next.add(el.id);
                    onSelectedIdsChange(Array.from(next));
                  } else {
                    onSelectedIdsChange([el.id]);
                  }
                }}
                className={`group flex cursor-pointer items-center justify-between gap-1.5 rounded-xl border px-2.5 py-2 transition ${
                  isSel
                    ? 'border-[#0071E3] bg-[#0071E3]/[0.08] dark:border-amber-400 dark:bg-amber-500/15'
                    : 'border-black/[0.06] bg-[#F8F8FA] hover:border-black/15 dark:border-white/[0.07] dark:bg-[#141824] dark:hover:border-white/20'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded bg-black/[0.06] px-1.5 py-0.5 text-[9.5px] font-semibold text-[#6E6E73] dark:bg-white/[0.08] dark:text-[#9CA3AF]">
                      {KIND_LABELS[el.kind]}
                    </span>
                    {el.groupId && (
                      <span className="rounded bg-[#0071E3]/10 px-1 py-0.5 text-[9px] font-semibold text-[#0071E3] dark:bg-amber-500/20 dark:text-amber-300">
                        组
                      </span>
                    )}
                    <span
                      className={`truncate text-xs font-medium ${
                        el.hidden
                          ? 'text-[#A1A1AA] line-through dark:text-zinc-500'
                          : 'text-[#1D1D1F] dark:text-[#F5F5F7]'
                      }`}
                    >
                      {displayLabel}
                    </span>
                  </div>
                </div>

                <div
                  className="flex shrink-0 items-center gap-0.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    data-testid={`layer-up-${el.id}`}
                    disabled={idx === 0}
                    onClick={() => handleStepLayer(el.id, 'up')}
                    title="上移一层"
                    className="rounded p-1 text-[#6E6E73] hover:bg-black/[0.06] disabled:opacity-25 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                  >
                    <ArrowUp className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    data-testid={`layer-down-${el.id}`}
                    disabled={idx === sortedTopToBottom.length - 1}
                    onClick={() => handleStepLayer(el.id, 'down')}
                    title="下移一层"
                    className="rounded p-1 text-[#6E6E73] hover:bg-black/[0.06] disabled:opacity-25 dark:text-zinc-400 dark:hover:bg-white/[0.08]"
                  >
                    <ArrowDown className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    data-testid={`layer-toggle-hide-${el.id}`}
                    onClick={() => updateFreeformElement(el.id, { hidden: !el.hidden }, false)}
                    title={el.hidden ? '显示图层' : '隐藏图层'}
                    className={`rounded p-1 ${
                      el.hidden
                        ? 'text-[#0071E3] dark:text-amber-400'
                        : 'text-[#6E6E73] hover:bg-black/[0.06] dark:text-zinc-400 dark:hover:bg-white/[0.08]'
                    }`}
                  >
                    {el.hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                  <button
                    type="button"
                    data-testid={`layer-toggle-lock-${el.id}`}
                    onClick={() => updateFreeformElement(el.id, { locked: !el.locked }, false)}
                    title={el.locked ? '解锁图层' : '锁定防误拖'}
                    className={`rounded p-1 ${
                      el.locked
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-[#6E6E73] hover:bg-black/[0.06] dark:text-zinc-400 dark:hover:bg-white/[0.08]'
                    }`}
                  >
                    {el.locked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
                  </button>
                  <button
                    type="button"
                    data-testid={`layer-delete-${el.id}`}
                    onClick={() => {
                      updateFreeformElements(
                        freeformElements.filter((item) => item.id !== el.id),
                        false,
                      );
                      onSelectedIdsChange?.(selectedIds.filter((sid) => sid !== el.id));
                    }}
                    title="删除图层"
                    className="rounded p-1 text-[#6E6E73] hover:bg-rose-500/15 hover:text-rose-600 dark:text-zinc-400 dark:hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-white text-xs text-[#1D1D1F] dark:bg-[#0D1018] dark:text-[#F5F5F7]">
      {/* Sticky Tab Switcher for Freeform Slides */}
      {isFreeform && (
        <div className="sticky top-0 z-10 flex shrink-0 items-center gap-1 border-b border-black/[0.08] bg-white/95 px-4 py-2 backdrop-blur-md dark:border-white/[0.08] dark:bg-[#0D1018]/95">
          <button
            type="button"
            data-testid="inspector-tab-properties"
            onClick={() => setActiveTab('properties')}
            className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition ${
              activeTab === 'properties'
                ? 'bg-[#F2F2F5] text-[#1D1D1F] shadow-sm dark:bg-[#1C2130] dark:text-white'
                : 'text-[#6E6E73] hover:text-[#1D1D1F] dark:text-[#9CA3AF] dark:hover:text-white'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>属性面板</span>
          </button>
          <button
            type="button"
            data-testid="inspector-tab-layers"
            onClick={() => setActiveTab('layers')}
            className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition ${
              activeTab === 'layers'
                ? 'bg-[#F2F2F5] text-[#1D1D1F] shadow-sm dark:bg-[#1C2130] dark:text-white'
                : 'text-[#6E6E73] hover:text-[#1D1D1F] dark:text-[#9CA3AF] dark:hover:text-white'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            <span>图层 ({freeformElements.length})</span>
          </button>
        </div>
      )}

      <div className="flex-1 space-y-4 p-4">
        {isFreeform && activeTab === 'layers' ? (
          renderLayersTab()
        ) : isFreeform && singleEl ? (
          /* Single Freeform Element Contextual Inspector */
          <>
            {onSelectedIdsChange && (
              <button
                type="button"
                data-testid="back-to-slide-props-btn"
                onClick={() => onSelectedIdsChange([])}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#6E6E73] transition hover:text-[#0071E3] dark:text-[#9CA3AF] dark:hover:text-amber-300"
              >
                <span>← 返回整页属性与质检</span>
              </button>
            )}
            <div className={sectionCardCls}>
              <div className="flex items-center justify-between gap-2">
                <span className="rounded-full bg-[#0071E3]/10 px-2.5 py-0.5 text-[11px] font-semibold text-[#0071E3] dark:bg-amber-500/15 dark:text-amber-300">
                  {KIND_LABELS[singleEl.kind]}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      updateFreeformElement(singleEl.id, { locked: !singleEl.locked }, false)
                    }
                    title={singleEl.locked ? '解锁' : '锁定'}
                    className={subtleBtnCls}
                  >
                    {singleEl.locked ? (
                      <Lock className="h-3.5 w-3.5 text-amber-500" />
                    ) : (
                      <Unlock className="h-3.5 w-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const copy: FreeformElement = {
                        ...JSON.parse(JSON.stringify(singleEl)),
                        id: `${singleEl.kind}_${Date.now().toString(36)}`,
                        x: Math.min(1200, singleEl.x + 24),
                        y: Math.min(660, singleEl.y + 24),
                        zIndex: freeformElements.reduce((m, e) => Math.max(m, e.zIndex ?? 1), 1) + 1,
                      };
                      updateFreeformElements([...freeformElements, copy], false);
                      onSelectedIdsChange?.([copy.id]);
                    }}
                    title="复制图层"
                    className={subtleBtnCls}
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      updateFreeformElements(
                        freeformElements.filter((e) => e.id !== singleEl.id),
                        false,
                      );
                      onSelectedIdsChange?.([]);
                    }}
                    title="删除图层"
                    className="inline-flex items-center justify-center rounded-lg border border-rose-500/30 bg-rose-500/10 p-1.5 text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div>
                <label className={labelCls}>图层名称</label>
                <input
                  value={singleEl.name || ''}
                  placeholder={`未命名${KIND_LABELS[singleEl.kind]}`}
                  onChange={(e) =>
                    updateFreeformElement(singleEl.id, { name: e.target.value }, true)
                  }
                  className={inputCls}
                />
              </div>

              <div className="grid grid-cols-4 gap-1.5">
                {(['x', 'y', 'w', 'h'] as const).map((coord) => (
                  <div key={coord}>
                    <label className={labelCls}>{coord.toUpperCase()}</label>
                    <input
                      type="number"
                      data-testid={`prop-input-${coord}`}
                      value={Math.round(singleEl[coord])}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        if (!Number.isFinite(val)) return;
                        const clamped =
                          coord === 'w'
                            ? Math.max(8, val)
                            : coord === 'h'
                              ? Math.max(8, val)
                              : val;
                        updateFreeformElement(singleEl.id, { [coord]: Math.round(clamped) }, false);
                      }}
                      className={inputCls}
                    />
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <div className="mb-1 flex justify-between text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">
                    <span>不透明度</span>
                    <span className="tabular-nums">{Math.round((singleEl.opacity ?? 1) * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0.05}
                    max={1}
                    step={0.05}
                    value={singleEl.opacity ?? 1}
                    onChange={(e) =>
                      updateFreeformElement(singleEl.id, { opacity: Number(e.target.value) }, true)
                    }
                    className="w-full accent-[#0071E3] dark:accent-amber-400"
                  />
                </div>
                <div>
                  <div className="mb-1 flex justify-between text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">
                    <span>旋转角度</span>
                    <span className="tabular-nums">{Math.round(singleEl.rotationDeg ?? 0)}°</span>
                  </div>
                  <input
                    type="range"
                    data-testid="prop-rotation-deg"
                    min={-180}
                    max={180}
                    step={1}
                    value={Math.round(singleEl.rotationDeg ?? 0)}
                    onChange={(e) =>
                      updateFreeformElement(
                        singleEl.id,
                        { rotationDeg: Number(e.target.value) },
                        true,
                      )
                    }
                    className="w-full accent-[#0071E3] dark:accent-amber-400"
                  />
                </div>
              </div>
            </div>

            {singleEl.kind === 'shape' && renderShapeEditor(singleEl)}
            {singleEl.kind === 'text' && renderTextEditor(singleEl)}
            {singleEl.kind === 'image' && renderImageEditor(singleEl)}
            {(singleEl.kind === 'line' || singleEl.kind === 'connector') &&
              renderLineEditor(singleEl)}
            {singleEl.kind === 'chart' && renderChartElementEditor(singleEl)}
            {singleEl.kind === 'table' && renderTableElementEditor(singleEl)}
          </>
        ) : isFreeform && selectedElements.length >= 2 ? (
          /* Multi-Selection Inspector */
          <div className={sectionCardCls}>
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                已多选 {selectedElements.length} 个图层
              </span>
              <button
                type="button"
                onClick={() => onSelectedIdsChange?.([])}
                className="text-[11px] text-[#6E6E73] hover:underline dark:text-[#9CA3AF]"
              >
                取消选择
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                data-testid="prop-group-btn"
                onClick={handleGroupSelected}
                className={subtleBtnCls}
              >
                <Group className="h-3.5 w-3.5" />
                <span>组合 (Ctrl+G)</span>
              </button>
              <button
                type="button"
                data-testid="prop-ungroup-btn"
                onClick={handleUngroupSelected}
                className={subtleBtnCls}
              >
                <Ungroup className="h-3.5 w-3.5" />
                <span>取消组合</span>
              </button>
            </div>

            <div>
              <label className={labelCls}>多选对齐方式</label>
              <div className="grid grid-cols-6 gap-1">
                <button
                  type="button"
                  onClick={() => handleAlignSelected('left')}
                  title="左对齐"
                  className={subtleBtnCls}
                >
                  <AlignStartVertical className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleAlignSelected('centerX')}
                  title="水平居中对齐"
                  className={subtleBtnCls}
                >
                  <AlignCenterVertical className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleAlignSelected('right')}
                  title="右对齐"
                  className={subtleBtnCls}
                >
                  <AlignEndVertical className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleAlignSelected('top')}
                  title="顶对齐"
                  className={subtleBtnCls}
                >
                  <AlignStartHorizontal className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleAlignSelected('centerY')}
                  title="垂直居中对齐"
                  className={subtleBtnCls}
                >
                  <AlignCenterHorizontal className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleAlignSelected('bottom')}
                  title="底对齐"
                  className={subtleBtnCls}
                >
                  <AlignEndHorizontal className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                const delIds = new Set(
                  selectedElements.filter((e) => !e.locked).map((e) => e.id),
                );
                updateFreeformElements(
                  freeformElements.filter((e) => !delIds.has(e.id)),
                  false,
                );
                onSelectedIdsChange?.([]);
              }}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 py-1.5 text-[11px] font-medium text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>批量删除选中图层</span>
            </button>
          </div>
        ) : (
          /* Slide-Level Inspector (Freeform with 0 selected, OR Declarative Slide) */
          <>
            <div className={sectionCardCls}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                  第 {slideIndex + 1} 页整页属性
                </span>
                <button
                  type="button"
                  onClick={runChromiumAudit}
                  disabled={auditing}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                >
                  {auditing ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ShieldCheck className="h-3 w-3" />
                  )}
                  <span>Chromium 排版质检</span>
                </button>
              </div>

              {auditResult && (
                <div className="flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    {auditResult.remainingOverflows === 0
                      ? `零溢出通过（自动微调 ${auditResult.overflowFixedCount} 处字号）`
                      : `检测到 ${auditResult.remainingOverflows} 处需精简文案`}
                  </span>
                </div>
              )}

              {isFreeform && (
                <div className="grid grid-cols-2 gap-2">
                  {onOpenAiEditSlide && (
                    <button
                      type="button"
                      onClick={onOpenAiEditSlide}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#0071E3]/30 bg-[#0071E3]/10 px-2.5 py-1.5 text-[11px] font-medium text-[#0071E3] hover:bg-[#0071E3]/15 dark:border-amber-400/40 dark:bg-amber-500/15 dark:text-amber-300"
                    >
                      <Cpu className="h-3.5 w-3.5" />
                      <span>AI 改本页</span>
                    </button>
                  )}
                  {slide.freeform?.originalPreviewUrl && onToggleOriginalOverlay && (() => {
                    const isRefSlide =
                      isReconstructedRef ||
                      slide.id.startsWith('grid_slide_') ||
                      slide.id.startsWith('recon_') ||
                      slide.id.startsWith('vlm_');
                    const isStoryboardBlueprint =
                      !isRefSlide &&
                      (slide.generationMode === 'storyboard-grid' ||
                        slide.freeform.cleanTextRemovalSource === 'storyboard-forward-dsl');
                    return (
                      <button
                        type="button"
                        data-testid="inspector-toggle-original-overlay-btn"
                        onClick={onToggleOriginalOverlay}
                        className={subtleBtnCls}
                      >
                        <Eye className="h-3.5 w-3.5" />
                        <span>
                          {isStoryboardBlueprint
                            ? showOriginalOverlay
                              ? '隐藏蓝图'
                              : '对比九宫格蓝图'
                            : showOriginalOverlay
                              ? '隐藏原图'
                              : '对比参考原图'}
                        </span>
                      </button>
                    );
                  })()}
                </div>
              )}

              {isFreeform && slide.freeform?.fidelityReport && (() => {
                const fr = slide.freeform.fidelityReport;
                const pct = fr.compositeFidelity;
                const passed = Boolean(fr.passedTarget || pct >= 90);
                const modeText =
                  fr.photoLockedMode === 'exact-web'
                    ? '同源实拍锁图 (Option 2)'
                    : fr.photoLockedMode === 'swapped-web'
                      ? '联网替换实拍图'
                      : '纯蓝图原生复刻';
                const badgeCls = passed
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : pct >= 80
                    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    : 'bg-rose-500/15 text-rose-700 dark:text-rose-300';
                const barCls = passed
                  ? 'bg-emerald-500'
                  : pct >= 80
                    ? 'bg-amber-500'
                    : 'bg-rose-500';
                return (
                  <div
                    data-testid="inspector-fidelity-card"
                    className="rounded-xl border border-black/[0.08] bg-white/80 p-3 dark:border-zinc-800 dark:bg-zinc-900/70"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-[#1D1D1F] dark:text-zinc-200">
                        参考图还原度报告
                      </span>
                      <span className={`rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums ${badgeCls}`}>
                        {pct.toFixed(1)}% · {passed ? '已达标' : '未达 90%'}
                      </span>
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-black/[0.07] dark:bg-zinc-800">
                      <div
                        className={`h-full rounded-full transition-all ${barCls}`}
                        style={{ width: `${Math.max(4, Math.min(100, pct))}%` }}
                      />
                    </div>
                    <div className="mt-2.5 grid grid-cols-2 gap-1.5 text-[10.5px]">
                      <div className="rounded-lg bg-black/[0.03] px-2 py-1 dark:bg-zinc-800/70">
                        <div className="text-[#6E6E73] dark:text-zinc-400">结构 SSIM</div>
                        <div className="font-semibold tabular-nums text-[#1D1D1F] dark:text-zinc-100">
                          {(fr.structuralSsim * 100).toFixed(1)}%
                        </div>
                      </div>
                      <div className="rounded-lg bg-black/[0.03] px-2 py-1 dark:bg-zinc-800/70">
                        <div className="text-[#6E6E73] dark:text-zinc-400">全局色差 ΔE</div>
                        <div className="font-semibold tabular-nums text-[#1D1D1F] dark:text-zinc-100">
                          {fr.globalDeltaE.toFixed(1)}
                        </div>
                      </div>
                      {typeof fr.edgeStructureScore === 'number' && (
                        <div className="rounded-lg bg-black/[0.03] px-2 py-1 dark:bg-zinc-800/70">
                          <div className="text-[#6E6E73] dark:text-zinc-400">边缘结构</div>
                          <div className="font-semibold tabular-nums text-[#1D1D1F] dark:text-zinc-100">
                            {(fr.edgeStructureScore <= 1 ? fr.edgeStructureScore * 100 : fr.edgeStructureScore).toFixed(1)}%
                          </div>
                        </div>
                      )}
                      {typeof fr.paletteHarmonyScore === 'number' && (
                        <div className="rounded-lg bg-black/[0.03] px-2 py-1 dark:bg-zinc-800/70">
                          <div className="text-[#6E6E73] dark:text-zinc-400">色彩协调</div>
                          <div className="font-semibold tabular-nums text-[#1D1D1F] dark:text-zinc-100">
                            {(fr.paletteHarmonyScore <= 1 ? fr.paletteHarmonyScore * 100 : fr.paletteHarmonyScore).toFixed(1)}%
                          </div>
                        </div>
                      )}
                    </div>
                    <div className="mt-2 flex items-center justify-between text-[10px] text-[#6E6E73] dark:text-zinc-400">
                      <span>{modeText}</span>
                      <span>闭环精修 {fr.repairRounds} 轮</span>
                    </div>
                  </div>
                );
              })()}

              {!isFreeform && (
                <>
                  <div>
                    <label className={labelCls}>版式原型 (切换立即重排)</label>
                    <select
                      value={slide.archetype}
                      onChange={(e) => handleArchetypeChange(e.target.value as SlideArchetype)}
                      className={inputCls}
                    >
                      {ARCHETYPE_LIST.filter(([k]) => k !== 'freeform-canvas').map(([key, meta]) => (
                        <option key={key} value={key}>
                          {meta.label} · {meta.englishName}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <div className="mb-1 flex justify-between text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">
                      <span>全局字号缩放比例</span>
                      <span className="font-medium text-[#0071E3] dark:text-amber-400">
                        {Math.round((slide.fontScale ?? 1) * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.75}
                      max={1.15}
                      step={0.05}
                      value={slide.fontScale ?? 1}
                      onChange={(e) =>
                        onChange({ ...slide, fontScale: Number(e.target.value) }, true)
                      }
                      className="w-full accent-[#0071E3] dark:accent-amber-400"
                    />
                  </div>
                </>
              )}

              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label className={labelCls}>统一母版页眉 / 页脚</label>
                  {isFreeform && onDetachMasterChrome && slide.masterChrome !== 'hide' && (
                    <button
                      type="button"
                      data-testid="inspector-detach-chrome-btn"
                      onClick={onDetachMasterChrome}
                      className="rounded-md bg-[#0071E3]/10 px-2 py-0.5 text-[10.5px] font-medium text-[#0071E3] transition hover:bg-[#0071E3]/15 dark:bg-amber-400/15 dark:text-amber-300 dark:hover:bg-amber-400/25"
                    >
                      拆为本页图层
                    </button>
                  )}
                </div>
                <select
                  value={slide.masterChrome || 'auto'}
                  onChange={(e) =>
                    onChange({ ...slide, masterChrome: e.target.value as MasterChromeMode }, false)
                  }
                  className={inputCls}
                >
                  <option value="auto">自动（内容页显示，封面/章节页隐藏）</option>
                  <option value="show">始终显示母版页眉页脚</option>
                  <option value="hide">本页隐藏母版页眉页脚</option>
                </select>

                {onUpdateDesignSystem && slide.masterChrome !== 'hide' && (
                  <div className="space-y-2 rounded-lg border border-black/[0.06] bg-white/80 p-2.5 dark:border-white/[0.08] dark:bg-[#0B0E16]/80">
                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#3A3A40] dark:text-zinc-300">
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={designSystem.masterChrome?.showHeader !== false}
                          onChange={(e) =>
                            onUpdateDesignSystem(
                              (prev) => ({
                                ...prev,
                                masterChrome: {
                                  ...prev.masterChrome,
                                  showHeader: e.target.checked,
                                },
                              }),
                              false,
                            )
                          }
                          className="accent-[#0071E3] dark:accent-amber-400"
                        />
                        <span>页眉</span>
                      </label>
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={designSystem.masterChrome?.showFooter !== false}
                          onChange={(e) =>
                            onUpdateDesignSystem(
                              (prev) => ({
                                ...prev,
                                masterChrome: {
                                  ...prev.masterChrome,
                                  showFooter: e.target.checked,
                                },
                              }),
                              false,
                            )
                          }
                          className="accent-[#0071E3] dark:accent-amber-400"
                        />
                        <span>页脚</span>
                      </label>
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={designSystem.masterChrome?.showProgressBar !== false}
                          onChange={(e) =>
                            onUpdateDesignSystem(
                              (prev) => ({
                                ...prev,
                                masterChrome: {
                                  ...prev.masterChrome,
                                  showProgressBar: e.target.checked,
                                },
                              }),
                              false,
                            )
                          }
                          className="accent-[#0071E3] dark:accent-amber-400"
                        />
                        <span>进度条</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className={labelCls}>页眉右侧文案</label>
                        <input
                          data-testid="inspector-header-right-input"
                          value={slide.headerRight ?? deckTitle ?? ''}
                          onChange={(e) =>
                            onChange({ ...slide, headerRight: e.target.value }, true)
                          }
                          placeholder="自定义本页页眉右侧文案（留空隐藏）"
                          className={inputCls}
                        />
                      </div>
                      <div>
                        <label className={labelCls}>页码文案</label>
                        <input
                          data-testid="inspector-page-num-input"
                          value={
                            slide.pageNumberLabel ??
                            `${String(slideIndex + 1).padStart(2, '0')} / ${String(totalSlides).padStart(2, '0')}`
                          }
                          onChange={(e) =>
                            onChange({ ...slide, pageNumberLabel: e.target.value }, true)
                          }
                          className={inputCls}
                        />
                      </div>
                    </div>
                    <div>
                      <label className={labelCls}>页脚品牌署名（全局同步）</label>
                      <input
                        data-testid="inspector-footer-brand-input"
                        value={designSystem.brandName ?? ''}
                        onChange={(e) => {
                          const nextBrand = e.target.value;
                          onUpdateDesignSystem((prev) => {
                            const nextMt = prev.masterTemplate
                              ? {
                                  ...prev.masterTemplate,
                                  staticElements: prev.masterTemplate.staticElements.map((el) =>
                                    el.id === 'mt_footer_brand_static' ||
                                    el.id === 'mc_ftr_brand' ||
                                    el.text?.includes('{{brandName}}')
                                      ? { ...el, text: nextBrand, paragraphs: undefined }
                                      : el,
                                  ),
                                }
                              : prev.masterTemplate;
                            return { ...prev, brandName: nextBrand, masterTemplate: nextMt };
                          }, true);
                        }}
                        placeholder="例如：幻构动力 · SlideCraft"
                        className={inputCls}
                      />
                    </div>
                    <p className="text-[10px] leading-snug text-[#86868B] dark:text-zinc-500">
                      提示：也可直接在画布上单击/双击页眉与页脚文字进行改字、拖动、调字号或删除。
                    </p>
                  </div>
                )}
              </div>

              {isFreeform && ff && (
                <>
                  <div>
                    <label className={labelCls}>缩略图 / 页内标题</label>
                    <input
                      value={slide.title}
                      onChange={(e) => onChange({ ...slide, title: e.target.value }, true)}
                      className={inputCls}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className={labelCls}>页眉角标 Kicker</label>
                      <input
                        value={slide.kicker || ''}
                        onChange={(e) => onChange({ ...slide, kicker: e.target.value }, true)}
                        placeholder="02 · OVERVIEW"
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>页面底色</label>
                      <input
                        type="color"
                        value={(ff.backgroundColor || designSystem.palette.bg).toLowerCase()}
                        onChange={(e) =>
                          onChange(
                            {
                              ...slide,
                              freeform: { ...ff, backgroundColor: e.target.value },
                            },
                            false,
                          )
                        }
                        className="h-[30px] w-full cursor-pointer rounded-lg border border-black/15 bg-white p-0.5 dark:border-white/15 dark:bg-[#0B0E16]"
                      />
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Slide Visual / Backdrop */}
            <div className={sectionCardCls}>
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                  整页视觉底图
                </span>
                {((isFreeform && ff?.backgroundDataUrl) ||
                  (!isFreeform && slide.visual?.imageDataUrl)) && (
                  <button
                    type="button"
                    data-testid="inspector-clear-bg-btn"
                    onClick={() => {
                      if (isFreeform && ff) {
                        onChange(
                          {
                            ...slide,
                            freeform: {
                              ...ff,
                              backgroundDataUrl: undefined,
                              backgroundSource: undefined,
                              backgroundSourceUrl: undefined,
                              backgroundSourceHost: undefined,
                            },
                          },
                          false,
                        );
                      } else {
                        onChange({ ...slide, visual: { mode: 'master' } }, false);
                      }
                    }}
                    className="text-[11px] text-rose-600 hover:underline dark:text-rose-400"
                  >
                    清除/恢复默认
                  </button>
                )}
              </div>

              <div className="flex gap-1.5">
                <input
                  value={visualPrompt}
                  onChange={(e) => setVisualPrompt(e.target.value)}
                  placeholder="描述本页无字视觉氛围..."
                  className={inputCls}
                />
                <button
                  type="button"
                  onClick={handleRegenerateVisual}
                  disabled={genVisualLoading}
                  className={`shrink-0 ${subtleBtnCls}`}
                >
                  {genVisualLoading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  <span>换视觉</span>
                </button>
              </div>

              {isFreeform && ff?.backgroundDataUrl && ff?.backgroundSource === 'web' && (
                <div
                  data-testid="inspector-web-bg-badge"
                  title={ff.backgroundSourceUrl || ff.backgroundSourceHost}
                  className="flex items-center gap-1.5 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300"
                >
                  <Globe className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    当前底图为真实网络实拍图{ff.backgroundSourceHost ? `（来源: ${ff.backgroundSourceHost}）` : ''}
                  </span>
                </div>
              )}

              {visualMsg && (
                <div className="rounded-lg border border-[#0071E3]/30 bg-[#0071E3]/10 px-2.5 py-1.5 text-[11px] text-[#0071E3] dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                  {visualMsg}
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                <label className="flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-black/15 bg-white px-2.5 py-2 text-[11px] font-medium text-[#1D1D1F] transition hover:border-[#0071E3] dark:border-white/15 dark:bg-[#0B0E16] dark:text-[#E5E7EB] dark:hover:border-amber-400">
                  <ImagePlus className="h-3.5 w-3.5 text-[#0071E3] dark:text-amber-400" />
                  <span>上传本地图</span>
                  <input type="file" accept="image/*" onChange={handleUploadSlideImage} className="hidden" />
                </label>
                {onOpenWebImageSearch && (
                  <button
                    type="button"
                    data-testid="prop-web-search-bg-btn"
                    onClick={() =>
                      onOpenWebImageSearch({
                        target: 'background',
                        initialQuery: (slide.title || deckTitle || visualPrompt || '').slice(0, 28),
                        orientation: 'landscape',
                      })
                    }
                    className="flex items-center justify-center gap-1.5 rounded-lg border border-black/15 bg-white px-2.5 py-2 text-[11px] font-medium text-[#1D1D1F] transition hover:border-[#0071E3] dark:border-white/15 dark:bg-[#0B0E16] dark:text-[#E5E7EB] dark:hover:border-amber-400"
                  >
                    <Globe className="h-3.5 w-3.5 text-[#0071E3] dark:text-amber-400" />
                    <span>联网搜实景图</span>
                  </button>
                )}
              </div>
            </div>

            {!isFreeform && (
              <>
                <div className={sectionCardCls}>
                  <div>
                    <label className={labelCls}>角标 / 章节 Kicker</label>
                    <input
                      value={slide.kicker || ''}
                      onChange={(e) => onChange({ ...slide, kicker: e.target.value }, true)}
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>主标题</label>
                    <textarea
                      rows={2}
                      value={slide.title}
                      onChange={(e) => onChange({ ...slide, title: e.target.value }, true)}
                      className={`${inputCls} font-semibold`}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>副标题 / 核心导语</label>
                    <textarea
                      rows={2}
                      value={slide.subtitle || ''}
                      onChange={(e) => onChange({ ...slide, subtitle: e.target.value }, true)}
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>底部点睛结论 (Takeaway)</label>
                    <input
                      value={slide.takeaway || ''}
                      onChange={(e) => onChange({ ...slide, takeaway: e.target.value }, true)}
                      className={inputCls}
                    />
                  </div>
                </div>

                {slide.chart &&
                  renderChartDataEditor(
                    slide.chart,
                    updateChart,
                    '原生可编辑图表数据',
                    chartSectionRef,
                  )}

                {slide.table &&
                  renderTableDataEditor(
                    slide.table,
                    updateTable,
                    '原生对比表格数据',
                    tableSectionRef,
                  )}

                <div className={sectionCardCls}>
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                      内容卡片 ({(slide.items || []).length})
                    </span>
                    <button type="button" onClick={addItem} className={subtleBtnCls}>
                      <Plus className="h-3 w-3" /> 新增卡片
                    </button>
                  </div>
                  {(slide.items || []).map((item, idx) => (
                    <div
                      key={idx}
                      className="space-y-2 rounded-lg border border-black/[0.08] bg-white p-2.5 dark:border-white/[0.08] dark:bg-[#0B0E16]"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-[#0071E3] dark:text-amber-400">
                          卡片 #{idx + 1}
                        </span>
                        <div className="flex items-center gap-2">
                          <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[#6E6E73] dark:text-[#9CA3AF]">
                            <input
                              type="checkbox"
                              checked={Boolean(item.highlight)}
                              onChange={(e) => updateItem(idx, { highlight: e.target.checked })}
                              className="accent-[#0071E3] dark:accent-amber-400"
                            />
                            高亮主卡
                          </label>
                          <button
                            type="button"
                            onClick={() => removeItem(idx)}
                            className="text-[#6E6E73] hover:text-rose-500"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        <input
                          value={item.tag || ''}
                          onChange={(e) => updateItem(idx, { tag: e.target.value })}
                          placeholder="标签 Tag"
                          className={inputCls}
                        />
                        <input
                          value={item.value || ''}
                          onChange={(e) => updateItem(idx, { value: e.target.value })}
                          placeholder="指标数值 Value"
                          className={inputCls}
                        />
                      </div>
                      <input
                        value={item.title}
                        onChange={(e) => updateItem(idx, { title: e.target.value })}
                        placeholder="卡片标题"
                        className={`${inputCls} font-medium`}
                      />
                      <textarea
                        rows={2}
                        value={item.description || ''}
                        onChange={(e) => updateItem(idx, { description: e.target.value })}
                        placeholder="卡片说明文字"
                        className={inputCls}
                      />
                    </div>
                  ))}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
