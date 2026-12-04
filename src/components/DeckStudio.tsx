'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BarChart3,
  Bold,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Cpu,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Globe,
  Group,
  ImagePlus,
  Layers,
  Loader2,
  Maximize2,
  Minus,
  MousePointer2,
  Move,
  Palette,
  Play,
  Plus,
  Redo2,
  Save,
  SlidersHorizontal,
  Sparkles,
  Square,
  StickyNote,
  Table2,
  Trash2,
  Type,
  Undo2,
  Ungroup,
  X,
} from 'lucide-react';
import { FreeformCanvasEditor } from '@/components/FreeformCanvasEditor';
import { BrandPrismLogo, MoonGlyph, SunGlyph } from '@/components/Icons';
import {
  LiveCraftingOverlay,
  useLiveCraftingChoreographer,
  type LiveCraftTool,
  type LivePerceptionBox,
} from '@/components/LiveCraftingOverlay';
import { PresentationOverlay } from '@/components/PresentationOverlay';
import {
  RECONSTRUCT_FILE_ACCEPT,
  isPdfFile,
  isSupportedRasterImageFile,
} from '@/components/ReconstructWorkspace';
import { DEFAULT_CLIENT_AI_CONFIG, SettingsModal } from '@/components/SettingsModal';
import { SlideCanvasPreview } from '@/components/SlideCanvasPreview';
import { SlideInspector } from '@/components/SlideInspector';
import {
  UserMenu,
  checkAuthRequiredResponse,
  getScopedAiConfigStorageKey,
  redirectToLogin,
} from '@/components/UserMenu';
import { WebImageSearchModal } from '@/components/WebImageSearchModal';
import type { AiProviderConfig } from '@/lib/ai/config';
import type { AuthMeResponse, PublicUser } from '@/lib/auth/config';
import type { ImageOrientation } from '@/lib/ai/web-search';
import {
  buildGlassTintMaterialPatch,
  materializeDefaultMasterTemplate,
  resolveMasterTemplateElements,
  rethemeFreeformSlidesForThemeSwitch,
  rethemeMasterTemplateForThemeSwitch,
  resolveGlassTintHex,
} from '@/lib/renderer/slide-html';
import {
  ARCHETYPE_META,
  type DeckSpec,
  type DesignSystem,
  type FreeformElement,
  type MasterTemplateSpec,
  type ShapeKind,
  type SlideArchetype,
  type SlideSpec,
  type SurfacePreset,
  type ThemeId,
} from '@/lib/schema/slide-spec';
import { cloneThemePreset, THEME_LIST } from '@/lib/themes/presets';
import {
  buildMasterContentArtSvg,
  buildMasterCoverArtSvg,
  svgToDataUrl,
} from '@/lib/visuals/svg-art';

export type { LivePerceptionBox };

export type SlideLiveStage =
  | 'queued'
  | 'perceiving'
  | 'skeleton'
  | 'hydrating'
  | 'polishing'
  | 'done';

export interface DeckLiveBuildState {
  active: boolean;
  percent: number;
  message: string;
  activeSlideIndex: number;
  unifyingDeck?: boolean;
  slideStates: Record<
    number,
    {
      stage: SlideLiveStage;
      label?: string;
      perceptionBoxes?: LivePerceptionBox[];
    }
  >;
}

interface DeckStudioProps {
  deck: DeckSpec;
  uiTheme: 'light' | 'dark';
  onToggleUiTheme: () => void;
  onNavigateStep: (step: 'create' | 'outline') => void;
  aiConfig?: AiProviderConfig;
  onOpenSettings?: () => void;
  onAiConfigChange?: (next: AiProviderConfig) => void;
  authEnabled?: boolean;
  authUser?: PublicUser | null;
  allowServerKeys?: boolean;
  onAuthUserUpdated?: (next: PublicUser) => void;
  activeTemplateId?: string | null;
  activeTemplateName?: string | null;
  liveBuild?: DeckLiveBuildState | null;
  onDeckChange: (next: DeckSpec) => void;
  onExit: () => void;
}

type ZoomMode = 'fit' | 0.5 | 0.75 | 1 | 1.25;

const ZOOM_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'fit', label: '适应屏幕' },
  { value: '0.5', label: '50%' },
  { value: '0.75', label: '75%' },
  { value: '1', label: '100%' },
  { value: '1.25', label: '125%' },
];

const ARCHETYPE_OPTIONS = Object.entries(ARCHETYPE_META) as Array<
  [SlideArchetype, (typeof ARCHETYPE_META)[SlideArchetype]]
>;

function getSlideBadgeLabel(slide: SlideSpec): string {
  if (slide.archetype === 'freeform-canvas') {
    if (
      slide.freeform?.cleanTextRemovalSource === 'storyboard-forward-dsl' ||
      slide.generationMode === 'storyboard-grid'
    ) {
      return '高保真原生画布';
    }
    if (slide.generationMode === 'visual-decompile') return '视觉反编译';
    if (slide.generationMode === 'visual-dual') return '高定双图';
    return '自由图层';
  }
  if (slide.archetype === 'data-chart') return '原生图表';
  if (slide.archetype === 'comparison-matrix') return '对比表格';
  return ARCHETYPE_META[slide.archetype]?.label || slide.archetype;
}

function applyInlineEditPath(slide: SlideSpec, path: string, value: string): SlideSpec {
  const next: SlideSpec = JSON.parse(JSON.stringify(slide));
  if (path === 'title') {
    next.title = value;
  } else if (path === 'subtitle') {
    next.subtitle = value;
  } else if (path === 'kicker') {
    next.kicker = value;
  } else if (path === 'headerRight') {
    next.headerRight = value;
  } else if (path === 'pageNumberLabel') {
    next.pageNumberLabel = value;
  } else if (path === 'takeaway') {
    next.takeaway = value;
  } else if (path === 'chart.title' && next.chart) {
    next.chart.title = value;
  } else if (path.startsWith('items.')) {
    const parts = path.split('.');
    const idx = Number(parts[1]);
    const field = parts[2];
    if (next.items && next.items[idx]) {
      if (field === 'title') next.items[idx].title = value;
      else if (field === 'description') next.items[idx].description = value;
      else if (field === 'tag') next.items[idx].tag = value;
      else if (field === 'value') next.items[idx].value = value;
      else if (field === 'delta') next.items[idx].delta = value;
      else if (field === 'bullets' && parts[3] !== undefined) {
        const bIdx = Number(parts[3]);
        const bullets = next.items[idx].bullets || [];
        if (bullets[bIdx] !== undefined) {
          bullets[bIdx] = value;
          next.items[idx].bullets = bullets;
        }
      }
    }
  }
  return next;
}

