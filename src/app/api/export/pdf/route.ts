import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';
import { compileDeckToPdf } from '@/lib/compiler/pdf-compiler';
import { DeckSpecSchema, type DeckSpec } from '@/lib/schema/slide-spec';
import { getDeck } from '@/lib/storage/deck-store';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  if (auth.isGuest) {
    const rateLimited = enforceGuestApiRateLimit(req);
    if (rateLimited) return rateLimited;
  }

  try {
    const body = (await req.json()) as { deckId?: string; deck?: unknown };
    let deck: DeckSpec | null = null;

    if (body.deck) {
      deck = DeckSpecSchema.parse(body.deck);
    } else if (body.deckId) {
      deck = await getDeck(body.deckId, auth.ownerId);
    }

    if (!deck) {
      return NextResponse.json({ error: '未提供有效的演示文稿数据' }, { status: 400 });
    }

    const pdfBuf = await compileDeckToPdf(deck);
    const safeFileName = (deck.title || 'SlideCraft-Deck').replace(/[\\/:*?"<>|]/g, '_');
    const encodedName = encodeURIComponent(`${safeFileName}.pdf`);

    return new Response(new Uint8Array(pdfBuf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="slidecraft-deck.pdf"; filename*=UTF-8''${encodedName}`,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '导出 PDF 失败';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
