import { createHash } from 'node:crypto';
import type { AiProviderConfig } from '@/lib/ai/config';
import {
  differenceMatteRgbaViaPython,
  verifyAndFixAlphaViaPython,
} from '@/lib/python/bridge';
import {
  type ContentDensity,
  type DesignSystem,
  type SlideArchetype,
  type SlideSpec,
} from '@/lib/schema/slide-spec';
import {
  buildEditorialIllustrationSvg,
  buildMasterContentArtSvg,
  buildMasterCoverArtSvg,
  svgToDataUrl,
} from '@/lib/visuals/svg-art';

export interface GenerateVisualParams {
  kind: 'cover-bg' | 'content-bg' | 'editorial-illustration';
  prompt: string;
  designSystem: DesignSystem;
  seed?: string;
  variantIndex?: number;
  styleReferenceDataUrl?: string;
  styleReferenceDataUrls?: string[];
  allowGeminiLlmFallback?: boolean;
}

export interface GenerateFullSlideImageParams {
  slide: SlideSpec;
  deckTitle: string;
  slideIndex: number;
  totalSlides: number;
  language: 'zh-CN' | 'en-US';
  designSystem: DesignSystem;
  styleReferenceDataUrl?: string;
  styleReferenceDataUrls?: string[];
  previousArchetype?: SlideArchetype;
  sharedAssetHints?: Array<{ id: string; label: string; prompt?: string }>;
  isCoverOrDivider: boolean;
}

interface InlineRasterImage {
  mimeType: string;
  data: string;
}

function stripWhitespaceO1Stack(str: string): string {
  // Scan with indexOf/charCode rather than full-string regex capture so 15MB+ 4K base64 never blows V8 stack.
  let hasWs = false;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) <= 32) {
      hasWs = true;
      break;
    }
  }
  if (!hasWs) return str;
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) <= 32) {
      if (i > start) parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  if (start < str.length) parts.push(str.slice(start));
  return parts.join('');
}

export function parseRasterDataUrl(input?: string): InlineRasterImage | null {
  if (!input || typeof input !== 'string') return null;
  const leadTrimmed = input.trimStart();
  if (!leadTrimmed) return null;
  const commaIdx = leadTrimmed.indexOf(',');
  if (commaIdx <= 0 || commaIdx > 80) return null;
  const header = leadTrimmed.slice(0, commaIdx).trim();
  if (header.toLowerCase().startsWith('data:image/svg+xml')) return null;
  const match = header.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64$/i);
  if (!match) return null;
  const rawMime = match[1].toLowerCase();
  const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  const data = stripWhitespaceO1Stack(leadTrimmed.slice(commaIdx + 1));
  if (data.length < 32) return null;
  if (
    !/^[A-Za-z0-9+/=]+$/.test(data.slice(0, 64)) ||
    !/^[A-Za-z0-9+/=]+$/.test(data.slice(-64))
  ) {
    return null;
  }
  return { mimeType, data };
}

function normalizeRasterInput(input?: string): InlineRasterImage | null {
  if (!input || typeof input !== 'string') return null;
  const head = input.slice(0, 64).trimStart();
  if (!head) return null;
  if (head.startsWith('data:')) {
    return parseRasterDataUrl(input);
  }
  const clean = stripWhitespaceO1Stack(input);
  if (clean.length < 32) return null;
  return { mimeType: 'image/png', data: clean };
}

function collectUniqueRasterReferences(
  single?: string,
  list?: string[],
  maxCount = 10,
): Array<{ dataUrl: string; inline: InlineRasterImage }> {
  const seen = new Set<string>();
  const out: Array<{ dataUrl: string; inline: InlineRasterImage }> = [];
  const candidates = [...(list || []), ...(single ? [single] : [])];
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const inline = parseRasterDataUrl(raw);
    if (!inline) continue;
    const key = `${inline.mimeType}:${inline.data.slice(0, 64)}:${inline.data.length}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ dataUrl: `data:${inline.mimeType};base64,${inline.data}`, inline });
    if (out.length >= maxCount) break;
  }
  return out;
}

function isSeedreamEndpoint(model?: string, baseUrl?: string): boolean {
  return /seedream/i.test(model || '') || (baseUrl || '').includes('volces.com');
}

function isGptImage26Model(model?: string): boolean {
  return /gpt-image-2\.[6-9]|gpt-image-3|sunburst|flare/i.test(model || '');
}

function isOpenAiGptImageFamily(model?: string): boolean {
  return /^gpt-image/i.test((model || '').trim()) || isGptImage26Model(model);
}

function sanitizeGeminiBaseUrl(raw?: string): string {
  let cleaned = (raw || 'https://generativelanguage.googleapis.com/v1beta').trim().replace(/\/+$/, '');
  cleaned = cleaned.replace(/\/openai(?:\/chat\/completions)?$/i, '');
  if (/^https?:\/\/generativelanguage\.googleapis\.com$/i.test(cleaned)) {
    cleaned = `${cleaned}/v1beta`;
  }
  return cleaned;
}

function sanitizeGeminiModel(raw?: string): string {
  const cleaned = (raw || '').trim().replace(/^models\//i, '');
  return cleaned || 'gemini-nano-banana-2.1';
}

export function resolveGeminiImageCredentials(
  config: AiProviderConfig,
  allowLlmKeyFallback = false,
): { baseUrl: string; apiKey: string; model: string } | null {
  if (config.imageProvider === 'gemini' && config.imageApiKey.trim()) {
    return {
      baseUrl: sanitizeGeminiBaseUrl(config.imageBaseUrl),
      apiKey: config.imageApiKey.trim(),
      model: sanitizeGeminiModel(config.imageModel),
    };
  }
  if (
    allowLlmKeyFallback &&
    config.llmApiKey.trim() &&
    config.llmBaseUrl.includes('generativelanguage.googleapis.com')
  ) {
    return {
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: config.llmApiKey.trim(),
      model: sanitizeGeminiModel(config.imageModel),
    };
  }
  return null;
}

export function canUseGeminiImageEdit(config: AiProviderConfig): boolean {
  return resolveGeminiImageCredentials(config, true) !== null;
}

export function hasExternalImageProvider(config: AiProviderConfig): boolean {
  if (config.imageProvider !== 'procedural' && Boolean(config.imageApiKey.trim())) {
    return true;
  }
  return canUseGeminiImageEdit(config);
}

export function buildTopicVisualSubjectRule(
  deckTitle: string,
  ds: DesignSystem,
  options?: {
    slide?: SlideSpec;
    role?: 'cover' | 'closing' | 'content' | 'storyboard';
  },
): string {
  const role = options?.role || 'storyboard';
  const motifs = ds.visualMotifs;
  const parts: string[] = [];

  if (role !== 'storyboard' && ds.customStylePrompt?.trim()) {
    parts.push(`USER VISUAL STYLE: "${ds.customStylePrompt.trim()}".`);
  }

  if (role === 'storyboard') {
    const userStyle = ds.customStylePrompt?.trim();
    const motifSummary = [
      motifs?.coverMotif ? `Cover Scene: ${motifs.coverMotif}` : '',
      motifs?.closingMotif ? `Closing Scene: ${motifs.closingMotif}` : '',
      motifs?.accentMotifs?.length ? `Interior Motifs: ${motifs.accentMotifs.slice(0, 3).join('; ')}` : '',
    ]
      .filter(Boolean)
      .join('; ');
    const mediumClause = userStyle
      ? `strictly rendered in the user-specified visual style "${userStyle}" (override default photography/medium with "${userStyle}" while keeping "${deckTitle}" landmarks/subjects recognizable; zero generic stock office UI)`
      : `in its true domain medium and atmosphere (zero generic stock office UI)`;
    parts.push(
      `TOPIC GROUNDING: Depict authentic, recognizable scenes, landmarks, artifacts, characters, or products specific to "${deckTitle}" ${mediumClause}.${motifSummary ? ` ${motifSummary}.` : ''}`,
    );
    return parts.join('\n');
  }

  const motifHints: string[] = [];
  if (role === 'cover' && motifs?.coverMotif) {
    motifHints.push(`Cover Subject: ${motifs.coverMotif}`);
  } else if (role === 'closing' && motifs?.closingMotif) {
    motifHints.push(`Closing Subject: ${motifs.closingMotif}`);
  } else if (motifs?.accentMotifs && motifs.accentMotifs.length > 0) {
    motifHints.push(`Accent Motifs: ${motifs.accentMotifs.slice(0, 3).join('; ')}`);
  }

  if (options?.slide?.visual?.prompt?.trim()) {
    motifHints.push(`Slide Subject: ${options.slide.visual.prompt.trim()}`);
  }

  parts.push(
    `TOPIC GROUNDING: Depict authentic, recognizable scenes, environments, artifacts, or products belonging to "${deckTitle}".${motifHints.length > 0 ? ` ${motifHints.join('. ')}.` : ''}`,
  );
  return parts.join('\n');
}

function buildTextFreePrompt(
  userPrompt: string,
  designSystem: DesignSystem,
  kind: GenerateVisualParams['kind'],
  styleRefCount: number,
): string {
  const polarity = designSystem.isDark
    ? 'dark atmospheric studio backdrop'
    : 'bright airy editorial backdrop';
  const roleHint =
    kind === 'cover-bg'
      ? 'wide 16:9 presentation hero backdrop with clean open negative space on the left for typography and an authentic topic-grounded focal visual on the right'
      : kind === 'content-bg'
        ? `minimalist unobstructed 16:9 ambient backdrop with smooth tonal gradient, subtle corner warmth, and fine matte grain across the full canvas (Color Reference (never render hex codes as text): base ${designSystem.palette.bg}, accent ${designSystem.palette.accent}, accentAlt ${designSystem.palette.accentAlt})`
        : 'refined 3:4 vertical topic-grounded editorial visual artwork, clean studio composition';

  const refInstruction =
    styleRefCount === 0
      ? ''
      : kind === 'content-bg'
        ? `Inherit palette, ambient lighting warmth, and matte surface texture from the attached reference${styleRefCount > 1 ? 's' : ''} as a calm unobstructed backdrop.`
        : `Inherit palette, lighting, surface material, and atmospheric mood from the attached reference${styleRefCount > 1 ? 's' : ''} while composing a fresh text-free visual.`;

  const customStyle = designSystem.customStylePrompt?.trim()
    ? `visual style: ${designSystem.customStylePrompt.trim()}`
    : '';
  const coverMotif =
    kind === 'cover-bg' && designSystem.visualMotifs?.coverMotif
      ? designSystem.visualMotifs.coverMotif
      : '';

  return [
    refInstruction,
    coverMotif,
    userPrompt,
    customStyle,
    designSystem.visualMood,
    polarity,
    roleHint,
    'pure clean visual surface, strictly no text, UI, or watermarks',
  ]
    .filter(Boolean)
    .join(', ');
}

function normalizeUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

export function sanitizeSvgMarkup(rawSvg: string): string | null {
  if (!rawSvg || typeof rawSvg !== 'string') return null;
  const match = rawSvg.match(/<svg\b[\s\S]*?<\/svg>/i);
  if (!match) return null;
  let clean = match[0]
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:href|xlink:href)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, '');
  if (!/xmlns\s*=/i.test(clean)) {
    clean = clean.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return clean;
}

export function svgMarkupToDataUrl(svg: string): string {
  return svgToDataUrl(svg);
}

export interface ImageProviderResult {
  dataUrl: string | null;
  error?: string;
  finishReason?: string;
  isRecitationBlocked?: boolean;
}

const GEMINI_IMAGE_BLOCK_REASON_RE =
  /RECITATION|PROHIBITED_CONTENT|PROHIBITED|SAFETY|BLOCKLIST|SPII|IMAGE_OTHER/i;

export function isGeminiRecitationError(
  res?: { error?: string; finishReason?: string; isRecitationBlocked?: boolean } | null,
): boolean {
  if (!res) return false;
  if (res.isRecitationBlocked) return true;
  if (res.finishReason && GEMINI_IMAGE_BLOCK_REASON_RE.test(res.finishReason)) return true;
  if (res.error && GEMINI_IMAGE_BLOCK_REASON_RE.test(res.error)) return true;
  return false;
}

export function isImageGenerationFailed(
  res?: { dataUrl?: string | null; error?: string; finishReason?: string; isRecitationBlocked?: boolean } | null,
): boolean {
  return Boolean(
    res && !res.dataUrl && (isGeminiRecitationError(res) || Boolean(res.error) || Boolean(res.finishReason)),
  );
}

const TRANSIENT_IMAGE_STATUSES = new Set([429, 502, 503, 504]);
const TRANSIENT_IMAGE_NETWORK_ERROR_RE =
  /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|socket hang up|EPIPE|other side closed|\bterminated\b/i;

function isTransientImageStatus(status: number, body = ''): boolean {
  if (TRANSIENT_IMAGE_STATUSES.has(status)) return true;
  return status === 500 && /UNAVAILABLE|high demand|overloaded/i.test(body);
}

export function isTransientImageNetworkError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'string') {
    return TRANSIENT_IMAGE_NETWORK_ERROR_RE.test(err);
  }
  if (typeof err !== 'object') return false;
  const e = err as { name?: string; message?: string; code?: string; cause?: unknown };
  // Never retry explicit caller AbortError or full-request AbortSignal.timeout TimeoutError
  // (imageSize/high-res timeout fallback is handled separately outside the transient retry loop).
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
  return TRANSIENT_IMAGE_NETWORK_ERROR_RE.test(combined);
}

function isTimeoutOrAbortError(err: unknown): boolean {
  if (!err) return false;
  const errMsg = err instanceof Error ? err.message : String(err);
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return true;
  }
  if (typeof err === 'object') {
    const e = err as { name?: string; cause?: unknown };
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
    const cause =
      e.cause && typeof e.cause === 'object'
        ? (e.cause as { name?: string; cause?: unknown })
        : undefined;
    if (cause?.name === 'TimeoutError' || cause?.name === 'AbortError') return true;
    const nested =
      cause?.cause && typeof cause.cause === 'object'
        ? (cause.cause as { name?: string })
        : undefined;
    if (nested?.name === 'TimeoutError' || nested?.name === 'AbortError') return true;
  }
  return /timeout|aborted/i.test(errMsg);
}

function sleepImageRetry(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type ImageJsonHttpResult<T> =
  | { ok: true; status: number; rawText: string; data: T }
  | { ok: false; status: number; rawText: string };

async function fetchImageJsonWithRetry<T>(
  sendRequest: () => Promise<Response>,
  options: {
    logTag: string;
    skipRetryOn504?: boolean;
    delaysMs?: number[];
  },
): Promise<ImageJsonHttpResult<T>> {
  const delays = options.delaysMs ?? [1200, 2800];
  for (let i = 0; ; i++) {
    try {
      const attemptRes = await sendRequest();
      if (attemptRes.ok) {
        // Read and parse body INSIDE the retry loop so undici mid-stream `terminated`
        // drops during large base64 JSON responses retry cleanly.
        const rawText = await attemptRes.text();
        const data = JSON.parse(rawText) as T;
        return { ok: true, status: attemptRes.status, rawText, data };
      }
      if (options.skipRetryOn504 && attemptRes.status === 504) {
        const rawText = await attemptRes.text().catch(() => '');
        return { ok: false, status: attemptRes.status, rawText };
      }
      let rawText = '';
      let transient = TRANSIENT_IMAGE_STATUSES.has(attemptRes.status);
      if (!transient) {
        rawText = await attemptRes.text().catch(() => '');
        if (attemptRes.status === 500) {
          transient = isTransientImageStatus(attemptRes.status, rawText);
        }
      }
      if (!transient || i >= delays.length) {
        if (!rawText && transient) {
          rawText = await attemptRes.text().catch(() => '');
        }
        return { ok: false, status: attemptRes.status, rawText };
      }
      await attemptRes.body?.cancel?.().catch(() => {});
      const waitMs = delays[i] + Math.floor(Math.random() * 250);
      console.warn(
        `[${options.logTag}] transient HTTP ${attemptRes.status}, retrying ${i + 1}/${delays.length} in ${waitMs}ms`,
      );
      await sleepImageRetry(waitMs);
    } catch (err) {
      if (i >= delays.length || !isTransientImageNetworkError(err)) {
        throw err;
      }
      const waitMs = delays[i] + Math.floor(Math.random() * 250);
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[${options.logTag}] transient network/stream error (${errMsg}), retrying ${i + 1}/${delays.length} in ${waitMs}ms`,
      );
      await sleepImageRetry(waitMs);
    }
  }
}

