import type { DesignSystem, FreeformElement, SlideVlmAudit } from '@/lib/schema/slide-spec';
import {
  measurePlannedRoiVectorsViaPython,
  type RawSlidePerceptionResult,
} from '@/lib/python/bridge';
import type { VisualSlidePlan } from '@/lib/ai/visual-planner';
import type { PerceptionBoxHint } from './types';
import {
  clamp,
  getElementPlainText,
  hexLuma,
  isCardShape,
  isEdgeSplitOrFullBleedPhoto,
  isRasterDataUrl,
  isScrimShape,
} from './layout-contract';

/**
 * Resolves legible light-surface ink without overwriting a cool/neutral theme's own dark typography
 * with hardcoded warm brown (#1A1614 / #3E3630). Preserves ds.palette.textPrimary/textSecondary
 * whenever they already read darkly on a light board; otherwise falls back to neutral charcoal.
 */
export function resolveLightBoardInkPalette(ds: DesignSystem): { textPrimary: string; textSecondary: string } {
  const primLum = hexLuma(ds.palette.textPrimary);
  const secLum = hexLuma(ds.palette.textSecondary);
  return {
    textPrimary: primLum >= 0 && primLum <= 95 ? ds.palette.textPrimary : '#181A1F',
    textSecondary: secLum >= 0 && secLum <= 135 ? ds.palette.textSecondary : '#4B5563',
  };
}

/**
 * Track-1 helper: materialize VLM-declared `grid` / `polyline` ROI vectors (if any).
 */
export async function materializeRoiGridAndPolylineVectors(params: {
  elements: FreeformElement[];
  visualSlidePlan: VisualSlidePlan;
  gridCellRefUrl: string;
  refTextBoxes: Array<{ x: number; y: number; w: number; h: number }>;
}): Promise<FreeformElement[]> {
  const { elements, visualSlidePlan, gridCellRefUrl, refTextBoxes } = params;
  const pending = (visualSlidePlan.nativeVectors || []).filter(
    (v) => v.kind === 'grid' || v.kind === 'polyline',
  );
  if (pending.length === 0 || !isRasterDataUrl(gridCellRefUrl)) return elements;
  try {
    const measuredVecRes = await measurePlannedRoiVectorsViaPython({
      imageBase64: gridCellRefUrl,
      vectorSpecs: pending.map((v) => ({
        id: v.id,
        kind: v.kind,
        approxBox: v.approxBox,
        rows: v.rows,
        cols: v.cols,
        colorHint: v.colorHint,
        hasOutline: v.hasOutline,
      })),
      textBoxes: refTextBoxes,
    });
    for (const mv of measuredVecRes.vectors || []) {
      if (mv.kind === 'grid') {
        const rows = Math.max(1, Math.min(12, mv.rows || 3));
        const cols = Math.max(1, Math.min(12, mv.cols || 3));
        const emptyRow = () => Array.from({ length: cols }, () => '');
        elements.push({
          id: `bp_plan_grid_${mv.id}`,
          name: `规划原生网格 (${rows}×${cols})`,
          kind: 'table',
          x: Math.round(mv.x),
          y: Math.round(mv.y),
          w: Math.max(24, Math.round(mv.w)),
          h: Math.max(24, Math.round(mv.h)),
          zIndex: 5,
          opacity: 1,
          table: {
            headers: emptyRow(),
            rows: Array.from({ length: Math.max(1, rows - 1) }, emptyRow),
            style: {
              noHeaderRow: true,
              uniformCols: true,
              allBorders: true,
              cellFillHex: mv.cellFillHex || '#8B8B8B',
              altRowFillHex: mv.cellFillHex || '#8B8B8B',
              borderHex: mv.borderHex || '#C6C6C6',
              borderWidthPx: clamp(mv.borderWidthPx ?? 2, 1, 6),
              cellPaddingPx: 2,
            },
          },
        });
      } else if (mv.kind === 'polyline' && mv.points && mv.points.length >= 2) {
        if (mv.outlineHex && mv.outlineWidthPx) {
          elements.push({
            id: `bp_plan_poly_out_${mv.id}`,
            name: `规划多段折线外描边_${mv.id}`,
            kind: 'connector',
            connectorType: 'polyline',
            x: Math.round(mv.x),
            y: Math.round(mv.y),
            w: Math.max(8, Math.round(mv.w)),
            h: Math.max(8, Math.round(mv.h)),
            zIndex: 4,
            opacity: 1,
            lineStyle: 'solid',
            borderHex: mv.outlineHex,
            borderWidthPx: clamp(mv.outlineWidthPx, 2, 14),
            points: mv.points,
          });
        }
        elements.push({
          id: `bp_plan_poly_${mv.id}`,
          name: `规划原生多段折线_${mv.id}`,
          kind: 'connector',
          connectorType: 'polyline',
          x: Math.round(mv.x),
          y: Math.round(mv.y),
          w: Math.max(8, Math.round(mv.w)),
          h: Math.max(8, Math.round(mv.h)),
          zIndex: 5,
          opacity: 1,
          lineStyle: 'solid',
          borderHex: mv.borderHex || '#C82222',
          borderWidthPx: clamp(mv.borderWidthPx ?? 4, 1.5, 10),
          points: mv.points,
        });
      }
    }
  } catch (err) {
    console.warn('[forward-author:roi-vectors]', err instanceof Error ? err.message : err);
  }
  return elements;
}

