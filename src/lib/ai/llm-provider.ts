import {
  clampThinkingLevelForModel,
  getModelThinkingSpec,
  normalizeThinkingLevel,
  stripModelOrgPrefix,
  type AiProviderConfig,
} from '@/lib/ai/config';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content:
    | string
    | Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string } }
      >;
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

function findBalancedJsonEnd(text: string, start: number): number {
  const first = text[start];
  if (first !== '{' && first !== '[') return -1;

  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '}' || ch === ']') {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) {
        return -1;
      }
      stack.pop();
      if (stack.length === 0) {
        return i;
      }
    }
  }

  return -1;
}

export function extractJsonFromText<T = unknown>(raw: string): T {
  // Strip chain-of-thought tags (<think>...</think> / <thinking>...</thinking>) before JSON extraction
  // so braces inside reasoning traces never corrupt outermost JSON parsing.
  const withoutThink = raw
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi, '')
    .trim();
  const trimmed = withoutThink || raw.trim();

  // Strip markdown code fences if present
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  try {
    return JSON.parse(candidate) as T;
  } catch {
    // Extract the first complete top-level JSON object or array using string/escape-aware
    // bracket matching so trailing commentary or concatenated JSON objects never break parsing.
    const firstBrace = candidate.indexOf('{');
    const firstBracket = candidate.indexOf('[');
    let start = -1;

    if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
      start = firstBrace;
    } else if (firstBracket !== -1) {
      start = firstBracket;
    }

    if (start !== -1) {
      const end = findBalancedJsonEnd(candidate, start);
      if (end > start) {
        const sliced = candidate.slice(start, end + 1);
        try {
          return JSON.parse(sliced) as T;
        } catch {
          return JSON.parse(sliced.replace(/,\s*([}\]])/g, '$1')) as T;
        }
      }
    }

    throw new Error('模型返回内容无法解析为合法 JSON');
  }
}

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export interface ChatCompletionOptions {
  useVision?: boolean;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
  reasoningEffort?: ReasoningEffort;
  /** Lock the task's own reasoningEffort (ignoring user thinking override, e.g. for fast healthchecks). */
  forceTaskThinking?: boolean;
}

export type ThinkingVendor =
  | 'gemini'
  | 'openai-reasoning'
  | 'volcengine'
  | 'dashscope'
  | 'deepseek'
  | 'claude'
  | 'openai-compat';

export interface ResolvedThinkingPayload {
  vendor: ThinkingVendor;
  params: Record<string, unknown>;
  useMaxCompletionTokens: boolean;
  omitTemperature: boolean;
  usesThinkingHeadroom: boolean;
  allowOmitTemperatureFallback: boolean;
}

function emptyThinkingPayload(vendor: ThinkingVendor): ResolvedThinkingPayload {
  return {
    vendor,
    params: {},
    useMaxCompletionTokens: false,
    omitTemperature: false,
    usesThinkingHeadroom: false,
    allowOmitTemperatureFallback: false,
  };
}

function detectThinkingVendor(cleanUrl: string, bareModel: string): ThinkingVendor {
  if (cleanUrl.includes('generativelanguage.googleapis.com') || /^gemini-/i.test(bareModel)) {
    return 'gemini';
  }
  if (/^(?:o[134](?:\b|-)|gpt-[56])/i.test(bareModel)) {
    return 'openai-reasoning';
  }
  if (cleanUrl.includes('volces.com') || /^doubao-/i.test(bareModel)) {
    return 'volcengine';
  }
  if (cleanUrl.includes('dashscope.aliyuncs.com') || /^(?:qwen3|qwen4|qwq)/i.test(bareModel)) {
    return 'dashscope';
  }
  if (cleanUrl.includes('api.deepseek.com') || /^deepseek-/i.test(bareModel)) {
    return 'deepseek';
  }
  if (/^claude-/i.test(bareModel) || cleanUrl.includes('api.anthropic.com')) {
    return 'claude';
  }
  return 'openai-compat';
}

export function resolveEffectiveThinkingLevel(
  config: AiProviderConfig,
  options?: Pick<ChatCompletionOptions, 'useVision' | 'reasoningEffort' | 'forceTaskThinking'>,
): ReasoningEffort {
  const useVision = Boolean(options?.useVision);
  const baseUrl = useVision ? config.visionBaseUrl || config.llmBaseUrl : config.llmBaseUrl;
  const model = useVision ? config.visionModel || config.llmModel : config.llmModel;
  const spec = getModelThinkingSpec(baseUrl, model);
  if (!spec.supportsThinking) return 'none';

  const userLevel = normalizeThinkingLevel(
    useVision ? config.visionThinkingLevel : config.llmThinkingLevel,
  );
  if (!options?.forceTaskThinking && userLevel !== 'auto') {
    const clamped = clampThinkingLevelForModel(baseUrl, model, userLevel);
    return clamped === 'off' ? 'none' : clamped === 'auto' ? (options?.reasoningEffort ?? 'low') : clamped;
  }
  return options?.reasoningEffort ?? 'low';
}