async function fetchImageUrlAsDataUrl(url: string): Promise<string | null> {
  const delays = [1200, 2800];
  for (let i = 0; ; i++) {
    try {
      const imgRes = await fetch(url, { signal: AbortSignal.timeout(25000) });
      if (imgRes.ok) {
        const arr = await imgRes.arrayBuffer();
        const mime = imgRes.headers.get('content-type') || 'image/png';
        return `data:${mime};base64,${Buffer.from(arr).toString('base64')}`;
      }
      if (!TRANSIENT_IMAGE_STATUSES.has(imgRes.status) || i >= delays.length) {
        return null;
      }
      await imgRes.body?.cancel?.().catch(() => {});
      const waitMs = delays[i] + Math.floor(Math.random() * 250);
      console.warn(
        `[image-provider:download] transient HTTP ${imgRes.status}, retrying ${i + 1}/${delays.length} in ${waitMs}ms`,
      );
      await sleepImageRetry(waitMs);
    } catch (err) {
      if (i >= delays.length || !isTransientImageNetworkError(err)) {
        throw err;
      }
      const waitMs = delays[i] + Math.floor(Math.random() * 250);
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[image-provider:download] transient network/stream error (${errMsg}), retrying ${i + 1}/${delays.length} in ${waitMs}ms`,
      );
      await sleepImageRetry(waitMs);
    }
  }
}

async function generateViaOpenAiCompat(
  prompt: string,
  kind: GenerateVisualParams['kind'],
  config: AiProviderConfig,
  options?: {
    referenceDataUrls?: string[];
    highRes?: boolean;
    preferredSize?: string;
    timeoutMs?: number;
  },
): Promise<ImageProviderResult> {
  if (!config.imageApiKey || !config.imageBaseUrl) {
    return { dataUrl: null, error: '未配置 OpenAI 兼容生图 Base URL 或 API Key' };
  }

  const model = config.imageModel || 'dall-e-3';
  const isGptImg = isOpenAiGptImageFamily(model);
  const isSeedream = isSeedreamEndpoint(model, config.imageBaseUrl);
  // Preserve orientation (portrait 9:16 / square 1:1 / landscape 16:9) on fallback retries so a 3x1 or 2x1
  // storyboard grid NEVER falls back to a landscape 16:9 canvas!
  const prefDimMatch = (options?.preferredSize || '').match(/^(\d+)\s*x\s*(\d+)$/i);
  const prefW = prefDimMatch ? Number(prefDimMatch[1]) : 0;
  const prefH = prefDimMatch ? Number(prefDimMatch[2]) : 0;
  const isPrefPortrait = prefW > 0 && prefH > prefW;
  const isPrefSquare = prefW > 0 && prefW === prefH;
  const fallbackSize = isPrefPortrait
    ? isGptImg
      ? '1024x1536'
      : '1024x1792'
    : isPrefSquare
      ? '1024x1024'
      : isGptImg
        ? kind === 'editorial-illustration'
          ? '1024x1536'
          : '1536x1024'
        : kind === 'editorial-illustration'
          ? '1024x1024'
          : '1792x1024';
  const endpoint = `${normalizeUrl(config.imageBaseUrl)}/images/generations`;
  const timeoutMs = options?.timeoutMs ?? (options?.highRes ? 85000 : 45000);

  interface OpenAiCompatAttempt {
    size: string;
    quality?: string;
    isFallback: boolean;
  }

  const attempts: OpenAiCompatAttempt[] = [];
  if (options?.highRes || options?.preferredSize) {
    if (isSeedream) {
      const primary =
        options?.preferredSize ||
        (kind === 'editorial-illustration' ? '1440x2048' : '2560x1440');
      if (primary !== fallbackSize) {
        attempts.push({ size: primary, isFallback: false });
      }
      if (
        kind !== 'editorial-illustration' &&
        !isPrefPortrait &&
        !isPrefSquare &&
        primary !== '2K' &&
        primary !== fallbackSize
      ) {
        attempts.push({ size: '2K', isFallback: false });
      }
      attempts.push({ size: fallbackSize, isFallback: true });
    } else if (isGptImg) {
      const gptTarget = options?.preferredSize || fallbackSize;
      attempts.push({ size: gptTarget, quality: 'high', isFallback: false });
      attempts.push({ size: gptTarget, isFallback: true });
    } else {
      const primary =
        options?.preferredSize ||
        (kind === 'editorial-illustration' ? '1440x2048' : '2560x1440');
      if (primary !== fallbackSize) {
        attempts.push({ size: primary, isFallback: false });
      }
      attempts.push({ size: fallbackSize, isFallback: true });
    }
  } else {
    attempts.push({ size: fallbackSize, isFallback: true });
  }

  const sendAttempt = async (attempt: OpenAiCompatAttempt): Promise<Response> => {
    const reqBody: Record<string, unknown> = {
      model,
      prompt,
      n: 1,
      size: attempt.size,
    };
    if (attempt.quality) {
      reqBody.quality = attempt.quality;
    }

    if (isSeedream) {
      reqBody.output_format = 'png';
      reqBody.response_format = 'b64_json';
      if (options?.referenceDataUrls && options.referenceDataUrls.length > 0) {
        reqBody.image = options.referenceDataUrls.slice(0, 10);
      }
    } else if (isGptImg) {
      // OpenAI gpt-image-* always returns b64_json when output_format is set and rejects response_format
      reqBody.output_format = 'png';
    } else {
      reqBody.response_format = 'b64_json';
    }

    return fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.imageApiKey}`,
      },
      body: JSON.stringify(reqBody),
      signal: AbortSignal.timeout(attempt.isFallback ? Math.min(timeoutMs, 65000) : timeoutMs),
    });
  };

  type OpenAiImageJsonPayload = {
    data?: Array<{ b64_json?: string; url?: string }>;
  };

  let res: ImageJsonHttpResult<OpenAiImageJsonPayload> | null = null;
  let lastErrorMsg = '';
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    const hasMore = i < attempts.length - 1;
    try {
      res = await fetchImageJsonWithRetry<OpenAiImageJsonPayload>(() => sendAttempt(attempt), {
        logTag: 'image-provider:openai-compat',
        skipRetryOn504: !attempt.isFallback,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const isTimeoutOrAbort = isTimeoutOrAbortError(err);
      if (hasMore && !attempt.isFallback && isTimeoutOrAbort) {
        console.warn(
          `[image-provider:openai-compat] high-res size=${attempt.size} timed out (${errMsg}), falling back to ${fallbackSize}`,
        );
        // On timeout jump straight to the safe fallback attempt rather than burning another high-res timeout
        i = attempts.length - 2;
        continue;
      }
      throw err;
    }

    if (res.ok) break;

    const errText = res.rawText;
    lastErrorMsg = `OpenAI 兼容生图报错 (${res.status}): ${errText.slice(0, 260)}`;
    const isRejectedParam = res.status === 400 || res.status === 422;
    const isGatewayTimeout = res.status === 504;
    if (hasMore && !attempt.isFallback && (isRejectedParam || isGatewayTimeout)) {
      const nextTarget = isGatewayTimeout ? fallbackSize : attempts[i + 1].size;
      console.warn(
        `[image-provider:openai-compat] high-res size=${attempt.size}${attempt.quality ? ` quality=${attempt.quality}` : ''} rejected/timed out (${res.status}: ${errText.slice(0, 140)}), falling back to ${nextTarget}`,
      );
      if (isGatewayTimeout) {
        i = attempts.length - 2;
      }
      res = null;
      continue;
    }

    console.warn('[image-provider:openai-compat]', lastErrorMsg);
    return { dataUrl: null, error: lastErrorMsg };
  }

  if (!res || !res.ok) {
    const msg = lastErrorMsg || 'OpenAI 兼容生图接口请求失败';
    console.warn('[image-provider:openai-compat]', msg);
    return { dataUrl: null, error: msg };
  }

  const data = res.data;

  const first = data?.data?.[0];
  if (first?.b64_json) {
    return { dataUrl: `data:image/png;base64,${first.b64_json}` };
  }
  if (first?.url) {
    const dataUrl = await fetchImageUrlAsDataUrl(first.url);
    if (!dataUrl) {
      const msg = '生图返回 URL 下载失败';
      console.warn('[image-provider:openai-compat]', msg);
      return { dataUrl: null, error: msg };
    }
    return { dataUrl };
  }
  return { dataUrl: null, error: 'OpenAI 兼容生图接口未返回有效图片数据' };
}

type GeminiImagePart = {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  inline_data?: { mime_type?: string; mimeType?: string; data?: string };
};

interface GeminiCallOptions {
  referenceImages?: InlineRasterImage[];
  aspectRatio?: '16:9' | '4:3' | '3:4' | '9:16' | '1:1' | 'match-input';
  imageSize?: '4K' | '2K' | '1K';
  rawPrompt?: boolean;
  allowLlmKeyFallback?: boolean;
  timeoutMs?: number;
}

type GeminiJsonPayload = {
  promptFeedback?: {
    blockReason?: string;
  };
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: GeminiImagePart[];
    };
  }>;
};

async function generateViaGemini(
  prompt: string,
  kind: GenerateVisualParams['kind'],
  config: AiProviderConfig,
  options?: GeminiCallOptions,
): Promise<ImageProviderResult> {
  const creds = resolveGeminiImageCredentials(config, Boolean(options?.allowLlmKeyFallback));
  if (!creds) {
    return { dataUrl: null, error: '未配置 Gemini 生图 API Key' };
  }

  const endpoint = `${creds.baseUrl}/models/${encodeURIComponent(creds.model)}:generateContent?key=${encodeURIComponent(creds.apiKey)}`;
  const reqParts: Array<Record<string, unknown>> = [];

  for (const ref of options?.referenceImages || []) {
    reqParts.push({
      inlineData: {
        mimeType: ref.mimeType,
        data: ref.data,
      },
    });
  }

  reqParts.push({
    text: options?.rawPrompt ? prompt : `Generate an image: ${prompt}`,
  });

  const hasExplicitAspect = options?.aspectRatio !== 'match-input';
  const sendGeminiRequest = async (
    includeAspectRatio: boolean,
    includeImageSize: boolean,
  ): Promise<Response> => {
    const generationConfig: Record<string, unknown> = {
      responseModalities: ['TEXT', 'IMAGE'],
    };
    const imgCfg: Record<string, unknown> = {};
    if (includeAspectRatio && hasExplicitAspect) {
      imgCfg.aspectRatio = options?.aspectRatio || (kind === 'editorial-illustration' ? '3:4' : '16:9');
    }
    if (includeImageSize && options?.imageSize) {
      imgCfg.imageSize = options.imageSize;
    }
    if (Object.keys(imgCfg).length > 0) {
      generationConfig.imageConfig = imgCfg;
    }

    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: reqParts }],
        generationConfig,
      }),
      signal: AbortSignal.timeout(
        includeImageSize
          ? (options?.timeoutMs ?? 75000)
          : Math.min(options?.timeoutMs ?? 75000, 75000),
      ),
    });
  };

    const postWithTransientRetry = async (
      includeAspectRatio: boolean,
      includeImageSize: boolean,
    ): Promise<ImageJsonHttpResult<GeminiJsonPayload>> =>
      fetchImageJsonWithRetry<GeminiJsonPayload>(
        () => sendGeminiRequest(includeAspectRatio, includeImageSize),
        {
          logTag: 'image-provider:gemini',
          skipRetryOn504: includeImageSize,
          delaysMs: [1200, 2800],
        },
      );

    const wantAspect = hasExplicitAspect;
    let wantImageSize = Boolean(options?.imageSize);
    let res: ImageJsonHttpResult<GeminiJsonPayload>;
    try {
      res = await postWithTransientRetry(wantAspect, wantImageSize);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const isTimeoutOrAbort = isTimeoutOrAbortError(err);
      if (wantImageSize && isTimeoutOrAbort) {
        console.warn(
          `[image-provider:gemini] imageSize=${options?.imageSize} timed out (${errMsg}), retrying without imageSize`,
        );
        wantImageSize = false;
        res = await postWithTransientRetry(wantAspect, false);
      } else {
        throw err;
      }
    }

    // Automatic fallback ladder: strip imageSize first on 400/422 or 504 gateway timeout, then strip aspectRatio if still rejected
    if (!res.ok && wantImageSize && (res.status === 400 || res.status === 422 || res.status === 504)) {
      const errPreview = res.rawText;
      console.warn(
        `[image-provider:gemini] imageSize=${options?.imageSize} rejected/timed out (${res.status}: ${errPreview.slice(0, 140)}), retrying without imageSize`,
      );
      wantImageSize = false;
      res = await postWithTransientRetry(wantAspect, false);
    }

    if (!res.ok && wantAspect && (res.status === 400 || res.status === 422)) {
      const errPreview = res.rawText;
      if (/imageConfig|aspectRatio|Unknown name|Invalid value/i.test(errPreview)) {
        res = await postWithTransientRetry(false, false);
      } else {
        const msg = `Gemini 生图接口报错 (${res.status}): ${errPreview.slice(0, 260)}`;
        console.warn('[image-provider:gemini]', msg);
        return { dataUrl: null, error: msg };
      }
    }

    if (!res.ok) {
      const errText = res.rawText;
      const msg =
        res.status === 503 || /UNAVAILABLE|high demand|overloaded/i.test(errText)
          ? 'Gemini 生图服务当前高峰拥堵 (503)，已自动重试仍繁忙，请稍后再试'
          : res.status === 429 || /RESOURCE_EXHAUSTED|rate limit/i.test(errText)
            ? 'Gemini 生图触发频率/配额限制 (429)，已自动重试仍受限，请稍后再试'
            : `Gemini 生图接口报错 (${res.status}): ${errText.slice(0, 260)}`;
      console.warn('[image-provider:gemini]', msg);
      return { dataUrl: null, error: msg };
    }

  const data = res.data;

  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  for (const part of parts) {
    const inline = part.inlineData || part.inline_data;
    if (inline?.data) {
      const mime =
        ('mimeType' in inline && inline.mimeType) ||
        ('mime_type' in inline && inline.mime_type) ||
        'image/png';
      return { dataUrl: `data:${mime};base64,${inline.data}` };
    }
  }

  const textHint = parts
    .map((p) => p.text)
    .filter(Boolean)
    .join(' ')
    .slice(0, 180);
  const finishReason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason;
  const isRecitationBlocked = Boolean(finishReason && GEMINI_IMAGE_BLOCK_REASON_RE.test(finishReason));
  const msg = `Gemini 生图未返回图片数据${finishReason ? ` (finishReason=${finishReason})` : ''}${textHint ? `: ${textHint}` : ''}`;
  console.warn('[image-provider:gemini]', msg);
  return {
    dataUrl: null,
    error: msg,
    ...(finishReason ? { finishReason } : {}),
    ...(isRecitationBlocked ? { isRecitationBlocked: true } : {}),
  };
}