/**
 * Track-1 helper: Textured-frame top plaque title boldness & bullet-list alignment harmonization.
 */
export function harmonizeTexturedFramePlaqueTitles(
  elements: FreeformElement[],
  plannedTopPlaqueBox?: { x: number; y: number; w: number; h: number },
): void {
  if (!plannedTopPlaqueBox) return;
  for (const tEl of elements) {
    if (tEl.kind !== 'text') continue;
    const tcx = tEl.x + tEl.w * 0.5;
    const tcy = tEl.y + tEl.h * 0.5;
    const inPlaque =
      tcx >= plannedTopPlaqueBox.x - 16 &&
      tcx <= plannedTopPlaqueBox.x + plannedTopPlaqueBox.w + 16 &&
      tcy >= plannedTopPlaqueBox.y - 12 &&
      tcy <= plannedTopPlaqueBox.y + plannedTopPlaqueBox.h + 12;
    if (inPlaque && (tEl.fontSizePx ?? 0) >= 40) {
      tEl.fontWeight = Math.max(tEl.fontWeight ?? 700, 700);
      tEl.bold = true;
      tEl.align = 'center';
      tEl.valign = 'middle';
      tEl.paragraphs?.forEach((p) => {
        p.align = 'center';
        p.runs.forEach((r) => {
          r.fontWeight = Math.max(r.fontWeight ?? 700, 700);
          r.bold = true;
        });
      });
    }
  }
  const innerBullets = elements.filter(
    (e) =>
      e.kind === 'text' &&
      (e.fontSizePx ?? 0) >= 24 &&
      (e.fontSizePx ?? 0) <= 64 &&
      e.y >= plannedTopPlaqueBox.y + plannedTopPlaqueBox.h &&
      /^[·•\-–—]/.test(getElementPlainText(e).trimStart()),
  );
  const hasLeftBullet = innerBullets.some((b) => b.align === 'left');
  if (hasLeftBullet && innerBullets.length >= 2) {
    for (const b of innerBullets) {
      if (b.align === 'center') {
        b.align = 'left';
        b.paragraphs?.forEach((p) => {
          p.align = 'left';
        });
      }
    }
  }
}

/**
 * Assigns deterministic `groupId` (`card_grp_<cardId>`) to structural card containers and their
 * enclosed children (text, framed photos, accent dividers, small inner badges) so BOTH
 * `typography-guard.ts` keeps children strictly inside parent card bounds AND PPTX export compiles
 * cards as native editable `<p:grpSp>` PowerPoint groups.
 */
