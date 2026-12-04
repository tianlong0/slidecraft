import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';
import { verifyAndFixAlphaViaPython } from '@/lib/python/bridge';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  if (auth.isGuest) {
    const rateLimited = enforceGuestApiRateLimit(req);
    if (rateLimited) return rateLimited;
  }

  try {
    const body = (await req.json()) as { imageDataUrl?: string };
    const imageDataUrl = String(body.imageDataUrl || '').trim();
    if (!imageDataUrl) {
      return NextResponse.json({ error: '请提供需要透明抠图的图片数据' }, { status: 400 });
    }
    if (imageDataUrl.startsWith('data:image/svg+xml')) {
      return NextResponse.json({
        dataUrl: imageDataUrl,
        wasTrueTransparent: true,
        fixedViaFallback: false,
        detectedCheckerboard: false,
      });
    }

    const res = await verifyAndFixAlphaViaPython(imageDataUrl);
    return NextResponse.json({
      dataUrl: res.dataUrl,
      wasTrueTransparent: res.wasTrueTransparent,
      fixedViaFallback: res.fixedViaFallback,
      detectedCheckerboard: res.detectedCheckerboard,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '透明抠图处理失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
