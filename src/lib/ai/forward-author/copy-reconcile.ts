import type { DesignSystem, FreeformElement, SlideSpec } from '@/lib/schema/slide-spec';
import type { SlideHealthMetrics } from './types';
import { clamp, getElementPlainText, isEdgeSplitOrFullBleedPhoto, isScrimShape, normalizeTextForMatch, rectsOverlap } from './layout-contract';

// ═══════════════════════════════════════════════════════════════════════════════
// Authoritative Copy Coverage Guard
// Guarantees 100% SlideSpec title & core item copy survive forward authoring!
// ═══════════════════════════════════════════════════════════════════════════════

export function itemTitleCoveredInText(normItemTitle: string, normAll: string): boolean {
  if (!normItemTitle) return true;
  if (normAll.includes(normItemTitle)) return true;
  if (normItemTitle.length < 4) return false;
  // Tolerant bigram recall (>= 72%) so benign connector/punctuation reformatting does not false-trigger
  let hits = 0;
  const totalBigrams = normItemTitle.length - 1;
  for (let i = 0; i < totalBigrams; i++) {
    if (normAll.includes(normItemTitle.slice(i, i + 2))) hits++;
  }
  return hits / totalBigrams >= 0.72;
}

export function itemDescriptionCoveredInText(normItemDesc: string, normAll: string): boolean {
  if (!normItemDesc || normItemDesc.length < 4) return true;
  if (normAll.includes(normItemDesc)) return true;
  let hits = 0;
  const totalBigrams = normItemDesc.length - 1;
  for (let i = 0; i < totalBigrams; i++) {
    if (normAll.includes(normItemDesc.slice(i, i + 2))) hits++;
  }
  return hits / totalBigrams >= 0.55;
}

export function auditAuthoritativeItemsCoverage(
  elements: FreeformElement[],
  spec: SlideSpec,
): {
  totalExpected: number;
  coveredCount: number;
  missingTitles: string[];
  totalExpectedDescriptions: number;
  coveredDescriptionCount: number;
  missingDescriptions: string[];
  enforcedMissingDescriptions: number;
  acceptable: boolean;
} {
  const effectiveArch = spec.sourceArchetype || spec.archetype;
  if (
    !spec.items ||
    spec.items.length === 0 ||
    effectiveArch === 'section-divider' ||
    effectiveArch === 'quote-spotlight'
  ) {
    return {
      totalExpected: 0,
      coveredCount: 0,
      missingTitles: [],
      totalExpectedDescriptions: 0,
      coveredDescriptionCount: 0,
      missingDescriptions: [],
      enforcedMissingDescriptions: 0,
      acceptable: true,
    };
  }

  const isAtmosphericHero =
    effectiveArch === 'hero-cover' ||
    effectiveArch === 'closing-cta' ||
    effectiveArch === 'fullbleed-visual';
  const expectedItems = (isAtmosphericHero ? spec.items.slice(0, 3) : spec.items).filter((it) =>
    Boolean(it.title?.trim()),
  );
  if (expectedItems.length === 0) {
    return {
      totalExpected: 0,
      coveredCount: 0,
      missingTitles: [],
      totalExpectedDescriptions: 0,
      coveredDescriptionCount: 0,
      missingDescriptions: [],
      enforcedMissingDescriptions: 0,
      acceptable: true,
    };
  }

  const textAndTableConcat = elements
    .map((e) => {
      if (e.kind === 'text') return e.id.startsWith('bp_rescue_') ? '' : getElementPlainText(e);
      if (e.kind === 'table' && e.table) {
        return [
          ...e.table.headers,
          ...e.table.rows.flat(),
        ].join(' ');
      }
      return '';
    })
    .join('');
  const chartTextConcat = elements
    .map((e) => {
      if (e.kind === 'chart' && e.chart) {
        return [
          e.chart.title || '',
          ...e.chart.labels,
          ...e.chart.series.map((s) => s.name),
        ].join(' ');
      }
      return '';
    })
    .join('');
  const normTextAndTable = normalizeTextForMatch(textAndTableConcat);
  const normAll = normalizeTextForMatch(textAndTableConcat + chartTextConcat);

  const missingDescriptions: string[] = [];
  let totalExpectedDescriptions = 0;
  for (const it of expectedItems) {
    const rawDesc = it.description?.trim() || '';
    const normDesc = normalizeTextForMatch(rawDesc);
    if (normDesc.length >= 6) {
      totalExpectedDescriptions++;
      if (!itemDescriptionCoveredInText(normDesc, normTextAndTable)) {
        missingDescriptions.push(rawDesc);
      }
    }
  }
  const coveredDescriptionCount = totalExpectedDescriptions - missingDescriptions.length;
  const hasNativeTable = elements.some((e) => e.kind === 'table' && Boolean(e.table?.rows?.length));
  const hasNativeChart = elements.some((e) => e.kind === 'chart' && Boolean(e.chart));
  // When a data-chart slide renders companion summary cards (coveredDescriptionCount > 0), audit item
  // titles against rendered text/table copy so native chart.labels never mask a dropped summary card.
  const titleAuditCorpus =
    hasNativeChart && coveredDescriptionCount > 0 ? normTextAndTable : normAll;
  const missingTitles: string[] = [];
  for (const it of expectedItems) {
    const normTitle = normalizeTextForMatch(it.title);
    if (!itemTitleCoveredInText(normTitle, titleAuditCorpus)) {
      missingTitles.push(it.title);
    }
  }
  const coveredCount = expectedItems.length - missingTitles.length;

  // Intentional atmospheric poster cover (`hero-cover`): when the storyboard rendered ONLY cover
  // typography (title + subtitle + kicker 100% present, 0 item cards/bullets drawn on cover),
  // do NOT raise `missingOutlineItems` (which triggers a doomed QA round on a clean poster cover).
  // Keep full enforcement on all interior/closing slides and on covers that DO render item cards!
  if (effectiveArch === 'hero-cover' && !hasNativeTable && !hasNativeChart && coveredCount === 0 && spec.items.length <= 3) {
    const normTitle = normalizeTextForMatch(spec.title || '');
    const normSub = normalizeTextForMatch(spec.subtitle || '');
    const normKicker = normalizeTextForMatch(spec.kicker || '');
    const normHeaderRight = normalizeTextForMatch(spec.headerRight || '');
    const normPageNum = normalizeTextForMatch(spec.pageNumberLabel || '');
    const titlePresent = normTitle.length > 0 && itemTitleCoveredInText(normTitle, normTextAndTable);
    const subtitlePresent = !normSub || itemTitleCoveredInText(normSub, normTextAndTable);
    const kickerPresent = !normKicker || itemTitleCoveredInText(normKicker, normTextAndTable);
    const coverCopyAnchors = [normTitle, normSub, normKicker, normHeaderRight, normPageNum].filter(
      (s) => s.length > 0,
    );
    const nonRescueTexts = elements.filter(
      (e) =>
        e.kind === 'text' &&
        !e.id.startsWith('bp_rescue_') &&
        getElementPlainText(e).trim().length > 0,
    );
    const extraNonPosterTexts = nonRescueTexts.filter((t) => {
      if (t.layoutRole === 'chrome-header' || t.layoutRole === 'chrome-footer') return false;
      const nt = normalizeTextForMatch(getElementPlainText(t));
      if (!nt) return false;
      return !coverCopyAnchors.some((anc) => anc.includes(nt) || nt.includes(anc));
    });
    const emptyItemCards = elements.filter((sh) => {
      if (sh.kind !== 'shape' || isScrimShape(sh) || sh.w < 140 || sh.h < 60 || sh.w >= 1100) return false;
      const hasCoverTextInside = nonRescueTexts.some((t) => {
        const cx = t.x + t.w * 0.5;
        const cy = t.y + t.h * 0.5;
        return cx >= sh.x - 4 && cx <= sh.x + sh.w + 4 && cy >= sh.y - 4 && cy <= sh.y + sh.h + 4;
      });
      return !hasCoverTextInside;
    });
    if (
      titlePresent &&
      subtitlePresent &&
      kickerPresent &&
      extraNonPosterTexts.length === 0 &&
      emptyItemCards.length < 2
    ) {
      return {
        totalExpected: 0,
        coveredCount: 0,
        missingTitles: [],
        totalExpectedDescriptions: 0,
        coveredDescriptionCount: 0,
        missingDescriptions: [],
        enforcedMissingDescriptions: 0,
        acceptable: true,
      };
    }
  }

  const isDataTableOrChartSummary =
    (effectiveArch === 'comparison-matrix' && hasNativeTable) ||
    (effectiveArch === 'data-chart' && hasNativeChart && coveredDescriptionCount === 0);
  const enforcedMissingDescriptions =
    !isAtmosphericHero && !isDataTableOrChartSummary && totalExpectedDescriptions > 0
      ? missingDescriptions.length
      : 0;

  // Content slides strictly require 100% authoritative item title + description coverage
  // (excluding table/chart-only summary slides where `table.rows`/chart summarizes items);
  // atmospheric covers/closings allow omitting at most half when visually pared back
  const acceptable = isAtmosphericHero
    ? coveredCount >= Math.ceil(expectedItems.length * 0.5)
    : missingTitles.length === 0 && enforcedMissingDescriptions === 0;

  return {
    totalExpected: expectedItems.length,
    coveredCount,
    missingTitles,
    totalExpectedDescriptions,
    coveredDescriptionCount,
    missingDescriptions,
    enforcedMissingDescriptions,
    acceptable,
  };
}

export function scoreStringCharOverlap(a: string, b: string): number {
  const na = normalizeTextForMatch(a);
  const nb = normalizeTextForMatch(b);
  if (!na || !nb) return 0;
  if (na.includes(nb) || nb.includes(na)) return 1.0;
  const setB = new Set(nb.split(''));
  let hits = 0;
  for (const ch of na) {
    if (setB.has(ch)) hits++;
  }
  let bigramHits = 0;
  if (na.length >= 2 && nb.length >= 2) {
    const bigB = new Set<string>();
    for (let i = 0; i < nb.length - 1; i++) bigB.add(nb.slice(i, i + 2));
    for (let i = 0; i < na.length - 1; i++) {
      if (bigB.has(na.slice(i, i + 2))) bigramHits++;
    }
    return Math.max(hits / Math.max(1, na.length), (bigramHits * 1.4) / Math.max(1, na.length - 1));
  }
  return hits / Math.max(1, na.length);
}

function levenshteinEditDist(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function longestCommonSubstringLen(a: string, b: string): number {
  if (!a || !b) return 0;
  const n = b.length;
  let prev = new Array<number>(n + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= a.length; i++) {
    const curr = new Array<number>(n + 1).fill(0);
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        curr[j] = prev[j - 1] + 1;
        if (curr[j] > best) best = curr[j];
      }
    }
    prev = curr;
  }
  return best;
}

interface AuthoritativeSpecBuckets {
  prose: string[];
  nonTitleProse: string[];
  shortAtomic: string[];
  tags: string[];
  all: string[];
}

function collectAuthoritativeSpecBuckets(spec: SlideSpec): AuthoritativeSpecBuckets {
  const prose: string[] = [];
  const nonTitleProse: string[] = [];
  const shortAtomic: string[] = [];
  const tags: string[] = [];
  const all: string[] = [];
  const seenAll = new Set<string>();
  const pushUnique = (arr: string[], s?: string) => {
    const clean = (s || '').trim();
    if (!clean) return;
    if (!arr.includes(clean)) arr.push(clean);
    if (!seenAll.has(clean)) {
      seenAll.add(clean);
      all.push(clean);
    }
  };

  pushUnique(prose, spec.title);
  for (const s of [spec.subtitle, spec.kicker, spec.takeaway]) {
    pushUnique(prose, s);
    pushUnique(nonTitleProse, s);
  }
  pushUnique(shortAtomic, spec.kicker);

  for (const it of spec.items || []) {
    pushUnique(tags, it.tag);
    pushUnique(prose, it.title);
    pushUnique(nonTitleProse, it.title);
    pushUnique(shortAtomic, it.title);
    pushUnique(prose, it.description);
    pushUnique(nonTitleProse, it.description);
    if (it.value) {
      const valUnit = `${it.value}${it.unit || ''}`.trim();
      pushUnique(prose, valUnit);
      pushUnique(nonTitleProse, valUnit);
      pushUnique(shortAtomic, valUnit);
      if (it.unit) {
        pushUnique(shortAtomic, it.value);
        pushUnique(tags, it.value);
        pushUnique(tags, it.unit);
      }
      if (it.tag) {
        const tagValUnit = `${it.tag} ${valUnit}`.trim();
        pushUnique(prose, tagValUnit);
        pushUnique(nonTitleProse, tagValUnit);
      }
    }
    if (it.tag && it.title) {
      const tagTitle = `${it.tag} ${it.title}`.trim();
      pushUnique(prose, tagTitle);
      pushUnique(nonTitleProse, tagTitle);
      if (it.description) {
        const tagTitleDesc = `${it.tag} ${it.title} ${it.description}`.trim();
        pushUnique(prose, tagTitleDesc);
        pushUnique(nonTitleProse, tagTitleDesc);
      }
    }
    if (it.title && it.description) {
      const titleDesc = `${it.title} ${it.description}`.trim();
      pushUnique(prose, titleDesc);
      pushUnique(nonTitleProse, titleDesc);
    }
    if (it.delta) {
      pushUnique(prose, it.delta);
      pushUnique(nonTitleProse, it.delta);
      pushUnique(shortAtomic, it.delta);
    }
    for (const b of it.bullets || []) {
      pushUnique(prose, b);
      pushUnique(nonTitleProse, b);
    }
  }
  return { prose, nonTitleProse, shortAtomic, tags, all };
}

