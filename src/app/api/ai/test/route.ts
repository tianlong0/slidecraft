import { NextRequest, NextResponse } from 'next/server';
import {
  isProtectedServerKeyError,
  resolveAiConfig,
  type AiProviderConfig,
} from '@/lib/ai/config';
import { testImageConnection } from '@/lib/ai/image-provider';
import { testLlmConnection, testVisionConnection } from '@/lib/ai/llm-provider';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  if (auth.isGuest) {
    const rateLimited = enforceGuestApiRateLimit(req);
    if (rateLimited) return rateLimited;
  }

  try {
    const body = (await req.json().catch(() => ({}))) as {
      aiConfig?: Partial<AiProviderConfig>;
      target?: 'llm' | 'image' | 'vision';
    };
    const config = resolveAiConfig(body.aiConfig, {
      allowEnvKeys: auth.allowServerKeys,
    });
    if (body.target === 'image') {
      const result = await testImageConnection(config);
      return NextResponse.json(result, { status: result.ok ? 200 : 400 });
    }
    if (body.target === 'vision') {
      const result = await testVisionConnection(config);
      return NextResponse.json(result);
    }
    const result = await testLlmConnection(config);
    return NextResponse.json(result);
  } catch (err) {
    if (isProtectedServerKeyError(err)) {
      return NextResponse.json(
        { ok: false, error: err.message, code: err.code },
        { status: 403 },
      );
    }
    const rawMessage = err instanceof Error ? err.message : '模型连通性测试失败';
    const cause =
      err && typeof err === 'object' && 'cause' in err
        ? (err as { cause?: { code?: string; message?: string } }).cause
        : undefined;
    const detail = [cause?.code, cause?.message].filter(Boolean).join(' ');
    const message = /fetch failed/i.test(rawMessage)
      ? `无法连接上游模型接口（fetch failed${detail ? `: ${detail}` : ''}）：请检查 Base URL、网络或代理设置`
      : detail && !rawMessage.includes(detail)
        ? `${rawMessage} (${detail})`
        : rawMessage;
    return NextResponse.json({ ok: false, error: message }, { status: 400 });
  }
}
