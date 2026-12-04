import { NextRequest, NextResponse } from 'next/server';
import {
  isProtectedServerKeyError,
  resolveAiConfig,
  type AiProviderConfig,
} from '@/lib/ai/config';
import { requireAuth } from '@/lib/auth/guard';
import { enforceGuestApiRateLimit } from '@/lib/auth/rate-limit';
import {
  auditAndRefineSlideAgainstReference,
  forwardAuthorSlideFromGrid,
  resolveSafeZoneRect,
  runDeterministicLayoutSanityPass,
} from '@/lib/ai/forward-author';
import {
  generateFullSlideVisualImage,
  hasExternalImageProvider,
} from '@/lib/ai/image-provider';
import { callChatCompletion, extractJsonFromText } from '@/lib/ai/llm-provider';
import { snapElementsToDesignTokens } from '@/lib/ai/visual-decompiler';
import type { WebImageDataResult } from '@/lib/ai/web-search';
import { measureAndRepairSlide } from '@/lib/compiler/layout-measurer';
import { readRasterImageDimensions } from '@/lib/compiler/pptx-compiler';
import { computeVisualFidelityViaPython } from '@/lib/python/bridge';
import { buildGlassTintMaterialPatch } from '@/lib/renderer/slide-html';
import {
  DesignSystemSchema,
  FreeformElementSchema,
  SlideSpecSchema,
  formatSlideItemToOutlineKeyPoint,
  type CreationMode,
  type DeckAssetLibrary,
  type DesignSystem,
  type FidelityReport,
  type FreeformElement,
  type OutlineSlide,
  type SlideArchetype,
  type SlideSpec,
} from '@/lib/schema/slide-spec';

export const runtime = 'nodejs';

function isRasterDataUrl(url?: string): boolean {
  return Boolean(url && url.startsWith('data:image/') && !url.startsWith('data:image/svg+xml'));
}

async function finalizeAndAuditEditedSlide(params: {
  slide: SlideSpec;
  ds: DesignSystem;
  slideIndex: number;
  totalSlides: number;
  deckTitle: string;
  assets?: DeckAssetLibrary;
  aiConfig: AiProviderConfig;
  mode: 'patch' | 'redraw' | 'create';
  prefetchedAttachedSourceUrls?: string[];
}): Promise<SlideSpec> {
  const {
    slide,
    ds,
    slideIndex,
    totalSlides,
    deckTitle,
    assets,
    aiConfig,
    mode,
    prefetchedAttachedSourceUrls,
  } = params;
  const isContent =
    slide.masterChrome !== 'hide' &&
    slide.sourceArchetype !== 'hero-cover' &&
    slide.sourceArchetype !== 'closing-cta' &&
    slide.sourceArchetype !== 'section-divider';

  if (slide.archetype === 'freeform-canvas' && slide.freeform) {
    const safeRect = resolveSafeZoneRect(ds, isContent, slide.masterChrome !== 'hide');
    slide.freeform.elements = runDeterministicLayoutSanityPass(slide.freeform.elements, {
      safeRect,
      minCardGapPx: 12,
      preserveNativeChrome: slide.masterChrome === 'hide',
    }).elements;
  }

  const refPreview =
    slide.archetype === 'freeform-canvas' && isRasterDataUrl(slide.freeform?.originalPreviewUrl)
      ? slide.freeform!.originalPreviewUrl!
      : undefined;

  try {
    const audit = await measureAndRepairSlide(slide, ds, slideIndex, totalSlides, {
      deckTitle,
      assets,
      repairFreeformOverflow: true,
      captureScreenshot: Boolean(refPreview),
      deviceScaleFactor: 1,
    });

    if (refPreview && audit.screenshotBase64 && slide.archetype === 'freeform-canvas' && slide.freeform) {
      if (mode === 'redraw') {
        await auditAndRefineSlideAgainstReference({
          slide,
          ds,
          gridCellRefUrl: refPreview,
          slideIndex,
          totalSlides,
          deckTitle,
          assets,
          aiConfig,
          referenceHasChrome: isContent && slide.masterChrome !== 'hide',
          ...(prefetchedAttachedSourceUrls && prefetchedAttachedSourceUrls.length > 0
            ? {
                prefetchedPrimarySourceUrl: prefetchedAttachedSourceUrls[0],
                prefetchedAttachedSourceUrls,
              }
            : {}),
          initialScreenshotBase64: audit.screenshotBase64,
          targetFidelity: 90,
        });
      } else {
        // User-directed patch: refresh truthful fidelity metrics without undoing the user's explicit changes
        const prevMode = slide.freeform.fidelityReport?.photoLockedMode || 'blueprint';
        const metrics = await computeVisualFidelityViaPython({
          referenceBase64: refPreview,
          candidateBase64: audit.screenshotBase64,
          photoSwapped: prevMode === 'swapped-web',
        });
        const composite =
          metrics.compositeFidelity ??
          Math.round((metrics.structuralSsim ?? metrics.globalSsim) * 1000) / 10;
        const report: FidelityReport = {
          compositeFidelity: composite,
          globalSsim: metrics.globalSsim,
          structuralSsim: metrics.structuralSsim ?? metrics.globalSsim,
          ...(typeof metrics.nonPhotoSsim === 'number' ? { nonPhotoSsim: metrics.nonPhotoSsim } : {}),
          ...(typeof metrics.edgeStructureScore === 'number'
            ? { edgeStructureScore: metrics.edgeStructureScore }
            : {}),
          ...(typeof metrics.paletteHarmonyScore === 'number'
            ? { paletteHarmonyScore: metrics.paletteHarmonyScore }
            : {}),
          globalDeltaE: metrics.globalDeltaE,
          passedTarget: composite >= 90,
          repairRounds: slide.freeform.fidelityReport?.repairRounds ?? 0,
          photoLockedMode: prevMode,
        };
        slide.freeform.fidelityReport = report;
      }
    }
  } catch {
    // Non-fatal: layout sanity pass already applied cleanly
  }

  return slide;
}

