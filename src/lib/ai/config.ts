export type ImageProviderKind = 'procedural' | 'openai-compat' | 'gemini' | 'dashscope';
export type AssetProviderKind = 'auto' | 'seedream' | 'openai-image' | 'gemini';
export type ThinkingLevel = 'auto' | 'off' | 'low' | 'medium' | 'high' | 'xhigh';
export const THINKING_LEVELS: readonly ThinkingLevel[] = ['auto', 'off', 'low', 'medium', 'high', 'xhigh'];

export function normalizeThinkingLevel(raw?: string | null): ThinkingLevel {
  const v = (raw || '').trim().toLowerCase();
  if (v === 'off' || v === 'none' || v === 'disabled' || v === '0' || v === 'false') return 'off';
  if (v === 'low' || v === 'minimal') return 'low';
  if (v === 'medium' || v === 'med' || v === 'mid') return 'medium';
  if (v === 'high') return 'high';
  if (v === 'xhigh' || v === 'extra' || v === 'extra_high' || v === 'extra-high' || v === 'max') return 'xhigh';
  return 'auto';
}

export type ModelProviderId = 'deepseek' | 'gemini' | 'qwen' | 'doubao' | 'openai' | 'claude' | 'custom';
export type PresetProviderId = Exclude<ModelProviderId, 'custom'>;

export interface ProviderModelOption {
  id: string;
  label: string;
  supportsVision: boolean;
  thinkingLevels: readonly ThinkingLevel[];
  xhighLabel?: string;
}

export interface ModelProviderSpec {
  id: PresetProviderId;
  label: string;
  baseUrl: string;
  matchBaseUrls?: readonly string[];
  docsUrl?: string;
  hint: string;
  defaultModel: string;
  defaultVisionModel: string;
  models: readonly ProviderModelOption[];
  imageProvider?: ImageProviderKind;
  imageBaseUrl?: string;
  imageModel?: string;
  imageModels?: readonly string[];
  assetProvider?: AssetProviderKind;
  assetBaseUrl?: string;
  assetModel?: string;
}

export interface ModelThinkingSpec {
  supportsThinking: boolean;
  levels: readonly ThinkingLevel[];
  xhighLabel?: string;
  hint: string;
}

export interface ImageModelOption {
  id: string;
  label: string;
}

export interface AiProviderConfig {
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  llmThinkingLevel?: ThinkingLevel;
  visionBaseUrl: string;
  visionApiKey: string;
  visionModel: string;
  visionThinkingLevel?: ThinkingLevel;
  enableVisionQa: boolean;
  imageProvider: ImageProviderKind;
  imageBaseUrl: string;
  imageApiKey: string;
  imageModel: string;
  assetProvider?: AssetProviderKind;
  assetBaseUrl?: string;
  assetApiKey?: string;
  assetModel?: string;
  enableVisualDiffQa?: boolean;
  enableWebSearch?: boolean;
}

export interface LlmPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  visionModel?: string;
  imageProvider?: ImageProviderKind;
  imageBaseUrl?: string;
  imageModel?: string;
  assetProvider?: AssetProviderKind;
  assetBaseUrl?: string;
  assetModel?: string;
  hint: string;
}

export interface AssetPreset {
  id: string;
  label: string;
  provider: AssetProviderKind;
  baseUrl: string;
  model: string;
  hint: string;
}

export const ASSET_PRESETS: AssetPreset[] = [
  {
    id: 'seedream-5.5',
    label: 'Seedream 5.5 (透明 PNG + 10 图参考)',
    provider: 'seedream',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'doubao-seedream-5-5-261028',
    hint: '火山方舟 Seedream 5.5，支持多图 image 数组参考、原生透明通道与高一致 3D 资产包',
  },
  {
    id: 'gpt-image-2.6-sunburst',
    label: 'GPT-Image-2.6 Sunburst (透明 + SVG)',
    provider: 'openai-image',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-image-2.6-sunburst',
    hint: '旗舰质感透明前景 PNG 与原生矢量 SVG 图标直出',
  },
  {
    id: 'gpt-image-2.6-flare',
    label: 'GPT-Image-2.6 Flare (极速透明 + SVG)',
    provider: 'openai-image',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-image-2.6-flare',
    hint: '高吞吐低延迟版本，支持透明前景 PNG 与原生 SVG 图标',
  },
];

