import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';
import { compileDeckToPptx } from '@/lib/compiler/pptx-compiler';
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

    const { buffer, audits } = await compileDeckToPptx(deck);
    const fixedCount = audits.reduce((acc, a) => acc + a.overflowFixedCount, 0);
    const remainingOverflows = audits.reduce((acc, a) => acc + a.remainingOverflows, 0);

    const safeFileName = (deck.title || 'SlideCraft-Deck').replace(/[\\/:*?"<>|]/g, '_');
    const encodedName = encodeURIComponent(`${safeFileName}.pptx`);

    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type':
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'Content-Disposition': `attachment; filename="slidecraft-deck.pptx"; filename*=UTF-8''${encodedName}`,
        'X-Layout-Overflow-Fixed': String(fixedCount),
        'X-Layout-Remaining-Overflows': String(remainingOverflows),
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '导出 PPTX 失败';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