async function generateViaDashScope(
  prompt: string,
  kind: GenerateVisualParams['kind'],
  config: AiProviderConfig,
  options?: { preferredSize?: string },
): Promise<ImageProviderResult> {
  if (!config.imageApiKey) {
    return { dataUrl: null, error: '未配置阿里百炼万相生图 API Key' };
  }
  const baseUrl = normalizeUrl(
    config.imageBaseUrl || 'https://dashscope.aliyuncs.com/api/v1',
  );
  const size = options?.preferredSize || (kind === 'editorial-illustration' ? '768*1024' : '1280*720');

  const submitRes = await fetchImageJsonWithRetry<{ output?: { task_id?: string } }>(
    () =>
      fetch(`${baseUrl}/services/aigc/text2image/image-synthesis`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.imageApiKey}`,
          'X-DashScope-Async': 'enable',
        },
        body: JSON.stringify({
          model: config.imageModel || 'wanx2.1-t2i-turbo',
          input: { prompt },
          parameters: { size, n: 1 },
        }),
        signal: AbortSignal.timeout(20000),
      }),
    { logTag: 'image-provider:dashscope' },
  );

  if (!submitRes.ok) {
    const errText = submitRes.rawText;
    const msg = `万相生图提交失败 (${submitRes.status}): ${errText.slice(0, 260)}`;
    console.warn('[image-provider:dashscope]', msg);
    return { dataUrl: null, error: msg };
  }
  const submitData = submitRes.data;
  const taskId = submitData?.output?.task_id;
  if (!taskId) {
    return { dataUrl: null, error: '万相生图未返回 task_id' };
  }

  for (let attempt = 0; attempt < 18; attempt++) {
    await new Promise((r) => setTimeout(r, 2000));
    let pollData: {
      output?: {
        task_status?: string;
        message?: string;
        results?: Array<{ url?: string }>;
      };
    };
    try {
      const pollRes = await fetch(`${baseUrl}/tasks/${taskId}`, {
        headers: { Authorization: `Bearer ${config.imageApiKey}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!pollRes.ok) continue;
      pollData = JSON.parse(await pollRes.text()) as typeof pollData;
    } catch (pollErr) {
      if (isTransientImageNetworkError(pollErr)) {
        const pollMsg = pollErr instanceof Error ? pollErr.message : String(pollErr);
        console.warn(`[image-provider:dashscope] transient poll network/stream error (${pollMsg}), continuing`);
        continue;
      }
      throw pollErr;
    }
    const status = pollData?.output?.task_status;
    if (status === 'SUCCEEDED') {
      const imgUrl = pollData?.output?.results?.[0]?.url;
      if (!imgUrl) return { dataUrl: null, error: '万相生图成功但未返回图片 URL' };
      const dataUrl = await fetchImageUrlAsDataUrl(imgUrl);
      if (!dataUrl) return { dataUrl: null, error: '万相图片下载失败' };
      return { dataUrl };
    }
    if (status === 'FAILED' || status === 'CANCELED') {
      const msg = `万相生图任务结束 (${status}): ${pollData?.output?.message || ''}`;
      console.warn('[image-provider:dashscope]', msg);
      return { dataUrl: null, error: msg };
    }
  }
  return { dataUrl: null, error: '万相生图任务轮询超时' };
}

async function runConfiguredImageProvider(
  prompt: string,
  kind: GenerateVisualParams['kind'],
  config: AiProviderConfig,
  options?: {
    styleReference?: InlineRasterImage | null;
    styleReferences?: InlineRasterImage[];
    styleReferenceDataUrls?: string[];
    rawPrompt?: boolean;
    allowGeminiLlmFallback?: boolean;
  },
): Promise<ImageProviderResult> {
  const inlineRefs: InlineRasterImage[] = options?.styleReferences?.length
    ? options.styleReferences
    : options?.styleReference
      ? [options.styleReference]
      : [];

  if (config.imageProvider === 'openai-compat') {
    return generateViaOpenAiCompat(prompt, kind, config, {
      referenceDataUrls: options?.styleReferenceDataUrls,
    });
  }
  if (config.imageProvider === 'gemini') {
    return generateViaGemini(prompt, kind, config, {
      referenceImages: inlineRefs.length > 0 ? inlineRefs.slice(0, 6) : undefined,
      rawPrompt: options?.rawPrompt,
      allowLlmKeyFallback: options?.allowGeminiLlmFallback,
    });
  }
  if (config.imageProvider === 'dashscope') {
    return generateViaDashScope(prompt, kind, config);
  }
  if (options?.allowGeminiLlmFallback && canUseGeminiImageEdit(config)) {
    return generateViaGemini(prompt, kind, config, {
      referenceImages: inlineRefs.length > 0 ? inlineRefs.slice(0, 6) : undefined,
      rawPrompt: options?.rawPrompt,
      allowLlmKeyFallback: true,
    });
  }
  return { dataUrl: null, error: '当前为内置程序化矢量模式' };
}

export async function generateLayeredVisualAsset(
  params: GenerateVisualParams,
  config: AiProviderConfig,
): Promise<{ dataUrl: string; source: 'ai' | 'procedural'; error?: string }> {
  const refs = collectUniqueRasterReferences(
    params.styleReferenceDataUrl,
    params.styleReferenceDataUrls,
    10,
  );
  const useGeminiFallback = Boolean(
    (params.allowGeminiLlmFallback || refs.length > 0) &&
      config.imageProvider === 'procedural' &&
      canUseGeminiImageEdit(config),
  );
  const isSeedreamPrimary =
    config.imageProvider === 'openai-compat' &&
    isSeedreamEndpoint(config.imageModel, config.imageBaseUrl);
  const supportsStyleAnchor = Boolean(
    refs.length > 0 && (config.imageProvider === 'gemini' || useGeminiFallback || isSeedreamPrimary),
  );
  const cleanPrompt = buildTextFreePrompt(
    params.prompt,
    params.designSystem,
    params.kind,
    supportsStyleAnchor ? refs.length : 0,
  );
  let lastError: string | undefined;

  if ((config.imageProvider !== 'procedural' && config.imageApiKey) || useGeminiFallback) {
    try {
      const aiRes = await runConfiguredImageProvider(cleanPrompt, params.kind, config, {
        styleReferences: supportsStyleAnchor ? refs.map((r) => r.inline) : undefined,
        styleReferenceDataUrls: supportsStyleAnchor ? refs.map((r) => r.dataUrl) : undefined,
        allowGeminiLlmFallback: useGeminiFallback,
      });
      if (aiRes.dataUrl) {
        return { dataUrl: aiRes.dataUrl, source: 'ai' };
      }
      lastError = aiRes.error;
    } catch (err) {
      lastError = err instanceof Error ? err.message : '生图请求异常';
      console.warn('[image-provider]', lastError);
    }
  }

  let svg: string;
  if (params.kind === 'cover-bg') {
    svg = buildMasterCoverArtSvg(params.designSystem, params.seed || 'cover');
  } else if (params.kind === 'content-bg') {
    svg = buildMasterContentArtSvg(params.designSystem, params.seed || 'content');
  } else {
    svg = buildEditorialIllustrationSvg(
      params.designSystem,
      params.prompt || params.seed || 'strategy',
      params.variantIndex ?? 0,
    );
  }

  return {
    dataUrl: svgToDataUrl(svg),
    source: 'procedural',
    ...(lastError ? { error: lastError } : {}),
  };
}

function buildArchetypeArtDirection(slide: SlideSpec): string {
  switch (slide.archetype) {
    case 'hero-cover':
      return 'Cinematic widescreen cover slide: bold left-aligned display headline with generous breathing room, authentic topic-grounded hero visual on the right, clean minimalist bottom highlights strip.';
    case 'section-divider':
      return 'Editorial chapter transition slide: oversized minimalist chapter number and bold section title on the left, atmospheric topic-grounded visual on the right, generous negative space.';
    case 'agenda-roadmap':
      return 'Executive agenda slide: full-width numbered editorial columns (01, 02, 03, 04...) separated by crisp hairline rules over calm negative space.';
    case 'bento-grid':
      return 'Balanced full-width Bento grid layout: clean structured cards with refined tonal surfaces, subtle borders, and crisp hierarchy over calm negative space.';
    case 'split-editorial':
      return 'Split editorial keynote slide: structured insights with thin dividers on the left half, fresh slide-specific studio artwork on the right half.';
    case 'magazine-asymmetric':
      return 'Editorial asymmetric spread: striking fresh visual on the left (42%), oversized typographic numeral and sharp insight rows on the right (58%).';
    case 'fullbleed-visual':
      return 'Full-bleed cinematic visual slide: edge-to-edge photography/artwork with smooth directional contrast scrim, bold headline, and borderless floating highlights along the lower area.';
    case 'big-metrics':
      return 'Executive KPI showcase spanning full content width: 3–4 oversized bold hero numbers in clean symmetric cards or hairline-separated columns over calm negative space.';
    case 'timeline-flow':
      return 'Horizontal milestone timeline spanning full content width: crisp phase badges connected by a subtle line with structured milestone columns over calm negative space.';
    case 'process-pillars':
      return 'Architectural methodology pillars spanning full content width: 3–4 clean vertical columns crowned by thin accent bars and structured points over calm negative space.';
    case 'quote-spotlight':
      return 'Editorial quote spotlight: vast serene negative space, oversized typographic quote mark, expressive statement and attribution.';
    case 'closing-cta':
      return 'Executive closing slide: bold final statement with warm ambient lighting and 2–3 clean next-step columns along the lower band over calm negative space.';
    default:
      return 'Editorial keynote-grade presentation slide with balanced full-width whitespace and sharp typographic hierarchy.';
  }
}

