import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/guard';
import { createShowcaseDemoDeck } from '@/lib/demo/showcase-deck';
import { ThemeIdSchema } from '@/lib/schema/slide-spec';
import { saveDeck } from '@/lib/storage/deck-store';
import { resolveConcreteThemeId } from '@/lib/themes/presets';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = (await req.json().catch(() => ({}))) as {
      themeId?: string;
      brandName?: string;
    };
    const themeCheck = ThemeIdSchema.safeParse(body.themeId);
    const themeId = resolveConcreteThemeId(
      themeCheck.success ? themeCheck.data : 'obsidian-gold',
      'obsidian-gold',
    );
    const deck = createShowcaseDemoDeck(
      themeId,
      body.brandName?.trim() || '幻构动力 · SlideCraft',
    );
    const saved = await saveDeck(deck, auth.ownerId);
    return NextResponse.json({ deck: saved });
  } catch (err) {
    const message = err instanceof Error ? err.message : '创建示例文稿失败';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
