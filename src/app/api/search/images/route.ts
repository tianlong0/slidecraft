import { NextRequest, NextResponse } from 'next/server';
import {
  fetchAndNormalizeWebImage,
  isSafePublicHttpUrl,
  probeReachableWebImages,
  proxyFetchWebImageBytes,
  searchWebImages,
  type ImageOrientation,
} from '@/lib/ai/web-search';
import { isAuthEnabled } from '@/lib/auth/config';
import { requireAuth } from '@/lib/auth/guard';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const rawUrl = (req.nextUrl.searchParams.get('url') || '').trim();
    const rawThumb = (req.nextUrl.searchParams.get('thumb') || '').trim();
    const rawSource = req.nextUrl.searchParams.get('source') || undefined;
    if (!rawUrl || !isSafePublicHttpUrl(rawUrl)) {
      return NextResponse.json({ error: '无效或不受信任的图片链接' }, { status: 400 });
    }
    const safeThumb = rawThumb && isSafePublicHttpUrl(rawThumb) ? rawThumb : undefined;
    const source =
      rawSource === 'bing' || rawSource === 'baidu' || rawSource === 'wikimedia'
        ? rawSource
        : undefined;
    const fetched = await proxyFetchWebImageBytes(rawUrl, source, safeThumb);
    if (!fetched) {
      return NextResponse.json({ error: '图片预览加载失败' }, { status: 502 });
    }
    return new NextResponse(new Uint8Array(fetched.buffer), {
      status: 200,
      headers: {
        'Content-Type': fetched.mime,
        'Cache-Control': isAuthEnabled() ? 'private, max-age=3600' : 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return NextResponse.json({ error: '图片预览服务异常' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = (await req.json()) as {
      mode?: 'search' | 'fetch';
      query?: string;
      orientation?: ImageOrientation;
      limit?: number;
      language?: 'zh-CN' | 'en-US';
      url?: string;
      thumbUrl?: string;
      source?: 'bing' | 'baidu' | 'wikimedia';
      maxEdge?: number;
    };

    if (body.mode === 'fetch') {
      const rawUrl = (body.url || '').trim();
      if (!rawUrl || !isSafePublicHttpUrl(rawUrl)) {
        return NextResponse.json({ error: '无效或不受信任的图片链接' }, { status: 400 });
      }
      const thumbUrl =
        body.thumbUrl && isSafePublicHttpUrl(body.thumbUrl) ? body.thumbUrl.trim() : undefined;
      const result = await fetchAndNormalizeWebImage({
        url: rawUrl,
        thumbUrl,
        source: body.source,
        maxEdge: body.maxEdge ?? 1440,
        minEdge: 160,
      });
      if (!result) {
        return NextResponse.json(
          { error: '图片下载失败或源站禁止外链，请换一张实景图重试' },
          { status: 502 },
        );
      }
      return NextResponse.json({
        dataUrl: result.dataUrl,
        width: result.width,
        height: result.height,
        sourceUrl: result.usedUrl,
      });
    }

    const query = (body.query || '').trim();
    if (!query) {
      return NextResponse.json({ error: '请输入要搜索的图片关键词' }, { status: 400 });
    }

    const orientation: ImageOrientation =
      body.orientation === 'landscape' ||
      body.orientation === 'portrait' ||
      body.orientation === 'square'
        ? body.orientation
        : 'any';

    const requestedLimit = Math.max(4, Math.min(20, Number(body.limit) || 12));
    const rawResults = await searchWebImages(query, {
      orientation,
      limit: Math.min(20, requestedLimit + 6),
      language: body.language === 'en-US' ? 'en-US' : 'zh-CN',
    });
    const verified = await probeReachableWebImages(rawResults, requestedLimit);

    return NextResponse.json({
      query,
      results: verified,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '联网搜图服务异常';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
