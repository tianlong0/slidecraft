import { NextRequest, NextResponse } from 'next/server';
import {
  isProtectedServerKeyError,
  resolveAiConfig,
  type AiProviderConfig,
} from '@/lib/ai/config';
import { makeoverParsedPptxToDeck } from '@/lib/ai/pipeline';
import { requireAuth } from '@/lib/auth/guard';
import { parsePptxViaPython } from '@/lib/python/bridge';
import { ThemeIdSchema } from '@/lib/schema/slide-spec';
import { saveDeck } from '@/lib/storage/deck-store';
import { saveTemplateFile } from '@/lib/storage/template-store';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const formData = await req.formData();
    const file = formData.get('file');
    if (!(file instanceof File)) {
      return NextResponse.json({ error: '请先上传 .pptx 文件' }, { status: 400 });
    }
    if (!file.name.toLowerCase().endsWith('.pptx')) {
      return NextResponse.json({ error: '请上传标准 .pptx 格式文件' }, { status: 400 });
    }
    if (file.size > 40 * 1024 * 1024) {
      return NextResponse.json({ error: 'PPTX 文件大小请控制在 40MB 以内' }, { status: 400 });
    }

    const mode = String(formData.get('mode') || 'makeover');
    const buf = Buffer.from(await file.arrayBuffer());
    const b64 = buf.toString('base64');

    const parsed = await parsePptxViaPython(b64);
    const ownerId = auth.ownerId;

    if (mode === 'template') {
      const templateId = await saveTemplateFile(buf, ownerId);
      return NextResponse.json({
        templateId,
        fileName: file.name,
        slideCount: parsed.slideCount,
        previewTitles: parsed.slides.slice(0, 6).map((s) => s.title),
      });
    }

    const themeCheck = ThemeIdSchema.safeParse(formData.get('themeId'));
    const themeId = themeCheck.success ? themeCheck.data : 'obsidian-gold';
    const brandName = String(formData.get('brandName') || '').trim() || undefined;
    let clientAi: Partial<AiProviderConfig> | undefined;
    const rawAi = formData.get('aiConfig');
    if (typeof rawAi === 'string' && rawAi.trim()) {
      try {
        clientAi = JSON.parse(rawAi);
      } catch {
        // ignore invalid aiConfig string
      }
    }

    const aiConfig = resolveAiConfig(clientAi, {
      allowEnvKeys: auth.allowServerKeys,
    });
    const deck = await makeoverParsedPptxToDeck({
      fileName: file.name,
      parsedSlides: parsed.slides,
      themeId,
      brandName,
      aiConfig,
    });

    const saved = await saveDeck(deck, ownerId);
    return NextResponse.json({
      deck: saved,
      originalSlideCount: parsed.slideCount,
    });
  } catch (err) {
    if (isProtectedServerKeyError(err)) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 403 });
    }
    const message = err instanceof Error ? err.message : 'PPTX 解析与重构失败';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