export function resolveThinkingPayload(
  baseUrl: string,
  model: string,
  effectiveEffort: ReasoningEffort,
  isExplicitUserOverride: boolean,
): ResolvedThinkingPayload {
  const cleanUrl = (baseUrl || '').toLowerCase();
  const bareModel = stripModelOrgPrefix(model).toLowerCase();
  const vendor = detectThinkingVendor(cleanUrl, bareModel);
  const modelSpec = getModelThinkingSpec(baseUrl, model);

  if (!modelSpec.supportsThinking) {
    return emptyThinkingPayload(vendor);
  }

  // 1. Google Gemini (native OpenAI-compat endpoint or gemini-* model on any relay)
  if (vendor === 'gemini') {
    const supportsXhigh = /^gemini-4-(?:neon|hydrogen)/i.test(bareModel);
    const isGemini4 = /^gemini-4-/i.test(bareModel);
    let effort: ReasoningEffort = effectiveEffort;
    if (effort === 'xhigh' && !supportsXhigh) effort = 'high';
    if (effort === 'none' && isGemini4) effort = 'minimal';
    return {
      vendor: 'gemini',
      params: { reasoning_effort: effort },
      useMaxCompletionTokens: false,
      omitTemperature: false,
      usesThinkingHeadroom: effort !== 'none',
      allowOmitTemperatureFallback: false,
    };
  }

  // 2. OpenAI Reasoning models (o1, o3, o4, gpt-5, gpt-6 families)
  if (vendor === 'openai-reasoning') {
    const isGpt62 = /^gpt-6\.2/i.test(bareModel);
    const isGpt61 = /^gpt-6\.1/i.test(bareModel);
    let clamped: ReasoningEffort = effectiveEffort;
    if (isGpt62) {
      if (clamped === 'none' || clamped === 'minimal') clamped = 'low';
    } else if (isGpt61) {
      if (clamped === 'xhigh') clamped = 'high';
      if (clamped === 'minimal') clamped = 'low';
    } else {
      if (clamped === 'xhigh') clamped = 'high';
      if (clamped === 'none' || clamped === 'minimal') clamped = 'low';
    }
    return {
      vendor: 'openai-reasoning',
      params: { reasoning_effort: clamped },
      useMaxCompletionTokens: true,
      omitTemperature: clamped !== 'none',
      usesThinkingHeadroom: clamped !== 'none',
      allowOmitTemperatureFallback: true,
    };
  }

  // 3. ByteDance Volcengine Ark / Doubao
  if (vendor === 'volcengine') {
    const isKnownThinkingModel = /^(?:doubao-seed-(?:2|1[-.]6|code)|doubao-(?:1[-.]6|2[-.]0)|ep-)|thinking/i.test(
      bareModel,
    );
    if (isExplicitUserOverride || effectiveEffort !== 'low' || isKnownThinkingModel) {
      const clamped: ReasoningEffort = effectiveEffort === 'xhigh' ? 'high' : effectiveEffort;
      const params: Record<string, unknown> =
        clamped === 'none'
          ? { thinking: { type: 'disabled' } }
          : { thinking: { type: 'enabled' }, reasoning_effort: clamped };
      return {
        vendor: 'volcengine',
        params,
        useMaxCompletionTokens: false,
        omitTemperature: false,
        usesThinkingHeadroom: clamped !== 'none',
        allowOmitTemperatureFallback: false,
      };
    }
    return emptyThinkingPayload('volcengine');
  }

  // 4. Alibaba DashScope / Qwen (Qwen3, Qwen4, QwQ)
  if (vendor === 'dashscope') {
    const isKnownQwenThinking = /^(?:qwen3|qwen4|qwq)/i.test(bareModel);
    if (isExplicitUserOverride || isKnownQwenThinking) {
      const budgetByEffort: Record<Exclude<ReasoningEffort, 'none'>, number> = {
        minimal: 512,
        low: 1024,
        medium: 4096,
        high: 12288,
        xhigh: 16384,
      };
      const params: Record<string, unknown> =
        effectiveEffort === 'none'
          ? { enable_thinking: false }
          : { enable_thinking: true, thinking_budget: budgetByEffort[effectiveEffort] };
      return {
        vendor: 'dashscope',
        params,
        useMaxCompletionTokens: false,
        omitTemperature: false,
        usesThinkingHeadroom: effectiveEffort !== 'none',
        allowOmitTemperatureFallback: false,
      };
    }
    return emptyThinkingPayload('dashscope');
  }

  // 5. DeepSeek (V4/Flash official 4-level enum: none|low|high|max; legacy reasoner & chat preserved)
  if (vendor === 'deepseek') {
    if (/^deepseek-(?:v4(?:\.1)?-|v4$|flash)/i.test(bareModel)) {
      if (effectiveEffort === 'none') {
        return {
          vendor: 'deepseek',
          params: { thinking: { type: 'disabled' } },
          useMaxCompletionTokens: false,
          omitTemperature: false,
          usesThinkingHeadroom: false,
          allowOmitTemperatureFallback: false,
        };
      }
      const dsEffort =
        effectiveEffort === 'xhigh'
          ? 'max'
          : effectiveEffort === 'low' || effectiveEffort === 'minimal'
            ? 'low'
            : 'high';
      return {
        vendor: 'deepseek',
        params: { thinking: { type: 'enabled' }, reasoning_effort: dsEffort },
        useMaxCompletionTokens: false,
        omitTemperature: true,
        usesThinkingHeadroom: true,
        allowOmitTemperatureFallback: true,
      };
    }
    if (/^deepseek-(?:reasoner|r1)/i.test(bareModel)) {
      return {
        vendor: 'deepseek',
        params: {},
        useMaxCompletionTokens: false,
        omitTemperature: false,
        usesThinkingHeadroom: true,
        allowOmitTemperatureFallback: true,
      };
    }
    if (isExplicitUserOverride) {
      return {
        vendor: 'deepseek',
        params: { thinking: { type: effectiveEffort === 'none' ? 'disabled' : 'enabled' } },
        useMaxCompletionTokens: false,
        omitTemperature: false,
        usesThinkingHeadroom: effectiveEffort !== 'none',
        allowOmitTemperatureFallback: effectiveEffort !== 'none',
      };
    }
    return emptyThinkingPayload('deepseek');
  }

  // 6. Anthropic Claude & Universal OpenAI-Compat Relays
  const isClaudeThinking = /^claude-(?:3-7|4|5|sonnet-[45]|opus-[45]|haiku-5)/i.test(bareModel);
  if (isExplicitUserOverride || isClaudeThinking) {
    let clamped: ReasoningEffort = effectiveEffort;
    if (isClaudeThinking) {
      const supportsXhigh = /^claude-(?:sonnet-5|opus-5|5)/i.test(bareModel);
      const supportsOff = /^claude-(?:haiku-5|3-7|4|sonnet-4|opus-4)/i.test(bareModel);
      if (clamped === 'xhigh' && !supportsXhigh) clamped = 'high';
      if (clamped === 'none' && !supportsOff) clamped = 'low';
      if (clamped === 'minimal') clamped = 'low';
    }
    return {
      vendor: isClaudeThinking ? 'claude' : 'openai-compat',
      params: { reasoning_effort: clamped },
      useMaxCompletionTokens: false,
      omitTemperature: false,
      usesThinkingHeadroom: clamped !== 'none',
      allowOmitTemperatureFallback: false,
    };
  }

  return emptyThinkingPayload('openai-compat');
}