export function DeckStudio({
  deck,
  uiTheme,
  onToggleUiTheme,
  onNavigateStep,
  aiConfig,
  onOpenSettings,
  onAiConfigChange,
  authEnabled: authEnabledProp,
  authUser: authUserProp,
  allowServerKeys: allowServerKeysProp,
  onAuthUserUpdated,
  activeTemplateId,
  activeTemplateName,
  liveBuild,
  onDeckChange,
  onExit,
}: DeckStudioProps) {
  const isLiveBuilding = Boolean(liveBuild?.active);
  const [fallbackAuth, setFallbackAuth] = useState<{
    authEnabled: boolean;
    user: PublicUser | null;
    allowServerKeys: boolean;
  }>({
    authEnabled: false,
    user: null,
    allowServerKeys: true,
  });
  const effectiveAuthEnabled = authEnabledProp ?? fallbackAuth.authEnabled;
  const effectiveAuthUser = authEnabledProp !== undefined ? (authUserProp ?? null) : fallbackAuth.user;
  const effectiveAllowServerKeys =
    authEnabledProp !== undefined ? (allowServerKeysProp ?? !authEnabledProp) : fallbackAuth.allowServerKeys;
  const [localAiConfig, setLocalAiConfig] = useState<AiProviderConfig>(
    () => aiConfig || DEFAULT_CLIENT_AI_CONFIG,
  );
  const [studioSettingsOpen, setStudioSettingsOpen] = useState(false);
  const [vlmBannerDismissed, setVlmBannerDismissed] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showOriginalOverlay, setShowOriginalOverlay] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorFocus, setInspectorFocus] = useState<{
    section: 'chart' | 'table';
    ts: number;
  } | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const [importingRefSlide, setImportingRefSlide] = useState(false);
  const [exportingPptx, setExportingPptx] = useState(false);
  const [exportingTemplate, setExportingTemplate] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Zoom & 2D Responsive Stage Scaling
  const stageViewportRef = useRef<HTMLDivElement>(null);
  const [fitScale, setFitScale] = useState(0.72);
  const [zoomMode, setZoomMode] = useState<ZoomMode>('fit');

  // Notes, Present, Add Slide Menu & AI Edit Slide
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [aiNewSlideOpen, setAiNewSlideOpen] = useState(false);
  const [aiNewSlidePrompt, setAiNewSlidePrompt] = useState('');
  const [aiNewSlideLoading, setAiNewSlideLoading] = useState(false);
  const [aiEditOpen, setAiEditOpen] = useState(false);
  const [aiEditPrompt, setAiEditPrompt] = useState('');
  const [aiEditMode, setAiEditMode] = useState<'patch' | 'redraw'>('patch');
  const [aiEditLoading, setAiEditLoading] = useState(false);
  const [webImageModal, setWebImageModal] = useState<{
    open: boolean;
    mode: 'insert' | 'replace-element' | 'replace-bg';
    elementId?: string;
    initialQuery: string;
    orientation: ImageOrientation;
    title: string;
  }>({
    open: false,
    mode: 'insert',
    initialQuery: '',
    orientation: 'any',
    title: '联网搜索真实图片',
  });

  const refUploadInputRef = useRef<HTMLInputElement>(null);
  const insertImageInputRef = useRef<HTMLInputElement>(null);
  const addMenuContainerRef = useRef<HTMLDivElement>(null);
  const importRefAbortRef = useRef<AbortController | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (aiConfig) {
      setLocalAiConfig(aiConfig);
    }
  }, [aiConfig]);

  useEffect(() => {
    if (authEnabledProp !== undefined) return;
    let cancelled = false;
    fetch('/api/auth/me', { cache: 'no-store' })
      .then((r) => r.json() as Promise<AuthMeResponse>)
      .then((me) => {
        if (cancelled) return;
        const enabled = Boolean(me?.authEnabled);
        const authenticated = Boolean(me?.authenticated);
        const accessMode = me?.accessMode ?? 'required';
        const isGuest = Boolean(me?.isGuest);
        if (enabled && !authenticated && !isGuest && accessMode !== 'guest-byok') {
          redirectToLogin();
          return;
        }
        setFallbackAuth({
          authEnabled: enabled,
          user: authenticated ? (me?.user ?? null) : null,
          allowServerKeys: me?.allowServerKeys ?? !enabled,
        });
      })
      .catch(() => {
        // non-fatal fallback
      });
    return () => {
      cancelled = true;
    };
  }, [authEnabledProp]);

  useEffect(() => {
    setVlmBannerDismissed(false);
  }, [deck.id]);

  useEffect(() => {
    return () => {
      importRefAbortRef.current?.abort();
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  // Undo / Redo history + always-fresh deck ref for async handlers (prevents stale-closure overwrites!)
  const [past, setPast] = useState<DeckSpec[]>([]);
  const [future, setFuture] = useState<DeckSpec[]>([]);
  const lastHistoryPushRef = useRef<number>(0);
  const deckRef = useRef<DeckSpec>(deck);
  deckRef.current = deck;

  const safeIdx = Math.min(selectedIdx, Math.max(0, deck.slides.length - 1));
  const currentSlide = deck.slides[safeIdx];
  const isUiDark = uiTheme === 'dark';

  const hasAiVisualAnchors = Boolean(
    deck.designSystem.masterStyleAnchorUrl ||
      deck.designSystem.masterContentAnchorUrl ||
      (deck.designSystem.masterContentBgVariants &&
        deck.designSystem.masterContentBgVariants.length > 0),
  );
  const isPredominantlyFreeform =
    deck.slides.filter((s) => s.archetype === 'freeform-canvas').length >=
    Math.ceil(deck.slides.length / 2);

  const showToast = useCallback((msg: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(msg);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 4200);
  }, []);

  // Auto-Director camera while live building: follow active slide & lock out editing drawers
  useEffect(() => {
    if (!isLiveBuilding) return;
    const clampedIdx = Math.max(
      0,
      Math.min(liveBuild?.activeSlideIndex ?? 0, Math.max(0, deck.slides.length - 1)),
    );
    setSelectedIdx(clampedIdx);
    setSelectedIds([]);
    setShowOriginalOverlay(false);
    setInspectorOpen(false);
    setAddMenuOpen(false);
    setAiEditOpen(false);
    setAiNewSlideOpen(false);
    setNotesExpanded(false);
    setPresenting(false);
    const thumbEl = document.querySelector(`[data-testid="slide-thumb-${clampedIdx}"]`);
    if (thumbEl instanceof HTMLElement && typeof thumbEl.scrollIntoView === 'function') {
      thumbEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [isLiveBuilding, liveBuild?.activeSlideIndex, deck.slides.length]);

  // Clean unlock transition (live building -> interactive studio)
  const prevLiveBuildingRef = useRef(isLiveBuilding);
  useEffect(() => {
    const wasBuilding = prevLiveBuildingRef.current;
    prevLiveBuildingRef.current = isLiveBuilding;
    if (wasBuilding && !isLiveBuilding) {
      setPast([]);
      setFuture([]);
      setSelectedIdx(0);
      setSelectedIds([]);
      setShowOriginalOverlay(false);
      setZoomMode('fit');
      showToast(`已完成全部 ${deckRef.current.slides.length} 页 100% 原生可编辑构建`);
    }
  }, [isLiveBuilding, showToast]);

  const handleSaveStudioSettings = useCallback(
    (next: AiProviderConfig) => {
      setLocalAiConfig(next);
      try {
        const storageKey = getScopedAiConfigStorageKey(
          effectiveAuthEnabled,
          effectiveAuthUser?.id,
        );
        localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      onAiConfigChange?.(next);
      setStudioSettingsOpen(false);
      showToast('已保存 AI 视觉与生图设置，重新还原参考图即可解锁全风格高保真模式');
    },
    [effectiveAuthEnabled, effectiveAuthUser?.id, onAiConfigChange, showToast],
  );

  const handleOpenStudioSettings = useCallback(() => {
    if (onOpenSettings) {
      onOpenSettings();
      return;
    }
    setStudioSettingsOpen(true);
  }, [onOpenSettings]);

  const vlmBannerState = useMemo(() => {
    const vpa = deck.visualPlanAudit;
    const failedSlideAudit = deck.slides
      .map((s) => s.freeform?.vlmAudit)
      .find((a) => a?.qualityTier === 'vlm-failed' || a?.plannerStatus === 'failed');
    if (
      vpa?.qualityTier === 'vlm-failed' ||
      vpa?.status === 'failed' ||
      Boolean(failedSlideAudit)
    ) {
      const model =
        failedSlideAudit?.visionModelUsed ||
        vpa?.visionModelUsed ||
        localAiConfig.visionModel ||
        localAiConfig.llmModel ||
        '当前视觉模型';
      const errMsg =
        failedSlideAudit?.plannerError ||
        vpa?.error ||
        '视觉接口调用失败或所选模型不支持多模态看图';
      return { kind: 'vlm-failed' as const, model, errMsg };
    }
    return null;
  }, [deck.slides, deck.visualPlanAudit, localAiConfig.llmModel, localAiConfig.visionModel]);

  const handleClosePresent = useCallback(() => {
    setPresenting(false);
  }, []);

  // Switch selectedIdx cleanly resets element selection & original ghost overlay
  const selectSlide = (nextIdx: number) => {
    if (isLiveBuilding) return;
    setSelectedIdx(nextIdx);
    setSelectedIds([]);
    setShowOriginalOverlay(false);
  };

  // 2D fitScale calculation anchored on stage viewport dimensions
  useEffect(() => {
    const el = stageViewportRef.current;
    if (!el) return;
    const recalc = () => {
      const availW = el.clientWidth;
      const availH = el.clientHeight;
      if (availW <= 0 || availH <= 0) return;
      const s = Math.min((availW - 44) / 1280, (availH - 36) / 720, 1.4);
      setFitScale(Math.max(0.25, Number(s.toFixed(4))));
    };
    recalc();
    const obs = new ResizeObserver(recalc);
    obs.observe(el);
    return () => obs.disconnect();
  }, [inspectorOpen, notesExpanded, aiEditOpen, isLiveBuilding]);

  // Close "+ 添加页面" dropdown on outside click
  useEffect(() => {
    if (!addMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        addMenuContainerRef.current &&
        !addMenuContainerRef.current.contains(e.target as Node)
      ) {
        setAddMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [addMenuOpen]);

  const effectiveScale = isLiveBuilding || zoomMode === 'fit' ? fitScale : zoomMode;

  const commitDeckChange = useCallback(
    (next: DeckSpec, coalesce = true) => {
      if (isLiveBuilding) return;
      const now = Date.now();
      if (!coalesce || now - lastHistoryPushRef.current > 450) {
        setPast((prev) => [...prev.slice(-29), deck]);
        lastHistoryPushRef.current = now;
      }
      setFuture([]);
      onDeckChange(next);
    },
    [deck, onDeckChange, isLiveBuilding],
  );

  const handleUndo = useCallback(() => {
    if (isLiveBuilding || past.length === 0) return;
    const previous = past[past.length - 1];
    setPast((prev) => prev.slice(0, -1));
    setFuture((prev) => [deck, ...prev.slice(0, 29)]);
    onDeckChange(previous);
    showToast('已撤销上一步操作');
  }, [isLiveBuilding, past, deck, onDeckChange, showToast]);

  const handleRedo = useCallback(() => {
    if (isLiveBuilding || future.length === 0) return;
    const next = future[0];
    setFuture((prev) => prev.slice(1));
    setPast((prev) => [...prev.slice(-29), deck]);
    onDeckChange(next);
    showToast('已重做操作');
  }, [isLiveBuilding, future, deck, onDeckChange, showToast]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isLiveBuilding || presenting || studioSettingsOpen) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        const tag = (document.activeElement?.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea') return;
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        const tag = (document.activeElement?.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea') return;
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, isLiveBuilding, presenting, studioSettingsOpen]);

  const handleSlideChange = (updated: SlideSpec, coalesce = true) => {
    const nextSlides = deck.slides.map((s, i) => (i === safeIdx ? updated : s));
    commitDeckChange({ ...deck, slides: nextSlides }, coalesce);
  };

  const handleInlineEdit = useCallback(
    (path: string, value: string) => {
      if (!currentSlide) return;
      if (path === 'brandName') {
        const latest = deckRef.current;
        const nextMt = latest.designSystem.masterTemplate
          ? {
              ...latest.designSystem.masterTemplate,
              staticElements: latest.designSystem.masterTemplate.staticElements.map((el) =>
                el.id === 'mt_footer_brand_static' ||
                el.id === 'mc_ftr_brand' ||
                el.text?.includes('{{brandName}}')
                  ? { ...el, text: value, paragraphs: undefined }
                  : el,
              ),
            }
          : latest.designSystem.masterTemplate;
        commitDeckChange(
          {
            ...latest,
            designSystem: {
              ...latest.designSystem,
              brandName: value,
              masterTemplate: nextMt,
            },
          },
          false,
        );
        return;
      }
      const updated = applyInlineEditPath(currentSlide, path, value);
      const nextSlides = deck.slides.map((s, i) => (i === safeIdx ? updated : s));
      commitDeckChange({ ...deck, slides: nextSlides }, false);
    },
    [currentSlide, deck, safeIdx, commitDeckChange],
  );

  const ensureEditableMasterTemplate = useCallback(
    (baseDeck: DeckSpec, slide: SlideSpec): MasterTemplateSpec => {
      const existing = baseDeck.designSystem.masterTemplate;
      if (
        existing &&
        (existing.staticElements.length > 0 ||
          existing.dynamicElements.length > 0 ||
          existing.progressBar)
      ) {
        return JSON.parse(JSON.stringify(existing)) as MasterTemplateSpec;
      }
      return materializeDefaultMasterTemplate(slide, baseDeck.designSystem, baseDeck.title);
    },
    [],
  );

  const handleUpdateDesignSystem = useCallback(
    (updater: (prev: DesignSystem) => DesignSystem, coalesce = true) => {
      const latest = deckRef.current;
      const nextDs = updater(latest.designSystem);
      commitDeckChange({ ...latest, designSystem: nextDs }, coalesce);
    },
    [commitDeckChange],
  );

  const handleMasterChromeTextCommit = useCallback(
    (elId: string, nextText: string) => {
      const latest = deckRef.current;
      const slide = latest.slides[safeIdx];
      if (!slide) return;
      const mt = ensureEditableMasterTemplate(latest, slide);
      const findRaw = () =>
        mt.dynamicElements.find((e) => e.id === elId) ||
        mt.staticElements.find((e) => e.id === elId);
      const rawEl = findRaw();
      const rawText = rawEl?.text || '';

      const isKicker =
        elId === 'mt_header_kicker' ||
        elId === 'mc_hdr_kicker' ||
        rawText.includes('{{kicker}}');
      const isHeaderRight =
        elId === 'mt_header_deck_title' ||
        elId === 'mt_header_right' ||
        elId === 'mc_hdr_title' ||
        rawText.includes('{{deckTitle}}') ||
        rawText.includes('{{headerRight}}');
      const isPageNum =
        elId === 'mt_footer_page_num' ||
        elId === 'mc_ftr_page' ||
        elId === 'mt_header_index' ||
        rawText.includes('{{pageNumber}}') ||
        rawText.includes('{{slideIndexPadded}}');
      const isBrand =
        elId === 'mt_footer_brand_static' ||
        elId === 'mc_ftr_brand' ||
        rawText.includes('{{brandName}}');

      if (isKicker) {
        const nextSlides = latest.slides.map((s, i) =>
          i === safeIdx ? { ...s, kicker: nextText } : s,
        );
        commitDeckChange({ ...latest, slides: nextSlides }, false);
        showToast('已更新本页页眉角标');
        return;
      }

      if (isHeaderRight) {
        const nextSlides = latest.slides.map((s, i) =>
          i === safeIdx ? { ...s, headerRight: nextText } : s,
        );
        commitDeckChange({ ...latest, slides: nextSlides }, false);
        showToast('已更新本页页眉右侧文案');
        return;
      }

      if (isPageNum) {
        const nextSlides = latest.slides.map((s, i) =>
          i === safeIdx ? { ...s, pageNumberLabel: nextText } : s,
        );
        commitDeckChange({ ...latest, slides: nextSlides }, false);
        showToast('已更新本页页码文案');
        return;
      }

      const patchTextEl = (el: FreeformElement): FreeformElement => {
        if (el.id !== elId) return el;
        const nextParas =
          el.paragraphs && el.paragraphs.length === 1 && el.paragraphs[0].runs.length === 1
            ? [
                {
                  ...el.paragraphs[0],
                  runs: [{ ...el.paragraphs[0].runs[0], text: nextText }],
                },
              ]
            : undefined;
        return {
          ...el,
          text: nextText,
          ...(nextParas ? { paragraphs: nextParas } : { paragraphs: undefined }),
        };
      };

      const nextMt: MasterTemplateSpec = {
        ...mt,
        staticElements: mt.staticElements.map(patchTextEl),
        dynamicElements: mt.dynamicElements.map(patchTextEl),
      };

      commitDeckChange(
        {
          ...latest,
          designSystem: {
            ...latest.designSystem,
            ...(isBrand ? { brandName: nextText } : {}),
            masterTemplate: nextMt,
          },
        },
        false,
      );
      showToast(isBrand ? '已同步更新整套文稿页脚品牌署名' : '已更新母版文案');
    },
    [safeIdx, ensureEditableMasterTemplate, commitDeckChange, showToast],
  );

  const handleMasterChromePatch = useCallback(
    (elId: string, patch: Partial<FreeformElement>, coalesce = true) => {
      const latest = deckRef.current;
      const slide = latest.slides[safeIdx];
      if (!slide) return;
      const mt = ensureEditableMasterTemplate(latest, slide);

      if (
        (elId === 'mt_pb_track' ||
          elId === 'mt_pb_fill' ||
          elId === 'mc_ftr_pb_track' ||
          elId === 'mc_ftr_pb_fill') &&
        mt.progressBar
      ) {
        const pb = { ...mt.progressBar };
        if (patch.x !== undefined) pb.x = patch.x;
        if (patch.y !== undefined) pb.y = patch.y;
        if (patch.w !== undefined && (elId === 'mt_pb_track' || elId === 'mc_ftr_pb_track')) {
          pb.w = Math.max(40, patch.w);
        }
        if (patch.h !== undefined) pb.h = Math.max(1, Math.min(12, patch.h));
        if (patch.fillHex) pb.fillColorHex = patch.fillHex;
        commitDeckChange(
          {
            ...latest,
            designSystem: {
              ...latest.designSystem,
              masterTemplate: { ...mt, progressBar: pb },
            },
          },
          coalesce,
        );
        return;
      }

      const applyPatch = (el: FreeformElement): FreeformElement => {
        if (el.id !== elId) return el;
        const merged: FreeformElement = { ...el, ...patch };
        if (
          merged.paragraphs &&
          merged.paragraphs.length > 0 &&
          (patch.fontSizePx !== undefined || patch.colorHex !== undefined)
        ) {
          merged.paragraphs = merged.paragraphs.map((p) => ({
            ...p,
            runs: p.runs.map((r) => ({
              ...r,
              ...(patch.fontSizePx !== undefined ? { fontSizePx: patch.fontSizePx } : {}),
              ...(patch.colorHex !== undefined ? { colorHex: patch.colorHex } : {}),
            })),
          }));
        }
        return merged;
      };

      const nextMt: MasterTemplateSpec = {
        ...mt,
        staticElements: mt.staticElements.map(applyPatch),
        dynamicElements: mt.dynamicElements.map(applyPatch),
      };
      commitDeckChange(
        {
          ...latest,
          designSystem: {
            ...latest.designSystem,
            masterTemplate: nextMt,
          },
        },
        coalesce,
      );
    },
    [safeIdx, ensureEditableMasterTemplate, commitDeckChange],
  );

  const handleMasterChromeDelete = useCallback(
    (elId: string) => {
      const latest = deckRef.current;
      const slide = latest.slides[safeIdx];
      if (!slide) return;
      const mt = ensureEditableMasterTemplate(latest, slide);

      if (
        elId === 'mt_pb_track' ||
        elId === 'mt_pb_fill' ||
        elId === 'mc_ftr_pb_track' ||
        elId === 'mc_ftr_pb_fill'
      ) {
        const nextMt: MasterTemplateSpec = { ...mt, progressBar: undefined };
        commitDeckChange(
          {
            ...latest,
            designSystem: {
              ...latest.designSystem,
              masterChrome: { ...latest.designSystem.masterChrome, showProgressBar: false },
              masterTemplate: nextMt,
            },
          },
          false,
        );
        showToast('已隐藏母版进度条（Ctrl+Z 可撤销）');
        return;
      }

      const nextMt: MasterTemplateSpec = {
        ...mt,
        staticElements: mt.staticElements.filter((e) => e.id !== elId),
        dynamicElements: mt.dynamicElements.filter((e) => e.id !== elId),
      };
      commitDeckChange(
        {
          ...latest,
          designSystem: {
            ...latest.designSystem,
            masterTemplate: nextMt,
          },
        },
        false,
      );
      showToast('已从母版中移除该页眉/页脚元素（Ctrl+Z 可撤销）');
    },
    [safeIdx, ensureEditableMasterTemplate, commitDeckChange, showToast],
  );

  const handleDetachMasterChrome = useCallback(
    (focusElId?: string) => {
      const latest = deckRef.current;
      const slide = latest.slides[safeIdx];
      if (!slide || slide.archetype !== 'freeform-canvas') return;
      const resolved = resolveMasterTemplateElements(
        slide,
        latest.designSystem,
        safeIdx,
        latest.slides.length,
        latest.title,
      );
      if (resolved.allElements.length === 0) return;

      const ts = Date.now().toString(36);
      const existingEls = slide.freeform?.elements || [];
      const maxZ = existingEls.reduce((m, e) => Math.max(m, e.zIndex ?? 1), 15);
      let newFocusId: string | null = null;
      const detached: FreeformElement[] = resolved.allElements.map((cel, idx) => {
        const nextId = `chrome_${cel.id}_${ts}`;
        if (focusElId && cel.id === focusElId) {
          newFocusId = nextId;
        }
        return {
          ...JSON.parse(JSON.stringify(cel)),
          id: nextId,
          name:
            cel.name ||
            (cel.y + cel.h / 2 < 360 ? `页眉元素_${idx + 1}` : `页脚元素_${idx + 1}`),
          zIndex: maxZ + 1 + idx,
        };
      });

      const updatedSlide: SlideSpec = {
        ...slide,
        masterChrome: 'hide',
        freeform: {
          backgroundColor: latest.designSystem.palette.bg,
          ...slide.freeform,
          elements: [...existingEls, ...detached],
        },
      };
      const nextSlides = latest.slides.map((s, i) => (i === safeIdx ? updatedSlide : s));
      commitDeckChange({ ...latest, slides: nextSlides }, false);
      if (newFocusId) {
        setSelectedIds([newFocusId]);
      }
      showToast('已将本页页眉页脚拆分为独立可编辑图层，支持自由拖动、改字与样式精修');
    },
    [safeIdx, commitDeckChange, showToast],
  );

  const handleUnlockFreeform = async () => {
    if (!currentSlide || currentSlide.archetype === 'freeform-canvas') return;
    setUnlocking(true);
    try {
      const res = await fetch('/api/render/to-freeform', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slide: currentSlide,
          designSystem: deck.designSystem,
          slideIndex: safeIdx,
          totalSlides: deck.slides.length,
          deckTitle: deck.title,
          assets: deck.assets,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) throw new Error(data.error || '转换自由图层失败');
      handleSlideChange(data.slide, false);
      setSelectedIds([]);
      showToast('已解锁为自由多层画布！支持多选框选、对齐吸附与组合移动');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '转换失败');
    } finally {
      setUnlocking(false);
    }
  };

  const handleImportRefSlide = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isLiveBuilding) {
      e.target.value = '';
      return;
    }
    const file = e.target.files?.[0];
    if (!file) return;
    if (importingRefSlide || importRefAbortRef.current) {
      e.target.value = '';
      return;
    }
    setAddMenuOpen(false);
    const pdf = isPdfFile(file);
    if (!pdf && !isSupportedRasterImageFile(file)) {
      showToast('仅支持 PNG、JPG、WebP 等位图图片或 PDF 文档（不支持 SVG）');
      e.target.value = '';
      return;
    }
    if (file.size === 0) {
      showToast('所选文件为空，请重新选择');
      e.target.value = '';
      return;
    }
    if (pdf && file.size > 40 * 1024 * 1024) {
      showToast('PDF 文件大小请控制在 40MB 以内');
      e.target.value = '';
      return;
    }
    if (!pdf && file.size > 20 * 1024 * 1024) {
      showToast('单张参考图大小请控制在 20MB 以内');
      e.target.value = '';
      return;
    }
    const targetSlideId = currentSlide?.id;
    const targetIdx = safeIdx;
    const controller = new AbortController();
    importRefAbortRef.current = controller;
    setImportingRefSlide(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('reconstructMode', 'vlm-decompile');
      fd.append('gridLayout', 'auto');
      fd.append('enableWebSearch', 'true');
      fd.append(
        'applyMasterChrome',
        deckRef.current.designSystem.masterChrome?.enabled ? 'true' : 'false',
      );
      fd.append('skipSave', 'true');
      if (localAiConfig) {
        fd.append('aiConfig', JSON.stringify(localAiConfig));
      }
      const res = await fetch('/api/reconstruct/image', {
        method: 'POST',
        body: fd,
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (controller.signal.aborted) return;
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) {
        if (data.code === 'VISION_KEY_REQUIRED') {
          handleOpenStudioSettings();
        }
        throw new Error(data.error || '参考图还原失败');
      }
      const rawImported: SlideSpec[] = data.deck?.slides || [];
      const importStamp = Date.now().toString(36);
      const importedSlides: SlideSpec[] = rawImported.map((slide, idx) => ({
        ...slide,
        id: `recon_import_${importStamp}_${idx + 1}`,
      }));
      if (importedSlides.length > 0) {
        // Splice into latest deckRef.current so concurrent edits made during import are NEVER lost!
        const latestDeck = deckRef.current;
        const matchIdx = targetSlideId
          ? latestDeck.slides.findIndex((s) => s.id === targetSlideId)
          : -1;
        const insertAfterIdx =
          matchIdx !== -1
            ? matchIdx
            : Math.min(targetIdx, Math.max(0, latestDeck.slides.length - 1));
        const nextSlides = [...latestDeck.slides];
        nextSlides.splice(insertAfterIdx + 1, 0, ...importedSlides);
        commitDeckChange({ ...latestDeck, slides: nextSlides }, false);
        selectSlide(insertAfterIdx + 1);
        showToast(`已还原参考图并插入 ${importedSlides.length} 页可编辑画布`);
      } else {
        showToast('未解析到可插入的参考图页面，请重试');
      }
    } catch (err) {
      const isAbort =
        controller.signal.aborted ||
        ((err instanceof DOMException || err instanceof Error) && err.name === 'AbortError');
      if (!isAbort) {
        showToast(err instanceof Error ? err.message : '参考图还原失败');
      }
    } finally {
      if (importRefAbortRef.current === controller) {
        importRefAbortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setImportingRefSlide(false);
      }
      e.target.value = '';
    }
  };

  // Theme / Master Palette switch: NEVER overwrite existing AI raster anchors or variant pools!
  const handleSwitchTheme = (themeId: ThemeId) => {
    const prevDs = deck.designSystem;
    const nextDs = cloneThemePreset(themeId, {
      brandName: prevDs.brandName,
      brandLogoDataUrl: prevDs.brandLogoDataUrl,
      customStylePrompt: prevDs.customStylePrompt,
    });
    nextDs.deckTitle = deck.title;
    nextDs.visualMotifs = prevDs.visualMotifs;
    nextDs.masterChrome = prevDs.masterChrome;
    nextDs.masterTemplate = rethemeMasterTemplateForThemeSwitch(
      prevDs.masterTemplate,
      prevDs,
      nextDs,
    );
    nextDs.storyboardGridUrl = prevDs.storyboardGridUrl;
    nextDs.masterStyleAnchorUrl = prevDs.masterStyleAnchorUrl;
    nextDs.masterContentAnchorUrl = prevDs.masterContentAnchorUrl;
    nextDs.masterContentBgVariants = prevDs.masterContentBgVariants;

    const isRasterDataUrl = (url?: string) =>
      Boolean(url && /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(url));

    const preserveAiBg = hasAiVisualAnchors || isRasterDataUrl(prevDs.masterCoverBg);
    if (preserveAiBg) {
      nextDs.masterCoverBg = prevDs.masterCoverBg;
      nextDs.masterContentBg = isRasterDataUrl(prevDs.masterContentBg)
        ? prevDs.masterContentBg
        : prevDs.masterContentBg || svgToDataUrl(buildMasterContentArtSvg(nextDs, deck.id));
    } else {
      nextDs.masterCoverBg = svgToDataUrl(buildMasterCoverArtSvg(nextDs, deck.id));
      nextDs.masterContentBg = svgToDataUrl(buildMasterContentArtSvg(nextDs, deck.id));
    }

    const rethemedSlides = rethemeFreeformSlidesForThemeSwitch(
      deck.slides,
      prevDs,
      nextDs,
    );

    commitDeckChange(
      {
        ...deck,
        themeId,
        designSystem: nextDs,
        slides: rethemedSlides,
      },
      false,
    );

    showToast(
      preserveAiBg
        ? `已切换母版色板与琉璃质感为「${nextDs.name}」（保留原有 AI 底图）`
        : `已切换整套设计系统为「${nextDs.name}」`,
    );
  };

  const insertSlideAfterCurrent = (newSlide: SlideSpec, toastMsg: string) => {
    const nextSlides = [...deck.slides];
    nextSlides.splice(safeIdx + 1, 0, newSlide);
    commitDeckChange({ ...deck, slides: nextSlides }, false);
    selectSlide(safeIdx + 1);
    showToast(toastMsg);
  };

  const handleAddBlankFreeform = () => {
    setAddMenuOpen(false);
    const ts = Date.now().toString(36);
    const bgUrl =
      deck.designSystem.masterContentBgVariants?.[0] || deck.designSystem.masterContentBg;
    const blank: SlideSpec = {
      id: `slide_${ts}`,
      archetype: 'freeform-canvas',
      sourceArchetype: 'bento-grid',
      masterChrome: 'show',
      kicker: `SECTION ${String(deck.slides.length + 1).padStart(2, '0')}`,
      title: '空白自由画布页',
      freeform: {
        backgroundColor: deck.designSystem.palette.bg,
        ...(bgUrl ? { backgroundDataUrl: bgUrl } : {}),
        elements: [
          {
            id: `blank_title_${ts}`,
            name: '页面主标题',
            kind: 'text',
            x: 54,
            y: 66,
            w: 840,
            h: 52,
            zIndex: 10,
            opacity: 1,
            text: '点击输入本页主标题',
            fontSizePx: 32,
            bold: true,
            colorHex: deck.designSystem.palette.textPrimary,
            align: 'left',
            valign: 'top',
          },
        ],
      },
    };
    insertSlideAfterCurrent(blank, '已插入沿用当前母版底图的空白自由画布');
  };

  const handleAddStructuredSlide = (arch: 'data-chart' | 'comparison-matrix' | 'bento-grid') => {
    setAddMenuOpen(false);
    const ts = Date.now().toString(36);
    if (arch === 'data-chart') {
      insertSlideAfterCurrent(
        {
          id: `slide_${ts}`,
          archetype: 'data-chart',
          kicker: 'DATA INSIGHT',
          title: '核心指标趋势分析',
          subtitle: '可点击右侧属性面板编辑原生图表系列与坐标轴数据',
          chart: {
            type: 'bar',
            title: '季度增长趋势',
            labels: ['Q1', 'Q2', 'Q3', 'Q4'],
            series: [
              { name: '实际达成', values: [42, 68, 94, 136] },
              { name: '预期目标', values: [38, 60, 85, 118] },
            ],
            unit: '万',
          },
          items: [
            { tag: '01', title: '同比增速 +48%', description: '导出后仍为 PowerPoint / WPS 原生柱状图' },
            { tag: '02', title: '双击即改数', description: '图表与右侧数据表格实时双向同步' },
          ],
        },
        '已新建原生可编辑图表页',
      );
      return;
    }

    if (arch === 'comparison-matrix') {
      insertSlideAfterCurrent(
        {
          id: `slide_${ts}`,
          archetype: 'comparison-matrix',
          kicker: 'COMPARISON',
          title: '多维方案对比评估',
          subtitle: '导出为原生 OOXML 表格，单元格文字与颜色可直接修改',
          table: {
            headers: ['评估维度', '传统方案', '升级推荐方案'],
            rows: [
              ['风格一致性', '跨页色彩易漂移', '双锚点 + 共享资产锁定'],
              ['修改自由度', '整图无法拆改', '逐元素矢量与文字可改'],
              ['汇报兼容度', '仅静态预览', 'PowerPoint / WPS 全兼容'],
            ],
            highlightCol: 2,
          },
        },
        '已新建原生可编辑对比表格页',
      );
      return;
    }

    insertSlideAfterCurrent(
      {
        id: `slide_${ts}`,
        archetype: 'bento-grid',
        kicker: 'NEW SECTION',
        title: '新增业务核心亮点',
        subtitle: '点击画布文字直接修改，或点击「解锁自由拖拽图层」自由排版',
        items: [
          { tag: '01', title: '核心能力一', description: '简洁说明核心价值与业务成果', highlight: true },
          { tag: '02', title: '核心能力二', description: '用结构化卡片呈现关键支撑' },
          { tag: '03', title: '核心能力三', description: '导出后每个元素均可二次编辑' },
        ],
      },
      '已新建 Bento 卡片页',
    );
  };

  const handleAiCreateSlide = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aiNewSlidePrompt.trim()) return;
    setAiNewSlideLoading(true);
    try {
      const res = await fetch('/api/ai/edit-slide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create-slide',
          instruction: aiNewSlidePrompt.trim(),
          deckTitle: deck.title,
          designSystem: deck.designSystem,
          slideIndex: safeIdx + 1,
          totalSlides: deck.slides.length,
          creationMode: deck.creationMode,
          assets: deck.assets,
          aiConfig: localAiConfig,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) throw new Error(data.error || 'AI 生成新页失败');
      if (data.slide) {
        insertSlideAfterCurrent(data.slide, data.summary || '已延续本套风格生成新页');
        setAiNewSlideOpen(false);
        setAiNewSlidePrompt('');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '生成新页失败');
    } finally {
      setAiNewSlideLoading(false);
    }
  };

  const handleAiEditSlide = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentSlide || !aiEditPrompt.trim()) return;
    const targetSlideId = currentSlide.id;
    const targetIdx = safeIdx;
    setAiEditLoading(true);
    try {
      const res = await fetch('/api/ai/edit-slide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'edit-slide',
          instruction: aiEditPrompt.trim(),
          mode: aiEditMode,
          slide: currentSlide,
          deckTitle: deck.title,
          designSystem: deck.designSystem,
          slideIndex: targetIdx,
          totalSlides: deck.slides.length,
          creationMode: deck.creationMode,
          assets: deck.assets,
          aiConfig: localAiConfig,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) throw new Error(data.error || 'AI 改本页失败');
      if (data.slide) {
        // Patch against latest deckRef.current by slide id so concurrent slide insertions/undos are NEVER clobbered!
        const latestDeck = deckRef.current;
        const matchIdx = latestDeck.slides.findIndex((s) => s.id === targetSlideId);
        const patchIdx = matchIdx !== -1 ? matchIdx : Math.min(targetIdx, latestDeck.slides.length - 1);
        const nextSlides = latestDeck.slides.map((s, i) => (i === patchIdx ? data.slide : s));
        commitDeckChange({ ...latestDeck, slides: nextSlides }, false);
        setSelectedIds([]);
        setAiEditOpen(false);
        setAiEditPrompt('');
        showToast(data.summary || '已完成本页局部调整');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'AI 修改失败');
    } finally {
      setAiEditLoading(false);
    }
  };

  const handleDuplicateSlide = (idx: number) => {
    const srcSlide = deck.slides[idx];
    const idPrefix =
      srcSlide.id.startsWith('recon_') ||
      srcSlide.id.startsWith('grid_slide_') ||
      srcSlide.id.startsWith('vlm_')
        ? 'recon_slide'
        : 'slide';
    const clone: SlideSpec = {
      ...JSON.parse(JSON.stringify(srcSlide)),
      id: `${idPrefix}_${Date.now().toString(36)}`,
    };
    const nextSlides = [...deck.slides];
    nextSlides.splice(idx + 1, 0, clone);
    commitDeckChange({ ...deck, slides: nextSlides }, false);
    selectSlide(idx + 1);
  };

  const handleMoveSlide = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= deck.slides.length) return;
    const nextSlides = [...deck.slides];
    const [moved] = nextSlides.splice(idx, 1);
    nextSlides.splice(target, 0, moved);
    commitDeckChange({ ...deck, slides: nextSlides }, false);
    selectSlide(target);
  };

  const handleDeleteSlide = (idx: number) => {
    if (deck.slides.length <= 1) return;
    const nextSlides = deck.slides.filter((_, i) => i !== idx);
    commitDeckChange({ ...deck, slides: nextSlides }, false);
    selectSlide(Math.max(0, Math.min(safeIdx, nextSlides.length - 1)));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await fetch(`/api/decks/${deck.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deck }),
      });
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) throw new Error(data.error || '保存失败');
      if (data.deck) onDeckChange(data.deck);
      showToast('已保存到本地文稿库');
    } catch {
      showToast('保存出错，请重试');
    } finally {
      setSaving(false);
    }
  };

  const triggerDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleExportPptx = async () => {
    setExportingPptx(true);
    try {
      const res = await fetch('/api/export/pptx', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deck }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (checkAuthRequiredResponse(res, err)) return;
        throw new Error(err.error || '导出 PPTX 失败');
      }
      const fixed = res.headers.get('X-Layout-Overflow-Fixed') || '0';
      const blob = await res.blob();
      triggerDownload(blob, `${deck.title || 'SlideCraft'}.pptx`);
      showToast(
        `导出成功！兼容 PowerPoint / WPS / Keynote 原生编辑（自动修溢出 ${fixed} 处）`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出失败');
    } finally {
      setExportingPptx(false);
    }
  };

  const handleExportTemplatePptx = async () => {
    if (!activeTemplateId) return;
    setExportingTemplate(true);
    try {
      const res = await fetch('/api/export/pptx-template', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deck, templateId: activeTemplateId }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (checkAuthRequiredResponse(res, err)) return;
        throw new Error(err.error || '套用母版导出失败');
      }
      const blob = await res.blob();
      triggerDownload(blob, `${deck.title || 'SlideCraft'}-企业母版.pptx`);
      showToast(`已成功套用企业母版「${activeTemplateName || activeTemplateId}」导出 .pptx`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '母版导出失败');
    } finally {
      setExportingTemplate(false);
    }
  };

  const handleExportPdf = async () => {
    setExportingPdf(true);
    try {
      const res = await fetch('/api/export/pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deck }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (checkAuthRequiredResponse(res, err)) return;
        throw new Error(err.error || '导出 PDF 失败');
      }
      const blob = await res.blob();
      triggerDownload(blob, `${deck.title || 'SlideCraft'}.pdf`);
      showToast('16:9 高清 PDF 导出成功');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出 PDF 失败');
    } finally {
      setExportingPdf(false);
    }
  };

  // Freeform quick toolbar insertion helpers
  const ff = currentSlide?.freeform || {
    backgroundColor: deck.designSystem.palette.bg,
    elements: [],
  };
  const ffElements = useMemo(() => ff.elements || [], [ff.elements]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedFreeformEls = useMemo(
    () => ffElements.filter((el) => selectedSet.has(el.id)),
    [ffElements, selectedSet],
  );
  const singleSelectedEl =
    selectedFreeformEls.length === 1 ? selectedFreeformEls[0] : null;
  const freeformChartEl = useMemo(
    () => ffElements.find((e) => e.kind === 'chart') || null,
    [ffElements],
  );
  const freeformTableEl = useMemo(
    () => ffElements.find((e) => e.kind === 'table') || null,
    [ffElements],
  );

  const openDataEditor = useCallback(
    (section: 'chart' | 'table') => {
      if (currentSlide?.archetype === 'freeform-canvas') {
        const targetEl =
          selectedFreeformEls.find((e) => e.kind === section) ||
          (section === 'chart' ? freeformChartEl : freeformTableEl);
        if (targetEl) {
          setSelectedIds([targetEl.id]);
        }
      }
      setInspectorOpen(true);
      setInspectorFocus({ section, ts: Date.now() });
    },
    [currentSlide?.archetype, freeformChartEl, freeformTableEl, selectedFreeformEls],
  );

  const updateFreeformEls = (nextEls: FreeformElement[], coalesce = false) => {
    if (!currentSlide) return;
    handleSlideChange(
      {
        ...currentSlide,
        freeform: {
          ...ff,
          elements: nextEls,
        },
      },
      coalesce,
    );
  };

  const updateSingleFreeform = (id: string, patch: Partial<FreeformElement>, coalesce = false) => {
    updateFreeformEls(
      ffElements.map((e) => (e.id === id ? { ...e, ...patch } : e)),
      coalesce,
    );
  };

  const addTextBox = () => {
    if (!currentSlide) return;
    const maxZ = ffElements.reduce((m, e) => Math.max(m, e.zIndex ?? 1), 0);
    const id = `txt_${Date.now().toString(36)}`;
    const next: FreeformElement = {
      id,
      name: '新建文本框',
      kind: 'text',
      x: 120,
      y: 120,
      w: 420,
      h: 72,
      zIndex: maxZ + 1,
      opacity: 1,
      text: '双击直接编辑这段文字',
      fontSizePx: 26,
      bold: true,
      colorHex: deck.designSystem.palette.textPrimary,
      align: 'left',
      valign: 'top',
      lineHeightRatio: 1.3,
    };
    updateFreeformEls([...ffElements, next], false);
    setSelectedIds([id]);
  };

  const addShapeCard = () => {
    if (!currentSlide) return;
    const maxZ = ffElements.reduce((m, e) => Math.max(m, e.zIndex ?? 1), 0);
    const id = `shp_${Date.now().toString(36)}`;
    const next: FreeformElement = {
      id,
      name: '矢量卡片',
      kind: 'shape',
      shapeKind: 'roundRect',
      x: 160,
      y: 220,
      w: 360,
      h: 180,
      zIndex: maxZ + 1,
      opacity: 0.92,
      fillHex: deck.designSystem.palette.surfaceAlt,
      borderHex: deck.designSystem.palette.accent,
      borderWidthPx: 1,
      radiusPx: 16,
    };
    updateFreeformEls([...ffElements, next], false);
    setSelectedIds([id]);
  };

  const addConnectorArrow = () => {
    if (!currentSlide) return;
    const maxZ = ffElements.reduce((m, e) => Math.max(m, e.zIndex ?? 1), 0);
    const id = `conn_${Date.now().toString(36)}`;
    const next: FreeformElement = {
      id,
      name: '连接箭头',
      kind: 'connector',
      x: 420,
      y: 340,
      w: 180,
      h: 24,
      zIndex: maxZ + 1,
      opacity: 1,
      colorHex: deck.designSystem.palette.accent,
      borderHex: deck.designSystem.palette.accent,
      borderWidthPx: 2.5,
      lineStyle: 'solid',
      lineDirection: 'horizontal',
      startArrow: 'none',
      endArrow: 'triangle',
    };
    updateFreeformEls([...ffElements, next], false);
    setSelectedIds([id]);
  };

  const handleInsertImageLayer = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isLiveBuilding) {
      e.target.value = '';
      return;
    }
    const file = e.target.files?.[0];
    if (!file || !currentSlide) return;
    e.target.value = '';
    const reader = new FileReader();
    reader.onload = () => {
      const maxZ = ffElements.reduce((m, el) => Math.max(m, el.zIndex ?? 1), 0);
      const id = `img_${Date.now().toString(36)}`;
      const next: FreeformElement = {
        id,
        name: file.name.slice(0, 20),
        kind: 'image',
        x: 680,
        y: 140,
        w: 420,
        h: 320,
        zIndex: maxZ + 1,
        opacity: 1,
        src: String(reader.result || ''),
        fit: 'contain',
        radiusPx: 14,
      };
      updateFreeformEls([...ffElements, next], false);
      setSelectedIds([id]);
    };
    reader.readAsDataURL(file);
  };

  const handleGroupSelected = () => {
    const unlocked = selectedFreeformEls.filter((e) => !e.locked);
    if (unlocked.length < 2) return;
    const gid = `grp_${Date.now().toString(36)}`;
    const ids = new Set(unlocked.map((e) => e.id));
    updateFreeformEls(
      ffElements.map((e) => (ids.has(e.id) ? { ...e, groupId: gid } : e)),
      false,
    );
    showToast(`已组合 ${unlocked.length} 个图层（支持一键整体拖拽）`);
  };

  const handleUngroupSelected = () => {
    updateFreeformEls(
      ffElements.map((e) =>
        selectedSet.has(e.id) ? { ...e, groupId: undefined } : e,
      ),
      false,
    );
    showToast('已取消图层组合');
  };

  const handleZoomStep = (delta: number) => {
    const cur = effectiveScale;
    const next = Math.max(0.4, Math.min(1.5, Number((cur + delta).toFixed(2))));
    const snap: ZoomMode[] = [0.5, 0.75, 1, 1.25];
    const match = snap.find((z) => typeof z === 'number' && Math.abs(z - next) <= 0.04);
    setZoomMode(match || (delta > 0 ? 1 : 0.75));
  };

  const isCurrentSlideReconstructedRef = Boolean(
    deck.id.startsWith('grid_') ||
      deck.id.startsWith('vlm_') ||
      deck.id.startsWith('recon_') ||
      currentSlide?.id.startsWith('grid_slide_') ||
      currentSlide?.id.startsWith('recon_') ||
      currentSlide?.id.startsWith('vlm_'),
  );

  // Unified Apple Porcelain (Light) & Titanium Graphite (Dark) Studio controls
  const topBtnCls =
    'inline-flex h-8 items-center gap-1.5 rounded-full border border-black/[0.08] bg-[#F5F5F7]/90 px-3 text-xs font-medium text-[#1D1D1F] transition hover:bg-[#EAEAEF] active:scale-[0.98] disabled:opacity-35 dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:hover:bg-[#26262A]';
  const topIconBtnCls =
    'inline-flex h-8 w-8 items-center justify-center rounded-full border border-black/[0.08] bg-[#F5F5F7]/90 text-[#1D1D1F] transition hover:bg-[#EAEAEF] active:scale-[0.97] disabled:opacity-35 dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:hover:bg-[#26262A]';
  const floatingIslandCls =
    'flex flex-wrap items-center gap-0.5 rounded-full border border-black/[0.08] bg-white/90 px-1.5 py-1 shadow-[0_2px_12px_rgba(0,0,0,0.05),0_1px_2px_rgba(0,0,0,0.03)] backdrop-blur-xl dark:border-white/[0.09] dark:bg-[#141416]/90 dark:shadow-[0_4px_20px_rgba(0,0,0,0.5)]';
  const toolbarBtnCls =
    'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium text-[#1D1D1F] transition hover:bg-black/[0.055] active:scale-[0.98] disabled:opacity-40 dark:text-[#F5F5F7] dark:hover:bg-white/[0.09]';
  const toolbarTintBtnCls =
    'inline-flex items-center gap-1.5 rounded-full bg-[#0071E3]/10 px-2.5 py-1 text-[11.5px] font-medium text-[#0071E3] transition hover:bg-[#0071E3]/15 disabled:opacity-45 dark:bg-[#0A84FF]/15 dark:text-[#0A84FF] dark:hover:bg-[#0A84FF]/25';
  const toolbarActiveBtnCls =
    'inline-flex items-center gap-1.5 rounded-full bg-[#0071E3] px-3 py-1 text-[11.5px] font-medium text-white shadow-[0_1px_4px_rgba(0,113,227,0.3)] transition hover:bg-[#0077ED] dark:bg-[#0A84FF] dark:text-white dark:hover:bg-[#2997FF]';
  const toolbarSelectCls =
    'rounded-full border border-black/[0.08] bg-[#F5F5F7] px-2.5 py-1 text-[11px] font-medium text-[#1D1D1F] outline-none transition hover:bg-[#EAEAEF] dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:hover:bg-[#26262A]';
  const footerIconBtnCls =
    'inline-flex h-7 w-7 items-center justify-center rounded-full border border-black/[0.08] bg-[#F5F5F7] text-[#1D1D1F] transition hover:bg-[#EAEAEF] disabled:opacity-35 dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:hover:bg-[#26262A]';
  const hasFreeformContextCluster = Boolean(
    (singleSelectedEl &&
      (singleSelectedEl.kind === 'shape' ||
        singleSelectedEl.kind === 'text' ||
        (singleSelectedEl.kind === 'image' &&
          (singleSelectedEl.assetRef || singleSelectedEl.imageSource === 'web')))) ||
      freeformChartEl ||
      freeformTableEl ||
      selectedFreeformEls.length >= 2,
  );
  const stageW = Math.max(320, Math.round(1280 * effectiveScale));
  const stageH = Math.max(180, Math.round(720 * effectiveScale));
  const livePercent = Math.max(0, Math.min(100, Math.round(liveBuild?.percent ?? 0)));
  const liveActiveSlideIdx = Math.max(
    0,
    Math.min(liveBuild?.activeSlideIndex ?? safeIdx, Math.max(0, deck.slides.length - 1)),
  );
  const liveDoneCount = isLiveBuilding
    ? deck.slides.reduce(
        (acc, _, idx) => acc + (liveBuild?.slideStates?.[idx]?.stage === 'done' ? 1 : 0),
        0,
      )
    : deck.slides.length;
  const curLiveStage: SlideLiveStage | undefined = isLiveBuilding
    ? liveBuild?.slideStates?.[safeIdx]?.stage
    : undefined;
  const curLivePerceptionBoxes = isLiveBuilding
    ? liveBuild?.slideStates?.[safeIdx]?.perceptionBoxes
    : undefined;
  const liveCrafting = useLiveCraftingChoreographer({
    enabled: isLiveBuilding && Boolean(currentSlide) && currentSlide?.archetype === 'freeform-canvas',
    slide: currentSlide,
    slideIndex: safeIdx,
    liveStage: curLiveStage,
    perceptionBoxes: curLivePerceptionBoxes,
    unifyingDeck: liveBuild?.unifyingDeck,
  });
  const hasCurrentFreeformEls = (currentSlide?.freeform?.elements?.length ?? 0) > 0;
  const liveCaptionText =
    liveBuild?.message || '正在识读参考图并规划原生可编辑图层...';
  const liveToolbarTools: Array<{
    id: LiveCraftTool;
    label: string;
    Icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  }> = [
    { id: 'select', label: '选择', Icon: MousePointer2 },
    { id: 'shape', label: '形状', Icon: Square },
    { id: 'text', label: '文本', Icon: Type },
    { id: 'image', label: '图片', Icon: ImagePlus },
    { id: 'chart', label: '图表', Icon: BarChart3 },
    { id: 'align', label: '智能对齐', Icon: SlidersHorizontal },
  ];

  return (
    <div
      data-testid="deck-studio-root"
      data-ui-theme={uiTheme}
      className="flex h-screen flex-col overflow-hidden bg-[#F5F5F7] text-[#1D1D1F] transition-colors duration-200 dark:bg-[#0A0A0C] dark:text-[#F5F5F7]"
    >
      {/* Hidden File Inputs for Reference Import & Freeform Image Insert */}
      <input
        ref={refUploadInputRef}
        data-testid="studio-ref-file-input"
        type="file"
        disabled={isLiveBuilding}
        accept={RECONSTRUCT_FILE_ACCEPT}
        onChange={handleImportRefSlide}
        className="hidden"
      />
      <input
        ref={insertImageInputRef}
        type="file"
        disabled={isLiveBuilding}
        accept="image/*"
        onChange={handleInsertImageLayer}
        className="hidden"
      />

      {/* Top Keynote-Style Frosted Studio Header */}
      <header
        data-testid="studio-header"
        className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-black/[0.08] bg-white/85 px-4 backdrop-blur-xl dark:border-white/[0.09] dark:bg-[#141416]/85"
      >
        {isLiveBuilding ? (
          <>
            <div className="flex min-w-0 items-center gap-2.5 select-none">
              <BrandPrismLogo className="h-[22px] w-[22px] shrink-0" />
              <span className="min-w-0 max-w-[260px] truncate text-sm font-semibold tracking-[-0.01em] text-[#1D1D1F] dark:text-[#F5F5F7]">
                {deck.title}
              </span>
              <span
                data-testid="studio-readonly-pill"
                className="hidden items-center rounded-full border border-black/[0.08] bg-[#F5F5F7]/90 px-2.5 py-1 text-[11px] font-medium text-[#6E6E73] sm:inline-flex dark:border-white/[0.10] dark:bg-[#1C1C1E] dark:text-[#A1A1A6]"
              >
                只读观摩 · 完成后自动解锁
              </span>
            </div>

            <div
              data-testid="studio-live-build-capsule"
              className="flex shrink-0 items-center gap-2.5 rounded-full border border-[#0071E3]/20 bg-[#0071E3]/[0.06] px-3.5 py-1.5 text-xs select-none backdrop-blur-xl dark:border-[#0A84FF]/30 dark:bg-[#0A84FF]/[0.12]"
            >
              <span className="relative flex h-2 w-2 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#0071E3] opacity-60 dark:bg-[#0A84FF]" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-[#0071E3] dark:bg-[#0A84FF]" />
              </span>
              <span className="font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                {liveBuild?.unifyingDeck
                  ? '跨页视觉统一校准'
                  : `正在可视化构建 · 第 ${liveActiveSlideIdx + 1} / ${deck.slides.length} 页`}
              </span>
              <div className="hidden h-1.5 w-20 overflow-hidden rounded-full bg-black/[0.09] sm:block dark:bg-white/[0.14]">
                <div
                  className="h-full rounded-full bg-[#0071E3] transition-all duration-300 ease-out dark:bg-[#0A84FF]"
                  style={{ width: `${livePercent}%` }}
                />
              </div>
              <span className="min-w-[32px] text-right text-[11.5px] font-semibold tabular-nums text-[#0071E3] dark:text-[#0A84FF]">
                {livePercent}%
              </span>
            </div>
          </>
        ) : (
          <>
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onExit}
            className={topBtnCls}
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>首页</span>
          </button>

          {/* Serene 3-Step Apple Segmented Navigation */}
          <nav
            aria-label="编辑流程导航"
            className="hidden items-center gap-0.5 rounded-full border border-black/[0.07] bg-[#F5F5F7] p-0.5 text-[11.5px] dark:border-white/[0.09] dark:bg-[#1C1C1E] lg:flex"
          >
            <button
              type="button"
              data-testid="step-nav-create"
              onClick={() => onNavigateStep('create')}
              className="rounded-full px-2.5 py-1 text-[#6E6E73] transition hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]"
            >
              1. 创作
            </button>
            <button
              type="button"
              data-testid="step-nav-outline"
              onClick={() => onNavigateStep('outline')}
              className="rounded-full px-2.5 py-1 text-[#6E6E73] transition hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]"
            >
              2. 大纲
            </button>
            <span
              data-testid="step-nav-studio"
              className="rounded-full bg-white px-2.5 py-1 font-semibold text-[#0071E3] shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:bg-[#0A84FF] dark:text-white"
            >
              3. 在线编辑与导出
            </span>
          </nav>

          <input
            value={deck.title}
            onChange={(e) =>
              commitDeckChange({
                ...deck,
                title: e.target.value,
                designSystem: { ...deck.designSystem, deckTitle: e.target.value },
              })
            }
            className="min-w-[120px] max-w-[260px] truncate rounded-[10px] border border-transparent bg-transparent px-2.5 py-1 text-sm font-semibold tracking-[-0.01em] text-[#1D1D1F] outline-none transition hover:bg-black/[0.04] focus:border-[#0071E3]/40 focus:bg-[#F5F5F7] dark:text-[#F5F5F7] dark:hover:bg-white/[0.06] dark:focus:border-[#0A84FF]/50 dark:focus:bg-[#1C1C1E]"
          />
        </div>

        {/* Right Actions */}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={handleUndo}
            disabled={past.length === 0}
            title="撤销 (Ctrl+Z)"
            className={topIconBtnCls}
          >
            <Undo2 className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            onClick={handleRedo}
            disabled={future.length === 0}
            title="重做 (Ctrl+Y)"
            className={topIconBtnCls}
          >
            <Redo2 className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>

          {/* Theme / Master Palette Switcher (protects existing AI anchors!) */}
          <div
            className="hidden h-8 items-center gap-1.5 rounded-full border border-black/[0.08] bg-[#F5F5F7]/90 px-3 md:flex dark:border-white/[0.09] dark:bg-[#1C1C1E]"
            title={
              hasAiVisualAnchors || isPredominantlyFreeform
                ? '仅更新整套配色、页眉页脚与图表色调，完整保留已有画面底图'
                : '切换整套演示设计系统主题'
            }
          >
            <Palette className="h-3.5 w-3.5 text-[#6E6E73] dark:text-[#A1A1A6]" strokeWidth={1.75} />
            {(hasAiVisualAnchors || isPredominantlyFreeform) && (
              <span
                data-testid="master-palette-label"
                className="text-[10.5px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]"
              >
                母版色板:
              </span>
            )}
            <select
              data-testid="deck-theme-select"
              aria-label="切换母版色板或演示主题"
              value={deck.themeId}
              onChange={(e) => handleSwitchTheme(e.target.value as ThemeId)}
              className="bg-transparent text-xs font-medium text-[#1D1D1F] outline-none dark:text-[#F5F5F7]"
            >
              {deck.themeId === 'auto-adaptive' && (
                <option
                  value="auto-adaptive"
                  className="bg-white text-[#1D1D1F] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]"
                >
                  {deck.designSystem.name}（随题定制）
                </option>
              )}
              {THEME_LIST.map((t) => (
                <option
                  key={t.themeId}
                  value={t.themeId}
                  className="bg-white text-[#1D1D1F] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]"
                >
                  {t.name}
                </option>
              ))}
            </select>
          </div>

          {/* Synced UI Light / Dark Toggle */}
          <button
            type="button"
            role="switch"
            aria-checked={isUiDark}
            aria-label={isUiDark ? '切换为浅色工作台' : '切换为深色工作台'}
            title={isUiDark ? '一键切换浅色工作台' : '一键切换深色工作台'}
            onClick={onToggleUiTheme}
            data-testid="theme-toggle"
            className="relative inline-flex h-[30px] w-[54px] shrink-0 items-center justify-between rounded-full border border-black/[0.08] bg-[#F5F5F7] p-[3px] transition-colors hover:border-black/[0.16] dark:border-white/[0.1] dark:bg-[#1C1C1E] dark:hover:border-white/[0.2]"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-[3px] h-[22px] w-[22px] translate-x-0 rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.14)] transition-transform duration-200 ease-out dark:translate-x-[24px] dark:bg-[#3A3A3F]"
            />
            <span className="relative z-10 flex h-[22px] w-[22px] items-center justify-center text-[#1D1D1F] dark:text-[#A1A1A6]">
              <SunGlyph className="h-[13px] w-[13px]" />
            </span>
            <span className="relative z-10 flex h-[22px] w-[22px] items-center justify-center text-[#6E6E73] dark:text-[#F5F5F7]">
              <MoonGlyph className="h-[12.5px] w-[12.5px]" />
            </span>
          </button>

          <button
            type="button"
            data-testid="present-btn"
            onClick={() => setPresenting(true)}
            title="全屏放映预览 (左右键/空格翻页，ESC 退出)"
            className={topBtnCls}
          >
            <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span className="hidden sm:inline">放映</span>
          </button>

          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className={topBtnCls}
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
            <span className="hidden lg:inline">保存</span>
          </button>

          <button
            type="button"
            onClick={handleExportPdf}
            disabled={exportingPdf}
            className={topBtnCls}
          >
            {exportingPdf ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FileText className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
            <span className="hidden xl:inline">PDF</span>
          </button>

          {activeTemplateId && (
            <button
              type="button"
              onClick={handleExportTemplatePptx}
              disabled={exportingTemplate}
              className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[#0071E3]/30 bg-[#0071E3]/10 px-3 text-xs font-medium text-[#0071E3] transition hover:bg-[#0071E3]/15 disabled:opacity-50 dark:border-[#0A84FF]/35 dark:bg-[#0A84FF]/15 dark:text-[#0A84FF] dark:hover:bg-[#0A84FF]/25"
            >
              {exportingTemplate ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FileSpreadsheet className="h-3.5 w-3.5" strokeWidth={1.75} />
              )}
              <span>套用母版导出</span>
            </button>
          )}

          <button
            type="button"
            data-testid="export-pptx-btn"
            onClick={handleExportPptx}
            disabled={exportingPptx}
            title="兼容 PowerPoint / WPS / Keynote 原生逐元素编辑"
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[#0071E3] px-4 text-xs font-medium text-white shadow-[0_1px_4px_rgba(0,113,227,0.3)] transition hover:bg-[#0077ED] active:scale-[0.98] disabled:opacity-55 dark:bg-[#0A84FF] dark:text-white dark:shadow-[0_1px_6px_rgba(10,132,255,0.35)] dark:hover:bg-[#2997FF]"
          >
            {exportingPptx ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" strokeWidth={1.85} />
            )}
            <span>{exportingPptx ? '编译中...' : '导出 .pptx'}</span>
          </button>

          {effectiveAuthEnabled && effectiveAuthUser && (
            <UserMenu
              authEnabled={effectiveAuthEnabled}
              user={effectiveAuthUser}
              allowServerKeys={effectiveAllowServerKeys}
              compact
              onUserUpdated={(nextUser) => {
                if (onAuthUserUpdated) {
                  onAuthUserUpdated(nextUser);
                } else {
                  setFallbackAuth((prev) => ({ ...prev, user: nextUser }));
                }
              }}
            />
          )}
        </div>
          </>
        )}
      </header>

      {/* Apple Frosted Toast */}
      {toast && (
        <div className="fixed bottom-16 right-5 z-50 flex items-center gap-2 rounded-full border border-black/[0.08] bg-white/95 px-4 py-2 text-xs font-medium text-[#1D1D1F] shadow-[0_12px_36px_rgba(0,0,0,0.14)] backdrop-blur-xl dark:border-white/[0.1] dark:bg-[#1C1C1E]/95 dark:text-[#F5F5F7] dark:shadow-[0_14px_40px_rgba(0,0,0,0.7)]">
          <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={2.2} />
          <span>{toast}</span>
        </div>
      )}

      {/* Main Workspace */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Left Slide Rail */}
        <aside
          data-testid="studio-filmstrip"
          className="flex w-56 shrink-0 flex-col border-r border-black/[0.08] bg-white dark:border-white/[0.09] dark:bg-[#141416]"
        >
          <div className="relative flex items-center justify-between border-b border-black/[0.08] px-3.5 py-2.5 dark:border-white/[0.09]">
            <span className="text-xs font-semibold tracking-[-0.01em] text-[#1D1D1F] dark:text-[#F5F5F7]">
              幻灯片 ({deck.slides.length})
            </span>

            {isLiveBuilding ? (
              <span className="text-[11px] font-medium tabular-nums text-[#6E6E73] dark:text-[#A1A1A6]">
                已就绪 {liveDoneCount}/{deck.slides.length}
              </span>
            ) : (
            <div ref={addMenuContainerRef} className="relative">
              <button
                type="button"
                data-testid="add-slide-menu-btn"
                onClick={() => setAddMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-full border border-black/[0.08] bg-[#F5F5F7] px-2.5 py-1 text-[11px] font-medium text-[#1D1D1F] transition hover:bg-[#EAEAEF] dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:hover:bg-[#26262A]"
              >
                <Plus className="h-3 w-3" strokeWidth={2} />
                <span>添加页面</span>
                <ChevronDown className="h-3 w-3 opacity-60" />
              </button>

              {addMenuOpen && (
                <div
                  data-testid="add-slide-menu"
                  className="absolute left-0 top-full z-40 mt-1.5 w-60 rounded-[16px] border border-black/[0.08] bg-white/95 p-1.5 text-xs shadow-[0_14px_40px_rgba(0,0,0,0.14)] backdrop-blur-2xl dark:border-white/[0.09] dark:bg-[#1C1C1E]/95 dark:shadow-[0_18px_48px_rgba(0,0,0,0.72)]"
                >
                  <button
                    type="button"
                    data-testid="add-menu-ai-continue"
                    onClick={() => {
                      setAddMenuOpen(false);
                      setAiNewSlideOpen(true);
                    }}
                    className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left font-medium text-[#0071E3] transition hover:bg-[#0071E3]/10 dark:text-[#0A84FF] dark:hover:bg-[#0A84FF]/15"
                  >
                    <Cpu className="h-3.5 w-3.5 shrink-0" />
                    <div>
                      <div>AI 延续本套风格生成新页</div>
                      <div className="text-[10px] text-[#6E6E73] dark:text-[#A1A1A6]">
                        自动延续当前配色与视觉风格
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    data-testid="add-menu-blank-freeform"
                    onClick={handleAddBlankFreeform}
                    className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left text-[#1D1D1F] transition hover:bg-[#F5F5F7] dark:text-[#F5F5F7] dark:hover:bg-white/[0.07]"
                  >
                    <Square className="h-3.5 w-3.5 shrink-0 text-[#6E6E73] dark:text-[#A1A1A6]" />
                    <span>空白自由画布（沿用母版底图）</span>
                  </button>
                  <button
                    type="button"
                    data-testid="add-menu-upload-ref"
                    onClick={() => {
                      setAddMenuOpen(false);
                      refUploadInputRef.current?.click();
                    }}
                    disabled={importingRefSlide}
                    className="flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left text-[#1D1D1F] transition hover:bg-[#F5F5F7] disabled:opacity-50 dark:text-[#F5F5F7] dark:hover:bg-white/[0.07]"
                  >
                    <ImagePlus className="h-3.5 w-3.5 shrink-0 text-[#6E6E73] dark:text-[#A1A1A6]" />
                    <span>{importingRefSlide ? '正在还原参考图...' : '上传参考图还原插入'}</span>
                  </button>
                  <div className="my-1.5 border-t border-black/[0.07] dark:border-white/[0.08]" />
                  <div className="px-2.5 py-1 text-[10px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                    从结构化版型新建
                  </div>
                  <button
                    type="button"
                    data-testid="add-menu-structured-chart"
                    onClick={() => handleAddStructuredSlide('data-chart')}
                    className="flex w-full items-center justify-between rounded-[10px] px-2.5 py-1.5 text-left text-[#1D1D1F] transition hover:bg-[#F5F5F7] dark:text-[#F5F5F7] dark:hover:bg-white/[0.07]"
                  >
                    <span>原生数据图表页</span>
                    <span className="text-[10px] text-[#6E6E73] dark:text-[#A1A1A6]">Chart</span>
                  </button>
                  <button
                    type="button"
                    data-testid="add-menu-structured-table"
                    onClick={() => handleAddStructuredSlide('comparison-matrix')}
                    className="flex w-full items-center justify-between rounded-[10px] px-2.5 py-1.5 text-left text-[#1D1D1F] transition hover:bg-[#F5F5F7] dark:text-[#F5F5F7] dark:hover:bg-white/[0.07]"
                  >
                    <span>原生对比矩阵表</span>
                    <span className="text-[10px] text-[#6E6E73] dark:text-[#A1A1A6]">Table</span>
                  </button>
                  <button
                    type="button"
                    data-testid="add-menu-structured-bento"
                    onClick={() => handleAddStructuredSlide('bento-grid')}
                    className="flex w-full items-center justify-between rounded-[10px] px-2.5 py-1.5 text-left text-[#1D1D1F] transition hover:bg-[#F5F5F7] dark:text-[#F5F5F7] dark:hover:bg-white/[0.07]"
                  >
                    <span>Bento 模块卡片页</span>
                    <span className="text-[10px] text-[#6E6E73] dark:text-[#A1A1A6]">Bento</span>
                  </button>
                </div>
              )}
            </div>
            )}
          </div>

          {/* Inline AI Continuation Page Prompt */}
          {!isLiveBuilding && aiNewSlideOpen && (
            <form
              onSubmit={handleAiCreateSlide}
              className="space-y-2 border-b border-black/[0.08] bg-[#F5F5F7] p-3 text-xs dark:border-white/[0.09] dark:bg-[#1C1C1E]"
            >
              <div className="flex items-center justify-between font-semibold text-[#0071E3] dark:text-[#0A84FF]">
                <span>AI 延续风格新建页</span>
                <button
                  type="button"
                  onClick={() => setAiNewSlideOpen(false)}
                  className="rounded-full p-0.5 text-[#6E6E73] transition hover:bg-black/[0.05] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <input
                autoFocus
                data-testid="ai-new-slide-input"
                value={aiNewSlidePrompt}
                onChange={(e) => setAiNewSlidePrompt(e.target.value)}
                placeholder="输入新页主题，如：商业化落地路径..."
                className="w-full rounded-[10px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-xs text-[#1D1D1F] outline-none transition focus:border-[#0071E3] focus:ring-2 focus:ring-[#0071E3]/15 dark:border-white/[0.1] dark:bg-[#141416] dark:text-[#F5F5F7] dark:focus:border-[#0A84FF] dark:focus:ring-[#0A84FF]/20"
              />
              <button
                type="submit"
                disabled={aiNewSlideLoading || !aiNewSlidePrompt.trim()}
                className="inline-flex w-full items-center justify-center gap-1 rounded-full bg-[#0071E3] py-1.5 text-[11px] font-medium text-white transition hover:bg-[#0077ED] disabled:opacity-45 dark:bg-[#0A84FF] dark:text-white dark:hover:bg-[#2997FF]"
              >
                {aiNewSlideLoading && <Loader2 className="h-3 w-3 animate-spin" />}
                <span>延续风格生成并插入</span>
              </button>
            </form>
          )}

          {/* Slide Thumbnails */}
          <div
            className={`flex-1 space-y-2.5 overflow-y-auto p-3 ${
              isLiveBuilding ? 'pointer-events-none select-none' : ''
            }`}
          >
            {deck.slides.map((s, idx) => {
              const selected = idx === safeIdx;
              const badge = getSlideBadgeLabel(s);
              const slideLive = isLiveBuilding ? liveBuild?.slideStates?.[idx] : undefined;
              const liveStage: SlideLiveStage = slideLive?.stage ?? 'queued';
              const isLiveActive =
                liveStage === 'perceiving' ||
                liveStage === 'skeleton' ||
                liveStage === 'hydrating' ||
                liveStage === 'polishing';
              const isLiveDone = liveStage === 'done';
              const liveStageLabel =
                slideLive?.label ||
                (liveStage === 'done'
                  ? '已就绪'
                  : liveStage === 'perceiving'
                    ? '拆解版式'
                    : liveStage === 'skeleton'
                      ? '填充图文'
                      : liveStage === 'hydrating'
                        ? '注入配图'
                        : liveStage === 'polishing'
                          ? '精修排版'
                          : '待重构');
              const slideHasNativeEls = (s.freeform?.elements?.length ?? 0) > 0;
              const liveCardCls = isLiveActive
                ? 'border-[#0071E3] bg-[#0071E3]/[0.06] ring-2 ring-[#0071E3]/25 dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.12] dark:ring-[#0A84FF]/30'
                : isLiveDone
                  ? selected
                    ? 'border-[#0071E3] bg-emerald-500/[0.04] ring-2 ring-[#0071E3]/20 dark:border-[#0A84FF] dark:bg-emerald-500/[0.08] dark:ring-[#0A84FF]/25'
                    : 'border-emerald-500/35 bg-emerald-500/[0.03] dark:border-emerald-400/30 dark:bg-emerald-500/[0.06]'
                  : 'border-black/[0.07] bg-[#F5F5F7]/65 dark:border-white/[0.07] dark:bg-[#1C1C1E]/55';
              return (
                <div
                  key={s.id}
                  data-testid={`slide-thumb-${idx}`}
                  onClick={() => selectSlide(idx)}
                  className={`group relative rounded-[14px] border p-1.5 transition-all duration-150 ${
                    isLiveBuilding
                      ? `cursor-default ${liveCardCls}`
                      : selected
                        ? 'cursor-pointer border-[#0071E3] bg-[#0071E3]/[0.06] ring-2 ring-[#0071E3]/20 dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.12] dark:ring-[#0A84FF]/25'
                        : 'cursor-pointer border-black/[0.08] bg-[#F5F5F7]/70 hover:border-black/[0.18] hover:bg-[#F5F5F7] dark:border-white/[0.08] dark:bg-[#1C1C1E]/60 dark:hover:border-white/[0.16] dark:hover:bg-[#1C1C1E]'
                  }`}
                >
                  <div className="mb-1.5 flex items-center justify-between gap-1 px-1">
                    <span
                      title={s.title || badge}
                      className={`truncate text-[10.5px] font-semibold tracking-[-0.01em] ${
                        isLiveBuilding
                          ? isLiveActive || selected
                            ? 'text-[#0071E3] dark:text-[#0A84FF]'
                            : isLiveDone
                              ? 'text-[#1D1D1F] dark:text-[#F5F5F7]'
                              : 'text-[#6E6E73] dark:text-[#A1A1A6]'
                          : selected
                            ? 'text-[#0071E3] dark:text-[#0A84FF]'
                            : 'text-[#1D1D1F] dark:text-[#F5F5F7]'
                      }`}
                    >
                      {String(idx + 1).padStart(2, '0')} · {s.title || badge}
                    </span>
                    {!isLiveBuilding && (
                      <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMoveSlide(idx, -1);
                          }}
                          className="rounded-full p-0.5 text-[#6E6E73] transition hover:bg-black/[0.08] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.1] dark:hover:text-[#F5F5F7]"
                        >
                          <ArrowUp className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMoveSlide(idx, 1);
                          }}
                          className="rounded-full p-0.5 text-[#6E6E73] transition hover:bg-black/[0.08] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.1] dark:hover:text-[#F5F5F7]"
                        >
                          <ArrowDown className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDuplicateSlide(idx);
                          }}
                          className="rounded-full p-0.5 text-[#6E6E73] transition hover:bg-black/[0.08] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.1] dark:hover:text-[#F5F5F7]"
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteSlide(idx);
                          }}
                          className="rounded-full p-0.5 text-[#6E6E73] transition hover:bg-rose-500/15 hover:text-rose-600 dark:text-[#A1A1A6] dark:hover:text-rose-400"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="relative overflow-hidden rounded-[10px] border border-black/[0.09] dark:border-white/[0.08]">
                    {isLiveBuilding ? (
                      <>
                        {isLiveDone || (isLiveActive && slideHasNativeEls) || s.archetype !== 'freeform-canvas' ? (
                          <SlideCanvasPreview
                            slide={s}
                            designSystem={deck.designSystem}
                            slideIndex={idx}
                            totalSlides={deck.slides.length}
                            deckTitle={deck.title}
                            assets={deck.assets}
                            interactive={false}
                          />
                        ) : s.freeform?.originalPreviewUrl ? (
                          <div className="relative aspect-[16/9] w-full bg-black/[0.04] dark:bg-white/[0.04]">
                            <img
                              src={s.freeform.originalPreviewUrl}
                              alt={s.title || `第 ${idx + 1} 页`}
                              draggable={false}
                              className={`h-full w-full object-cover transition-opacity duration-300 ${
                                liveStage === 'queued' ? 'opacity-60' : 'opacity-100'
                              }`}
                            />
                          </div>
                        ) : (
                          <div className="flex aspect-[16/9] w-full items-center justify-center bg-[#EBEBF0] text-[10px] text-[#86868B] dark:bg-[#1C1C1E] dark:text-[#6E6E73]">
                            等待切片...
                          </div>
                        )}
                        {isLiveDone ? (
                          <span className="pointer-events-none absolute bottom-1 right-1 inline-flex items-center gap-0.5 rounded-full bg-emerald-600/90 px-1.5 py-0.5 text-[8.5px] font-semibold text-white backdrop-blur-md">
                            ✓ 已就绪
                          </span>
                        ) : isLiveActive ? (
                          <span className="pointer-events-none absolute bottom-1 right-1 inline-flex items-center gap-1 rounded-full bg-[#0071E3]/90 px-1.5 py-0.5 text-[8.5px] font-semibold text-white backdrop-blur-md dark:bg-[#0A84FF]/90">
                            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />
                            <span>{liveStageLabel}</span>
                          </span>
                        ) : (
                          <span className="pointer-events-none absolute bottom-1 right-1 rounded-full bg-black/55 px-1.5 py-0.5 text-[8.5px] font-medium text-white/90 backdrop-blur-md">
                            {liveStageLabel}
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        <SlideCanvasPreview
                          slide={s}
                          designSystem={deck.designSystem}
                          slideIndex={idx}
                          totalSlides={deck.slides.length}
                          deckTitle={deck.title}
                          assets={deck.assets}
                        />
                        <span className="pointer-events-none absolute bottom-1 right-1 rounded-full bg-black/60 px-1.5 py-0.5 text-[8.5px] font-medium text-white backdrop-blur-md">
                          {badge}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </aside>

        {/* Right Main Editor Area */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[#F5F5F7] dark:bg-[#0A0A0C]">
          {/* Read-Only Live Crafting Editor Chrome Pill Toolbar (real-time active tool highlight) */}
          {isLiveBuilding && currentSlide && (
            <div
              data-testid="live-stage-toolbar"
              className="pointer-events-none flex shrink-0 flex-wrap items-center justify-between gap-2 bg-[#F5F5F7] px-4 pb-1 pt-2.5 text-xs select-none dark:bg-[#0A0A0C]"
            >
              <div className={floatingIslandCls}>
                {liveToolbarTools.map(({ id, label, Icon }) => {
                  const isActive = liveCrafting.activeTool === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      disabled
                      data-testid={`live-tool-${id}`}
                      data-active={isActive ? 'true' : 'false'}
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-all duration-200 ${
                        isActive
                          ? 'bg-[#0071E3] text-white shadow-[0_2px_10px_rgba(0,113,227,0.34)] dark:bg-[#0A84FF] dark:text-white dark:shadow-[0_2px_12px_rgba(10,132,255,0.4)]'
                          : 'text-[#6E6E73] opacity-70 dark:text-[#A1A1A6]'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" strokeWidth={isActive ? 2 : 1.75} />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>

              <div className={floatingIslandCls}>
                <span
                  data-testid="live-toolbar-status"
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#0071E3]/10 px-2.5 py-1 text-[11px] font-semibold text-[#0071E3] dark:bg-[#0A84FF]/15 dark:text-[#0A84FF]"
                >
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#0071E3] dark:bg-[#0A84FF]" />
                  <span>{liveCrafting.liveActionSummary}</span>
                </span>
                <button
                  type="button"
                  disabled
                  className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium text-[#6E6E73] opacity-45 dark:text-[#A1A1A6]"
                >
                  <Layers className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span className="hidden sm:inline">实时绘制中</span>
                </button>
              </div>
            </div>
          )}

          {/* Sleek Floating Apple Frosted-Glass Pill Toolbar (Zero Clip) */}
          {!isLiveBuilding && currentSlide && (
            <div
              data-testid="stage-toolbar"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 bg-[#F5F5F7] px-4 pb-1 pt-2.5 text-xs dark:bg-[#0A0A0C]"
            >
              {currentSlide.archetype === 'freeform-canvas' ? (
                <div className="flex flex-wrap items-center gap-2">
                  {/* Primary Monochrome Creation Pill */}
                  <div className={floatingIslandCls}>
                    <button
                      type="button"
                      data-testid="toolbar-add-text"
                      onClick={addTextBox}
                      className={toolbarBtnCls}
                    >
                      <Type className="h-3.5 w-3.5 text-[#1D1D1F] dark:text-[#F5F5F7]" strokeWidth={1.75} />
                      <span>+ 文本框</span>
                    </button>
                    <button
                      type="button"
                      data-testid="toolbar-add-shape"
                      onClick={addShapeCard}
                      className={toolbarBtnCls}
                    >
                      <Square className="h-3.5 w-3.5 text-[#1D1D1F] dark:text-[#F5F5F7]" strokeWidth={1.75} />
                      <span>+ 矢量形状</span>
                    </button>
                    <button
                      type="button"
                      data-testid="toolbar-add-connector"
                      onClick={addConnectorArrow}
                      className={toolbarBtnCls}
                    >
                      <ChevronRight className="h-3.5 w-3.5 text-[#1D1D1F] dark:text-[#F5F5F7]" strokeWidth={1.75} />
                      <span>+ 连接箭头</span>
                    </button>
                    <button
                      type="button"
                      data-testid="toolbar-add-image"
                      onClick={() => insertImageInputRef.current?.click()}
                      className={toolbarBtnCls}
                    >
                      <ImagePlus className="h-3.5 w-3.5 text-[#1D1D1F] dark:text-[#F5F5F7]" strokeWidth={1.75} />
                      <span>+ 插入图片</span>
                    </button>
                    <button
                      type="button"
                      data-testid="toolbar-web-image-search"
                      onClick={() =>
                        setWebImageModal({
                          open: true,
                          mode: 'insert',
                          initialQuery: (currentSlide?.title || deck.title || '').slice(0, 28),
                          orientation: 'any',
                          title: '联网搜图 · 插入真实高清图片',
                        })
                      }
                      className={toolbarBtnCls}
                      title="联网检索真实摄影位图并直接插入画布"
                    >
                      <Globe className="h-3.5 w-3.5 text-[#1D1D1F] dark:text-[#F5F5F7]" strokeWidth={1.75} />
                      <span>联网搜图</span>
                    </button>
                  </div>

                  {/* Contextual Quick Controls Pill */}
                  {hasFreeformContextCluster && (
                    <div className={floatingIslandCls}>
                      {singleSelectedEl && singleSelectedEl.kind === 'shape' && (
                        <>
                          <select
                            value={
                              singleSelectedEl.shapeKind ||
                              ((singleSelectedEl.radiusPx ?? 0) > 0 ? 'roundRect' : 'rect')
                            }
                            onChange={(e) =>
                              updateSingleFreeform(singleSelectedEl.id, {
                                shapeKind: e.target.value as ShapeKind,
                              })
                            }
                            className={toolbarSelectCls}
                          >
                            <option value="roundRect">圆角卡片</option>
                            <option value="rect">直角矩形</option>
                            <option value="pill">胶囊标签</option>
                            <option value="ellipse">椭圆 / 圆形</option>
                            <option value="chevron">流程箭头框</option>
                            <option value="diamond">菱形节点</option>
                            {singleSelectedEl.svgPath && <option value="svgPath">自定义路径</option>}
                          </select>
                          <select
                            title="材质预设"
                            value={singleSelectedEl.surfacePreset || 'flat'}
                            onChange={(e) => {
                              const preset = e.target.value as SurfacePreset;
                              const wasGlass = singleSelectedEl.surfacePreset === 'glass-specular';
                              if (preset === 'glass-specular') {
                                updateSingleFreeform(singleSelectedEl.id, {
                                  surfacePreset: 'glass-specular',
                                  shapeKind:
                                    !singleSelectedEl.shapeKind || singleSelectedEl.shapeKind === 'rect'
                                      ? 'roundRect'
                                      : singleSelectedEl.shapeKind,
                                  borderHex: undefined,
                                  borderWidthPx: singleSelectedEl.borderWidthPx ?? 1.5,
                                  gradientFrom: undefined,
                                  gradientTo: undefined,
                                  gradientAngle: undefined,
                                  gradientStops: undefined,
                                  borderGradientAngle: undefined,
                                  borderGradientStops: undefined,
                                  specularHighlight: true,
                                  bottomGlowHex:
                                    singleSelectedEl.bottomGlowHex || deck.designSystem.palette.accent,
                                  bottomGlowAlpha:
                                    singleSelectedEl.bottomGlowAlpha ??
                                    (deck.designSystem.isDark ? 0.54 : 0.34),
                                  radiusPx:
                                    singleSelectedEl.radiusPx && singleSelectedEl.radiusPx >= 8
                                      ? singleSelectedEl.radiusPx
                                      : 16,
                                });
                              } else if (preset === 'elevated-card') {
                                updateSingleFreeform(singleSelectedEl.id, {
                                  surfacePreset: 'elevated-card',
                                  ...(wasGlass ? { gradientStops: undefined, shadow: undefined } : {}),
                                  specularHighlight: false,
                                  borderGradientAngle: undefined,
                                  borderGradientStops: undefined,
                                  bottomGlowHex: undefined,
                                  bottomGlowAlpha: undefined,
                                });
                              } else {
                                updateSingleFreeform(singleSelectedEl.id, {
                                  surfacePreset: 'flat',
                                  ...(wasGlass ? { gradientStops: undefined } : {}),
                                  specularHighlight: false,
                                  borderGradientAngle: undefined,
                                  borderGradientStops: undefined,
                                  bottomGlowHex: undefined,
                                  bottomGlowAlpha: undefined,
                                  shadow: undefined,
                                });
                              }
                            }}
                            className={toolbarSelectCls}
                          >
                            <option value="flat">标准填充</option>
                            <option value="glass-specular">琉璃玻璃卡</option>
                            <option value="elevated-card">柔光浮雕卡</option>
                          </select>
                          <input
                            type="color"
                            data-testid="shape-fill-color-input"
                            aria-label={
                              singleSelectedEl.surfacePreset === 'glass-specular'
                                ? '琉璃主色调'
                                : '填充颜色'
                            }
                            value={
                              singleSelectedEl.surfacePreset === 'glass-specular'
                                ? resolveGlassTintHex(singleSelectedEl, deck.designSystem).toLowerCase()
                                : (singleSelectedEl.fillHex || '#1A2032').toLowerCase()
                            }
                            onChange={(e) => {
                              if (singleSelectedEl.surfacePreset === 'glass-specular') {
                                updateSingleFreeform(
                                  singleSelectedEl.id,
                                  buildGlassTintMaterialPatch(e.target.value, deck.designSystem),
                                );
                              } else {
                                updateSingleFreeform(singleSelectedEl.id, {
                                  fillHex: e.target.value,
                                  gradientFrom: undefined,
                                  gradientTo: undefined,
                                  gradientStops: undefined,
                                });
                              }
                            }}
                            className="mx-0.5 h-6 w-6 cursor-pointer overflow-hidden rounded-full border border-black/[0.12] bg-transparent p-0 dark:border-white/[0.15]"
                          />
                        </>
                      )}

                      {singleSelectedEl && singleSelectedEl.kind === 'text' && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              updateSingleFreeform(singleSelectedEl.id, { bold: !singleSelectedEl.bold })
                            }
                            className={`rounded-full p-1.5 transition ${
                              singleSelectedEl.bold
                                ? 'bg-[#0071E3] text-white dark:bg-[#0A84FF] dark:text-white'
                                : 'text-[#6E6E73] hover:bg-black/[0.05] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]'
                            }`}
                            title="加粗"
                          >
                            <Bold className="h-3.5 w-3.5" />
                          </button>
                          <input
                            type="color"
                            value={(singleSelectedEl.colorHex || deck.designSystem.palette.textPrimary).toLowerCase()}
                            onChange={(e) =>
                              updateSingleFreeform(singleSelectedEl.id, { colorHex: e.target.value })
                            }
                            className="mx-0.5 h-6 w-6 cursor-pointer overflow-hidden rounded-full border border-black/[0.12] bg-transparent p-0 dark:border-white/[0.15]"
                          />
                        </>
                      )}

                      {singleSelectedEl && singleSelectedEl.kind === 'image' && singleSelectedEl.assetRef && (
                        <span className="rounded-full bg-[#0071E3]/10 px-2.5 py-0.5 text-[10.5px] font-medium text-[#0071E3] dark:bg-[#0A84FF]/15 dark:text-[#0A84FF]">
                          共享资产: {deck.assets?.[singleSelectedEl.assetRef]?.label || singleSelectedEl.assetRef}
                        </span>
                      )}

                      {singleSelectedEl && singleSelectedEl.kind === 'image' && singleSelectedEl.imageSource === 'web' && (
                        <span
                          data-testid="toolbar-web-image-badge"
                          title={singleSelectedEl.sourceUrl || singleSelectedEl.sourceHost}
                          className="rounded-full bg-emerald-500/[0.12] px-2.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
                        >
                          联网实图{singleSelectedEl.sourceHost ? ` · ${singleSelectedEl.sourceHost}` : ''}
                        </span>
                      )}

                      {freeformChartEl && (
                        <button
                          type="button"
                          data-testid="toolbar-edit-chart-btn"
                          onClick={() => openDataEditor('chart')}
                          className={toolbarTintBtnCls}
                        >
                          <BarChart3 className="h-3.5 w-3.5" strokeWidth={1.75} />
                          <span>编辑图表数据</span>
                        </button>
                      )}

                      {freeformTableEl && (
                        <button
                          type="button"
                          data-testid="toolbar-edit-table-btn"
                          onClick={() => openDataEditor('table')}
                          className={toolbarTintBtnCls}
                        >
                          <Table2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                          <span>编辑表格数据</span>
                        </button>
                      )}

                      {selectedFreeformEls.length >= 2 && (
                        <>
                          <button
                            type="button"
                            data-testid="toolbar-group-btn"
                            onClick={handleGroupSelected}
                            className={toolbarBtnCls}
                          >
                            <Group className="h-3.5 w-3.5" strokeWidth={1.75} />
                            <span>组合</span>
                          </button>
                          {selectedFreeformEls.some((e) => Boolean(e.groupId)) && (
                            <button
                              type="button"
                              data-testid="toolbar-ungroup-btn"
                              onClick={handleUngroupSelected}
                              className={toolbarBtnCls}
                            >
                              <Ungroup className="h-3.5 w-3.5" strokeWidth={1.75} />
                              <span>取消组合</span>
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className={floatingIslandCls}>
                  <select
                    data-testid="toolbar-archetype-select"
                    value={currentSlide.archetype}
                    onChange={(e) => {
                      const nextArch = e.target.value as SlideArchetype;
                      const patch: Partial<SlideSpec> = { archetype: nextArch };
                      if (nextArch === 'data-chart' && !currentSlide.chart) {
                        patch.chart = {
                          type: 'bar',
                          title: `${currentSlide.title}核心趋势`,
                          labels: ['Q1', 'Q2', 'Q3', 'Q4'],
                          series: [{ name: '核心指标', values: [35, 58, 86, 124] }],
                          unit: '',
                        };
                      }
                      if (nextArch === 'comparison-matrix' && !currentSlide.table) {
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
                      handleSlideChange({ ...currentSlide, ...patch }, false);
                    }}
                    className={toolbarSelectCls}
                  >
                    {ARCHETYPE_OPTIONS.filter(([k]) => k !== 'freeform-canvas').map(([key, meta]) => (
                      <option
                        key={key}
                        value={key}
                        className="bg-white text-[#1D1D1F] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]"
                      >
                        {meta.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleUnlockFreeform}
                    disabled={unlocking}
                    className={toolbarTintBtnCls}
                  >
                    {unlocking ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Move className="h-3.5 w-3.5" strokeWidth={1.75} />
                    )}
                    <span>解锁自由拖拽图层</span>
                  </button>
                  {currentSlide.chart && (
                    <button
                      type="button"
                      data-testid="toolbar-edit-chart-btn"
                      onClick={() => openDataEditor('chart')}
                      className={toolbarTintBtnCls}
                    >
                      <BarChart3 className="h-3.5 w-3.5" strokeWidth={1.75} />
                      <span>编辑图表数据</span>
                    </button>
                  )}
                  {currentSlide.table && (
                    <button
                      type="button"
                      data-testid="toolbar-edit-table-btn"
                      onClick={() => openDataEditor('table')}
                      className={toolbarTintBtnCls}
                    >
                      <Table2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                      <span>编辑表格数据</span>
                    </button>
                  )}
                </div>
              )}

              {/* Right Floating Pill Cluster: AI Edit, Fidelity, Compare, Inspector */}
              <div className={floatingIslandCls}>
                <button
                  type="button"
                  data-testid="ai-edit-slide-btn"
                  onClick={() => setAiEditOpen((v) => !v)}
                  className={aiEditOpen ? toolbarActiveBtnCls : toolbarBtnCls}
                >
                  <Cpu className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>AI 改本页</span>
                </button>

                {currentSlide.archetype === 'freeform-canvas' && ff.fidelityReport && (() => {
                  const fr = ff.fidelityReport;
                  const pct = fr.compositeFidelity;
                  const modeLabel =
                    fr.photoLockedMode === 'exact-web'
                      ? '同源实拍锁图'
                      : fr.photoLockedMode === 'swapped-web'
                        ? '已替换实拍图'
                        : '纯蓝图复刻';
                  const toneCls = fr.passedTarget || pct >= 90
                    ? 'bg-emerald-500/[0.12] text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                    : pct >= 80
                      ? 'bg-amber-500/[0.12] text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'
                      : 'bg-rose-500/[0.12] text-rose-700 dark:bg-rose-500/15 dark:text-rose-300';
                  return (
                    <span
                      data-testid="toolbar-fidelity-badge"
                      title={`综合还原度 ${pct.toFixed(1)}% · 结构 SSIM ${(fr.structuralSsim * 100).toFixed(1)}% · ΔE ${fr.globalDeltaE.toFixed(1)} · ${modeLabel}${fr.repairRounds ? ` · 闭环精修 ${fr.repairRounds} 轮` : ''}`}
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold tabular-nums ${toneCls}`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          fr.passedTarget || pct >= 90
                            ? 'bg-emerald-500'
                            : pct >= 80
                              ? 'bg-amber-500'
                              : 'bg-rose-500'
                        }`}
                      />
                      <span>还原度 {pct.toFixed(1)}%</span>
                    </span>
                  );
                })()}

                {currentSlide.archetype === 'freeform-canvas' && ff.originalPreviewUrl && (() => {
                  const isStoryboardBlueprint =
                    !isCurrentSlideReconstructedRef &&
                    (currentSlide.generationMode === 'storyboard-grid' ||
                      ff.cleanTextRemovalSource === 'storyboard-forward-dsl');
                  return (
                    <button
                      type="button"
                      data-testid="toggle-original-overlay-btn"
                      onClick={() => setShowOriginalOverlay((v) => !v)}
                      className={
                        showOriginalOverlay
                          ? 'inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-1 text-[11.5px] font-medium text-emerald-700 transition dark:bg-emerald-500/20 dark:text-emerald-300'
                          : toolbarBtnCls
                      }
                    >
                      <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
                      <span>
                        {isStoryboardBlueprint
                          ? showOriginalOverlay
                            ? '隐藏参考'
                            : '对比参考设计'
                          : showOriginalOverlay
                            ? '隐藏原图'
                            : '对比参考原图'}
                      </span>
                    </button>
                  );
                })()}

                <button
                  type="button"
                  data-testid="toggle-inspector-btn"
                  onClick={() => setInspectorOpen((v) => !v)}
                  className={inspectorOpen ? toolbarActiveBtnCls : toolbarBtnCls}
                >
                  {currentSlide.archetype === 'freeform-canvas' ? (
                    <Layers className="h-3.5 w-3.5" strokeWidth={1.75} />
                  ) : (
                    <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
                  )}
                  <span>
                    {inspectorOpen
                      ? '收起面板'
                      : currentSlide.archetype === 'freeform-canvas'
                        ? '属性 / 图层'
                        : '属性 / 数据'}
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* Transparent VLM Failure Diagnostics Banner */}
          {!isLiveBuilding && vlmBannerState && !vlmBannerDismissed && (
            <div
              data-testid="studio-vlm-failed-banner"
              className="mx-4 mt-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-[14px] border border-rose-500/25 bg-rose-50/95 px-3.5 py-2 text-[11.5px] text-rose-800 dark:border-rose-500/30 dark:bg-rose-950/45 dark:text-rose-200"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-rose-500/15 text-rose-600 dark:bg-rose-400/20 dark:text-rose-300">
                  <Sparkles className="h-3 w-3" strokeWidth={1.85} />
                </span>
                <span className="truncate sm:whitespace-normal">
                  {`视觉大模型（${vlmBannerState.model}）调用失败：${vlmBannerState.errMsg}。请前往「AI 设置」更换支持多模态看图的模型或检查密钥。`}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  data-testid="studio-offline-settings-btn"
                  onClick={handleOpenStudioSettings}
                  className="inline-flex items-center rounded-full bg-rose-600 px-3 py-1 text-[11px] font-medium text-white transition hover:bg-rose-700 dark:bg-rose-500 dark:hover:bg-rose-400"
                >
                  配置 AI 设置
                </button>
                <button
                  type="button"
                  data-testid="studio-offline-dismiss-btn"
                  aria-label="关闭提示"
                  onClick={() => setVlmBannerDismissed(true)}
                  className="rounded-full p-1 text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Collapsible Inline "AI 改本页" Command Bar */}
          {!isLiveBuilding && aiEditOpen && currentSlide && (
            <form
              onSubmit={handleAiEditSlide}
              data-testid="ai-edit-bar"
              className="mx-4 mt-2 flex shrink-0 flex-wrap items-center gap-2 rounded-[16px] border border-black/[0.08] bg-white/90 px-3.5 py-2 text-xs shadow-[0_4px_18px_rgba(0,0,0,0.06)] backdrop-blur-xl dark:border-white/[0.09] dark:bg-[#141416]/90 dark:shadow-[0_6px_24px_rgba(0,0,0,0.5)]"
            >
              <input
                autoFocus
                data-testid="ai-edit-input"
                value={aiEditPrompt}
                onChange={(e) => setAiEditPrompt(e.target.value)}
                placeholder="输入修改指令，如：“把第一张卡改成暖金色” 或 “把右边换成 3 列架构图”"
                className="min-w-[220px] flex-1 rounded-full border border-black/[0.09] bg-[#F5F5F7] px-3.5 py-1.5 text-xs text-[#1D1D1F] outline-none transition placeholder:text-[#8E8E93] focus:border-[#0071E3] focus:bg-white focus:ring-2 focus:ring-[#0071E3]/15 dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:placeholder:text-[#6E6E73] dark:focus:border-[#0A84FF] dark:focus:ring-[#0A84FF]/20"
              />
              <select
                value={aiEditMode}
                onChange={(e) => setAiEditMode(e.target.value as 'patch' | 'redraw')}
                className={toolbarSelectCls}
              >
                <option value="patch" className="bg-white text-[#1D1D1F] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]">
                  局部指令精修
                </option>
                <option value="redraw" className="bg-white text-[#1D1D1F] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]">
                  按当前风格整页重绘
                </option>
              </select>
              <button
                type="submit"
                data-testid="ai-edit-submit-btn"
                disabled={aiEditLoading || !aiEditPrompt.trim()}
                className="inline-flex items-center gap-1.5 rounded-full bg-[#0071E3] px-4 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-[#0077ED] disabled:opacity-45 dark:bg-[#0A84FF] dark:text-white dark:hover:bg-[#2997FF]"
              >
                {aiEditLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>执行修改</span>
              </button>
              <button
                type="button"
                onClick={() => setAiEditOpen(false)}
                className="rounded-full p-1 text-[#6E6E73] transition hover:bg-black/[0.05] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
              >
                <X className="h-4 w-4" />
              </button>
            </form>
          )}

          {/* 2D Centered Scroll-Safe 16:9 Stage Viewport */}
          <div
            ref={stageViewportRef}
            data-testid="stage-viewport"
            className={`relative min-h-0 flex-1 bg-[#F5F5F7] dark:bg-[#0A0A0C] ${
              isLiveBuilding ? 'pointer-events-none overflow-hidden select-none' : 'overflow-auto'
            }`}
          >
            <div
              data-testid={isLiveBuilding ? 'studio-live-stage' : undefined}
              className={`grid min-h-full min-w-full place-items-center p-4 sm:p-5 ${
                isLiveBuilding ? 'pointer-events-none select-none' : ''
              }`}
            >
              {currentSlide &&
                (currentSlide.archetype === 'freeform-canvas' ? (
                  isLiveBuilding ? (
                    <div
                      className="relative"
                      style={{ width: `${stageW}px`, height: `${stageH}px` }}
                    >
                      {!hasCurrentFreeformEls ? (
                        <div
                          style={{ width: `${stageW}px`, height: `${stageH}px` }}
                          className="relative overflow-hidden rounded-[16px] bg-[#EBEBF0] shadow-2xl ring-1 ring-black/[0.1] dark:bg-[#141416] dark:ring-white/[0.12]"
                        >
                          {currentSlide.freeform?.originalPreviewUrl ? (
                            <img
                              src={currentSlide.freeform.originalPreviewUrl}
                              alt={currentSlide.title || ''}
                              draggable={false}
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center gap-2 text-xs text-[#6E6E73] dark:text-[#A1A1A6]">
                              <Loader2 className="h-4 w-4 animate-spin text-[#0071E3] dark:text-[#0A84FF]" />
                              <span>正在准备参考图切片...</span>
                            </div>
                          )}
                        </div>
                      ) : (
                        <FreeformCanvasEditor
                          key={currentSlide.id}
                          slide={currentSlide}
                          designSystem={deck.designSystem}
                          slideIndex={safeIdx}
                          totalSlides={deck.slides.length}
                          deckTitle={deck.title}
                          assets={deck.assets}
                          scale={effectiveScale}
                          selectedIds={[]}
                          onSelectedIdsChange={() => {}}
                          showOriginalOverlay={false}
                          onChange={() => {}}
                          readOnly={true}
                          liveGhostUnderlayUrl={
                            curLiveStage === 'skeleton'
                              ? currentSlide.freeform?.originalPreviewUrl
                              : undefined
                          }
                          liveCraftView={liveCrafting.craftView}
                        />
                      )}
                      <LiveCraftingOverlay
                        scale={effectiveScale}
                        stageW={stageW}
                        stageH={stageH}
                        cursor={liveCrafting.cursor}
                        marquee={liveCrafting.marquee}
                      />
                      <div
                        data-testid="studio-live-stage-caption"
                        className="pointer-events-none absolute bottom-4 left-1/2 z-30 flex max-w-[88%] -translate-x-1/2 items-center gap-2 rounded-full border border-white/25 bg-[#1D1D1F]/80 px-4 py-2 text-xs font-medium text-white shadow-[0_8px_30px_rgba(0,0,0,0.28)] backdrop-blur-xl dark:border-white/15 dark:bg-[#141416]/88"
                      >
                        <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[#0A84FF]" />
                        <span className="truncate">{liveCaptionText}</span>
                      </div>
                    </div>
                  ) : (
                    <FreeformCanvasEditor
                      key={currentSlide.id}
                      slide={currentSlide}
                      designSystem={deck.designSystem}
                      slideIndex={safeIdx}
                      totalSlides={deck.slides.length}
                      deckTitle={deck.title}
                      assets={deck.assets}
                      scale={effectiveScale}
                      selectedIds={selectedIds}
                      onSelectedIdsChange={setSelectedIds}
                      showOriginalOverlay={showOriginalOverlay}
                      onChange={(updated, coalesce = true) => handleSlideChange(updated, coalesce)}
                      onMasterChromeTextCommit={handleMasterChromeTextCommit}
                      onMasterChromePatch={handleMasterChromePatch}
                      onMasterChromeDelete={handleMasterChromeDelete}
                      onDetachMasterChrome={handleDetachMasterChrome}
                      onCopyPasteFeedback={showToast}
                      onRequestInspector={(el) => {
                        setSelectedIds([el.id]);
                        setInspectorOpen(true);
                        if (el.kind === 'chart' || el.kind === 'table') {
                          setInspectorFocus({ section: el.kind, ts: Date.now() });
                        }
                      }}
                    />
                  )
                ) : (
                  <div
                    data-testid="slide-stage-box"
                    style={{ width: `${stageW}px`, height: `${stageH}px` }}
                    className="relative overflow-hidden rounded-[12px] ring-1 ring-black/[0.09] shadow-[0_18px_50px_rgba(0,0,0,0.12)] dark:ring-white/[0.09] dark:shadow-[0_24px_80px_rgba(0,0,0,0.72)]"
                  >
                    <SlideCanvasPreview
                      slide={currentSlide}
                      designSystem={deck.designSystem}
                      slideIndex={safeIdx}
                      totalSlides={deck.slides.length}
                      deckTitle={deck.title}
                      assets={deck.assets}
                      interactive={!isLiveBuilding}
                      onInlineEdit={handleInlineEdit}
                      onEditTrigger={(trigger) => openDataEditor(trigger)}
                    />
                    {isLiveBuilding && (
                      <div
                        data-testid="studio-live-stage-caption"
                        className="pointer-events-none absolute bottom-4 left-1/2 z-30 flex max-w-[88%] -translate-x-1/2 items-center gap-2 rounded-full border border-white/25 bg-[#1D1D1F]/80 px-4 py-2 text-xs font-medium text-white shadow-[0_8px_30px_rgba(0,0,0,0.28)] backdrop-blur-xl dark:border-white/15 dark:bg-[#141416]/88"
                      >
                        <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[#0A84FF]" />
                        <span className="truncate">{liveCaptionText}</span>
                      </div>
                    )}
                  </div>
                ))}
            </div>
          </div>

          {/* Read-Only Bottom Pager & Status Bar during Live Building */}
          {isLiveBuilding && currentSlide && (
            <div
              data-testid="live-stage-footer"
              className="pointer-events-none shrink-0 border-t border-black/[0.08] bg-white/85 px-4 py-2 select-none backdrop-blur-xl dark:border-white/[0.09] dark:bg-[#141416]/85"
            >
              <div className="flex items-center justify-between gap-3">
                {/* Left: Read-Only Pager */}
                <div className="flex items-center gap-1 opacity-75">
                  <button type="button" disabled className={footerIconBtnCls}>
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="min-w-[50px] text-center text-xs font-medium tabular-nums text-[#6E6E73] dark:text-[#A1A1A6]">
                    {safeIdx + 1} / {deck.slides.length}
                  </span>
                  <button type="button" disabled className={footerIconBtnCls}>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>

                {/* Center: Live Read-Only Status Strip */}
                <div className="flex min-w-0 flex-1 items-center gap-2 rounded-full px-3 py-1 text-left text-xs text-[#6E6E73] dark:text-[#A1A1A6]">
                  <Sparkles
                    className="h-3.5 w-3.5 shrink-0 text-[#0071E3] dark:text-[#0A84FF]"
                    strokeWidth={1.85}
                  />
                  <span className="shrink-0 font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                    实时创作视图
                  </span>
                  <span className="truncate">
                    {currentSlide.title
                      ? `第 ${safeIdx + 1} 页 · ${currentSlide.title} · ${liveCrafting.liveActionSummary}`
                      : liveCaptionText}
                  </span>
                </div>

                {/* Right: Read-Only Zoom Indicator */}
                <div className="flex shrink-0 items-center gap-1 opacity-75">
                  <button type="button" disabled className={footerIconBtnCls}>
                    <Minus className="h-3 w-3" />
                  </button>
                  <span className="inline-flex h-7 items-center rounded-full border border-black/[0.08] bg-[#F5F5F7] px-2.5 text-[11px] font-medium tabular-nums text-[#1D1D1F] dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]">
                    适应屏幕 ({Math.round(effectiveScale * 100)}%)
                  </span>
                  <button type="button" disabled className={footerIconBtnCls}>
                    <Plus className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    disabled
                    className={`hidden sm:inline-flex ${footerIconBtnCls}`}
                  >
                    <Maximize2 className="h-3 w-3" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Collapsible Bottom Bar: Pager + Multi-Line Speaker Notes + Zoom Control */}
          {!isLiveBuilding && currentSlide && (
            <div className="shrink-0 border-t border-black/[0.08] bg-white/85 px-4 py-2 backdrop-blur-xl dark:border-white/[0.09] dark:bg-[#141416]/85">
              <div className="flex items-center justify-between gap-3">
                {/* Left: Pager */}
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => selectSlide(Math.max(0, safeIdx - 1))}
                    disabled={safeIdx === 0}
                    className={footerIconBtnCls}
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="min-w-[50px] text-center text-xs font-medium tabular-nums text-[#6E6E73] dark:text-[#A1A1A6]">
                    {safeIdx + 1} / {deck.slides.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => selectSlide(Math.min(deck.slides.length - 1, safeIdx + 1))}
                    disabled={safeIdx >= deck.slides.length - 1}
                    className={footerIconBtnCls}
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>

                {/* Center: Speaker Notes Toggle + 1-line summary */}
                <button
                  type="button"
                  data-testid="toggle-notes-btn"
                  onClick={() => setNotesExpanded((v) => !v)}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-full px-3 py-1 text-left text-xs transition hover:bg-[#F5F5F7] dark:hover:bg-[#1C1C1E]"
                >
                  <StickyNote className="h-3.5 w-3.5 shrink-0 text-[#6E6E73] dark:text-[#A1A1A6]" strokeWidth={1.75} />
                  <span className="shrink-0 font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                    演讲备注
                  </span>
                  <span className="truncate text-[#6E6E73] dark:text-[#A1A1A6]">
                    {currentSlide.speakerNotes?.trim() || '点击展开编辑多行演讲备注（同步导出 .pptx）'}
                  </span>
                  {notesExpanded ? (
                    <ChevronDown className="ml-auto h-3.5 w-3.5 shrink-0 text-[#6E6E73] dark:text-[#A1A1A6]" />
                  ) : (
                    <ChevronUp className="ml-auto h-3.5 w-3.5 shrink-0 text-[#6E6E73] dark:text-[#A1A1A6]" />
                  )}
                </button>

                {/* Right: Zoom Controls */}
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => handleZoomStep(-0.15)}
                    title="缩小画布"
                    className={footerIconBtnCls}
                  >
                    <Minus className="h-3 w-3" />
                  </button>
                  <select
                    data-testid="zoom-select"
                    aria-label="画布缩放比例"
                    value={String(zoomMode)}
                    onChange={(e) => {
                      const v = e.target.value;
                      setZoomMode(v === 'fit' ? 'fit' : (Number(v) as ZoomMode));
                    }}
                    className="h-7 rounded-full border border-black/[0.08] bg-[#F5F5F7] px-2.5 text-[11px] font-medium text-[#1D1D1F] outline-none dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]"
                  >
                    {ZOOM_OPTIONS.map((z) => (
                      <option
                        key={z.value}
                        value={z.value}
                        className="bg-white text-[#1D1D1F] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]"
                      >
                        {z.value === 'fit'
                          ? `适应屏幕 (${Math.round(fitScale * 100)}%)`
                          : z.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => handleZoomStep(0.15)}
                    title="放大画布"
                    className={footerIconBtnCls}
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setZoomMode('fit')}
                    title="一键适应屏幕"
                    className={`hidden sm:inline-flex ${footerIconBtnCls}`}
                  >
                    <Maximize2 className="h-3 w-3" />
                  </button>
                </div>
              </div>

              {/* Expanded Multi-Line Speaker Notes Textarea */}
              {notesExpanded && (
                <div className="mt-2 border-t border-black/[0.06] pt-2 dark:border-white/[0.07]">
                  <div className="mb-1 flex items-center justify-between text-[11px] text-[#6E6E73] dark:text-[#A1A1A6]">
                    <span>多行演讲者逐字稿 / 提词备注（按 Enter 换行，导出写入 .pptx 备注页）</span>
                    <span className="tabular-nums">
                      {(currentSlide.speakerNotes || '').length} 字
                    </span>
                  </div>
                  <textarea
                    data-testid="speaker-notes-textarea"
                    rows={4}
                    value={currentSlide.speakerNotes || ''}
                    onChange={(e) =>
                      handleSlideChange({ ...currentSlide, speakerNotes: e.target.value })
                    }
                    placeholder="在此输入本页多行演讲逐字稿、转场过渡词与重点强调提醒..."
                    className="w-full resize-y rounded-[14px] border border-black/[0.09] bg-[#F5F5F7] p-2.5 text-xs leading-relaxed text-[#1D1D1F] outline-none transition placeholder:text-[#8E8E93] focus:border-[#0071E3] focus:bg-white focus:ring-2 focus:ring-[#0071E3]/15 dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:placeholder:text-[#6E6E73] dark:focus:border-[#0A84FF] dark:focus:ring-[#0A84FF]/20"
                  />
                </div>
              )}
            </div>
          )}
        </main>

        {/* Collapsible Right Context Inspector + Layers Drawer */}
        {!isLiveBuilding && inspectorOpen && currentSlide && (
          <aside
            data-testid="studio-inspector-drawer"
            className="flex w-96 shrink-0 flex-col border-l border-black/[0.08] bg-white shadow-[0_0_40px_rgba(0,0,0,0.06)] dark:border-white/[0.09] dark:bg-[#141416] dark:shadow-[0_0_48px_rgba(0,0,0,0.55)]"
          >
            <div className="flex items-center justify-between border-b border-black/[0.08] px-4 py-3 dark:border-white/[0.09]">
              <span className="text-xs font-semibold tracking-[-0.01em] text-[#1D1D1F] dark:text-[#F5F5F7]">
                {selectedFreeformEls.length > 0
                  ? `元素精修 (${selectedFreeformEls.length})`
                  : '页面属性与图层管理'}
              </span>
              <button
                type="button"
                aria-label="关闭属性面板"
                onClick={() => setInspectorOpen(false)}
                className="flex h-7 w-7 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.05] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1">
              <SlideInspector
                key={currentSlide.id}
                slide={currentSlide}
                designSystem={deck.designSystem}
                slideIndex={safeIdx}
                totalSlides={deck.slides.length}
                deckTitle={deck.title}
                assets={deck.assets}
                aiConfig={localAiConfig}
                selectedIds={selectedIds}
                onSelectedIdsChange={setSelectedIds}
                showOriginalOverlay={showOriginalOverlay}
                isReconstructedRef={isCurrentSlideReconstructedRef}
                onToggleOriginalOverlay={() => setShowOriginalOverlay((v) => !v)}
                onOpenAiEditSlide={() => setAiEditOpen(true)}
                onUpdateDesignSystem={handleUpdateDesignSystem}
                onDetachMasterChrome={() => handleDetachMasterChrome()}
                onOpenWebImageSearch={(req) =>
                  setWebImageModal({
                    open: true,
                    mode: req.target === 'element' ? 'replace-element' : 'replace-bg',
                    elementId: req.elementId,
                    initialQuery: req.initialQuery,
                    orientation: req.orientation,
                    title: req.target === 'element' ? '联网搜图 · 替换选中图片' : '联网搜图 · 替换整页背景',
                  })
                }
                focusSection={inspectorFocus}
                onChange={(updated, coalesce = false) => handleSlideChange(updated, coalesce)}
              />
            </div>
          </aside>
        )}
      </div>

      {/* Web Image Search Modal (Real Photography Insert / Replace) */}
      <WebImageSearchModal
        open={!isLiveBuilding && webImageModal.open}
        initialQuery={webImageModal.initialQuery}
        initialOrientation={webImageModal.orientation}
        title={webImageModal.title}
        onClose={() => setWebImageModal((prev) => ({ ...prev, open: false }))}
        onSelect={(dataUrl, meta) => {
          if (!currentSlide) return;
          if (webImageModal.mode === 'replace-element' && webImageModal.elementId) {
            updateSingleFreeform(
              webImageModal.elementId,
              {
                src: dataUrl,
                imageSource: 'web',
                sourceUrl: meta.sourceUrl,
                sourceHost: meta.host,
                sourceTitle: meta.title,
                assetRef: undefined,
                svgMarkup: undefined,
                transparentAsset: false,
                fit: 'cover',
              },
              false,
            );
            showToast(`已替换为真实联网图片（来源: ${meta.host}）`);
          } else if (webImageModal.mode === 'replace-bg') {
            if (currentSlide.archetype === 'freeform-canvas' && currentSlide.freeform) {
              handleSlideChange(
                {
                  ...currentSlide,
                  freeform: {
                    ...currentSlide.freeform,
                    backgroundDataUrl: dataUrl,
                    backgroundSource: 'web',
                    backgroundSourceUrl: meta.sourceUrl,
                    backgroundSourceHost: meta.host,
                  },
                },
                false,
              );
            } else {
              handleSlideChange(
                {
                  ...currentSlide,
                  visual: {
                    ...currentSlide.visual,
                    mode:
                      currentSlide.archetype === 'split-editorial' ||
                      currentSlide.archetype === 'magazine-asymmetric' ||
                      currentSlide.archetype === 'section-divider'
                        ? 'bespoke-illustration'
                        : 'custom-bg',
                    imageDataUrl: dataUrl,
                  },
                },
                false,
              );
            }
            showToast(`已替换为真实联网实景图（来源: ${meta.host}）`);
          } else {
            const maxZ = ffElements.reduce((m, el) => Math.max(m, el.zIndex ?? 1), 0);
            const id = `img_web_${Date.now().toString(36)}`;
            const aspect = meta.width && meta.height ? meta.width / Math.max(1, meta.height) : 4 / 3;
            const boxW = aspect >= 1 ? 420 : Math.max(220, Math.round(320 * aspect));
            const boxH = aspect >= 1 ? Math.max(200, Math.round(420 / aspect)) : 320;
            const next: FreeformElement = {
              id,
              name: (meta.title || '实景图片').slice(0, 20),
              kind: 'image',
              x: 680,
              y: 160,
              w: Math.min(520, boxW),
              h: Math.min(420, boxH),
              zIndex: maxZ + 1,
              opacity: 1,
              src: dataUrl,
              imageSource: 'web',
              sourceUrl: meta.sourceUrl,
              sourceHost: meta.host,
              sourceTitle: meta.title,
              fit: 'cover',
              radiusPx: 14,
              transparentAsset: false,
            };
            updateFreeformEls([...ffElements, next], false);
            setSelectedIds([id]);
            showToast(`已插入真实联网图片（来源: ${meta.host}）`);
          }
        }}
      />

      {/* Fullscreen Presentation Overlay */}
      {!isLiveBuilding && presenting && (
        <PresentationOverlay
          slides={deck.slides}
          initialIndex={safeIdx}
          designSystem={deck.designSystem}
          deckTitle={deck.title}
          assets={deck.assets}
          onClose={handleClosePresent}
        />
      )}

      {/* AI Provider Settings Modal (1-click accessible from Studio VLM alert banner & image import) */}
      <SettingsModal
        open={!isLiveBuilding && studioSettingsOpen}
        config={localAiConfig}
        onSave={handleSaveStudioSettings}
        onClose={() => setStudioSettingsOpen(false)}
      />
    </div>
  );
}
