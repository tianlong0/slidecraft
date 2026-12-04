import { hasUsableVisionConfig, type AiProviderConfig } from '@/lib/ai/config';
import { svgMarkupToDataUrl } from '@/lib/ai/image-provider';
import { callChatCompletion, extractJsonFromText } from '@/lib/ai/llm-provider';
import {
  extractMultiColorSvgLayers,
  flattenAndBakeOoxmlSafeSvg,
} from '@/lib/compiler/ooxml-postprocess';

/**
 * Clean minimal neutral OOXML `<a:custGeom>`-safe geometric icon placeholder
 * (NEVER substitutes unrelated random icons when vector generation fails).
 */
export function buildCrispVectorIconSvg(_hint: string, colorHex: string, _index = 0): string {
  const safeColor = /^#[0-9A-Fa-f]{6}$/.test(colorHex) ? colorHex.toUpperCase() : '#64748B';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="3" y="3" width="26" height="26" rx="7" fill="${safeColor}" fill-opacity="0.12" stroke="${safeColor}" stroke-width="1.8"/><circle cx="16" cy="16" r="5" fill="none" stroke="${safeColor}" stroke-width="1.8"/></svg>`;
}

function computeAspectPreservingViewBox(rawW: number, rawH: number): { vbW: number; vbH: number; viewBox: string } {
  const w = Math.max(8, Number.isFinite(rawW) && rawW > 0 ? rawW : 64);
  const h = Math.max(8, Number.isFinite(rawH) && rawH > 0 ? rawH : 64);
  const maxDim = Math.max(w, h);
  let scale = 1;
  if (maxDim > 256) {
    scale = 256 / maxDim;
  } else if (maxDim < 48) {
    scale = 64 / maxDim;
  }
  const vbW = Math.max(8, Math.round(w * scale));
  const vbH = Math.max(8, Math.round(h * scale));
  return { vbW, vbH, viewBox: `0 0 ${vbW} ${vbH}` };
}

export interface SvgAssetRequest {
  id: string;
  kind: 'svg-icon' | 'chevron' | 'badge' | 'ornament';
  description: string;
  w: number;
  h: number;
  primaryColorHex?: string;
  secondaryColorHex?: string;
  strokeColorHex?: string;
  bgColorHex?: string;
}

export interface GeneratedSvgAsset {
  id: string;
  svgMarkup: string;
  dataUrl: string;
  usedFallback: boolean;
}

export type BatchSvgGeneratorOverride = (
  requests: SvgAssetRequest[],
) => Promise<Record<string, string>>;

const NAMED_HEX_COLORS: Record<string, string> = {
  white: '#FFFFFF',
  black: '#111111',
  red: '#DC2626',
  green: '#16A34A',
  blue: '#2563EB',
  yellow: '#EAB308',
  orange: '#EA580C',
  gray: '#6B7280',
  grey: '#6B7280',
  gold: '#D97706',
  teal: '#0D9488',
  cyan: '#0891B2',
  navy: '#1E3A8A',
};

function normalizeHexOrNone(raw: string | undefined, allowNone = true): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (allowNone && (s === 'none' || s === 'transparent')) return 'none';
  if (/^#[0-9a-f]{6}$/.test(s)) return s.toUpperCase();
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`.toUpperCase();
  }
  const rgb = s.match(/^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/);
  if (rgb) {
    const hex = [rgb[1], rgb[2], rgb[3]]
      .map((n) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0'))
      .join('');
    return `#${hex}`.toUpperCase();
  }
  if (NAMED_HEX_COLORS[s]) return NAMED_HEX_COLORS[s];
  return null;
}

function safeHex(hex: string | undefined, fallback = '#2563EB'): string {
  return normalizeHexOrNone(hex, false) || fallback;
}

/**
 * Strictly sanitizes an SVG string so it contains ONLY OOXML `<a:custGeom>`-safe vector primitives
 * (`rect`, `path`, `circle`, `ellipse`, `polygon`, `polyline`, `line`), an explicit numeric `viewBox`,
 * and solid hex fills/strokes. Supports `<g>` presentation attribute inheritance, safe inline CSS
 * `style="..."` expansion, and 2D affine `transform="..."` coordinate baking while strictly rejecting
 * gradients, filters, scripts, `<style>` tags, images, `<text>`, or external URLs.
 */
export function sanitizeOoxmlSafeSvg(
  rawSvg: string,
  fallbackW = 64,
  fallbackH = 64,
): string | null {
  const flattened = flattenAndBakeOoxmlSafeSvg(rawSvg, fallbackW, fallbackH);
  if (!flattened) return null;

  // Final authoritative OOXML <a:custGeom> compatibility gate
  const layers = extractMultiColorSvgLayers(flattened);
  if (!layers || layers.length === 0) return null;

  return flattened;
}