export function assignCardGroupIds(elements: FreeformElement[]): FreeformElement[] {
  const candidateCards = elements
    .filter(
      (e) =>
        !e.id.startsWith('scrim_') &&
        !e.id.startsWith('bp_frame_') &&
        !e.id.startsWith('bp_offline_') &&
        e.w > 28 &&
        ((isCardShape(e) && e.w >= 130 && e.h >= 72 && !(e.w >= 880 && e.h >= 540)) ||
          (e.kind === 'shape' &&
            (e.name === '蓝图胶囊标题条' ||
              e.shapeKind === 'pill' ||
              e.shapeKind === 'chevron' ||
              e.shapeKind === 'ellipse' ||
              e.id.startsWith('vlm_cont_banner_') ||
              e.id.startsWith('vlm_cont_pill_') ||
              e.id.startsWith('vlm_cont_badge_') ||
              e.id.startsWith('vlm_cont_circle_') ||
              e.id.startsWith('vlm_cont_ellipse_') ||
              e.id.startsWith('vlm_cont_chevron_') ||
              e.id.startsWith('vlm_cont_tab-block_')) &&
            e.w >= 36 &&
            e.h >= 24 &&
            e.h <= 260)),
    )
    .sort((a, b) => a.w * a.h - b.w * b.h);

  if (candidateCards.length === 0) return elements;

  const leafCards = candidateCards.filter((outer) => {
    const innerCount = candidateCards.filter(
      (inner) =>
        inner !== outer &&
        inner.w * inner.h < outer.w * outer.h * 0.85 &&
        inner.x >= outer.x - 8 &&
        inner.y >= outer.y - 8 &&
        inner.x + inner.w <= outer.x + outer.w + 8 &&
        inner.y + inner.h <= outer.y + outer.h + 8,
    ).length;
    return innerCount < 2;
  });

  const vlmGrpCounts = new Map<string, number>();
  for (const el of elements) {
    if (el.groupId?.startsWith('vlm_grp_')) {
      vlmGrpCounts.set(el.groupId, (vlmGrpCounts.get(el.groupId) ?? 0) + 1);
    }
  }
  const claimedChildIds = new Set<string>();
  const groupAssignments = new Map<string, string>();
  for (const el of elements) {
    if (el.groupId?.startsWith('vlm_grp_') && (vlmGrpCounts.get(el.groupId) ?? 0) >= 2) {
      groupAssignments.set(el.id, el.groupId);
      claimedChildIds.add(el.id);
    }
  }

  for (const card of leafCards) {
    const gid =
      groupAssignments.get(card.id) || `card_grp_${card.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const kids: FreeformElement[] = [];
    for (const el of elements) {
      if (el.id === card.id || claimedChildIds.has(el.id)) continue;
      if (isScrimShape(el) || el.id.startsWith('bp_frame_')) continue;
      if ((el.zIndex ?? 0) < (card.zIndex ?? 0)) continue;
      if (el.kind === 'image' && isEdgeSplitOrFullBleedPhoto(el)) continue;
      if (el.kind === 'shape' && el.w * el.h >= card.w * card.h * 0.6) continue;
      const cx = el.x + el.w * 0.5;
      const cy = el.y + el.h * 0.5;
      const centerInside =
        cx >= card.x + 2 &&
        cx <= card.x + card.w - 2 &&
        cy >= card.y + 2 &&
        cy <= card.y + card.h - 2;
      if (!centerInside) continue;
      if (el.w > card.w + 24 || el.h > card.h + 24) continue;
      kids.push(el);
    }
    if (kids.length >= 1) {
      groupAssignments.set(card.id, gid);
      claimedChildIds.add(card.id);
      for (const k of kids) {
        groupAssignments.set(k.id, gid);
        claimedChildIds.add(k.id);
      }
    }
  }

  return elements.map((el) => {
    const gid = groupAssignments.get(el.id);
    if (gid) return { ...el, groupId: gid };
    if (el.groupId?.startsWith('card_grp_') || el.groupId?.startsWith('vlm_grp_')) {
      const rest = { ...el };
      delete rest.groupId;
      return rest;
    }
    return el;
  });
}

export function detectNativeReconstructedChrome(
  elements: FreeformElement[],
  visualSlidePlan: VisualSlidePlan | null,
): boolean {
  const hasTopChromeText = elements.some((el) => {
    if (el.kind !== 'text' || el.verticalText) return false;
    const fs = el.fontSizePx ?? 16;
    if (el.y <= 92 && fs <= 26) return true;
    return el.y <= 78 && el.h <= 52 && fs <= 30 && !getElementPlainText(el).includes('\n');
  });
  const hasBottomChromeText = elements.some(
    (el) => el.kind === 'text' && !el.verticalText && el.y >= 638 && (el.fontSizePx ?? 14) <= 20,
  );
  const hasChromePageCounter = elements.some(
    (el) =>
      el.kind === 'text' &&
      (el.y <= 92 || el.y >= 638) &&
      /^\d{1,2}\s*[/|]\s*\d{1,2}$/.test(getElementPlainText(el).trim()),
  );
  const hasTopChromeRule = elements.some(
    (el) =>
      (el.kind === 'line' || (el.kind === 'shape' && el.h <= 4)) &&
      !el.id.startsWith('scrim_') &&
      el.y >= 24 &&
      el.y <= 98 &&
      el.w >= 260,
  );
  const hasBottomChromeRule = elements.some(
    (el) =>
      (el.kind === 'line' || (el.kind === 'shape' && el.h <= 4)) &&
      !el.id.startsWith('scrim_') &&
      el.y >= 630 &&
      el.y <= 708 &&
      el.w >= 260,
  );
  return Boolean(
    visualSlidePlan?.nativeChromePresent === true ||
      hasChromePageCounter ||
      (hasTopChromeText && hasTopChromeRule) ||
      (hasBottomChromeText && hasBottomChromeRule),
  );
}

export function buildTrack1VlmAudit(params: {
  plannerStatus: SlideVlmAudit['plannerStatus'];
  visionModelUsed?: string;
  i2iEnabled: boolean;
  isZeroI2INativeSlide: boolean;
  visualSlidePlan: VisualSlidePlan;
  snappedAssetCount: number;
  nativeChartCount: number;
  nativeTableCount: number;
  curatedWebPhotoCount: number;
  curatedWebRejectedCount: number;
  designMemoryHarmonizedCount: number;
  refineStatus: SlideVlmAudit['refineStatus'];
  refineDroppedCount: number;
}): SlideVlmAudit {
  const { visualSlidePlan } = params;
  return {
    plannerStatus: params.plannerStatus,
    authoritativeMode: 'vlm-director',
    qualityTier: 'vlm-full',
    usedVlmFirstEngine: true,
    ...(params.visionModelUsed ? { visionModelUsed: params.visionModelUsed } : {}),
    i2iEnabled: params.i2iEnabled,
    ...(visualSlidePlan.assetStrategy
      ? { assetStrategy: visualSlidePlan.assetStrategy }
      : params.isZeroI2INativeSlide
        ? { assetStrategy: 'zero-i2i-native' }
        : {}),
    ...(visualSlidePlan.visualStyle ? { visualStyle: visualSlidePlan.visualStyle } : {}),
    ...(visualSlidePlan.backdropPlan.mode ? { backdropMode: visualSlidePlan.backdropPlan.mode } : {}),
    allowWebSearch: visualSlidePlan.allowWebSearchForSlide,
    plannedAssetCount: visualSlidePlan.foregroundAssets.length,
    ...(params.snappedAssetCount > 0 ? { snappedAssetCount: params.snappedAssetCount } : {}),
    ...(params.nativeChartCount > 0 ? { nativeChartCount: params.nativeChartCount } : {}),
    ...(params.nativeTableCount > 0 ? { nativeTableCount: params.nativeTableCount } : {}),
    ...(params.curatedWebPhotoCount > 0 ? { curatedWebPhotoCount: params.curatedWebPhotoCount } : {}),
    ...(params.curatedWebRejectedCount > 0 ? { curatedWebRejectedCount: params.curatedWebRejectedCount } : {}),
    ...(params.designMemoryHarmonizedCount > 0
      ? { designMemoryHarmonizedCount: params.designMemoryHarmonizedCount }
      : {}),
    plannedTypographyCount: visualSlidePlan.typographyAdjustments.length,
    ...(visualSlidePlan.typographySystem
      ? {
          typographySystem: {
            ...(visualSlidePlan.typographySystem.headingStyle
              ? { headingStyle: visualSlidePlan.typographySystem.headingStyle }
              : {}),
            ...(visualSlidePlan.typographySystem.bodyStyle
              ? { bodyStyle: visualSlidePlan.typographySystem.bodyStyle }
              : {}),
            ...(visualSlidePlan.typographySystem.numeralStyle
              ? { numeralStyle: visualSlidePlan.typographySystem.numeralStyle }
              : {}),
            ...(visualSlidePlan.typographySystem.kickerStyle
              ? { kickerStyle: visualSlidePlan.typographySystem.kickerStyle }
              : {}),
          },
        }
      : {}),
    visualSlidePlanSummary: {
      ...(visualSlidePlan.layoutPattern ? { layoutPattern: visualSlidePlan.layoutPattern } : {}),
      visualStyle: visualSlidePlan.visualStyle,
      ...(visualSlidePlan.assetStrategy ? { assetStrategy: visualSlidePlan.assetStrategy } : {}),
      backdropMode: visualSlidePlan.backdropPlan.mode,
      ...(visualSlidePlan.backdropPlan.backgroundColorHex
        ? { backgroundColorHex: visualSlidePlan.backdropPlan.backgroundColorHex }
        : {}),
      ...(visualSlidePlan.nativeChromePresent !== undefined
        ? { nativeChromePresent: visualSlidePlan.nativeChromePresent }
        : {}),
      foregroundAssetCount: visualSlidePlan.foregroundAssets.length,
      nativeVectorCount: visualSlidePlan.nativeVectors.length,
      scrimZoneCount: visualSlidePlan.scrimZones?.length ?? 0,
      ...(visualSlidePlan.dropBoxTags?.length ? { dropBoxTags: visualSlidePlan.dropBoxTags } : {}),
      ...(visualSlidePlan.dropPanelTags?.length ? { dropPanelTags: visualSlidePlan.dropPanelTags } : {}),
    },
    refineStatus: params.refineStatus,
    ...(params.refineDroppedCount > 0 ? { refineDroppedCount: params.refineDroppedCount } : {}),
  };
}

/**
 * Extracts a compact, clamped 1280×720 snapshot of perceived regions and primary OCR boxes
 * for live Studio marquee visualization immediately after Python perception finishes.
 */
export function buildPerceptionBoxesSnapshot(
  raw: RawSlidePerceptionResult,
  maxBoxes = 16,
): PerceptionBoxHint[] {
  const clampBox = (
    x: number,
    y: number,
    w: number,
    h: number,
    kind: PerceptionBoxHint['kind'],
  ): PerceptionBoxHint | null => {
    const cx = Math.round(clamp(x, 0, 1279));
    const cy = Math.round(clamp(y, 0, 719));
    const cw = Math.round(clamp(w, 0, 1280 - cx));
    const ch = Math.round(clamp(h, 0, 720 - cy));
    if (cw < 28 || ch < 14) return null;
    return { x: cx, y: cy, w: cw, h: ch, kind };
  };

  const regionBoxes: PerceptionBoxHint[] = [];
  for (const r of raw.layoutRegions || []) {
    const label = `${r.label || ''} ${r.rawLabel || ''}`;
    const kind: PerceptionBoxHint['kind'] = /picture|figure|image|photo|chart|table/i.test(label)
      ? 'image'
      : 'region';
    const b = clampBox(r.x, r.y, r.w, r.h, kind);
    if (b) regionBoxes.push(b);
  }

  const textBoxes: PerceptionBoxHint[] = [];
  const rankedOcr = [...(raw.ocrBoxes || [])].sort(
    (a, b) => (b.fontSizePx || 16) * b.w - (a.fontSizePx || 16) * a.w,
  );
  for (const t of rankedOcr) {
    const b = clampBox(t.x, t.y, t.w, t.h, 'text');
    if (b) textBoxes.push(b);
  }

  const regionCap = Math.min(regionBoxes.length, Math.max(4, Math.ceil(maxBoxes * 0.6)));
  const textCap = Math.max(0, maxBoxes - regionCap);
  const picked = [...regionBoxes.slice(0, regionCap), ...textBoxes.slice(0, textCap)];
  if (picked.length < maxBoxes && regionBoxes.length > regionCap) {
    picked.push(...regionBoxes.slice(regionCap, regionCap + (maxBoxes - picked.length)));
  }

  return picked
    .sort((a, b) => {
      const rowDiff = Math.round(a.y / 48) - Math.round(b.y / 48);
      return rowDiff !== 0 ? rowDiff : a.x - b.x;
    })
    .slice(0, maxBoxes);
}
