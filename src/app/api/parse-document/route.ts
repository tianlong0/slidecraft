import { NextRequest, NextResponse } from 'next/server';
import { parseUploadedDocument } from '@/lib/ai/document-parser';
import { requireAuth } from '@/lib/auth/guard';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const formData = await req.formData();
    const file = formData.get('file');
    if (!(file instanceof File)) {
      return NextResponse.json({ error: '请先选择要上传的文档文件' }, { status: 400 });
    }
    if (file.size > 20 * 1024 * 1024) {
      return NextResponse.json({ error: '单个文档大小请控制在 20MB 以内' }, { status: 400 });
    }

    const arrayBuf = await file.arrayBuffer();
    const result = await parseUploadedDocument(file.name, Buffer.from(arrayBuf));
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : '文档解析失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