export function buildFullSlideVisualPrompt(params: GenerateFullSlideImageParams): string {
  const { slide, designSystem, language, isCoverOrDivider } = params;
  const { palette } = designSystem;
  const langName = language === 'en-US' ? 'English' : 'Simplified Chinese (简体中文)';
  const polarity = designSystem.isDark ? 'dark studio theme' : 'bright editorial light theme';

  const refCount = collectUniqueRasterReferences(
    params.styleReferenceDataUrl,
    params.styleReferenceDataUrls,
    10,
  ).length;

  const itemsSummary = (slide.items || [])
    .slice(0, 5)
    .map((it, idx) => {
      const parts = [
        `${idx + 1}.`,
        it.tag ? `[${it.tag}]` : '',
        it.value ? `${it.value}${it.unit || ''}` : '',
        it.title,
        it.description ? `— ${it.description}` : '',
        it.bullets && it.bullets.length > 0 ? `(${it.bullets.slice(0, 3).join('; ')})` : '',
      ].filter(Boolean);
      return parts.join(' ');
    })
    .join('\n');

  const marginRule = isCoverOrDivider
    ? 'Keep outer edges clean without page numbers, watermarks, or footer bars.'
    : 'MASTER MARGIN RULE: Keep the TOP 48px (top 7%) and BOTTOM 40px (bottom 6%) strips completely clean with smooth continuous background texture (headers, footers, and page numbers are overlaid separately as native vector layers).';

  const styleAnchorBlock =
    refCount >= 2
      ? `DUAL-ANCHOR STYLE REQUIREMENT: Inherit the attached references' unified color palette, studio lighting warmth, and card material craft, keeping any shared deck assets consistent while composing a fresh full-width slide layout.`
      : refCount === 1
        ? `STYLE ANCHOR REQUIREMENT: Match the attached style anchor's color palette, ambient lighting temperature, and surface material craft while composing a fresh full-width slide layout.`
        : '';

  const rhythmBlock = params.previousArchetype
    ? `LAYOUT RHYTHM CONTRAST RULE: Shift focal gravity and layout rhythm away from the previous "${params.previousArchetype}" slide while keeping unified visual DNA.`
    : '';

  const sharedAssetBlock =
    params.sharedAssetHints && params.sharedAssetHints.length > 0
      ? `Shared Deck Entities on this slide: ${params.sharedAssetHints
          .map((a) => `[${a.id}] ${a.label}${a.prompt ? ` (${a.prompt})` : ''}`)
          .join('; ')}.`
      : '';

  const topicSubjectBlock = buildTopicVisualSubjectRule(params.deckTitle, designSystem, {
    slide,
    role:
      slide.archetype === 'hero-cover'
        ? 'cover'
        : slide.archetype === 'closing-cta'
          ? 'closing'
          : 'content',
  });

  return [
    styleAnchorBlock,
    `Create a 16:9 widescreen, keynote-grade presentation slide image.`,
    `Visual Direction: ${designSystem.visualMood}. Theme polarity: ${polarity}. Palette (color reference only): bg ${palette.bg}, surface ${palette.surface}, text ${palette.textPrimary}, accents ${palette.accent} / ${palette.accentAlt}.`,
    topicSubjectBlock,
    `Layout Archetype: ${buildArchetypeArtDirection(slide)}`,
    rhythmBlock,
    sharedAssetBlock,
    `Typography & Language: Render all text crisply in ${langName} with clean modern typography and clear negative space around text blocks.`,
    `Exact Slide Copy to Render:`,
    `- Main Headline: "${slide.title}"`,
    slide.subtitle ? `- Subtitle: "${slide.subtitle}"` : '',
    itemsSummary ? `- Structured Points / Cards:\n${itemsSummary}` : '',
    slide.takeaway ? `- Bottom Takeaway Callout (above the reserved bottom 40px safe zone): "${slide.takeaway}"` : '',
    marginRule,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function generateFullSlideVisualImage(
  params: GenerateFullSlideImageParams,
  config: AiProviderConfig,
): Promise<ImageProviderResult> {
  if (!hasExternalImageProvider(config)) {
    return { dataUrl: null, error: '未配置外部生图 API Key' };
  }

  const refs = collectUniqueRasterReferences(
    params.styleReferenceDataUrl,
    params.styleReferenceDataUrls,
    10,
  );
  const isSeedreamPrimary =
    config.imageProvider === 'openai-compat' &&
    isSeedreamEndpoint(config.imageModel, config.imageBaseUrl);
  const providerAttachesStyleRef = Boolean(
    refs.length > 0 &&
      (config.imageProvider === 'gemini' ||
        isSeedreamPrimary ||
        (config.imageProvider === 'procedural' && canUseGeminiImageEdit(config))),
  );
  const prompt = buildFullSlideVisualPrompt({
    ...params,
    styleReferenceDataUrl: providerAttachesStyleRef ? params.styleReferenceDataUrl : undefined,
    styleReferenceDataUrls: providerAttachesStyleRef ? refs.map((r) => r.dataUrl) : undefined,
  });

  try {
    return await runConfiguredImageProvider(prompt, 'cover-bg', config, {
      styleReferences: providerAttachesStyleRef ? refs.map((r) => r.inline) : undefined,
      styleReferenceDataUrls: providerAttachesStyleRef ? refs.map((r) => r.dataUrl) : undefined,
      rawPrompt: true,
      allowGeminiLlmFallback: true,
    });
  } catch (err) {
    return {
      dataUrl: null,
      error: err instanceof Error ? err.message : '高定视觉成片生成异常',
    };
  }
}

export async function removeTextFromImageViaGemini(
  imageDataUrlOrBase64: string,
  config: AiProviderConfig,
  options?: {
    preserveMargins?: boolean;
    force16x9Aspect?: boolean;
    paletteBgHex?: string;
    imageSize?: '4K' | '2K' | '1K';
    timeoutMs?: number;
  },
): Promise<ImageProviderResult> {
  const inline = normalizeRasterInput(imageDataUrlOrBase64);
  if (!inline) {
    return { dataUrl: null, error: '输入图片不是有效的位图格式，无法执行图生图擦字' };
  }

  const creds = resolveGeminiImageCredentials(config, true);
  if (!creds) {
    return { dataUrl: null, error: '未配置 Gemini API Key，无法执行图生图无痕擦字' };
  }

  const use16x9 = Boolean(options?.force16x9Aspect);
  const framingHeader = use16x9
    ? 'Edit the attached 16:9 presentation slide image with surgical precision:'
    : 'Edit the attached presentation slide / poster image with surgical precision (strictly preserving its exact original aspect ratio and dimensions):';

  const editPrompt = [
    framingHeader,
    options?.preserveMargins && options.paletteBgHex
      ? `Color Reference (never render hex codes as text): margin tone ${options.paletteBgHex}.`
      : '',
    'Erase all text (headlines, subtitles, characters, numbers, badges, captions, footers, page numbers) and any floating UI overlays, translucent boxes, or callout panels sitting over the scene.',
    'Seamlessly inpaint the underlying scene artwork, background texture, gradients, ambient lighting, shadows, and illustrations so only the clean unobstructed backdrop remains.',
    'Preserve 1:1 visual consistency with the original reference — exact silhouette, pose, proportions, framing, camera angle, lighting, palette, surface materials, and art style — sharpening existing edges cleanly without redesign or added elements.',
    options?.preserveMargins
      ? 'Keep the top 7% and bottom 6% strips clean and continuous in the reference margin tone.'
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    return await generateViaGemini(editPrompt, 'cover-bg', config, {
      referenceImages: [inline],
      aspectRatio: use16x9 ? '16:9' : 'match-input',
      imageSize: options?.imageSize ?? '2K',
      rawPrompt: true,
      allowLlmKeyFallback: true,
      timeoutMs: options?.timeoutMs ?? 95000,
    });
  } catch (err) {
    return {
      dataUrl: null,
      error: err instanceof Error ? err.message : 'Gemini 图生图擦字请求异常',
    };
  }
}

export function canUseI2IAssetExtraction(config: AiProviderConfig): boolean {
  if (canUseGeminiImageEdit(config)) return true;
  return Boolean(
    config.imageProvider === 'openai-compat' &&
      config.imageApiKey?.trim() &&
      isSeedreamEndpoint(config.imageModel, config.imageBaseUrl),
  );
}

/**
 * Layer-0 Clean Textured-Frame Plate Generator (via I2I):
 * Preserves the slide's decorative outer textured perimeter frame, empty top title plaque/banner, and
 * clean solid/matte inner content board while erasing 100% of all text, characters, icons, grids,
 * circuits, and foreground visual scenes so every foreground layer can be rebuilt cleanly and editably.
 */
export async function generateCleanTexturedFramePlateViaI2I(
  params: {
    referenceImageDataUrl: string;
    innerBoardFillHex?: string;
    innerBoardBox?: { x: number; y: number; w: number; h: number };
    keepTopPlaqueEmpty?: boolean;
    preserveCoverScene?: boolean;
    imageSize?: '4K' | '2K' | '1K';
    timeoutMs?: number;
  },
  config: AiProviderConfig,
): Promise<ImageProviderResult> {
  const inline = normalizeRasterInput(params.referenceImageDataUrl);
  if (!inline) {
    return { dataUrl: null, error: '参考图不是有效的位图格式，无法生成干净画框底板' };
  }

  const paletteHeader = params.innerBoardFillHex
    ? `Color Reference (never render hex codes as text): inner board fill ${params.innerBoardFillHex}.`
    : '';
  const boardHint = params.innerBoardBox
    ? `Keep the inner rectangular content board at [x=${params.innerBoardBox.x}, y=${params.innerBoardBox.y}, w=${params.innerBoardBox.w}, h=${params.innerBoardBox.h}] completely flat, clean, and empty in its reference fill tone with crisp inner edges.`
    : 'Keep the entire inner rectangular content board completely flat, clean, and empty in its original reference fill tone.';

  const prompt = params.preserveCoverScene
    ? [
        'Edit the attached 16:9 presentation slide with pixel-aligned precision:',
        'Erase all text, titles, subtitles, badges, banners, captions, and any floating UI pill/card frames or translucent boxes sitting over the scene background.',
        'Seamlessly reconstruct the continuous underlying scene artwork, background atmosphere, foreground subjects, and any decorative outer perimeter frame behind the erased overlays.',
        'Preserve 1:1 silhouette, proportions, composition, colors, framing, and art style pixel-aligned, sharpening existing edges cleanly without redesign or added text.',
      ].join('\n')
    : [
        'Edit the attached 16:9 presentation slide with pixel-aligned precision to create a clean empty frame plate (Layer 0):',
        paletteHeader,
        '1. Preserve 1:1 in exact position, silhouette, proportions, colors, and original art style: the decorative outer perimeter border/frame and any empty top title plaque/banner shape, cleanly restoring any frame edge overlapped by foreground elements.',
        `2. ${boardHint}`,
        '3. Erase all text, headlines, bullet copy, cards, icons, diagrams, tables, foreground subjects, and inset images from inside the content board and inside any top title plaque.',
        '4. Preserve 1:1 geometry and original art style, sharpening existing edges cleanly without redesign, residual glyphs, or added objects.',
      ]
        .filter(Boolean)
        .join('\n');

  try {
    if (canUseGeminiImageEdit(config)) {
      return await generateViaGemini(prompt, 'cover-bg', config, {
        referenceImages: [inline],
        aspectRatio: '16:9',
        imageSize: params.imageSize ?? '2K',
        rawPrompt: true,
        allowLlmKeyFallback: true,
        timeoutMs: params.timeoutMs ?? 100000,
      });
    }
    if (
      config.imageProvider === 'openai-compat' &&
      config.imageApiKey?.trim() &&
      isSeedreamEndpoint(config.imageModel, config.imageBaseUrl)
    ) {
      const normalizedRefDataUrl = `data:${inline.mimeType};base64,${inline.data}`;
      return await generateViaOpenAiCompat(prompt, 'cover-bg', config, {
        referenceDataUrls: [normalizedRefDataUrl],
        highRes: params.imageSize !== '1K',
        ...(params.imageSize === '4K' ? { preferredSize: '4K' } : {}),
        timeoutMs: params.timeoutMs ?? 95000,
      });
    }
    return { dataUrl: null, error: '当前生图通道不支持图生图干净画框底板生成' };
  } catch (err) {
    return {
      dataUrl: null,
      error: err instanceof Error ? err.message : '干净画框底板生成请求异常',
    };
  }
}

/**
 * Image-to-Image Bitmap Asset Sheet Extractor:
 * Given a PPT reference slide image containing illustrations, portraits, small pixel/illustrated icons,
 * or inset photos, generates a pure solid-white (#FFFFFF) sprite sheet containing ONLY those clean
 * bitmap assets (zero slide text, zero UI card boxes, wide white margins) so each asset can be cropped
 * cleanly and placed at its exact matching position on the editable PPT slide.
 */
export async function generateBitmapAssetSheetViaI2I(
  params: {
    referenceImageDataUrl: string;
    deckTitle?: string;
    slideTitle?: string;
    sheetKind?: 'illustrations' | 'small-icons';
    imageSize?: '4K' | '2K' | '1K';
    timeoutMs?: number;
    assetDescriptions?: Array<{
      id?: string;
      kind?: string;
      description: string;
      x: number;
      y: number;
      w: number;
      h: number;
      repeatCount?: number;
      keepSlotFrame?: boolean;
    }>;
    regionHints?: Array<{ x: number; y: number; w: number; h: number }>;
    excludeRegions?: Array<{ x: number; y: number; w: number; h: number }>;
  },
  config: AiProviderConfig,
): Promise<ImageProviderResult> {
  const inline = normalizeRasterInput(params.referenceImageDataUrl);
  if (!inline) {
    return { dataUrl: null, error: '参考图不是有效的位图格式，无法提取位图素材图' };
  }

  const quadOf = (b: { x: number; y: number; w: number; h: number }): string => {
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    const v = cy < 260 ? 'top' : cy > 460 ? 'bottom' : 'middle';
    const h = cx < 440 ? 'left' : cx > 840 ? 'right' : 'center';
    return v === 'middle' && h === 'center' ? 'center' : `${v}-${h}`;
  };
  const isOpaqueRect = (k?: string): boolean =>
    k === 'real-photo' || k === 'scene-panel' || k === 'photo' || k === 'scene-photo';

  const assets = params.assetDescriptions || [];
  const isSmallIconSheet = params.sheetKind === 'small-icons';
  const isOpaqueOnlySheet =
    assets.length > 0 && !isSmallIconSheet && assets.every((a) => isOpaqueRect(a.kind) && !a.keepSlotFrame);
  const hasKeepSlotFrame = assets.some((a) => Boolean(a.keepSlotFrame));
  const hasRepeatAsset = assets.some((a) => Boolean(a.repeatCount && a.repeatCount > 1));
  const hasOpaqueAsset = assets.some((a) => isOpaqueRect(a.kind));
  const hasCutoutAsset = assets.length === 0 || assets.some((a) => !isOpaqueRect(a.kind) || Boolean(a.keepSlotFrame));

  const assetListSummary =
    assets.length > 0
      ? `Extract EXACTLY these ${assets.length} asset(s) (1280x720):\n${assets
          .slice(0, 12)
          .map((a, idx) => {
            const tags = [
              a.keepSlotFrame
                ? '[keep-frame]'
                : isOpaqueRect(a.kind) && !isOpaqueOnlySheet
                  ? '[opaque full-bleed rect]'
                  : '',
              a.repeatCount && a.repeatCount > 1 ? `[repeated ${a.repeatCount}x — 1 master]` : '',
            ].filter(Boolean);
            return `  ${idx + 1}. ${a.description} (${quadOf(a)}, [x=${a.x}, y=${a.y}, w=${a.w}, h=${a.h}])${tags.length ? ` ${tags.join(' ')}` : ''}`;
          })
          .join('\n')}`
      : '';
  const fmtBoxes = (boxes: Array<{ x: number; y: number; w: number; h: number }>, max: number) =>
    boxes.slice(0, max).map((r) => `${quadOf(r)} [x=${r.x}, y=${r.y}, w=${r.w}, h=${r.h}]`).join(', ');
  const regionSummary =
    !assetListSummary && params.regionHints?.length
      ? `Target region(s) (1280x720): ${fmtBoxes(params.regionHints, 10)}.`
      : '';
  const excludeSummary = params.excludeRegions?.length
    ? `Skip already-placed region(s): ${fmtBoxes(params.excludeRegions, 6)}.`
    : '';

  const fidelityRule =
    '4. 1:1 FIDELITY: Keep exact silhouette, pose, proportions, palette, lighting, and original art style while seamlessly restoring occluded areas. Sharpen edges only to remove JPEG blur/compression artifacts — NO redesign, NO style shift.';
  const sheetPrompt = (
    isOpaqueOnlySheet
      ? [
          'From the attached 16:9 slide reference, generate a high-res 16:9 asset sheet on pure flat white (#FFFFFF) containing ONLY the rectangular visual panel(s) listed below:',
          assetListSummary,
          excludeSummary,
          'RULES:',
          '1. Render each panel as a 100% solid full-bleed opaque rectangle to all 4 sharp corners (preserve bright skies/walls/highlights verbatim inside the rectangle; never carve white notches or cut out subjects).',
          '2. Seamlessly inpaint regions occluded by overlapping cards, shapes, or slide text; leave zero slide typography, headlines, or UI overlays on any tile.',
          '3. Separate tiles by wide pure #FFFFFF gaps (>=44px) with zero captions, numbers, or sheet borders.',
          fidelityRule,
        ]
      : [
          `From the attached 16:9 slide reference, generate a high-res 16:9 sprite sheet on pure flat white (#FFFFFF) containing ONLY the standalone illustrations${isSmallIconSheet ? ' and small decorative icons' : '/photos'}:`,
          assetListSummary,
          regionSummary,
          excludeSummary,
          'RULES:',
          '1. Exclude all slide typography, headlines, bullets, numbers, headers, footers, page frames, tables, and page backgrounds; zero labels or borders on the #FFFFFF sheet.',
          `2. Separate assets by wide pure #FFFFFF gaps (>=44px).${hasRepeatAsset ? ' Draw ONLY ONE clean master copy for repeated identical items.' : ''}`,
          [
            hasCutoutAsset ? '3. Isolate freeform illustrations/icons cleanly on #FFFFFF with crisp contours (no drop shadows or soft haze).' : '3.',
            hasKeepSlotFrame ? 'Keep styled square slot frames intact for [keep-frame] items.' : '',
            hasOpaqueAsset ? 'Output rectangular photo/scene panels as 100% solid full-bleed opaque rectangles to all 4 corners, seamlessly inpainting occluded areas.' : '',
          ].filter(Boolean).join(' '),
          fidelityRule,
        ]
  )
    .filter(Boolean)
    .join('\n');

  try {
    if (canUseGeminiImageEdit(config)) {
      return await generateViaGemini(sheetPrompt, 'cover-bg', config, {
        referenceImages: [inline],
        aspectRatio: '16:9',
        imageSize: params.imageSize ?? '2K',
        rawPrompt: true,
        allowLlmKeyFallback: true,
        timeoutMs: params.timeoutMs ?? 100000,
      });
    }
    if (
      config.imageProvider === 'openai-compat' &&
      config.imageApiKey?.trim() &&
      isSeedreamEndpoint(config.imageModel, config.imageBaseUrl)
    ) {
      const normalizedRefDataUrl = `data:${inline.mimeType};base64,${inline.data}`;
      return await generateViaOpenAiCompat(sheetPrompt, 'cover-bg', config, {
        referenceDataUrls: [normalizedRefDataUrl],
        highRes: params.imageSize !== '1K',
        ...(params.imageSize === '4K' ? { preferredSize: '4K' } : {}),
        timeoutMs: params.timeoutMs ?? 95000,
      });
    }
    return { dataUrl: null, error: '当前生图通道不支持图生图素材提取' };
  } catch (err) {
    return {
      dataUrl: null,
      error: err instanceof Error ? err.message : '图生图位图素材提取请求异常',
    };
  }
}

export async function testImageConnection(
  config: AiProviderConfig,
): Promise<{ ok: boolean; model: string; previewDataUrl?: string; error?: string }> {
  if (config.imageProvider === 'procedural') {
    return { ok: true, model: 'procedural' };
  }

  const defaultModels: Record<Exclude<AiProviderConfig['imageProvider'], 'procedural'>, string> = {
    gemini: 'gemini-nano-banana-2.1',
    'openai-compat': 'dall-e-3',
    dashscope: 'wanx2.1-t2i-turbo',
  };
  const resolvedModel = config.imageModel || defaultModels[config.imageProvider];

  try {
    const res = await runConfiguredImageProvider(
      'Minimalist dark obsidian architectural light wave, strictly no text',
      'cover-bg',
      config,
    );
    if (res.dataUrl) {
      return { ok: true, model: resolvedModel, previewDataUrl: res.dataUrl };
    }
    return {
      ok: false,
      model: resolvedModel,
      error: res.error || '生图接口未返回有效图片数据',
    };
  } catch (err) {
    return {
      ok: false,
      model: resolvedModel,
      error: err instanceof Error ? err.message : '生图连通性测试失败',
    };
  }
}

function resolveDedicatedAssetProvider(
  config: AiProviderConfig,
): {
  kind: 'seedream' | 'openai-image' | null;
  baseUrl: string;
  apiKey: string;
  model: string;
} {
  const provider = config.assetProvider || 'auto';
  const model = (config.assetModel || '').trim();
  const baseUrl = normalizeUrl(config.assetBaseUrl || '');
  const assetKey = (config.assetApiKey || '').trim();

  if (
    provider === 'seedream' ||
    (provider === 'auto' && (/seedream/i.test(model) || baseUrl.includes('volces.com')))
  ) {
    const key =
      assetKey ||
      (config.imageProvider === 'openai-compat' ? config.imageApiKey.trim() : '') ||
      (config.llmBaseUrl.includes('volces.com') ? config.llmApiKey.trim() : '');
    if (!key) {
      return { kind: null, baseUrl: '', apiKey: '', model: '' };
    }
    return {
      kind: 'seedream',
      baseUrl: baseUrl || normalizeUrl(config.imageBaseUrl || '') || 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: key,
      model: model || 'doubao-seedream-5-5-261028',
    };
  }

  if (provider === 'openai-image') {
    const key =
      assetKey ||
      (config.imageProvider === 'openai-compat' ? config.imageApiKey.trim() : '') ||
      (config.llmBaseUrl.includes('api.openai.com') ? config.llmApiKey.trim() : '');
    if (!key) {
      return { kind: null, baseUrl: '', apiKey: '', model: '' };
    }
    return {
      kind: 'openai-image',
      baseUrl: baseUrl || normalizeUrl(config.imageBaseUrl || '') || 'https://api.openai.com/v1',
      apiKey: key,
      model: model || 'gpt-image-2.6-sunburst',
    };
  }

  if (provider === 'auto' && assetKey) {
    return {
      kind: 'openai-image',
      baseUrl: baseUrl || normalizeUrl(config.imageBaseUrl || '') || 'https://api.openai.com/v1',
      apiKey: assetKey,
      model: model || 'gpt-image-2.6-sunburst',
    };
  }

  return { kind: null, baseUrl: '', apiKey: '', model: '' };
}

export function hasNativeTransparentAssetProvider(config: AiProviderConfig): boolean {
  return resolveDedicatedAssetProvider(config).kind !== null;
}

export async function ensureTrueTransparentPng(dataUrl: string): Promise<{
  dataUrl: string;
  wasTrueTransparent: boolean;
  fixedViaFallback: boolean;
  detectedCheckerboard: boolean;
}> {
  if (!dataUrl || dataUrl.startsWith('data:image/svg+xml')) {
    return {
      dataUrl,
      wasTrueTransparent: true,
      fixedViaFallback: false,
      detectedCheckerboard: false,
    };
  }
  try {
    const checked = await verifyAndFixAlphaViaPython(dataUrl);
    return {
      dataUrl: checked.dataUrl || dataUrl,
      wasTrueTransparent: checked.wasTrueTransparent,
      fixedViaFallback: checked.fixedViaFallback,
      detectedCheckerboard: checked.detectedCheckerboard,
    };
  } catch {
    return {
      dataUrl,
      wasTrueTransparent: true,
      fixedViaFallback: false,
      detectedCheckerboard: false,
    };
  }
}

async function generateTransparentAssetViaGeminiMatting(
  params: {
    prompt: string;
    refs: Array<{ dataUrl: string; inline: InlineRasterImage }>;
    designSystem: DesignSystem;
  },
  config: AiProviderConfig,
): Promise<{
  dataUrl: string | null;
  source: 'gemini-diff-matte' | 'gemini-solid-matte' | 'none';
  alphaFallbackApplied?: boolean;
  detectedCheckerboard?: boolean;
  mattingMethod?: 'difference-matting' | 'high-contrast-solid-fallback' | 'single-pass-solid';
  error?: string;
}> {
  const styleRefLine =
    params.refs.length > 0
      ? 'Strictly inherit the color grading, material craftsmanship, and studio lighting aesthetic of the attached reference image(s) without copying any text, cards, or layout.'
      : '';

  // Pass 1: Isolated single foreground object centered over pure flat #FFFFFF white backdrop
  const whitePrompt = [
    styleRefLine,
    `Render ONE isolated, centered studio-lit foreground 3D/illustration visual asset: ${params.prompt}.`,
    `Aesthetic mood: ${params.designSystem.visualMood}.`,
    `STRICT ISOLATION RULES: Place the single object cleanly centered over a 100% pure uniform flat solid #FFFFFF white background with generous >=18% empty white margin on all 4 sides.`,
    `ZERO cast drop shadow on the floor, ZERO ground plane, ZERO frame/border/card, ZERO background scenery, ZERO text, ZERO letters, ZERO numbers, ZERO watermarks.`,
  ]
    .filter(Boolean)
    .join(' ');

  const whiteRes = await generateViaGemini(whitePrompt, 'editorial-illustration', config, {
    referenceImages: params.refs.length > 0 ? params.refs.slice(0, 3).map((r) => r.inline) : undefined,
    aspectRatio: '1:1',
    rawPrompt: true,
    allowLlmKeyFallback: true,
    timeoutMs: 65000,
  });

  if (!whiteRes.dataUrl) {
    return {
      dataUrl: null,
      source: 'none',
      error: whiteRes.error || 'Gemini 透明资产白底首图生成失败',
    };
  }

  const whiteInline = parseRasterDataUrl(whiteRes.dataUrl);
  if (whiteInline) {
    // Pass 2: Surgical pixel-aligned background swap (#FFFFFF -> #000000) for exact Porter-Duff Difference Matting
    const blackEditPrompt =
      'Edit the attached 1:1 studio object image with surgical pixel alignment: keep the foreground object 100% IDENTICAL in exact position, scale, silhouette, colors, and lighting, and replace ONLY the pure white #FFFFFF background with a 100% pure uniform flat solid #000000 black background. Do NOT move, zoom, crop, re-pose, or alter the object, and add ZERO text or floor shadows.';

    try {
      const blackRes = await generateViaGemini(blackEditPrompt, 'editorial-illustration', config, {
        referenceImages: [whiteInline],
        aspectRatio: 'match-input',
        rawPrompt: true,
        allowLlmKeyFallback: true,
        timeoutMs: 65000,
      });

      if (blackRes.dataUrl) {
        const matte = await differenceMatteRgbaViaPython({
          whiteBgBase64: whiteRes.dataUrl,
          blackBgBase64: blackRes.dataUrl,
        });
        if (matte.dataUrl) {
          return {
            dataUrl: matte.dataUrl,
            source:
              matte.method === 'difference-matting'
                ? 'gemini-diff-matte'
                : 'gemini-solid-matte',
            alphaFallbackApplied: true,
            detectedCheckerboard: false,
            mattingMethod: matte.method,
          };
        }
      }
    } catch (err) {
      console.warn(
        '[image-provider:gemini-diff-matte] Pass 2 difference matting fell back to high-contrast solid matting:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  // Fallback: single-pass high-contrast solid white flood-fill RGBA removal via verifyAndFixAlphaViaPython
  const verified = await ensureTrueTransparentPng(whiteRes.dataUrl);
  return {
    dataUrl: verified.dataUrl,
    source: 'gemini-solid-matte',
    alphaFallbackApplied: true,
    detectedCheckerboard: verified.detectedCheckerboard,
    mattingMethod: 'single-pass-solid',
  };
}

export async function generateTransparentAsset(
  params: {
    prompt: string;
    referenceImageDataUrl?: string;
    referenceImageDataUrls?: string[];
    designSystem: DesignSystem;
    allowGeminiMatting?: boolean;
  },
  config: AiProviderConfig,
): Promise<{
  dataUrl: string | null;
  source: 'seedream' | 'openai-image' | 'gemini-diff-matte' | 'gemini-solid-matte' | 'none';
  alphaFallbackApplied?: boolean;
  detectedCheckerboard?: boolean;
  mattingMethod?: 'difference-matting' | 'high-contrast-solid-fallback' | 'single-pass-solid';
  error?: string;
}> {
  const refs = collectUniqueRasterReferences(
    params.referenceImageDataUrl,
    params.referenceImageDataUrls,
    10,
  );
  const resolved = resolveDedicatedAssetProvider(config);
  if (!resolved.kind) {
    if (params.allowGeminiMatting !== false && canUseGeminiImageEdit(config)) {
      try {
        return await generateTransparentAssetViaGeminiMatting(
          { prompt: params.prompt, refs, designSystem: params.designSystem },
          config,
        );
      } catch (err) {
        return {
          dataUrl: null,
          source: 'none',
          error: err instanceof Error ? err.message : 'Gemini 双底差异抠图异常',
        };
      }
    }
    return {
      dataUrl: null,
      source: 'none',
      error: '未配置 Seedream / GPT-Image 透明前景引擎或 Gemini Key',
    };
  }

  const endpoint = `${resolved.baseUrl}/images/generations`;
  const cleanPrompt = [
    refs.length >= 2
      ? 'Strictly match the exact 3D material finish, studio lighting direction, and rendering aesthetic of the attached slide context and reference asset style anchor'
      : refs.length === 1
        ? 'Strictly match the exact 3D material finish, studio lighting direction, and rendering aesthetic of the attached reference asset style anchor'
        : '',
    params.prompt,
    params.designSystem.visualMood,
    'isolated single foreground visual asset on pure transparent background, crisp edges, no text, no watermark',
  ]
    .filter(Boolean)
    .join(', ');

  const isGptImg = resolved.kind === 'openai-image' && isOpenAiGptImageFamily(resolved.model);
  const body: Record<string, unknown> = {
    model: resolved.model,
    prompt: cleanPrompt,
    n: 1,
    size: '1024x1024',
    background: 'transparent',
    output_format: 'png',
    ...(isGptImg ? {} : { response_format: 'b64_json' }),
  };

  if (resolved.kind === 'seedream' && refs.length > 0) {
    body.image = refs.map((r) => r.dataUrl).slice(0, 10);
  }

  try {
    const res = await fetchImageJsonWithRetry<{
      data?: Array<{ b64_json?: string; url?: string }>;
    }>(
      () =>
        fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${resolved.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(55000),
        }),
      { logTag: 'image-provider:transparent-asset' },
    );

    if (!res.ok) {
      return {
        dataUrl: null,
        source: 'none',
        error: `透明素材生成报错 (${res.status}): ${res.rawText.slice(0, 220)}`,
      };
    }

    const data = res.data;
    const first = data?.data?.[0];
    let rawDataUrl: string | null = null;
    if (first?.b64_json) {
      rawDataUrl = `data:image/png;base64,${first.b64_json}`;
    } else if (first?.url) {
      rawDataUrl = await fetchImageUrlAsDataUrl(first.url);
    }

    if (!rawDataUrl) {
      return { dataUrl: null, source: 'none', error: '透明素材接口未返回有效图片' };
    }

    const verified = await ensureTrueTransparentPng(rawDataUrl);
    return {
      dataUrl: verified.dataUrl,
      source: resolved.kind,
      alphaFallbackApplied: verified.fixedViaFallback,
      detectedCheckerboard: verified.detectedCheckerboard,
    };
  } catch (err) {
    return {
      dataUrl: null,
      source: 'none',
      error: err instanceof Error ? err.message : '透明素材生成请求异常',
    };
  }
}

export async function generateVectorIconSvg(
  params: { description: string; colorHex: string },
  config: AiProviderConfig,
): Promise<{ svgMarkup: string | null; source: 'gpt-image-svg' | 'none'; error?: string }> {
  const resolved = resolveDedicatedAssetProvider(config);
  if (
    resolved.kind !== 'openai-image' ||
    !isGptImage26Model(resolved.model)
  ) {
    return { svgMarkup: null, source: 'none' };
  }

  try {
    const res = await fetchImageJsonWithRetry<{
      data?: Array<{ b64_json?: string; url?: string; svg?: string }>;
    }>(
      () =>
        fetch(`${resolved.baseUrl}/images/generations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${resolved.apiKey}`,
          },
          body: JSON.stringify({
            model: resolved.model,
            prompt: `Flat minimalist Swiss architectural vector icon representing ${params.description}, monochrome stroke and fill in ${params.colorHex}, clean viewBox="0 0 48 48", strictly no text`,
            n: 1,
            background: 'transparent',
            output_format: 'svg',
          }),
          signal: AbortSignal.timeout(45000),
        }),
      { logTag: 'image-provider:vector-svg' },
    );

    if (!res.ok) {
      return { svgMarkup: null, source: 'none', error: `SVG 矢量接口报错 (${res.status}): ${res.rawText.slice(0, 180)}` };
    }

    const data = res.data;
    const first = data?.data?.[0];
    let rawSvg = first?.svg || '';
    if (!rawSvg && first?.b64_json) {
      rawSvg = Buffer.from(first.b64_json, 'base64').toString('utf-8');
    } else if (!rawSvg && first?.url) {
      const svgRes = await fetch(first.url, { signal: AbortSignal.timeout(15000) });
      if (svgRes.ok) rawSvg = await svgRes.text();
    }

    const sanitized = sanitizeSvgMarkup(rawSvg);
    return sanitized
      ? { svgMarkup: sanitized, source: 'gpt-image-svg' }
      : { svgMarkup: null, source: 'none' };
  } catch (err) {
    return {
      svgMarkup: null,
      source: 'none',
      error: err instanceof Error ? err.message : 'SVG 生成异常',
    };
  }
}

export type StoryboardAspectRatio = '16:9' | '4:3' | '1:1' | '9:16' | '3:4';

export interface StoryboardGridLayout {
  rows: 1 | 2 | 3;
  cols: 1 | 2 | 3;
  totalCells: number;
  activeCells: number;
  emptyCells: number;
  aspectRatio: StoryboardAspectRatio;
  gridLabel: string;
  zhLabel: string;
}

export interface StoryboardGridBatchPlan {
  batchIndex: number;
  start: number;
  end: number;
  layout: StoryboardGridLayout;
}

/**
 * Resolves the tightest orthographic storyboard grid geometry for an exact slide count (1..9 slides per sheet)
 * so every active cell stays close to 16:9 (1.68..2.00) with ZERO phantom invented slides.
 */
export function resolveStoryboardGridLayout(slideCount: number): StoryboardGridLayout {
  const n = Math.max(1, Math.min(9, Math.round(slideCount || 1)));
  switch (n) {
    case 1:
      return { rows: 1, cols: 1, totalCells: 1, activeCells: 1, emptyCells: 0, aspectRatio: '16:9', gridLabel: '1x1', zhLabel: '单页蓝图' };
    case 2:
      return { rows: 2, cols: 1, totalCells: 2, activeCells: 2, emptyCells: 0, aspectRatio: '1:1', gridLabel: '2x1', zhLabel: '2×1 双页宫格' };
    case 3:
      return { rows: 3, cols: 1, totalCells: 3, activeCells: 3, emptyCells: 0, aspectRatio: '9:16', gridLabel: '3x1', zhLabel: '3×1 三页宫格' };
    case 4:
      return { rows: 2, cols: 2, totalCells: 4, activeCells: 4, emptyCells: 0, aspectRatio: '16:9', gridLabel: '2x2', zhLabel: '四宫格蓝图' };
    case 5:
      return { rows: 3, cols: 2, totalCells: 6, activeCells: 5, emptyCells: 1, aspectRatio: '4:3', gridLabel: '3x2', zhLabel: '3×2 五页宫格' };
    case 6:
      return { rows: 3, cols: 2, totalCells: 6, activeCells: 6, emptyCells: 0, aspectRatio: '4:3', gridLabel: '3x2', zhLabel: '六宫格蓝图' };
    case 7:
      return { rows: 3, cols: 3, totalCells: 9, activeCells: 7, emptyCells: 2, aspectRatio: '16:9', gridLabel: '3x3', zhLabel: '七页九宫格蓝图' };
    case 8:
      return { rows: 3, cols: 3, totalCells: 9, activeCells: 8, emptyCells: 1, aspectRatio: '16:9', gridLabel: '3x3', zhLabel: '八页九宫格蓝图' };
    default:
      return { rows: 3, cols: 3, totalCells: 9, activeCells: 9, emptyCells: 0, aspectRatio: '16:9', gridLabel: '3x3', zhLabel: '九宫格蓝图' };
  }
}

/**
 * Chunks any deck into the minimum number of reference sheets (ceil(N / 9), max 9 slides per sheet),
 * avoiding degenerate 1-slide tails (e.g. 10 -> 6+4 instead of 9+1) and eliminating unnecessary empty cells (12 -> 6+6).
 */
export function planStoryboardGridBatches(totalSlides: number): StoryboardGridBatchPlan[] {
  const total = Math.max(1, Math.round(totalSlides || 1));
  if (total <= 9) {
    return [{ batchIndex: 0, start: 0, end: total, layout: resolveStoryboardGridLayout(total) }];
  }

  const sheetCount = Math.ceil(total / 9);
  const sizes: number[] = [];
  let remaining = total;
  let sheetsLeft = sheetCount;

  while (sheetsLeft > 0) {
    if (sheetsLeft === 1) {
      sizes.push(remaining);
      break;
    }
    if (sheetsLeft === 2) {
      if (remaining === 10) {
        sizes.push(6, 4);
        break;
      }
      if (remaining === 12) {
        sizes.push(6, 6);
        break;
      }
    }
    const take = Math.min(9, remaining - (sheetsLeft - 1) * 2);
    sizes.push(Math.max(2, Math.min(9, take)));
    remaining -= sizes[sizes.length - 1];
    sheetsLeft--;
  }

  const batches: StoryboardGridBatchPlan[] = [];
  let cursor = 0;
  for (let i = 0; i < sizes.length; i++) {
    const count = sizes[i];
    batches.push({
      batchIndex: i,
      start: cursor,
      end: cursor + count,
      layout: resolveStoryboardGridLayout(count),
    });
    cursor += count;
  }
  return batches;
}

function resolveStoryboardAspectRatio(rows: number, cols: number, explicit?: StoryboardAspectRatio): StoryboardAspectRatio {
  if (explicit) return explicit;
  if (rows === 2 && cols === 1) return '1:1';
  if (rows === 3 && cols === 1) return '9:16';
  if (rows === 3 && cols === 2) return '4:3';
  if (rows === 2 && cols === 3) return '16:9';
  return '16:9';
}

function resolveOpenAiSizeForAspect(aspectRatio: StoryboardAspectRatio, isGptImg: boolean, isSeedream: boolean): string {
  switch (aspectRatio) {
    case '1:1':
      return isSeedream ? '2048x2048' : '1024x1024';
    case '9:16':
      return isSeedream ? '1440x2560' : isGptImg ? '1024x1536' : '1024x1792';
    case '3:4':
      return isSeedream ? '1728x2304' : isGptImg ? '1024x1536' : '1024x1792';
    case '4:3':
      return isSeedream ? '2304x1728' : isGptImg ? '1536x1024' : '1024x1024';
    default:
      return isSeedream ? '2560x1440' : isGptImg ? '1536x1024' : '1792x1024';
  }
}

function resolveDashScopeSizeForAspect(aspectRatio: StoryboardAspectRatio): string {
  switch (aspectRatio) {
    case '1:1':
      return '1024*1024';
    case '9:16':
      return '720*1280';
    case '3:4':
      return '768*1024';
    case '4:3':
      return '1024*768';
    default:
      return '1280*720';
  }
}

export interface GenerateStoryboardGridParams {
  deckTitle: string;
  slides: SlideSpec[];
  rows: 1 | 2 | 3;
  cols: 1 | 2 | 3;
  aspectRatio?: StoryboardAspectRatio;
  /** Number of active slide cells in this grid (defaults to slides.length when > 0, capped at rows*cols). */
  activeCells?: number;
  language: 'zh-CN' | 'en-US';
  contentDensity?: ContentDensity;
  designSystem: DesignSystem;
  imageSize?: '4K' | '2K' | '1K';
  /** Optional curated real-world web photographs pre-fetched for this topic (guides authentic photographic mood & subject fidelity). */
  referencePhotos?: Array<{
    cellIndex?: number;
    label: string;
    dataUrl: string;
    sourceUrl?: string;
    aspectHint?: 'landscape' | 'portrait' | 'square';
  }>;
  /** Continuation batch (slides 10+) style lock anchors from Batch 0 so palette, header/footer chrome, & visual mood remain 100% unified. */
  styleAnchorDataUrl?: string;
  contentAnchorDataUrl?: string;
  isContinuationBatch?: boolean;
  /** 0-based global slide index of Cell 0 in this batch (for sequential footer numbering across multi-batch grids). */
  slideNumberOffset?: number;
  /** Total slide count across the entire deck (for sequential footer totals). */
  totalDeckSlides?: number;
}

function isSerifTypographyPreferred(ds: DesignSystem): boolean {
  const probe = `${ds.typography?.editorialFont || ''} ${ds.typography?.headingFont || ''}`;
  if (/serif|song|宋体|明体|仿宋|楷|georgia|garamond|playfair|baskerville|times|didot|bodoni/i.test(probe)) {
    return true;
  }
  return false;
}

function describeCellCompositionChoreography(
  archetype: SlideArchetype,
  cellIdx: number,
  ds: DesignSystem,
  roleFlags: {
    isCover: boolean;
    isClosing: boolean;
    preferSerif: boolean;
    includeRunningHeader?: boolean;
    itemCount?: number;
    customComposition?: string;
    isVerticalStack?: boolean;
  },
): string {
  const headlineVoice = roleFlags.preferSerif ? 'expressive editorial serif headline' : 'bold modern display headline';
  const bespokeComp = roleFlags.customComposition?.trim();
  const itemCount = roleFlags.itemCount ?? 0;
  const isStructuralArch =
    archetype === 'timeline-flow' ||
    archetype === 'process-pillars' ||
    archetype === 'big-metrics' ||
    archetype === 'data-chart' ||
    archetype === 'comparison-matrix';

  if (archetype === 'agenda-roadmap' && !roleFlags.isCover && !roleFlags.isClosing) {
    return bespokeComp
      ? `EDITORIAL AGENDA & CHAPTER DIRECTORY (${bespokeComp})`
      : `EDITORIAL AGENDA & CHAPTER DIRECTORY (accent chapter anchor + numbered roadmap tiles)`;
  }
  if (archetype === 'section-divider' && !roleFlags.isCover && !roleFlags.isClosing) {
    return bespokeComp
      ? `BESPOKE CHAPTER TRANSITION SPREAD (${bespokeComp})`
      : `BESPOKE CHAPTER TRANSITION SPREAD (asymmetric accent band + oversized numeral + open space)`;
  }
  if (roleFlags.isCover) {
    if (bespokeComp) {
      return `iconic cover spread (${bespokeComp}; ${headlineVoice}${itemCount === 0 ? ', pure poster composition with zero bullet cards' : `, integrating all ${itemCount} unnumbered focal callouts`})`;
    }
    if (itemCount === 0) {
      return ds.isDark
        ? `iconic cinematic cover poster (expansive atmospheric subject with sculptural negative-space veil, ${headlineVoice}, zero bullet cards)`
        : `iconic exhibition/editorial cover poster (striking topic centerpiece, airy breathing zone, ${headlineVoice}, zero bullet cards)`;
    }
    return ds.isDark
      ? `cover spread (dramatic topic-authentic hero scene melting into dark canvas, ${headlineVoice}, ${itemCount} minimal unnumbered highlight pills)`
      : `cover spread (editorial poster composition with authentic subject & sculptural color-blocking, ${headlineVoice}, ${itemCount} minimal unnumbered highlights)`;
  }
  if (roleFlags.isClosing) {
    const closingItemsCue =
      itemCount > 0
        ? `, integrating all ${itemCount} unnumbered closing callouts cleanly inside the 16:9 frame`
        : ', pure poster finale with zero bullet cards';
    return bespokeComp
      ? `closing finale spread (distinct vantage & focal axis from cover: ${bespokeComp}; ${headlineVoice}${closingItemsCue})`
      : `closing finale spread (distinct spatial axis from cover, panoramic horizon/echoing scene + poised closing statement zone, ${headlineVoice}${closingItemsCue})`;
  }
  if (bespokeComp) {
    return isStructuralArch
      ? `${archetype} spread (${bespokeComp})`
      : `bespoke topic-native spread (${bespokeComp}${itemCount > 0 ? `; arrange exactly ${itemCount} unnumbered callout zones inside one 16:9 frame with zero duplicate/filler boxes` : ''})`;
  }
  switch (archetype) {
    case 'bento-grid':
      return roleFlags.isVerticalStack
        ? `compact gallery showcase (topic-authentic visual anchor + ${itemCount > 0 ? `exactly ${itemCount} clean callouts` : 'airy breathing space'} within 16:9 height, zero multi-row box overflow or duplicate cards)`
        : `art-directed gallery showcase (topic-authentic focal visual + ${itemCount > 0 ? `exactly ${itemCount} clean callout zones` : 'airy breathing space'}, zero corporate gray box clutter or duplicate cards)`;
    case 'magazine-asymmetric':
      return `asymmetric magazine spread (commanding visual focal zone + open editorial typography & structured insights)`;
    case 'split-editorial':
      return cellIdx % 2 === 1
        ? `panoramic horizon split (expansive topic scene band + clean structured editorial insights)`
        : `gallery editorial spread (art-directed subject showcase + airy structured insights)`;
    case 'timeline-flow':
      return `visual progression timeline (directional milestone spine + distinct stage callouts)`;
    case 'process-pillars':
      return `architectural pillar spread (vertical columns with distinct header accents & clear hierarchy)`;
    case 'big-metrics':
      return `monumental KPI showcase (oversized sculptural numerals, one unique metric per zone)`;
    case 'fullbleed-visual':
      return `full-bleed immersive spread (edge-to-edge topic artwork + soft contrast veil + floating callouts)`;
    case 'quote-spotlight':
      return `poetic spotlight spread (generous atmospheric canvas + sculptural quote mark + attribution)`;
    case 'data-chart':
      return `data storytelling spread (concise insight callouts + crisp native chart in dual accents)`;
    case 'comparison-matrix':
      return `structured comparison matrix (clean multi-column comparison table + highlighted column)`;
    default:
      return `bespoke ${archetype} editorial spread`;
  }
}

function truncateBriefText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  if (/[\u4e00-\u9fff]/.test(clean)) {
    return clean.slice(0, maxChars).trim();
  }
  const cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace >= Math.floor(maxChars * 0.55) ? cut.slice(0, lastSpace) : cut).trim();
}