function extractChoiceText(
  content: string | Array<{ type?: string; text?: string }> | null | undefined,
): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('\n');
  }
  return '';
}

const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const TRANSIENT_ERROR_PATTERN = /\((?:429|502|503|504)\)|高峰拥堵|频率\/配额限制/;
const THINKING_HEADROOM_BY_EFFORT: Record<ReasoningEffort, number> = {
  none: 0,
  minimal: 512,
  low: 4096,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
};
export const GEMINI_MAX_EFFECTIVE_TOKENS = 24576;
export const UNIVERSAL_HIGH_THINKING_MAX_TOKENS = 32768;
export const UNIVERSAL_XHIGH_THINKING_MAX_TOKENS = 40960;

export function resolveEffectiveMaxTokens(
  requestedMax: number,
  isGeminiEndpoint: boolean,
  reasoningEffort?: ChatCompletionOptions['reasoningEffort'],
): number {
  if (!isGeminiEndpoint) return requestedMax;
  const effort = reasoningEffort ?? 'low';
  const headroom = THINKING_HEADROOM_BY_EFFORT[effort] ?? 4096;
  return Math.min(GEMINI_MAX_EFFECTIVE_TOKENS, requestedMax + headroom);
}

export function resolveEffectiveTimeoutMs(
  baseTimeoutMs: number,
  effectiveEffort: ReasoningEffort,
  options?: Pick<ChatCompletionOptions, 'useVision' | 'forceTaskThinking'>,
): number {
  if (options?.forceTaskThinking) return baseTimeoutMs;
  if (effectiveEffort === 'xhigh') {
    return Math.max(baseTimeoutMs, options?.useVision ? 240000 : 180000);
  }
  if (effectiveEffort === 'high') {
    return Math.max(baseTimeoutMs, options?.useVision ? 220000 : 165000);
  }
  if (effectiveEffort === 'medium') {
    return Math.max(baseTimeoutMs, 105000);
  }
  return baseTimeoutMs;
}

