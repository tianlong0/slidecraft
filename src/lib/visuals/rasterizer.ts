import { withChromiumPage } from '@/lib/compiler/browser-pool';

const rasterCache = new Map<string, string>();

export async function rasterizeSvgDataUrlToPng(
  dataUrl: string,
  width: number,
  height: number,
): Promise<string> {
  if (!dataUrl || !dataUrl.startsWith('data:image/svg+xml')) {
    return dataUrl;
  }

  const cacheKey = `${width}x${height}:${dataUrl.length}:${dataUrl.slice(-48)}`;
  const cached = rasterCache.get(cacheKey);
  if (cached) return cached;

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><style>
  html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: transparent; }
  img { display: block; width: 100%; height: 100%; object-fit: fill; }
</style></head>
<body><img src="${dataUrl}" alt="" /></body>
</html>`;

  const pngDataUrl = await withChromiumPage(
    { width, height, deviceScaleFactor: 1.5 },
    async (page) => {
      await page.setContent(html, { waitUntil: 'load' });
      const buf = await page.screenshot({ type: 'png', omitBackground: true });
      return `data:image/png;base64,${buf.toString('base64')}`;
    },
  );

  rasterCache.set(cacheKey, pngDataUrl);
  return pngDataUrl;
}