export interface StoryboardCellPlanItem {
  cellIndex: number;
  globalSlideIndex: number;
  isCover: boolean;
  isClosing: boolean;
  isOverflow: boolean;
  /** True when this trailing grid slot is intentionally left as an empty neutral solid spacer (ZERO phantom slide content). */
  isBlankSpacer?: boolean;
  slideTitle?: string;
  matchedRefNumbers: number[];
}

export interface StoryboardGridPromptPlan {
  prompt: string;
  cells: StoryboardCellPlanItem[];
  hasFinalClosingCell: boolean;
  closingCellIndex: number;
  aspectRatio: StoryboardAspectRatio;
  activeCellCount: number;
}

export function buildStoryboardGridPromptPlan(
  params: GenerateStoryboardGridParams,
  opts?: {
    attachedPhotos?: Array<{
      cellIndex?: number;
      label: string;
      aspectHint?: 'landscape' | 'portrait' | 'square';
    }>;
    styleAnchorCount?: number;
  },
): StoryboardGridPromptPlan {
  const { deckTitle, slides, rows, cols, language, designSystem: ds } = params;
  const totalCells = rows * cols;
  const aspectRatio = resolveStoryboardAspectRatio(rows, cols, params.aspectRatio);
  const isContinuation = Boolean(params.isContinuationBatch);
  const slideOffset = params.slideNumberOffset ?? 0;
  const activeCellCount =
    typeof params.activeCells === 'number'
      ? Math.max(0, Math.min(totalCells, Math.round(params.activeCells)))
      : slides.length > 0
        ? Math.min(totalCells, slides.length)
        : 0;
  const deckTotal = Math.max(
    params.totalDeckSlides ?? (slides.length > 0 ? slideOffset + activeCellCount : totalCells),
    slides.length > 0 ? activeCellCount : 1,
  );
  const isEn = language === 'en-US';
  const density: ContentDensity = params.contentDensity || 'balanced';
  const langLabel = isEn ? 'English' : 'Simplified Chinese (简体中文)';
  const preferSerif = isSerifTypographyPreferred(ds);
  const isVerticalStack = rows >= 2 && cols === 1;
  const descBriefMaxChars = 240;
  const subtitleBriefMaxChars = 240;

  const activePhotos = opts?.attachedPhotos ?? [];
  const activeStyleCount = opts?.styleAnchorCount ?? 0;

  const batchHasFinalClosing =
    activeCellCount > 0 &&
    deckTotal >= 2 &&
    deckTotal - 1 >= slideOffset &&
    deckTotal - 1 < slideOffset + activeCellCount;
  const closingCellIndex = batchHasFinalClosing ? deckTotal - 1 - slideOffset : -1;

  const deckBrandLabel = (ds.brandName || deckTitle).trim() || deckTitle;
  const footerTotal = deckTotal > 0 ? deckTotal : Math.max(1, slideOffset + totalCells);
  const footerTotalStr = String(footerTotal).padStart(2, '0');

  const cellBriefs: string[] = [];
  const plannedCells: StoryboardCellPlanItem[] = [];

  const describeAspectGuidance = (aspectHint?: 'landscape' | 'portrait' | 'square'): string => {
    if (aspectHint === 'landscape') return 'NATURAL LANDSCAPE WIDE ASPECT';
    if (aspectHint === 'portrait') return 'NATURAL PORTRAIT TALL ASPECT';
    if (aspectHint === 'square') return 'NATURAL SQUARE ASPECT';
    return 'natural aspect';
  };

  for (let idx = 0; idx < totalCells; idx++) {
    const row = Math.floor(idx / cols) + 1;
    const col = (idx % cols) + 1;
    const globalIdx = slideOffset + idx;
    const isBlankSpacer = slides.length > 0 ? idx >= activeCellCount : false;
    const isCover = !isBlankSpacer && !isContinuation && slideOffset === 0 && idx === 0;
    const isClosing = !isBlankSpacer && closingCellIndex === idx;

    if (isBlankSpacer) {
      cellBriefs.push(
        `Cell [Row ${row}, Col ${col}] (#${idx + 1}/${totalCells}) — INTENTIONALLY BLANK NEUTRAL SPACER CELL: Fill uniformly with flat solid canvas color; leave completely empty (deck has ONLY ${deckTotal} slides).`,
      );
      plannedCells.push({
        cellIndex: idx,
        globalSlideIndex: globalIdx,
        isCover: false,
        isClosing: false,
        isOverflow: true,
        isBlankSpacer: true,
        matchedRefNumbers: [],
      });
      continue;
    }

    const mappedSlide = slides[idx];
    const effectiveArchetype =
      mappedSlide?.archetype || (isCover ? 'hero-cover' : isClosing ? 'closing-cta' : 'magazine-asymmetric');
    const includeClosingRunningHeader = isClosing && deckTotal > 2;
    const hasRunningHeader = (!isCover && !isClosing) || includeClosingRunningHeader;
    const cellItems = mappedSlide?.items || [];
    const choreography = describeCellCompositionChoreography(effectiveArchetype, idx, ds, {
      isCover,
      isClosing,
      preferSerif,
      includeRunningHeader: includeClosingRunningHeader,
      itemCount: cellItems.length,
      customComposition: mappedSlide?.visual?.composition,
      isVerticalStack,
    });
    const hasChart = Boolean(
      mappedSlide?.chart &&
        (mappedSlide.chart.labels?.length || 0) > 0 &&
        (mappedSlide.chart.series?.length || 0) > 0,
    );
    const hasTable = Boolean(
      mappedSlide?.table &&
        ((mappedSlide.table.headers?.length || 0) > 0 || (mappedSlide.table.rows?.length || 0) > 0),
    );
    const isDataChartWithCards = (effectiveArchetype === 'data-chart' || hasChart) && cellItems.length > 0;
    const isKpiOrChartSlide = effectiveArchetype === 'big-metrics' || isDataChartWithCards;

    const briefItemLines = cellItems
      .map((it) => {
        const cleanTag = it.tag?.trim() || '';
        const tagPart =
          cleanTag && !/^\[?\s*(?:POINT|ITEM)\s*0?\d+\s*\]?$/i.test(cleanTag)
            ? /^\d{1,2}$/.test(cleanTag)
              ? cleanTag
              : `[${truncateBriefText(cleanTag, 16)}]`
            : '';
        const valPart = it.value ? `${it.value}${it.unit || ''}`.trim() : '';
        const titlePart = (it.title || '').trim();
        const rawDesc = it.description?.trim() || '';
        const valRedundantInDesc =
          !isKpiOrChartSlide &&
          Boolean(valPart) &&
          Boolean(rawDesc) &&
          rawDesc.replace(/\s+/g, '').toLowerCase().includes(valPart.replace(/\s+/g, '').toLowerCase());
        const effectiveVal = valRedundantInDesc ? '' : valPart;
        const quotedHead =
          effectiveVal && titlePart && effectiveVal !== titlePart
            ? `"${effectiveVal}" "${titlePart}"`
            : titlePart || effectiveVal
              ? `"${titlePart || effectiveVal}"`
              : '';
        const quotedDesc = rawDesc ? `"${truncateBriefText(rawDesc, descBriefMaxChars)}"` : '';
        return [tagPart, quotedHead, quotedDesc].filter(Boolean).join(' ');
      })
      .filter(Boolean);

    const archetypeItemGuard =
      effectiveArchetype === 'big-metrics' && cellItems.length > 0
        ? ' — UNIQUE KPI LAW: one distinct metric per card'
        : isDataChartWithCards
          ? ' — DATA-CARD COMPLETENESS LAW: show title, value, and description on each card'
          : '';

    let tableSpecLine = '';
    if (hasTable && mappedSlide?.table) {
      const tblHeaders = mappedSlide.table.headers || [];
      const tblRows = mappedSlide.table.rows || [];
      const colCount = tblHeaders.length > 0 ? tblHeaders.length : Math.max(0, ...tblRows.map((r) => r.length));
      const headersStr = tblHeaders.map((h) => `"${truncateBriefText(h, isEn ? 28 : 20)}"`).join(', ');
      const rowsStr = tblRows
        .slice(0, 6)
        .map(
          (r, ri) =>
            `R${ri + 1}[${r.slice(0, colCount).map((c) => `"${truncateBriefText(String(c ?? ''), isEn ? 32 : 20)}"`).join(', ')}]`,
        )
        .join('; ');
      tableSpecLine = `  Table Spec (${colCount} columns x ${tblRows.length} rows, clean text-only table cells): ${headersStr ? `Headers [${headersStr}]; ` : ''}Rows: ${rowsStr}`;
    }

    let chartSpecLine = '';
    if (hasChart && mappedSlide?.chart) {
      const ch = mappedSlide.chart;
      const unitStr = ch.unit?.trim() || '';
      const seriesSummaries = ch.series
        .slice(0, 3)
        .map((s) => {
          const pairs = ch.labels
            .slice(0, 8)
            .map((lbl, li) => `"${truncateBriefText(lbl, isEn ? 22 : 14)}": ${s.values[li] ?? 0}${unitStr}`)
            .join(', ');
          return ch.series.length > 1 ? `${s.name} [${pairs}]` : `[${pairs}]`;
        })
        .join('; ');
      chartSpecLine = `  Chart Spec (${ch.type} chart${ch.title ? ` "${truncateBriefText(ch.title, 36)}"` : ''}${unitStr ? `, unit "${unitStr}"` : ''}): ${seriesSummaries}`;
    }

    const matchedPhotos = activePhotos
      .map((p, pIdx) => ({ p, refNumber: activeStyleCount + pIdx + 1 }))
      .filter((entry) => entry.p.cellIndex === idx);
    let refPhotoCue = '';
    if (matchedPhotos.length === 1) {
      const m0 = matchedPhotos[0];
      const aspectCue = describeAspectGuidance(m0.p.aspectHint);
      if (isCover) {
        refPhotoCue = ` — AUTHENTIC COVER PHOTO GROUNDING (1:1 REVERSIBLE): Attached Image #${m0.refNumber} (${m0.p.label}; ${aspectCue}, ${m0.p.aspectHint === 'portrait' ? 'tall vertical column' : 'expansive hero visual'} fading into canvas)`;
      } else if (isClosing) {
        refPhotoCue = ` — AUTHENTIC CLOSING PHOTO GROUNDING (1:1 REVERSIBLE, DISTINCT FROM COVER): Attached Image #${m0.refNumber} (${m0.p.label}; ${aspectCue}, ${m0.p.aspectHint === 'portrait' ? 'vertical column' : 'panoramic vista'} fading into canvas)`;
      } else {
        refPhotoCue = ` — PHOTO LOCK: Attached Image #${m0.refNumber} (${m0.p.label}; ${aspectCue}) in clean frame`;
      }
    } else if (matchedPhotos.length >= 2) {
      const listDesc = matchedPhotos
        .map((m) => `#${m.refNumber} (${m.p.label}${m.p.aspectHint ? `, ${m.p.aspectHint}` : ''})`)
        .join(' & ');
      refPhotoCue = ` — MULTI-PHOTO LOCK: Attached Images ${listDesc} in clean aspect-matched frames`;
    }

    // Omit per-cell Visual Subject on table/chart slides (prevents photo-in-table/chart) and when real photo(s) are attached (prevents diptychs).
    const cellVisualPrompt =
      hasTable || hasChart || matchedPhotos.length > 0
        ? ''
        : mappedSlide?.visual?.prompt?.trim() ||
          (isCover
            ? ds.visualMotifs?.coverMotif
            : isClosing
              ? ds.visualMotifs?.closingMotif
              : ds.visualMotifs?.accentMotifs?.[globalIdx % Math.max(1, ds.visualMotifs?.accentMotifs?.length || 1)]) ||
          '';

    const rawKicker = mappedSlide?.kicker?.trim() || '';
    const cellKickerLabel = (rawKicker || mappedSlide?.title?.trim() || deckTitle).trim();
    const cellPageNumStr = `${String(globalIdx + 1).padStart(2, '0')} / ${footerTotalStr}`;
    const cellLines: string[] = [
      `Cell [Row ${row}, Col ${col}] (#${idx + 1}/${totalCells}) [layout cue only, do not print]: ${choreography}${refPhotoCue}`,
    ];
    if (hasRunningHeader) {
      cellLines.push(
        `  Running Header (top-left): "${deckBrandLabel} | ${cellKickerLabel}", Page Index (top-right): "${cellPageNumStr}"`,
      );
    }
    if (cellVisualPrompt) {
      cellLines.push(`  Visual Art & Scene: "${cellVisualPrompt}"`);
    }
    if (rawKicker && (!hasRunningHeader || rawKicker !== cellKickerLabel)) {
      cellLines.push(`  Eyebrow "${rawKicker}"`);
    }
    cellLines.push(`  Title "${mappedSlide?.title || deckTitle}"`);
    if (mappedSlide?.subtitle?.trim()) {
      cellLines.push(`  Subtitle "${truncateBriefText(mappedSlide.subtitle, subtitleBriefMaxChars)}"`);
    }
    if (briefItemLines.length > 0) {
      cellLines.push(`  Items (EXACTLY ${cellItems.length} items${archetypeItemGuard}):`);
      for (const itemLine of briefItemLines) {
        cellLines.push(`    - ${itemLine}`);
      }
    }
    if (tableSpecLine) cellLines.push(tableSpecLine);
    if (chartSpecLine) cellLines.push(chartSpecLine);

    cellBriefs.push(cellLines.join('\n'));
    plannedCells.push({
      cellIndex: idx,
      globalSlideIndex: globalIdx,
      isCover,
      isClosing,
      isOverflow: false,
      isBlankSpacer: false,
      slideTitle: mappedSlide?.title || deckTitle,
      matchedRefNumbers: matchedPhotos.map((m) => m.refNumber),
    });
  }

  const topicSubjectRule = buildTopicVisualSubjectRule(deckTitle, ds, { role: 'storyboard' });
  const typographySpec = [
    ds.typography?.editorialFont ? `editorial "${ds.typography.editorialFont}"` : '',
    ds.typography?.headingFont ? `heading "${ds.typography.headingFont}"` : '',
    ds.typography?.bodyFont ? `body "${ds.typography.bodyFont}"` : '',
  ]
    .filter(Boolean)
    .join(', ');
  const interiorCells = plannedCells.filter((c) => !c.isCover && !c.isClosing && !c.isBlankSpacer);
  const interiorStart = interiorCells.length > 0 ? interiorCells[0].globalSlideIndex + 1 : slideOffset + 2;
  const interiorEnd =
    interiorCells.length > 0
      ? interiorCells[interiorCells.length - 1].globalSlideIndex + 1
      : interiorStart;
  const interiorStartStr = String(interiorStart).padStart(2, '0');
  const interiorEndStr = String(interiorEnd).padStart(2, '0');
  const footerIndexSpec =
    interiorEnd > interiorStart
      ? `"${interiorStartStr} / ${footerTotalStr}" .. "${interiorEndStr} / ${footerTotalStr}"`
      : `"${interiorStartStr} / ${footerTotalStr}"`;

  const headlineFontCue = preferSerif
    ? ds.typography?.editorialFont || ds.typography?.headingFont || 'graceful serif'
    : ds.typography?.headingFont || 'crisp modern sans-serif';
  const hasDistinctSecondaryAccent = isDistinctChromaticAccent(ds.palette.accentAlt, [
    ds.palette.bg,
    ds.palette.textPrimary,
    ds.palette.accent,
  ]);
  const aestheticCraftBlock = [
    `BESPOKE ART-DIRECTION & COLOR ARCHITECTURE:`,
    ds.customStylePrompt?.trim()
      ? `- Art Direction: Execute "${ds.customStylePrompt.trim()}" across lighting, surfaces, shapes, palette, and typography.`
      : '',
    `- Palette (color reference only — never render hex codes as text): ${ds.isDark ? 'Dark' : 'Light'}, canvas ${ds.palette.bg}, surface ${ds.palette.surface}, tinted ${ds.palette.surfaceAlt}, soft ${ds.palette.accentSoft}, accent ${ds.palette.accent}, accent2 ${ds.palette.accentAlt}, ink ${ds.palette.textPrimary}, muted ${ds.palette.textSecondary}.`,
    `- Craft, Medium & Type: ${ds.visualMood}; ${langLabel}${typographySpec ? `; ${typographySpec}` : ''}; expressive ${headlineFontCue} headlines. ${ds.customStylePrompt?.trim() ? `Render all scenes strictly in "${ds.customStylePrompt.trim()}" craft (never revert to default real photography)` : 'Render authentic topic-native artwork/photography'} and varied spatial hierarchy (${hasDistinctSecondaryAccent ? 'primary & secondary accents' : 'primary accent'}) rather than repetitive corporate gray boxes or mechanical 01/02/03 lists on every cell.`,
    `- NATIVE-EDITABILITY GUARDRAIL: Keep surfaces immediately behind text cleanly legible and evenly toned (or protected by smooth directional contrast veils on scenic spreads) with generous breathing space.`,
  ]
    .filter(Boolean)
    .join('\n');

  const continuationLockBlock =
    isContinuation && activeStyleCount > 0
      ? `CONTINUATION LOCK: Match Attached Image #1${activeStyleCount > 1 ? ' & #2' : ''} in canvas, panels, dual accents, typography, running header, and card craft.`
      : '';

  const realPhotoRefBlock =
    activePhotos.length > 0
      ? `PHOTOGRAPHY (${activePhotos.length} REAL PHOTOS ATTACHED${activeStyleCount > 0 ? `, from #${activeStyleCount + 1}` : ''}, 1:1, ZERO LETTERBOX): Place each assigned photo verbatim with natural-aspect object-cover fill (framed on interior; directional edge-fade into canvas on cover/closing). Apply each attached photo strictly to its designated cell only; every other cell must depict its own unique subject without reusing another cell's photo.`
      : '';

  const interiorCellLabelRange =
    !isContinuation && interiorCells.length > 0
      ? interiorCells.length === 1
        ? ` (Cell ${interiorCells[0].cellIndex + 1})`
        : ` (Cells ${interiorCells[0].cellIndex + 1}–${interiorCells[interiorCells.length - 1].cellIndex + 1})`
      : '';
  const blankCount = plannedCells.filter((c) => c.isBlankSpacer).length;
  const gridCompositionDesc =
    totalCells === 1
      ? `a single full-frame 16:9 presentation slide`
      : `a flat orthographic 2D ${rows}x${cols} presentation storyboard contact sheet (${activeCellCount || totalCells} equal-sized 16:9 frame${(activeCellCount || totalCells) > 1 ? 's' : ''}${rows > 1 ? `, each row strictly 1/${rows} of canvas height` : ''}${blankCount > 0 ? ` + ${blankCount} blank solid spacer cell${blankCount > 1 ? 's' : ''}` : ''}, thin 2px full-span neutral dividers, edge-to-edge full-bleed cells, ZERO text labels, ZERO cell titles, ZERO archetype headers, and ZERO gray mat bars anywhere in gutters or outer margins)`;

  const densityNote =
    density === 'detailed'
      ? 'Detailed density: reserve 2–4 wrapped lines per card for full descriptions.'
      : density === 'concise'
        ? 'Concise density: generous open space with crisp 1–2 line callouts.'
        : 'Balanced density: legible 1–3 wrapped lines per card for full descriptions.';

  const chromeSummaryLine = !isContinuation
    ? batchHasFinalClosing && deckTotal > 2
      ? `- Cover (Cell 1): clean hero without header/page number. Closing (Cell ${closingCellIndex + 1}): distinct from Cover, with top Running Header & "${footerTotalStr} / ${footerTotalStr}".`
      : `- Cover (Cell 1)${batchHasFinalClosing ? ` & Closing (Cell ${closingCellIndex + 1})` : ''}: clean spread(s) without header/page number${batchHasFinalClosing ? ', two distinct compositions' : ''}.`
    : batchHasFinalClosing
      ? `- Closing (Cell ${closingCellIndex + 1}): distinct from Cover${deckTotal > 2 ? `, with top Running Header & "${footerTotalStr} / ${footerTotalStr}"` : ', without header/page number'}.`
      : `- All active cells in this continuation batch are interior slides.`;

  const prompt = [
    `Design ${gridCompositionDesc}.`,
    aestheticCraftBlock,
    continuationLockBlock,
    realPhotoRefBlock,
    topicSubjectRule,
    `ANTI-REPETITION & MASTER CHROME:`,
    chromeSummaryLine,
    interiorCells.length > 0
      ? `- Interior Header${interiorCellLabelRange}: top-left Running Header + top-right Page Index ${footerIndexSpec}; clean bottom edge.`
      : '',
    `- Cross-Cell Canvas & Type Lock: All same-polarity non-fullbleed cells must share one identical flat canvas background color and one consistent headline + body font pairing across the grid while varying layout geometry and focal axis. ${densityNote}`,
    `- COPY FIDELITY: Render every quoted Title, Subtitle, and all EXACTLY N item headings & descriptions character-for-character verbatim inside each slide's 16:9 safe area (never abbreviate headings, never drop subtitle tails, never invent or duplicate cards beyond N, text-only table cells); NEVER print cell numbers, layout cues, archetype headers, or gray caption bars in gutters or margins.`,
    `CELL-BY-CELL STORYBOARD:`,
    ...cellBriefs,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    prompt,
    cells: plannedCells,
    hasFinalClosingCell: batchHasFinalClosing,
    closingCellIndex,
    aspectRatio,
    activeCellCount,
  };
}

