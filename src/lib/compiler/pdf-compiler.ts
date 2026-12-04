import { withChromiumPage } from '@/lib/compiler/browser-pool';
import { buildCssFontStack, renderSlideHtml } from '@/lib/renderer/slide-html';
import type { DeckSpec } from '@/lib/schema/slide-spec';

export async function compileDeckToPdf(deck: DeckSpec): Promise<Buffer> {
  const total = deck.slides.length;
  const slideFragments: string[] = [];

  for (let i = 0; i < total; i++) {
    const html = renderSlideHtml(deck.slides[i], deck.designSystem, i, total, {
      deckTitle: deck.title,
      assets: deck.assets,
    });
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) {
      slideFragments.push(`<div class="pdf-page">${bodyMatch[1]}</div>`);
    }
  }

  const fontStack = buildCssFontStack(deck.designSystem.typography.bodyFont, deck.designSystem);

  const combinedHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    @page {
      size: 1280px 720px;
      margin: 0;
    }
    *, *::before, *::after {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    html, body {
      margin: 0;
      padding: 0;
      background: ${deck.designSystem.palette.bg};
      color: ${deck.designSystem.palette.textPrimary};
      font-family: ${fontStack};
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .pdf-page {
      width: 1280px;
      height: 720px;
      overflow: hidden;
      position: relative;
      page-break-after: always;
      break-after: page;
    }
    .pdf-page:last-child {
      page-break-after: auto;
      break-after: auto;
    }
    .slide-root {
      position: relative;
      width: 1280px;
      height: 720px;
      overflow: hidden;
    }
  </style>
</head>
<body>
  ${slideFragments.join('\n')}
</body>
</html>`;

  return withChromiumPage({ width: 1280, height: 720, deviceScaleFactor: 2 }, async (page) => {
    await page.setContent(combinedHtml, { waitUntil: 'load' });
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    const pdfBuf = await page.pdf({
      width: '1280px',
      height: '720px',
      printBackground: true,
      margin: { top: '0px', right: '0px', bottom: '0px', left: '0px' },
    });
    return Buffer.from(pdfBuf);
  });
}