export function resolveUniversalEffectiveMaxTokens(
  requestedMax: number,
  usesThinkingHeadroom: boolean,
  reasoningEffort?: ChatCompletionOptions['reasoningEffort'],
): number {
  if (!usesThinkingHeadroom) return requestedMax;
  const effort = reasoningEffort ?? 'low';
  const headroom = THINKING_HEADROOM_BY_EFFORT[effort] ?? 4096;
  const cap =
    effort === 'xhigh'
      ? UNIVERSAL_XHIGH_THINKING_MAX_TOKENS
      : effort === 'high'
        ? UNIVERSAL_HIGH_THINKING_MAX_TOKENS
        : GEMINI_MAX_EFFECTIVE_TOKENS;
  return Math.min(cap, requestedMax + headroom);
}

const TRANSIENT_NETWORK_ERROR_RE =
  /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|socket hang up|EPIPE|other side closed|\bterminated\b/i;

export function isTransientNetworkError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'string') {
    return TRANSIENT_NETWORK_ERROR_RE.test(err);
  }
  if (typeof err !== 'object') return false;
  const e = err as { name?: string; message?: string; code?: string; cause?: unknown };
  // Never retry explicit caller AbortError or full-request AbortSignal.timeout TimeoutError
  if (e.name === 'AbortError' || e.name === 'TimeoutError') {
    return false;
  }
  const cause =
    e.cause && typeof e.cause === 'object'
      ? (e.cause as { name?: string; message?: string; code?: string; cause?: unknown })
      : undefined;
  const nestedCause =
    cause?.cause && typeof cause.cause === 'object'
      ? (cause.cause as { name?: string; message?: string; code?: string })
      : undefined;
  if (
    cause?.name === 'AbortError' ||
    cause?.name === 'TimeoutError' ||
    nestedCause?.name === 'AbortError' ||
    nestedCause?.name === 'TimeoutError'
  ) {
    return false;
  }
  const combined = [
    e.code,
    e.message,
    cause?.code,
    cause?.message,
    nestedCause?.code,
    nestedCause?.message,
  ]
    .filter((s): s is string => typeof s === 'string' && s.length > 0)
    .join(' ');
  return TRANSIENT_NETWORK_ERROR_RE.test(combined);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientUpstreamStatus(status: number, bodyPreview = ''): boolean {
  if (TRANSIENT_HTTP_STATUSES.has(status)) return true;
  return status === 500 && /UNAVAILABLE|high demand|overloaded|temporarily/i.test(bodyPreview);
}

function parseRetryAfterMs(res: Response, fallbackMs: number): number {
  const raw = res.headers.get('retry-after');
  if (!raw) return fallbackMs;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(6000, Math.round(sec * 1000));
  }
  return fallbackMs;
}

function formatUpstreamErrorMessage(status: number, rawBody: string, model: string): string {
  if (status === 503 || /UNAVAILABLE|high demand|overloaded/i.test(rawBody)) {
    return `模型 ${model} 当前高峰拥堵 (503)，已自动重试仍繁忙，请稍候几秒再试或在「模型设置」切换为 Flash 模型。`;
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|rate limit/i.test(rawBody)) {
    return `模型 ${model} 触发频率/配额限制 (429)，已自动重试仍受限，请稍后再试或切换模型。`;
  }
  return `模型接口报错 (${status}): ${rawBody.slice(0, 260)}`;
}