/**
 * Returns true when `hex` is a genuinely chromatic accent (HSV saturation >= 0.22)
 * that is perceptually distinct (RGB Euclidean distance >= 55) from all valid `compareHexes`.
 */
export function isDistinctChromaticAccent(
  hex?: string | null,
  compareHexes: Array<string | undefined | null> = [],
): boolean {
  if (!hex) return false;
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  const sat = maxC === 0 ? 0 : (maxC - minC) / maxC;
  if (sat < 0.22) return false;
  for (const cmp of compareHexes) {
    if (!cmp) continue;
    const cClean = cmp.trim().replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(cClean)) continue;
    const cr = parseInt(cClean.slice(0, 2), 16);
    const cg = parseInt(cClean.slice(2, 4), 16);
    const cb = parseInt(cClean.slice(4, 6), 16);
    if (Math.hypot(r - cr, g - cg, b - cb) < 55) return false;
  }
  return true;
}

export interface GenerateStoryboardGridResult {
  dataUrl: string | null;
  source: 'ai' | 'none';
  /** Exact 0-based cell indices whose reference photos were actually attached to the winning image-gen request. */
  attachedPhotoCellIndices?: number[];
  /** Map of 0-based cellIndex -> sourceUrls actually attached in the winning image-gen request (Option 2 honesty). */
  attachedPhotoSourceUrlsByCell?: Record<number, string[]>;
  /** True when caller provided referencePhotos but provider degraded to fewer or 0 attached refs. */
  photoFallbackDegraded?: boolean;
  error?: string;
}