const STD_OFF_HIGH: readonly ThinkingLevel[] = ['auto', 'off', 'low', 'medium', 'high'];
const STD_LOW_XHIGH: readonly ThinkingLevel[] = ['auto', 'low', 'medium', 'high', 'xhigh'];
const STD_LOW_HIGH: readonly ThinkingLevel[] = ['auto', 'low', 'medium', 'high'];
const DEEPSEEK_V4_LEVELS: readonly ThinkingLevel[] = ['auto', 'off', 'low', 'high', 'xhigh'];
const NON_REASONING_LEVELS: readonly ThinkingLevel[] = ['off'];

const opt = (
  id: string,
  label: string,
  supportsVision: boolean,
  thinkingLevels: readonly ThinkingLevel[],
  xhighLabel?: string,
): ProviderModelOption => (xhighLabel ? { id, label, supportsVision, thinkingLevels, xhighLabel } : { id, label, supportsVision, thinkingLevels });

export const MODEL_PROVIDERS: readonly ModelProviderSpec[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com/v1',
    matchBaseUrls: ['https://api.deepseek.com/v1', 'https://api.deepseek.com'],
    docsUrl: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/',
    hint: '国内直连稳定、1M 上下文；deepseek-flash 原生支持看图，deepseek-v4-pro 为旗舰深度推理',
    defaultModel: 'deepseek-flash',
    defaultVisionModel: 'deepseek-flash',
    models: [
      opt('deepseek-flash', 'deepseek-flash · V4.1-Flash (1M / 支持看图 / 高性价比推荐)', true, DEEPSEEK_V4_LEVELS, '极高(Max)'),
      opt('deepseek-v4-pro', 'deepseek-v4-pro · V4-Pro (1M / 旗舰深度推理 · 纯文本)', false, DEEPSEEK_V4_LEVELS, '极高(Max)'),
    ],
  },
  {
    id: 'gemini',
    label: 'Google Gemini 官方',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    hint: '原生多模态旗舰，同一把 Key 覆盖编排、视觉与 Nano Banana 2.1 生图',
    defaultModel: 'gemini-4-neon',
    defaultVisionModel: 'gemini-4-hydrogen',
    imageProvider: 'gemini',
    imageModel: 'gemini-nano-banana-2.1',
    imageModels: ['gemini-nano-banana-2.1', 'imagen-4.0-generate-001'],
    models: [
      opt('gemini-4-neon', 'gemini-4-neon · 旗舰编码与多模态编排 (推荐)', true, STD_LOW_XHIGH, '超高(Extra)'),
      opt('gemini-4-carbon', 'gemini-4-carbon · 超长程深度推理旗舰', true, STD_LOW_HIGH),
      opt('gemini-4-hydrogen', 'gemini-4-hydrogen · 极速全模态高性价比 (推荐视觉)', true, STD_LOW_XHIGH, '超高(Extra)'),
      opt('gemini-3.8-flash', 'gemini-3.8-flash · 高吞吐全模态经典版', true, STD_OFF_HIGH),
    ],
  },
  {
    id: 'qwen',
    label: '阿里云百炼 (Qwen)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    hint: '支持 Qwen4/3 文本推理、Qwen3-VL 视觉审图与千问图像/万相生图同一套百炼 Key',
    defaultModel: 'qwen4-max',
    defaultVisionModel: 'qwen3-vl-plus',
    imageProvider: 'dashscope',
    imageModel: 'qwen-image-3.0-pro',
    imageModels: ['qwen-image-3.0-pro', 'qwen-image-3.0', 'wan2.7-image-pro', 'wan2.7-image', 'wanx2.1-t2i-turbo'],
    models: [
      opt('qwen4-max', 'qwen4-max · 新一代百炼旗舰深度思考 (纯文本)', false, STD_OFF_HIGH),
      opt('qwen3.8-max', 'qwen3.8-max · MoE 旗舰推理 (纯文本)', false, STD_OFF_HIGH),
      opt('qwen3.8-flash', 'qwen3.8-flash · 高速高性价比 (纯文本)', false, STD_OFF_HIGH),
      opt('qwen3.7-plus', 'qwen3.7-plus · 均衡主力 (纯文本)', false, STD_OFF_HIGH),
      opt('qwen3-vl-plus', 'qwen3-vl-plus · 旗舰视觉多模态 (支持看图)', true, STD_OFF_HIGH),
      opt('qwen3-vl-flash', 'qwen3-vl-flash · 极速视觉多模态 (支持看图)', true, STD_OFF_HIGH),
      opt('qwen-vl-max', 'qwen-vl-max · 经典视觉多模态 (非推理)', true, NON_REASONING_LEVELS),
    ],
  },
  {
    id: 'doubao',
    label: '字节火山方舟 (豆包)',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    hint: '火山方舟 Seed 2.1 全模态与 Seedream 5.5 共用 Ark API Key，支持直连模型或手填 ep-... 接入点',
    defaultModel: 'doubao-seed-2-1-pro',
    defaultVisionModel: 'doubao-seed-2-1-pro',
    imageProvider: 'openai-compat',
    imageBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    imageModel: 'doubao-seedream-5-5-261028',
    assetProvider: 'seedream',
    assetBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    assetModel: 'doubao-seedream-5-5-261028',
    models: [
      opt('doubao-seed-2-1-pro', 'doubao-seed-2-1-pro · Seed 2.1 旗舰全模态推理', true, STD_OFF_HIGH),
      opt('doubao-seed-2-1-turbo', 'doubao-seed-2-1-turbo · Seed 2.1 高速全模态推理', true, STD_OFF_HIGH),
      opt('doubao-seed-code', 'doubao-seed-code · 视觉理解与代码编排模型', true, STD_OFF_HIGH),
      opt('doubao-seed-1-6', 'doubao-seed-1-6 · Seed 1.6 分档深度思考', true, STD_OFF_HIGH),
      opt('doubao-1-5-vision-pro-32k-250115', 'doubao-1-5-vision-pro-32k · 经典视觉版 (非推理)', true, NON_REASONING_LEVELS),
      opt('doubao-1-5-pro-32k-250115', 'doubao-1-5-pro-32k · 经典纯文本 (非推理)', false, NON_REASONING_LEVELS),
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI 官方',
    baseUrl: 'https://api.openai.com/v1',
    hint: 'GPT-6.2 / 6.1 / 5 原生多模态推理，同 Key 支持 GPT-Image 2.6 Sunburst/Flare 生图与透明素材',
    defaultModel: 'gpt-6.2-sol',
    defaultVisionModel: 'gpt-6.2-sol',
    imageProvider: 'openai-compat',
    imageBaseUrl: 'https://api.openai.com/v1',
    imageModel: 'gpt-image-2.6-sunburst',
    assetProvider: 'openai-image',
    assetBaseUrl: 'https://api.openai.com/v1',
    assetModel: 'gpt-image-2.6-sunburst',
    models: [
      opt('gpt-6.2-sol', 'gpt-6.2-sol · GPT-6.2 Sol 主力全模态推理 (推荐)', true, STD_LOW_XHIGH, '超高'),
      opt('gpt-6.2-astra', 'gpt-6.2-astra · GPT-6.2 Astra 顶级深度推理旗舰', true, STD_LOW_XHIGH, '超高'),
      opt('gpt-6.1-terra', 'gpt-6.1-terra · GPT-6.1 Terra 高吞吐全模态', true, STD_OFF_HIGH),
      opt('gpt-5', 'gpt-5 · GPT-5 多模态推理经典版', true, STD_LOW_HIGH),
      opt('gpt-4.1', 'gpt-4.1 · GPT-4.1 高速指令模型 (非推理)', true, NON_REASONING_LEVELS),
      opt('gpt-4o', 'gpt-4o · GPT-4o 经典多模态 (非推理)', true, NON_REASONING_LEVELS),
    ],
  },
  {
    id: 'claude',
    label: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com/v1',
    hint: 'Anthropic Claude 5.5 全模态系列，适合长程文案编排与精细参考图还原',
    defaultModel: 'claude-sonnet-5-5',
    defaultVisionModel: 'claude-sonnet-5-5',
    models: [
      opt('claude-sonnet-5-5', 'claude-sonnet-5-5 · Claude Sonnet 5.5 高效主力 (推荐)', true, STD_LOW_XHIGH, '超高'),
      opt('claude-opus-5-5', 'claude-opus-5-5 · Claude Opus 5.5 旗舰深度推理', true, STD_LOW_XHIGH, '超高'),
      opt('claude-haiku-5-5', 'claude-haiku-5-5 · Claude Haiku 5.5 极速多模态', true, STD_OFF_HIGH),
    ],
  },
];