export async function callChatCompletion(
  messages: ChatMessage[],
  config: AiProviderConfig,
  options?: ChatCompletionOptions,
): Promise<string> {
  const useVision = Boolean(options?.useVision);
  const baseUrl = normalizeBaseUrl(
    useVision ? config.visionBaseUrl || config.llmBaseUrl : config.llmBaseUrl,
  );
  const apiKey = useVision
    ? config.visionApiKey || config.llmApiKey
    : config.llmApiKey;
  const model = useVision
    ? config.visionModel || config.llmModel
    : config.llmModel;

  if (!apiKey) {
    throw new Error(
      useVision
        ? '未配置视觉模型 API Key，请先在右上角「模型设置」中填写'
        : '未配置大模型 API Key，请先在右上角「模型设置」中填写（或点击首页「体验免 Key 示例」）',
    );
  }
  if (!model) {
    throw new Error('未配置模型名称，请在设置中确认 Model 参数');
  }

  const isGeminiEndpoint =
    baseUrl.includes('generativelanguage.googleapis.com') || /(?:^|\/)gemini-/i.test(model);
  const userThinkingLevel = normalizeThinkingLevel(
    useVision ? config.visionThinkingLevel : config.llmThinkingLevel,
  );
  const isExplicitUserOverride = !options?.forceTaskThinking && userThinkingLevel !== 'auto';
  const effectiveEffort = resolveEffectiveThinkingLevel(config, options);
  const initialThinkingSpec = resolveThinkingPayload(
    baseUrl,
    model,
    effectiveEffort,
    isExplicitUserOverride,
  );

  const requestedMax = options?.maxTokens ?? 4096;
  // Reserve effort-aware headroom above internal thinking tokens so reasoning models never starve final output
  const effectiveMaxTokens = resolveUniversalEffectiveMaxTokens(
    requestedMax,
    initialThinkingSpec.usesThinkingHeadroom,
    effectiveEffort,
  );

  const baseTimeoutMs = options?.timeoutMs ?? 90000;
  const effectiveTimeoutMs = resolveEffectiveTimeoutMs(baseTimeoutMs, effectiveEffort, {
    useVision,
    forceTaskThinking: options?.forceTaskThinking,
  });

  const endpoint = `${baseUrl}/chat/completions`;

  const executeAttempt = async (
    attemptMaxTokens: number,
    reasoningOverride?: ReasoningEffort,
    modelOverride?: string,
  ) => {
    const activeModel = modelOverride || model;
    let activeReasoningEffort: ReasoningEffort = reasoningOverride ?? effectiveEffort;
    const thinkingSpec = resolveThinkingPayload(
      baseUrl,
      activeModel,
      activeReasoningEffort,
      isExplicitUserOverride,
    );
    let activeThinkingParams: Record<string, unknown> = { ...thinkingSpec.params };
    let activeUseMaxCompletion = thinkingSpec.useMaxCompletionTokens;
    let activeOmitTemp = thinkingSpec.omitTemperature;
    let useJsonFormat = Boolean(options?.jsonMode);

    interface FetchTextResult {
      ok: boolean;
      status: number;
      rawText: string;
    }

    const runFetch = async (): Promise<FetchTextResult> => {
      const sendOnce = async () => {
        const bodyPayload: Record<string, unknown> = {
          model: activeModel,
          messages,
        };
        if (!activeOmitTemp) {
          bodyPayload.temperature = options?.temperature ?? 0.55;
        }
        if (activeUseMaxCompletion) {
          bodyPayload.max_completion_tokens = attemptMaxTokens;
        } else {
          bodyPayload.max_tokens = attemptMaxTokens;
        }
        if (useJsonFormat) {
          bodyPayload.response_format = { type: 'json_object' };
        }
        for (const [k, v] of Object.entries(activeThinkingParams)) {
          bodyPayload[k] = v;
        }
        return fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(bodyPayload),
          signal: AbortSignal.timeout(effectiveTimeoutMs),
        });
      };

      const retryDelaysMs = [1000, 2200];
      for (let attemptIdx = 0; ; attemptIdx++) {
        try {
          const attemptRes = await sendOnce();
          if (attemptRes.ok) {
            // Read response body inside the retry loop so undici mid-stream `terminated`
            // drops during body read also retry cleanly.
            const rawText = await attemptRes.text();
            return { ok: true, status: attemptRes.status, rawText };
          }
          let rawText = '';
          let transient = TRANSIENT_HTTP_STATUSES.has(attemptRes.status);
          if (!transient) {
            rawText = await attemptRes.text().catch(() => '');
            if (attemptRes.status === 500) {
              transient = isTransientUpstreamStatus(attemptRes.status, rawText);
            }
          }
          if (!transient || attemptIdx >= retryDelaysMs.length) {
            if (!rawText && transient) {
              rawText = await attemptRes.text().catch(() => '');
            }
            return { ok: false, status: attemptRes.status, rawText };
          }
          await attemptRes.body?.cancel?.().catch(() => {});
          const jitter = Math.floor(Math.random() * 300);
          const waitMs = parseRetryAfterMs(attemptRes, retryDelaysMs[attemptIdx] + jitter);
          console.warn(
            `[llm-provider] transient HTTP ${attemptRes.status} (model=${activeModel}), retrying ${attemptIdx + 1}/${retryDelaysMs.length} in ${waitMs}ms`,
          );
          await sleep(waitMs);
        } catch (fetchErr) {
          if (attemptIdx >= retryDelaysMs.length || !isTransientNetworkError(fetchErr)) {
            throw fetchErr;
          }
          const jitter = Math.floor(Math.random() * 300);
          const waitMs = retryDelaysMs[attemptIdx] + jitter;
          const errSummary = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
          console.warn(
            `[llm-provider] transient network/stream error "${errSummary}" (model=${activeModel}), retrying ${attemptIdx + 1}/${retryDelaysMs.length} in ${waitMs}ms`,
          );
          await sleep(waitMs);
        }
      }
    };

    let res = await runFetch();

    const isMaxTokensCapError = (r: FetchTextResult): boolean => {
      if (attemptMaxTokens <= 8192 || (r.status !== 400 && r.status !== 422)) return false;
      return /max_tokens|max_completion_tokens|max_output_tokens|8192|16384|24576|token limit/i.test(
        r.rawText,
      );
    };

    // Fallback if a relay rejects max_completion_tokens in favor of max_tokens
    if (
      !res.ok &&
      activeUseMaxCompletion &&
      (res.status === 400 || res.status === 422) &&
      /max_completion_tokens/i.test(res.rawText) &&
      !/token limit|maximum|exceed/i.test(res.rawText)
    ) {
      activeUseMaxCompletion = false;
      res = await runFetch();
    }

    // Universal vendor-aware thinking param 400/422 graceful strip ladder (so ZERO relays break)
    if (
      !res.ok &&
      Object.keys(activeThinkingParams).length > 0 &&
      (res.status === 400 || res.status === 422) &&
      !isMaxTokensCapError(res)
    ) {
      if (
        thinkingSpec.vendor === 'gemini' ||
        thinkingSpec.vendor === 'openai-reasoning' ||
        thinkingSpec.vendor === 'claude' ||
        thinkingSpec.vendor === 'openai-compat'
      ) {
        if ('reasoning_effort' in activeThinkingParams && activeThinkingParams.reasoning_effort === 'xhigh') {
          activeReasoningEffort = 'high';
          activeThinkingParams = { ...activeThinkingParams, reasoning_effort: 'high' };
          res = await runFetch();
        }
        if (
          !res.ok &&
          (res.status === 400 || res.status === 422) &&
          !isMaxTokensCapError(res) &&
          (thinkingSpec.vendor === 'gemini' || thinkingSpec.vendor === 'openai-reasoning') &&
          'reasoning_effort' in activeThinkingParams &&
          (activeThinkingParams.reasoning_effort === 'minimal' ||
            activeThinkingParams.reasoning_effort === 'none')
        ) {
          activeReasoningEffort = 'low';
          activeThinkingParams = { ...activeThinkingParams, reasoning_effort: 'low' };
          res = await runFetch();
        }
        if (!res.ok && (res.status === 400 || res.status === 422) && !isMaxTokensCapError(res)) {
          activeThinkingParams = {};
          res = await runFetch();
        }
      } else if (thinkingSpec.vendor === 'volcengine' || thinkingSpec.vendor === 'deepseek') {
        if ('reasoning_effort' in activeThinkingParams) {
          const { reasoning_effort: _omitEffort, ...rest } = activeThinkingParams;
          activeThinkingParams = rest;
          res = await runFetch();
        }
        if (
          !res.ok &&
          (res.status === 400 || res.status === 422) &&
          !isMaxTokensCapError(res) &&
          Object.keys(activeThinkingParams).length > 0
        ) {
          activeThinkingParams = {};
          res = await runFetch();
        }
      } else if (thinkingSpec.vendor === 'dashscope') {
        if ('thinking_budget' in activeThinkingParams) {
          const { thinking_budget: _omitBudget, ...rest } = activeThinkingParams;
          activeThinkingParams = rest;
          res = await runFetch();
        }
        if (
          !res.ok &&
          (res.status === 400 || res.status === 422) &&
          !isMaxTokensCapError(res) &&
          Object.keys(activeThinkingParams).length > 0
        ) {
          activeThinkingParams = {};
          res = await runFetch();
        }
      }
    }

    // Fallback omitting temperature if a reasoning model (e.g. deepseek-reasoner / o-series) rejects it
    if (
      !res.ok &&
      !activeOmitTemp &&
      (res.status === 400 || res.status === 422) &&
      !isMaxTokensCapError(res) &&
      (thinkingSpec.allowOmitTemperatureFallback || /temperature/i.test(res.rawText))
    ) {
      activeOmitTemp = true;
      res = await runFetch();
    }

    // Some OpenAI-compatible gateways reject response_format: json_object — retry cleanly without it
    if (!res.ok && useJsonFormat && (res.status === 400 || res.status === 422)) {
      if (!isMaxTokensCapError(res)) {
        useJsonFormat = false;
        res = await runFetch();
      }
    }

    if (!res.ok) {
      throw new Error(formatUpstreamErrorMessage(res.status, res.rawText, activeModel));
    }

    const data = JSON.parse(res.rawText) as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | Array<{ type?: string; text?: string }> | null;
        };
      }>;
    };

    const text = extractChoiceText(data?.choices?.[0]?.message?.content);
    const finishReason = data?.choices?.[0]?.finish_reason;
    return { text, finishReason };
  };

  const sameEndpointAsSibling =
    normalizeBaseUrl(config.visionBaseUrl || config.llmBaseUrl) === baseUrl &&
    (config.visionApiKey || config.llmApiKey) === apiKey;
  const fallbackSiblingModel = (() => {
    if (!sameEndpointAsSibling) return undefined;
    if (!useVision) {
      const candidate = (config.visionModel || '').trim();
      if (candidate && candidate !== model && !/(?:^|[-_])vl(?:$|[-_])|vision-only/i.test(candidate)) {
        return candidate;
      }
    } else if (isGeminiEndpoint) {
      const candidate = (config.llmModel || '').trim();
      if (candidate && candidate !== model) {
        return candidate;
      }
    }
    return undefined;
  })();

  let text = '';
  let finishReason: string | undefined;
  let usedMaxTokens = effectiveMaxTokens;
  let activeUsedModel = model;

  try {
    const initRes = await executeAttempt(effectiveMaxTokens);
    text = initRes.text;
    finishReason = initRes.finishReason;
  } catch (initErr) {
    const initMsg = initErr instanceof Error ? initErr.message : String(initErr);
    if (TRANSIENT_ERROR_PATTERN.test(initMsg) && fallbackSiblingModel) {
      console.warn(
        `[llm-provider] primary model=${model} hit transient capacity error, failing over to sibling model=${fallbackSiblingModel}`,
      );
      const failoverRes = await executeAttempt(
        effectiveMaxTokens,
        undefined,
        fallbackSiblingModel,
      );
      text = failoverRes.text;
      finishReason = failoverRes.finishReason;
      activeUsedModel = fallbackSiblingModel;
    } else if (/\((?:400|422)\)/.test(initMsg) && effectiveMaxTokens > 8192) {
      // Some OpenAI-compatible gateways cap max_tokens (e.g. at 24576, 16384, or 8192); step down cleanly!
      const stepCandidates = Array.from(
        new Set(
          [32768, 24576, 16384, 8192, requestedMax < 8192 ? requestedMax : undefined, 4096].filter(
            (v): v is number => typeof v === 'number' && v < effectiveMaxTokens && v >= 512,
          ),
        ),
      ).sort((a, b) => b - a);

      let recovered = false;
      let lastErr: unknown = initErr;
      for (const candidateMax of stepCandidates) {
        console.warn(
          `[llm-provider] initial HTTP 400/422 at max_tokens=${effectiveMaxTokens} (model=${model}); stepping down to max_tokens=${candidateMax}`,
        );
        try {
          const stepRes = await executeAttempt(
            candidateMax,
            candidateMax <= 8192 && initialThinkingSpec.usesThinkingHeadroom ? 'low' : effectiveEffort,
          );
          text = stepRes.text;
          finishReason = stepRes.finishReason;
          usedMaxTokens = candidateMax;
          recovered = true;
          break;
        } catch (stepErr) {
          lastErr = stepErr;
          const stepMsg = stepErr instanceof Error ? stepErr.message : String(stepErr);
          if (!/\((?:400|422)\)/.test(stepMsg)) {
            throw stepErr;
          }
        }
      }
      if (!recovered) throw lastErr;
    } else {
      throw initErr;
    }
  }

  const isUsableOutputText = (rawText: string): boolean => {
    if (!rawText.trim()) return false;
    if (!options?.jsonMode) return true;
    try {
      const parsed = extractJsonFromText(rawText);
      return parsed !== null && typeof parsed === 'object';
    } catch {
      return false;
    }
  };

  const nextLowerEffort = (e: ReasoningEffort): ReasoningEffort | null =>
    e === 'xhigh' ? 'high' : e === 'high' ? 'medium' : e === 'medium' ? 'low' : null;
  const lengthRetryCap =
    effectiveEffort === 'xhigh'
      ? UNIVERSAL_XHIGH_THINKING_MAX_TOKENS
      : effectiveEffort === 'high'
        ? UNIVERSAL_HIGH_THINKING_MAX_TOKENS
        : GEMINI_MAX_EFFECTIVE_TOKENS;
  if (finishReason === 'length' && usedMaxTokens === effectiveMaxTokens) {
    const steppedEffort = nextLowerEffort(effectiveEffort);
    if (usedMaxTokens < lengthRetryCap) {
      const expandedMax = Math.min(lengthRetryCap, Math.max(usedMaxTokens * 2, 8192));
      console.warn(
        `[llm-provider] finish_reason=length at max_tokens=${usedMaxTokens} (effort=${effectiveEffort}, textLen=${text.length}, model=${activeUsedModel}); retrying with max_tokens=${expandedMax} preserving thinking effort`,
      );
      try {
        const retryRes = await executeAttempt(expandedMax, effectiveEffort, activeUsedModel);
        if (isUsableOutputText(retryRes.text) || (!isUsableOutputText(text) && retryRes.text.trim())) {
          text = retryRes.text;
          finishReason = retryRes.finishReason;
          usedMaxTokens = expandedMax;
        }
        if (finishReason === 'length' && !isUsableOutputText(text) && steppedEffort) {
          console.warn(
            `[llm-provider] still unusable at max_tokens=${expandedMax} (finish_reason=length, textLen=${text.length}); stepping down thinking effort to ${steppedEffort}`,
          );
          const lowerRes = await executeAttempt(expandedMax, steppedEffort, activeUsedModel);
          if (isUsableOutputText(lowerRes.text) || (!text.trim() && lowerRes.text.trim())) {
            text = lowerRes.text;
            finishReason = lowerRes.finishReason;
          }
        }
      } catch (retryErr) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        // Some OpenAI-compatible gateways cap max_tokens at 8192; try 8192 if we jumped past it
        if (expandedMax > 8192 && usedMaxTokens < 8192 && /\((?:400|422)\)/.test(retryMsg)) {
          try {
            const fallbackRes = await executeAttempt(
              8192,
              initialThinkingSpec.usesThinkingHeadroom ? 'low' : effectiveEffort,
              activeUsedModel,
            );
            if (isUsableOutputText(fallbackRes.text) || (!isUsableOutputText(text) && fallbackRes.text.trim())) {
              text = fallbackRes.text;
              finishReason = fallbackRes.finishReason;
            }
          } catch (fallbackErr) {
            console.warn('[llm-provider] length-retry at 8192 also failed:', fallbackErr);
            if (!isUsableOutputText(text)) throw fallbackErr;
          }
        } else {
          console.warn('[llm-provider] length-retry failed:', retryMsg);
          if (!isUsableOutputText(text)) throw retryErr;
        }
      }
    } else if (!isUsableOutputText(text) && steppedEffort) {
      console.warn(
        `[llm-provider] finish_reason=length at cap max_tokens=${usedMaxTokens} with unusable text (textLen=${text.length}, model=${activeUsedModel}); stepping down thinking effort to ${steppedEffort}`,
      );
      try {
        const lowerRes = await executeAttempt(usedMaxTokens, steppedEffort, activeUsedModel);
        if (isUsableOutputText(lowerRes.text) || (!text.trim() && lowerRes.text.trim())) {
          text = lowerRes.text;
          finishReason = lowerRes.finishReason;
        }
      } catch (lowerErr) {
        console.warn('[llm-provider] cap-length thinking step-down retry failed:', lowerErr);
        if (!isUsableOutputText(text)) throw lowerErr;
      }
    }
  }

  if (text.trim()) {
    return text;
  }

  throw new Error(
    `模型未返回有效文本内容（finish_reason=${finishReason || 'unknown'}，可能思考 token 耗尽了输出上限，请重试或换用 Flash 模型）`,
  );
}