export async function generateStoryboardGridImage(
  params: GenerateStoryboardGridParams,
  config: AiProviderConfig,
): Promise<GenerateStoryboardGridResult> {
  const { rows, cols } = params;
  const totalCells = rows * cols;
  const isContinuation = Boolean(params.isContinuationBatch);

  // Build continuation batch style lock anchors (prepended cleanly so inline index offsets stay exact)
  const styleAnchorEntries: Array<{ label: string; dataUrl: string; inline: InlineRasterImage }> = [];
  if (isContinuation) {
    for (const [label, rawUrl] of [
      ['Style Lock Anchor (Page 1)', params.styleAnchorDataUrl],
      ['Content Chrome Anchor', params.contentAnchorDataUrl],
    ] as const) {
      if (!rawUrl || (rawUrl === params.styleAnchorDataUrl && styleAnchorEntries.length > 0)) continue;
      const inline = parseRasterDataUrl(rawUrl);
      if (inline) {
        styleAnchorEntries.push({
          label,
          dataUrl: `data:${inline.mimeType};base64,${inline.data}`,
          inline,
        });
      }
    }
  }

  // Build aligned deduplicated reference photo entries (supports multiple photos per cell up to 12 total refs!)
  const maxRefPhotos = Math.max(totalCells, 12);
  const attachedPhotoEntries: Array<{
    cellIndex?: number;
    label: string;
    sourceUrl?: string;
    aspectHint?: 'landscape' | 'portrait' | 'square';
    dataUrl: string;
    inline: InlineRasterImage;
  }> = [];
  const seenPhotoKeys = new Set<string>();
  for (const rawRef of params.referencePhotos || []) {
    if (!rawRef?.dataUrl) continue;
    const inline = parseRasterDataUrl(rawRef.dataUrl);
    if (!inline) continue;
    const digest = createHash('sha1').update(inline.data).digest('hex');
    const key = `${inline.mimeType}:${digest}`;
    if (seenPhotoKeys.has(key)) continue;
    seenPhotoKeys.add(key);
    attachedPhotoEntries.push({
      cellIndex: rawRef.cellIndex,
      label: rawRef.label,
      sourceUrl: rawRef.sourceUrl,
      ...(rawRef.aspectHint ? { aspectHint: rawRef.aspectHint } : {}),
      dataUrl: `data:${inline.mimeType};base64,${inline.data}`,
      inline,
    });
    if (attachedPhotoEntries.length >= maxRefPhotos) break;
  }
  const hasRealPhotoRefs = attachedPhotoEntries.length > 0;

  const buildStoryboardPrompt = (photoLimit: number, includeStyleAnchors = true): string =>
    buildStoryboardGridPromptPlan(params, {
      attachedPhotos: attachedPhotoEntries.slice(0, Math.max(0, photoLimit)),
      styleAnchorCount: includeStyleAnchors ? styleAnchorEntries.length : 0,
    }).prompt;

  const buildAttachMeta = (
    usedPhotoLimit: number,
  ): Pick<
    GenerateStoryboardGridResult,
    'attachedPhotoCellIndices' | 'attachedPhotoSourceUrlsByCell' | 'photoFallbackDegraded'
  > => {
    const usedEntries = attachedPhotoEntries.slice(0, Math.max(0, usedPhotoLimit));
    const cellSet = new Set<number>();
    const urlsByCell: Record<number, string[]> = {};
    for (const entry of usedEntries) {
      if (typeof entry.cellIndex === 'number') {
        cellSet.add(entry.cellIndex);
        if (entry.sourceUrl) {
          if (!urlsByCell[entry.cellIndex]) urlsByCell[entry.cellIndex] = [];
          if (!urlsByCell[entry.cellIndex].includes(entry.sourceUrl)) {
            urlsByCell[entry.cellIndex].push(entry.sourceUrl);
          }
        }
      }
    }
    return {
      attachedPhotoCellIndices: [...cellSet].sort((a, b) => a - b),
      attachedPhotoSourceUrlsByCell: urlsByCell,
      photoFallbackDegraded: Boolean(hasRealPhotoRefs && usedEntries.length < attachedPhotoEntries.length),
    };
  };

  const buildInlineBatch = (photoLimit: number, includeStyleAnchors = true): InlineRasterImage[] => [
    ...(includeStyleAnchors ? styleAnchorEntries.map((s) => s.inline) : []),
    ...attachedPhotoEntries.slice(0, Math.max(0, photoLimit)).map((p) => p.inline),
  ];
  const buildDataUrlBatch = (photoLimit: number, includeStyleAnchors = true): string[] => [
    ...(includeStyleAnchors ? styleAnchorEntries.map((s) => s.dataUrl) : []),
    ...attachedPhotoEntries.slice(0, Math.max(0, photoLimit)).map((p) => p.dataUrl),
  ];

  const sheetAspectRatio = resolveStoryboardAspectRatio(rows, cols, params.aspectRatio);

  try {
    if (config.imageProvider === 'gemini' || (!config.imageApiKey && canUseGeminiImageEdit(config))) {
      const fullRefs = buildInlineBatch(attachedPhotoEntries.length, true);
      const res = await generateViaGemini(
        buildStoryboardPrompt(attachedPhotoEntries.length, true),
        'cover-bg',
        config,
        {
          referenceImages: fullRefs.length > 0 ? fullRefs : undefined,
          aspectRatio: sheetAspectRatio,
          imageSize: params.imageSize || '4K',
          rawPrompt: true,
          allowLlmKeyFallback: true,
          timeoutMs: 110000,
        },
      );
      if (res.dataUrl) {
        return {
          dataUrl: res.dataUrl,
          source: 'ai',
          ...buildAttachMeta(attachedPhotoEntries.length),
        };
      }
      if (hasRealPhotoRefs && attachedPhotoEntries.length > 4) {
        const cap4Refs = buildInlineBatch(4, true);
        const cap4Res = await generateViaGemini(buildStoryboardPrompt(4, true), 'cover-bg', config, {
          referenceImages: cap4Refs.length > 0 ? cap4Refs : undefined,
          aspectRatio: sheetAspectRatio,
          imageSize: params.imageSize || '4K',
          rawPrompt: true,
          allowLlmKeyFallback: true,
          timeoutMs: 110000,
        });
        if (cap4Res.dataUrl) {
          return {
            dataUrl: cap4Res.dataUrl,
            source: 'ai',
            ...buildAttachMeta(4),
          };
        }
      }
      // Safe retry without reference images using a clean prompt that does NOT mention attached photos!
      if (hasRealPhotoRefs || styleAnchorEntries.length > 0) {
        console.warn('[image-provider:storyboard] Retrying Gemini storyboard grid without reference photo attachments:', res.error);
        const retryRes = await generateViaGemini(buildStoryboardPrompt(0, false), 'cover-bg', config, {
          aspectRatio: sheetAspectRatio,
          imageSize: params.imageSize || '4K',
          rawPrompt: true,
          allowLlmKeyFallback: true,
          timeoutMs: 110000,
        });
        if (retryRes.dataUrl) {
          return {
            dataUrl: retryRes.dataUrl,
            source: 'ai',
            ...buildAttachMeta(0),
          };
        }
        return { dataUrl: null, source: 'none', ...buildAttachMeta(0), error: retryRes.error };
      }
      return { dataUrl: null, source: 'none', ...buildAttachMeta(0), error: res.error };
    }

    if (config.imageProvider === 'openai-compat' && config.imageApiKey) {
      const supportsMultiRef = isSeedreamEndpoint(config.imageModel, config.imageBaseUrl);
      const isGptImg = isOpenAiGptImageFamily(config.imageModel || 'dall-e-3');
      const preferredSize = resolveOpenAiSizeForAspect(sheetAspectRatio, isGptImg, supportsMultiRef);
      const attachLimit = supportsMultiRef ? attachedPhotoEntries.length : 0;
      const attachNow = attachLimit > 0 || (supportsMultiRef && styleAnchorEntries.length > 0);
      const refUrls = attachNow ? buildDataUrlBatch(attachLimit, supportsMultiRef) : [];
      const res = await generateViaOpenAiCompat(
        buildStoryboardPrompt(attachLimit, supportsMultiRef),
        'cover-bg',
        config,
        {
          referenceDataUrls: refUrls.length > 0 ? refUrls : undefined,
          preferredSize,
          highRes: true,
        },
      );
      if (res.dataUrl) {
        return { dataUrl: res.dataUrl, source: 'ai', ...buildAttachMeta(attachLimit) };
      }
      if (attachNow && attachLimit > 4) {
        const cap4Urls = buildDataUrlBatch(4, supportsMultiRef);
        const cap4Res = await generateViaOpenAiCompat(
          buildStoryboardPrompt(4, supportsMultiRef),
          'cover-bg',
          config,
          { referenceDataUrls: cap4Urls, preferredSize, highRes: true },
        );
        if (cap4Res.dataUrl) {
          return { dataUrl: cap4Res.dataUrl, source: 'ai', ...buildAttachMeta(4) };
        }
      }
      if (attachNow) {
        console.warn('[image-provider:storyboard] Retrying OpenAI-compat storyboard grid without reference photo attachments:', res.error);
        const retryRes = await generateViaOpenAiCompat(buildStoryboardPrompt(0, false), 'cover-bg', config, {
          preferredSize,
          highRes: true,
        });
        if (retryRes.dataUrl) {
          return { dataUrl: retryRes.dataUrl, source: 'ai', ...buildAttachMeta(0) };
        }
        return { dataUrl: null, source: 'none', ...buildAttachMeta(0), error: retryRes.error };
      }
      return { dataUrl: null, source: 'none', ...buildAttachMeta(0), error: res.error };
    }

    if (config.imageProvider === 'dashscope' && config.imageApiKey) {
      const res = await generateViaDashScope(buildStoryboardPrompt(0, false), 'cover-bg', config, {
        preferredSize: resolveDashScopeSizeForAspect(sheetAspectRatio),
      });
      if (res.dataUrl) {
        return { dataUrl: res.dataUrl, source: 'ai', ...buildAttachMeta(0) };
      }
      return { dataUrl: null, source: 'none', ...buildAttachMeta(0), error: res.error };
    }

    return { dataUrl: null, source: 'none', ...buildAttachMeta(0), error: '未配置外部生图 API Key，无法生成宫格母版图' };
  } catch (err) {
    return {
      dataUrl: null,
      source: 'none',
      ...buildAttachMeta(0),
      error: err instanceof Error ? err.message : '九宫格母版生图异常',
    };
  }
}

