import { NextRequest, NextResponse } from 'next/server';
import {
  isProtectedServerKeyError,
  resolveAiConfig,
  type AiProviderConfig,
} from '@/lib/ai/config';
import { generateLayeredVisualAsset } from '@/lib/ai/image-provider';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';
import { DesignSystemSchema } from '@/lib/schema/slide-spec';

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
      prompt?: string;
      kind?: 'cover-bg' | 'content-bg' | 'editorial-illustration';
      designSystem: unknown;
      variantIndex?: number;
      styleReferenceDataUrl?: string;
      styleReferenceDataUrls?: string[];
      aiConfig?: Partial<AiProviderConfig>;
    };

    const ds = DesignSystemSchema.parse(body.designSystem);
    const aiConfig = resolveAiConfig(body.aiConfig, {
      allowEnvKeys: auth.allowServerKeys,
    });
    const kind = body.kind || 'editorial-illustration';
    const prompt = (body.prompt || 'minimal executive architectural art').trim();
    const styleReferenceDataUrls =
      Array.isArray(body.styleReferenceDataUrls) && body.styleReferenceDataUrls.length > 0
        ? body.styleReferenceDataUrls
        : [ds.masterStyleAnchorUrl, ds.masterContentAnchorUrl].filter((u): u is string => Boolean(u));

    const result = await generateLayeredVisualAsset(
      {
        kind,
        prompt,
        designSystem: ds,
        seed: `${prompt}-${Date.now()}`,
        variantIndex: Number(body.variantIndex) || 0,
        styleReferenceDataUrl: body.styleReferenceDataUrl || ds.masterStyleAnchorUrl,
        styleReferenceDataUrls,
      },
      aiConfig,
    );

    return NextResponse.json({
      imageDataUrl: result.dataUrl,
      source: result.source,
    });
  } catch (err) {
    if (isProtectedServerKeyError(err)) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 403 });
    }
    const message = err instanceof Error ? err.message : '单页重新生图失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
