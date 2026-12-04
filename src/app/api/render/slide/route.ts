import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/guard';
import { measureAndRepairSlide } from '@/lib/compiler/layout-measurer';
import { renderSlideHtml } from '@/lib/renderer/slide-html';
import { DeckAssetSchema, DesignSystemSchema, SlideSpecSchema } from '@/lib/schema/slide-spec';
import { z } from 'zod';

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
      runAudit?: boolean;
    };

    const slide = SlideSpecSchema.parse(body.slide);
    const designSystem = DesignSystemSchema.parse(body.designSystem);
    const assets = body.assets ? z.record(DeckAssetSchema).parse(body.assets) : undefined;
    const slideIndex = Number(body.slideIndex) || 0;
    const totalSlides = Number(body.totalSlides) || 1;
    const deckTitle = typeof body.deckTitle === 'string' ? body.deckTitle : undefined;

    const html = renderSlideHtml(slide, designSystem, slideIndex, totalSlides, {
      deckTitle,
      assets,
    });
    if (body.runAudit) {
      const measured = await measureAndRepairSlide(
        slide,
        designSystem,
        slideIndex,
        totalSlides,
        { deckTitle, assets },
      );
      return NextResponse.json({ html, audit: measured.audit });
    }

    return NextResponse.json({ html });
  } catch (err) {
    const message = err instanceof Error ? err.message : '幻灯片渲染失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
