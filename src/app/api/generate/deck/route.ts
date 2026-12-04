import { NextRequest, NextResponse } from 'next/server';
import {
  isProtectedServerKeyError,
  resolveAiConfig,
  type AiProviderConfig,
} from '@/lib/ai/config';
import {
  generateDeckFromOutline,
  PipelineKeyRequiredError,
  validateDeckGenerationKeys,
  type PipelineProgressEvent,
} from '@/lib/ai/pipeline';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';
import {
  CreationModeSchema,
  DeckOutlineSchema,
  DesignSystemSchema,
} from '@/lib/schema/slide-spec';
import { saveDeck } from '@/lib/storage/deck-store';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  if (auth.isGuest) {
    const rateLimited = enforceGuestApiRateLimit(req);
    if (rateLimited) return rateLimited;
  }

  const ownerId = auth.ownerId;
  const allowEnvKeys = auth.allowServerKeys;

  let body: {
    outline: unknown;
    sourceText?: string;
    customDesignSystem?: unknown;
    customStylePrompt?: string;
    brandName?: string;
    brandLogoDataUrl?: string;
    creationMode?: unknown;
    extractGraphics?: boolean;
    enableWebSearch?: boolean;
    aiConfig?: Partial<AiProviderConfig>;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: '请求体 JSON 解析失败' }, { status: 400 });
  }

  let aiConfig: AiProviderConfig;
  try {
    aiConfig = resolveAiConfig(body.aiConfig, { allowEnvKeys });
  } catch (err) {
    if (isProtectedServerKeyError(err)) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 403 });
    }
    throw err;
  }

  const encoder = new TextEncoder();

  let closed = false;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  const stopKeepalive = () => {
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const safeEnqueue = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
          stopKeepalive();
        }
      };
      const sendEvent = (event: PipelineProgressEvent) => {
        safeEnqueue(`data: ${JSON.stringify(event)}\n\n`);
      };
      const onAbort = () => {
        stopKeepalive();
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      };
      req.signal.addEventListener('abort', onAbort, { once: true });
      keepalive = setInterval(() => {
        safeEnqueue(': keepalive\n\n');
      }, 20_000);

      try {
        validateDeckGenerationKeys(aiConfig);

        const outline = DeckOutlineSchema.parse(body.outline);
        const customDesignSystem = body.customDesignSystem
          ? DesignSystemSchema.parse(body.customDesignSystem)
          : undefined;
        if (body.creationMode) {
          CreationModeSchema.parse(body.creationMode);
        }
        // Single flagship reference-to-editable-PPT track: coerce ALL legacy creationMode values
        const creationMode = 'storyboard-grid' as const;

        const deck = await generateDeckFromOutline(
          {
            outline,
            sourceText: body.sourceText,
            customDesignSystem,
            customStylePrompt: body.customStylePrompt?.trim() || undefined,
            brandName: body.brandName,
            brandLogoDataUrl: body.brandLogoDataUrl,
            creationMode,
            extractGraphics: body.extractGraphics,
            enableWebSearch:
              typeof body.enableWebSearch === 'boolean'
                ? body.enableWebSearch
                : aiConfig.enableWebSearch,
          },
          aiConfig,
          sendEvent,
        );

        const saved = await saveDeck(deck, ownerId);
        sendEvent({ type: 'done', deck: saved });
      } catch (err) {
        console.error('[api/generate/deck] error:', err);
        const message = err instanceof Error ? err.message : 'PPT 生成失败';
        const code = err instanceof PipelineKeyRequiredError ? err.code : undefined;
        sendEvent({ type: 'error', message, ...(code ? { code } : {}) });
      } finally {
        stopKeepalive();
        req.signal.removeEventListener('abort', onAbort);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      }
    },
    cancel() {
      closed = true;
      stopKeepalive();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    },
  });
}
