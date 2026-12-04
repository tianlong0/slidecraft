import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { createShowcaseDemoDeck } from '../src/lib/demo/showcase-deck';
import { measureAndRepairSlide } from '../src/lib/compiler/layout-measurer';
import { compileDeckToPptx } from '../src/lib/compiler/pptx-compiler';
import { compileDeckToPdf } from '../src/lib/compiler/pdf-compiler';
import { convertSlideToFreeform } from '../src/lib/compiler/to-freeform';
import { closeBrowserPool } from '../src/lib/compiler/browser-pool';
import { parseUploadedDocument } from '../src/lib/ai/document-parser';
import {
  buildReconstructedDeckFromResults,
  makeoverParsedPptxToDeck,
} from '../src/lib/ai/pipeline';
import {
  fillNativeTemplateViaPython,
  parsePptxViaPython,
  reconstructImageViaPython,
  reconstructPdfViaPython,
  shutdownPythonWorker,
} from '../src/lib/python/bridge';
import type { SlideSpec } from '../src/lib/schema/slide-spec';

function dataUrlToBuffer(dataUrl: string): Buffer {
  const b64 = dataUrl.includes(',') ? dataUrl.split(',', 2)[1] : dataUrl;
  return Buffer.from(b64, 'base64');
}

async function main() {
  const outDir = path.join(process.cwd(), 'data', 'exports');
  await fs.mkdir(outDir, { recursive: true });

  console.log('1) Testing Markdown document parser...');
  const mdSample = Buffer.from('# 测试战略文档\n\n- 指标一：增长 150%\n- 指标二：效率提升 4 倍', 'utf-8');
  const parsedMd = await parseUploadedDocument('strategy.md', mdSample);
  assert.ok(parsedMd.charCount > 10, 'Markdown parse failed');

  console.log('2) Creating upgraded Magazine Showcase Demo Deck (9 slides) + fullbleed-visual slide check...');
  const deck = createShowcaseDemoDeck('obsidian-gold', '幻构动力 · SlideCraft');
  assert.equal(deck.slides.length, 9, 'Expected 9 slides in showcase deck');

  for (let i = 0; i < deck.slides.length; i++) {
    const res = await measureAndRepairSlide(deck.slides[i], deck.designSystem, i, deck.slides.length, {
      captureScreenshot: true,
      deviceScaleFactor: 1.5,
    });
    console.log(
      `   Slide ${i + 1} (${deck.slides[i].archetype}): elements=${res.elements.length}, fixed=${res.audit.overflowFixedCount}, remainingOverflows=${res.audit.remainingOverflows}`,
    );
    assert.equal(res.audit.remainingOverflows, 0, `Slide ${i + 1} has overflows!`);
    if (res.screenshotBase64) {
      await fs.writeFile(
        path.join(outDir, `preview-slide-${i + 1}.png`),
        Buffer.from(res.screenshotBase64, 'base64'),
      );
    }
  }

  // Test fullbleed-visual archetype layout & overflow
  const fullbleedSlide: SlideSpec = {
    id: 'test-fullbleed',
    archetype: 'fullbleed-visual',
    kicker: 'VISION 2026',
    title: '破框而出的视觉质感\n定义下一代商业演示美学',
    subtitle: '全幅视觉背景压暗渐变遮罩，配合极简无边框底部核心指标带，让页面呼吸感倍增。',
    items: [
      { value: '14套', title: '杂志版式原型', description: '全场景覆盖战略与汇报' },
      { value: '4层', title: '参考图逆向拆解', description: '文字擦除与独立抠图' },
      { value: '100%', title: 'WPS 原生可编辑', description: '拒绝死图交付' },
    ],
  };
  const fbRes = await measureAndRepairSlide(fullbleedSlide, deck.designSystem, 0, 1, {
    captureScreenshot: true,
    deviceScaleFactor: 1.5,
  });
  assert.equal(fbRes.audit.remainingOverflows, 0, 'fullbleed-visual overflowed');
  if (fbRes.screenshotBase64) {
    await fs.writeFile(
      path.join(outDir, 'preview-fullbleed.png'),
      Buffer.from(fbRes.screenshotBase64, 'base64'),
    );
  }

  console.log('3) Compiling Magazine Showcase .pptx & .pdf...');
  const { buffer: pptxBuf } = await compileDeckToPptx(deck);
  const pptxPath = path.join(outDir, 'verify-showcase.pptx');
  await fs.writeFile(pptxPath, pptxBuf);

  const zip = await JSZip.loadAsync(pptxBuf);
  const files = Object.keys(zip.files);
  for (let i = 1; i <= 9; i++) {
    assert.ok(files.includes(`ppt/slides/slide${i}.xml`), `Missing slide${i}.xml`);
  }
  assert.ok(files.includes('ppt/charts/chart1.xml'), 'Missing native chart1.xml');
  const slide1Xml = await zip.file('ppt/slides/slide1.xml')!.async('string');
  assert.ok(slide1Xml.includes('<a:ea typeface="Microsoft YaHei"'), 'Missing <a:ea> font injection');
  assert.ok(slide1Xml.includes('<a:gradFill'), 'Missing DrawingML <a:gradFill>');
  const slide8Xml = await zip.file('ppt/slides/slide8.xml')!.async('string');
  assert.ok(slide8Xml.includes('<a:tbl>'), 'Missing native <a:tbl> in slide8.xml');
  console.log(`   OK: verify-showcase.pptx (${(pptxBuf.length / 1024).toFixed(1)} KB) validated.`);

  const pdfBuf = await compileDeckToPdf(deck);
  const pdfPath = path.join(outDir, 'verify-showcase.pdf');
  await fs.writeFile(pdfPath, pdfBuf);
  assert.equal(pdfBuf.subarray(0, 5).toString('utf-8'), '%PDF-', 'Invalid PDF header');
  assert.ok(pdfBuf.length < 15 * 1024 * 1024, `PDF unexpectedly large: ${(pdfBuf.length / 1024 / 1024).toFixed(1)} MB`);
  console.log(`   OK: verify-showcase.pdf (${(pdfBuf.length / 1024).toFixed(1)} KB) written.`);

  console.log('4) Testing real multi-page Chinese PDF text extraction (unpdf)...');
  const parsedPdf = await parseUploadedDocument('verify-showcase.pdf', pdfBuf);
  assert.ok(parsedPdf.text.includes('智构') || parsedPdf.charCount > 100, 'PDF text extraction empty');
  console.log(`   OK: Extracted ${parsedPdf.charCount} chars from generated PDF.`);

  console.log('5) Testing 4-Layer Reference Image Reconstruction (RapidOCR + OpenCV Inpaint + Graphic Isolation)...');
  const slide1Png = await fs.readFile(path.join(outDir, 'preview-slide-1.png'));
  const slide5Png = await fs.readFile(path.join(outDir, 'preview-slide-5.png'));
  const recon1 = await reconstructImageViaPython(slide1Png.toString('base64'), { extractGraphics: true });
  const recon5 = await reconstructImageViaPython(slide5Png.toString('base64'), { extractGraphics: true });
  console.log('   Slide 1 recon stats:', recon1.stats);
  console.log('   Slide 5 recon stats:', recon5.stats);
  assert.ok(recon1.stats.mergedTextBlocks >= 4, 'Expected >=4 merged OCR text blocks on slide 1');
  assert.ok(recon5.stats.mergedTextBlocks >= 4, 'Expected >=4 merged OCR text blocks on slide 5');

  await fs.writeFile(path.join(outDir, 'recon-clean-bg-1.png'), dataUrlToBuffer(recon1.backgroundDataUrl));
  await fs.writeFile(path.join(outDir, 'recon-clean-bg-5.png'), dataUrlToBuffer(recon5.backgroundDataUrl));

  const reconDeck = buildReconstructedDeckFromResults({
    title: '4层参考图还原验收稿',
    results: [recon1, recon5],
  });
  const reconShot1 = await measureAndRepairSlide(reconDeck.slides[0], reconDeck.designSystem, 0, 2, {
    captureScreenshot: true,
    deviceScaleFactor: 1.5,
  });
  if (reconShot1.screenshotBase64) {
    await fs.writeFile(
      path.join(outDir, 'recon-rebuilt-1.png'),
      Buffer.from(reconShot1.screenshotBase64, 'base64'),
    );
  }
  const { buffer: reconPptxBuf } = await compileDeckToPptx(reconDeck);
  await fs.writeFile(path.join(outDir, 'verify-reconstructed.pptx'), reconPptxBuf);
  const reconZip = await JSZip.loadAsync(reconPptxBuf);
  const reconSlide1Xml = await reconZip.file('ppt/slides/slide1.xml')!.async('string');
  assert.ok(reconSlide1Xml.includes('<p:txBody>'), 'Reconstructed slide 1 missing native editable textboxes');
  assert.ok(reconSlide1Xml.includes('<a:ea typeface="Microsoft YaHei"'), 'Reconstructed slide 1 missing <a:ea>');
  console.log(`   OK: verify-reconstructed.pptx (${(reconPptxBuf.length / 1024).toFixed(1)} KB) validated.`);

  console.log('6) Testing Multi-Page Dead PDF 4-Layer Reconstruction (maxPages=2)...');
  const pdfRecon = await reconstructPdfViaPython(pdfBuf.toString('base64'), {
    maxPages: 2,
    extractGraphics: true,
  });
  assert.equal(pdfRecon.processedPages, 2, 'Expected 2 reconstructed PDF pages');
  console.log('   OK: Reconstructed 2 PDF pages -> stats:', pdfRecon.slides.map((s) => s.stats));

  console.log('7) Testing Old .pptx Parse + Makeover + Native Corporate Template Filler...');
  const parsedPptx = await parsePptxViaPython(pptxBuf.toString('base64'));
  assert.equal(parsedPptx.slideCount, 9, 'Expected 9 parsed slides from verify-showcase.pptx');
  const mkDeck = await makeoverParsedPptxToDeck({
    fileName: 'old-client-deck.pptx',
    parsedSlides: parsedPptx.slides,
    themeId: 'editorial-ivory',
    brandName: '重构客户演示',
  });
  const { buffer: mkPptxBuf } = await compileDeckToPptx(mkDeck);
  await fs.writeFile(path.join(outDir, 'verify-makeover.pptx'), mkPptxBuf);
  console.log(`   OK: Makeover PPTX written (${(mkPptxBuf.length / 1024).toFixed(1)} KB).`);

  const filled = await fillNativeTemplateViaPython(pptxBuf.toString('base64'), deck);
  const filledBuf = Buffer.from(filled.pptxBase64, 'base64');
  await fs.writeFile(path.join(outDir, 'verify-template-filled.pptx'), filledBuf);
  const filledZip = await JSZip.loadAsync(filledBuf);
  assert.ok(filledZip.file('ppt/slides/slide1.xml'), 'Template-filled PPTX missing slide1.xml');
  console.log(`   OK: Native template-filled PPTX written (${(filledBuf.length / 1024).toFixed(1)} KB).`);

  console.log('8) Testing Structured -> Freeform Unlock Conversion on Chart Slide...');
  const unlockedChartSlide = await convertSlideToFreeform(
    deck.slides[5],
    deck.designSystem,
    5,
    deck.slides.length,
  );
  assert.equal(unlockedChartSlide.archetype, 'freeform-canvas');
  assert.ok(
    unlockedChartSlide.freeform?.elements.some((e) => e.kind === 'chart'),
    'Unlocked slide 6 should retain native chart element',
  );
  const unlockedDeck = {
    ...deck,
    slides: [unlockedChartSlide],
  };
  const { buffer: unlockedPptxBuf } = await compileDeckToPptx(unlockedDeck);
  const unlockedZip = await JSZip.loadAsync(unlockedPptxBuf);
  const hasUnlockedChart = Object.keys(unlockedZip.files).some((f) => /^ppt\/charts\/chart\d+\.xml$/.test(f));
  assert.ok(hasUnlockedChart, 'Unlocked chart slide lost native chart xml');
  console.log('   OK: Structured -> Freeform unlock retains native chart export.');

  await closeBrowserPool();
  shutdownPythonWorker();
  console.log('\nALL V2.0 E2E VERIFICATIONS PASSED SUCCESSFULLY.');
}

main().catch(async (err) => {
  console.error('E2E verification failed:', err);
  await closeBrowserPool().catch(() => {});
  shutdownPythonWorker();
  process.exit(1);
});