export const IMAGE_MODEL_OPTIONS_BY_PROVIDER: Record<ImageProviderKind, readonly ImageModelOption[]> = {
  procedural: [],
  gemini: [
    { id: 'gemini-nano-banana-2.1', label: 'gemini-nano-banana-2.1 · Nano Banana 2.1 (推荐)' },
    { id: 'imagen-4.0-generate-001', label: 'imagen-4.0-generate-001 · Imagen 4' },
  ],
  dashscope: [
    { id: 'qwen-image-3.0-pro', label: 'qwen-image-3.0-pro · 通义千问图像 3.0 Pro (推荐)' },
    { id: 'qwen-image-3.0', label: 'qwen-image-3.0 · 通义千问图像 3.0' },
    { id: 'wan2.7-image-pro', label: 'wan2.7-image-pro · 通义万相 2.7 Pro' },
    { id: 'wan2.7-image', label: 'wan2.7-image · 通义万相 2.7' },
    { id: 'wanx2.1-t2i-turbo', label: 'wanx2.1-t2i-turbo · 万相 2.1 极速经典版' },
  ],
  'openai-compat': [
    { id: 'doubao-seedream-5-5-261028', label: 'doubao-seedream-5-5-261028 · 火山方舟 Seedream 5.5' },
    { id: 'gpt-image-2.6-sunburst', label: 'gpt-image-2.6-sunburst · OpenAI GPT-Image 2.6 Sunburst' },
    { id: 'gpt-image-2.6-flare', label: 'gpt-image-2.6-flare · OpenAI GPT-Image 2.6 Flare' },
    { id: 'dall-e-3', label: 'dall-e-3 · DALL-E 3 经典版' },
  ],
};