function diagnoseSvgRejectionReason(rawSvg?: string): string {
  if (!rawSvg || typeof rawSvg !== 'string' || !rawSvg.trim()) return 'missing SVG string';
  if (!/<svg\b/i.test(rawSvg)) return 'missing <svg> root tag';
  if (/<(?:linearGradient|radialGradient|defs)\b/i.test(rawSvg)) return 'contains forbidden gradient/defs';
  if (/<(?:filter|mask|clipPath|pattern|use|symbol)\b/i.test(rawSvg)) return 'contains forbidden filter/mask/use';
  if (/<(?:text|tspan|image|script|style)\b/i.test(rawSvg)) return 'contains forbidden text/image/script/style tag';
  if (/url\s*\(|https?:|javascript:|data:/i.test(rawSvg)) return 'contains forbidden url/external reference';
  return 'failed OOXML <a:custGeom> vector primitive compilation';
}

/**
 * Clean, minimal, deterministic OOXML `<a:custGeom>`-safe geometric fallback SVG when LLM/VLM
 * generation is unavailable or returns malformed SVG. NEVER substitutes unrelated random icons!
 */
export function buildCleanGeometricFallbackSvg(req: SvgAssetRequest, _index = 0): string {
  const fill = safeHex(req.primaryColorHex, '#2563EB');
  const stroke = req.strokeColorHex ? safeHex(req.strokeColorHex, fill) : undefined;
  const { vbW, vbH, viewBox } = computeAspectPreservingViewBox(req.w || 64, req.h || 64);

  if (req.kind === 'chevron') {
    const tip = Math.min(Math.round(vbW * 0.22), Math.round(vbH * 0.52));
    const pts = `0,0 ${vbW - tip},0 ${vbW},${Math.round(vbH / 2)} ${vbW - tip},${vbH} 0,${vbH} ${tip},${Math.round(vbH / 2)}`;
    const strokeAttrs = stroke ? ` stroke="${stroke}" stroke-width="2"` : '';
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"><polygon points="${pts}" fill="${fill}"${strokeAttrs}/></svg>`;
  }

  if (req.kind === 'badge') {
    const cx = Math.round(vbW / 2);
    const cy = Math.round(vbH / 2);
    const rOuter = Math.max(6, Math.round(Math.min(vbW, vbH) * 0.44));
    const rInner = Math.max(3, Math.round(rOuter * 0.55));
    const strokeAttrs = stroke ? ` stroke="${stroke}" stroke-width="2.5"` : '';
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"><circle cx="${cx}" cy="${cy}" r="${rOuter}" fill="${fill}" fill-opacity="0.16"${strokeAttrs}/><circle cx="${cx}" cy="${cy}" r="${rInner}" fill="none" stroke="${fill}" stroke-width="2.4"/></svg>`;
  }

  // Minimal neutral aspect-preserving geometric placeholder (100% OOXML <a:custGeom>-safe)
  const inset = Math.max(2, Math.round(Math.min(vbW, vbH) * 0.1));
  const rx = Math.max(2, Math.min(12, Math.round(Math.min(vbW, vbH) * 0.18)));
  const cx = Math.round(vbW / 2);
  const cy = Math.round(vbH / 2);
  const dotR = Math.max(2, Math.round(Math.min(vbW, vbH) * 0.16));
  const sw = Math.max(1.5, Number((Math.min(vbW, vbH) * 0.045).toFixed(1)));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"><rect x="${inset}" y="${inset}" width="${Math.max(4, vbW - inset * 2)}" height="${Math.max(4, vbH - inset * 2)}" rx="${rx}" fill="${fill}" fill-opacity="0.1" stroke="${stroke || fill}" stroke-width="${sw}"/><circle cx="${cx}" cy="${cy}" r="${dotR}" fill="none" stroke="${fill}" stroke-width="${sw}"/></svg>`;
}

/**
 * Generates ALL native vector `<svg>` assets (`svg-icon`, `chevron`, `badge`, `ornament`) for a slide
 * in chunked batched VLM/LLM calls (<=16 icons/batch, 0 image-generation calls, 100% OOXML `<a:custGeom>`-safe!).
 * Every returned SVG is strictly sanitized; failed items get a vision-grounded repair retry before falling back
 * to a minimal neutral aspect-preserving geometric placeholder (never unrelated random icons).
 */
export async function generateNativeSvgAssetsBatch(params: {
  requests: SvgAssetRequest[];
  slideContext?: {
    deckTitle?: string;
    slideTitle?: string;
    visualStyle?: string;
    palette?: { bg?: string; accent?: string; accentAlt?: string; textPrimary?: string };
  };
  referenceImageDataUrl?: string;
  aiConfig: AiProviderConfig;
  batchOverride?: BatchSvgGeneratorOverride;
}): Promise<Map<string, GeneratedSvgAsset>> {
  const result = new Map<string, GeneratedSvgAsset>();
  const requests = (params.requests || []).filter((r) => Boolean(r?.id));
  if (requests.length === 0) return result;

  const commitSanitizedMap = (rawMap: Record<string, string> | null | undefined) => {
    requests.forEach((req, idx) => {
      const candidate = rawMap?.[req.id];
      const { vbW, vbH } = computeAspectPreservingViewBox(req.w || 64, req.h || 64);
      const sanitized = candidate ? sanitizeOoxmlSafeSvg(candidate, vbW, vbH) : null;
      const svgMarkup = sanitized || buildCleanGeometricFallbackSvg(req, idx);
      result.set(req.id, {
        id: req.id,
        svgMarkup,
        dataUrl: svgMarkupToDataUrl(svgMarkup),
        usedFallback: !sanitized,
      });
    });
  };

  if (params.batchOverride) {
    try {
      const overrideMap = await params.batchOverride(requests);
      commitSanitizedMap(overrideMap);
      return result;
    } catch {
      commitSanitizedMap(null);
      return result;
    }
  }

  const hasVision = hasUsableVisionConfig(params.aiConfig);
  const hasLlm = Boolean(params.aiConfig.llmApiKey?.trim());
  if (!hasVision && !hasLlm) {
    commitSanitizedMap(null);
    return result;
  }

  const canAttachRef =
    Boolean(params.referenceImageDataUrl) &&
    /^data:image\/(?:png|jpeg|jpg|webp);base64,/i.test(
      (params.referenceImageDataUrl || '').slice(0, 64).trimStart(),
    ) &&
    hasVision;

  const buildContent = (
    textPrompt: string,
  ):
    | string
    | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> =>
    canAttachRef && params.referenceImageDataUrl
      ? [
          { type: 'text', text: textPrompt },
          { type: 'image_url', image_url: { url: params.referenceImageDataUrl } },
        ]
      : textPrompt;

  const callWithVisionFallback = async (
    textPrompt: string,
    opts: { temperature: number; maxTokens: number; timeoutMs: number },
  ): Promise<string> => {
    try {
      return await callChatCompletion([{ role: 'user', content: buildContent(textPrompt) }], params.aiConfig, {
        useVision: canAttachRef,
        temperature: opts.temperature,
        jsonMode: true,
        maxTokens: opts.maxTokens,
        timeoutMs: opts.timeoutMs,
        reasoningEffort: 'medium',
      });
    } catch (visionErr) {
      if (canAttachRef && hasLlm) {
        return await callChatCompletion([{ role: 'user', content: textPrompt }], params.aiConfig, {
          useVision: false,
          temperature: opts.temperature,
          jsonMode: true,
          maxTokens: opts.maxTokens,
          timeoutMs: opts.timeoutMs,
          reasoningEffort: 'medium',
        });
      }
      throw visionErr;
    }
  };

  const extractSvgRecord = (raw: string): Record<string, string> => {
    const parsed = extractJsonFromText<{ svgs?: Record<string, string> } | Record<string, string>>(raw);
    return parsed && typeof parsed === 'object' && 'svgs' in parsed && parsed.svgs && typeof parsed.svgs === 'object'
      ? { ...(parsed.svgs as Record<string, string>) }
      : parsed && typeof parsed === 'object'
        ? { ...(parsed as Record<string, string>) }
        : {};
  };

  const svgMap: Record<string, string> = {};
  const CHUNK_SIZE = 16;

  try {
    // 1) Process ALL requests in chunks of <=16 (zero silent truncation on icon-rich slides!)
    for (let start = 0; start < requests.length; start += CHUNK_SIZE) {
      const chunk = requests.slice(start, start + CHUNK_SIZE);
      const compactReqs = chunk.map((r) => ({
        id: r.id,
        kind: r.kind,
        description: r.description,
        viewBox: computeAspectPreservingViewBox(r.w || 64, r.h || 64).viewBox,
        primaryColorHex: safeHex(r.primaryColorHex || params.slideContext?.palette?.accent, '#2563EB'),
        ...(r.secondaryColorHex ? { secondaryColorHex: safeHex(r.secondaryColorHex, '#FFFFFF') } : {}),
        ...(r.strokeColorHex ? { strokeColorHex: safeHex(r.strokeColorHex, '#111111') } : {}),
      }));

      const prompt = `You are a Principal Vector Icon Designer generating clean flat SVG graphics that compile directly into native PowerPoint OOXML <a:custGeom> shapes.
Slide context: ${JSON.stringify(params.slideContext || {})}
Generate ONE crisp SVG per item in the requested list below:
${JSON.stringify(compactReqs)}

STRICT OOXML <a:custGeom> VECTOR CONTRACT (VIOLATIONS WILL BE REJECTED):
1. Root tag MUST be <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 W H"> matching the requested viewBox.
2. ONLY use flat primitives: <rect>, <path>, <circle>, <ellipse>, <polygon>, <polyline>, <line>.
3. ONLY use solid 6-digit hex colors (#RRGGBB) or "none" for fill and stroke (optional numeric opacity / fill-opacity).
4. STRICTLY FORBIDDEN: <linearGradient>, <radialGradient>, <defs>, <filter>, <script>, <image>, <text>, <mask>, <clipPath>, <pattern>, <use>, <style>, transform="...", style="...", url(...), or any external URL!
5. Keep each SVG crisp, balanced, centered with ~8% padding, and <= 18 primitives.

Return ONLY valid JSON:
{
  "svgs": {
    "${compactReqs[0].id}": "<svg xmlns=\\"http://www.w3.org/2000/svg\\" viewBox=\\"${compactReqs[0].viewBox}\\"><path d=\\"...\\" fill=\\"${compactReqs[0].primaryColorHex}\\"/></svg>"
  }
}`;

      try {
        const raw = await callWithVisionFallback(prompt, {
          temperature: 0.15,
          maxTokens: 3200,
          timeoutMs: 40000,
        });
        Object.assign(svgMap, extractSvgRecord(raw));
      } catch (chunkErr) {
        console.warn('[vlm-svg-generator] chunk failed:', chunkErr instanceof Error ? chunkErr.message : chunkErr);
      }
    }

    // 2) Vision-grounded repair retry for ALL items that failed OOXML sanitization (chunked <=8, never skipped!)
    const failedItems: Array<{ req: SvgAssetRequest; reason: string }> = [];
    for (const req of requests) {
      const cand = svgMap[req.id];
      const { vbW, vbH } = computeAspectPreservingViewBox(req.w || 64, req.h || 64);
      if (!cand || !sanitizeOoxmlSafeSvg(cand, vbW, vbH)) {
        failedItems.push({ req, reason: diagnoseSvgRejectionReason(cand) });
      }
    }

    const RETRY_CHUNK_SIZE = 8;
    for (let rStart = 0; rStart < failedItems.length; rStart += RETRY_CHUNK_SIZE) {
      const retryBatch = failedItems.slice(rStart, rStart + RETRY_CHUNK_SIZE);
      try {
        const retrySpec = retryBatch.map(({ req, reason }) => ({
          id: req.id,
          kind: req.kind,
          description: req.description,
          viewBox: computeAspectPreservingViewBox(req.w || 64, req.h || 64).viewBox,
          primaryColorHex: safeHex(req.primaryColorHex || params.slideContext?.palette?.accent, '#2563EB'),
          ...(req.secondaryColorHex ? { secondaryColorHex: safeHex(req.secondaryColorHex, '#FFFFFF') } : {}),
          ...(req.strokeColorHex ? { strokeColorHex: safeHex(req.strokeColorHex, '#111111') } : {}),
          rejectionReason: reason,
        }));
        const retryPrompt = `Repair ONLY the rejected flat vector SVGs below so each visually matches the reference slide and compiles cleanly to OOXML <a:custGeom> (ONLY flat <path>/<rect>/<circle>/<ellipse>/<polygon>/<polyline>/<line>, solid 6-digit hex colors, ZERO gradients/filters/text/external URLs):\n${JSON.stringify(retrySpec)}\nReturn ONLY valid JSON: { "svgs": { "${retrySpec[0].id}": "<svg ...>...</svg>" } }`;
        const retryRaw = await callWithVisionFallback(retryPrompt, {
          temperature: 0.1,
          maxTokens: 2048,
          timeoutMs: 30000,
        });
        const retryMap = extractSvgRecord(retryRaw);
        for (const { req } of retryBatch) {
          const { vbW, vbH } = computeAspectPreservingViewBox(req.w || 64, req.h || 64);
          if (typeof retryMap[req.id] === 'string' && sanitizeOoxmlSafeSvg(retryMap[req.id], vbW, vbH)) {
            svgMap[req.id] = retryMap[req.id];
          }
        }
      } catch {
        // Non-fatal: remaining failed items fall back cleanly to minimal neutral geometric placeholders
      }
    }

    commitSanitizedMap(svgMap);
  } catch (err) {
    console.warn('[vlm-svg-generator] batch fallback:', err instanceof Error ? err.message : err);
    commitSanitizedMap(null);
  }

  return result;
}