function stripLeadingNumericTagForGrounding(rawText: string): { stripped: string; hadLeadingTag: boolean } {
  const clean = (rawText || '').trim();
  const m1 = clean.match(/^(?:(?:step|part|no\.?|item|point)\s*)?0?\d{1,2}\s*(?:[:：.\-—–|·•・]|\s)\s*(.+)$/i);
  if (m1 && m1[1].trim().length >= 2) {
    return { stripped: m1[1].trim(), hadLeadingTag: true };
  }
  const m2 = clean.match(/^0?\d{1,2}([\u4e00-\u9fff]{2,}.*)$/);
  if (m2 && m2[1].trim().length >= 2) {
    return { stripped: m2[1].trim(), hadLeadingTag: true };
  }
  return { stripped: clean, hadLeadingTag: false };
}

function scoreShortTextAgainstField(normShort: string, normField: string): number {
  if (!normShort || !normField) return 0;
  if (normField === normShort) return 1.0;
  if (normShort.length >= 2 && normField.length >= 2) {
    const bigF = new Set<string>();
    for (let i = 0; i < normField.length - 1; i++) bigF.add(normField.slice(i, i + 2));
    let bigHits = 0;
    for (let i = 0; i < normShort.length - 1; i++) {
      if (bigF.has(normShort.slice(i, i + 2))) bigHits++;
    }
    const bigramRatio = bigHits / Math.max(1, normShort.length - 1);
    // Against long sentences (> 2x length), scattered bag-of-char hits are noise; require contiguous bigram ratio!
    if (normField.length > normShort.length * 2) {
      return bigramRatio;
    }
    const setF = new Set(normField.split(''));
    let charHits = 0;
    for (const ch of normShort) {
      if (setF.has(ch)) charHits++;
    }
    const charRatio = charHits / Math.max(1, normShort.length);
    return normShort.length >= 3 ? Math.min(charRatio, Math.max(bigramRatio, charRatio * 0.85)) : charRatio;
  }
  return scoreStringCharOverlap(normShort, normField);
}

