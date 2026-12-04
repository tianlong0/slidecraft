'use client';

import React, { useEffect, useState } from 'react';
import {
  CheckCircle2, Cpu, Eye, Image as ImageIcon, KeyRound, Layers, Loader2, X, XCircle,
} from 'lucide-react';
import {
  ASSET_PRESETS,
  IMAGE_MODEL_OPTIONS_BY_PROVIDER,
  MODEL_PROVIDERS,
  clampThinkingLevelForModel,
  detectProviderIdFromBaseUrl,
  getModelThinkingSpec,
  getProviderById,
  hasUsableVisionConfig,
  normalizeThinkingLevel,
  type AiProviderConfig,
  type AssetProviderKind,
  type ImageProviderKind,
  type ModelProviderId,
  type ModelThinkingSpec,
  type ThinkingLevel,
} from '@/lib/ai/config';

type VisionProviderMode = 'inherit' | ModelProviderId;
type TestTarget = 'llm' | 'image' | 'vision';
type TestResult = { ok: boolean; msg: string; previewDataUrl?: string };

const THINKING_LABELS: Record<Exclude<ThinkingLevel, 'xhigh'>, string> = {
  auto: '自动(推荐)',
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
};

const IMAGE_PLACEHOLDERS: Record<
  Exclude<ImageProviderKind, 'procedural'>,
  { baseUrl: string; model: string; apiKey: string }
> = {
  gemini: {
    baseUrl: '留空默认官方 generativelanguage.googleapis.com/v1beta',
    model: '默认 gemini-nano-banana-2.1（支持多图双锚点与参考资产）',
    apiKey: '留空则自动复用主力 Gemini Key',
  },
  dashscope: {
    baseUrl: '留空默认官方 dashscope.aliyuncs.com/api/v1',
    model: '默认 qwen-image-3.0-pro',
    apiKey: '留空可复用阿里百炼主力 Key',
  },
  'openai-compat': {
    baseUrl: '选填（如 https://ark.cn-beijing.volces.com/api/v3 或 https://api.openai.com/v1）',
    model: '如 doubao-seedream-5-5-261028 / gpt-image-2.6-sunburst',
    apiKey: '同平台留空复用主力 Key，失败兜底内置艺术',
  },
};

const LABEL_CLS = 'mb-1 block text-xs text-[#6E6E73] dark:text-[#A1A1A6]';
const INPUT_BASE =
  'w-full rounded-[10px] border border-black/[0.09] bg-white px-3 py-2 text-[#1D1D1F] outline-none transition placeholder:text-[#8E8E93] focus:border-[#0071E3] focus:ring-2 focus:ring-[#0071E3]/15 dark:border-white/[0.09] dark:bg-[#141416] dark:text-[#F5F5F7] dark:placeholder:text-[#6E6E73] dark:focus:border-[#0A84FF] dark:focus:ring-[#0A84FF]/20 dark:[color-scheme:dark]';
const INPUT_CLS = `${INPUT_BASE} text-sm`;
const INPUT_SM_CLS = `${INPUT_BASE} text-xs`;
const SECTION_CARD_CLS =
  'space-y-3.5 rounded-[18px] border border-black/[0.08] bg-[#F5F5F7] p-4 dark:border-white/[0.09] dark:bg-[#1C1C1E]';
const TEST_BTN_CLS =
  'inline-flex items-center gap-1.5 rounded-full border border-black/[0.09] bg-white px-3.5 py-1.5 text-xs font-medium text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.04)] transition hover:bg-[#EFEFF4] disabled:opacity-50 dark:border-white/[0.1] dark:bg-[#141416] dark:text-[#F5F5F7] dark:hover:bg-[#26262A]';

function nextThinkingLevel(
  prevBaseUrl: string,
  prevModel: string,
  nextBaseUrl: string,
  nextModel: string,
  prevLevel?: ThinkingLevel,
): ThinkingLevel {
  const prevSpec = getModelThinkingSpec(prevBaseUrl, prevModel);
  const nextSpec = getModelThinkingSpec(nextBaseUrl, nextModel);
  if (!nextSpec.supportsThinking) return 'off';
  const candidate =
    !prevSpec.supportsThinking && normalizeThinkingLevel(prevLevel) === 'off' ? 'auto' : prevLevel || 'auto';
  return clampThinkingLevelForModel(nextBaseUrl, nextModel, candidate);
}

function detectVisionProviderMode(visionBaseUrl?: string | null): VisionProviderMode {
  return (visionBaseUrl || '').trim() ? detectProviderIdFromBaseUrl(visionBaseUrl) : 'inherit';
}

