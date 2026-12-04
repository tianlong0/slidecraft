import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';
import { postProcessPptxBuffer } from '@/lib/compiler/ooxml-postprocess';
import { fillNativeTemplateViaPython } from '@/lib/python/bridge';
import { DeckSpecSchema, type DeckSpec } from '@/lib/schema/slide-spec';
import { getDeck } from '@/lib/storage/deck-store';
import { readTemplateFile } from '@/lib/storage/template-store';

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
      templateId?: string;
      deckId?: string;
      deck?: unknown;
    };

    const rawTemplateId = String(body.templateId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!rawTemplateId) {
      return NextResponse.json({ error: '请先在首页上传企业 .pptx 母版' }, { status: 400 });
    }

    const ownerId = auth.ownerId;
    const tmplBuf = await readTemplateFile(rawTemplateId, ownerId);
    if (!tmplBuf) {
      return NextResponse.json({ error: '未找到对应的企业母版文件，请重新上传' }, { status: 404 });
    }

    let deck: DeckSpec | null = null;
    if (body.deck) {
      deck = DeckSpecSchema.parse(body.deck);
    } else if (body.deckId) {
      deck = await getDeck(body.deckId, ownerId);
    }
    if (!deck) {
      return NextResponse.json({ error: '未提供有效的演示文稿' }, { status: 400 });
    }

    const filled = await fillNativeTemplateViaPython(tmplBuf.toString('base64'), deck);
    const rawOut = Buffer.from(filled.pptxBase64, 'base64');
    const cjkFont = deck.designSystem.typography.bodyFont || 'Microsoft YaHei';
    const finalBuf = await postProcessPptxBuffer(rawOut, { cjkFont });

    const safeFileName = (deck.title || 'Template-Filled').replace(/[\\/:*?"<>|]/g, '_');
    const encodedName = encodeURIComponent(`${safeFileName}-企业母版.pptx`);

    return new Response(new Uint8Array(finalBuf), {
      status: 200,
      headers: {
        'Content-Type':
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'Content-Disposition': `attachment; filename="template-filled.pptx"; filename*=UTF-8''${encodedName}`,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '套用企业母版导出失败';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
