'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe,
  Loader2,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  DeckStudio,
  type DeckLiveBuildState,
  type SlideLiveStage,
} from '@/components/DeckStudio';
import { HeroShowcase } from '@/components/HeroShowcase';
import {
  BrandPrismLogo,
  ImportTrayIcon,
  MoonGlyph,
  SunGlyph,
} from '@/components/Icons';
import { OutlineEditor } from '@/components/OutlineEditor';
import {
  ReconstructWorkspace,
  isSupportedRasterImageFile,
} from '@/components/ReconstructWorkspace';
import {
  DEFAULT_CLIENT_AI_CONFIG,
  SettingsModal,
} from '@/components/SettingsModal';
import { ThemePicker } from '@/components/ThemePicker';
import {
  AI_CONFIG_STORAGE_KEY,
  UserMenu,
  checkAuthRequiredResponse,
  getScopedAiConfigStorageKey,
  redirectToLogin,
} from '@/components/UserMenu';
import { hasUsableVisionConfig, type AiProviderConfig } from '@/lib/ai/config';
import type { AuthAccessMode, AuthMeResponse, PublicUser } from '@/lib/auth/config';
import {
  CONTENT_DENSITY_META,
  CONTENT_DENSITY_OPTIONS,
  ContentDensitySchema,
  formatSlideItemToOutlineKeyPoint,
  type ContentDensity,
  type DeckOutline,
  type DeckSpec,
  type DesignSystem,
  type SlideSpec,
  type ThemeId,
} from '@/lib/schema/slide-spec';
import type { DeckSummary } from '@/lib/storage/deck-store';
import { AUTO_ADAPTIVE_THEME, THEME_LIST, THEME_PRESETS } from '@/lib/themes/presets';

type AppStage = 'create' | 'outline' | 'generating' | 'studio';
type CreationTab = 'topic' | 'reconstruct' | 'makeover';
type UiTheme = 'light' | 'dark';

const STORAGE_KEY = AI_CONFIG_STORAGE_KEY;
const UI_THEME_KEY = 'slidecraft_ui_theme_v1';
const WEB_SEARCH_KEY = 'slidecraft_web_search_v1';
const CONTENT_DENSITY_KEY = 'slidecraft_content_density_v1';

const NAV_TABS: Array<{ id: CreationTab; label: string }> = [
  { id: 'topic', label: '智能创作' },
  { id: 'reconstruct', label: '参考图还原' },
  { id: 'makeover', label: '旧稿焕新' },
];

const AUDIENCE_PRESETS = [
  '自动识别',
  '高管评审',
  '融资路演',
  '产品发布',
  '方案提案',
  '课程培训',
] as const;

const SLIDE_COUNT_QUICK_PICKS = [3, 5, 9, 12, 15] as const;

const DENSITY_SHORT_HINTS: Record<ContentDensity, string> = {
  concise: '精简留白',
  balanced: '均衡推荐',
  detailed: '详实论据',
};

const LIVE_KEEP_PREV_TOKEN = '__SC_KEEP_PREV__';

const LIVE_STAGE_META: Record<string, { stage: SlideLiveStage; label: string }> = {
  perceiving: { stage: 'perceiving', label: '拆解版式' },
  skeleton: { stage: 'skeleton', label: '填充图文' },
  hydrated: { stage: 'hydrating', label: '注入配图' },
  polishing: { stage: 'polishing', label: '精修排版' },
  measured: { stage: 'done', label: '已就绪' },
};

function mergeLiveSlidePatch(
  prevSlide: SlideSpec | undefined,
  patchSlide: SlideSpec,
): SlideSpec {
  if (!patchSlide.freeform) return patchSlide;
  const prevFf = prevSlide?.freeform;
  const prevElemSrcById = new Map<string, string>();
  for (const el of prevFf?.elements || []) {
    if (el.src && el.src !== LIVE_KEEP_PREV_TOKEN) {
      prevElemSrcById.set(el.id, el.src);
    }
  }
  const nextBgDataUrl =
    patchSlide.freeform.backgroundDataUrl === LIVE_KEEP_PREV_TOKEN
      ? prevFf?.backgroundDataUrl
      : patchSlide.freeform.backgroundDataUrl;
  const nextOrigPreview = patchSlide.freeform.originalPreviewUrl || prevFf?.originalPreviewUrl;
  const nextElements = (patchSlide.freeform.elements || []).map((el) =>
    el.src === LIVE_KEEP_PREV_TOKEN ? { ...el, src: prevElemSrcById.get(el.id) } : el,
  );
  return {
    ...patchSlide,
    freeform: {
      ...patchSlide.freeform,
      backgroundDataUrl: nextBgDataUrl,
      ...(nextOrigPreview !== undefined ? { originalPreviewUrl: nextOrigPreview } : {}),
      elements: nextElements,
    },
  };
}

function buildOutlineFromDeck(deck: DeckSpec): DeckOutline {
  const brandNorm = (deck.designSystem.brandName || '').trim();
  const NON_BODY_ROLES = new Set([
    'primary-title',
    'subtitle',
    'header',
    'footer',
    'page-counter',
    'section-numeral',
    'caption',
  ]);
  return {
    title: deck.title,
    subtitle: deck.subtitle,
    language: deck.language,
    themeId: deck.themeId,
    contentDensity: deck.contentDensity ?? 'balanced',
    ...(deck.designSystem.customStylePrompt
      ? { customStylePrompt: deck.designSystem.customStylePrompt }
      : {}),
    ...(deck.themeId === 'auto-adaptive' ? { artDirection: deck.designSystem } : {}),
    slides: deck.slides.map((s, idx) => {
      const arch =
        s.archetype === 'freeform-canvas'
          ? s.sourceArchetype ||
            (idx === 0
              ? 'hero-cover'
              : idx === deck.slides.length - 1 && deck.slides.length >= 2
                ? 'closing-cta'
                : 'magazine-asymmetric')
          : s.archetype;
      const itemPoints = (s.items || [])
        .map((it) => formatSlideItemToOutlineKeyPoint(it))
        .filter((t): t is string => Boolean(t));
      const canStayItemless =
        Array.isArray(s.items) ||
        arch === 'hero-cover' ||
        arch === 'closing-cta' ||
        arch === 'fullbleed-visual' ||
        arch === 'section-divider' ||
        arch === 'quote-spotlight';
      const excludedTexts = new Set(
        [s.title, s.subtitle, s.kicker, deck.title, deck.subtitle, brandNorm]
          .map((t) => (t || '').trim())
          .filter(Boolean),
      );
      const freeformPoints =
        itemPoints.length > 0 || Array.isArray(s.items)
          ? itemPoints
          : (s.freeform?.elements || [])
              .filter((e) => {
                if (e.kind !== 'text' || !e.text?.trim()) return false;
                if (e.layoutRole === 'chrome-header' || e.layoutRole === 'chrome-footer') return false;
                if (e.textRole && NON_BODY_ROLES.has(e.textRole)) return false;
                const clean = e.text.trim().replace(/\s*\n\s*/g, ' ');
                if (excludedTexts.has(clean) || /^\d{1,2}\s*\/\s*\d{1,2}$/.test(clean)) return false;
                if (brandNorm && clean.includes(brandNorm) && clean.includes('|')) return false;
                return true;
              })
              .slice(0, 6)
              .map((e) => e.text!.trim().replace(/\s*\n\s*/g, ' '));
      const hasFreeformChart = Boolean(s.freeform?.elements?.some((e) => e.kind === 'chart'));
      const hasFreeformTable = Boolean(s.freeform?.elements?.some((e) => e.kind === 'table'));
      return {
        id: s.id || `s_${idx + 1}`,
        order: idx + 1,
        archetype: arch,
        title: s.title || `第 ${idx + 1} 页`,
        purpose:
          (idx === 0 && arch === 'hero-cover'
            ? s.subtitle || deck.subtitle || s.takeaway
            : s.subtitle || s.takeaway || s.kicker) || '核心内容阐述',
        keyPoints:
          freeformPoints.length > 0
            ? freeformPoints
            : canStayItemless
              ? []
              : [s.title || '核心要点'],
        needsVisual: true,
        ...(s.visual?.prompt ? { visualIdea: s.visual.prompt } : {}),
        needsChart: Boolean(s.chart || hasFreeformChart),
        needsTable: Boolean(s.table || hasFreeformTable),
      };
    }),
  };
}

