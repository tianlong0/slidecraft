import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/guard';
import { DeckSpecSchema } from '@/lib/schema/slide-spec';
import { deleteDeck, getDeck, saveDeck } from '@/lib/storage/deck-store';

export const runtime = 'nodejs';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const deck = await getDeck(id, auth.ownerId);
  if (!deck) {
    return NextResponse.json({ error: '未找到指定演示文稿' }, { status: 404 });
  }
  return NextResponse.json({ deck });
}

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await context.params;
    const body = (await req.json()) as { deck?: unknown };
    const raw = (body.deck ?? body) as Record<string, unknown>;
    const parsed = DeckSpecSchema.parse({ ...raw, id });
    const saved = await saveDeck(parsed, auth.ownerId);
    return NextResponse.json({ deck: saved });
  } catch (err) {
    const message = err instanceof Error ? err.message : '更新文稿失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const ok = await deleteDeck(id, auth.ownerId);
  return NextResponse.json({ ok });
}