const COLOR_KEYWORDS: Array<{ pattern: RegExp; hex: string; label: string }> = [
  { pattern: /暖金|金色|琥珀金|流金|gold|amber/i, hex: '#E2B866', label: '暖金色' },
  { pattern: /冰蓝|天蓝|浅蓝|湖蓝|深蓝|蓝色|blue|cyan|ice/i, hex: '#38BDF8', label: '冰蓝色' },
  { pattern: /翡翠|碧绿|翠绿|绿色|emerald|green/i, hex: '#10B981', label: '翡翠绿' },
  { pattern: /薰衣草|紫色|紫罗兰|purple|violet/i, hex: '#A855F7', label: '魅影紫' },
  { pattern: /珊瑚|玫红|朱红|红色|coral|rose|red/i, hex: '#F43F5E', label: '珊瑚红' },
  { pattern: /纯白|极简白|银白|white|silver/i, hex: '#F5F5F7', label: '极简白' },
];

function detectColorFromInstruction(instruction: string): { hex: string; label: string } | null {
  const hexMatch = instruction.match(/#[0-9a-fA-F]{6}\b/);
  if (hexMatch) {
    return { hex: hexMatch[0].toUpperCase(), label: hexMatch[0].toUpperCase() };
  }
  for (const entry of COLOR_KEYWORDS) {
    if (entry.pattern.test(instruction)) {
      return { hex: entry.hex, label: entry.label };
    }
  }
  return null;
}

function detectTargetCardIndex(instruction: string): number | 'all' | null {
  if (/全部|所有|每一张|每张|all\s*cards?/i.test(instruction)) return 'all';
  if (/第一张|第\s*1\s*张|首个|第一个/i.test(instruction)) return 0;
  if (/第二张|第\s*2\s*张|第二个/i.test(instruction)) return 1;
  if (/第三张|第\s*3\s*张|第三个/i.test(instruction)) return 2;
  if (/第四张|第\s*4\s*张|第四个/i.test(instruction)) return 3;
  return null;
}

function applyDeterministicFreeformEdit(
  slide: SlideSpec,
  instruction: string,
  ds: DesignSystem,
): { slide: SlideSpec; summary: string } {
  const ff = slide.freeform || { backgroundColor: ds.palette.bg, elements: [] };
  let elements = ff.elements.map((el) => ({ ...el }));
  const colorTarget = detectColorFromInstruction(instruction);
  const cardIdxTarget = detectTargetCardIndex(instruction);
  const wantsGlass = /琉璃|玻璃|磨砂|glass/i.test(instruction);
  const wantsThreeCols = /3\s*列|三列|三栏|3栏|架构图|3\s*col|pillars/i.test(instruction);
  const actions: string[] = [];

  if (wantsThreeCols) {
    const rightSide = /右|右侧|right/i.test(instruction);
    const preserved = elements.filter((el) => {
      if (el.kind === 'text' && el.y <= 155) return true;
      if (rightSide && el.x + el.w <= 610) return true;
      return false;
    });
    const maxZ = preserved.reduce((m, e) => Math.max(m, e.zIndex ?? 1), 1);
    const baseX = rightSide ? 620 : 54;
    const totalW = rightSide ? 606 : 1172;
    const gap = 22;
    const cardW = Math.floor((totalW - gap * 2) / 3);
    const cardY = 200;
    const cardH = 380;
    const tint = colorTarget?.hex || ds.palette.accent;
    const labels = [
      { title: '感知与锚点层', desc: '提取版式结构与视觉风格基因，确保跨页一致性。' },
      { title: '语义编排引擎', desc: '按权威真值文案构建层级清晰的模块化布局。' },
      { title: '原生编译交付', desc: '输出可双击改字、一键换色的原生矢量形状。' },
    ];
    const ts = Date.now().toString(36);
    const added: FreeformElement[] = [];

    labels.forEach((item, i) => {
      const cx = baseX + i * (cardW + gap);
      const cardId = `ai_arch_card_${ts}_${i}`;
      added.push({
        id: cardId,
        name: `架构柱 #${i + 1}`,
        kind: 'shape',
        shapeKind: 'roundRect',
        x: cx,
        y: cardY,
        w: cardW,
        h: cardH,
        zIndex: maxZ + 1 + i,
        opacity: 1,
        radiusPx: 16,
        ...buildGlassTintMaterialPatch(i === 1 ? ds.palette.accentAlt : tint, ds),
      });
      added.push({
        id: `ai_arch_badge_${ts}_${i}`,
        name: `编号徽章 0${i + 1}`,
        kind: 'shape',
        shapeKind: 'pill',
        x: cx + 22,
        y: cardY + 24,
        w: 58,
        h: 26,
        zIndex: maxZ + 10 + i,
        opacity: 1,
        fillHex: ds.palette.accentSoft,
        borderHex: tint,
        borderWidthPx: 1,
        radiusPx: 13,
      });
      added.push({
        id: `ai_arch_num_${ts}_${i}`,
        name: `柱序 0${i + 1}`,
        kind: 'text',
        x: cx + 22,
        y: cardY + 27,
        w: 58,
        h: 22,
        zIndex: maxZ + 15 + i,
        opacity: 1,
        text: `0${i + 1}`,
        fontSizePx: 13,
        bold: true,
        colorHex: tint,
        align: 'center',
        valign: 'middle',
      });
      added.push({
        id: `ai_arch_title_${ts}_${i}`,
        name: item.title,
        kind: 'text',
        x: cx + 22,
        y: cardY + 72,
        w: cardW - 44,
        h: 44,
        zIndex: maxZ + 20 + i,
        opacity: 1,
        text: item.title,
        fontSizePx: 22,
        bold: true,
        colorHex: ds.palette.textPrimary,
        align: 'left',
        valign: 'top',
        lineHeightRatio: 1.25,
      });
      added.push({
        id: `ai_arch_desc_${ts}_${i}`,
        name: `${item.title}说明`,
        kind: 'text',
        x: cx + 22,
        y: cardY + 132,
        w: cardW - 44,
        h: 180,
        zIndex: maxZ + 25 + i,
        opacity: 1,
        text: item.desc,
        fontSizePx: 15,
        bold: false,
        colorHex: ds.palette.textSecondary,
        align: 'left',
        valign: 'top',
        lineHeightRatio: 1.55,
      });
      if (i < labels.length - 1) {
        added.push({
          id: `ai_arch_arrow_${ts}_${i}`,
          name: `流程连接箭头 #${i + 1}`,
          kind: 'connector',
          x: cx + cardW + 2,
          y: cardY + Math.round(cardH / 2) - 10,
          w: gap - 4,
          h: 20,
          zIndex: maxZ + 30 + i,
          opacity: 0.9,
          colorHex: tint,
          borderHex: tint,
          borderWidthPx: 2,
          lineStyle: 'solid',
          lineDirection: 'horizontal',
          startArrow: 'none',
          endArrow: 'triangle',
        });
      }
    });

    elements = [...preserved, ...added];
    actions.push(rightSide ? '在右侧重构为 3 列原生琉璃架构图' : '重构为 3 列对齐原生琉璃架构图');
  } else if (colorTarget || wantsGlass) {
    const candidateShapes = elements
      .filter((el) => el.kind === 'shape' && el.w >= 110 && el.h >= 60 && !el.hidden)
      .sort((a, b) => Math.floor(a.y / 60) - Math.floor(b.y / 60) || a.x - b.x);

    let targets: FreeformElement[] = [];
    if (cardIdxTarget === 'all') {
      targets = candidateShapes;
    } else if (typeof cardIdxTarget === 'number' && candidateShapes[cardIdxTarget]) {
      targets = [candidateShapes[cardIdxTarget]];
    } else if (candidateShapes.length > 0) {
      targets = candidateShapes;
    }

    const tintHex = colorTarget?.hex || ds.palette.accent;
    const targetIds = new Set(targets.map((t) => t.id));
    elements = elements.map((el) => {
      if (!targetIds.has(el.id)) return el;
      if (wantsGlass || el.surfacePreset === 'glass-specular') {
        return {
          ...el,
          ...buildGlassTintMaterialPatch(tintHex, ds),
        };
      }
      return {
        ...el,
        fillHex: tintHex,
        gradientFrom: undefined,
        gradientTo: undefined,
        gradientStops: undefined,
      };
    });

    if (targetIds.size > 0) {
      actions.push(
        `已调整 ${targetIds.size} 张卡片为${colorTarget ? colorTarget.label : ''}${wantsGlass ? '琉璃玻璃质感' : '配色'}`,
      );
    }
  }

  const titleMatch = instruction.match(/(?:标题|主标题)(?:改为|改成|设为|换成)[:：\s"“]?([^"”\n]{2,40})/);
  if (titleMatch?.[1]) {
    const newTitle = titleMatch[1].trim();
    const topText = elements
      .filter((el) => el.kind === 'text' && el.y <= 155)
      .sort((a, b) => (b.fontSizePx ?? 16) - (a.fontSizePx ?? 16))[0];
    if (topText) {
      elements = elements.map((el) => {
        if (el.id !== topText.id) return el;
        // Sync rich-text paragraphs alongside top-level `text` so edits are visible on blueprint rich-text titles!
        if (el.paragraphs && el.paragraphs.length > 0) {
          const p0 = el.paragraphs[0];
          const r0 = p0.runs[0];
          return {
            ...el,
            text: newTitle,
            paragraphs: r0
              ? [{ ...p0, runs: [{ ...r0, text: newTitle }] }]
              : undefined,
          };
        }
        return { ...el, text: newTitle };
      });
      slide = { ...slide, title: newTitle };
      actions.push(`已更新主标题为「${newTitle}」`);
    }
  }

  if (actions.length === 0) {
    const cleanPrompt = instruction.trim().slice(0, 60);
    const maxZ = elements.reduce((m, e) => Math.max(m, e.zIndex ?? 1), 1);
    const ts = Date.now().toString(36);
    elements.push({
      id: `ai_note_card_${ts}`,
      name: 'AI 精修结论卡',
      kind: 'shape',
      shapeKind: 'roundRect',
      x: 54,
      y: 576,
      w: 1172,
      h: 72,
      zIndex: maxZ + 1,
      opacity: 1,
      radiusPx: 14,
      ...buildGlassTintMaterialPatch(ds.palette.accent, ds),
    });
    elements.push({
      id: `ai_note_txt_${ts}`,
      name: 'AI 精修结论文字',
      kind: 'text',
      x: 78,
      y: 594,
      w: 1124,
      h: 36,
      zIndex: maxZ + 2,
      opacity: 1,
      text: cleanPrompt,
      fontSizePx: 18,
      bold: true,
      colorHex: ds.palette.textPrimary,
      align: 'left',
      valign: 'middle',
    });
    actions.push('已按指令新增原生要点条');
  }

  return {
    slide: {
      ...slide,
      freeform: {
        ...ff,
        elements,
      },
    },
    summary: actions.join('；'),
  };
}