export default function HomePage() {
  const [uiTheme, setUiTheme] = useState<UiTheme>('light');
  const [stage, setStage] = useState<AppStage>('create');
  const [activeTab, setActiveTab] = useState<CreationTab>('topic');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [setupStep, setSetupStep] = useState<'compose' | 'configure'>('compose');
  const [aiConfig, setAiConfig] = useState<AiProviderConfig>(DEFAULT_CLIENT_AI_CONFIG);
  const [authState, setAuthState] = useState<{
    authEnabled: boolean;
    accessMode: AuthAccessMode;
    authenticated: boolean;
    isGuest: boolean;
    user: PublicUser | null;
    allowServerKeys: boolean;
  }>({
    authEnabled: false,
    accessMode: 'required',
    authenticated: false,
    isGuest: false,
    user: null,
    allowServerKeys: true,
  });

  // Health & saved decks
  const [browserReady, setBrowserReady] = useState<boolean | null>(null);
  const [hasEnvKey, setHasEnvKey] = useState(false);
  const [hasEnvVisionKey, setHasEnvVisionKey] = useState(false);
  const [hasEnvImageKey, setHasEnvImageKey] = useState(false);
  const [hasEnvGeminiImageKey, setHasEnvGeminiImageKey] = useState(false);
  const [savedDecks, setSavedDecks] = useState<DeckSummary[]>([]);
  const [showAllDecks, setShowAllDecks] = useState(false);
  const [deckSearchQuery, setDeckSearchQuery] = useState('');
  const [deckManageMode, setDeckManageMode] = useState(false);
  const [selectedDeckIds, setSelectedDeckIds] = useState<string[]>([]);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  // Creation Form state (Tab 1)
  const [topic, setTopic] = useState('');
  const [enableWebSearch, setEnableWebSearch] = useState(true);
  const [contentDensity, setContentDensity] = useState<ContentDensity>('balanced');
  const [dualExtractGraphics, setDualExtractGraphics] = useState(true);
  const [audience, setAudience] = useState('自动识别');
  const [slideCount, setSlideCount] = useState(9);
  const [slideCountDraft, setSlideCountDraft] = useState<string | null>(null);
  const [showMoreOptions, setShowMoreOptions] = useState(false);
  const [showDocPreview, setShowDocPreview] = useState(false);
  const [language, setLanguage] = useState<'zh-CN' | 'en-US'>('zh-CN');
  const [selectedThemeId, setSelectedThemeId] = useState<ThemeId>('auto-adaptive');
  const [customStylePrompt, setCustomStylePrompt] = useState('');
  const [brandName, setBrandName] = useState('幻构动力 · SlideCraft');
  const [brandLogoDataUrl, setBrandLogoDataUrl] = useState<string | undefined>();
  const [customDesignSystem, setCustomDesignSystem] = useState<DesignSystem | null>(null);

  // Uploaded Document & drag-drop state
  const [parsingDoc, setParsingDoc] = useState(false);
  const [docInfo, setDocInfo] = useState<{
    fileName: string;
    charCount: number;
    rawFile?: File;
  } | null>(null);
  const [sourceText, setSourceText] = useState('');
  const [composerDragOver, setComposerDragOver] = useState(false);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);

  // Tab 2: Reference Image / PDF Native Reconstruction
  const [reconFiles, setReconFiles] = useState<File[]>([]);
  const [reconstructingRef, setReconstructingRef] = useState(false);

  // Tab 3: Old PPTX Makeover & Corporate Template
  const [makeoverFile, setMakeoverFile] = useState<File | null>(null);
  const [makeoverDragOver, setMakeoverDragOver] = useState(false);
  const [makingOver, setMakingOver] = useState(false);
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(null);
  const [activeTemplateName, setActiveTemplateName] = useState<string | null>(null);
  const [uploadingTemplate, setUploadingTemplate] = useState(false);

  // Active Pipeline state
  const [loadingOutline, setLoadingOutline] = useState(false);
  const [regeneratingOutline, setRegeneratingOutline] = useState(false);
  const [planningElapsedSec, setPlanningElapsedSec] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [outline, setOutline] = useState<DeckOutline | null>(null);
  const [genPercent, setGenPercent] = useState(0);
  const [genMessage, setGenMessage] = useState('正在绘制整套动态宫格设计原稿...');
  const [liveBuild, setLiveBuild] = useState<DeckLiveBuildState | null>(null);
  const [activeDeck, setActiveDeck] = useState<DeckSpec | null>(null);

  const universalFileInputRef = useRef<HTMLInputElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const outlineAbortRef = useRef<AbortController | null>(null);
  const deckGenAbortRef = useRef<AbortController | null>(null);
  const isReconstructingRef = useRef(false);

  const handleReconstructingChange = useCallback((next: boolean) => {
    isReconstructingRef.current = next;
    setReconstructingRef(next);
  }, []);

  useEffect(() => {
    if (!loadingOutline) {
      setPlanningElapsedSec(0);
      return;
    }
    setPlanningElapsedSec(0);
    const timer = window.setInterval(() => {
      setPlanningElapsedSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [loadingOutline]);

  useEffect(() => {
    return () => {
      outlineAbortRef.current?.abort();
      deckGenAbortRef.current?.abort();
    };
  }, []);

  const isDark = uiTheme === 'dark';
  const isCustomAudience = !(AUDIENCE_PRESETS as readonly string[]).includes(audience);
  const currentThemePreset = THEME_PRESETS[selectedThemeId] ?? THEME_PRESETS['obsidian-gold'];
  const trimmedCustomStyle = customStylePrompt.trim();
  const shortCustomStyle =
    trimmedCustomStyle.length > 14 ? `${trimmedCustomStyle.slice(0, 14)}…` : trimmedCustomStyle;
  const paletteShortName = customDesignSystem
    ? customDesignSystem.name.split(' · ')[0]
    : selectedThemeId === 'auto-adaptive'
      ? 'AI 自动配色'
      : currentThemePreset.name.split(' · ')[0];
  const activeThemeSummary = shortCustomStyle
    ? selectedThemeId === 'auto-adaptive' && !customDesignSystem
      ? `${shortCustomStyle} · AI 配色`
      : `${shortCustomStyle} · ${paletteShortName}`
    : paletteShortName;
  const moreOptionsSummary = [
    activeThemeSummary,
    language === 'en-US' ? 'EN' : '中文',
    audience.trim() && audience.trim() !== '自动识别' ? audience.trim() : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const returnToCompose = () => {
    setErrorMsg(null);
    setSetupStep('compose');
  };
  const hasConfiguredLlmKey = Boolean(aiConfig.llmApiKey.trim() || hasEnvKey);
  const hasConfiguredVisionKey = Boolean(hasUsableVisionConfig(aiConfig) || hasEnvVisionKey);
  const hasGeminiImageKey = Boolean(
    hasEnvGeminiImageKey ||
      (aiConfig.imageProvider === 'gemini' && aiConfig.imageApiKey.trim()) ||
      (aiConfig.llmBaseUrl.includes('generativelanguage.googleapis.com') &&
        aiConfig.llmApiKey.trim()),
  );
  const hasExternalImageKey = Boolean(
    hasEnvImageKey ||
      (aiConfig.imageProvider !== 'procedural' && aiConfig.imageApiKey.trim()) ||
      hasGeminiImageKey,
  );
  const missingDeckKeyLabels: string[] = [
    ...(!hasConfiguredLlmKey ? ['大语言模型 Key'] : []),
    ...(!hasConfiguredVisionKey ? ['多模态视觉模型 Key'] : []),
    ...(!hasExternalImageKey ? ['生图模型 Key'] : []),
  ];

  const refreshDecks = async () => {
    try {
      const res = await fetch('/api/decks');
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (Array.isArray(data.decks)) setSavedDecks(data.decks);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    let cancelled = false;

    // Sync initial UI theme with persisted preference / html.dark class
    try {
      const storedTheme = localStorage.getItem(UI_THEME_KEY);
      const initialDark =
        storedTheme === 'dark' ||
        (storedTheme === null && document.documentElement.classList.contains('dark'));
      const nextTheme: UiTheme = initialDark ? 'dark' : 'light';
      setUiTheme(nextTheme);
      document.documentElement.classList.toggle('dark', nextTheme === 'dark');
    } catch {
      // ignore
    }

    try {
      const storedWebSearch = localStorage.getItem(WEB_SEARCH_KEY);
      if (storedWebSearch !== null) {
        const wsEnabled = storedWebSearch === 'true';
        setEnableWebSearch(wsEnabled);
      }
    } catch {
      // ignore
    }

    try {
      const storedDensity = localStorage.getItem(CONTENT_DENSITY_KEY);
      const parsedDensity = ContentDensitySchema.safeParse(storedDensity);
      if (parsedDensity.success) {
        setContentDensity(parsedDensity.data);
      }
    } catch {
      // ignore
    }

    const loadScopedAiConfig = (authEnabled: boolean, userId?: string | null) => {
      try {
        const key = getScopedAiConfigStorageKey(authEnabled, userId);
        const saved = localStorage.getItem(key);
        if (saved) {
          const merged = { ...DEFAULT_CLIENT_AI_CONFIG, ...JSON.parse(saved) } as AiProviderConfig;
          setAiConfig(merged);
        } else if (authEnabled) {
          setAiConfig(DEFAULT_CLIENT_AI_CONFIG);
        }
      } catch {
        // ignore
      }
    };

    const loadHealthAndDecks = () => {
      fetch('/api/health', { cache: 'no-store' })
        .then((r) => r.json())
        .then((d) => {
          if (cancelled) return;
          setBrowserReady(Boolean(d.browserReady));
          setHasEnvKey(Boolean(d.hasEnvLlmKey));
          setHasEnvVisionKey(Boolean(d.hasEnvVisionKey));
          setHasEnvImageKey(Boolean(d.hasEnvImageKey));
          setHasEnvGeminiImageKey(Boolean(d.hasEnvGeminiImageKey));
        })
        .catch(() => {
          if (!cancelled) setBrowserReady(false);
        });

      void refreshDecks();
    };

    fetch('/api/auth/me', { cache: 'no-store' })
      .then((r) => r.json() as Promise<AuthMeResponse>)
      .then((me) => {
        if (cancelled) return;
        const enabled = Boolean(me?.authEnabled);
        const authenticated = Boolean(me?.authenticated);
        const accessMode: AuthAccessMode = me?.accessMode ?? 'required';
        const isGuest = Boolean(me?.isGuest);
        if (enabled && !authenticated && !isGuest && accessMode !== 'guest-byok') {
          redirectToLogin();
          return;
        }
        const activeUser = authenticated ? (me?.user ?? null) : null;
        setAuthState({
          authEnabled: enabled,
          accessMode,
          authenticated,
          isGuest,
          user: activeUser,
          allowServerKeys: me?.allowServerKeys ?? !enabled,
        });
        loadScopedAiConfig(enabled, activeUser?.id ?? null);
        loadHealthAndDecks();
      })
      .catch(() => {
        if (cancelled) return;
        loadScopedAiConfig(false, null);
        loadHealthAndDecks();
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const toggleWebSearch = () => {
    setEnableWebSearch((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(WEB_SEARCH_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const handleContentDensityChange = (next: ContentDensity) => {
    setContentDensity(next);
    try {
      localStorage.setItem(CONTENT_DENSITY_KEY, next);
    } catch {
      // ignore
    }
  };

  const toggleUiTheme = () => {
    setUiTheme((prev) => {
      const next: UiTheme = prev === 'dark' ? 'light' : 'dark';
      document.documentElement.classList.toggle('dark', next === 'dark');
      try {
        localStorage.setItem(UI_THEME_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  };

  const handleSaveSettings = (next: AiProviderConfig) => {
    setAiConfig(next);
    try {
      const key = getScopedAiConfigStorageKey(
        authState.authEnabled,
        authState.authenticated ? authState.user?.id : null,
      );
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const parseDocumentFile = async (file: File) => {
    setParsingDoc(true);
    setErrorMsg(null);
    setInfoNotice(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/api/parse-document', { method: 'POST', body: fd });
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) throw new Error(data.error || '解析文档失败');
      setDocInfo({ fileName: data.fileName, charCount: data.charCount, rawFile: file });
      setSourceText(data.text);
      if (!topic.trim()) {
        setTopic(file.name.replace(/\.[^.]+$/, ''));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '文档上传解析失败');
    } finally {
      setParsingDoc(false);
    }
  };

  /** Smart universal file router for Composer drop or "导入资料 / 上传文件" */
  const handleUniversalFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;

    setErrorMsg(null);
    setInfoNotice(null);

    const rasterImages = list.filter(
      (f) => isSupportedRasterImageFile(f) && f.size > 0 && f.size <= 20 * 1024 * 1024,
    );
    if (rasterImages.length > 0) {
      const kept = rasterImages.slice(0, 15);
      setReconFiles(kept);
      setActiveTab('reconstruct');
      setInfoNotice(
        rasterImages.length > 15
          ? `已识别 ${rasterImages.length} 张参考图，已自动保留前 15 张并切换至「参考图还原」`
          : `已识别 ${kept.length} 张参考图，已自动切换至「参考图还原」`,
      );
      return;
    }

    if (
      list.some(
        (f) =>
          isSupportedRasterImageFile(f) ||
          f.type.startsWith('image/') ||
          /\.(?:svgz?|ico|heic|heif|tiff?)$/i.test(f.name),
      )
    ) {
      setErrorMsg('参考图仅支持 20MB 以内的 PNG、JPG、WebP 等位图图片（不支持 SVG 或空文件）');
      return;
    }

    const pptxFile = list.find((f) => /\.pptx$/i.test(f.name));
    if (pptxFile) {
      setMakeoverFile(pptxFile);
      setActiveTab('makeover');
      setInfoNotice(`已载入旧稿「${pptxFile.name}」，已自动切换至「旧稿焕新」模式`);
      return;
    }

    await parseDocumentFile(list[0]);
  };

  const handleUniversalFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      await handleUniversalFiles(e.target.files);
      e.target.value = '';
    }
  };

  const handleComposerDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setComposerDragOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      await handleUniversalFiles(e.dataTransfer.files);
    }
  };

  const handleMakeoverPptx = async () => {
    if (!makeoverFile) {
      setErrorMsg('请先选择一个本地 .pptx 文件');
      return;
    }
    setMakingOver(true);
    setErrorMsg(null);
    try {
      const fd = new FormData();
      fd.append('file', makeoverFile);
      fd.append('mode', 'makeover');
      fd.append('themeId', selectedThemeId);
      fd.append('brandName', brandName);
      fd.append('aiConfig', JSON.stringify(aiConfig));

      const res = await fetch('/api/pptx/import', { method: 'POST', body: fd });
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) throw new Error(data.error || '旧 PPT 美化重构失败');
      setOutline(null);
      setActiveDeck(data.deck);
      setStage('studio');
      refreshDecks();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'PPTX 重构失败');
    } finally {
      setMakingOver(false);
    }
  };

  const handleUploadTemplatePptx = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingTemplate(true);
    setErrorMsg(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('mode', 'template');
      const res = await fetch('/api/pptx/import', { method: 'POST', body: fd });
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) throw new Error(data.error || '企业母版上传失败');
      setActiveTemplateId(data.templateId);
      setActiveTemplateName(data.fileName);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '企业母版解析失败');
    } finally {
      setUploadingTemplate(false);
      e.target.value = '';
    }
  };

  const handleOpenSavedDeck = async (id: string) => {
    if (isReconstructingRef.current || reconstructingRef) return;
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/decks/${id}`);
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) throw new Error(data.error || '读取失败');
      if (isReconstructingRef.current) return;
      setOutline(null);
      setActiveDeck(data.deck);
      setStage('studio');
    } catch (err) {
      if (isReconstructingRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : '读取文稿失败');
    }
  };

  const formatDeckTime = (iso?: string): string => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const handleDeleteSavedDeck = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if (isReconstructingRef.current || reconstructingRef) return;
    setSavedDecks((prev) => prev.filter((item) => item.id !== id));
    setSelectedDeckIds((prev) => prev.filter((itemId) => itemId !== id));
    try {
      const res = await fetch(`/api/decks/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (checkAuthRequiredResponse(res, data)) return;
        await refreshDecks();
      }
    } catch {
      await refreshDecks();
    }
  };

  const handleBatchDeleteDecks = async (ids: string[]) => {
    if (ids.length === 0 || batchDeleting || isReconstructingRef.current || reconstructingRef) return;
    setBatchDeleting(true);
    try {
      const res = await fetch('/api/decks', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (checkAuthRequiredResponse(res, data)) return;
        throw new Error(data.error || '批量删除失败');
      }
      const deletedSet = new Set(ids);
      setSavedDecks((prev) => {
        const next = prev.filter((item) => !deletedSet.has(item.id));
        if (next.length === 0) {
          setDeckManageMode(false);
          setShowAllDecks(false);
        }
        return next;
      });
      setSelectedDeckIds((prev) => prev.filter((id) => !deletedSet.has(id)));
      setConfirmClearAll(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '批量删除失败');
      await refreshDecks();
    } finally {
      setBatchDeleting(false);
    }
  };

  const handleCancelOutline = () => {
    outlineAbortRef.current?.abort();
  };

  const handleProceedToSetup = () => {
    if (loadingOutline) return;
    setErrorMsg(null);
    setInfoNotice(null);
    if (!topic.trim() && !sourceText.trim()) {
      setErrorMsg('请先输入演示主题或导入资料');
      composerTextareaRef.current?.focus();
      return;
    }
    setSetupStep('configure');
  };

  const handleGenerateOutline = async () => {
    if (loadingOutline) return;
    setErrorMsg(null);
    setInfoNotice(null);
    if (!topic.trim() && !sourceText.trim()) {
      setSetupStep('compose');
      setErrorMsg('请先输入演示主题或导入资料');
      composerTextareaRef.current?.focus();
      return;
    }

    if (!aiConfig.llmApiKey.trim() && !hasEnvKey) {
      setSettingsOpen(true);
      setErrorMsg('请先在右上角「模型设置」中配置大模型 API Key');
      return;
    }

    const effectiveSlideCount = Math.max(
      3,
      Math.min(30, slideCountDraft ? Number(slideCountDraft) || slideCount : slideCount),
    );
    if (effectiveSlideCount !== slideCount) setSlideCount(effectiveSlideCount);
    setSlideCountDraft(null);

    outlineAbortRef.current?.abort();
    const controller = new AbortController();
    outlineAbortRef.current = controller;
    setLoadingOutline(true);
    try {
      const res = await fetch('/api/generate/outline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          topic: topic.trim(),
          sourceText: sourceText.trim() || undefined,
          slideCount: effectiveSlideCount,
          audience: audience.trim() && audience.trim() !== '自动识别' ? audience.trim() : undefined,
          language,
          themeId: selectedThemeId,
          contentDensity,
          customStylePrompt: customStylePrompt.trim() || undefined,
          enableWebSearch,
          aiConfig,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) {
        if (data.code === 'LLM_KEY_REQUIRED') {
          setSettingsOpen(true);
        }
        throw new Error(data.error || '大纲规划失败');
      }
      setOutline({
        ...data.outline,
        contentDensity: data.outline?.contentDensity ?? contentDensity,
      });
      setStage('outline');
    } catch (err) {
      const isAbort =
        (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
      if (isAbort) {
        setInfoNotice('已取消大纲规划，可继续调整主题或演示设置');
      } else {
        setErrorMsg(err instanceof Error ? err.message : '生成大纲失败');
      }
    } finally {
      if (outlineAbortRef.current === controller) {
        outlineAbortRef.current = null;
      }
      setLoadingOutline(false);
    }
  };

  const handleRegenerateOutlineWithDensity = async (nextDensity: ContentDensity) => {
    if (regeneratingOutline || loadingOutline) return;
    setErrorMsg(null);
    setInfoNotice(null);

    const effectiveTopic = topic.trim() || outline?.title?.trim() || '';
    const effectiveSourceText = sourceText.trim() || undefined;
    if (!effectiveTopic && !effectiveSourceText) {
      setErrorMsg('缺少演示主题或参考资料，无法按新密度重写大纲');
      return;
    }

    if (!aiConfig.llmApiKey.trim() && !hasEnvKey) {
      setSettingsOpen(true);
      setErrorMsg('请先配置大模型 API Key 后再按新密度重写大纲');
      return;
    }

    handleContentDensityChange(nextDensity);
    outlineAbortRef.current?.abort();
    const controller = new AbortController();
    outlineAbortRef.current = controller;
    setRegeneratingOutline(true);
    try {
      const effectiveAudience =
        audience.trim() && audience.trim() !== '自动识别'
          ? audience.trim()
          : outline?.audience?.trim() || undefined;
      const effectiveSlideCount = Math.max(
        3,
        Math.min(30, outline?.slides.length || slideCount),
      );
      const res = await fetch('/api/generate/outline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          topic: effectiveTopic,
          sourceText: effectiveSourceText,
          slideCount: effectiveSlideCount,
          audience: effectiveAudience,
          language: outline?.language || language,
          themeId: outline?.themeId || selectedThemeId,
          contentDensity: nextDensity,
          customStylePrompt:
            customStylePrompt.trim() || outline?.customStylePrompt?.trim() || undefined,
          enableWebSearch,
          aiConfig,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) {
        if (data.code === 'LLM_KEY_REQUIRED') {
          setSettingsOpen(true);
        }
        throw new Error(data.error || '大纲重写失败');
      }
      setOutline({
        ...data.outline,
        contentDensity: data.outline?.contentDensity ?? nextDensity,
      });
    } catch (err) {
      const isAbort =
        (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
      if (!isAbort) {
        setErrorMsg(err instanceof Error ? err.message : '按新密度重写大纲失败');
      }
    } finally {
      if (outlineAbortRef.current === controller) {
        outlineAbortRef.current = null;
      }
      setRegeneratingOutline(false);
    }
  };

  const handleGenerateDeck = async (outlineOverride?: DeckOutline) => {
    const activeOutline = outlineOverride || outline;
    if (!activeOutline) return;
    setErrorMsg(null);
    if (missingDeckKeyLabels.length > 0) {
      setErrorMsg(
        `请先在右上角「模型设置」补全以下模型密钥后再生成文稿：${missingDeckKeyLabels.join('、')}`,
      );
      setSettingsOpen(true);
      return;
    }
    const prevDeckBeforeGen = activeDeck;
    deckGenAbortRef.current?.abort();
    const controller = new AbortController();
    deckGenAbortRef.current = controller;

    let currentPercent = 6;
    let didComplete = false;
    setGenPercent(6);
    setLiveBuild(null);
    setGenMessage('正在绘制整套动态宫格设计原稿...');
    setStage('generating');

    try {
      const res = await fetch('/api/generate/deck', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          outline: activeOutline,
          sourceText: sourceText.trim() || undefined,
          customDesignSystem: customDesignSystem || undefined,
          customStylePrompt: customStylePrompt.trim() || undefined,
          brandName,
          brandLogoDataUrl,
          creationMode: 'storyboard-grid',
          extractGraphics: dualExtractGraphics,
          enableWebSearch,
          aiConfig,
        }),
      });

      if (!res.ok) {
        const errPayload = await res.json().catch(() => ({}));
        if (checkAuthRequiredResponse(res, errPayload)) return;
        throw new Error(errPayload.error || '生成接口响应异常');
      }
      if (!res.body) {
        throw new Error('生成接口响应异常');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';

        for (const chunk of parts) {
          const line = chunk.trim();
          if (!line.startsWith('data:')) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr) continue;
          const ev = JSON.parse(jsonStr);

          if (ev.type === 'progress') {
            if (typeof ev.percent === 'number') {
              currentPercent = ev.percent;
              setGenPercent(ev.percent);
            }
            if (typeof ev.message === 'string' && ev.message) {
              setGenMessage(ev.message);
            }
            setLiveBuild((prev) =>
              prev
                ? {
                    ...prev,
                    percent: Math.max(prev.percent, currentPercent),
                    message: ev.message || prev.message,
                    unifyingDeck: currentPercent >= 90,
                  }
                : prev,
            );
          } else if (ev.type === 'storyboard_ready') {
            if (ev.shellDeck && Array.isArray(ev.shellDeck.slides) && ev.shellDeck.slides.length > 0) {
              const shellDeck = ev.shellDeck as DeckSpec;
              const initialSlideStates: DeckLiveBuildState['slideStates'] = {};
              for (let i = 0; i < shellDeck.slides.length; i++) {
                initialSlideStates[i] =
                  i === 0
                    ? { stage: 'perceiving', label: '拆解版式' }
                    : { stage: 'queued', label: '待重构' };
              }
              setActiveDeck(shellDeck);
              setLiveBuild({
                active: true,
                percent: Math.max(35, currentPercent),
                message: '参考图已就绪，正在逐页拆解为 100% 原生可编辑图层...',
                activeSlideIndex: 0,
                unifyingDeck: false,
                slideStates: initialSlideStates,
              });
              setStage('studio');
            }
          } else if (ev.type === 'deck_design_ready') {
            setActiveDeck((prev) => {
              if (!prev) return prev;
              const nextDesignSystem = ev.designSystem
                ? { ...prev.designSystem, ...ev.designSystem }
                : prev.designSystem;
              const slicePreviews = ev.slicePreviews as Record<number, string> | undefined;
              const nextSlides =
                slicePreviews && Object.keys(slicePreviews).length > 0
                  ? prev.slides.map((s, idx) => {
                      const previewUrl = slicePreviews[idx];
                      if (!previewUrl) return s;
                      return {
                        ...s,
                        freeform: {
                          backgroundColor:
                            s.freeform?.backgroundColor || nextDesignSystem.palette.bg,
                          ...s.freeform,
                          originalPreviewUrl: previewUrl,
                          elements: s.freeform?.elements || [],
                        },
                      };
                    })
                  : prev.slides;
              const nextAssets = ev.newAssets
                ? { ...(prev.assets || {}), ...ev.newAssets }
                : prev.assets;
              return {
                ...prev,
                designSystem: nextDesignSystem,
                slides: nextSlides,
                ...(nextAssets ? { assets: nextAssets } : {}),
              };
            });
          } else if (ev.type === 'slide_stage') {
            const slideIdx = typeof ev.slideIndex === 'number' ? ev.slideIndex : 0;
            if (ev.slidePatch || ev.newAssets) {
              setActiveDeck((prev) => {
                if (!prev) return prev;
                const nextSlides = ev.slidePatch
                  ? prev.slides.map((s, idx) =>
                      idx === slideIdx ? mergeLiveSlidePatch(s, ev.slidePatch as SlideSpec) : s,
                    )
                  : prev.slides;
                const nextAssets = ev.newAssets
                  ? { ...(prev.assets || {}), ...ev.newAssets }
                  : prev.assets;
                return {
                  ...prev,
                  slides: nextSlides,
                  ...(nextAssets ? { assets: nextAssets } : {}),
                };
              });
            }
            const mapped = LIVE_STAGE_META[ev.stage] || {
              stage: 'perceiving' as SlideLiveStage,
              label: '拆解版式',
            };
            const incomingPerceptionBoxes = Array.isArray(ev.perceptionBoxes)
              ? (ev.perceptionBoxes as Array<{
                  x: number;
                  y: number;
                  w: number;
                  h: number;
                  kind?: 'text' | 'region' | 'image';
                }>).filter(
                  (b) =>
                    Boolean(b) &&
                    typeof b.x === 'number' &&
                    typeof b.y === 'number' &&
                    typeof b.w === 'number' &&
                    typeof b.h === 'number' &&
                    b.w > 4 &&
                    b.h > 4,
                )
              : undefined;
            setLiveBuild((prev) => {
              if (!prev) return prev;
              const prevSlideState = prev.slideStates[slideIdx];
              const nextPerceptionBoxes =
                incomingPerceptionBoxes && incomingPerceptionBoxes.length > 0
                  ? incomingPerceptionBoxes
                  : prevSlideState?.perceptionBoxes;
              const nextSlideStates = {
                ...prev.slideStates,
                [slideIdx]: {
                  ...mapped,
                  ...(nextPerceptionBoxes ? { perceptionBoxes: nextPerceptionBoxes } : {}),
                },
              };
              let nextActiveIdx = prev.activeSlideIndex;
              if (
                ev.stage === 'perceiving' ||
                ev.stage === 'skeleton' ||
                ev.stage === 'hydrated' ||
                ev.stage === 'polishing'
              ) {
                nextActiveIdx = slideIdx;
              } else if (ev.stage === 'measured') {
                const activeOther = Object.entries(nextSlideStates)
                  .map(([k, v]) => [Number(k), v] as const)
                  .filter(
                    ([idx, v]) =>
                      idx !== slideIdx &&
                      (v.stage === 'perceiving' ||
                        v.stage === 'skeleton' ||
                        v.stage === 'hydrating' ||
                        v.stage === 'polishing'),
                  )
                  .sort((a, b) => a[0] - b[0])[0];
                nextActiveIdx = activeOther ? activeOther[0] : slideIdx;
              }
              return {
                ...prev,
                activeSlideIndex: nextActiveIdx,
                message:
                  typeof ev.statusText === 'string' && ev.statusText
                    ? ev.statusText
                    : prev.message,
                slideStates: nextSlideStates,
              };
            });
          } else if (ev.type === 'done') {
            didComplete = true;
            setGenPercent(100);
            setActiveDeck(ev.deck);
            setLiveBuild(null);
            setStage('studio');
            refreshDecks();
          } else if (ev.type === 'error') {
            if (typeof ev.code === 'string' && ev.code.endsWith('_KEY_REQUIRED')) {
              setSettingsOpen(true);
            }
            throw new Error(ev.message || '生成过程中发生错误');
          }
        }
      }

      if (!didComplete && !controller.signal.aborted) {
        throw new Error('生成连接意外中断，请重试');
      }
    } catch (err) {
      const isAbort =
        controller.signal.aborted ||
        ((err instanceof DOMException || err instanceof Error) && err.name === 'AbortError');
      if (isAbort) return;
      setLiveBuild(null);
      setActiveDeck(prevDeckBeforeGen);
      setErrorMsg(err instanceof Error ? err.message : '生成 PPT 失败');
      setStage('outline');
    } finally {
      if (deckGenAbortRef.current === controller) {
        deckGenAbortRef.current = null;
      }
    }
  };

  const handleTopicInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setTopic(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  };

  if (stage === 'studio' && activeDeck) {
    return (
      <DeckStudio
        deck={activeDeck}
        uiTheme={uiTheme}
        onToggleUiTheme={toggleUiTheme}
        onNavigateStep={(step) => {
          if (step === 'outline') {
            if (!outline) {
              setOutline(buildOutlineFromDeck(activeDeck));
            }
            setStage('outline');
          } else {
            setSetupStep('compose');
            setStage('create');
          }
        }}
        aiConfig={aiConfig}
        onAiConfigChange={handleSaveSettings}
        authEnabled={authState.authEnabled}
        authUser={authState.authenticated ? authState.user : null}
        allowServerKeys={authState.allowServerKeys}
        onAuthUserUpdated={(nextUser) =>
          setAuthState((prev) => ({ ...prev, user: nextUser }))
        }
        activeTemplateId={activeTemplateId}
        activeTemplateName={activeTemplateName}
        liveBuild={liveBuild}
        onDeckChange={setActiveDeck}
        onExit={() => {
          setSetupStep('compose');
          setStage('create');
          refreshDecks();
        }}
      />
    );
  }

  return (
    <div
      className={`relative min-h-screen overflow-x-clip text-[#1D1D1F] transition-colors duration-300 dark:bg-[#0A0A0C] dark:text-[#F5F5F7] ${
        stage === 'outline' ? 'bg-[#F5F5F7]' : 'bg-[#FBFBFD]'
      }`}
    >
      {/* Ultra-Subtle Monochrome / Cool Mist Ambient Vignette */}
      {stage === 'create' && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-[560px] overflow-hidden"
        >
          <div
            className="absolute inset-0 dark:hidden"
            style={{
              background:
                'radial-gradient(ellipse 68% 52% at 50% 0%, rgba(0, 113, 227, 0.045) 0%, rgba(142, 142, 147, 0.028) 46%, transparent 76%)',
            }}
          />
          <div
            className="absolute inset-0 hidden dark:block"
            style={{
              background:
                'radial-gradient(ellipse 64% 48% at 50% 0%, rgba(255, 255, 255, 0.055) 0%, rgba(10, 132, 255, 0.04) 40%, transparent 74%)',
            }}
          />
        </div>
      )}

      {/* Minimalist Frosted Apple Top Navigation Bar */}
      <header className="sticky top-0 z-40 border-b border-black/[0.08] bg-white/80 backdrop-blur-xl transition-colors duration-300 dark:border-white/[0.09] dark:bg-[#0A0A0C]/80">
        <div className="relative mx-auto flex h-[60px] max-w-[1280px] items-center justify-between px-5 sm:px-8">
          {/* Brand Left */}
          <button
            type="button"
            disabled={reconstructingRef}
            onClick={() => {
              if (reconstructingRef) return;
              setStage('create');
              setActiveTab('topic');
              setSetupStep('compose');
              setErrorMsg(null);
              setInfoNotice(null);
            }}
            className="flex items-center gap-2.5 text-left transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <BrandPrismLogo className="h-[24px] w-[24px] shrink-0" />
            <span className="text-[19px] font-semibold tracking-[-0.025em] text-[#1D1D1F] dark:text-[#F5F5F7]">
              幻构
            </span>
          </button>

          {/* Center Segmented Pill Navigation (Unified in Light & Dark) */}
          {stage === 'create' ? (
            <nav
              aria-label="创作模式切换"
              className="hidden items-center rounded-full border border-black/[0.07] bg-[#F5F5F7]/90 p-1 md:absolute md:left-1/2 md:flex md:-translate-x-1/2 dark:border-white/[0.09] dark:bg-[#141416]/90"
            >
              {NAV_TABS.map((tab) => {
                const active = activeTab === tab.id;
                const locked = reconstructingRef && !active;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    disabled={locked}
                    title={locked ? '参考图还原进行中，可先点击取消后再切换' : undefined}
                    onClick={() => {
                      if (locked) return;
                      setActiveTab(tab.id);
                      if (tab.id !== 'topic') setSetupStep('compose');
                      setErrorMsg(null);
                      setInfoNotice(null);
                    }}
                    className={`inline-flex items-center rounded-full px-4 py-1.5 text-[13.5px] leading-none transition-all disabled:cursor-not-allowed disabled:opacity-40 ${
                      active
                        ? 'bg-white font-medium text-[#1D1D1F] shadow-[0_1px_3px_rgba(0,0,0,0.08)] dark:bg-[#2C2C2E] dark:text-[#F5F5F7] dark:shadow-none'
                        : 'font-normal text-[#6E6E73] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </nav>
          ) : (
            <div className="hidden items-center gap-2 text-xs text-[#6E6E73] dark:text-[#A1A1A6] md:flex">
              <span className="font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                {stage === 'outline' ? '步骤 2 / 3 · 大纲编排' : '步骤 2 / 3 · 正在生成文稿'}
              </span>
            </div>
          )}

          {/* Right Controls: Settings + Light/Dark Switch */}
          <div className="flex items-center gap-2.5 sm:gap-3.5">
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="rounded-full px-3 py-1.5 text-[13px] font-medium text-[#6E6E73] transition-colors hover:bg-black/[0.04] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.06] dark:hover:text-[#F5F5F7]"
            >
              模型设置
            </button>

            {/* Light/Dark Toggle */}
            <button
              type="button"
              role="switch"
              aria-checked={isDark}
              aria-label={isDark ? '切换为浅色模式' : '切换为深色模式'}
              title={isDark ? '一键切换浅色模式' : '一键切换深色模式'}
              onClick={toggleUiTheme}
              data-testid="theme-toggle"
              className="relative inline-flex h-[32px] w-[58px] shrink-0 items-center justify-between rounded-full border border-black/[0.08] bg-[#F5F5F7] p-[3px] transition-colors hover:border-black/[0.16] dark:border-white/[0.10] dark:bg-[#1C1C1E] dark:hover:border-white/[0.20]"
            >
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-[3px] h-[24px] w-[24px] translate-x-0 rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.14)] transition-transform duration-200 ease-out dark:translate-x-[26px] dark:bg-[#3A3A3C] dark:shadow-[0_1px_4px_rgba(0,0,0,0.45)]"
              />
              <span className="relative z-10 flex h-[24px] w-[24px] items-center justify-center text-[#1D1D1F] transition-colors dark:text-[#6E6E73]">
                <SunGlyph className="h-[13.5px] w-[13.5px]" />
              </span>
              <span className="relative z-10 flex h-[24px] w-[24px] items-center justify-center text-[#86868B] transition-colors dark:text-[#F5F5F7]">
                <MoonGlyph className="h-[13px] w-[13px]" />
              </span>
            </button>

            {authState.authEnabled && authState.authenticated && authState.user && (
              <UserMenu
                authEnabled={authState.authEnabled}
                user={authState.user}
                allowServerKeys={authState.allowServerKeys}
                onUserUpdated={(nextUser) =>
                  setAuthState((prev) => ({ ...prev, user: nextUser }))
                }
              />
            )}
          </div>
        </div>

        {/* Mobile Mode Switcher (< md) */}
        {stage === 'create' && (
          <div className="flex items-center justify-center border-t border-black/[0.06] px-4 py-2 dark:border-white/[0.07] md:hidden">
            <div className="inline-flex items-center rounded-full border border-black/[0.07] bg-[#F5F5F7] p-0.5 dark:border-white/[0.09] dark:bg-[#141416]">
              {NAV_TABS.map((tab) => {
                const active = activeTab === tab.id;
                const locked = reconstructingRef && !active;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    disabled={locked}
                    onClick={() => {
                      if (locked) return;
                      setActiveTab(tab.id);
                      if (tab.id !== 'topic') setSetupStep('compose');
                      setErrorMsg(null);
                      setInfoNotice(null);
                    }}
                    className={`rounded-full px-3.5 py-1 text-[12.5px] transition-all disabled:cursor-not-allowed disabled:opacity-40 ${
                      active
                        ? 'bg-white font-medium text-[#1D1D1F] shadow-sm dark:bg-[#2C2C2E] dark:text-[#F5F5F7]'
                        : 'text-[#6E6E73] dark:text-[#A1A1A6]'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </header>

      {/* Generating Stage */}
      {stage === 'generating' && (
        <main className="relative z-10 mx-auto flex max-w-2xl flex-col items-center px-6 py-24 text-center">
          <div className="mb-6 flex h-14 w-14 items-center justify-center rounded-[18px] border border-black/[0.08] bg-white text-[#0071E3] shadow-sm dark:border-white/[0.09] dark:bg-[#141416] dark:text-[#0A84FF]">
            <Loader2 className="h-6 w-6 animate-spin" strokeWidth={1.75} />
          </div>
          <h2 className="text-[22px] font-semibold tracking-[-0.025em] text-[#1D1D1F] dark:text-[#F5F5F7]">
            正在构建原生可编辑演示文稿
          </h2>
          <p className="mt-2 text-sm text-[#6E6E73] dark:text-[#A1A1A6]">{genMessage}</p>

          <div className="mt-7 h-2 w-full overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/[0.10]">
            <div
              className="h-full rounded-full bg-[#0071E3] transition-all duration-300 dark:bg-[#0A84FF]"
              style={{ width: `${genPercent}%` }}
            />
          </div>
          <div className="mt-2 text-xs font-semibold tabular-nums text-[#1D1D1F] dark:text-[#F5F5F7]">
            {genPercent}%
          </div>
          <p className="mt-5 text-xs text-[#86868B] dark:text-[#6E6E73]">
            原稿绘制完成后将自动进入只读工作台，实时可视化呈现每页原生可编辑图层构建
          </p>
        </main>
      )}

      {/* Outline Stage */}
      {stage === 'outline' && outline && (
        <main className="relative z-10">
          {errorMsg && (
            <div className="mx-auto mt-5 max-w-[960px] px-5">
              <div className="rounded-xl border border-rose-500/25 bg-rose-50/90 px-4 py-2.5 text-center text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                {errorMsg}
              </div>
            </div>
          )}
          <OutlineEditor
            outline={outline}
            enableWebSearch={enableWebSearch}
            onEnableWebSearchChange={(next) => {
              setEnableWebSearch(next);
              try {
                localStorage.setItem(WEB_SEARCH_KEY, String(next));
              } catch {
                // ignore
              }
            }}
            onRegenerateOutlineWithDensity={handleRegenerateOutlineWithDensity}
            isRegeneratingOutline={regeneratingOutline}
            missingDeckKeyLabels={missingDeckKeyLabels}
            onOpenSettings={() => setSettingsOpen(true)}
            onChange={(next) => {
              setOutline(next);
              if (next.contentDensity && next.contentDensity !== contentDensity) {
                handleContentDensityChange(next.contentDensity);
              }
            }}
            onBack={() => {
              outlineAbortRef.current?.abort();
              setStage('create');
            }}
            onReturnToDeck={activeDeck ? () => setStage('studio') : undefined}
            onGenerateDeck={handleGenerateDeck}
            generating={false}
          />
        </main>
      )}

      {/* Main Create Stage */}
      {stage === 'create' && (
        <main className="relative z-10 pb-20">
          {/* Resume Unsaved Draft Studio Banner */}
          {activeDeck && (
            <div
              data-testid="resume-draft-banner"
              className="mx-auto mt-5 flex max-w-[680px] items-center justify-between rounded-full border border-black/[0.08] bg-white/90 px-4 py-1.5 text-xs text-[#1D1D1F] shadow-[0_4px_20px_-8px_rgba(0,0,0,0.08)] backdrop-blur-xl dark:border-white/[0.09] dark:bg-[#141416]/90 dark:text-[#F5F5F7]"
            >
              <span className="truncate">
                保留编辑草稿：<strong>{activeDeck.title}</strong>（{activeDeck.slides.length} 页）
              </span>
              <button
                type="button"
                data-testid="resume-draft-btn"
                disabled={reconstructingRef}
                title={reconstructingRef ? '参考图还原进行中，可先点击取消后再切换' : undefined}
                onClick={() => {
                  if (reconstructingRef) return;
                  setStage('studio');
                }}
                className="ml-3 shrink-0 rounded-full bg-[#0071E3] px-3.5 py-1 text-[11.5px] font-medium text-white transition hover:bg-[#0077ED] disabled:cursor-not-allowed disabled:opacity-45 dark:bg-[#0A84FF] dark:hover:bg-[#2997FF]"
              >
                继续编辑
              </button>
            </div>
          )}

          {/* Active Corporate Template Subtle Banner */}
          {activeTemplateId && (
            <div className="mx-auto mt-3.5 flex max-w-[680px] items-center justify-between rounded-full border border-black/[0.08] bg-white/90 px-4 py-1.5 text-xs text-[#1D1D1F] shadow-sm backdrop-blur-xl dark:border-white/[0.09] dark:bg-[#141416]/90 dark:text-[#F5F5F7]">
              <div className="flex items-center gap-2 truncate">
                <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-[#0071E3] dark:text-[#0A84FF]" strokeWidth={1.65} />
                <span className="truncate">
                  已挂载企业母版：<strong>{activeTemplateName}</strong>
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setActiveTemplateId(null);
                  setActiveTemplateName(null);
                }}
                className="ml-3 shrink-0 text-[#6E6E73] transition hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]"
              >
                移除
              </button>
            </div>
          )}

          {/* TAB 1: 智能创作 (Progressive 2-Step Apple Minimalist Flow) */}
          {activeTab === 'topic' && (
            <div className="mx-auto flex flex-col items-center px-5 pt-14 sm:pt-20">
              {/* Unified Apple Display Hero */}
              <div className="mx-auto max-w-[740px] text-center">
                <h1 className="text-[36px] font-semibold leading-[1.12] tracking-[-0.03em] text-[#1D1D1F] sm:text-[50px] md:text-[56px] dark:text-[#F5F5F7]">
                  思绪落笔，成片即现。
                </h1>
                <p className="mt-4 text-[15px] leading-relaxed tracking-[-0.01em] text-[#6E6E73] sm:text-[16.5px] dark:text-[#A1A1A6]">
                  输入主题、长文档或参考图，一次交付原生可编辑演示文稿。
                </p>
              </div>

              {/* Hidden Universal File Input (shared across Step 1) */}
              <input
                ref={universalFileInputRef}
                type="file"
                multiple
                accept=".docx,.pdf,.md,.markdown,.txt,.pptx,image/*"
                onChange={handleUniversalFileInput}
                className="hidden"
              />

              {/* Central Progressive 2-Step Workspace */}
              <div className="mt-9 w-full max-w-[720px] sm:mt-11">
                {/* STEP 1: Ultra-Clean Apple Prompt Composer */}
                {setupStep === 'compose' && !loadingOutline && (
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setComposerDragOver(true);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                        setComposerDragOver(false);
                      }
                    }}
                    onDrop={handleComposerDrop}
                    className={`apple-enter relative rounded-[24px] border bg-white/95 p-3.5 shadow-[0_20px_50px_-18px_rgba(0,0,0,0.08),0_2px_8px_rgba(0,0,0,0.03)] backdrop-blur-xl transition-all duration-200 dark:bg-[#141416]/95 dark:shadow-[0_24px_64px_-16px_rgba(0,0,0,0.75)] ${
                      composerDragOver
                        ? 'border-[#0071E3] ring-2 ring-[#0071E3]/15 dark:border-[#0A84FF] dark:ring-[#0A84FF]/20'
                        : 'border-black/[0.08] dark:border-white/[0.09]'
                    }`}
                  >
                    {/* Clean Input Surface */}
                    <div className="rounded-[16px] border border-black/[0.06] bg-[#FBFBFD] px-4 py-3.5 transition-all focus-within:border-[#0071E3]/45 focus-within:bg-white focus-within:ring-[3px] focus-within:ring-[#0071E3]/[0.08] dark:border-white/[0.07] dark:bg-[#1C1C1E] dark:focus-within:border-[#0A84FF]/55 dark:focus-within:ring-[#0A84FF]/[0.12]">
                      <textarea
                        ref={composerTextareaRef}
                        rows={2}
                        value={topic}
                        onChange={handleTopicInputChange}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                            e.preventDefault();
                            handleProceedToSetup();
                          }
                        }}
                        placeholder="输入演示主题，或直接拖入 Word、PDF、参考图与旧 PPT..."
                        aria-label="输入演示主题，或直接拖入 Word、PDF、参考图与旧 PPT"
                        className="block max-h-[140px] w-full resize-none bg-transparent text-[15px] leading-[1.55] text-[#1D1D1F] outline-none placeholder:text-[#86868B] dark:text-[#F5F5F7] dark:placeholder:text-[#6E6E73]"
                      />

                      {/* Attached Document Pill */}
                      {docInfo && (
                        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-black/[0.06] pt-2.5 dark:border-white/[0.07]">
                          <span className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.08] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#1D1D1F] dark:border-white/[0.10] dark:bg-[#141416] dark:text-[#F5F5F7]">
                            <FileText className="h-3 w-3 text-[#6E6E73] dark:text-[#A1A1A6]" strokeWidth={1.7} />
                            <span className="max-w-[200px] truncate">{docInfo.fileName}</span>
                            <span className="text-[#86868B] dark:text-[#6E6E73]">
                              {docInfo.charCount.toLocaleString()} 字
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setDocInfo(null);
                                setSourceText('');
                              }}
                              aria-label="移除资料"
                              className="ml-0.5 rounded-full p-0.5 text-[#86868B] transition hover:bg-black/[0.06] hover:text-[#1D1D1F] dark:hover:bg-white/[0.10] dark:hover:text-[#F5F5F7]"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>

                          {docInfo.rawFile && /\.pdf$/i.test(docInfo.fileName) && (
                            <button
                              type="button"
                              onClick={() => {
                                if (!docInfo.rawFile) return;
                                setReconFiles([docInfo.rawFile]);
                                setActiveTab('reconstruct');
                                setInfoNotice('已将 PDF 载入参考图还原模式');
                              }}
                              className="text-[11.5px] font-medium text-[#0071E3] hover:underline dark:text-[#0A84FF]"
                            >
                              改用参考图原生还原 →
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Ultra-Clean Bottom Bar: ONLY Import Left + Primary "下一步" Right */}
                    <div className="mt-3 flex items-center justify-between gap-3 px-1">
                      <button
                        type="button"
                        onClick={() => universalFileInputRef.current?.click()}
                        disabled={parsingDoc}
                        className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-medium text-[#6E6E73] transition-colors hover:bg-black/[0.04] hover:text-[#1D1D1F] disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#A1A1A6] dark:hover:bg-white/[0.06] dark:hover:text-[#F5F5F7]"
                      >
                        {parsingDoc ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" />
                            <span>解析中...</span>
                          </>
                        ) : (
                          <>
                            <ImportTrayIcon className="h-[15px] w-[15px]" />
                            <span>导入资料</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        data-testid="home-next-step-btn"
                        onClick={handleProceedToSetup}
                        disabled={parsingDoc}
                        className="inline-flex h-[38px] items-center justify-center gap-1.5 rounded-full bg-[#0071E3] px-5 text-[13.5px] font-medium text-white shadow-[0_2px_10px_rgba(0,113,227,0.28)] transition hover:bg-[#0077ED] active:scale-[0.98] disabled:opacity-50 dark:bg-[#0A84FF] dark:shadow-[0_2px_12px_rgba(10,132,255,0.28)] dark:hover:bg-[#2997FF]"
                      >
                        <span>下一步</span>
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
                      </button>
                    </div>

                    {/* Drag-Over Visual Veil */}
                    {composerDragOver && (
                      <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-[24px] bg-white/92 text-[14px] font-medium text-[#0071E3] backdrop-blur-sm dark:bg-[#141416]/95 dark:text-[#0A84FF]">
                        松开以导入文档、参考图或旧 .pptx
                      </div>
                    )}
                  </div>
                )}

                {/* STEP 1.5: Ultra-Slim Apple Setup Card (< 340px default height) */}
                {setupStep === 'configure' && !loadingOutline && (
                  <div
                    data-testid="setup-preferences-panel"
                    className="apple-enter mx-auto max-w-[540px] rounded-[24px] border border-black/[0.08] bg-white p-6 shadow-[0_24px_60px_-20px_rgba(0,0,0,0.09),0_2px_10px_rgba(0,0,0,0.03)] sm:p-7 dark:border-white/[0.09] dark:bg-[#141416] dark:shadow-[0_28px_72px_-16px_rgba(0,0,0,0.80)]"
                  >
                    <div className="divide-y divide-black/[0.06] dark:divide-white/[0.08]">
                      {/* Compact 1-Line Topic Header */}
                      <div className="pb-2.5">
                        <button
                          type="button"
                          onClick={returnToCompose}
                          title="点击返回修改演示主题"
                          className="flex w-full items-baseline gap-2.5 text-left transition-opacity hover:opacity-75"
                        >
                          <span className="shrink-0 text-[12px] font-medium text-[#86868B] dark:text-[#A1A1A6]">
                            演示主题
                          </span>
                          <span className="min-w-0 flex-1 truncate text-[16px] font-semibold leading-[22px] tracking-[-0.015em] text-[#1D1D1F] dark:text-[#F5F5F7]">
                            {topic.trim() || docInfo?.fileName || '已导入参考资料'}
                          </span>
                        </button>
                        {missingDeckKeyLabels.length > 0 && (
                          <div className="mt-2 flex items-center justify-between gap-2 rounded-full bg-rose-500/[0.08] px-3 py-1 text-[11.5px] text-rose-700 dark:bg-rose-500/[0.15] dark:text-rose-300">
                            <span className="truncate">待配置密钥：{missingDeckKeyLabels.join('、')}</span>
                            <button
                              type="button"
                              onClick={() => setSettingsOpen(true)}
                              className="shrink-0 font-semibold text-rose-600 hover:underline dark:text-rose-300"
                            >
                              去配置 →
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Row 1: 页数 */}
                      <div className="flex items-center justify-between gap-3 py-2.5">
                        <span className="shrink-0 text-[14px] font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                          页数
                        </span>
                        <div className="flex items-center gap-1.5">
                          <div className="inline-flex items-center rounded-full bg-[#F5F5F7] p-0.5 dark:bg-[#1C1C1E]">
                            {SLIDE_COUNT_QUICK_PICKS.map((n) => (
                              <button
                                key={n}
                                type="button"
                                onClick={() => {
                                  setSlideCount(n);
                                  setSlideCountDraft(null);
                                }}
                                className={`h-[26px] min-w-[30px] rounded-full px-2 text-[12.5px] font-medium tabular-nums transition-all ${
                                  slideCount === n
                                    ? 'bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:bg-[#2C2C2E] dark:text-[#F5F5F7]'
                                    : 'text-[#6E6E73] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]'
                                }`}
                              >
                                {n}
                              </button>
                            ))}
                          </div>
                          <div
                            className={`relative inline-flex h-[30px] w-14 items-center rounded-full bg-[#F5F5F7] px-2 transition-shadow focus-within:ring-1 focus-within:ring-[#0071E3] dark:bg-[#1C1C1E] dark:focus-within:ring-[#0A84FF] ${
                              !(SLIDE_COUNT_QUICK_PICKS as readonly number[]).includes(slideCount)
                                ? 'ring-1 ring-[#0071E3]/45 dark:ring-[#0A84FF]/55'
                                : ''
                            }`}
                          >
                            <input
                              type="number"
                              min={3}
                              max={30}
                              aria-label="自定义页数"
                              data-testid="slide-count-input"
                              value={slideCountDraft ?? slideCount}
                              onChange={(e) => {
                                const raw = e.target.value.replace(/[^\d]/g, '').slice(0, 2);
                                setSlideCountDraft(raw);
                                const n = Number(raw);
                                if (raw && n >= 3 && n <= 30) setSlideCount(n);
                              }}
                              onBlur={() => {
                                if (slideCountDraft) {
                                  setSlideCount(Math.max(3, Math.min(30, Number(slideCountDraft))));
                                }
                                setSlideCountDraft(null);
                              }}
                              className="w-full bg-transparent pr-3 text-center text-[12.5px] font-medium tabular-nums text-[#1D1D1F] outline-none [appearance:textfield] dark:text-[#F5F5F7] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                            />
                            <span className="pointer-events-none absolute right-2 text-[11px] text-[#86868B] dark:text-[#6E6E73]">
                              页
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Row 2: 内容量 */}
                      <div data-testid="drawer-content-density" className="flex items-center justify-between gap-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="shrink-0 text-[14px] font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                            内容量
                          </span>
                          <span className="truncate text-[12px] text-[#86868B] dark:text-[#6E6E73]">
                            {DENSITY_SHORT_HINTS[contentDensity]}
                          </span>
                        </div>
                        <div className="inline-flex shrink-0 items-center rounded-full bg-[#F5F5F7] p-0.5 dark:bg-[#1C1C1E]">
                          {CONTENT_DENSITY_OPTIONS.map((level) => (
                            <button
                              key={level}
                              type="button"
                              aria-pressed={contentDensity === level}
                              data-testid={`drawer-density-${level}`}
                              onClick={() => handleContentDensityChange(level)}
                              className={`h-[26px] rounded-full px-3 text-[12.5px] font-medium transition-all ${
                                contentDensity === level
                                  ? 'bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:bg-[#2C2C2E] dark:text-[#F5F5F7]'
                                  : 'text-[#6E6E73] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]'
                              }`}
                            >
                              {CONTENT_DENSITY_META[level].label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* Row 3: 联网实景图 */}
                      <div className="flex items-center justify-between gap-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="shrink-0 text-[14px] font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                            联网实景图
                          </span>
                          <span className="truncate text-[12px] text-[#86868B] dark:text-[#6E6E73]">
                            自动匹配高清实拍图
                          </span>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={enableWebSearch}
                          aria-label="联网实景图"
                          data-testid="web-search-toggle"
                          onClick={toggleWebSearch}
                          className={`relative inline-flex h-[24px] w-[42px] shrink-0 cursor-pointer items-center rounded-full transition-colors duration-200 ${
                            enableWebSearch ? 'bg-[#0071E3] dark:bg-[#0A84FF]' : 'bg-black/[0.16] dark:bg-white/[0.20]'
                          }`}
                        >
                          <span
                            className={`inline-block h-[20px] w-[20px] rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.22)] transition-transform duration-200 ${
                              enableWebSearch ? 'translate-x-[20px]' : 'translate-x-[2px]'
                            }`}
                          />
                        </button>
                      </div>

                      {/* Optional Compact Document Summary Toggle */}
                      {sourceText && (
                        <div>
                          <button
                            type="button"
                            onClick={() => setShowDocPreview((v) => !v)}
                            className="flex w-full items-center justify-between gap-2 py-2.5 text-left transition-opacity hover:opacity-80"
                          >
                            <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                              <ChevronRight className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${showDocPreview ? 'rotate-90' : ''}`} />
                              <span>已提取文档摘要 ({sourceText.length.toLocaleString()} 字)</span>
                            </span>
                            <span className="text-[11.5px] text-[#86868B] dark:text-[#6E6E73]">
                              {showDocPreview ? '收起' : '展开微调'}
                            </span>
                          </button>
                          {showDocPreview && (
                            <textarea
                              rows={3}
                              value={sourceText}
                              onChange={(e) => setSourceText(e.target.value)}
                              className="mb-3 w-full rounded-[12px] border border-black/[0.08] bg-[#F5F5F7]/75 px-3 py-2 text-xs leading-relaxed text-[#1D1D1F] outline-none transition focus:border-[#0071E3] focus:bg-white dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#E5E5EA] dark:focus:border-[#0A84FF]"
                            />
                          )}
                        </div>
                      )}

                      {/* Single-Line Collapsible 更多选项 */}
                      <div>
                        <button
                          type="button"
                          data-testid="more-options-toggle"
                          aria-expanded={showMoreOptions}
                          onClick={() => setShowMoreOptions((v) => !v)}
                          className="flex w-full items-center justify-between gap-3 py-2.5 text-left transition-opacity hover:opacity-80"
                        >
                          <span className="inline-flex shrink-0 items-center gap-1.5 text-[13.5px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                            <ChevronRight className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${showMoreOptions ? 'rotate-90' : ''}`} />
                            <span>更多选项</span>
                          </span>
                          <span className="min-w-0 truncate text-[12.5px] text-[#86868B] dark:text-[#6E6E73]">
                            {moreOptionsSummary}
                          </span>
                        </button>

                        {showMoreOptions && (
                          <div className="pb-3 pt-1.5">
                            <ThemePicker
                              compact
                              selectedThemeId={selectedThemeId}
                              onSelectTheme={setSelectedThemeId}
                              customStylePrompt={customStylePrompt}
                              onCustomStylePromptChange={setCustomStylePrompt}
                              brandName={brandName}
                              onBrandNameChange={setBrandName}
                              brandLogoDataUrl={brandLogoDataUrl}
                              onBrandLogoChange={setBrandLogoDataUrl}
                              customDesignSystem={customDesignSystem}
                              onCustomDesignSystemChange={setCustomDesignSystem}
                              aiConfig={aiConfig}
                              showExtractGraphics={true}
                              dualExtractGraphics={dualExtractGraphics}
                              onDualExtractGraphicsChange={setDualExtractGraphics}
                            >
                              <div className="grid grid-cols-2 gap-3 pt-0.5">
                                <div>
                                  <label className="mb-1 block text-[11.5px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                                    输出语言
                                  </label>
                                  <div className="grid h-8 grid-cols-2 rounded-full bg-[#F5F5F7] p-0.5 dark:bg-[#1C1C1E]">
                                    {([['zh-CN', '中文'], ['en-US', 'EN']] as const).map(([code, label]) => (
                                      <button
                                        key={code}
                                        type="button"
                                        onClick={() => setLanguage(code)}
                                        className={`rounded-full text-xs font-medium transition ${
                                          language === code
                                            ? 'bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:bg-[#2C2C2E] dark:text-[#F5F5F7]'
                                            : 'text-[#6E6E73] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]'
                                        }`}
                                      >
                                        {label}
                                      </button>
                                    ))}
                                  </div>
                                </div>

                                <div>
                                  <label className="mb-1 block text-[11.5px] font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                                    演示场合
                                  </label>
                                  <select
                                    data-testid="audience-preset-select"
                                    value={isCustomAudience ? '__custom__' : audience}
                                    onChange={(e) => setAudience(e.target.value === '__custom__' ? '' : e.target.value)}
                                    className="h-8 w-full rounded-full border border-black/[0.08] bg-[#F5F5F7]/80 px-3 text-xs text-[#1D1D1F] outline-none transition focus:border-[#0071E3] focus:bg-white dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:focus:border-[#0A84FF]"
                                  >
                                    {AUDIENCE_PRESETS.map((preset) => (
                                      <option key={preset} value={preset}>
                                        {preset === '自动识别' ? '自动识别（推荐）' : preset}
                                      </option>
                                    ))}
                                    <option value="__custom__">自定义场合…</option>
                                  </select>
                                </div>

                                {isCustomAudience && (
                                  <input
                                    data-testid="audience-custom-input"
                                    value={audience}
                                    onChange={(e) => setAudience(e.target.value)}
                                    placeholder="输入自定义场合，例如：季度业务专项汇报"
                                    className="col-span-2 h-8 w-full rounded-full border border-black/[0.08] bg-[#F5F5F7]/80 px-3.5 text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3] focus:bg-white dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:focus:border-[#0A84FF]"
                                  />
                                )}
                              </div>
                            </ThemePicker>
                          </div>
                        )}
                      </div>

                      {/* Bottom Action Row */}
                      <div className="flex items-center justify-between gap-3 pt-4">
                        <button
                          type="button"
                          onClick={returnToCompose}
                          className="inline-flex h-[36px] items-center gap-1.5 rounded-full px-3 text-[13.5px] font-medium text-[#6E6E73] transition-colors hover:bg-black/[0.04] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.06] dark:hover:text-[#F5F5F7]"
                        >
                          <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.85} />
                          <span>返回</span>
                        </button>
                        <button
                          type="button"
                          data-testid="setup-generate-outline-btn"
                          onClick={handleGenerateOutline}
                          className="inline-flex h-[38px] items-center justify-center gap-1.5 rounded-full bg-[#0071E3] px-5 text-[13.5px] font-medium text-white shadow-[0_2px_10px_rgba(0,113,227,0.28)] transition hover:bg-[#0077ED] active:scale-[0.98] dark:bg-[#0A84FF] dark:shadow-[0_2px_12px_rgba(10,132,255,0.28)] dark:hover:bg-[#2997FF]"
                        >
                          <span>生成大纲</span>
                          <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Live Apple-Minimalist Planning Status Card */}
                {loadingOutline && (
                  <div
                    data-testid="outline-planning-card"
                    className="apple-enter mx-auto max-w-[540px] rounded-[24px] border border-black/[0.08] bg-white p-5 shadow-[0_20px_50px_-18px_rgba(0,0,0,0.10)] dark:border-white/[0.09] dark:bg-[#141416] dark:shadow-[0_24px_64px_-16px_rgba(0,0,0,0.80)]"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#0071E3]/10 text-[#0071E3] dark:bg-[#0A84FF]/15 dark:text-[#0A84FF]">
                          <Loader2 className="h-4 w-4 animate-spin" />
                        </span>
                        <div className="min-w-0">
                          <div className="truncate text-[13.5px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                            {planningElapsedSec < 4
                              ? '正在提炼主题结构与核心主线...'
                              : planningElapsedSec < 12
                                ? 'AI 美术总监正在定制专属配色与视觉基调...'
                                : '正在编排页间版式节奏与内容要点...'}
                          </div>
                          <div className="mt-0.5 text-[11.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                            {topic.trim() || docInfo?.fileName || '演示文稿'} · 已用时{' '}
                            <span className="tabular-nums font-medium">{planningElapsedSec}s</span>
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        data-testid="cancel-outline-btn"
                        onClick={handleCancelOutline}
                        className="shrink-0 rounded-full border border-black/[0.08] bg-[#F5F5F7] px-3.5 py-1.5 text-xs font-medium text-[#1D1D1F] transition hover:bg-black/[0.08] dark:border-white/[0.10] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:hover:bg-white/[0.12]"
                      >
                        取消
                      </button>
                    </div>

                    <div className="mt-3.5 flex flex-wrap items-center gap-1.5 border-t border-black/[0.06] pt-3.5 dark:border-white/[0.07]">
                      <span className="rounded-full bg-[#F5F5F7] px-2.5 py-0.5 text-[11px] font-medium text-[#1D1D1F] tabular-nums dark:bg-[#1C1C1E] dark:text-[#E5E5EA]">
                        {slideCount} 页
                      </span>
                      <span
                        data-testid="planning-density-badge"
                        className="rounded-full bg-[#F5F5F7] px-2.5 py-0.5 text-[11px] font-medium text-[#1D1D1F] dark:bg-[#1C1C1E] dark:text-[#E5E5EA]"
                      >
                        内容{CONTENT_DENSITY_META[contentDensity].label}
                      </span>
                      <span className="rounded-full bg-[#F5F5F7] px-2.5 py-0.5 text-[11px] font-medium text-[#1D1D1F] dark:bg-[#1C1C1E] dark:text-[#E5E5EA]">
                        {activeThemeSummary}
                      </span>
                      <span className="rounded-full bg-[#F5F5F7] px-2.5 py-0.5 text-[11px] font-medium text-[#1D1D1F] dark:bg-[#1C1C1E] dark:text-[#E5E5EA]">
                        {audience && audience !== '自动识别' ? audience : '自动识别场合'}
                      </span>
                      <span className="rounded-full bg-[#F5F5F7] px-2.5 py-0.5 text-[11px] font-medium text-[#1D1D1F] dark:bg-[#1C1C1E] dark:text-[#E5E5EA]">
                        {language === 'en-US' ? 'English' : '中文'}
                      </span>
                      {enableWebSearch && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-[#0071E3]/[0.10] px-2.5 py-0.5 text-[11px] font-medium text-[#0071E3] dark:bg-[#0A84FF]/[0.15] dark:text-[#64B5FF]">
                          <Globe className="h-3 w-3" />
                          <span>联网实景配图</span>
                        </span>
                      )}
                    </div>

                    <div className="mt-3.5 grid grid-cols-3 gap-2">
                      {[
                        { label: '提炼主题结构', minSec: 0, doneSec: 4 },
                        { label: '定制视觉方案', minSec: 4, doneSec: 12 },
                        { label: '编排版式大纲', minSec: 12, doneSec: 999 },
                      ].map((step) => {
                        const isDone = planningElapsedSec >= step.doneSec;
                        const isActive =
                          planningElapsedSec >= step.minSec && planningElapsedSec < step.doneSec;
                        return (
                          <div
                            key={step.label}
                            className={`flex items-center gap-1.5 rounded-[12px] px-3 py-2 text-[11.5px] font-medium transition-colors ${
                              isDone
                                ? 'bg-emerald-500/[0.09] text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                                : isActive
                                  ? 'bg-[#0071E3]/[0.09] text-[#0071E3] dark:bg-[#0A84FF]/[0.15] dark:text-[#64B5FF]'
                                  : 'bg-[#F5F5F7] text-[#86868B] dark:bg-[#1C1C1E] dark:text-[#6E6E73]'
                            }`}
                          >
                            {isDone ? (
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                            ) : (
                              <span
                                className={`h-2 w-2 shrink-0 rounded-full ${
                                  isActive
                                    ? 'animate-pulse bg-[#0071E3] dark:bg-[#0A84FF]'
                                    : 'bg-black/20 dark:bg-white/20'
                                }`}
                              />
                            )}
                            <span className="truncate">{step.label}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Inline Status / Validation Feedback */}
                {errorMsg && (
                  <div
                    className={`mt-3.5 rounded-[16px] border border-rose-500/20 bg-rose-50/90 px-4 py-2.5 text-center text-xs text-rose-700 dark:border-rose-500/25 dark:bg-rose-500/10 dark:text-rose-300 ${
                      setupStep === 'configure' || loadingOutline ? 'mx-auto max-w-[540px]' : ''
                    }`}
                  >
                    {errorMsg}
                  </div>
                )}
                {infoNotice && (
                  <div
                    className={`mt-3.5 rounded-[16px] border border-black/[0.08] bg-[#F5F5F7] px-4 py-2 text-center text-xs text-[#1D1D1F] dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#E5E5EA] ${
                      setupStep === 'configure' || loadingOutline ? 'mx-auto max-w-[540px]' : ''
                    }`}
                  >
                    {infoNotice}
                  </div>
                )}
              </div>

              {/* Hero Centerpiece Showcase (Serene Keynote Frame in Step 1) */}
              {setupStep === 'compose' && !loadingOutline && (
                <HeroShowcase onLaunchDemo={() => composerTextareaRef.current?.focus()} />
              )}
            </div>
          )}

          {/* TAB 2: 参考图还原 (Apple-Minimalist Native Image / PDF Reconstruction) */}
          {activeTab === 'reconstruct' && (
            <ReconstructWorkspace
              files={reconFiles}
              onFilesChange={setReconFiles}
              brandName={brandName}
              aiConfig={aiConfig}
              errorMsg={errorMsg}
              infoNotice={infoNotice}
              onError={setErrorMsg}
              onNotice={setInfoNotice}
              onReconstructingChange={handleReconstructingChange}
              pasteEnabled={stage === 'create' && activeTab === 'reconstruct' && !settingsOpen}
              onDeckReady={(deck) => {
                handleReconstructingChange(false);
                setOutline(null);
                setActiveDeck(deck);
                setStage('studio');
                refreshDecks();
              }}
            />
          )}

          {/* TAB 3: 旧稿焕新 (Old PPTX Makeover & Native Corporate Master Template) */}
          {activeTab === 'makeover' && (
            <div className="mx-auto flex max-w-[760px] flex-col items-center px-5 pt-14 sm:pt-20">
              <div className="text-center">
                <h1 className="text-[34px] font-semibold leading-[1.14] tracking-[-0.03em] text-[#1D1D1F] sm:text-[46px] dark:text-[#F5F5F7]">
                  旧稿重塑，或套用企业母版。
                </h1>
                <p className="mt-4 text-[15px] leading-relaxed text-[#6E6E73] sm:text-[16px] dark:text-[#A1A1A6]">
                  提纯既有 .pptx 文案、表格与图表并以杂志版式重排，或挂载公司固有母版规范交付。
                </p>
              </div>

              {errorMsg && (
                <div className="mt-5 w-full rounded-[16px] border border-rose-500/20 bg-rose-50/90 px-4 py-2.5 text-center text-xs text-rose-700 dark:border-rose-500/25 dark:bg-rose-500/10 dark:text-rose-300">
                  {errorMsg}
                </div>
              )}
              {infoNotice && (
                <div className="mt-5 w-full rounded-[16px] border border-black/[0.08] bg-[#F5F5F7] px-4 py-2 text-center text-xs text-[#1D1D1F] dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#E5E5EA]">
                  {infoNotice}
                </div>
              )}

              <div className="mt-9 grid w-full grid-cols-1 gap-5">
                {/* Card A: Old PPT Makeover */}
                <div className="space-y-4 rounded-[24px] border border-black/[0.08] bg-white/95 p-6 shadow-[0_20px_50px_-18px_rgba(0,0,0,0.08)] backdrop-blur-xl dark:border-white/[0.09] dark:bg-[#141416]/95 dark:shadow-[0_24px_64px_-16px_rgba(0,0,0,0.75)]">
                  <div>
                    <h2 className="text-[15.5px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                      旧 PPT 智美重排
                    </h2>
                    <p className="mt-1 text-xs leading-relaxed text-[#6E6E73] dark:text-[#A1A1A6]">
                      自动提取原稿每页标题、正文要点、表格、图表与配图，按选定设计师主题重排为现代杂志版式。
                    </p>
                  </div>

                  <label
                    onDragOver={(e) => {
                      e.preventDefault();
                      setMakeoverDragOver(true);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                        setMakeoverDragOver(false);
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setMakeoverDragOver(false);
                      const f = e.dataTransfer.files?.[0];
                      if (f && /\.pptx$/i.test(f.name)) {
                        setErrorMsg(null);
                        setMakeoverFile(f);
                      } else if (f) {
                        setErrorMsg('旧稿重排仅支持 .pptx 格式演示文稿');
                      }
                    }}
                    className={`flex cursor-pointer flex-wrap items-center justify-between gap-3 rounded-[16px] border border-dashed px-4 py-4 transition ${
                      makeoverDragOver
                        ? 'border-[#0071E3] bg-[#0071E3]/[0.05] dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.10]'
                        : 'border-black/[0.14] bg-[#F5F5F7]/65 hover:border-black/[0.26] dark:border-white/[0.14] dark:bg-[#1C1C1E] dark:hover:border-white/[0.26]'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <FileSpreadsheet className="h-4 w-4 text-[#6E6E73] dark:text-[#A1A1A6]" strokeWidth={1.65} />
                      <span className="text-xs font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
                        {makeoverFile
                          ? `已选择旧稿：${makeoverFile.name}`
                          : '点击或拖入需要美化的 .pptx 文件'}
                      </span>
                    </div>
                    <span className="rounded-full border border-black/[0.09] bg-white px-3.5 py-1.5 text-xs font-medium text-[#1D1D1F] dark:border-white/[0.12] dark:bg-[#2C2C2E] dark:text-[#F5F5F7]">
                      {makeoverFile ? '更换文件' : '选择 .pptx'}
                    </span>
                    <input
                      type="file"
                      accept=".pptx"
                      onChange={(e) => {
                        const picked = e.target.files?.[0] || null;
                        if (picked) {
                          setErrorMsg(null);
                          setMakeoverFile(picked);
                        }
                        e.target.value = '';
                      }}
                      className="hidden"
                    />
                  </label>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                    <select
                      value={selectedThemeId}
                      onChange={(e) => setSelectedThemeId(e.target.value as ThemeId)}
                      className="rounded-full border border-black/[0.08] bg-[#F5F5F7] px-4 py-2 text-xs font-medium text-[#1D1D1F] outline-none transition focus:border-[#0071E3] dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:focus:border-[#0A84FF]"
                    >
                      <option value={AUTO_ADAPTIVE_THEME.themeId}>
                        换装质感：{AUTO_ADAPTIVE_THEME.name}
                      </option>
                      {THEME_LIST.map((theme) => (
                        <option key={theme.themeId} value={theme.themeId}>
                          换装质感：{theme.name}
                        </option>
                      ))}
                    </select>

                    <button
                      type="button"
                      onClick={handleMakeoverPptx}
                      disabled={makingOver || !makeoverFile}
                      className="inline-flex h-[38px] items-center gap-1.5 rounded-full bg-[#0071E3] px-6 text-[13px] font-medium text-white shadow-[0_2px_10px_rgba(0,113,227,0.28)] transition hover:bg-[#0077ED] active:scale-[0.98] disabled:opacity-45 dark:bg-[#0A84FF] dark:shadow-[0_2px_12px_rgba(10,132,255,0.26)] dark:hover:bg-[#2997FF]"
                    >
                      {makingOver ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
                      )}
                      <span>{makingOver ? '正在重排...' : '开始智能重排'}</span>
                    </button>
                  </div>
                </div>

                {/* Card B: Upload Corporate Native Template */}
                <div className="flex flex-wrap items-center justify-between gap-4 rounded-[24px] border border-black/[0.08] bg-white/95 p-6 shadow-[0_14px_40px_-16px_rgba(0,0,0,0.06)] dark:border-white/[0.09] dark:bg-[#141416]/90 dark:shadow-none">
                  <div className="max-w-lg">
                    <h2 className="text-[15.5px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                      挂载企业固有 .pptx 原生母版
                    </h2>
                    <p className="mt-1 text-xs leading-relaxed text-[#6E6E73] dark:text-[#A1A1A6]">
                      完整保留企业 Logo、红头页眉页脚与版式母版；挂载后所有文稿均可在编辑台一键「套用母版导出」。
                    </p>
                    {activeTemplateName && (
                      <div className="mt-2 text-xs font-medium text-[#0071E3] dark:text-[#0A84FF]">
                        当前已挂载：{activeTemplateName}
                      </div>
                    )}
                  </div>

                  <label className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-black/[0.09] bg-[#F5F5F7] px-4 py-2 text-xs font-medium text-[#1D1D1F] transition hover:bg-black/[0.07] dark:border-white/[0.10] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:hover:bg-[#2C2C2E]">
                    {uploadingTemplate ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <FileSpreadsheet className="h-3.5 w-3.5" strokeWidth={1.65} />
                    )}
                    <span>{activeTemplateName ? '更换企业母版' : '上传企业 .pptx 母版'}</span>
                    <input
                      type="file"
                      accept=".pptx"
                      onChange={handleUploadTemplatePptx}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>
            </div>
          )}

          {/* Below-the-Fold Quiet Recent Decks Shelf */}
          {savedDecks.length > 0 && (() => {
            const isExpanded = showAllDecks || deckManageMode;
            const query = deckSearchQuery.trim().toLowerCase();
            const filteredDecks = query
              ? savedDecks.filter((d) => {
                  const preset = THEME_PRESETS[d.themeId as ThemeId];
                  const themeLabel = preset ? preset.name : d.themeId;
                  return (
                    d.title.toLowerCase().includes(query) ||
                    themeLabel.toLowerCase().includes(query)
                  );
                })
              : savedDecks;
            const visibleDecks = isExpanded ? filteredDecks : savedDecks.slice(0, 6);
            const selectedSet = new Set(selectedDeckIds);
            const allFilteredSelected =
              filteredDecks.length > 0 && filteredDecks.every((d) => selectedSet.has(d.id));

            return (
              <section
                aria-label="近期文稿"
                aria-busy={reconstructingRef || undefined}
                data-testid="recent-decks-section"
                data-locked={reconstructingRef ? 'true' : 'false'}
                className={`mx-auto mt-20 max-w-[960px] px-6 transition-opacity duration-200 sm:mt-24 ${
                  reconstructingRef ? 'opacity-60' : ''
                }`}
              >
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-[13px] font-semibold text-[#6E6E73] dark:text-[#A1A1A6]">
                    <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.65} />
                    <span>近期文稿 ({savedDecks.length})</span>
                    {reconstructingRef && (
                      <span className="text-[11.5px] font-normal text-[#86868B]">
                        · 还原进行中，暂不可切换
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {savedDecks.length > 6 && (
                      <button
                        type="button"
                        disabled={reconstructingRef}
                        title={reconstructingRef ? '参考图还原进行中，可先点击取消后再操作' : undefined}
                        onClick={() => {
                          if (reconstructingRef) return;
                          setShowAllDecks((v) => !v);
                        }}
                        className="inline-flex items-center gap-1 rounded-full border border-black/[0.08] bg-white px-3.5 py-1 text-[12px] font-medium text-[#1D1D1F] transition hover:border-black/[0.16] disabled:cursor-not-allowed disabled:opacity-45 dark:border-white/[0.09] dark:bg-[#141416] dark:text-[#F5F5F7] dark:hover:border-white/[0.18]"
                      >
                        <span>{showAllDecks ? '收起' : `查看全部 (${savedDecks.length})`}</span>
                        {showAllDecks ? (
                          <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.75} />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.75} />
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={reconstructingRef}
                      title={reconstructingRef ? '参考图还原进行中，可先点击取消后再操作' : undefined}
                      onClick={() => {
                        if (reconstructingRef) return;
                        setDeckManageMode((prev) => {
                          const next = !prev;
                          if (next) {
                            if (savedDecks.length > 6) setShowAllDecks(true);
                          } else {
                            setSelectedDeckIds([]);
                            setConfirmClearAll(false);
                          }
                          return next;
                        });
                      }}
                      className={`inline-flex items-center gap-1 rounded-full border px-3.5 py-1 text-[12px] font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                        deckManageMode
                          ? 'border-[#1D1D1F] bg-[#1D1D1F] text-white dark:border-[#F5F5F7] dark:bg-[#F5F5F7] dark:text-[#0A0A0C]'
                          : 'border-black/[0.08] bg-white text-[#6E6E73] hover:border-black/[0.16] hover:text-[#1D1D1F] dark:border-white/[0.09] dark:bg-[#141416] dark:text-[#A1A1A6] dark:hover:border-white/[0.18] dark:hover:text-[#F5F5F7]'
                      }`}
                    >
                      <span>{deckManageMode ? '完成' : '批量管理'}</span>
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5 rounded-[16px] border border-black/[0.08] bg-white/85 px-3.5 py-2.5 backdrop-blur-md dark:border-white/[0.09] dark:bg-[#141416]/90">
                    <div className="relative min-w-[200px] flex-1">
                      <Search
                        className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#86868B]"
                        strokeWidth={1.75}
                      />
                      <input
                        type="text"
                        disabled={reconstructingRef}
                        value={deckSearchQuery}
                        onChange={(e) => setDeckSearchQuery(e.target.value)}
                        placeholder="搜索文稿标题或主题..."
                        className="w-full rounded-full border border-black/[0.08] bg-[#F5F5F7]/75 py-1.5 pl-8 pr-7 text-[12.5px] text-[#1D1D1F] placeholder-[#86868B] outline-none transition focus:border-[#0071E3] focus:bg-white disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:placeholder-[#6E6E73] dark:focus:border-[#0A84FF]"
                      />
                      {deckSearchQuery && !reconstructingRef && (
                        <button
                          type="button"
                          onClick={() => setDeckSearchQuery('')}
                          aria-label="清空搜索"
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-[#86868B] hover:text-[#1D1D1F] dark:hover:text-[#F5F5F7]"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>

                    {deckManageMode && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={reconstructingRef}
                          onClick={() => {
                            if (reconstructingRef) return;
                            if (allFilteredSelected) {
                              const filteredIds = new Set(filteredDecks.map((d) => d.id));
                              setSelectedDeckIds((prev) => prev.filter((id) => !filteredIds.has(id)));
                            } else {
                              setSelectedDeckIds((prev) =>
                                Array.from(new Set([...prev, ...filteredDecks.map((d) => d.id)])),
                              );
                            }
                          }}
                          className="rounded-full border border-black/[0.08] bg-white px-3 py-1 text-[12px] font-medium text-[#1D1D1F] transition hover:border-black/[0.18] disabled:cursor-not-allowed disabled:opacity-45 dark:border-white/[0.10] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]"
                        >
                          {allFilteredSelected ? '取消全选' : `全选当前 (${filteredDecks.length})`}
                        </button>

                        <button
                          type="button"
                          disabled={selectedDeckIds.length === 0 || batchDeleting || reconstructingRef}
                          onClick={() => handleBatchDeleteDecks(selectedDeckIds)}
                          className="inline-flex items-center gap-1 rounded-full bg-rose-600 px-3 py-1 text-[12px] font-medium text-white transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {batchDeleting ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Trash2 className="h-3 w-3" />
                          )}
                          <span>删除所选 ({selectedDeckIds.length})</span>
                        </button>

                        {!confirmClearAll ? (
                          <button
                            type="button"
                            disabled={batchDeleting || reconstructingRef}
                            onClick={() => setConfirmClearAll(true)}
                            className="rounded-full border border-rose-500/30 bg-rose-500/[0.06] px-3 py-1 text-[12px] font-medium text-rose-600 transition hover:bg-rose-500/15 disabled:cursor-not-allowed disabled:opacity-45 dark:text-rose-400"
                          >
                            清空全部
                          </button>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={batchDeleting || reconstructingRef}
                              onClick={() => handleBatchDeleteDecks(savedDecks.map((d) => d.id))}
                              className="rounded-full bg-rose-600 px-3 py-1 text-[12px] font-semibold text-white transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              确认清空全部 ({savedDecks.length})
                            </button>
                            <button
                              type="button"
                              disabled={batchDeleting || reconstructingRef}
                              onClick={() => setConfirmClearAll(false)}
                              className="rounded-full border border-black/[0.08] bg-white px-3 py-1 text-[12px] text-[#6E6E73] transition hover:text-[#1D1D1F] disabled:cursor-not-allowed disabled:opacity-45 dark:border-white/[0.10] dark:bg-[#1C1C1E] dark:text-[#A1A1A6]"
                            >
                              取消
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {visibleDecks.length === 0 ? (
                  <div className="rounded-[16px] border border-dashed border-black/[0.10] py-8 text-center text-[12.5px] text-[#86868B] dark:border-white/[0.10]">
                    未找到匹配「{deckSearchQuery.trim()}」的文稿
                  </div>
                ) : (
                  <div
                    className={`grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 ${
                      isExpanded ? 'max-h-[540px] overflow-y-auto pr-1' : ''
                    }`}
                  >
                    {visibleDecks.map((d) => {
                      const preset = THEME_PRESETS[d.themeId as ThemeId];
                      const isSelected = selectedSet.has(d.id);
                      const timeLabel = formatDeckTime(d.updatedAt);
                      return (
                        <div
                          key={d.id}
                          data-testid="recent-deck-card"
                          aria-disabled={reconstructingRef || undefined}
                          title={reconstructingRef ? '参考图还原进行中，可先点击取消后再切换' : undefined}
                          onClick={() => {
                            if (isReconstructingRef.current || reconstructingRef) return;
                            if (deckManageMode) {
                              setSelectedDeckIds((prev) =>
                                prev.includes(d.id)
                                  ? prev.filter((itemId) => itemId !== d.id)
                                  : [...prev, d.id],
                              );
                            } else {
                              handleOpenSavedDeck(d.id);
                            }
                          }}
                          className={`group flex items-center justify-between rounded-[16px] border px-4 py-3.5 transition-all ${
                            reconstructingRef
                              ? 'cursor-not-allowed border-black/[0.06] bg-white/75 shadow-none dark:border-white/[0.06] dark:bg-[#141416]/80'
                              : deckManageMode && isSelected
                                ? 'cursor-pointer border-[#0071E3] bg-[#0071E3]/[0.04] ring-1 ring-[#0071E3]/20 dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.10] dark:ring-[#0A84FF]/25'
                                : 'cursor-pointer border-black/[0.08] bg-white shadow-[0_2px_10px_rgba(0,0,0,0.025)] hover:-translate-y-0.5 hover:border-black/[0.15] hover:shadow-[0_10px_24px_-8px_rgba(0,0,0,0.08)] dark:border-white/[0.09] dark:bg-[#141416] dark:shadow-none dark:hover:border-white/[0.18]'
                          }`}
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2.5 pr-2">
                            {deckManageMode && (
                              <span
                                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition ${
                                  isSelected
                                    ? 'border-[#0071E3] bg-[#0071E3] text-white dark:border-[#0A84FF] dark:bg-[#0A84FF]'
                                    : 'border-black/20 bg-white dark:border-white/25 dark:bg-[#1C1C1E]'
                                }`}
                              >
                                {isSelected && <Check className="h-2.5 w-2.5" strokeWidth={2.5} />}
                              </span>
                            )}
                            <div className="min-w-0">
                              <div className="truncate text-[13px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                                {d.title}
                              </div>
                              <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-[#86868B] dark:text-[#6E6E73]">
                                <span className="shrink-0">{d.slideCount} 页</span>
                                <span>·</span>
                                <span className="truncate">{preset ? preset.name.split(' · ')[0] : d.themeId}</span>
                                {timeLabel && (
                                  <>
                                    <span>·</span>
                                    <span className="shrink-0 tabular-nums">{timeLabel}</span>
                                  </>
                                )}
                              </div>
                            </div>
                          </div>

                          {!deckManageMode && (
                            <button
                              type="button"
                              disabled={reconstructingRef}
                              onClick={(e) => handleDeleteSavedDeck(e, d.id)}
                              title={reconstructingRef ? '参考图还原进行中，暂不可删除' : '删除此文稿'}
                              aria-label={`删除 ${d.title}`}
                              className="shrink-0 rounded-full p-1.5 text-[#86868B] opacity-55 transition hover:bg-rose-500/10 hover:text-rose-600 hover:opacity-100 focus:opacity-100 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-[#86868B] dark:hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.65} />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })()}

          {/* Whisper-Quiet Engine Footer */}
          <footer className="mx-auto mt-16 flex max-w-[960px] items-center justify-center px-6">
            <div className="inline-flex items-center gap-2 text-[11.5px] text-[#86868B] dark:text-[#6E6E73]">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  browserReady ? 'bg-emerald-500/80' : 'bg-zinc-400'
                }`}
              />
              <span>
                {browserReady
                  ? '本地排版渲染与视觉解析引擎就绪'
                  : '正在检测本地排版渲染内核...'}
              </span>
            </div>
          </footer>
        </main>
      )}

      <SettingsModal
        open={settingsOpen}
        config={aiConfig}
        onSave={handleSaveSettings}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