function ThinkingDepthControl({
  label,
  ariaLabel,
  'data-testid': testId,
  baseUrl,
  model,
  spec,
  value,
  onChange,
}: {
  label: string;
  ariaLabel: string;
  'data-testid': string;
  baseUrl: string;
  model: string;
  spec: ModelThinkingSpec;
  value?: ThinkingLevel;
  onChange: (next: ThinkingLevel) => void;
}) {
  const activeLevel = clampThinkingLevelForModel(baseUrl, model, value || 'auto');
  return (
    <div className="border-t border-black/[0.06] pt-3 dark:border-white/[0.07]">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <label className="text-xs font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">{label}</label>
        {spec.supportsThinking ? (
          <div
            data-testid={testId}
            role="group"
            aria-label={ariaLabel}
            className="inline-flex flex-wrap rounded-full border border-black/[0.08] bg-black/[0.045] p-0.5 dark:border-white/[0.09] dark:bg-[#0A0A0C]"
          >
            {spec.levels.map((opt) => {
              const active = activeLevel === opt;
              return (
                <button
                  key={opt}
                  type="button"
                  aria-pressed={active}
                  data-level={opt}
                  onClick={() => onChange(opt)}
                  className={`whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                    active
                      ? 'bg-[#0071E3] text-white shadow-sm dark:bg-[#0A84FF] dark:text-white'
                      : 'text-[#6E6E73] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]'
                  }`}
                >
                  {opt === 'xhigh' ? spec.xhighLabel || '超高' : THINKING_LABELS[opt]}
                </button>
              );
            })}
          </div>
        ) : (
          <div
            data-testid={testId}
            role="group"
            aria-label={ariaLabel}
            className="inline-flex items-center rounded-full border border-black/[0.08] bg-black/[0.04] px-3 py-1 text-[11px] font-medium text-[#6E6E73] dark:border-white/[0.09] dark:bg-white/[0.06] dark:text-[#A1A1A6]"
          >
            <span data-level="off" aria-pressed="true">不支持思考调节（非推理模型）</span>
          </div>
        )}
      </div>
      <p className="text-[11px] leading-relaxed text-[#6E6E73] dark:text-[#A1A1A6]">{spec.hint}</p>
    </div>
  );
}

function ConnectionTestRow({
  label,
  busy,
  result,
  onClick,
  'data-testid': testId,
}: {
  label: string;
  busy: boolean;
  result?: TestResult;
  onClick: () => void;
  'data-testid'?: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 pt-0.5">
      <button type="button" data-testid={testId} onClick={onClick} disabled={busy} className={TEST_BTN_CLS}>
        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        <span>{label}</span>
      </button>
      {result && (
        <div
          className={`flex min-w-0 items-start gap-1.5 text-xs ${
            result.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
          }`}
        >
          {result.ok ? (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          ) : (
            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          )}
          <span className="break-words">{result.msg}</span>
          {result.ok && result.previewDataUrl && (
            <img
              src={result.previewDataUrl}
              alt="生图预览"
              className="h-7 w-12 shrink-0 rounded-md border border-black/[0.08] object-cover dark:border-white/[0.12]"
            />
          )}
        </div>
      )}
    </div>
  );
}

interface SettingsModalProps {
  open: boolean;
  config: AiProviderConfig;
  onSave: (next: AiProviderConfig) => void;
  onClose: () => void;
}

export const DEFAULT_CLIENT_AI_CONFIG: AiProviderConfig = {
  llmBaseUrl: 'https://api.deepseek.com/v1',
  llmApiKey: '',
  llmModel: 'deepseek-flash',
  llmThinkingLevel: 'auto',
  visionBaseUrl: '',
  visionApiKey: '',
  visionModel: '',
  visionThinkingLevel: 'auto',
  enableVisionQa: true,
  imageProvider: 'procedural',
  imageBaseUrl: '',
  imageApiKey: '',
  imageModel: '',
  assetProvider: 'auto',
  assetBaseUrl: '',
  assetApiKey: '',
  assetModel: '',
  enableVisualDiffQa: true,
};

