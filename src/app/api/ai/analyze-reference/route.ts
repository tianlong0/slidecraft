import { NextRequest, NextResponse } from 'next/server';
import {
  isProtectedServerKeyError,
  resolveAiConfig,
  type AiProviderConfig,
} from '@/lib/ai/config';
import { analyzeReferenceImageToDesignSystem } from '@/lib/ai/pipeline';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';
import { ThemeIdSchema } from '@/lib/schema/slide-spec';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  if (auth.isGuest) {
    const rateLimited = enforceGuestApiRateLimit(req);
    if (rateLimited) return rateLimited;
  }

  try {
    const body = (await req.json()) as {
      imageDataUrl?: string;
      fallbackThemeId?: string;
      aiConfig?: Partial<AiProviderConfig>;
    };

    if (!body.imageDataUrl || !body.imageDataUrl.startsWith('data:image/')) {
      return NextResponse.json({ error: '请上传有效的参考图文件' }, { status: 400 });
    }

    const themeCheck = ThemeIdSchema.safeParse(body.fallbackThemeId);
    const fallbackThemeId = themeCheck.success ? themeCheck.data : 'obsidian-gold';
    const aiConfig = resolveAiConfig(body.aiConfig, {
      allowEnvKeys: auth.allowServerKeys,
    });

    const designSystem = await analyzeReferenceImageToDesignSystem(
      body.imageDataUrl,
      fallbackThemeId,
      aiConfig,
    );

    return NextResponse.json({ designSystem });
  } catch (err) {
    if (isProtectedServerKeyError(err)) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 403 });
    }
    const message = err instanceof Error ? err.message : '参考图风格解析失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
