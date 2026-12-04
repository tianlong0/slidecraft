import { NextRequest, NextResponse } from 'next/server';
import {
  isProtectedServerKeyError,
  resolveAiConfig,
  type AiProviderConfig,
} from '@/lib/ai/config';
import { generateOutline, PipelineKeyRequiredError } from '@/lib/ai/pipeline';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';
import { ContentDensitySchema, ThemeIdSchema } from '@/lib/schema/slide-spec';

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
      topic?: string;
      sourceText?: string;
      slideCount?: number;
      audience?: string;
      language?: 'zh-CN' | 'en-US';
      themeId?: string;
      contentDensity?: string;
      customStylePrompt?: string;
      enableWebSearch?: boolean;
      aiConfig?: Partial<AiProviderConfig>;
    };

    const aiConfig = resolveAiConfig(body.aiConfig, {
      allowEnvKeys: auth.allowServerKeys,
    });
    if (!aiConfig.llmApiKey.trim()) {
      return NextResponse.json(
        {
          error: '请先在右上角「模型设置」配置大语言模型 API Key 后再规划大纲',
          code: 'LLM_KEY_REQUIRED',
        },
        { status: 400 },
      );
    }

    const topic = (body.topic || '').trim();
    const sourceText = (body.sourceText || '').trim();
    if (!topic && !sourceText) {
      return NextResponse.json(
        { error: '请输入演示主题或上传参考文档' },
        { status: 400 },
      );
    }

    const themeCheck = ThemeIdSchema.safeParse(body.themeId);
    const themeId = themeCheck.success ? themeCheck.data : 'auto-adaptive';
    const densityCheck = ContentDensitySchema.safeParse(body.contentDensity);
    const contentDensity = densityCheck.success ? densityCheck.data : 'balanced';

    const outline = await generateOutline(
      {
        topic: topic || '基于上传文档的商业方案汇报',
        sourceText: sourceText || undefined,
        slideCount: Number(body.slideCount) || 9,
        audience: body.audience?.trim() || undefined,
        language: body.language === 'en-US' ? 'en-US' : 'zh-CN',
        themeId,
        contentDensity,
        customStylePrompt: body.customStylePrompt?.trim() || undefined,
        enableWebSearch:
          typeof body.enableWebSearch === 'boolean'
            ? body.enableWebSearch
            : aiConfig.enableWebSearch,
      },
      aiConfig,
    );

    return NextResponse.json({ outline });
  } catch (err) {
    if (isProtectedServerKeyError(err)) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 403 });
    }
    const message = err instanceof Error ? err.message : '大纲生成失败';
    const code = err instanceof PipelineKeyRequiredError ? err.code : undefined;
    return NextResponse.json({ error: message, ...(code ? { code } : {}) }, { status: 400 });
  }
}