export async function testLlmConnection(
  config: AiProviderConfig,
): Promise<{ ok: boolean; reply: string; model: string }> {
  const reply = await callChatCompletion(
    [
      { role: 'system', content: 'You are a concise healthcheck assistant.' },
      { role: 'user', content: 'Reply with OK and nothing else.' },
    ],
    config,
    { temperature: 0, maxTokens: 256, reasoningEffort: 'low', forceTaskThinking: true, timeoutMs: 30000 },
  );
  return { ok: true, reply: reply.trim(), model: config.llmModel };
}

// 32x32 solid dark PNG (~169 bytes) — satisfies patch-size >= 28px requirements of Qwen-VL, Doubao, Gemini & GPT-4o
const TINY_HEALTHCHECK_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAcElEQVRIDbXBMQEAAAABQToYftY/pBTuXKInl+jJJXpyiZ5coieX6MklenKJnlyiJ5foySV6comeXKInl+jJJXpyiZ5coieX6MklenKJnlyiJ5foySV6comeXKInl+jJJXpyiZ5coieX6MklenKJnga64wnhk3rLEwAAAABJRU5ErkJggg==';

export async function testVisionConnection(
  config: AiProviderConfig,
): Promise<{ ok: boolean; reply: string; model: string }> {
  const reply = await callChatCompletion(
    [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Confirm you can see the attached image. Reply with VISION_OK and nothing else.',
          },
          {
            type: 'image_url',
            image_url: { url: TINY_HEALTHCHECK_PNG_DATA_URL },
          },
        ],
      },
    ],
    config,
    {
      useVision: true,
      temperature: 0,
      maxTokens: 256,
      reasoningEffort: 'low',
      forceTaskThinking: true,
      timeoutMs: 30000,
    },
  );
  return {
    ok: true,
    reply: reply.trim(),
    model: config.visionModel || config.llmModel,
  };
}