export const LLM_PRESETS: LlmPreset[] = MODEL_PROVIDERS.map((p) => ({
  id: p.id,
  label: p.label,
  baseUrl: p.baseUrl,
  model: p.defaultModel,
  visionModel: p.defaultVisionModel,
  imageProvider: p.imageProvider,
  imageBaseUrl: p.imageBaseUrl,
  imageModel: p.imageModel,
  assetProvider: p.assetProvider,
  assetBaseUrl: p.assetBaseUrl,
  assetModel: p.assetModel,
  hint: p.hint,
}));

const CATALOG_MODEL_MAP = new Map<string, { provider: ModelProviderSpec; model: ProviderModelOption }>(
  MODEL_PROVIDERS.flatMap((provider) =>
    provider.models.map((model) => [model.id.toLowerCase(), { provider, model }] as const),
  ),
);

function normalizeEndpointUrl(url?: string | null): string {
  return (url || '').trim().replace(/\/+$/, '').toLowerCase();
}

function getUrlHost(url?: string | null): string {
  try {
    return new URL((url || '').trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function stripModelOrgPrefix(model?: string | null): string {
  const clean = (model || '').trim();
  const slashIdx = clean.lastIndexOf('/');
  return slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
}

export function detectProviderIdFromBaseUrl(baseUrl?: string | null): ModelProviderId {
  const normalized = normalizeEndpointUrl(baseUrl);
  if (!normalized) return 'custom';
  for (const provider of MODEL_PROVIDERS) {
    const candidates = provider.matchBaseUrls ?? [provider.baseUrl];
    if (candidates.some((u) => normalizeEndpointUrl(u) === normalized)) return provider.id;
  }
  return 'custom';
}

export function getProviderById(id?: string | null): ModelProviderSpec | undefined {
  return MODEL_PROVIDERS.find((p) => p.id === id);
}

const NON_REASONING_HINT = '当前模型为非推理模型，不支持思考深度调节，请求时将自动省略思考参数。';

function buildThinkingHint(providerId: ModelProviderId, levels: readonly ThinkingLevel[], xhighLabel?: string): string {
  if (!levels.some((l) => l !== 'off')) return NON_REASONING_HINT;
  if (providerId === 'deepseek') {
    return 'DeepSeek V4 官方支持 关闭 / 低 / 高 / 极高(Max) 四档（不含中档）；「自动」按任务智能分配。';
  }
  if (providerId === 'gemini') {
    if (levels.includes('xhigh')) {
      return `Gemini 4 支持 低 / 中 / 高 / ${xhighLabel || '超高(Extra)'} 思考深度（不支持彻底关闭）；「自动」按复杂度智能分配。`;
    }
    return levels.includes('off')
      ? 'Gemini Flash 支持 关闭 / 低 / 中 / 高 思考深度；「自动」按复杂度智能分配。'
      : '当前 Gemini 模型支持 低 / 中 / 高 思考深度（不含超高与关闭）；「自动」按复杂度智能分配。';
  }
  if (providerId === 'qwen') return '百炼 Qwen 推理模型支持 关闭 / 低 / 中 / 高 思考预算调节；「自动」按任务智能分配。';
  if (providerId === 'doubao') return '火山方舟豆包支持 关闭 / 低 / 中 / 高 分档深度思考；「自动」按任务智能分配。';
  if (providerId === 'openai') {
    if (levels.includes('xhigh')) return 'GPT-6.2 支持 低 / 中 / 高 / 超高 思考深度（不可彻底关闭）；「自动」按任务智能分配。';
    return levels.includes('off')
      ? '当前 OpenAI 模型支持 关闭 / 低 / 中 / 高 思考深度；「自动」按任务智能分配。'
      : '当前 OpenAI 推理模型支持 低 / 中 / 高 思考深度（不可彻底关闭）；「自动」按任务智能分配。';
  }
  if (providerId === 'claude') {
    return levels.includes('xhigh')
      ? 'Claude 5.5 支持 低 / 中 / 高 / 超高 思考深度；「自动」按任务智能分配。'
      : '当前 Claude 模型支持 关闭 / 低 / 中 / 高 思考深度；「自动」按任务智能分配。';
  }
  return '自定义模型开放全档位思考调节；若接口不支持该参数将自动平滑降级。';
}

const FAMILY_THINKING_RULES: ReadonlyArray<{
  re: RegExp;
  providerId: ModelProviderId;
  levels: readonly ThinkingLevel[];
  xhighLabel?: string;
  hint?: string;
}> = [
  {
    re: /^(?:gpt-4o(?:$|[-.])|gpt-4\.1(?:$|[-.])|gpt-4(?:-turbo)?$|gpt-3\.5|doubao-1-5-|qwen-vl-max|qwen2\.5|claude-3-(?:haiku|sonnet|opus)|claude-3-5-)/i,
    providerId: 'custom',
    levels: NON_REASONING_LEVELS,
    hint: NON_REASONING_HINT,
  },
  { re: /^deepseek-(?:v4|flash)/i, providerId: 'deepseek', levels: DEEPSEEK_V4_LEVELS, xhighLabel: '极高(Max)' },
  { re: /^deepseek-(?:reasoner|r1)/i, providerId: 'deepseek', levels: STD_LOW_HIGH, hint: 'DeepSeek 推理模型默认开启深度思考；「自动」按任务智能分配。' },
  { re: /^deepseek-chat/i, providerId: 'deepseek', levels: ['auto', 'off', 'low', 'high'], hint: 'DeepSeek Chat 支持开关思考模式；建议切换至 deepseek-flash 获得原生看图与 4 档思考控制。' },
  { re: /^gemini-4-(?:neon|hydrogen)/i, providerId: 'gemini', levels: STD_LOW_XHIGH, xhighLabel: '超高(Extra)' },
  { re: /^gemini-4-/i, providerId: 'gemini', levels: STD_LOW_HIGH },
  { re: /^gemini-/i, providerId: 'gemini', levels: STD_OFF_HIGH },
  { re: /^gpt-6\.2/i, providerId: 'openai', levels: STD_LOW_XHIGH, xhighLabel: '超高' },
  { re: /^gpt-6\.1/i, providerId: 'openai', levels: STD_OFF_HIGH },
  { re: /^(?:gpt-5|o[134](?:\b|-))/i, providerId: 'openai', levels: STD_LOW_HIGH },
  { re: /^(?:ep-|doubao-seed-|doubao-(?:1[-.]6|2))/i, providerId: 'doubao', levels: STD_OFF_HIGH },
  { re: /^(?:qwen3|qwen4|qwq)/i, providerId: 'qwen', levels: STD_OFF_HIGH },
  { re: /^claude-(?:sonnet-5|opus-5|5)/i, providerId: 'claude', levels: STD_LOW_XHIGH, xhighLabel: '超高' },
  { re: /^claude-(?:3-7|4|sonnet-4|opus-4|haiku-5)/i, providerId: 'claude', levels: STD_OFF_HIGH },
];

function makeThinkingSpec(
  providerId: ModelProviderId,
  levels: readonly ThinkingLevel[],
  xhighLabel?: string,
  hint?: string,
): ModelThinkingSpec {
  const supportsThinking = levels.some((l) => l !== 'off');
  return {
    supportsThinking,
    levels,
    ...(xhighLabel ? { xhighLabel } : {}),
    hint: hint ?? buildThinkingHint(providerId, levels, xhighLabel),
  };
}

export function getModelThinkingSpec(baseUrl?: string | null, model?: string | null): ModelThinkingSpec {
  const bare = stripModelOrgPrefix(model).toLowerCase();
  const exact = bare ? CATALOG_MODEL_MAP.get(bare) : undefined;
  if (exact) {
    return makeThinkingSpec(exact.provider.id, exact.model.thinkingLevels, exact.model.xhighLabel);
  }
  if (bare) {
    for (const rule of FAMILY_THINKING_RULES) {
      if (rule.re.test(bare)) {
        return makeThinkingSpec(rule.providerId, rule.levels, rule.xhighLabel, rule.hint);
      }
    }
  }
  const providerId = detectProviderIdFromBaseUrl(baseUrl);
  if (providerId === 'doubao' || providerId === 'qwen') {
    return makeThinkingSpec(providerId, STD_OFF_HIGH);
  }
  return makeThinkingSpec('custom', THINKING_LEVELS, '超高');
}

export function clampThinkingLevelForModel(
  baseUrl?: string | null,
  model?: string | null,
  level?: ThinkingLevel | string | null,
): ThinkingLevel {
  const spec = getModelThinkingSpec(baseUrl, model);
  if (!spec.supportsThinking) return 'off';
  const normalized = normalizeThinkingLevel(level);
  if (spec.levels.includes(normalized)) return normalized;
  if (normalized === 'medium' && spec.levels.includes('high')) return 'high';
  if (normalized === 'xhigh' && spec.levels.includes('high')) return 'high';
  if (normalized === 'off' && spec.levels.includes('low')) return 'low';
  return spec.levels.includes('auto') ? 'auto' : (spec.levels[0] ?? 'auto');
}

const KNOWN_PURE_TEXT_MODEL_RE =
  /(?:^|\/)(?:deepseek-(?:chat|reasoner|coder|r1|v2|v3|v4-pro)|qwen(?:2\.5|3(?:\.\d+)?|4)?-(?:plus|max|turbo|flash|long|coder)(?![\w.-]*(?:vl|omni))|doubao-(?!seed)[\w.-]*(?:pro|lite)(?![\w.-]*(?:vision|vl))|text-embedding|bge-|gpt-3\.5|o1-mini)/i;

const KNOWN_MULTIMODAL_LLM_RE =
  /(?:^|\/)(?:deepseek-(?:v4(?:\.1)?-)?flash|gemini[-_]|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|gpt-6|o3|o4-mini|claude-(?:3|4|5|sonnet|opus|haiku)|qwen[\w.-]*(?:vl|omni)|qvq|doubao-seed-(?:1[-.]6|2|code)|doubao[\w.-]*(?:vision|vl)|glm-4v|glm-4\.5v|internvl|step-1v|kimi-vl|pixtral|llava|minicpm-v)/i;

const PERMANENT_VISION_ERROR_RE =
  /\b(?:400|401|403|404)\b|unknown\s+variant\s+[`"']?image_url|does\s+not\s+support\s+(?:vision|image)|invalid.*api.*key|unauthorized|forbidden|model.*not\s+found|not\s+a\s+multimodal/i;

/**
 * Returns true when a vision error indicates a permanent client / auth / model-capability failure
 * (where firing further vision requests on the same endpoint/model is guaranteed to fail).
 */
export function isPermanentVisionApiError(errMsg?: string | null): boolean {
  return Boolean(errMsg && PERMANENT_VISION_ERROR_RE.test(errMsg));
}

/**
 * Determines whether the provided AI config genuinely supports multimodal vision requests.
 * Prevents pure-text presets (e.g. DeepSeek `deepseek-chat` / `deepseek-v4-pro`, pure-text Doubao/Qwen)
 * from falsely masquerading as Vision-capable and triggering 400 error storms + silent fallback.
 */
export function hasUsableVisionConfig(cfg?: Partial<AiProviderConfig> | null): boolean {
  if (!cfg) return false;
  const visionKey = (cfg.visionApiKey || '').trim();
  const llmKey = (cfg.llmApiKey || '').trim();
  const effectiveKey = visionKey || llmKey;
  if (!effectiveKey) return false;

  const visionModel = (cfg.visionModel || '').trim();
  if (visionModel) {
    if (KNOWN_MULTIMODAL_LLM_RE.test(visionModel)) return true;
    return !KNOWN_PURE_TEXT_MODEL_RE.test(visionModel);
  }

  // visionModel is omitted: only accept implicit llmModel fallback when it is natively multimodal
  const llmModel = (cfg.llmModel || '').trim();
  if (!llmModel) return false;
  return KNOWN_MULTIMODAL_LLM_RE.test(llmModel);
}

export const SERVER_KEY_PROTECTED_MESSAGE =
  '该 API Key 受服务器保护，仅限管理员账号使用。请填写您自己的 API Key。';

export class ProtectedServerKeyError extends Error {
  readonly code = 'SERVER_KEY_PROTECTED' as const;
  readonly status = 403 as const;

  constructor(message = SERVER_KEY_PROTECTED_MESSAGE) {
    super(message);
    this.name = 'ProtectedServerKeyError';
  }
}

export function isProtectedServerKeyError(err: unknown): err is ProtectedServerKeyError {
  if (err instanceof ProtectedServerKeyError) return true;
  return Boolean(
    err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: unknown }).code === 'SERVER_KEY_PROTECTED',
  );
}

function normalizeApiKeyForMatch(raw?: string | null): string {
  return (raw || '').trim().replace(/^Bearer\s+/i, '').trim();
}

function constantTimeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function getProtectedServerApiKeys(): string[] {
  const candidates: string[] = [
    process.env.AI_LLM_API_KEY || '',
    process.env.AI_VISION_API_KEY || '',
    process.env.AI_IMAGE_API_KEY || '',
    process.env.GEMINI_API_KEY || '',
    process.env.AI_ASSET_API_KEY || '',
    ...(process.env.AUTH_PROTECTED_KEYS || '').split(/[\s,;]+/),
  ];
  const unique = new Set<string>();
  for (const raw of candidates) {
    const clean = normalizeApiKeyForMatch(raw);
    if (clean) unique.add(clean);
  }
  return Array.from(unique);
}

export function assertClientKeysNotServerProtected(
  clientConfig?: Partial<AiProviderConfig> | null,
): void {
  if (!clientConfig) return;
  const protectedKeys = getProtectedServerApiKeys();
  if (protectedKeys.length === 0) return;
  const submitted = [
    clientConfig.llmApiKey,
    clientConfig.visionApiKey,
    clientConfig.imageApiKey,
    clientConfig.assetApiKey,
  ];
  for (const raw of submitted) {
    const clean = normalizeApiKeyForMatch(raw);
    if (!clean) continue;
    for (const secretKey of protectedKeys) {
      if (constantTimeStringEqual(clean, secretKey)) {
        throw new ProtectedServerKeyError();
      }
    }
  }
}

export function resolveAiConfig(
  clientConfig?: Partial<AiProviderConfig> | null,
  opts?: { allowEnvKeys?: boolean },
): AiProviderConfig {
  const allowEnvKeys = opts?.allowEnvKeys !== false;
  if (!allowEnvKeys) {
    assertClientKeysNotServerProtected(clientConfig);
  }
  const pick = (clientVal?: string, envVal?: string, fallback = '') =>
    (clientVal && clientVal.trim()) || (envVal && envVal.trim()) || fallback;
  const pickKey = (clientVal?: string, envVal?: string, fallback = '') =>
    pick(clientVal, allowEnvKeys ? envVal : undefined, fallback);

  const llmBaseUrl = pick(
    clientConfig?.llmBaseUrl,
    process.env.AI_LLM_BASE_URL,
    'https://api.deepseek.com/v1',
  );
  const llmApiKey = pickKey(clientConfig?.llmApiKey, process.env.AI_LLM_API_KEY, '');
  const llmModel = pick(clientConfig?.llmModel, process.env.AI_LLM_MODEL, 'deepseek-flash');
  const llmThinkingLevel = normalizeThinkingLevel(
    pick(clientConfig?.llmThinkingLevel, process.env.AI_LLM_THINKING_LEVEL, 'auto'),
  );

  const visionBaseUrl = pick(
    clientConfig?.visionBaseUrl,
    process.env.AI_VISION_BASE_URL,
    llmBaseUrl,
  );
  const visionApiKey = pickKey(
    clientConfig?.visionApiKey,
    process.env.AI_VISION_API_KEY,
    llmApiKey,
  );
  const visionModel = pick(
    clientConfig?.visionModel,
    process.env.AI_VISION_MODEL,
    '',
  );
  const visionThinkingLevel = normalizeThinkingLevel(
    pick(clientConfig?.visionThinkingLevel, process.env.AI_VISION_THINKING_LEVEL, 'auto'),
  );

  const enableVisionQa =
    typeof clientConfig?.enableVisionQa === 'boolean'
      ? clientConfig.enableVisionQa
      : process.env.AI_ENABLE_VISION_QA !== 'false';

  const rawProvider = pick(
    clientConfig?.imageProvider,
    process.env.AI_IMAGE_PROVIDER,
    'procedural',
  ) as ImageProviderKind;
  const imageBaseUrl = pick(clientConfig?.imageBaseUrl, process.env.AI_IMAGE_BASE_URL, '');

  const llmHost = getUrlHost(llmBaseUrl);
  const imageHost = getUrlHost(imageBaseUrl);
  const envImageKey =
    process.env.AI_IMAGE_API_KEY || (rawProvider === 'gemini' ? process.env.GEMINI_API_KEY : '');
  const rawImageApiKey = pickKey(clientConfig?.imageApiKey, envImageKey, '');
  let imageApiKey = rawImageApiKey;
  if (!imageApiKey) {
    if (rawProvider === 'gemini' && llmBaseUrl.includes('generativelanguage.googleapis.com')) {
      imageApiKey = llmApiKey;
    } else if (rawProvider === 'dashscope' && llmBaseUrl.includes('dashscope.aliyuncs.com')) {
      imageApiKey = llmApiKey;
    } else if (rawProvider === 'openai-compat' && llmHost && imageHost && llmHost === imageHost) {
      imageApiKey = llmApiKey;
    }
  }

  const assetProvider = pick(
    clientConfig?.assetProvider,
    process.env.AI_ASSET_PROVIDER,
    'auto',
  ) as AssetProviderKind;
  const assetBaseUrl = pick(clientConfig?.assetBaseUrl, process.env.AI_ASSET_BASE_URL, '');
  const assetModel = pick(clientConfig?.assetModel, process.env.AI_ASSET_MODEL, '');
  const assetHost = getUrlHost(assetBaseUrl);
  let assetApiKey = pickKey(clientConfig?.assetApiKey, process.env.AI_ASSET_API_KEY, '');
  if (!assetApiKey) {
    if (assetProvider === 'openai-image' && llmBaseUrl.includes('api.openai.com')) {
      assetApiKey = llmApiKey;
    } else if (assetProvider === 'seedream' && llmBaseUrl.includes('volces.com')) {
      assetApiKey = llmApiKey;
    } else if (assetProvider === 'gemini' && llmBaseUrl.includes('generativelanguage.googleapis.com')) {
      assetApiKey = llmApiKey;
    } else if (llmHost && assetHost && llmHost === assetHost) {
      assetApiKey = llmApiKey;
    } else if (imageHost && assetHost && imageHost === assetHost && imageApiKey) {
      assetApiKey = imageApiKey;
    }
  }

  const enableVisualDiffQa =
    typeof clientConfig?.enableVisualDiffQa === 'boolean'
      ? clientConfig.enableVisualDiffQa
      : typeof process.env.AI_ENABLE_VISUAL_DIFF_QA === 'string'
        ? process.env.AI_ENABLE_VISUAL_DIFF_QA === 'true'
        : enableVisionQa;

  const enableWebSearch =
    typeof clientConfig?.enableWebSearch === 'boolean'
      ? clientConfig.enableWebSearch
      : process.env.AI_ENABLE_WEB_SEARCH === 'true';

  return {
    llmBaseUrl,
    llmApiKey,
    llmModel,
    llmThinkingLevel,
    visionBaseUrl,
    visionApiKey,
    visionModel,
    visionThinkingLevel,
    enableVisionQa,
    imageProvider: rawProvider,
    imageBaseUrl,
    imageApiKey,
    imageModel: pick(clientConfig?.imageModel, process.env.AI_IMAGE_MODEL, ''),
    assetProvider,
    assetBaseUrl,
    assetApiKey,
    assetModel,
    enableVisualDiffQa,
    enableWebSearch,
  };
}