function extractLatinScriptTokens(text: string): string[] {
  // Unicode-aware Latin/alphanumeric tokenizer preserving accents ("Café", "München", "résumé"),
  // compound tech tokens ("e2e-test", "Node.js", "v2.4", "Q1/Q2", "24/7", "99.99%"), and "C++"/"C#".
  const strippedEa = text.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ');
  return (
    strippedEa
      .toLowerCase()
      .match(/[\p{L}\p{N}]+(?:[.%+\-/#][\p{L}\p{N}]+)*(?:\+\+|#|%)?/gu) || []
  );
}

function isPureLatinTokenListGrounded(cleaned: string, proseStrings: string[]): boolean {
  const rawTokens = extractLatinScriptTokens(cleaned);
  if (rawTokens.length === 0) return false;
  const hasAlphaToken = rawTokens.some((t) => /\p{L}/u.test(t));
  // Ignore bare 1-2 digit tag numbers ("01", "02") when evaluating mixed Latin headers like "SECTION 02 OVERVIEW"
  const meaningfulTokens = hasAlphaToken
    ? rawTokens.filter((t) => !/^0?\d{1,2}$/.test(t) && (t.length >= 2 || /\+\+|#/.test(t)))
    : rawTokens;
  if (meaningfulTokens.length === 0) return false;

  const evalAgainstFieldSet = (fields: string[]): boolean => {
    const authTokens = new Set<string>();
    for (const s of fields) {
      const toks = extractLatinScriptTokens(s);
      for (const tok of toks) {
        if (tok.length >= 2 || /\+\+|#/.test(tok)) authTokens.add(tok);
        const parts = tok.match(/[\p{L}]{2,}(?:\+\+|#)?|\d+(?:\.\d+)?%?/gu) || [];
        for (const part of parts) {
          if (part.length >= 2 || /\+\+|#/.test(part)) authTokens.add(part);
        }
      }
    }
    const authTokArr = Array.from(authTokens);
    let matchedCount = 0;
    let matchedChars = 0;
    let totalChars = 0;
    for (const tok of meaningfulTokens) {
      totalChars += tok.length;
      let ok = authTokens.has(tok);
      if (!ok && tok.length >= 3) {
        // Allow 1-char OCR typo ONLY against same-length 3-4 char tokens (e.g. "apl" vs "api", NOT "vip" vs "ip"!)
        // or length >= 5 tokens with +/-1 length difference (e.g. "cl0ud" vs "cloud")
        ok = authTokArr.some((at) => {
          if (tok.length <= 4) {
            return at.length === tok.length && levenshteinEditDist(tok, at) <= 1;
          }
          return Math.abs(at.length - tok.length) <= 1 && levenshteinEditDist(tok, at) <= 1;
        });
      }
      if (ok) {
        matchedCount++;
        matchedChars += tok.length;
      }
    }
    if (matchedCount === 0) return false;
    // For 1-2 meaningful tokens, require 100% token match so a single real number/word ("2023", "1500", "AI")
    // can NEVER carry a fabricated partner word ("2023 PPT", "1500 ART", "AI GENERATED")!
    if (meaningfulTokens.length <= 2) {
      return matchedCount === meaningfulTokens.length;
    }
    return matchedCount / meaningfulTokens.length >= 0.75 && matchedChars / Math.max(1, totalChars) >= 0.75;
  };

  // Evaluate against each single prose field first (prevents stitching unrelated tokens from different items,
  // and blocks cherry-picking two short acronyms separated by Chinese prose like "AI IP" from "AI科幻电影，古蜀IP"!)
  const normCleaned = normalizeTextForMatch(cleaned);
  for (const field of proseStrings) {
    if (!evalAgainstFieldSet([field])) continue;
    if (meaningfulTokens.length >= 2) {
      const fieldEaCount = (field.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
      if (fieldEaCount >= 4) {
        const normField = normalizeTextForMatch(field);
        if (!normField.includes(normCleaned)) {
          continue;
        }
      }
    }
    return true;
  }
  return false;
}

export function findPrimaryTitleElement(
  elements: FreeformElement[],
  specTitle?: string,
): FreeformElement | undefined {
  const normSpecTitle = normalizeTextForMatch(specTitle || '');
  if (normSpecTitle.length < 2) return undefined;
  const prefix = normSpecTitle.slice(0, Math.min(6, normSpecTitle.length));
  const specHasPipe = /[|｜]/.test(specTitle || '');
  let bestEl: FreeformElement | undefined;
  let bestScore = -Infinity;

  for (const el of elements) {
    if (el.kind !== 'text') continue;
    const raw = getElementPlainText(el);
    if (!raw) continue;
    const normTxt = normalizeTextForMatch(raw);
    if (!normTxt) continue;
    const fs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;

    const isExact = normTxt === normSpecTitle;
    const hasPrefix = prefix.length >= 3 && normTxt.includes(prefix);
    const isSplitLead =
      !isExact &&
      !hasPrefix &&
      normTxt.length >= 3 &&
      normSpecTitle.startsWith(normTxt) &&
      fs >= 28;
    if (!isExact && !hasPrefix && !isSplitLead) continue;

    let score = clamp(fs, 10, 120) * 1.5;
    if (isExact) score += 45;
    else if (normTxt.startsWith(prefix)) score += 28;
    else if (hasPrefix) score += 12;
    if (!specHasPipe && /[|｜]/.test(raw)) score -= 35;
    if (el.y <= 76 && fs <= 20) score -= 30;
    if (normTxt.length > normSpecTitle.length + 3) score -= 22;

    if (score > bestScore) {
      bestScore = score;
      bestEl = el;
    }
  }
  return bestEl;
}

export function findPrimarySubtitleElement(
  elements: FreeformElement[],
  specSubtitle?: string,
  titleEl?: FreeformElement,
): FreeformElement | undefined {
  const normSpecSub = normalizeTextForMatch(specSubtitle || '');
  if (normSpecSub.length < 4) return undefined;
  const prefix = normSpecSub.slice(0, Math.min(6, normSpecSub.length));
  let bestEl: FreeformElement | undefined;
  let bestScore = -Infinity;

  for (const el of elements) {
    if (el.kind !== 'text' || el === titleEl) continue;
    const normTxt = normalizeTextForMatch(getElementPlainText(el));
    if (!normTxt || !normTxt.includes(prefix)) continue;
    const fs = el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
    let score = clamp(fs, 10, 60);
    if (normTxt === normSpecSub) score += 35;
    if (titleEl && el.y >= titleEl.y && el.y <= titleEl.y + titleEl.h + 120) score += 20;
    if (score > bestScore) {
      bestScore = score;
      bestEl = el;
    }
  }
  return bestEl;
}

/**
 * Determines whether a reconstructed blueprint text element is genuinely grounded in the user's
 * authoritative SlideSpec outline (ONLY invoked when `hasAuthoritativeOutlineCopy === true`).
 * Rejects hallucinated/extra blueprint text (wrong page counters like "02 / 04" or "02 - 04",
 * stray brand watermarks, tag-prefixed hallucinations like "01 额外编造标签", extra non-outline labels/taglines
 * like "古蜀文明", duplicated/truncated title fragments like "镇馆重" or "古蜀文明 | 考古分期...", and exhibit plaques).
 */
function boundedLevenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a[i - 1];
    for (let j = 1; j <= n; j++) {
      const cost = ca === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

export function isBoundedReferenceTypoRepair(prevText: string, nextText: string): boolean {
  const normPrev = normalizeTextForMatch(prevText);
  const normNext = normalizeTextForMatch(nextText);
  if (!normPrev || !normNext) return false;
  if (normPrev === normNext) return true;
  // Prevent hallucinated long prose rewrites while permitting localized 1-3 char OCR typo repairs
  if (normNext.length > Math.max(48, Math.round(normPrev.length * 1.55))) return false;
  const lenDiff = Math.abs(normNext.length - normPrev.length);
  if (lenDiff > Math.max(3, Math.ceil(normPrev.length * 0.42))) return false;
  const maxEdits = Math.max(2, Math.min(8, Math.ceil(Math.max(normPrev.length, normNext.length) * 0.45)));
  const dist = boundedLevenshteinDistance(normPrev, normNext);
  if (dist <= maxEdits) return true;
  return scoreStringCharOverlap(normPrev, normNext) >= 0.45 && dist <= Math.ceil(normPrev.length * 0.6);
}

/**
 * Checks whether a text element is grounded in the authoritative SlideSpec copy.
 */
export function isTextGroundedInAuthoritativeSpec(
  rawText: string,
  spec: SlideSpec,
  el: FreeformElement,
  context: {
    ds?: DesignSystem;
    slideIndex?: number;
    totalSlides?: number;
    isContentSlide?: boolean;
    preserveBandPageNumbers?: boolean;
    titleEl?: FreeformElement;
    subtitleEl?: FreeformElement;
  },
): boolean {
  const cleaned = (rawText || '').trim();
  if (!cleaned) return false;
  if (el === context.titleEl || el === context.subtitleEl) return true;
  if (
    el.id.startsWith('bp_seal_txt_') ||
    el.id.startsWith('cover_outline_item_') ||
    el.id.startsWith('bp_editorial_') ||
    el.id.startsWith('bp_timeline_') ||
    el.id.endsWith('_summary_title') ||
    el.id.endsWith('_summary_body') ||
    el.id.endsWith('_map_title') ||
    el.id.endsWith('_route_title') ||
    el.id.includes('_route_lbl_') ||
    el.id.endsWith('_synth_title') ||
    el.id.endsWith('_synth_desc')
  ) {
    return true;
  }

  const buckets = collectAuthoritativeSpecBuckets(spec);
  if (buckets.prose.length === 0 && buckets.tags.length === 0) return true;

  // CRITICAL P0 #5 FIX: Distinguish pure reference-image reconstruction (`spec.items` & `subtitle` & `takeaway`
  // are empty; `spec.title` was only inferred from the top OCR headline) from outline-driven PPT generation!
  // In pure reference reconstruction, `nonTitleProse` is ALWAYS empty, so once `titleAlreadyComplete` is true,
  // `effectiveProseNorm` became `[]` and falsely blocked ALL non-title reference text & OCR typo repairs!
  const isPureReferenceRecon =
    (!spec.items || spec.items.length === 0) &&
    !spec.subtitle?.trim() &&
    !spec.takeaway?.trim() &&
    !spec.kicker?.trim();
  if (isPureReferenceRecon) {
    const existingCopy = getElementPlainText(el).trim();
    if (existingCopy) {
      return isBoundedReferenceTypoRepair(existingCopy, cleaned);
    }
    return normalizeTextForMatch(cleaned).length <= 28;
  }

  const normRaw = normalizeTextForMatch(cleaned);
  if (!normRaw) return false;

  // Preserve the slide's own top-left editorial kicker (e.g. "「古城格局与现代通达」") matching spec.kicker
  const normSpecKicker = normalizeTextForMatch(spec.kicker || '');
  if (
    normSpecKicker.length >= 2 &&
    (normRaw === normSpecKicker ||
      (normRaw.length >= 3 && (normRaw.includes(normSpecKicker) || normSpecKicker.includes(normRaw))))
  ) {
    return true;
  }

  const proseNorm = buckets.prose.map((s) => normalizeTextForMatch(s)).filter(Boolean);
  const nonTitleProseNorm = buckets.nonTitleProse.map((s) => normalizeTextForMatch(s)).filter(Boolean);
  const shortAtomicNorm = buckets.shortAtomic.map((s) => normalizeTextForMatch(s)).filter(Boolean);
  const tagNorm = buckets.tags.map((s) => normalizeTextForMatch(s)).filter(Boolean);
  const normSpecTitle = normalizeTextForMatch(spec.title || '');

  // 1) Keep genuine matching page counters inside full-width edge bands when masterChrome is suppressed;
  //    drop bogus page counters / index range artifacts ("02 / 04", "02 - 04", "01..03", "2 of 4", "Page 2", "第2页") unless verbatim in prose
  const bandPageMatch = cleaned.match(/^(0?\d{1,2})\s*\/\s*(0?\d{1,2})$/);
  if (
    bandPageMatch &&
    context.preserveBandPageNumbers &&
    (el.y <= 64 || el.y + el.h >= 656) &&
    Number(bandPageMatch[1]) === (context.slideIndex ?? 0) + 1 &&
    (!context.totalSlides || Number(bandPageMatch[2]) === context.totalSlides)
  ) {
    return true;
  }
  if (
    (/^(?:0?\d{1,2})\s*(?:[\/\-–—|~～…]|\.{2,3})\s*(?:0?\d{1,2})$/.test(cleaned) ||
      /^(?:page|slide|p\.?)\s*0?\d{1,2}(?:\s*(?:[\/\-–—|]|of)\s*0?\d{1,2})?$/i.test(cleaned) ||
      /^0?\d{1,2}\s+of\s+0?\d{1,2}$/i.test(cleaned) ||
      /^第\s*0?\d{1,2}(?:\s*[\/\-–—]\s*0?\d{1,2})?\s*页$/.test(cleaned)) &&
    !proseNorm.some((nf) => nf === normRaw || (normRaw.length >= 3 && nf.includes(normRaw)))
  ) {
    return false;
  }

  // 2) Drop duplicate brand watermark text on canvas when not in spec (masterTemplate owns chrome brand!)
  const normBrand = normalizeTextForMatch(context.ds?.brandName || '');
  if (
    normBrand.length >= 4 &&
    (normRaw === normBrand || normBrand.includes(normRaw) || normRaw.includes(normBrand)) &&
    normRaw.length >= 4 &&
    !proseNorm.some((nf) => nf.includes(normRaw))
  ) {
    return false;
  }

  // 3) Valid standalone sequential item index markers ("01".."09", "1.", "STEP 01")
  //    Strictly bounded to spec.items.length (NOT slideIndex!) and rejected inside chrome margins on content slides
  //    so blueprint footer page numbers like "02" at y=660 NEVER survive as stray body elements!
  const idxMatch = cleaned.match(/^(?:(?:step|part|no\.?)\s*)?0?([1-9])\.?$/i);
  if (idxMatch) {
    const n = Number(idxMatch[1]);
    const inContentChromeMargin = Boolean(context.isContentSlide && (el.y <= 82 || el.y >= 642));
    const maxItemIdx = spec.items?.length || 0;
    if (!inContentChromeMargin && maxItemIdx > 0 && n >= 1 && n <= maxItemIdx) return true;
    return proseNorm.some((nf) => nf === normRaw) || (!inContentChromeMargin && tagNorm.includes(normRaw));
  }

  // Helper: check exact standalone verbatim token match (preserves "C++", "C#", "A+", "日本語", "한국어", "Café", etc.)
  const matchesStandaloneRawToken = (needle: string, fields: string[]): boolean => {
    const lcNeedle = needle.trim().toLowerCase();
    if (!lcNeedle) return false;
    const escaped = lcNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const boundaryRe = new RegExp(`(?:^|[\\s,，。、;；:：()（）\\[\\]【】/|｜·•—–\\-])${escaped}(?:$|[\\s,，。、;；:：()（）\\[\\]【】/|｜·•—–\\-])`, 'i');
    return fields.some((f) => {
      const lcf = f.trim().toLowerCase();
      return lcf === lcNeedle || boundaryRe.test(lcf);
    });
  };

  // 4) Single-character stray OCR noise (preserve verbatim tech symbols like "C++" / "C#" before rejecting len<=1!)
  if (normRaw.length <= 1) {
    if (cleaned.length >= 2 && matchesStandaloneRawToken(cleaned, buckets.prose)) return true;
    return proseNorm.includes(normRaw) || tagNorm.includes(normRaw);
  }

  // Helper: check if a normalized text matches any SINGLE non-title authoritative field cleanly
  const matchesNonTitleField = (candNorm: string, candRaw: string): boolean => {
    const isPureLatinCand = !/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(candRaw);
    for (let i = 0; i < nonTitleProseNorm.length; i++) {
      const nf = nonTitleProseNorm[i];
      if (nf === candNorm) return true;
      if (nf.length >= 4 && candNorm.includes(nf) && nf.length >= candNorm.length * 0.85) return true;
      if (
        nf.includes(candNorm) &&
        (candNorm.length >= 6 ||
          (candNorm.length >= 4 && (nf.startsWith(candNorm) || nf.endsWith(candNorm))) ||
          (nf.length <= 12 && (nf.startsWith(candNorm) || nf.endsWith(candNorm))))
      ) {
        return true;
      }
      if (
        isPureLatinCand &&
        candNorm.length >= 4 &&
        Math.abs(candNorm.length - nf.length) <= Math.max(2, Math.round(nf.length * 0.2)) &&
        isPureLatinTokenListGrounded(candRaw, [buckets.nonTitleProse[i]])
      ) {
        return true;
      }
    }
    return false;
  };

  // 5) Duplicate / partial / junk-prefixed echo of an already-rendered main title
  //    (e.g. "镇馆重", "考古分期镇馆", "古蜀文明 | 考古分期、镇馆重器与新馆格局", or small duplicate header title!)
  //    While STILL preserving genuine split 2-line display titles (e.g. line 2 "战略升级" when titleEl only holds line 1)!
  let titleAlreadyComplete = false;
  if (context.titleEl && el !== context.titleEl && normSpecTitle.length >= 6) {
    const normTitleEl = normalizeTextForMatch(getElementPlainText(context.titleEl));
    titleAlreadyComplete =
      normTitleEl === normSpecTitle ||
      normTitleEl.includes(normSpecTitle) ||
      (normTitleEl.length >= normSpecTitle.length * 0.8 &&
        scoreStringCharOverlap(normSpecTitle, normTitleEl) >= 0.85);
    const isTitleEcho =
      normRaw === normSpecTitle ||
      normRaw.includes(normSpecTitle) ||
      (normRaw.length >= 2 && normSpecTitle.includes(normRaw)) ||
      (titleAlreadyComplete &&
        normRaw.length >= 4 &&
        longestCommonSubstringLen(normRaw, normSpecTitle) >= 3 &&
        scoreShortTextAgainstField(normRaw, normSpecTitle) >= 0.55);
    if (isTitleEcho && !matchesNonTitleField(normRaw, cleaned)) {
      const titleFs = context.titleEl.fontSizePx ?? 32;
      const elFs = el.fontSizePx ?? 16;
      const isGenuineSplitHalf =
        !titleAlreadyComplete &&
        normSpecTitle.includes(normRaw) &&
        !normTitleEl.includes(normRaw) &&
        elFs >= Math.max(18, titleFs * 0.4) &&
        Math.abs(el.y - context.titleEl.y) <= Math.max(160, titleFs * 3.2);
      if (!isGenuineSplitHalf) {
        return false;
      }
      return true;
    }
  }

  // When titleEl already renders the full main title, ground remaining text elements against non-title fields
  // so no fuzzy/truncated duplicate echo of the title can sneak through containment or bigram matching!
  const effectiveProseRaw = titleAlreadyComplete ? buckets.nonTitleProse : buckets.prose;
  const effectiveProseNorm = titleAlreadyComplete ? nonTitleProseNorm : proseNorm;

  // 6) Exact match against any effective prose or standalone tag field (including verbatim tokens like "C++", "日本語", "한국어")
  if (
    effectiveProseNorm.includes(normRaw) ||
    tagNorm.includes(normRaw) ||
    (cleaned.length >= 2 && matchesStandaloneRawToken(cleaned, effectiveProseRaw))
  ) {
    return true;
  }

  // 6.5) Strip leading numeric/step tag so hallucinated text prefixed with a valid tag
  //      (e.g. "01 额外编造标签", "04 金面具展品说明") CANNOT ride the tag to bypass grounding!
  const { stripped, hadLeadingTag } = stripLeadingNumericTagForGrounding(cleaned);
  const evalStr = hadLeadingTag ? stripped : cleaned;
  const normEval = normalizeTextForMatch(evalStr);
  if (!normEval) return false;
  if (
    effectiveProseNorm.includes(normEval) ||
    shortAtomicNorm.includes(normEval) ||
    (evalStr.length >= 2 && matchesStandaloneRawToken(evalStr, effectiveProseRaw))
  ) {
    return true;
  }

  // 6.7) Direct containment against effective prose fields ONLY (never allow 30-45% ungrounded hitchhiker text!)
  for (const nf of effectiveProseNorm) {
    if (nf === normEval || nf === normRaw) return true;
    if ((nf.length >= 4 || shortAtomicNorm.includes(nf)) && normEval.includes(nf)) {
      // Allow either tiny 1-char OCR noise (<=15% extra) OR extra text that is ITSELF grounded in another spec field!
      if (nf.length >= normEval.length * 0.85) return true;
      const residual = normEval.replace(nf, '');
      if (
        residual.length >= 1 &&
        (effectiveProseNorm.some((other) => other === residual || (residual.length >= 3 && other.includes(residual))) ||
          shortAtomicNorm.includes(residual) ||
          tagNorm.includes(residual))
      ) {
        return true;
      }
    }
    // Candidate is a genuine slice/wrap of a prose field (full >=6-char clause, or head/tail wrap, NOT random 4-char mid-sentence snippet!)
    if (
      nf.includes(normEval) &&
      (normEval.length >= 6 ||
        (normEval.length >= 4 && (nf.startsWith(normEval) || nf.endsWith(normEval))) ||
        (nf.length <= 12 && (nf.startsWith(normEval) || nf.endsWith(normEval))))
    ) {
      return true;
    }
  }

  // 6.8) Elaborated outline-item copy: if a blueprint text block leads with an authoritative item.title
  //      (>= 3 CJK chars or >= 4 Latin chars) AND shares a strong clause/overlap with that item's description
  //      (e.g. storyboard naturally expanded a 20-char outline bullet into a 38-char closing sentence while
  //      keeping the exact heading "02 精神内核" + core phrase "传递永不熄灭的热情"), ground it cleanly!
  if (spec.items && spec.items.length > 0 && normEval.length >= 6) {
    for (const it of spec.items) {
      const nt = normalizeTextForMatch(it.title || '');
      const nd = normalizeTextForMatch(it.description || '');
      const ntCjk = (nt.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
      if (!nt || (ntCjk < 3 && nt.length < 4)) continue;
      if (normEval.startsWith(nt) || (normEval.indexOf(nt) >= 0 && normEval.indexOf(nt) <= 4)) {
        if (!nd) return true;
        const tail = normEval.slice(normEval.indexOf(nt) + nt.length);
        if (tail.length === 0) return true;
        const lcsDesc = longestCommonSubstringLen(tail, nd);
        const ndSet = new Set(nd.split(''));
        let overlapHits = 0;
        for (const ch of tail) if (ndSet.has(ch)) overlapHits++;
        const descCov = overlapHits / Math.max(1, nd.length);
        if (lcsDesc >= 4 || descCov >= 0.45) {
          return true;
        }
      }
    }
  }

  // 7) Fuzzy / typo / multi-script grounding (strict single-field bigram/LCS & token matching — zero scattered-char noise!)
  const evalEaChars = evalStr.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || [];

  if (evalEaChars.length >= 6) {
    for (const rawNf of effectiveProseNorm) {
      // Strip leading item tag digits ("01四期演进" -> "四期演进") so a 2-char CJK hallucination prefix
      // ("虚假四期演进") CANNOT hijack the "01" length budget of tagTitle!
      const nf = rawNf.replace(/^0?\d{1,2}(?=[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])/, '');
      if (nf.length < normEval.length * 0.78) continue;
      if (normEval.includes(nf) && nf.length < normEval.length * 0.85) continue;
      const bigF = new Set<string>();
      for (let i = 0; i < nf.length - 1; i++) bigF.add(nf.slice(i, i + 2));
      let bigHits = 0;
      for (let i = 0; i < normEval.length - 1; i++) {
        if (bigF.has(normEval.slice(i, i + 2))) bigHits++;
      }
      const bigramRatio = bigHits / Math.max(1, normEval.length - 1);
      const lcs = longestCommonSubstringLen(normEval, nf);
      const setF = new Set(nf.split(''));
      let chHits = 0;
      for (const ch of normEval) if (setF.has(ch)) chHits++;
      const charRatio = chHits / Math.max(1, normEval.length);
      // When comparing a short 6-10 char snippet against a much longer prose field (>2x length, e.g. combined titleDesc),
      // use a local sliding-window edit distance so scattered distant chars ("品" in "珍品" 20 chars away)
      // NEVER let 2+ fabricated chars hitchhike on a 4-char item title ("国宝重器展品", "虚假四期演进")!
      if (nf.length > normEval.length * 2.0) {
        const winLen = normEval.length;
        const maxAllowedDist = Math.max(1, Math.floor(winLen * 0.18));
        let minWinDist = Infinity;
        for (let ws = 0; ws <= nf.length - winLen; ws++) {
          const d = levenshteinEditDist(normEval, nf.slice(ws, ws + winLen));
          if (d < minWinDist) {
            minWinDist = d;
            if (minWinDist <= maxAllowedDist) break;
          }
        }
        if (minWinDist <= maxAllowedDist) return true;
        continue;
      }
      if (bigramRatio >= 0.42) return true;
      if (lcs >= 3 && charRatio >= 0.5) return true;
      if (evalEaChars.length >= 10 && charRatio >= 0.48 && bigramRatio >= 0.25) return true;
    }
    return false;
  }

  if (evalEaChars.length >= 2) {
    // Allow 1-char OCR typos on 3+ char short atomic titles/kickers (e.g. "新馆辰" vs "新馆展"),
    // NEVER blanket 1-of-2 char collisions on 2-char words (which let "申请"/"核对"/"文明" slip past "申遗"/"核心"/"文化"!)
    for (const af of shortAtomicNorm) {
      if (af.length >= 3 && Math.abs(normEval.length - af.length) <= 1 && levenshteinEditDist(normEval, af) <= 1) {
        return true;
      }
    }
    // Short CJK/EA (2-5 chars) against prose fields: require contiguous bigram & LCS >= 2 (for len >= 3),
    // and against longer sentences (> max(len+2, 6)), ONLY allow head/tail wrapped lines (never mid-sentence 2-4 char snippets!)
    for (const nf of effectiveProseNorm) {
      if (nf.length > Math.max(normEval.length + 2, 6)) {
        const edgeAligned =
          nf.startsWith(normEval.slice(0, 2)) || nf.endsWith(normEval.slice(-2));
        if (!edgeAligned) continue;
      }
      const sc = scoreShortTextAgainstField(normEval, nf);
      const lcs = longestCommonSubstringLen(normEval, nf);
      if (sc >= 0.65 && (normEval.length < 3 || lcs >= 2)) {
        return true;
      }
    }
    return false;
  }

  // Mixed Latin + single East-Asian char (e.g. "2023年", "3倍" vs hallucinated "AI 展", "2023 版", "1500 假"):
  // NEVER drop the EA char by falling through to pure-Latin token matching!
  if (evalEaChars.length === 1) {
    return effectiveProseNorm.some((nf) => nf.includes(normEval)) || shortAtomicNorm.includes(normEval);
  }

  // Pure Latin / Digits / Metrics ("API", "12ms", "99.99%", "P99", "APl Gateway", "Cl0ud Platform" vs "VIP", "2023 PPT", "AI GENERATED")
  return isPureLatinTokenListGrounded(evalStr, effectiveProseRaw);
}

function parseHexRgbLocal(hex?: string): [number, number, number] | null {
  if (!hex) return null;
  const clean = hex.trim().replace(/^#/, '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((ch) => ch + ch)
          .join('')
      : clean.length === 6
        ? clean
        : null;
  if (!full || !/^[0-9a-f]{6}$/i.test(full)) return null;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function rgbToHexLocal(r: number, g: number, b: number): string {
  const ch = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  return `#${ch(r)}${ch(g)}${ch(b)}`.toUpperCase();
}

function hasOpaqueBackingFill(e: FreeformElement): boolean {
  if (e.kind !== 'shape' || e.fill?.type === 'none') return false;
  if ((e.opacity ?? 1) < 0.72) return false;
  if (typeof e.fillAlpha === 'number' && e.fillAlpha < 0.72) return false;
  if (e.fill?.type === 'solid' && typeof e.fill.alpha === 'number' && e.fill.alpha < 0.72) {
    return false;
  }
  const stops =
    e.gradientStops && e.gradientStops.length >= 2
      ? e.gradientStops
      : e.fill?.type === 'linear' || e.fill?.type === 'radial'
        ? e.fill.stops
        : undefined;
  if (stops && stops.length >= 2) {
    return stops.every((st) => (st.alpha ?? 1) >= 0.72);
  }
  return Boolean(
    e.fillHex || (e.fill?.type === 'solid' && e.fill.colorHex) || e.gradientFrom,
  );
}

/**
 * Opaque inner boards (`bp_frame_inner_canvas`, `bp_offline_inner_board`) and opaque solid/gradient
 * cards (alpha >= 0.72) are true backing surfaces — NEVER translucent scrims, even when large or at zIndex <= 1.
 */
function isOpaqueInnerBoardOrSolidCard(e: FreeformElement): boolean {
  if (!hasOpaqueBackingFill(e)) return false;
  if (e.id.startsWith('bp_frame_inner_canvas') || e.id.startsWith('bp_offline_inner_board')) {
    return true;
  }
  if (
    e.id.startsWith('scrim_') ||
    e.id.startsWith('bg_ambient') ||
    e.id.startsWith('bg_dark') ||
    e.id.startsWith('bg_scrim') ||
    e.id.startsWith('bg_overlay') ||
    e.id.startsWith('bp_frame_') ||
    e.id.startsWith('bp_plaque_rim_') ||
    e.id.startsWith('bp_plaque_outer_rim_')
  ) {
    return false;
  }
  return true;
}

function isEffectiveScrimShape(e: FreeformElement): boolean {
  return isScrimShape(e) && !isOpaqueInnerBoardOrSolidCard(e);
}

function interpolateShapeBackingHexByY(c: FreeformElement, atY: number): string | undefined {
  const stops =
    c.gradientStops && c.gradientStops.length >= 2
      ? c.gradientStops
      : c.fill?.type === 'linear' || c.fill?.type === 'radial'
        ? c.fill.stops
        : c.gradientFrom && c.gradientTo
          ? [
              { pos: 0, colorHex: c.gradientFrom, alpha: 1 },
              { pos: 100, colorHex: c.gradientTo, alpha: 1 },
            ]
          : undefined;
  if (stops && stops.length >= 2) {
    const maxPos = Math.max(...stops.map((st) => st.pos ?? 0));
    const posScale = maxPos <= 1.01 ? 1 : 100;
    const sorted = stops
      .map((st) => ({
        t: clamp((st.pos ?? 0) / posScale, 0, 1),
        rgb: parseHexRgbLocal(st.colorHex),
        hex: st.colorHex,
      }))
      .filter((st): st is { t: number; rgb: [number, number, number]; hex: string } =>
        Boolean(st.rgb),
      )
      .sort((a, b) => a.t - b.t);
    if (sorted.length >= 2) {
      const rawFrac = clamp((atY - c.y) / Math.max(1, c.h), 0, 1);
      const gradAngle =
        c.gradientAngle ?? (c.fill?.type === 'linear' ? c.fill.angleDeg : undefined);
      const frac = gradAngle === 0 ? 1 - rawFrac : rawFrac;
      if (frac <= sorted[0].t) return sorted[0].hex;
      if (frac >= sorted[sorted.length - 1].t) return sorted[sorted.length - 1].hex;
      for (let i = 0; i < sorted.length - 1; i++) {
        const lo = sorted[i];
        const hi = sorted[i + 1];
        if (frac >= lo.t && frac <= hi.t) {
          const span = hi.t - lo.t;
          const u = span > 1e-6 ? (frac - lo.t) / span : 0;
          return rgbToHexLocal(
            lo.rgb[0] + (hi.rgb[0] - lo.rgb[0]) * u,
            lo.rgb[1] + (hi.rgb[1] - lo.rgb[1]) * u,
            lo.rgb[2] + (hi.rgb[2] - lo.rgb[2]) * u,
          );
        }
      }
    } else if (sorted.length === 1) {
      return sorted[0].hex;
    }
  }
  return (
    c.fillHex ||
    (c.fill?.type === 'solid' ? c.fill.colorHex : undefined) ||
    stops?.[0]?.colorHex ||
    c.gradientFrom
  );
}

export type StructuralSlideHealthMetrics = SlideHealthMetrics & {
  photoBuriedByShape: number;
  duplicateHeroKpis: number;
  textOnTableOrChartOverlaps: number;
  photoBuriedOrBuryingTable: number;
};

/**
 * Deterministic structural health scorer shared by the High-Confidence Fast-Track and
 * Visual Doctor Dual-Track Acceptance Gate. Quantifies objective slide defects independently
 * of swapped-photo pixel SSIM so valid structural/copy repairs are never falsely rolled back.
 */
export function computeSlideStructuralHealth(
  elements: FreeformElement[],
  spec: SlideSpec,
  opts?: {
    remainingOverflows?: number;
    language?: 'zh-CN' | 'en-US';
    canvasBgHex?: string;
    hasFullCanvasBgImage?: boolean;
  },
): StructuralSlideHealthMetrics {
  const remainingOverflows = Math.max(0, opts?.remainingOverflows ?? 0);
  const textEls = elements.filter((e) => e.kind === 'text' && getElementPlainText(e).length > 0);
  const hasPairedFeatherScrim = (im: FreeformElement): boolean => {
    const featherPrefix = `scrim_feather_${im.id}_`;
    const legacyFeatherPrefix =
      im.id === 'bp_located_web_photo' ? 'scrim_feather_located_photo_' : '';
    return elements.some(
      (s) =>
        s.kind === 'shape' &&
        (s.id.startsWith(featherPrefix) ||
          (legacyFeatherPrefix !== '' && s.id.startsWith(legacyFeatherPrefix))),
    );
  };
  const isPhysicallyInsetFramedPhoto = (im: FreeformElement): boolean =>
    im.x > 24 && im.x + im.w < 1256 && im.y > 24 && im.y + im.h < 696;
  const isEdgeBleedHeroPhoto = (im: FreeformElement): boolean => {
    // An inset framed photo well inside the canvas margin MUST NEVER be exempted as edge-bleed,
    // even if a fast VLM erroneously tagged it with `bleedMode: 'full-right'` or `layoutRole: 'split-panel'`!
    if (isPhysicallyInsetFramedPhoto(im)) return false;
    const touchesLeft = im.x <= 16;
    const touchesRight = im.x + im.w >= 1264;
    const touchesTop = im.y <= 16;
    const touchesBottom = im.y + im.h >= 704;
    const edgeTouches =
      (touchesLeft ? 1 : 0) +
      (touchesRight ? 1 : 0) +
      (touchesTop ? 1 : 0) +
      (touchesBottom ? 1 : 0);
    if (edgeTouches >= 2 && im.w >= 200 && im.h >= 160) return true;
    if (im.bleedMode && im.bleedMode !== 'none') {
      if (im.bleedMode === 'full-left') return touchesLeft && im.h >= 720 * 0.8;
      if (im.bleedMode === 'full-right') return touchesRight && im.h >= 720 * 0.8;
      if (im.bleedMode === 'full-top') return touchesTop && im.w >= 1280 * 0.8;
      if (im.bleedMode === 'full-bottom') return touchesBottom && im.w >= 1280 * 0.8;
      if (im.bleedMode === 'full-canvas') {
        return im.w >= 1280 * 0.8 && im.h >= 720 * 0.8 && edgeTouches >= 2;
      }
    }
    return false;
  };
  const isPhysicallyVerifiedEdgeBleedPhoto = (im: FreeformElement): boolean => {
    if (isPhysicallyInsetFramedPhoto(im)) return false;
    if (isEdgeBleedHeroPhoto(im)) return true;
    if (!isEdgeSplitOrFullBleedPhoto(im, elements)) return false;
    const touchesLeft = im.x <= 16;
    const touchesRight = im.x + im.w >= 1264;
    const touchesTop = im.y <= 16;
    const touchesBottom = im.y + im.h >= 704;
    return (
      ((touchesLeft || touchesRight) && im.h >= 720 * 0.8) ||
      ((touchesTop || touchesBottom) && im.w >= 1280 * 0.8)
    );
  };
  const allPhotos = elements.filter(
    (e) => e.kind === 'image' && !e.transparentAsset && e.w >= 120 && e.h >= 90,
  );
  const scrims = elements.filter(isEffectiveScrimShape);
  const cardShapes = elements.filter(
    (e) =>
      e.kind === 'shape' &&
      !isEffectiveScrimShape(e) &&
      e.w >= 120 &&
      e.h >= 72 &&
      (e.opacity ?? 1) >= 0.35,
  );
  const opaqueBackingCardsForPhoto = elements.filter(
    (e) =>
      e.kind === 'shape' &&
      !isEffectiveScrimShape(e) &&
      e.w >= 28 &&
      e.h >= 24 &&
      hasOpaqueBackingFill(e),
  );

  // Compute the high-opacity readable core bounds of a scrim:
  // For directional `scrim_feather_*` (or linear fades ending <= 0.15 alpha), ONLY the first 78% from
  // the solid canvas-matching edge counts as readable shielding (NEVER the fading transparent tail!).
  const getScrimReadableCoreBounds = (sc: FreeformElement) => {
    const stops = sc.fill?.type === 'linear' ? sc.fill.stops : sc.gradientStops;
    const fadesToClear = Boolean(
      stops && stops.length >= 2 && (stops[stops.length - 1].alpha ?? 1) <= 0.15,
    );
    const isDirectionalFade = sc.id.startsWith('scrim_feather_') || fadesToClear;
    let effX1 = sc.x;
    let effX2 = sc.x + sc.w;
    let effY1 = sc.y;
    let effY2 = sc.y + sc.h;
    if (isDirectionalFade) {
      const ang = sc.fill?.type === 'linear' ? sc.fill.angleDeg : sc.gradientAngle;
      if (/_left$/i.test(sc.id) || ang === 90) {
        effX2 = sc.x + sc.w * 0.78;
      } else if (/_right$/i.test(sc.id) || ang === 270) {
        effX1 = sc.x + sc.w * 0.22;
      } else if (/_top$/i.test(sc.id) || ang === 180) {
        effY2 = sc.y + sc.h * 0.78;
      } else if (/_bottom$/i.test(sc.id) || ang === 0) {
        effY1 = sc.y + sc.h * 0.22;
      }
    }
    return { effX1, effX2, effY1, effY2 };
  };

  const quickLuma = (hex?: string): number => {
    const rgb = parseHexRgbLocal(hex);
    if (!rgb) return -1;
    return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
  };
  const canvasLumaForPhotoCheck = quickLuma(opts?.canvasBgHex || spec.freeform?.backgroundColor);

  // 1) Rescue / unshielded text colliding destructively with ANY opaque photo (framed OR edge-bleed,
  //    feathered OR un-feathered), catching full-overlap unshielded headlines/subtitles & tail-bleed past 78% core
  let textOnPhotoCollisions = 0;
  const checkPhotos: Array<{ im: FreeformElement; isEdgeBleed: boolean; hasFeather: boolean }> =
    allPhotos.map((im) => ({
      im,
      isEdgeBleed: isPhysicallyVerifiedEdgeBleedPhoto(im),
      hasFeather: hasPairedFeatherScrim(im),
    }));
  const computeUncoveredSpan1d = (
    lo: number,
    hi: number,
    intervals: Array<[number, number]>,
  ): number => {
    const total = Math.max(0, hi - lo);
    if (total <= 0 || intervals.length === 0) return total;
    const clipped = intervals
      .map(([a, b]): [number, number] => [Math.max(lo, a), Math.min(hi, b)])
      .filter(([a, b]) => b > a)
      .sort((a, b) => a[0] - b[0]);
    if (clipped.length === 0) return total;
    let covered = 0;
    let curA = clipped[0][0];
    let curB = clipped[0][1];
    for (let i = 1; i < clipped.length; i++) {
      if (clipped[i][0] <= curB) {
        curB = Math.max(curB, clipped[i][1]);
      } else {
        covered += curB - curA;
        curA = clipped[i][0];
        curB = clipped[i][1];
      }
    }
    covered += curB - curA;
    return Math.max(0, total - covered);
  };
  for (const t of textEls) {
    if (t.hidden || (t.opacity ?? 1) < 0.35) continue;
    const isRescue = t.id.startsWith('bp_rescue_');
    const tFs = t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
    const tHex = t.colorHex || t.paragraphs?.[0]?.runs?.find((r) => r.colorHex)?.colorHex;
    const tLum = quickLuma(tHex);
    for (const { im, isEdgeBleed, hasFeather } of checkPhotos) {
      if (!rectsOverlap(t, im)) continue;
      if (isEdgeBleed) {
        // On edge-bleed photos, only flag text whose ink polarity matches the slide canvas
        // (dark ink on light canvas / light ink on dark canvas) — never white text intentionally on dark sky!
        if (canvasLumaForPhotoCheck >= 0 && tLum >= 0) {
          const isLightBg = canvasLumaForPhotoCheck >= 160;
          const isDarkBg = canvasLumaForPhotoCheck <= 105;
          if (isLightBg && tLum > 130) continue;
          if (isDarkBg && tLum < 145) continue;
        }
      }
      const ovX1 = Math.max(t.x, im.x);
      const ovY1 = Math.max(t.y, im.y);
      const ovX2 = Math.min(t.x + t.w, im.x + im.w);
      const ovY2 = Math.min(t.y + t.h, im.y + im.h);
      const ix = Math.max(0, ovX2 - ovX1);
      const iy = Math.max(0, ovY2 - ovY1);
      if (ix <= 0 || iy <= 0) continue;
      const ovArea = Math.max(1, ix * iy);
      const tArea = Math.max(1, t.w * t.h);
      const frac = (ix * iy) / tArea;
      let hasScrim = false;
      let headlineCoveredByScrim = false;
      const coveredXIntervals: Array<[number, number]> = [];
      for (const sc of scrims) {
        if ((sc.zIndex ?? 0) <= (im.zIndex ?? 0) || (sc.zIndex ?? 0) >= (t.zIndex ?? 10)) {
          continue;
        }
        const { effX1, effX2, effY1, effY2 } = getScrimReadableCoreBounds(sc);
        const sx = Math.max(0, Math.min(ovX2, effX2) - Math.max(ovX1, effX1));
        const sy = Math.max(0, Math.min(ovY2, effY2) - Math.max(ovY1, effY1));
        const coreCov = (sx * sy) / ovArea;
        if (coreCov >= 0.85) hasScrim = true;
        if (sy >= iy * 0.7 && sx > 0) {
          coveredXIntervals.push([Math.max(ovX1, effX1), Math.min(ovX2, effX2)]);
        }
        if (isEdgeBleed && hasFeather && tFs >= 48 && coreCov >= 0.55) {
          const fsx = Math.max(0, Math.min(ovX2, sc.x + sc.w) - Math.max(ovX1, sc.x));
          const fsy = Math.max(0, Math.min(ovY2, sc.y + sc.h) - Math.max(ovY1, sc.y));
          if ((fsx * fsy) / ovArea >= 0.75) headlineCoveredByScrim = true;
        }
      }
      let hasOpaqueBackingAbovePhoto = false;
      for (const c of opaqueBackingCardsForPhoto) {
        if ((c.zIndex ?? 0) <= (im.zIndex ?? 0) || (c.zIndex ?? 0) >= (t.zIndex ?? 10)) {
          continue;
        }
        const sx = Math.max(0, Math.min(ovX2, c.x + c.w) - Math.max(ovX1, c.x));
        const sy = Math.max(0, Math.min(ovY2, c.y + c.h) - Math.max(ovY1, c.y));
        if ((sx * sy) / ovArea >= 0.85) hasOpaqueBackingAbovePhoto = true;
        if (sy >= iy * 0.7 && sx > 0) {
          coveredXIntervals.push([Math.max(ovX1, c.x), Math.min(ovX2, c.x + c.w)]);
        }
      }
      const coveredByScrim = hasScrim || headlineCoveredByScrim;
      const shielded = coveredByScrim || hasOpaqueBackingAbovePhoto;
      const unshieldedOverlapPx = computeUncoveredSpan1d(ovX1, ovX2, coveredXIntervals);
      const isTailBleed = frac >= 0.14 && unshieldedOverlapPx >= 48 && iy >= 12;
      if (isRescue ? frac >= 0.08 : !shielded && (frac >= 0.25 || isTailBleed)) {
        textOnPhotoCollisions++;
        break;
      }
    }
  }

  // 1b) Hero/foreground photo buried underneath an opaque non-scrim shape (`zIndex > im.zIndex`, cover >= 15%)
  //     UNLESS the shape is a small text-bearing card/pill overlay (`area < 0.35 * photoArea` AND contains
  //     non-chrome text overlapping the photo). Catches z-elevation bugs like `c_bg_blue` burying a hero photo!
  let photoBuriedByShape = 0;
  {
    const opaqueNonScrimShapes = elements.filter(
      (e) =>
        e.kind === 'shape' &&
        !isEffectiveScrimShape(e) &&
        !e.id.startsWith('bp_frame_') &&
        !e.id.startsWith('bp_offline_') &&
        e.w >= 28 &&
        e.h >= 24 &&
        hasOpaqueBackingFill(e),
    );
    for (const im of allPhotos) {
      if (im.svgMarkup || im.w < 140 || im.h < 120) continue;
      const photoArea = Math.max(1, im.w * im.h);
      const imZ = im.zIndex ?? 0;
      const isBuried = opaqueNonScrimShapes.some((sh) => {
        if ((sh.zIndex ?? 0) <= imZ) return false;
        const ix = Math.max(0, Math.min(sh.x + sh.w, im.x + im.w) - Math.max(sh.x, im.x));
        const iy = Math.max(0, Math.min(sh.y + sh.h, im.y + im.h) - Math.max(sh.y, im.y));
        const coverFrac = (ix * iy) / photoArea;
        if (coverFrac < 0.15) return false;
        const shArea = sh.w * sh.h;
        if (shArea < 0.35 * photoArea) {
          const hasNonChromeTextOverPhoto = textEls.some((t) => {
            if (
              t.y <= 72 ||
              t.y >= 648 ||
              t.layoutRole === 'chrome-header' ||
              t.layoutRole === 'chrome-footer'
            ) {
              return false;
            }
            const tCx = t.x + t.w * 0.5;
            const tCy = t.y + t.h * 0.5;
            const belongsToShape =
              (Boolean(sh.groupId) && t.groupId === sh.groupId) ||
              (tCx >= sh.x - 4 && tCx <= sh.x + sh.w + 4 && tCy >= sh.y - 4 && tCy <= sh.y + sh.h + 4);
            return belongsToShape && rectsOverlap(t, im);
          });
          if (hasNonChromeTextOverPhoto) return false;
        }
        return true;
      });
      if (isBuried) {
        photoBuriedByShape++;
      }
    }
  }

  // 2) Missing authoritative outline items (titles + enforced body descriptions on content slides)
  const cov = auditAuthoritativeItemsCoverage(elements, spec);
  const missingOutlineItems = cov.missingTitles.length + cov.enforcedMissingDescriptions;

  // 3) Duplicate item headings & duplicate numeric item indices (e.g. two "三国文化" headings OR two "03" badges!)
  let duplicateItemTitles = 0;
  const exemptedItemPillIds = new Set<string>();
  if (spec.items && spec.items.length >= 2) {
    const compactPillBadges = elements.filter(
      (e) =>
        e.kind === 'shape' &&
        !isEffectiveScrimShape(e) &&
        e.w >= 24 &&
        e.w <= 220 &&
        e.h >= 16 &&
        e.h <= 46 &&
        (hasOpaqueBackingFill(e) || (e.borderWidthPx ?? 0) > 0),
    );
    const getEffectiveFontSize = (el: FreeformElement): number =>
      el.fontSizePx ?? el.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
    const isInsideCompactPill = (t: FreeformElement): boolean => {
      const cx = t.x + t.w * 0.5;
      const cy = t.y + t.h * 0.5;
      return compactPillBadges.some(
        (sh) =>
          (sh.zIndex ?? 0) < (t.zIndex ?? 10) &&
          cx >= sh.x - 4 &&
          cx <= sh.x + sh.w + 4 &&
          cy >= sh.y - 4 &&
          cy <= sh.y + sh.h + 4,
      );
    };

    for (const item of spec.items) {
      const normTitle = normalizeTextForMatch(item.title || '');
      if (normTitle.length < 2) continue;
      const matchedEls: FreeformElement[] = [];
      for (const t of textEls) {
        const plain = getElementPlainText(t);
        if (plain.length > 26) continue;
        const stripped = stripLeadingNumericTagForGrounding(plain).stripped;
        const nt = normalizeTextForMatch(stripped);
        const normPlain = normalizeTextForMatch(plain);
        if (nt && (nt === normTitle || normPlain === normTitle)) {
          matchedEls.push(t);
        }
      }
      // Exempt a small decorative pill/badge label (fs <= 22 inside compact pill w <= 220, h <= 46)
      // paired 1-to-1 with its own larger item heading (fs >= 28, same column within <= 120px V & <= 200px H).
      const localExempted = new Set<string>();
      for (const heading of matchedEls) {
        if (getEffectiveFontSize(heading) < 28) continue;
        const hCx = heading.x + heading.w * 0.5;
        const hCy = heading.y + heading.h * 0.5;
        let bestPill: FreeformElement | null = null;
        let bestDist = Infinity;
        for (const cand of matchedEls) {
          if (cand === heading || localExempted.has(cand.id)) continue;
          if (getEffectiveFontSize(cand) > 22 || !isInsideCompactPill(cand)) continue;
          const cCx = cand.x + cand.w * 0.5;
          const cCy = cand.y + cand.h * 0.5;
          const dy = Math.abs(cCy - hCy);
          const dx = Math.abs(cCx - hCx);
          if (dy <= 120 && dx <= 200) {
            const dist = Math.hypot(dx, dy);
            if (dist < bestDist) {
              bestDist = dist;
              bestPill = cand;
            }
          }
        }
        if (bestPill) {
          localExempted.add(bestPill.id);
          exemptedItemPillIds.add(bestPill.id);
        }
      }
      const count = matchedEls.length - localExempted.size;
      if (count > 1) {
        duplicateItemTitles += count - 1;
      }
    }

    // Also flag duplicate standalone numeric item indices (e.g. two "03" index badges on a <=6-item slide)
    if (spec.items.length <= 6) {
      const specValCounts = new Map<number, number>();
      for (const item of spec.items) {
        for (const raw of [item.value, item.title]) {
          const m = (raw || '').trim().match(/^0?([1-9])$/);
          if (m) {
            const n = parseInt(m[1], 10);
            specValCounts.set(n, (specValCounts.get(n) || 0) + 1);
          }
        }
      }
      const maxTrackedIdx = Math.max(spec.items.length, 4);
      const indexBadges = new Map<number, { count: number; hasZeroPadded: boolean }>();
      for (const t of textEls) {
        if (t.verticalText || t.y <= 88 || t.y + t.h >= 680) continue;
        if ((t.fontSizePx ?? 16) < 18) continue;
        const trimmed = getElementPlainText(t).trim();
        const m = trimmed.match(/^(0?)([1-9])$/);
        if (!m) continue;
        const num = parseInt(m[2], 10);
        if (num < 1 || num > maxTrackedIdx) continue;
        if ((specValCounts.get(num) || 0) >= 2) continue;
        const prev = indexBadges.get(num) || { count: 0, hasZeroPadded: false };
        prev.count++;
        if (m[1] === '0') prev.hasZeroPadded = true;
        indexBadges.set(num, prev);
      }
      const hasSequentialIndices = indexBadges.size >= 2;
      for (const entry of indexBadges.values()) {
        if (entry.count > 1 && (entry.hasZeroPadded || hasSequentialIndices)) {
          duplicateItemTitles += entry.count - 1;
        }
      }
    }
  }

  // 3b) Duplicate non-trivial copy blocks (length >= 12 unconditionally, AND length >= 6 for exact duplicate
  //     body descriptions inside cards/content blocks, catching e.g. 6-char "日常主动助人" on a phantom 5th card!)
  let duplicateCopyBlocks = 0;
  {
    const specShortFreq = new Map<string, number>();
    const specItemDescNorms: string[] = [];
    for (const it of spec.items || []) {
      for (const raw of [it.title, it.description, it.tag, it.value]) {
        const ns = normalizeTextForMatch(raw || '');
        if (ns.length >= 4) specShortFreq.set(ns, (specShortFreq.get(ns) || 0) + 1);
      }
      const nd = normalizeTextForMatch(it.description || '');
      if (nd.length >= 6) specItemDescNorms.push(nd);
    }
    const isInsideCardOrContainer = (t: FreeformElement): boolean => {
      if (t.groupId?.startsWith('vlm_grp_')) return true;
      const cx = t.x + t.w * 0.5;
      const cy = t.y + t.h * 0.5;
      return cardShapes.some(
        (c) =>
          (c.zIndex ?? 0) < (t.zIndex ?? 10) &&
          cx >= c.x - 4 &&
          cx <= c.x + c.w + 4 &&
          cy >= c.y - 4 &&
          cy <= c.y + c.h + 4,
      );
    };
    const seenLongCopy = new Set<string>();
    const seenShortCardCopy = new Map<string, FreeformElement[]>();
    for (const t of textEls) {
      if (exemptedItemPillIds.has(t.id)) continue;
      const plain = getElementPlainText(t);
      const norm = normalizeTextForMatch(plain);
      if (norm.length >= 12) {
        if (seenLongCopy.has(norm)) {
          duplicateCopyBlocks++;
        } else {
          seenLongCopy.add(norm);
        }
        continue;
      }
      if (norm.length < 6) continue;
      if (t.verticalText || t.y <= 88 || t.y + t.h >= 690 || (t.fontSizePx ?? 16) > 44) continue;
      if ((specShortFreq.get(norm) || 0) >= 2) continue;
      const cjkLen = (norm.match(/[\u4e00-\u9fff]/g) || []).length;
      const latinLen = (norm.match(/[a-z]/g) || []).length;
      if (cjkLen < 5 && latinLen < 10) continue;
      const isCardOrDescCopy =
        isInsideCardOrContainer(t) ||
        specItemDescNorms.some((d) => d.includes(norm) || norm.includes(d));
      if (!isCardOrDescCopy) continue;
      const prevList = seenShortCardCopy.get(norm);
      if (
        prevList &&
        prevList.some((p) => Math.abs(t.x - p.x) >= 24 || Math.abs(t.y - p.y) >= 24)
      ) {
        duplicateCopyBlocks++;
        prevList.push(t);
      } else {
        seenShortCardCopy.set(norm, prevList ? [...prevList, t] : [t]);
      }
    }
  }

  // 3b-kpi) Duplicate oversized hero KPI values (`fs >= 38`, trimmed len 2..8, containing >= 1 digit)
  //         appearing across 2+ distinct horizontal sibling locations (`|dx| >= 120`, `|dy| <= 60`),
  //         e.g. catching `"21岁"` cloned twice across adjacent KPI cards!
  let duplicateHeroKpis = 0;
  {
    const specKpiFreq = new Map<string, number>();
    for (const it of spec.items || []) {
      for (const raw of [it.value, it.title]) {
        const nk = (raw || '').trim().replace(/\s+/g, '').toLowerCase();
        if (nk.length >= 2 && nk.length <= 8 && /\d/.test(nk)) {
          specKpiFreq.set(nk, (specKpiFreq.get(nk) || 0) + 1);
        }
      }
    }
    const kpiByNorm = new Map<string, FreeformElement[]>();
    for (const t of textEls) {
      if (t.verticalText || t.y <= 72 || t.y >= 648) continue;
      const fs = t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
      if (fs < 38) continue;
      const trimmed = getElementPlainText(t).trim();
      if (trimmed.length < 2 || trimmed.length > 8 || !/\d/.test(trimmed)) continue;
      const normKpi = trimmed.replace(/\s+/g, '').toLowerCase();
      if ((specKpiFreq.get(normKpi) || 0) >= 2) continue;
      const arr = kpiByNorm.get(normKpi) || [];
      arr.push(t);
      kpiByNorm.set(normKpi, arr);
    }
    for (const list of kpiByNorm.values()) {
      if (list.length < 2) continue;
      const ordered = [...list].sort((a, b) => a.x - b.x || a.y - b.y);
      const counted = new Set<string>();
      for (let i = 0; i < ordered.length; i++) {
        for (let j = i + 1; j < ordered.length; j++) {
          const a = ordered[i];
          const b = ordered[j];
          if (Math.abs(b.x - a.x) >= 120 && Math.abs(b.y - a.y) <= 60 && !counted.has(b.id)) {
            counted.add(b.id);
            duplicateHeroKpis++;
          }
        }
      }
    }
  }

  // 3c) Invisible / washed-out low-contrast text runs over solid backing surface (e.g. #E5EAEA on #F6F5F0)
  let invisibleLowContrastRuns = 0;
  {
    const canvasBg = opts?.canvasBgHex || spec.freeform?.backgroundColor;
    const hasBgImg = Boolean(opts?.hasFullCanvasBgImage ?? spec.freeform?.backgroundDataUrl);
    const hexLum = (hex?: string): number | null => {
      if (!hex) return null;
      const m = hex.trim().replace(/^#/, '');
      if (!/^[0-9a-f]{6}$/i.test(m)) return null;
      const toL = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return (
        0.2126 * toL(parseInt(m.slice(0, 2), 16)) +
        0.7152 * toL(parseInt(m.slice(2, 4), 16)) +
        0.0722 * toL(parseInt(m.slice(4, 6), 16))
      );
    };
    const crHex = (a?: string, b?: string): number => {
      const la = hexLum(a);
      const lb = hexLum(b);
      if (la === null || lb === null) return 21;
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    if (canvasBg) {
      // Evaluate ALL opaque non-scrim backing shapes (including h>=24px banners/pills,
      // full-frame inner parchment boards `bp_frame_inner_canvas`, offline boards `bp_offline_inner_board`,
      // and opaque solid/gradient cards with alpha >= 0.72) — NEVER excluded by isScrimShape!
      const opaqueBackingShapes = elements.filter(
        (e) =>
          e.kind === 'shape' &&
          !isEffectiveScrimShape(e) &&
          e.w >= 28 &&
          e.h >= 24 &&
          hasOpaqueBackingFill(e),
      );
      for (const t of textEls) {
        if (t.textStroke) continue;
        const cy = t.y + t.h / 2;
        const cx = t.x + t.w / 2;
        // 3-point horizontal probe (left / center / right) catches edge-covering opaque blocks
        // such as a dark corner block pushed onto the first 2 glyphs of a header!
        const probeXs =
          t.w >= 56
            ? [
                t.x + Math.min(16, Math.max(4, t.w * 0.12)),
                cx,
                t.x + t.w - Math.min(16, Math.max(4, t.w * 0.12)),
              ]
            : [cx];
        const pointBackings: string[] = [];
        let occludedByTopShape = false;
        for (const px of probeXs) {
          const isCenter = px === cx;
          const pad = isCenter ? 4 : 0;
          // Any opaque non-scrim shape rendered ON TOP OF this text (`zIndex > t.zIndex`) physically occludes it!
          const topOccluder = opaqueBackingShapes.some(
            (c) =>
              (c.zIndex ?? 0) > (t.zIndex ?? 10) &&
              px >= c.x &&
              px <= c.x + c.w &&
              cy >= c.y &&
              cy <= c.y + c.h,
          );
          if (topOccluder) {
            occludedByTopShape = true;
            break;
          }
          const hostCard = opaqueBackingShapes
            .filter(
              (c) =>
                (c.zIndex ?? 0) < (t.zIndex ?? 10) &&
                px >= c.x - pad &&
                px <= c.x + c.w + pad &&
                cy >= c.y - pad &&
                cy <= c.y + c.h + pad,
            )
            .sort((a, b) => (b.zIndex ?? 0) - (a.zIndex ?? 0) || a.w * a.h - b.w * b.h)[0];
          const topPhotoUnderText = allPhotos
            .filter(
              (im) =>
                (im.zIndex ?? 0) < (t.zIndex ?? 10) &&
                (!hostCard || (im.zIndex ?? 0) > (hostCard.zIndex ?? 0)) &&
                px >= im.x &&
                px <= im.x + im.w &&
                cy >= im.y &&
                cy <= im.y + im.h,
            )
            .sort((a, b) => (b.zIndex ?? 0) - (a.zIndex ?? 0))[0];
          if (topPhotoUnderText) {
            // If a high-opacity scrim readable core shields this probe point above the photo, check text
            // contrast against that scrim's fillHex; otherwise raw photo pixels are audited via textOnPhotoCollisions.
            const shieldingScrim = scrims
              .filter((sc) => {
                if (
                  (sc.zIndex ?? 0) <= (topPhotoUnderText.zIndex ?? 0) ||
                  (sc.zIndex ?? 0) >= (t.zIndex ?? 10)
                ) {
                  return false;
                }
                const stops = sc.fill?.type === 'linear' ? sc.fill.stops : sc.gradientStops;
                const originAlpha = stops?.[0]?.alpha ?? sc.fillAlpha ?? sc.opacity ?? 1;
                if (originAlpha < 0.72) return false;
                const { effX1, effX2, effY1, effY2 } = getScrimReadableCoreBounds(sc);
                return px >= effX1 && px <= effX2 && cy >= effY1 && cy <= effY2;
              })
              .sort((a, b) => (b.zIndex ?? 0) - (a.zIndex ?? 0))[0];
            if (shieldingScrim?.fillHex) {
              pointBackings.push(shieldingScrim.fillHex);
            }
            continue;
          }
          const hostBackingHex = hostCard
            ? interpolateShapeBackingHexByY(hostCard, cy)
            : undefined;
          const backing = hostBackingHex || (!hasBgImg ? canvasBg : undefined);
          if (backing) pointBackings.push(backing);
        }
        if (occludedByTopShape) {
          invisibleLowContrastRuns++;
          continue;
        }
        if (pointBackings.length === 0) continue;
        if (t.paragraphs && t.paragraphs.length > 0) {
          for (const p of t.paragraphs) {
            for (const r of p.runs) {
              if (!r.text?.trim()) continue;
              const c = r.colorHex || t.colorHex;
              if (c && pointBackings.some((bk) => crHex(c, bk) < 2.1)) {
                invisibleLowContrastRuns++;
              }
            }
          }
        } else if (t.colorHex && pointBackings.some((bk) => crHex(t.colorHex, bk) < 2.1)) {
          invisibleLowContrastRuns++;
        }
      }
    }
  }

  // 3d) Destructive text-on-text overlaps (excluding giant display title >= 60px intentional tight tuck)
  // Uses true visual glyph vertical bounds (subtracting CSS line-box padding / half-leading slack)
  // so cleanly separated card headings (e.g. fs=30 in h=48 box above body text) never emit phantom overlaps!
  const estimateGlyphLinePx = (line: string, fs: number, ls: number): number => {
    let w = 0;
    for (const ch of line) {
      if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef—–]/.test(ch)) w += fs * 1.02;
      else if (/\s/.test(ch)) w += fs * 0.28;
      else if (/[A-ZMW@#%&]/.test(ch)) w += fs * 0.66;
      else if (/[ilIjtfr1.,;:'"!|()]/.test(ch)) w += fs * 0.32;
      else w += fs * 0.52;
    }
    if (line.length > 1) w += Math.max(0, ls) * (line.length - 1);
    return w;
  };
  const getVisualTextYBounds = (
    t: FreeformElement,
  ): { top: number; bottom: number; left: number; right: number } => {
    const padTop =
      typeof t.paddingPx === 'number' ? t.paddingPx : (t.paddingPx?.top ?? 0);
    const padBot =
      typeof t.paddingPx === 'number' ? t.paddingPx : (t.paddingPx?.bottom ?? 0);
    const padLeft =
      typeof t.paddingPx === 'number' ? t.paddingPx : (t.paddingPx?.left ?? 0);
    const padRight =
      typeof t.paddingPx === 'number' ? t.paddingPx : (t.paddingPx?.right ?? 0);
    const usableW = Math.max(40, t.w - padLeft - padRight - 4);
    const defaultFs = t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
    const defaultLh = t.lineHeightRatio ?? (defaultFs >= 36 ? 1.18 : 1.32);
    const defaultLs = t.letterSpacingPx ?? t.paragraphs?.[0]?.runs?.[0]?.letterSpacingPx ?? 0;

    let rawContentH = 0;
    let maxRenderedLineW = 0;
    let firstFs = defaultFs;
    let firstLh = defaultLh;
    let lastFs = defaultFs;
    let lastLh = defaultLh;

    if (t.paragraphs && t.paragraphs.length > 0) {
      t.paragraphs.forEach((p, idx) => {
        const pText = p.runs.map((r) => r.text || '').join('');
        const pFs = Math.max(...p.runs.map((r) => r.fontSizePx ?? defaultFs), defaultFs);
        const pLh = p.lineHeightRatio ?? defaultLh;
        const pLs = p.runs[0]?.letterSpacingPx ?? defaultLs;
        const lines = Math.max(
          1,
          pText.split(/\r?\n/).reduce((sum, ln) => {
            const lw =
              p.runs.length >= 2 && !pText.includes('\n')
                ? p.runs.reduce(
                    (acc, r) =>
                      acc +
                      estimateGlyphLinePx(
                        r.text || '',
                        r.fontSizePx ?? defaultFs,
                        r.letterSpacingPx ?? defaultLs,
                      ),
                    0,
                  )
                : estimateGlyphLinePx(ln, pFs, pLs);
            maxRenderedLineW = Math.max(maxRenderedLineW, Math.min(usableW, lw));
            return sum + Math.max(1, Math.ceil(lw / usableW));
          }, 0),
        );
        if (idx === 0) {
          firstFs = pFs;
          firstLh = pLh;
        }
        lastFs = pFs;
        lastLh = pLh;
        rawContentH += (p.spaceBeforePx ?? 0) + lines * pFs * pLh + (p.spaceAfterPx ?? 0);
      });
    } else {
      const plain = getElementPlainText(t);
      const lines = Math.max(
        1,
        plain.split(/\r?\n/).reduce((sum, ln) => {
          const lw = estimateGlyphLinePx(ln, defaultFs, defaultLs);
          maxRenderedLineW = Math.max(maxRenderedLineW, Math.min(usableW, lw));
          return sum + Math.max(1, Math.ceil(lw / usableW));
        }, 0),
      );
      rawContentH = lines * defaultFs * defaultLh;
    }

    const innerH = Math.max(1, t.h - padTop - padBot);
    const blockH = Math.min(innerH, Math.max(firstFs * 0.85, rawContentH));
    const blockTop =
      t.valign === 'middle'
        ? t.y + padTop + Math.max(0, (innerH - blockH) * 0.5)
        : t.valign === 'bottom'
          ? t.y + t.h - padBot - blockH
          : t.y + padTop;
    const firstHalfLead = Math.max(0, (firstLh - 1.14) * firstFs * 0.5);
    const lastHalfLead = Math.max(0, (lastLh - 1.14) * lastFs * 0.5);
    const topTrim = Math.min(firstHalfLead, blockH * 0.18);
    const botTrim = Math.min(lastHalfLead, blockH * 0.18);
    const visTop = blockTop + topTrim;
    const minVisH = Math.min(t.h, firstFs * 0.85);
    const visBottom = Math.min(
      t.y + t.h,
      Math.max(visTop + minVisH, blockTop + blockH - botTrim),
    );
    const innerLeft = t.x + padLeft;
    const innerRight = Math.max(innerLeft, t.x + t.w - padRight);
    const innerW = Math.max(0, innerRight - innerLeft);
    const inkW = Math.min(innerW, Math.max(0, maxRenderedLineW));
    const align = t.align ?? t.paragraphs?.[0]?.align ?? 'left';
    const left =
      align === 'center'
        ? innerLeft + Math.max(0, (innerW - inkW) * 0.5)
        : align === 'right'
          ? Math.max(innerLeft, innerRight - inkW)
          : innerLeft;
    const right = Math.min(innerRight, left + inkW);
    return { top: visTop, bottom: visBottom, left, right };
  };

  const visualTextYBounds = textEls.map(getVisualTextYBounds);
  const trimmedTextByIdx = textEls.map((t) => getElementPlainText(t).trim());
  let textTextOverlaps = 0;
  for (let i = 0; i < textEls.length; i++) {
    const a = textEls[i];
    if (a.verticalText || (a.opacity ?? 1) < 0.35) continue;
    const ab = visualTextYBounds[i];
    const aCompact = trimmedTextByIdx[i].length > 0 && trimmedTextByIdx[i].length <= 4;
    for (let j = i + 1; j < textEls.length; j++) {
      const b = textEls[j];
      if (b.verticalText || (b.opacity ?? 1) < 0.35) continue;
      if (!rectsOverlap(a, b)) continue;
      const bb = visualTextYBounds[j];
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const iy = Math.max(0, Math.min(ab.bottom, bb.bottom) - Math.max(ab.top, bb.top));
      const aVisH = Math.max(1, ab.bottom - ab.top);
      const bVisH = Math.max(1, bb.bottom - bb.top);
      const aVisArea = Math.max(1, a.w * aVisH);
      const bVisArea = Math.max(1, b.w * bVisH);
      const minArea = Math.min(aVisArea, bVisArea);
      const minOverlapY = Math.min(10, Math.max(6, Math.round(Math.min(aVisH, bVisH) * 0.24)));
      const bCompact = trimmedTextByIdx[j].length > 0 && trimmedTextByIdx[j].length <= 4;
      const isCompactPair = aCompact || bCompact;
      const minOverlapX = isCompactPair ? 6 : 14;
      const minAreaFrac = isCompactPair ? 0.06 : 0.22;
      if ((ix * iy) / minArea >= minAreaFrac && ix >= minOverlapX && iy >= minOverlapY) {
        textTextOverlaps++;
      }
    }
  }

  // Catch opaque compact badge/dot shapes (`12 <= w <= 120, 12 <= h <= 64`) overlapping rendered text ink
  // outside the badge (both ungrouped/different-group and same-group compact sub-badges inside larger pills/cards).
  const opaqueCompactBadges = elements.filter(
    (e) =>
      e.kind === 'shape' &&
      !isEffectiveScrimShape(e) &&
      (e.opacity ?? 1) >= 0.7 &&
      e.w >= 12 &&
      e.w <= 120 &&
      e.h >= 12 &&
      e.h <= 64 &&
      hasOpaqueBackingFill(e),
  );
  for (const badge of opaqueCompactBadges) {
    const groupContainerW = badge.groupId
      ? Math.max(
          0,
          ...elements
            .filter(
              (other) =>
                other.id !== badge.id &&
                other.kind === 'shape' &&
                !isEffectiveScrimShape(other) &&
                other.groupId === badge.groupId,
            )
            .map((other) => other.w),
        )
      : 0;
    const isSubBadgeInLargerContainer = groupContainerW > 0 && badge.w < groupContainerW * 0.45;
    const hostedTextIds = new Set<string>();
    for (let ti = 0; ti < textEls.length; ti++) {
      const t = textEls[ti];
      const tb = visualTextYBounds[ti];
      const inkW = Math.max(0, tb.right - tb.left);
      const visH = Math.max(0, tb.bottom - tb.top);
      if (Math.min(t.w, inkW || t.w) > badge.w + 16 || visH > badge.h + 10) continue;
      const tCx = inkW > 0 ? (tb.left + tb.right) * 0.5 : t.x + t.w * 0.5;
      const tCy = t.y + t.h * 0.5;
      if (
        tCx >= badge.x &&
        tCx <= badge.x + badge.w &&
        tCy >= badge.y - 6 &&
        tCy <= badge.y + badge.h + 6
      ) {
        hostedTextIds.add(t.id);
      }
    }
    const hostsOwnLabel = hostedTextIds.size > 0;
    const minIy = Math.min(12, Math.max(8, Math.round(badge.h * 0.6)));
    for (let ti = 0; ti < textEls.length; ti++) {
      const t = textEls[ti];
      if (t.verticalText || (t.opacity ?? 1) < 0.35) continue;
      if (hostedTextIds.has(t.id)) continue;
      if (!rectsOverlap(badge, t)) continue;
      const sameGroup = Boolean(badge.groupId && t.groupId && badge.groupId === t.groupId);
      if (sameGroup && !hostsOwnLabel && !isSubBadgeInLargerContainer) continue;
      const tb = visualTextYBounds[ti];
      const inkW = tb.right - tb.left;
      const visH = tb.bottom - tb.top;
      if (inkW <= 0 || visH <= 0) continue;
      const tCx = (tb.left + tb.right) * 0.5;
      if (
        Math.min(t.w, inkW) <= badge.w + 16 &&
        visH <= badge.h + 10 &&
        tCx >= badge.x &&
        tCx <= badge.x + badge.w
      ) {
        continue;
      }
      const ix = Math.max(0, Math.min(badge.x + badge.w, tb.right) - Math.max(badge.x, tb.left));
      const iy = Math.max(0, Math.min(badge.y + badge.h, tb.bottom) - Math.max(badge.y, tb.top));
      if (ix >= 6 && iy >= minIy && ix / Math.max(1, inkW) < 0.55) {
        textTextOverlaps++;
      }
    }
  }

  // 3d-table-chart) Text overlapping native tables/charts (exempting chart's own top title & doughnut hole label)
  //                 AND opaque non-background images burying native table cells (`z >= table.z`).
  let textOnTableOrChartOverlaps = 0;
  let photoBuriedOrBuryingTable = 0;
  {
    const nativeTables = elements.filter(
      (e) => !e.hidden && e.kind === 'table' && e.w >= 40 && e.h >= 30,
    );
    const nativeCharts = elements.filter(
      (e) => !e.hidden && e.kind === 'chart' && e.w >= 40 && e.h >= 30,
    );
    const nativeTablesAndCharts = [...nativeTables, ...nativeCharts];
    if (nativeTablesAndCharts.length > 0) {
      for (let ti = 0; ti < textEls.length; ti++) {
        const t = textEls[ti];
        if (t.hidden || t.verticalText || (t.opacity ?? 1) < 0.35) continue;
        const tb = visualTextYBounds[ti];
        const trimmedTxt = trimmedTextByIdx[ti];
        const normTxt = normalizeTextForMatch(trimmedTxt);
        for (const ct of nativeTablesAndCharts) {
          if (!rectsOverlap(t, ct)) continue;
          const ix = Math.max(0, Math.min(t.x + t.w, ct.x + ct.w) - Math.max(t.x, ct.x));
          const iy = Math.max(0, Math.min(tb.bottom, ct.y + ct.h) - Math.max(tb.top, ct.y));
          if (ix < 24 || iy < 14) continue;
          if (ct.kind === 'chart') {
            const inChartTopBand =
              tb.top <= ct.y + 42 &&
              tb.bottom <= ct.y + Math.min(72, ct.h * 0.24) &&
              t.x >= ct.x - 40 &&
              t.x + t.w <= ct.x + ct.w + 40;
            const normChartTitle = normalizeTextForMatch(ct.chart?.title || '');
            const matchesChartTitle =
              normChartTitle.length >= 2 &&
              normTxt.length >= 2 &&
              (normTxt === normChartTitle ||
                normTxt.includes(normChartTitle) ||
                normChartTitle.includes(normTxt));
            const isShortTopCaption = tb.bottom <= ct.y + 36 && trimmedTxt.length <= 36;
            if (inChartTopBand && (matchesChartTitle || isShortTopCaption)) continue;
            if (ct.chart?.type === 'doughnut') {
              const tCx = t.x + t.w * 0.5;
              const tCy = (tb.top + tb.bottom) * 0.5;
              const inDoughnutHole =
                t.w <= ct.w * 0.45 &&
                t.h <= ct.h * 0.42 &&
                trimmedTxt.length <= 24 &&
                tCx >= ct.x + ct.w * 0.22 &&
                tCx <= ct.x + ct.w * 0.78 &&
                tCy >= ct.y + ct.h * 0.22 &&
                tCy <= ct.y + ct.h * 0.78;
              if (inDoughnutHole) continue;
            }
          }
          textOnTableOrChartOverlaps++;
          break;
        }
      }
    }
    if (nativeTables.length > 0) {
      const opaqueNonBgImages = elements.filter(
        (e) =>
          !e.hidden &&
          e.kind === 'image' &&
          !e.transparentAsset &&
          (e.opacity ?? 1) >= 0.35 &&
          !e.id.startsWith('bp_frame_') &&
          e.bleedMode !== 'full-canvas' &&
          !(e.w >= 1120 && e.h >= 580),
      );
      for (const im of opaqueNonBgImages) {
        const imZ = im.zIndex ?? 1;
        const picArea = Math.max(1, im.w * im.h);
        for (const tbl of nativeTables) {
          if (imZ < (tbl.zIndex ?? 1)) continue;
          const ix = Math.max(0, Math.min(im.x + im.w, tbl.x + tbl.w) - Math.max(im.x, tbl.x));
          const iy = Math.max(0, Math.min(im.y + im.h, tbl.y + tbl.h) - Math.max(im.y, tbl.y));
          if (ix <= 0 || iy <= 0) continue;
          const overlapFracOfPic = (ix * iy) / picArea;
          if (overlapFracOfPic >= 0.4 || (ix >= 80 && iy >= 40)) {
            photoBuriedOrBuryingTable++;
            break;
          }
        }
      }
    }
  }

  // 3e) Orphan card border lines (cluster of >= 4 thin interior lines with ZERO card shapes surviving!)
  let orphanBorderLines = 0;
  if (cardShapes.length === 0) {
    const interiorThinLines = elements.filter(
      (e) =>
        (e.kind === 'line' || (e.kind === 'shape' && !isEffectiveScrimShape(e) && Math.min(e.w, e.h) <= 4)) &&
        e.y > 76 &&
        e.y < 644 &&
        Math.max(e.w, e.h) >= 48 &&
        Math.max(e.w, e.h) <= 640,
    );
    if (interiorThinLines.length >= 6) {
      orphanBorderLines = interiorThinLines.length;
    }
  }

  // 3f) Over-wide light/white feather scrims whitewashing > 52% of their host photograph
  let overWideScrims = 0;
  for (const sc of scrims) {
    const gradAng = sc.gradientAngle ?? (sc.fill?.type === 'linear' ? sc.fill.angleDeg : undefined);
    const isHorizScrim =
      sc.id.includes('_left') ||
      sc.id.includes('_right') ||
      gradAng === 90 ||
      gradAng === 270;
    if (!isHorizScrim) continue;
    const hostPhoto = allPhotos.find(
      (ph) =>
        rectsOverlap(sc, ph) &&
        Math.abs(sc.h - ph.h) <= 24 &&
        sc.w > ph.w * 0.52 &&
        ph.w < 1160,
    );
    if (hostPhoto) {
      overWideScrims++;
    }
  }

  // 4) Artificially squeezed narrow prose boxes (e.g. w <= 165 with >= 14 CJK chars forced into 4 skinny lines)
  let squeezedNarrowTexts = 0;
  for (const t of textEls) {
    if (t.verticalText) continue;
    const plain = getElementPlainText(t);
    const cjkN = (plain.match(/[\u4e00-\u9fff]/g) || []).length;
    if (t.w <= 165 && cjkN >= 14 && (t.fontSizePx ?? 16) >= 18) {
      squeezedNarrowTexts++;
    }
  }

  // 4b) Parent-card right-edge visual margin clipping (catches card text shifted right & grazing/clipping card border,
  //     such as `leifeng` S3 `TXT_6` "做一颗永不生锈\n的螺丝钉" even when Chromium box height didn't overflow!)
  let cardRightEdgeClips = 0;
  const estimateLineVisualWidth = (line: string, fs: number): number => {
    let units = 0;
    for (const ch of line) {
      if (/[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f]/.test(ch)) units += 1.0;
      else if (/[A-Z]/.test(ch)) units += 0.68;
      else if (/[a-z0-9]/.test(ch)) units += 0.54;
      else units += 0.36;
    }
    return units * fs;
  };
  for (const t of textEls) {
    if (t.verticalText) continue;
    const cx = t.x + t.w * 0.5;
    const cy = t.y + t.h * 0.5;
    const hostCard = cardShapes
      .filter(
        (c) =>
          (c.zIndex ?? 0) < (t.zIndex ?? 10) &&
          c.w <= 660 &&
          cx >= c.x - 16 &&
          cx <= c.x + c.w + 48 &&
          cy >= c.y - 12 &&
          cy <= c.y + c.h + 12,
      )
      .sort((a, b) => a.w * a.h - b.w * b.h)[0];
    if (!hostCard) continue;
    const plain = getElementPlainText(t);
    const lines = plain.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    const fs = t.fontSizePx ?? t.paragraphs?.[0]?.runs?.[0]?.fontSizePx ?? 16;
    const maxVisW = Math.max(...lines.map((l) => estimateLineVisualWidth(l, fs)));
    const boxOverflowsRight = t.x + t.w > hostCard.x + hostCard.w + 6;
    // Single-paragraph auto-wrapping prose (`!text.includes('\n') && len >= 12`) whose box right edge
    // fits cleanly inside `hostCard` wraps naturally — NEVER flag full unwrapped single-line width as a clip!
    const isAutoWrappingProse = !plain.includes('\n') && plain.trim().length >= 12;
    const visOverflowsRight =
      !isAutoWrappingProse &&
      t.x > hostCard.x + hostCard.w * 0.25 &&
      t.x + maxVisW > hostCard.x + hostCard.w - 2;
    if (boxOverflowsRight || visOverflowsRight) {
      cardRightEdgeClips++;
    }
  }

  // 5) Cross-language hardcoded English chrome tags on Chinese slides
  let crossLanguageChromeViolations = 0;
  const isZh =
    opts?.language === 'zh-CN' ||
    (!opts?.language && /[\u4e00-\u9fff]/.test(`${spec.title || ''} ${spec.subtitle || ''}`));
  if (isZh && spec.headerRight && /^[A-Z][A-Z0-9\s&/+-]{4,}$/.test(spec.headerRight.trim())) {
    crossLanguageChromeViolations++;
  }

  const structuralPenalty =
    remainingOverflows * 20 +
    textOnPhotoCollisions * 15 +
    photoBuriedByShape * 40 +
    textOnTableOrChartOverlaps * 18 +
    photoBuriedOrBuryingTable * 40 +
    missingOutlineItems * 18 +
    duplicateItemTitles * 16 +
    duplicateCopyBlocks * 16 +
    duplicateHeroKpis * 16 +
    invisibleLowContrastRuns * 12 +
    textTextOverlaps * 14 +
    (orphanBorderLines >= 6 ? 14 : 0) +
    overWideScrims * 10 +
    squeezedNarrowTexts * 12 +
    cardRightEdgeClips * 10 +
    crossLanguageChromeViolations * 8;

  return {
    remainingOverflows,
    textOnPhotoCollisions,
    photoBuriedByShape,
    textOnTableOrChartOverlaps,
    photoBuriedOrBuryingTable,
    missingOutlineItems,
    duplicateItemTitles,
    duplicateCopyBlocks,
    duplicateHeroKpis,
    invisibleLowContrastRuns,
    textTextOverlaps,
    orphanBorderLines,
    overWideScrims,
    squeezedNarrowTexts,
    cardRightEdgeClips,
    crossLanguageChromeViolations,
    structuralPenalty,
  };
}