function buildContinuationFreeformSlide(
  instruction: string,
  ds: DesignSystem,
  slideIndex: number,
): SlideSpec {
  const cleanTitle = instruction.trim().replace(/\n+/g, ' ').slice(0, 28) || '新增协同页面';
  const bgUrl = ds.masterContentBgVariants?.[0] || ds.masterContentBg;
  const ts = Date.now().toString(36);

  const cards = [
    { tag: '01 · 战略聚焦', title: '延续统一视觉基因', body: '直接沿用当前幻灯片母版锚点与设计系统色板，确保整套零割裂。' },
    { tag: '02 · 结构梳理', title: cleanTitle, body: '围绕核心主题自动生成三段式高定琉璃卡片，所有文字与形状原生可编辑。' },
    { tag: '03 · 行动落地', title: '无缝导出编辑', body: '支持图层调整、对齐吸附、框选组合及 PowerPoint / WPS 原生交付。' },
  ];

  const elements: FreeformElement[] = [
    {
      id: `cont_title_${ts}`,
      name: '页面主标题',
      kind: 'text',
      x: 54,
      y: 66,
      w: 1100,
      h: 52,
      zIndex: 10,
      opacity: 1,
      text: cleanTitle,
      fontSizePx: 32,
      bold: true,
      colorHex: ds.palette.textPrimary,
      align: 'left',
      valign: 'top',
    },
    {
      id: `cont_sub_${ts}`,
      name: '核心导语',
      kind: 'text',
      x: 54,
      y: 122,
      w: 1040,
      h: 34,
      zIndex: 10,
      opacity: 1,
      text: `延续「${ds.name}」视觉基因生成的原生可编辑内容页`,
      fontSizePx: 16,
      bold: false,
      colorHex: ds.palette.textSecondary,
      align: 'left',
      valign: 'top',
    },
  ];

  cards.forEach((c, idx) => {
    const cx = 54 + idx * 398;
    const cardW = 376;
    const tint = idx === 1 ? ds.palette.accentAlt : ds.palette.accent;
    elements.push(
      {
        id: `cont_card_${ts}_${idx}`,
        name: `琉璃卡片 #${idx + 1}`,
        kind: 'shape',
        shapeKind: 'roundRect',
        x: cx,
        y: 196,
        w: cardW,
        h: 396,
        zIndex: 2 + idx,
        opacity: 1,
        radiusPx: 16,
        ...buildGlassTintMaterialPatch(tint, ds),
      },
      {
        id: `cont_tag_${ts}_${idx}`,
        name: c.tag,
        kind: 'text',
        x: cx + 26,
        y: 224,
        w: cardW - 52,
        h: 26,
        zIndex: 12 + idx,
        opacity: 1,
        text: c.tag,
        fontSizePx: 13,
        bold: true,
        colorHex: tint,
        align: 'left',
        valign: 'top',
      },
      {
        id: `cont_ctitle_${ts}_${idx}`,
        name: c.title,
        kind: 'text',
        x: cx + 26,
        y: 266,
        w: cardW - 52,
        h: 44,
        zIndex: 14 + idx,
        opacity: 1,
        text: c.title,
        fontSizePx: 22,
        bold: true,
        colorHex: ds.palette.textPrimary,
        align: 'left',
        valign: 'top',
      },
      {
        id: `cont_body_${ts}_${idx}`,
        name: `${c.title}正文`,
        kind: 'text',
        x: cx + 26,
        y: 332,
        w: cardW - 52,
        h: 200,
        zIndex: 16 + idx,
        opacity: 1,
        text: c.body,
        fontSizePx: 15,
        bold: false,
        colorHex: ds.palette.textSecondary,
        align: 'left',
        valign: 'top',
        lineHeightRatio: 1.55,
      },
    );
  });

  const isChineseCont = /[\u4e00-\u9fff]/.test(`${cleanTitle} ${ds.name}`);
  return {
    id: `slide_${ts}_${slideIndex + 1}`,
    archetype: 'freeform-canvas',
    sourceArchetype: 'bento-grid',
    generationMode: 'storyboard-grid',
    masterChrome: 'show',
    ...(isChineseCont ? {} : { kicker: `SECTION ${String(slideIndex + 1).padStart(2, '0')}` }),
    title: cleanTitle,
    subtitle: `延续「${ds.name}」视觉基因`,
    freeform: {
      backgroundColor: ds.palette.bg,
      ...(bgUrl ? { backgroundDataUrl: bgUrl } : {}),
      elements,
    },
  };
}

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  if (auth.isGuest) {
    const rateLimited = enforceGuestApiRateLimit(req);
    if (rateLimited) return rateLimited;
  }

  try {
    const body = (await req.json()) as {
      action?: 'edit-slide' | 'create-slide';
      instruction?: string;
      mode?: 'patch' | 'redraw';
      slide?: SlideSpec;
      deckTitle?: string;
      designSystem: unknown;
      slideIndex?: number;
      totalSlides?: number;
      creationMode?: CreationMode;
      assets?: DeckAssetLibrary;
      aiConfig?: Partial<AiProviderConfig>;
    };

    const action = body.action === 'create-slide' ? 'create-slide' : 'edit-slide';
    const instruction = String(body.instruction || '').trim();
    if (!instruction) {
      return NextResponse.json({ error: '请输入修改或新建页面的具体指令' }, { status: 400 });
    }

    const ds = DesignSystemSchema.parse(body.designSystem);
    const aiConfig = resolveAiConfig(body.aiConfig, {
      allowEnvKeys: auth.allowServerKeys,
    });
    const deckTitle = String(body.deckTitle || ds.deckTitle || '未命名演示文稿');
    const slideIndex = Math.max(0, Number(body.slideIndex) || 0);
    const totalSlides = Math.max(1, Number(body.totalSlides) || 1);
    const creationMode: CreationMode = 'storyboard-grid';
    const assets = body.assets;

    if (action === 'edit-slide') {
      if (!body.slide) {
        return NextResponse.json({ error: '缺少当前页面数据' }, { status: 400 });
      }
      const slide = SlideSpecSchema.parse(body.slide);

      // Explicit redraw mode: preserve storyboard-grid blueprint skeleton when available!
      const isStoryboardBlueprintSlide = Boolean(
        (slide.generationMode === 'storyboard-grid' ||
          creationMode === 'storyboard-grid' ||
          slide.freeform?.cleanTextRemovalSource === 'storyboard-forward-dsl') &&
          isRasterDataUrl(slide.freeform?.originalPreviewUrl),
      );

      if (body.mode === 'redraw' && isStoryboardBlueprintSlide && slide.freeform?.originalPreviewUrl) {
        const hintSpec: SlideSpec = {
          ...slide,
          archetype:
            slide.archetype === 'freeform-canvas'
              ? slide.sourceArchetype || 'bento-grid'
              : slide.archetype,
          visual: {
            ...slide.visual,
            mode: slide.visual?.mode || 'master',
            prompt: `${slide.visual?.prompt || slide.title}. ${instruction}`,
          },
          subtitle: slide.subtitle ? `${slide.subtitle}（${instruction.slice(0, 32)}）` : instruction.slice(0, 48),
        };
        const outlineSlide: OutlineSlide = {
          id: slide.id,
          order: slideIndex + 1,
          archetype: hintSpec.archetype,
          title: slide.title,
          purpose: instruction,
          keyPoints: (slide.items || []).map((it) => formatSlideItemToOutlineKeyPoint(it)).filter(Boolean),
          needsVisual: true,
          visualIdea: instruction,
          needsChart: Boolean(slide.chart),
          needsTable: Boolean(slide.table),
        };
        // Preserve existing Option 2 locked web photos across blueprint redraw so redrawing NEVER swaps them away!
        // Keep full-bleed web background strictly separate from inset web photo slots so Pass C never steals the backdrop!
        const hasLockedWebBackdrop = Boolean(
          slide.freeform.backgroundSource === 'web' &&
            isRasterDataUrl(slide.freeform.backgroundDataUrl),
        );
        const insetWebPhotos: WebImageDataResult[] = [];
        const seenInsetUrls = new Set<string>();
        const attachedSourceUrls: string[] = [];
        if (hasLockedWebBackdrop && slide.freeform.backgroundSourceUrl) {
          attachedSourceUrls.push(slide.freeform.backgroundSourceUrl);
        }
        const registerInsetWebPhoto = (
          dataUrl?: string,
          sourceUrl?: string,
          host?: string,
          title?: string,
        ) => {
          if (!dataUrl || !isRasterDataUrl(dataUrl)) return;
          const resolvedUrl = sourceUrl || `locked-inline://${insetWebPhotos.length + 1}`;
          if (seenInsetUrls.has(resolvedUrl)) return;
          seenInsetUrls.add(resolvedUrl);
          if (sourceUrl) attachedSourceUrls.push(sourceUrl);
          const resolvedHost =
            host ||
            (() => {
              try {
                return sourceUrl ? new URL(sourceUrl).hostname.replace(/^www\./, '') : '';
              } catch {
                return '';
              }
            })();
          const resolvedSource: WebImageDataResult['source'] =
            /wikimedia|wikipedia/i.test(resolvedHost)
              ? 'wikimedia'
              : /baidu|bdimg|bcebos/i.test(resolvedHost)
                ? 'baidu'
                : 'bing';
          const dims = readRasterImageDimensions(dataUrl);
          insetWebPhotos.push({
            dataUrl,
            sourceUrl: resolvedUrl,
            host: resolvedHost,
            source: resolvedSource,
            title: title || slide.title,
            width: dims?.width ?? 1280,
            height: dims?.height ?? 720,
          });
        };
        for (const el of slide.freeform.elements) {
          if (el.kind === 'image' && el.imageSource === 'web' && el.src) {
            registerInsetWebPhoto(el.src, el.sourceUrl, el.sourceHost, el.sourceTitle || el.name);
          }
        }
        const keepWebMode = Boolean(
          slide.freeform.fidelityReport?.photoLockedMode === 'exact-web' ||
            slide.freeform.fidelityReport?.photoLockedMode === 'swapped-web' ||
            hasLockedWebBackdrop ||
            insetWebPhotos.length > 0,
        );
        const isCoverOrClosingRedraw =
          hintSpec.archetype === 'hero-cover' ||
          hintSpec.archetype === 'closing-cta' ||
          hintSpec.archetype === 'section-divider';

        const authored = await forwardAuthorSlideFromGrid({
          spec: hintSpec,
          outlineSlide,
          deckTitle,
          slideIndex,
          totalSlides,
          language: 'zh-CN',
          designSystem: ds,
          gridCellRefUrl: slide.freeform.originalPreviewUrl,
          gridCellVlmRefUrl: slide.freeform.originalPreviewUrl,
          isDirectBlueprintCell: true,
          coverAnchorUrl: ds.masterStyleAnchorUrl || ds.masterCoverBg,
          sharedContentBgPool: ds.masterContentBgVariants,
          deckAssets: assets,
          referenceHasChrome: !isCoverOrClosingRedraw && slide.masterChrome !== 'hide',
          enableWebSearch: keepWebMode,
          ...(hasLockedWebBackdrop
            ? {
                plannedBackdrop: {
                  mode: 'bespoke-hero-bg' as const,
                  backdropPrompt: hintSpec.visual?.prompt || slide.title,
                  leaveSpaceSide: 'left' as const,
                },
                allowBespokeHeroBg: true,
                bespokeBackdropDataUrl: slide.freeform.backgroundDataUrl,
                bespokeBackdropSource: 'web' as const,
                ...(slide.freeform.backgroundSourceUrl
                  ? { bespokeBackdropSourceUrl: slide.freeform.backgroundSourceUrl }
                  : {}),
                ...(slide.freeform.backgroundSourceHost
                  ? { bespokeBackdropSourceHost: slide.freeform.backgroundSourceHost }
                  : {}),
              }
            : {}),
          ...(insetWebPhotos.length > 0
            ? {
                prefetchedWebPhoto: insetWebPhotos[0],
                prefetchedWebPhotos: insetWebPhotos,
              }
            : {}),
          aiConfig,
        });
        const audited = await finalizeAndAuditEditedSlide({
          slide: authored.slide,
          ds,
          slideIndex,
          totalSlides,
          deckTitle,
          assets,
          aiConfig,
          mode: 'redraw',
          ...(attachedSourceUrls.length > 0 ? { prefetchedAttachedSourceUrls: attachedSourceUrls } : {}),
        });
        return NextResponse.json({
          slide: audited,
          summary: '已沿用蓝图骨架重绘本页并完成零溢出与还原度闭环校验',
          usedAi: authored.usedVlmForwardAuthor,
        });
      }

      if (body.mode === 'redraw' && hasExternalImageProvider(aiConfig)) {
        const hintSlide: SlideSpec = {
          ...slide,
          archetype:
            slide.archetype === 'freeform-canvas'
              ? slide.sourceArchetype || 'bento-grid'
              : slide.archetype,
          visual: {
            ...slide.visual,
            mode: slide.visual?.mode || 'master',
            prompt: `${slide.visual?.prompt || slide.title}. ${instruction}`,
          },
          subtitle: slide.subtitle ? `${slide.subtitle}（${instruction.slice(0, 32)}）` : instruction.slice(0, 48),
        };
        const outlineSlide: OutlineSlide = {
          id: slide.id,
          order: slideIndex + 1,
          archetype: hintSlide.archetype,
          title: slide.title,
          purpose: instruction,
          keyPoints: (slide.items || []).map((it) => formatSlideItemToOutlineKeyPoint(it)).filter(Boolean),
          needsVisual: true,
          visualIdea: instruction,
          needsChart: Boolean(slide.chart),
          needsTable: Boolean(slide.table),
        };
        const styleRefs = [ds.masterStyleAnchorUrl, ds.masterContentAnchorUrl].filter(
          (u): u is string => Boolean(u),
        );
        const isCoverOrDivider =
          hintSlide.archetype === 'hero-cover' ||
          hintSlide.archetype === 'section-divider' ||
          hintSlide.archetype === 'closing-cta';
        const imgRes = await generateFullSlideVisualImage(
          {
            slide: hintSlide,
            deckTitle,
            slideIndex,
            totalSlides,
            language: 'zh-CN',
            designSystem: ds,
            styleReferenceDataUrl: ds.masterStyleAnchorUrl,
            styleReferenceDataUrls: styleRefs.length > 0 ? styleRefs : undefined,
            isCoverOrDivider,
          },
          aiConfig,
        );
        if (!imgRes.dataUrl) {
          return NextResponse.json(
            { error: imgRes.error || 'AI 参考图重绘失败，请检查生图模型配置' },
            { status: 400 },
          );
        }
        const authored = await forwardAuthorSlideFromGrid({
          spec: hintSlide,
          outlineSlide,
          deckTitle,
          slideIndex,
          totalSlides,
          language: 'zh-CN',
          designSystem: ds,
          gridCellRefUrl: imgRes.dataUrl,
          gridCellVlmRefUrl: imgRes.dataUrl,
          isDirectBlueprintCell: true,
          coverAnchorUrl: ds.masterStyleAnchorUrl || ds.masterCoverBg,
          sharedContentBgPool: ds.masterContentBgVariants,
          deckAssets: assets,
          referenceHasChrome: !isCoverOrDivider && slide.masterChrome !== 'hide',
          enableWebSearch: Boolean(aiConfig.enableWebSearch),
          aiConfig,
        });
        const audited = await finalizeAndAuditEditedSlide({
          slide: authored.slide,
          ds,
          slideIndex,
          totalSlides,
          deckTitle,
          assets,
          aiConfig,
          mode: 'redraw',
        });
        return NextResponse.json({
          slide: audited,
          summary: '已沿用整套风格锚点生成新参考蓝图并直出原生可编辑图层',
          usedAi: authored.usedVlmForwardAuthor,
        });
      }

      if (slide.archetype === 'freeform-canvas' && slide.freeform) {
        if (aiConfig.llmApiKey?.trim()) {
          try {
            const preservedMedia = new Map<
              string,
              { src?: string; svgMarkup?: string; sliceDataUrl?: string }
            >();
            const compactEls = slide.freeform.elements.map((el) => {
              const sliceUrl =
                el.fill?.type === 'backdrop-blur-slice' ? el.fill.sliceDataUrl : undefined;
              if (el.src || el.svgMarkup || sliceUrl) {
                preservedMedia.set(el.id, {
                  src: el.src,
                  svgMarkup: el.svgMarkup,
                  sliceDataUrl: sliceUrl,
                });
              }
              return {
                ...el,
                ...(el.src ? { src: '[PRESERVED_IMAGE_SRC]' } : {}),
                ...(el.svgMarkup ? { svgMarkup: '[PRESERVED_SVG]' } : {}),
                ...(el.fill?.type === 'backdrop-blur-slice' && sliceUrl
                  ? { fill: { ...el.fill, sliceDataUrl: '[PRESERVED_SLICE_URL]' } }
                  : {}),
              };
            });

            const prompt = `你是资深 PPT DSL 设计师。请严格遵循当前 DesignSystem 规范，按照用户指令调整当前 1280x720 自由画布元素。
DesignSystem: ${JSON.stringify({ isDark: ds.isDark, palette: ds.palette })}
用户指令: ${instruction}
当前页面 elements JSON:
${JSON.stringify(compactEls)}

要求：
1. 返回唯一合法 JSON：{"summary":"一句话中文说明改了什么","elements":[...]}
2. 如用户未要求删除原有图片，原图片元素的 "id" 与 "src":"[PRESERVED_IMAGE_SRC]" 请原样保留。
3. 琉璃玻璃卡片可使用 "surfacePreset":"glass-specular"、"bottomGlowHex"、"specularHighlight":true、"radiusPx":16。
4. 坐标系严格保持在 1280x720 安全边距 (x:54..1226, y:56..674) 内。`;

            const raw = await callChatCompletion(
              [{ role: 'user', content: prompt }],
              aiConfig,
              { temperature: 0.25, jsonMode: true, maxTokens: 3200, timeoutMs: 45000, reasoningEffort: 'medium' },
            );
            const parsed = extractJsonFromText<{
              summary?: string;
              elements?: Array<Record<string, unknown>>;
            }>(raw);

            if (Array.isArray(parsed.elements) && parsed.elements.length > 0) {
              const validEls: FreeformElement[] = [];
              for (const rawEl of parsed.elements) {
                const candidate = { ...rawEl };
                const idStr = typeof candidate.id === 'string' ? candidate.id : '';
                const kept = idStr ? preservedMedia.get(idStr) : undefined;
                if (candidate.src === '[PRESERVED_IMAGE_SRC]' && kept?.src) {
                  candidate.src = kept.src;
                }
                if (candidate.svgMarkup === '[PRESERVED_SVG]' && kept?.svgMarkup) {
                  candidate.svgMarkup = kept.svgMarkup;
                }
                if (
                  candidate.fill &&
                  typeof candidate.fill === 'object' &&
                  !Array.isArray(candidate.fill) &&
                  (candidate.fill as Record<string, unknown>).sliceDataUrl === '[PRESERVED_SLICE_URL]' &&
                  kept?.sliceDataUrl
                ) {
                  candidate.fill = {
                    ...(candidate.fill as Record<string, unknown>),
                    sliceDataUrl: kept.sliceDataUrl,
                  };
                }
                const z = FreeformElementSchema.safeParse(candidate);
                if (z.success) validEls.push(z.data);
              }
              if (validEls.length > 0) {
                const isContent =
                  slide.sourceArchetype !== 'hero-cover' &&
                  slide.sourceArchetype !== 'closing-cta' &&
                  slide.sourceArchetype !== 'section-divider';
                const snapped = snapElementsToDesignTokens(validEls, ds, {
                  isContentSlide: isContent,
                }).elements;
                const patchedSlide: SlideSpec = {
                  ...slide,
                  freeform: { ...slide.freeform, elements: snapped },
                };
                const audited = await finalizeAndAuditEditedSlide({
                  slide: patchedSlide,
                  ds,
                  slideIndex,
                  totalSlides,
                  deckTitle,
                  assets,
                  aiConfig,
                  mode: 'patch',
                });
                return NextResponse.json({
                  slide: audited,
                  summary: parsed.summary || '已完成 AI 局部指令修改',
                  usedAi: true,
                });
              }
            }
          } catch {
            // Fall back cleanly to deterministic parser below
          }
        }

        const det = applyDeterministicFreeformEdit(slide, instruction, ds);
        const audited = await finalizeAndAuditEditedSlide({
          slide: det.slide,
          ds,
          slideIndex,
          totalSlides,
          deckTitle,
          assets,
          aiConfig,
          mode: 'patch',
        });
        return NextResponse.json({
          slide: audited,
          summary: det.summary,
          usedAi: false,
        });
      }

      // Declarative slide edit
      if (aiConfig.llmApiKey?.trim()) {
        try {
          const raw = await callChatCompletion(
            [
              {
                role: 'user',
                content: `请根据指令更新这页 SlideSpec（保持同一主题体系），仅返回 JSON 对象 {"summary":"修改说明","slide":{...}}：\n指令：${instruction}\n当前 SlideSpec：${JSON.stringify(slide)}`,
              },
            ],
            aiConfig,
            { temperature: 0.3, jsonMode: true, maxTokens: 2000, timeoutMs: 35000, reasoningEffort: 'medium' },
          );
          const parsed = extractJsonFromText<{ summary?: string; slide?: Record<string, unknown> }>(raw);
          if (parsed.slide) {
            const checked = SlideSpecSchema.safeParse({ ...slide, ...parsed.slide, id: slide.id });
            if (checked.success) {
              const audited = await finalizeAndAuditEditedSlide({
                slide: checked.data,
                ds,
                slideIndex,
                totalSlides,
                deckTitle,
                assets,
                aiConfig,
                mode: 'patch',
              });
              return NextResponse.json({
                slide: audited,
                summary: parsed.summary || '已根据指令更新本页结构与文案',
                usedAi: true,
              });
            }
          }
        } catch {
          // Fall back below
        }
      }

      // Deterministic declarative fallback
      let nextArch: SlideArchetype = slide.archetype;
      const patch: Partial<SlideSpec> = {};
      if (/图表|柱状|折线|数据/.test(instruction)) {
        nextArch = 'data-chart';
        if (!slide.chart) {
          patch.chart = {
            type: 'bar',
            title: `${slide.title}关键趋势`,
            labels: ['Q1', 'Q2', 'Q3', 'Q4'],
            series: [{ name: '核心指标', values: [36, 62, 91, 134] }],
          };
        }
      } else if (/对比|表格|矩阵/.test(instruction)) {
        nextArch = 'comparison-matrix';
        if (!slide.table) {
          patch.table = {
            headers: ['评估维度', '常规方式', '升级方案'],
            rows: [
              ['编辑自由度', '仅文字可改', '全元素原生可编辑'],
              ['风格一致性', '容易漂移走样', '双锚点 + 共享资产锁风'],
            ],
            highlightCol: 2,
          };
        }
      } else if (/时间轴|路线图|里程碑/.test(instruction)) {
        nextArch = 'timeline-flow';
      } else {
        patch.takeaway = instruction.slice(0, 46);
      }

      const detDeclSlide = await finalizeAndAuditEditedSlide({
        slide: { ...slide, archetype: nextArch, ...patch },
        ds,
        slideIndex,
        totalSlides,
        deckTitle,
        assets,
        aiConfig,
        mode: 'patch',
      });
      return NextResponse.json({
        slide: detDeclSlide,
        summary:
          nextArch !== slide.archetype
            ? `已按指令切换为「${nextArch}」版式`
            : '已按指令更新本页结论要点',
        usedAi: false,
      });
    }

    // action === 'create-slide': Continue current deck aesthetic & dual anchors
    const outlineSlide: OutlineSlide = {
      id: `s_${Date.now().toString(36)}`,
      order: slideIndex + 1,
      archetype: /图表/.test(instruction)
        ? 'data-chart'
        : /对比|表格/.test(instruction)
          ? 'comparison-matrix'
          : /指标|数据|KPI/.test(instruction)
            ? 'big-metrics'
            : 'bento-grid',
      title: instruction.slice(0, 28),
      purpose: instruction,
      keyPoints: ['延续整套风格锚点', '原生可编辑图层结构', '对齐主母版规范'],
      needsVisual: true,
      visualIdea: instruction,
    };

    const styleRefs = [ds.masterStyleAnchorUrl, ds.masterContentAnchorUrl].filter(
      (u): u is string => Boolean(u),
    );

    if (hasExternalImageProvider(aiConfig)) {
      const isChineseDeck = /[\u4e00-\u9fff]/.test(`${deckTitle} ${instruction}`);
      const seedSpec: SlideSpec = {
        id: outlineSlide.id,
        archetype: outlineSlide.archetype,
        ...(isChineseDeck ? {} : { kicker: `SECTION ${String(slideIndex + 1).padStart(2, '0')}` }),
        title: outlineSlide.title,
        subtitle: instruction,
        items: [
          { tag: '01', title: '核心洞察一', description: instruction.slice(0, 40) },
          { tag: '02', title: '核心洞察二', description: '延续整套视觉锚点与标准色板' },
        ],
      };

      const imgRes = await generateFullSlideVisualImage(
        {
          slide: seedSpec,
          deckTitle,
          slideIndex,
          totalSlides: totalSlides + 1,
          language: isChineseDeck ? 'zh-CN' : 'en-US',
          designSystem: ds,
          styleReferenceDataUrl: ds.masterStyleAnchorUrl,
          styleReferenceDataUrls: styleRefs.length > 0 ? styleRefs : undefined,
          isCoverOrDivider: false,
        },
        aiConfig,
      );
      if (!imgRes.dataUrl) {
        return NextResponse.json(
          { error: imgRes.error || 'AI 参考图生成失败，请检查生图模型配置' },
          { status: 400 },
        );
      }
      const authored = await forwardAuthorSlideFromGrid({
        spec: seedSpec,
        outlineSlide,
        deckTitle,
        slideIndex,
        totalSlides: totalSlides + 1,
        language: isChineseDeck ? 'zh-CN' : 'en-US',
        designSystem: ds,
        gridCellRefUrl: imgRes.dataUrl,
        gridCellVlmRefUrl: imgRes.dataUrl,
        isDirectBlueprintCell: true,
        coverAnchorUrl: ds.masterStyleAnchorUrl || ds.masterCoverBg,
        sharedContentBgPool: ds.masterContentBgVariants,
        deckAssets: assets,
        referenceHasChrome: true,
        enableWebSearch: Boolean(aiConfig.enableWebSearch),
        aiConfig,
      });

      const auditedCreated = await finalizeAndAuditEditedSlide({
        slide: authored.slide,
        ds,
        slideIndex,
        totalSlides: totalSlides + 1,
        deckTitle,
        assets,
        aiConfig,
        mode: 'create',
      });
      return NextResponse.json({
        slide: auditedCreated,
        summary: '已延续本套风格锚点生成全新原生可编辑页面',
        usedAi: authored.usedVlmForwardAuthor,
      });
    }

    if (aiConfig.llmApiKey?.trim()) {
      try {
        const raw = await callChatCompletion(
          [
            {
              role: 'user',
              content: `请基于整套演示主题「${deckTitle}」及当前页主题指令「${instruction}」生成一页简洁精致的 SlideSpec JSON（版式建议 ${outlineSlide.archetype}），仅返回单个 JSON 对象。`,
            },
          ],
          aiConfig,
          { temperature: 0.4, jsonMode: true, maxTokens: 1600, timeoutMs: 30000, reasoningEffort: 'medium' },
        );
        const obj = extractJsonFromText<Record<string, unknown>>(raw);
        obj.id = outlineSlide.id;
        const checked = SlideSpecSchema.safeParse(obj);
        if (checked.success) {
          const auditedDecl = await finalizeAndAuditEditedSlide({
            slide: checked.data,
            ds,
            slideIndex,
            totalSlides: totalSlides + 1,
            deckTitle,
            assets,
            aiConfig,
            mode: 'create',
          });
          return NextResponse.json({
            slide: auditedDecl,
            summary: '已延续整套风格生成结构化新页',
            usedAi: true,
          });
        }
      } catch {
        // Fallback below
      }
    }

    const contSlide = await finalizeAndAuditEditedSlide({
      slide: buildContinuationFreeformSlide(instruction, ds, slideIndex),
      ds,
      slideIndex,
      totalSlides: totalSlides + 1,
      deckTitle,
      assets,
      aiConfig,
      mode: 'create',
    });
    return NextResponse.json({
      slide: contSlide,
      summary: '已沿用当前母版底图与琉璃设计系统生成新页',
      usedAi: false,
    });
  } catch (err) {
    if (isProtectedServerKeyError(err)) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 403 });
    }
    const message = err instanceof Error ? err.message : '单页 AI 编辑失败';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
