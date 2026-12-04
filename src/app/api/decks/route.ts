import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/guard';
import { DeckSpecSchema } from '@/lib/schema/slide-spec';
import { deleteDeck, listDecks, saveDeck } from '@/lib/storage/deck-store';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const decks = await listDecks(auth.ownerId);
  return NextResponse.json({ decks });
}

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = (await req.json()) as { deck?: unknown };
    const parsed = DeckSpecSchema.parse(body.deck ?? body);
    const saved = await saveDeck(parsed, auth.ownerId);
    return NextResponse.json({ deck: saved });
  } catch (err) {
    const message = err instanceof Error ? err.message : '保存文稿失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = (await req.json()) as { ids?: unknown };
    if (!Array.isArray(body?.ids)) {
      return NextResponse.json({ error: '请提供有效的文稿 ID 列表' }, { status: 400 });
    }
    const cleanIds = Array.from(
      new Set(
        body.ids
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    );
    if (cleanIds.length === 0) {
      return NextResponse.json({ error: '未包含可删除的文稿 ID' }, { status: 400 });
    }
    const ownerId = auth.ownerId;
    const results = await Promise.all(cleanIds.map((id) => deleteDeck(id, ownerId)));
    const deletedCount = results.filter(Boolean).length;
    return NextResponse.json({ ok: true, deletedCount });
  } catch (err) {
    const message = err instanceof Error ? err.message : '批量删除文稿失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
