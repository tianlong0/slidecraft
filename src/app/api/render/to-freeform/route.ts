import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuth } from '@/lib/auth/guard';
import { convertSlideToFreeform } from '@/lib/compiler/to-freeform';
import { DeckAssetSchema, DesignSystemSchema, SlideSpecSchema } from '@/lib/schema/slide-spec';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = (await req.json()) as {
      slide: unknown;
      designSystem: unknown;
      slideIndex?: number;
      totalSlides?: number;
      deckTitle?: string;
      assets?: unknown;
    };

    const slide = SlideSpecSchema.parse(body.slide);
    const ds = DesignSystemSchema.parse(body.designSystem);
    const assets = body.assets ? z.record(DeckAssetSchema).parse(body.assets) : undefined;
    const converted = await convertSlideToFreeform(
      slide,
      ds,
      Number(body.slideIndex) || 0,
      Number(body.totalSlides) || 1,
      {
        deckTitle: typeof body.deckTitle === 'string' ? body.deckTitle : undefined,
        assets,
      },
    );

    return NextResponse.json({ slide: converted });
  } catch (err) {
    const message = err instanceof Error ? err.message : '转换为自由图层失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