export interface GenerateBespokeHeroBackdropParams {
  prompt: string;
  deckTitle: string;
  archetype: SlideArchetype;
  leaveSpaceSide?: 'left' | 'right' | 'top' | 'bottom' | 'center';
  designSystem: DesignSystem;
  gridCellRefUrl?: string;
  coverAnchorUrl?: string;
  styleReferenceDataUrls?: string[];
  slide?: SlideSpec;
  seed?: string;
}

export async function generateBespokeHeroBackdrop(
  params: GenerateBespokeHeroBackdropParams,
  config: AiProviderConfig,
): Promise<{ dataUrl: string; source: 'ai' | 'procedural'; error?: string }> {
  const {
    prompt: subjectPrompt,
    deckTitle,
    archetype,
    leaveSpaceSide = 'left',
    designSystem: ds,
  } = params;

  const refs = collectUniqueRasterReferences(
    undefined,
    [
      ...(params.gridCellRefUrl ? [params.gridCellRefUrl] : []),
      ...(params.coverAnchorUrl ? [params.coverAnchorUrl] : []),
      ...(params.styleReferenceDataUrls || []),
    ],
    4,
  );

  const paletteHeader = `Color Reference (never render hex codes as text): ${ds.isDark ? 'Dark' : 'Light'}, canvas ${ds.palette.bg}, accent ${ds.palette.accent}, accent2 ${ds.palette.accentAlt}.`;
  const polarity = ds.isDark
    ? 'deep editorial dark atmosphere grounded in the canvas tone'
    : 'bright airy light atmosphere grounded in the canvas tone';

  const negativeSpaceDirective: Record<'left' | 'right' | 'top' | 'bottom' | 'center', string> = {
    left: 'Composition: Keep the LEFT 52% calm unobstructed negative space in the canvas tone with gentle tonal falloff for typography; place the topic-authentic hero subject on the RIGHT 48%.',
    right: 'Composition: Place the topic-authentic hero subject on the LEFT 46%; keep the RIGHT 54% calm unobstructed negative space in the canvas tone for typography.',
    top: 'Composition: Keep the UPPER 46% calm unobstructed negative space in the canvas tone for headlines; anchor the topic-authentic hero scenery along the LOWER 54% horizon.',
    bottom: 'Composition: Anchor the topic-authentic focal composition in the UPPER 52% fading into calm unobstructed negative space in the canvas tone across the LOWER 48%.',
    center: 'Composition: Keep the CENTRAL 58% calm, low-texture negative space in the canvas tone framed softly by perimeter depth and lighting for centered typography.',
  };

  const role: 'cover' | 'closing' | 'content' =
    archetype === 'hero-cover'
      ? 'cover'
      : archetype === 'closing-cta'
        ? 'closing'
        : 'content';

  const topicRule = buildTopicVisualSubjectRule(deckTitle, ds, {
    slide: params.slide,
    role,
  });

  const refDirective =
    refs.length >= 2
      ? 'Reference Guidance: Reference Image 1 is the slide blueprint and Reference Image 2 is the deck style anchor. Inherit their color grading, lighting warmth, and visual world as a pure visual scene.'
      : refs.length === 1
        ? 'Reference Guidance: Inherit color grading, lighting temperature, and visual world from the attached reference as a pure visual scene.'
        : '';

  const fullPrompt = [
    refDirective,
    paletteHeader,
    `Create one crisp 16:9 widescreen hero presentation backdrop photograph or studio render for "${deckTitle}".`,
    `Hero Subject: ${subjectPrompt}.`,
    `Atmosphere & Mood: ${polarity}, subtle dual-accent warmth, visual mood: ${ds.visualMood}.`,
    topicRule,
    negativeSpaceDirective[leaveSpaceSide],
    'Pure visual backdrop only — clean unobstructed scene free of text, UI overlays, or watermarks.',
  ]
    .filter(Boolean)
    .join('\n');

  let lastError: string | undefined;
  if (hasExternalImageProvider(config)) {
    try {
      const aiRes = await runConfiguredImageProvider(fullPrompt, 'cover-bg', config, {
        styleReferences: refs.length > 0 ? refs.map((r) => r.inline) : undefined,
        styleReferenceDataUrls: refs.length > 0 ? refs.map((r) => r.dataUrl) : undefined,
        rawPrompt: true,
        allowGeminiLlmFallback: true,
      });
      if (aiRes.dataUrl) {
        return { dataUrl: aiRes.dataUrl, source: 'ai' };
      }
      lastError = aiRes.error;
    } catch (err) {
      lastError = err instanceof Error ? err.message : '无字高清大片底图生成异常';
      console.warn('[image-provider:bespoke-hero-bg]', lastError);
    }
  }

  const fallbackSvg = buildMasterCoverArtSvg(ds, params.seed || `${deckTitle}-${archetype}`);
  return {
    dataUrl: svgToDataUrl(fallbackSvg),
    source: 'procedural',
    ...(lastError ? { error: lastError } : {}),
  };
}