export function SettingsModal({ open, config, onSave, onClose }: SettingsModalProps) {
  const [draft, setDraft] = useState<AiProviderConfig>(config);
  const [llmProvider, setLlmProvider] = useState<ModelProviderId>(() => detectProviderIdFromBaseUrl(config.llmBaseUrl));
  const [llmCustomModel, setLlmCustomModel] = useState(false);
  const [visionProvider, setVisionProvider] = useState<VisionProviderMode>(() => detectVisionProviderMode(config.visionBaseUrl));
  const [visionCustomModel, setVisionCustomModel] = useState(false);
  const [imageCustomModel, setImageCustomModel] = useState(false);
  const [testingTarget, setTestingTarget] = useState<TestTarget | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<TestTarget, TestResult>>>({});

  const clearTestResult = (...targets: TestTarget[]) =>
    setTestResults((prev) => {
      const next = { ...prev };
      for (const t of targets) delete next[t];
      return next;
    });

  useEffect(() => {
    if (!open) return;
    setDraft(config);
    setLlmProvider(detectProviderIdFromBaseUrl(config.llmBaseUrl));
    setLlmCustomModel(false);
    setVisionProvider(detectVisionProviderMode(config.visionBaseUrl));
    setVisionCustomModel(false);
    setImageCustomModel(false);
    setTestResults({});
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const activeLlmProvider = llmProvider === 'custom' ? undefined : getProviderById(llmProvider);
  const trimmedLlmModel = draft.llmModel.trim();
  const isLlmCustomModel =
    llmCustomModel ||
    Boolean(activeLlmProvider && trimmedLlmModel && !activeLlmProvider.models.some((m) => m.id === trimmedLlmModel));

  const effectiveVisionProvider =
    visionProvider === 'inherit' ? activeLlmProvider : visionProvider === 'custom' ? undefined : getProviderById(visionProvider);
  const visionModels = effectiveVisionProvider ? effectiveVisionProvider.models.filter((m) => m.supportsVision) : [];

  const matchedLlmCatalogModel = activeLlmProvider?.models.find((m) => m.id === trimmedLlmModel);
  const llmSupportsVision = matchedLlmCatalogModel
    ? matchedLlmCatalogModel.supportsVision
    : hasUsableVisionConfig({ llmApiKey: 'probe', llmModel: trimmedLlmModel });
  const canInheritLlmModel = visionProvider === 'inherit' && Boolean(trimmedLlmModel) && llmSupportsVision;

  const trimmedVisionModel = draft.visionModel.trim();
  const isVisionCustomModel =
    visionCustomModel ||
    Boolean(effectiveVisionProvider && trimmedVisionModel && !visionModels.some((m) => m.id === trimmedVisionModel));

  const imageModelOptions = IMAGE_MODEL_OPTIONS_BY_PROVIDER[draft.imageProvider] ?? [];
  const trimmedImageModel = draft.imageModel.trim();
  const isImageCustomModel =
    imageCustomModel || Boolean(trimmedImageModel && !imageModelOptions.some((o) => o.id === trimmedImageModel));

  const effectiveVisionBaseUrl = draft.visionBaseUrl.trim() || draft.llmBaseUrl;
  const effectiveVisionModel = trimmedVisionModel || draft.llmModel;
  const llmThinkingSpec = getModelThinkingSpec(draft.llmBaseUrl, draft.llmModel);
  const visionThinkingSpec = getModelThinkingSpec(effectiveVisionBaseUrl, effectiveVisionModel);
  const imagePlaceholders =
    IMAGE_PLACEHOLDERS[draft.imageProvider === 'procedural' ? 'openai-compat' : draft.imageProvider];

  const handleLlmProviderChange = (nextId: ModelProviderId) => {
    setLlmProvider(nextId);
    setLlmCustomModel(false);
    clearTestResult('llm');
    if (nextId === 'custom') return;
    const provider = getProviderById(nextId);
    if (!provider) return;

    clearTestResult('vision', 'image');
    if (provider.imageModel) setImageCustomModel(false);
    if (visionProvider === 'inherit') setVisionCustomModel(false);

    setDraft((prev) => {
      const isVisionInheriting = visionProvider === 'inherit' && !prev.visionBaseUrl.trim();
      const nextVisionModel = isVisionInheriting
        ? provider.id === 'deepseek' && provider.defaultModel === 'deepseek-flash'
          ? ''
          : provider.defaultVisionModel
        : prev.visionModel;
      return {
        ...prev,
        llmBaseUrl: provider.baseUrl,
        llmModel: provider.defaultModel,
        llmThinkingLevel: nextThinkingLevel(prev.llmBaseUrl, prev.llmModel, provider.baseUrl, provider.defaultModel, prev.llmThinkingLevel),
        visionModel: nextVisionModel,
        visionThinkingLevel: isVisionInheriting
          ? nextThinkingLevel(
              prev.visionBaseUrl.trim() || prev.llmBaseUrl,
              prev.visionModel.trim() || prev.llmModel,
              provider.baseUrl,
              nextVisionModel || provider.defaultModel,
              prev.visionThinkingLevel,
            )
          : prev.visionThinkingLevel,
        imageProvider: provider.imageProvider ?? prev.imageProvider,
        imageModel: provider.imageModel ?? prev.imageModel,
        imageBaseUrl:
          provider.imageBaseUrl ??
          (provider.imageProvider && provider.imageProvider !== prev.imageProvider ? '' : prev.imageBaseUrl),
        assetProvider: provider.assetProvider ?? prev.assetProvider,
        assetBaseUrl: provider.assetBaseUrl ?? prev.assetBaseUrl,
        assetModel: provider.assetModel ?? prev.assetModel,
      };
    });
  };

  const handleLlmModelSelect = (val: string) => {
    clearTestResult('llm');
    if (val === '__custom__') return setLlmCustomModel(true);
    setLlmCustomModel(false);
    const chosen = activeLlmProvider?.models.find((m) => m.id === val);
    const isPureText = Boolean(activeLlmProvider && chosen && !chosen.supportsVision);
    if (isPureText && visionProvider === 'inherit' && !draft.visionBaseUrl.trim()) setVisionCustomModel(false);

    setDraft((prev) => {
      const nextLlmThinking = nextThinkingLevel(prev.llmBaseUrl, prev.llmModel, prev.llmBaseUrl, val, prev.llmThinkingLevel);
      const needsVisionFill =
        isPureText &&
        visionProvider === 'inherit' &&
        !prev.visionBaseUrl.trim() &&
        (!prev.visionModel.trim() || prev.visionModel.trim() === val);
      if (needsVisionFill && activeLlmProvider) {
        return {
          ...prev,
          llmModel: val,
          llmThinkingLevel: nextLlmThinking,
          visionModel: activeLlmProvider.defaultVisionModel,
          visionThinkingLevel: nextThinkingLevel(
            prev.llmBaseUrl,
            prev.visionModel.trim() || prev.llmModel,
            prev.llmBaseUrl,
            activeLlmProvider.defaultVisionModel,
            prev.visionThinkingLevel,
          ),
        };
      }
      return { ...prev, llmModel: val, llmThinkingLevel: nextLlmThinking };
    });
  };

  const handleVisionProviderChange = (nextMode: VisionProviderMode) => {
    setVisionProvider(nextMode);
    setVisionCustomModel(false);
    clearTestResult('vision');
    if (nextMode === 'custom') return;

    setDraft((prev) => {
      const prevBase = prev.visionBaseUrl.trim() || prev.llmBaseUrl;
      const prevModel = prev.visionModel.trim() || prev.llmModel;
      if (nextMode === 'inherit') {
        const nextModel = activeLlmProvider
          ? activeLlmProvider.id === 'deepseek' && prev.llmModel.trim() === 'deepseek-flash'
            ? ''
            : activeLlmProvider.defaultVisionModel
          : '';
        return {
          ...prev,
          visionBaseUrl: '',
          visionModel: nextModel,
          visionThinkingLevel: nextThinkingLevel(prevBase, prevModel, prev.llmBaseUrl, nextModel || prev.llmModel, prev.visionThinkingLevel),
        };
      }
      const provider = getProviderById(nextMode);
      if (!provider) return prev;
      return {
        ...prev,
        visionBaseUrl: provider.baseUrl,
        visionModel: provider.defaultVisionModel,
        visionThinkingLevel: nextThinkingLevel(prevBase, prevModel, provider.baseUrl, provider.defaultVisionModel, prev.visionThinkingLevel),
      };
    });
  };

  const handleVisionModelSelect = (val: string) => {
    clearTestResult('vision');
    if (val === '__custom__') return setVisionCustomModel(true);
    setVisionCustomModel(false);
    setDraft((prev) => {
      const visBase = prev.visionBaseUrl.trim() || prev.llmBaseUrl;
      return {
        ...prev,
        visionModel: val,
        visionThinkingLevel: nextThinkingLevel(visBase, prev.visionModel.trim() || prev.llmModel, visBase, val || prev.llmModel, prev.visionThinkingLevel),
      };
    });
  };

  const handleImageProviderChange = (nextProvider: ImageProviderKind) => {
    clearTestResult('image');
    setImageCustomModel(false);
    const nextOptions = IMAGE_MODEL_OPTIONS_BY_PROVIDER[nextProvider] ?? [];
    setDraft((prev) => ({
      ...prev,
      imageProvider: nextProvider,
      imageModel: nextOptions[0]?.id ?? '',
      imageBaseUrl: nextProvider === prev.imageProvider ? prev.imageBaseUrl : '',
    }));
  };

  const applyAssetPreset = (assetPresetId: string) => {
    const found = ASSET_PRESETS.find((p) => p.id === assetPresetId);
    if (!found) return;
    setDraft((prev) => ({ ...prev, assetProvider: found.provider, assetBaseUrl: found.baseUrl, assetModel: found.model }));
  };

  const runConnectionTest = async (target: TestTarget) => {
    setTestingTarget(target);
    clearTestResult(target);
    try {
      const res = await fetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ aiConfig: draft, target }),
      });
      const data = await res.json();
      const result: TestResult =
        res.ok && data.ok
          ? target === 'image'
            ? { ok: true, msg: `生图可用 (${data.model || draft.imageProvider})`, previewDataUrl: data.previewDataUrl }
            : target === 'vision'
              ? { ok: true, msg: `视觉模型可用 (${data.model}) · 返回: ${data.reply}` }
              : { ok: true, msg: `连接成功 (${data.model}) · 返回: ${data.reply}` }
          : { ok: false, msg: data.error || '连接失败' };
      setTestResults((prev) => ({ ...prev, [target]: result }));
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : '网络错误';
      const msg = /Failed to fetch|NetworkError|Load failed/i.test(rawMsg)
        ? '无法连接本地后端服务（Failed to fetch）：开发服务器可能已重启或停止，请确认 npm run dev 正在运行后重试'
        : rawMsg;
      setTestResults((prev) => ({ ...prev, [target]: { ok: false, msg } }));
    } finally {
      setTestingTarget(null);
    }
  };

  const handleSave = () => {
    const savedLlmModel = draft.llmModel.trim() || activeLlmProvider?.defaultModel || '';
    const nextVisBase = draft.visionBaseUrl.trim() || draft.llmBaseUrl;
    const nextVisModel = draft.visionModel.trim() || savedLlmModel;
    onSave({
      ...draft,
      enableVisionQa: Boolean(draft.enableVisionQa),
      enableVisualDiffQa: Boolean(draft.enableVisionQa),
      llmModel: savedLlmModel,
      llmThinkingLevel: clampThinkingLevelForModel(draft.llmBaseUrl, savedLlmModel, draft.llmThinkingLevel || 'auto'),
      visionThinkingLevel: clampThinkingLevelForModel(nextVisBase, nextVisModel, draft.visionThinkingLevel || 'auto'),
    });
    onClose();
  };

  const llmModelSelectValue = isLlmCustomModel ? '__custom__' : trimmedLlmModel || activeLlmProvider?.defaultModel || '__custom__';
  const visionModelSelectValue = isVisionCustomModel ? '__custom__' : trimmedVisionModel;

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-md dark:bg-black/70"
      role="dialog"
      aria-modal="true"
      aria-label="模型设置"
    >
      <div className="relative flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-[24px] border border-black/[0.08] bg-white/95 shadow-[0_28px_80px_rgba(0,0,0,0.18)] backdrop-blur-2xl dark:border-white/[0.09] dark:bg-[#141416]/95 dark:shadow-[0_32px_96px_rgba(0,0,0,0.85)]">
        {/* macOS Sheet Header */}
        <div className="flex items-center justify-between border-b border-black/[0.08] px-6 py-4 dark:border-white/[0.09]">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-[12px] border border-black/[0.08] bg-[#F5F5F7] text-[#1D1D1F] dark:border-white/[0.09] dark:bg-[#1C1C1E] dark:text-[#F5F5F7]">
              <KeyRound className="h-4 w-4" strokeWidth={1.65} />
            </div>
            <div>
              <h2 className="text-[15.5px] font-semibold tracking-[-0.015em] text-[#1D1D1F] dark:text-[#F5F5F7]">模型设置</h2>
              <p className="text-xs text-[#6E6E73] dark:text-[#A1A1A6]">
                配置仅保存在本地浏览器，按厂商选择官方模型或自定义中转接口
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设置"
            className="flex h-8 w-8 items-center justify-center rounded-full text-[#6E6E73] transition hover:bg-black/[0.05] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
          {/* Section 1: Primary Text LLM */}
          <div className={SECTION_CARD_CLS}>
            <div className="flex items-center gap-2 text-[13.5px] font-semibold tracking-[-0.01em] text-[#1D1D1F] dark:text-[#F5F5F7]">
              <Cpu className="h-4 w-4 text-[#6E6E73] dark:text-[#A1A1A6]" strokeWidth={1.65} />
              <span>主力语言模型</span>
              <span className="text-[11px] font-normal text-[#6E6E73] dark:text-[#A1A1A6]">· 大纲与文案编排</span>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <label className={LABEL_CLS}>模型厂商 / 平台</label>
                <select
                  data-testid="llm-provider-select"
                  value={llmProvider}
                  onChange={(e) => handleLlmProviderChange(e.target.value as ModelProviderId)}
                  className={INPUT_CLS}
                >
                  {MODEL_PROVIDERS.map((p) => (
                    <option key={p.id} value={p.id}>{p.label}</option>
                  ))}
                  <option value="custom">自定义 (OpenAI 兼容 / 中转站)</option>
                </select>
                {activeLlmProvider && (
                  <p className="mt-1 truncate text-[11px] text-[#6E6E73] dark:text-[#8E8E93]" title={activeLlmProvider.baseUrl}>
                    官方接口：{activeLlmProvider.baseUrl}
                  </p>
                )}
              </div>

              <div className="min-w-0">
                <label className={LABEL_CLS}>Model 名称</label>
                {activeLlmProvider ? (
                  <>
                    <select
                      data-testid="llm-model-select"
                      value={llmModelSelectValue}
                      onChange={(e) => handleLlmModelSelect(e.target.value)}
                      className={INPUT_CLS}
                    >
                      {activeLlmProvider.models.map((m) => (
                        <option key={m.id} value={m.id}>{m.label}</option>
                      ))}
                      <option value="__custom__">手动输入其他模型 / 接入点 (ep-...)</option>
                    </select>
                    {isLlmCustomModel && (
                      <input
                        data-testid="llm-model-input"
                        value={draft.llmModel}
                        onChange={(e) => setDraft({ ...draft, llmModel: e.target.value })}
                        placeholder="输入模型 ID 或接入点 (如 ep-...)"
                        className={`${INPUT_SM_CLS} mt-2`}
                      />
                    )}
                  </>
                ) : (
                  <input
                    data-testid="llm-model-input"
                    value={draft.llmModel}
                    onChange={(e) => setDraft({ ...draft, llmModel: e.target.value })}
                    placeholder="如 deepseek-flash / gemini-4-neon / gpt-6.2-sol"
                    className={INPUT_CLS}
                  />
                )}
              </div>
            </div>

            {llmProvider === 'custom' && (
              <div>
                <label className={LABEL_CLS}>Base URL（OpenAI 兼容）</label>
                <input
                  data-testid="llm-base-url-input"
                  value={draft.llmBaseUrl}
                  onChange={(e) => setDraft({ ...draft, llmBaseUrl: e.target.value })}
                  placeholder="https://api.deepseek.com/v1"
                  className={INPUT_CLS}
                />
              </div>
            )}

            <div>
              <label className={LABEL_CLS}>API Key（也可写在 .env.local 的 AI_LLM_API_KEY 中并留空此处）</label>
              <input
                type="password"
                value={draft.llmApiKey}
                onChange={(e) => setDraft({ ...draft, llmApiKey: e.target.value })}
                placeholder="sk-..."
                className={INPUT_CLS}
              />
            </div>

            <ThinkingDepthControl
              label="思考深度"
              ariaLabel="主力模型思考等级"
              data-testid="llm-thinking-level"
              baseUrl={draft.llmBaseUrl}
              model={draft.llmModel}
              spec={llmThinkingSpec}
              value={draft.llmThinkingLevel}
              onChange={(next) => setDraft((prev) => ({ ...prev, llmThinkingLevel: next }))}
            />

            <ConnectionTestRow
              label="测试模型连通性"
              busy={testingTarget === 'llm'}
              result={testResults.llm}
              onClick={() => runConnectionTest('llm')}
            />
          </div>

          {/* Section 2: Image Gen */}
          <div className={SECTION_CARD_CLS}>
            <div className="flex items-center gap-2 text-[13.5px] font-semibold tracking-[-0.01em] text-[#1D1D1F] dark:text-[#F5F5F7]">
              <ImageIcon className="h-4 w-4 text-[#6E6E73] dark:text-[#A1A1A6]" strokeWidth={1.65} />
              <span>画面生图引擎</span>
            </div>
            <p className="text-xs leading-relaxed text-[#6E6E73] dark:text-[#A1A1A6]">
              推荐配置 Gemini 原生生图或豆包 Seedream 5.5，可同步生成风格统一的高清整套视觉与无字底图。
            </p>

            <div className={`grid grid-cols-1 gap-3 ${draft.imageProvider !== 'procedural' ? 'sm:grid-cols-2' : ''}`}>
              <div className="min-w-0">
                <label className={LABEL_CLS}>生图服务</label>
                <select
                  value={draft.imageProvider}
                  onChange={(e) => handleImageProviderChange(e.target.value as ImageProviderKind)}
                  className={INPUT_CLS}
                >
                  <option value="procedural">内置矢量视觉（免配置 / 免费）</option>
                  <option value="openai-compat">OpenAI 兼容生图（Seedream / GPT-Image / Flux / 中转站）</option>
                  <option value="gemini">Google Gemini 原生生图（Nano Banana / Imagen）</option>
                  <option value="dashscope">阿里百炼 · 通义千问图像 / 万相</option>
                </select>
              </div>

              {draft.imageProvider !== 'procedural' && (
                <div className="min-w-0">
                  <label className={LABEL_CLS}>生图 Model</label>
                  <select
                    data-testid="image-model-select"
                    value={isImageCustomModel ? '__custom__' : trimmedImageModel}
                    onChange={(e) => {
                      const val = e.target.value;
                      clearTestResult('image');
                      if (val === '__custom__') return setImageCustomModel(true);
                      setImageCustomModel(false);
                      setDraft({ ...draft, imageModel: val });
                    }}
                    className={INPUT_CLS}
                  >
                    {!trimmedImageModel && !imageCustomModel && imageModelOptions[0] && (
                      <option value="">自动默认 ({imageModelOptions[0].id})</option>
                    )}
                    {imageModelOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>{opt.label}</option>
                    ))}
                    <option value="__custom__">手动输入其他生图模型</option>
                  </select>
                  {isImageCustomModel && (
                    <input
                      data-testid="image-model-input"
                      value={draft.imageModel}
                      onChange={(e) => setDraft({ ...draft, imageModel: e.target.value })}
                      placeholder={imagePlaceholders.model}
                      className={`${INPUT_SM_CLS} mt-2`}
                    />
                  )}
                </div>
              )}
            </div>

            {draft.imageProvider !== 'procedural' && (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className={LABEL_CLS}>生图 Base URL</label>
                    <input
                      value={draft.imageBaseUrl}
                      onChange={(e) => setDraft({ ...draft, imageBaseUrl: e.target.value })}
                      placeholder={imagePlaceholders.baseUrl}
                      className={INPUT_SM_CLS}
                    />
                  </div>
                  <div>
                    <label className={LABEL_CLS}>生图 API Key</label>
                    <input
                      type="password"
                      value={draft.imageApiKey}
                      onChange={(e) => setDraft({ ...draft, imageApiKey: e.target.value })}
                      placeholder={imagePlaceholders.apiKey}
                      className={INPUT_SM_CLS}
                    />
                  </div>
                </div>
                <ConnectionTestRow
                  label="测试生图连通性"
                  busy={testingTarget === 'image'}
                  result={testResults.image}
                  onClick={() => runConnectionTest('image')}
                />
              </>
            )}
          </div>

          {/* Section 3: Vision Model & QA */}
          <div className={SECTION_CARD_CLS}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[13.5px] font-semibold tracking-[-0.01em] text-[#1D1D1F] dark:text-[#F5F5F7]">
                <Eye className="h-4 w-4 text-[#6E6E73] dark:text-[#A1A1A6]" strokeWidth={1.65} />
                <span>视觉看图与自动精修</span>
              </div>
              <label
                className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#1D1D1F] dark:text-[#F5F5F7]"
                title="开启后在存在结构缺陷或低还原度时触发视觉医生兜底校准；关闭后仅保留一阶段直出，跳过全部视觉校准"
              >
                <input
                  type="checkbox"
                  data-testid="vision-qa-toggle"
                  checked={Boolean(draft.enableVisionQa)}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      enableVisionQa: e.target.checked,
                      enableVisualDiffQa: e.target.checked,
                    })
                  }
                  className="h-4 w-4 rounded accent-[#0071E3] dark:accent-[#0A84FF]"
                />
                <span>开启视觉医生兜底校准（Vision QA）</span>
              </label>
            </div>
            <p className="text-xs leading-relaxed text-[#6E6E73] dark:text-[#A1A1A6]">
              用于看懂参考图版式与自动检查成稿细节，推荐配置支持看图的旗舰多模态模型（如 gemini-4-hydrogen / deepseek-flash / qwen3-vl-plus / gpt-6.2-sol）。
            </p>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <label className={LABEL_CLS}>视觉模型平台</label>
                <select
                  data-testid="vision-provider-select"
                  value={visionProvider}
                  onChange={(e) => handleVisionProviderChange(e.target.value as VisionProviderMode)}
                  className={INPUT_CLS}
                >
                  <option value="inherit">复用主力模型平台</option>
                  {MODEL_PROVIDERS.map((p) => (
                    <option key={p.id} value={p.id}>{p.label}</option>
                  ))}
                  <option value="custom">自定义地址</option>
                </select>
                {visionProvider !== 'custom' && (
                  <p
                    className="mt-1 truncate text-[11px] text-[#6E6E73] dark:text-[#8E8E93]"
                    title={effectiveVisionProvider?.baseUrl || draft.llmBaseUrl}
                  >
                    {visionProvider === 'inherit'
                      ? `复用接口：${effectiveVisionProvider?.baseUrl || draft.llmBaseUrl || '同主力模型'}`
                      : `官方接口：${effectiveVisionProvider?.baseUrl || ''}`}
                  </p>
                )}
              </div>

              <div className="min-w-0">
                <label className={LABEL_CLS}>Vision Model</label>
                {effectiveVisionProvider ? (
                  <>
                    <select
                      data-testid="vision-model-select"
                      value={visionModelSelectValue}
                      onChange={(e) => handleVisionModelSelect(e.target.value)}
                      className={INPUT_CLS}
                    >
                      {canInheritLlmModel && <option value="">复用主力模型 ({trimmedLlmModel})</option>}
                      {!canInheritLlmModel && !trimmedVisionModel && !visionCustomModel && (
                        <option value="">未指定（建议选 {effectiveVisionProvider.defaultVisionModel}）</option>
                      )}
                      {visionModels.map((m) => (
                        <option key={m.id} value={m.id}>{m.label}</option>
                      ))}
                      <option value="__custom__">手动输入其他视觉模型 / 接入点</option>
                    </select>
                    {isVisionCustomModel && (
                      <input
                        data-testid="vision-model-input"
                        value={draft.visionModel}
                        onChange={(e) => setDraft({ ...draft, visionModel: e.target.value })}
                        placeholder="输入支持看图的模型 ID 或接入点"
                        className={`${INPUT_SM_CLS} mt-2`}
                      />
                    )}
                  </>
                ) : (
                  <input
                    data-testid="vision-model-input"
                    value={draft.visionModel}
                    onChange={(e) => setDraft({ ...draft, visionModel: e.target.value })}
                    placeholder={
                      visionProvider === 'inherit'
                        ? '留空复用主力模型，或填写视觉模型名'
                        : '如 gemini-4-hydrogen / deepseek-flash / qwen3-vl-plus'
                    }
                    className={INPUT_CLS}
                  />
                )}
              </div>
            </div>

            {visionProvider === 'custom' && (
              <div>
                <label className={LABEL_CLS}>Vision Base URL</label>
                <input
                  data-testid="vision-base-url-input"
                  value={draft.visionBaseUrl}
                  onChange={(e) => setDraft({ ...draft, visionBaseUrl: e.target.value })}
                  placeholder="https://your-vision-endpoint/v1"
                  className={INPUT_CLS}
                />
              </div>
            )}

            <div>
              <label className={LABEL_CLS}>Vision API Key</label>
              <input
                type="password"
                value={draft.visionApiKey}
                onChange={(e) => setDraft({ ...draft, visionApiKey: e.target.value })}
                placeholder="默认复用主力 Key"
                className={INPUT_CLS}
              />
            </div>

            <ThinkingDepthControl
              label="视觉思考深度"
              ariaLabel="视觉模型思考等级"
              data-testid="vision-thinking-level"
              baseUrl={effectiveVisionBaseUrl}
              model={effectiveVisionModel}
              spec={visionThinkingSpec}
              value={draft.visionThinkingLevel}
              onChange={(next) => setDraft((prev) => ({ ...prev, visionThinkingLevel: next }))}
            />

            <ConnectionTestRow
              label="测试视觉模型连通性"
              data-testid="test-vision-btn"
              busy={testingTarget === 'vision'}
              result={testResults.vision}
              onClick={() => runConnectionTest('vision')}
            />
          </div>

          {/* Section 4: Transparent Assets */}
          <div className={SECTION_CARD_CLS}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[13.5px] font-semibold tracking-[-0.01em] text-[#1D1D1F] dark:text-[#F5F5F7]">
                <Layers className="h-4 w-4 text-[#6E6E73] dark:text-[#A1A1A6]" strokeWidth={1.65} />
                <span>透明素材引擎</span>
                <span className="text-[11px] font-normal text-[#6E6E73] dark:text-[#A1A1A6]">· 可选</span>
              </div>
            </div>
            <p className="text-xs leading-relaxed text-[#6E6E73] dark:text-[#A1A1A6]">
              可接入原生支持透明底图与参考生图的 Seedream 5.5 或 GPT-Image；未单独配置时自动使用本地抠图。
            </p>
            <div className="flex flex-wrap gap-1.5" data-testid="asset-model-presets">
              {ASSET_PRESETS.map((ap) => {
                const isActive =
                  draft.assetProvider === ap.provider && (draft.assetModel || '').trim() === ap.model;
                return (
                  <button
                    key={ap.id}
                    type="button"
                    onClick={() => applyAssetPreset(ap.id)}
                    title={ap.hint}
                    className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                      isActive
                        ? 'border-[#0071E3] bg-[#0071E3]/10 text-[#0071E3] dark:border-[#0A84FF] dark:bg-[#0A84FF]/15 dark:text-[#0A84FF]'
                        : 'border-black/[0.08] bg-white text-[#1D1D1F] hover:border-black/[0.18] dark:border-white/[0.09] dark:bg-[#141416] dark:text-[#F5F5F7] dark:hover:border-white/[0.2]'
                    }`}
                  >
                    {ap.label}
                  </button>
                );
              })}
            </div>
            <div>
              <label className={LABEL_CLS}>透明素材 / 图标引擎</label>
              <select
                value={draft.assetProvider || 'auto'}
                onChange={(e) => setDraft({ ...draft, assetProvider: e.target.value as AssetProviderKind })}
                className={INPUT_CLS}
              >
                <option value="auto">自动选择（优先已填模型，未配则自动本地抠图）</option>
                <option value="seedream">豆包 Seedream 5.5（透明底图与多图参考）</option>
                <option value="openai-image">OpenAI GPT-Image 2.6（透明底图与矢量图标）</option>
                <option value="gemini">复用 Google Gemini 视觉生图</option>
              </select>
            </div>
            {draft.assetProvider && draft.assetProvider !== 'auto' && draft.assetProvider !== 'gemini' && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className={LABEL_CLS}>素材 Base URL</label>
                  <input
                    value={draft.assetBaseUrl || ''}
                    onChange={(e) => setDraft({ ...draft, assetBaseUrl: e.target.value })}
                    placeholder={
                      draft.assetProvider === 'seedream'
                        ? '默认 https://ark.cn-beijing.volces.com/api/v3'
                        : '默认 https://api.openai.com/v1'
                    }
                    className={INPUT_SM_CLS}
                  />
                </div>
                <div>
                  <label className={LABEL_CLS}>素材 Model</label>
                  <input
                    value={draft.assetModel || ''}
                    onChange={(e) => setDraft({ ...draft, assetModel: e.target.value })}
                    placeholder={
                      draft.assetProvider === 'seedream'
                        ? 'doubao-seedream-5-5-261028'
                        : 'gpt-image-2.6-sunburst / gpt-image-2.6-flare'
                    }
                    className={INPUT_SM_CLS}
                  />
                </div>
                <div>
                  <label className={LABEL_CLS}>素材 API Key</label>
                  <input
                    type="password"
                    value={draft.assetApiKey || ''}
                    onChange={(e) => setDraft({ ...draft, assetApiKey: e.target.value })}
                    placeholder="留空复用同平台 Key"
                    className={INPUT_SM_CLS}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2.5 border-t border-black/[0.08] bg-[#FBFBFD] px-6 py-4 dark:border-white/[0.09] dark:bg-[#141416]">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-black/[0.09] bg-white px-4 py-2 text-[13px] font-medium text-[#1D1D1F] transition hover:bg-[#F5F5F7] dark:border-white/[0.1] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:hover:bg-[#26262A]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleSave}
            className="rounded-full bg-[#0071E3] px-5 py-2 text-[13px] font-medium text-white shadow-[0_1px_4px_rgba(0,113,227,0.3)] transition hover:bg-[#0077ED] active:scale-[0.98] dark:bg-[#0A84FF] dark:shadow-[0_1px_6px_rgba(10,132,255,0.35)] dark:hover:bg-[#2997FF]"
          >
            保存配置
          </button>
        </div>
      </div>
    </div>
  );
}
