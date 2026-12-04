import { hasUsableVisionConfig, type AiProviderConfig } from '@/lib/ai/config';
import {
  curateWebPhotoCandidatesViaVlm,
  type WebPhotoCuratorOverride,
} from '@/lib/ai/visual-planner';
import { normalizeWebImageViaPython } from '@/lib/python/bridge';

export type ImageOrientation = 'landscape' | 'portrait' | 'square' | 'any';

export interface WebImageResult {
  url: string;
  thumbUrl?: string;
  title: string;
  source: 'bing' | 'baidu' | 'wikimedia';
  host: string;
  width?: number;
  height?: number;
  score: number;
}

export interface WebImageDataResult {
  dataUrl: string;
  sourceUrl: string;
  title: string;
  host: string;
  source: WebImageResult['source'];
  width?: number;
  height?: number;
  vlmCurated?: boolean;
  curatorReason?: string;
  ocrSnippets?: string[];
  recommendedTextColorHex?: string;
  recommendedTextShadow?: boolean;
}

export interface WebFactSnippet {
  title: string;
  snippet: string;
  url: string;
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const WATERMARK_HOST_RE =
  /(?:^|\.)(?:699pic|588ku|ibaotu|tukuppt|vcg|veer|nipic|nximg|ooopic|huitu|qiantucdn|58pic|90sheji|shejituku|shutterstock|gettyimages|istockphoto|alamy|dreamstime|123rf|depositphotos|vecteezy|freepik|stock\.adobe|bigstockphoto|canstockphoto|pond5|quanjing|hellorf|dfic|photophoto|sucai999|sucaisucai|51yuansu|pngtree|lovepik|pikbest|3png|ivsky|tuke88|16pic|redocn|ztupic|duitang|huaban|zcool|vjshi|scpo|xinhuanet|midjourney|lexica|civitai|prompthero|playgroundai|leonardo|seaart|liblib|liblibai|tusiart|nightcafe|craiyon|openart|ideogram|recraft|krea|shakker|artbreeder|dreamstudio|stablediffusionweb|jimeng|klingai|ytimg|vimeocdn|dmcdn|wistia|vidyard|brightcove|jwplatform|mux|loom|dailymotion|susercontent|shopee|alicdn|tbcdn|taobaocdn|360buyimg|pddpic|yangkeduo|suning|dangdang|kknews)\.|(?:^|\.)(?:news\.cn|thecover\.cn|covernews\.cn|chinanews\.com(?:\.cn)?|gmw\.cn|people\.com\.cn|copyright\.bdstatic\.com|miaobi[^.]*\.bcebos\.com|tensor\.art|img\.youtube\.com|kknews\.cc)$/i;

const BAD_URL_PATTERN_RE =
  /(?:watermark|shuiyin|\/vcg\/|\/avatar\/|\/logo\/|favicon|xhscdn|xiaohongshu|xhslink|douyinpic|byteimg|pstatp|ixigua|kwimgs|hdslb|ytimg\.com|img\.youtube\.com|miaobi|\/th\/id\/OIG|midjourney|stable[-_]?diffusion|dall[-_]?e|aigc|\.svg(?:$|\?)|\.gif(?:$|\?)|\.ico(?:$|\?)|data:image)/i;

const JUNK_TITLE_RE =
  /(?:PPT模板|模板下载|免费素材|矢量素材|背景素材|简历模板|海报模板|视频素材|素材天下|素材图片下载|素材编号|光厂|VJ师|轩视界|昵图网|昵图|nipic|摄影图库|百科TA说|淘宝|拼多多|京东|天猫|1688|阿里巴巴|Shopee|Lazada|Amazon|eBay|批发|包邮|厂家直销|旗舰店|专卖店|优惠券|促销|秒杀|特价|微商|团购|商品详情|网购|旅行社|旅游社|跟团游|包车游|一日游|纯玩团|旅游团|门票预订|酒店预订|民宿预订|网红打卡攻略|水印|素材网|千图|摄图|包图|视觉中国|图虫创意|高清图片下载|正版图片|版权图片|图库网|每天认识|一图读懂|图解|海报|宣传单|展板|前言|简介牌|说明牌|解说牌|文字墙|导览图|平面图|路线图|小红书|笔记封面|表情包|梗图网|梗图|LED屏|电子屏|标语|横幅|宣讲|讲座|简笔画|手抄报|思维导图|流程图|微博|B站|bilibili|UP主|视频截图|C视频|视频丨|短视频|直播回放|截图|长图|热搜|抖音|快手|公众号|自媒体|文章配图|网红|博主|网友|自制|封面新闻|新华社|人民网|光明网|中新网|堆糖|美图壁纸|手机壁纸|高清壁纸|头像|歌词版|字幕版|翻唱|\bMV\b|\bBGM\b|\bKTV\b|원곡|가사|자막|YouTube|AI生成|AI创作|AI绘图|AI绘画|文生图|AIGC|Midjourney|Stable ?Diffusion|DALL-?E|AI ?generated|AI ?art|weibo|screenshot|meme|stock photo|watermark|clipart|template download|infographic|poster|flyer|brochure|text wall|plaque|signboard|diagram|floor ?plan)/i;

const PREFERRED_EDITORIAL_HOST_RE =
  /(?:wikimedia\.org|wikipedia\.org|museum|sxd\.cn|gov\.cn|edu\.cn|ifengimg|huanqiucdn|(?:^|\.)(?:n|k)\.sinaimg\.cn|chinadaily|cctv|thepaper|qq\.com|163\.com|unsplash\.com|pexels\.com|nationalgeographic|britannica|bbc\.co|reuters|apnews)/i;

function isPrivateOrReservedIpv4Parts(parts: number[]): boolean {
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

export function isSafePublicHttpUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return false;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split('.').map(Number);
    if (isPrivateOrReservedIpv4Parts(parts)) {
      return false;
    }
  }
  // IPv6 literal checks (loopback, unspecified, ULA fc00::/7, link-local fe80::/10, multicast ff00::/8, IPv4-mapped ::ffff:*)
  if (host.includes(':')) {
    if (/^(?:0+:)*0*(?::+0*)*:?1?$/.test(host)) {
      return false;
    }
    if (/^(?:fc|fd|fe[89ab]|ff)/i.test(host)) {
      return false;
    }
    const v4MappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (v4MappedHex) {
      const hi = parseInt(v4MappedHex[1], 16);
      const lo = parseInt(v4MappedHex[2], 16);
      if (isPrivateOrReservedIpv4Parts([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff])) {
        return false;
      }
    }
    const v4MappedDot = host.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
    if (v4MappedDot) {
      const parts = v4MappedDot.slice(1).map(Number);
      if (isPrivateOrReservedIpv4Parts(parts)) {
        return false;
      }
    }
    if (/^::ffff:/i.test(host) || /^64:ff9b:/i.test(host)) {
      return false;
    }
  }
  return true;
}

async function fetchWithSafeRedirects(
  initialUrl: string,
  options: {
    headers?: Record<string, string>;
    timeoutMs: number;
    maxHops?: number;
  },
): Promise<Response | null> {
  const maxHops = options.maxHops ?? 3;
  let currentUrl = initialUrl;
  const deadline = Date.now() + options.timeoutMs;

  for (let hop = 0; hop <= maxHops; hop++) {
    if (!isSafePublicHttpUrl(currentUrl)) return null;
    const remaining = Math.max(400, deadline - Date.now());
    const res = await fetch(currentUrl, {
      method: 'GET',
      headers: options.headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(remaining),
    });

    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel().catch(() => {});
      const loc = res.headers.get('location');
      if (!loc || hop === maxHops) return null;
      try {
        currentUrl = new URL(loc, currentUrl).toString();
      } catch {
        return null;
      }
      continue;
    }
    return res;
  }
  return null;
}

function normalizeDisplayHost(rawUrl: string, fallback = ''): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '') || fallback;
  } catch {
    return fallback.toLowerCase().replace(/^www\./, '');
  }
}

function toReachableBingThumbUrl(rawTurl?: string): string | undefined {
  if (!rawTurl) return undefined;
  const trimmed = rawTurl.trim();
  if (!isSafePublicHttpUrl(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (/^tse?\d+\.mm\.bing\.net$/i.test(parsed.hostname)) {
      parsed.protocol = 'https:';
      parsed.hostname = 'th.bing.com';
    }
    // Keep native crisp Bing thumbnail dimensions (never append &w=1200&rs=1, which forces
    // server-side 2.5x bilinear blur-upscaling, fools minEdge/resBonus, and smears watermark edges!)
    if (/^th\.bing\.com$/i.test(parsed.hostname)) {
      return parsed.toString();
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

const ABSTRACT_TOPIC_MOTTO_ZH_RE =
  /(?:永恒|不朽|丰碑|精神|新时代|时代|新征程|征程|新篇|新章|华章|乐章|诗篇|画卷|答卷|强音|赞歌|凯歌|力量|之路|蓝图|使命|传承|铸魂|梦想|未来|探索|探寻|探秘|洞察|全景|解读|密码|礼赞|光芒|启示|图景|纪元|脉络|风采|传奇|史诗|奇迹|之光|故事|回响|见证|觉醒|演进|革新|破局|跃迁|浪潮|前沿|深度|价值|内核|实践|践行|行动|指南|坐标|榜样|初心|品格|岁月|历程|跨越|追寻|弘扬|铭记|辉煌|光辉|璀璨|宏伟|壮丽|百年|千年|万里|当代|现代|全球|世界|全面|系统|专题|主题|发展|创新|变革|趋势|格局|战略|生态|体系|视野|视角|思考|展望|未知|无限|极限|巅峰|超越|重塑|赋能|引领|驱动|筑梦|圆梦|奋进|前行|砥砺|薪火|相传|标杆|旗帜|典范|灯塔|星火|火炬)/g;

const ABSTRACT_TOPIC_MOTTO_EN_RE =
  /^(?:eternal|timeless|monument|spirit|era|journey|chapter|blueprint|mission|legacy|dream|future|vision|explore|exploration|insight|insights|panorama|decoding|power|path|road|story|stories|echo|echoes|legend|epic|miracle|light|evolution|revolution|frontier|wave|deep|dive|guide|overview|modern|contemporary|new|next|global|toward|towards|the|of|in|for|and|to|a|an|with|from|on|our|their)$/i;

function cleanTopicSegment(raw: string): string {
  return raw
    .trim()
    .replace(
      /(?:架构解析|深度解析|全景解析|解析|分析|调研|介绍|简介|汇报|报告|演讲|课件|方案|总结|概述|分享|指南|攻略|巡礼|PPT|演示文稿)$/gi,
      '',
    )
    .replace(
      /\b(?:architecture\s+overview|guide|overview|review|report|presentation|deck|strategy|analysis|pitch|introduction|briefing|summary)\b\s*$/gi,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function formatCoreTopicSegment(segment: string): string {
  if (!segment) return '';
  const cjkCount = (segment.match(/[\u4e00-\u9fff]/g) || []).length;
  const latinCount = (segment.match(/[A-Za-z0-9]/g) || []).length;

  // Never slice mid-word on ASCII/mixed tech titles like "NVIDIA Blackwell" -> "NVIDIA Bla"!
  if (latinCount > 0 && latinCount >= cjkCount) {
    if (segment.length <= 32) return segment;
    const words = segment.split(' ').filter(Boolean);
    let out = '';
    for (const w of words) {
      if (out && out.length + 1 + w.length > 32) break;
      out = out ? `${out} ${w}` : w;
    }
    return out || segment.slice(0, 32).trim();
  }

  return segment.slice(0, 12).trim();
}

function evaluateTopicSegmentSpecificity(segment: string): {
  isAbstractMotto: boolean;
  concreteScore: number;
  residualText: string;
} {
  const cjkChars = segment.match(/[\u4e00-\u9fff]/g) || [];
  const latinWords = segment.match(/[A-Za-z0-9][A-Za-z0-9+.#-]*/g) || [];
  const cjkCount = cjkChars.length;
  const latinLen = latinWords.join('').length;

  if (cjkCount >= latinLen) {
    const mottoMatches = segment.match(ABSTRACT_TOPIC_MOTTO_ZH_RE) || [];
    const residualZh = segment
      .replace(ABSTRACT_TOPIC_MOTTO_ZH_RE, '')
      .replace(/[的之与和及在于为向被把将对从到由让使把所而也了着过\s·•\-—–,，。！？!?()（）【】[\]""''“”‘’]/g, '')
      .trim();
    const concreteLatin = latinWords.filter((w) => !ABSTRACT_TOPIC_MOTTO_EN_RE.test(w));
    const concreteScore = residualZh.length + concreteLatin.join('').length;
    const ratio = concreteScore / Math.max(1, cjkCount + latinLen);
    const isAbstractMotto =
      mottoMatches.length >= 1 &&
      (concreteScore <= 1 || (mottoMatches.length >= 2 && ratio <= 0.25));
    return {
      isAbstractMotto,
      concreteScore,
      residualText: `${residualZh} ${concreteLatin.join(' ')}`.trim(),
    };
  }

  // Single capitalized proper noun/brand (e.g. "Beyond", "Tesla") is concrete, never an abstract motto!
  if (latinWords.length <= 1) {
    return {
      isAbstractMotto: false,
      concreteScore: latinLen + cjkCount,
      residualText: segment,
    };
  }
  const concreteWords = latinWords.filter((w) => !ABSTRACT_TOPIC_MOTTO_EN_RE.test(w));
  const concreteScore = concreteWords.join('').length + cjkCount;
  return {
    isAbstractMotto: concreteWords.length === 0 && cjkCount === 0,
    concreteScore,
    residualText: concreteWords.join(' ').trim(),
  };
}

function countSharedBigrams(a: string, b: string): number {
  const cleanA = a.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  const cleanB = b.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  if (cleanA.length < 2 || cleanB.length < 2) return 0;
  let hits = 0;
  const seen = new Set<string>();
  for (let i = 0; i < cleanA.length - 1; i++) {
    const bg = cleanA.slice(i, i + 2);
    if (!seen.has(bg) && cleanB.includes(bg)) {
      seen.add(bg);
      hits++;
    }
  }
  return hits;
}

export function extractCoreTopicKeyword(rawTitle?: string, contextHint?: string): string {
  if (!rawTitle?.trim()) return '';
  const trimmed = rawTitle.trim();

  // When a deck title uses a primary title:subtitle separator ("永恒的精神丰碑：学习雷锋精神"),
  // evaluate BOTH halves so an abstract/poetic motto before the colon NEVER discards the concrete
  // subject after the colon!
  const colonMatch = trimmed.match(/^(.+?)(?:\s*[：:]\s*|\s*——\s*|\s+[—\-]\s+)(.+)$/);
  if (colonMatch) {
    const leftSeg = cleanTopicSegment(colonMatch[1].split(/[·|｜,，]/)[0] || '');
    const rightSeg = cleanTopicSegment(colonMatch[2].split(/[：:——\-—·|｜,，]/)[0] || '');
    if (leftSeg && rightSeg) {
      const leftInfo = evaluateTopicSegmentSpecificity(leftSeg);
      const rightInfo = evaluateTopicSegmentSpecificity(rightSeg);

      if (leftInfo.isAbstractMotto && !rightInfo.isAbstractMotto && rightInfo.concreteScore >= 2) {
        return formatCoreTopicSegment(rightSeg);
      }
      // If left has weak specificity (mixed poetic motto) while right carries clearly stronger
      // concrete entity overlap with the slide titles / contextHint, prefer the concrete right half.
      if (
        contextHint &&
        !rightInfo.isAbstractMotto &&
        rightInfo.concreteScore >= 2 &&
        rightInfo.concreteScore > leftInfo.concreteScore
      ) {
        const leftHits = countSharedBigrams(leftInfo.residualText || leftSeg, contextHint);
        const rightHits = countSharedBigrams(rightInfo.residualText || rightSeg, contextHint);
        if (rightHits >= leftHits + 2 && leftInfo.concreteScore <= 2) {
          return formatCoreTopicSegment(rightSeg);
        }
      }
      return formatCoreTopicSegment(leftSeg);
    }
  }

  const firstSegment = cleanTopicSegment(trimmed.split(/[：:——\-—·|｜,，]/)[0] || '');
  return formatCoreTopicSegment(firstSegment);
}

const TRAILING_EN_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'from', 'by',
  'and', 'or', 'as', 'into', 'over', 'under', 'across', 'through', 'against',
  'along', 'around', 'inside', 'outside', 'between', 'during', 'near', 'its',
  'their', 'this', 'that', 'is', 'are', 'was', 'were',
]);

function hasPredominantlyLatinBrand(topic: string): boolean {
  const latin = (topic.match(/[A-Za-z]/g) || []).length;
  const cjk = (topic.match(/[\u4e00-\u9fff]/g) || []).length;
  return latin >= 4 && latin >= cjk;
}

function isMuseumOrArtifactTopic(probe: string): boolean {
  return /博物馆|考古|文物|青铜|兵马俑|故宫|敦煌|石窟|壁画|遗址|国宝|陶俑|玉器|museum|artifact|archaeology|relic/i.test(
    probe,
  );
}

function isMusicOrBandTopic(probe: string): boolean {
  return /摇滚|乐队|音乐|歌手|专辑|演唱会|巡演|乐坛|歌坛|金曲|唱作|音乐节|主唱|吉他|民谣|流行乐|交响|古典乐|爵士|hip[- ]?hop|rock\s+band|concert|singer|musician/i.test(
    probe,
  );
}

function isAnimationOrFilmTopic(probe: string): boolean {
  return /动画|动漫|漫画|卡通|喜剧动画|剧集|电影|配音|角色|anime|cartoon|animated\s+series|animation/i.test(
    probe,
  );
}

function isTechOrBusinessTopic(probe: string): boolean {
  if (
    /古城|古镇|文旅|非遗|历史|园林|博物馆|山水|古街|民居|摇滚|乐队|音乐|演唱会|动画|动漫|漫画|卡通|喜剧|电影|heritage|ancient|animation|cartoon|rock\s+band/i.test(
      probe,
    )
  ) {
    return false;
  }
  const hasCjkTech =
    /(?:芯片|算力|大模型|云计算|半导体|机器人|数据中心|新能源|电池|航天|火箭|电动汽车|新能源汽车|金融科技|营收|软件|硬件|服务器|系统架构|技术架构|算力架构|芯片架构)/.test(
      probe,
    );
  // Strictly word-bounded ASCII acronyms/keywords so art words like "moai", "painterly", "detail", "portrait",
  // "mountain", "main" NEVER falsely match "AI"!
  const hasLatinTech =
    /(?:^|[^A-Za-z])(?:GPU|CPU|SaaS|LLM|AIGC|NVIDIA|Blackwell|CUDA|semiconductor|revenue|cloud|datacenter|enterprise|startup|fintech|robotics)(?:[^A-Za-z]|$)/i.test(
      probe,
    ) || /(?:^|[^A-Za-z])AI(?:[^A-Za-z]|$)/.test(probe);
  return hasCjkTech || hasLatinTech;
}

function buildAnchoredChineseTopic(deckTitle?: string, coreTopic?: string): string {
  return (coreTopic || extractCoreTopicKeyword(deckTitle)).trim();
}

function truncateQueryCleanly(input: string, maxChars: number): string {
  const trimmed = input.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return trimmed.slice(0, maxChars).trim();
  let out = '';
  for (const tok of tokens) {
    const candidate = out ? `${out} ${tok}` : tok;
    if (candidate.length > maxChars && out) break;
    out = candidate;
  }
  return out || trimmed.slice(0, maxChars).trim();
}

export function cleanImageSearchQuery(raw: string, deckTitle?: string): string {
  const cleaned = (raw || '')
    .replace(
      /\b(?:ultra[- ]detailed|hyper[- ]realistic|cinematic|dramatic|low[- ]key|high[- ]key|editorial|professional|award[- ]winning|photorealistic|8k|4k|uhd|hdr|octane|unreal engine|ray[- ]tracing|studio lighting|rim lighting|soft lighting|spotlighting|bokeh|depth of field|no text|strictly no text|no letters|no words|no numbers|no watermark|no logos|clean negative space|left negative space|right negative space|matte charcoal|obsidian background|dark background|white background|transparent background|isolated on|national geographic style|apple keynote|wallpaper\*?|presentation|slide backdrop|wide 16:9|16:9 widescreen|3:4 vertical|showcasing|featuring|depicting|nestled|cascading|veiling|gracefully|softly|gently|serene|tranquil|intricate|luminous|sweeping|evoking|refined|timeless|atmospheric|photograph of|photo of|image of|view of|close[- ]up of|looking down across)\b/gi,
      ' ',
    )
    .replace(/["""''()（）【】[\]<>]/g, ' ')
    .replace(/[,;，；。！？!?:：|/]+/g, ' ')
    .replace(/(?<!\d)\.+(?!\d)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const words = cleaned.split(' ').filter(Boolean);
  // Keep search queries concise and high-signal (search engines perform badly on 40-word AI prompts!)
  const hasCjk = /[\u4e00-\u9fff]/.test(cleaned);
  const deckHasCjk = Boolean(deckTitle && /[\u4e00-\u9fff]/.test(deckTitle));
  const rawShortTopic = extractCoreTopicKeyword(deckTitle);
  const shortTopic = buildAnchoredChineseTopic(deckTitle, rawShortTopic);

  let concise = '';
  if (hasCjk) {
    concise = truncateQueryCleanly(cleaned, 34);
  } else {
    const trimmedWords = words.slice(0, 6);
    while (
      trimmedWords.length > 1 &&
      TRAILING_EN_STOPWORDS.has(trimmedWords[trimmedWords.length - 1].toLowerCase())
    ) {
      trimmedWords.pop();
    }
    while (
      trimmedWords.length > 1 &&
      TRAILING_EN_STOPWORDS.has(trimmedWords[0].toLowerCase())
    ) {
      trimmedWords.shift();
    }
    concise = trimmedWords.join(' ').trim();
  }

  // Avoid broken Chinese + long English AI-prompt Frankensentences ("阆中古城 Aerial Langzhong Ancient City"
  // or "Beyond Moody wide shot") when a predominantly-Chinese cultural/music/animation deck supplies an English
  // AI art prompt — while preserving genuine English product/tech queries (e.g. "NVIDIA Blackwell GPU chip")!
  const isDeckTech = isTechOrBusinessTopic(deckTitle || '');
  if (
    deckHasCjk &&
    !hasCjk &&
    concise.length > 0 &&
    shortTopic.length >= 2 &&
    !isDeckTech &&
    (!hasPredominantlyLatinBrand(rawShortTopic) || /[\u4e00-\u9fff]/.test(shortTopic))
  ) {
    const lowerRaw = (raw || '').toLowerCase();
    const deckProbe = `${deckTitle || ''} ${raw}`;
    let sceneCue = '实景 摄影';
    if (isMusicOrBandTopic(deckProbe)) {
      sceneCue = /\b(?:concert|stadium|stage|crowd|live|spotlight)\b/.test(lowerRaw)
        ? '演唱会 舞台 现场'
        : /\b(?:vinyl|album|studio|guitar|record|mixing)\b/.test(lowerRaw)
          ? '专辑 吉他 演出'
          : '摇滚 演唱会 现场';
    } else if (isAnimationOrFilmTopic(deckProbe)) {
      sceneCue = /\b(?:sunset|ocean|beach|underwater|reef)\b/.test(lowerRaw)
        ? '动画 海洋 剧照'
        : '动画 经典 剧照';
    } else if (/\b(?:artifact|bronze|sculpture|jade|ceramic|mask|relic)\b/.test(lowerRaw)) {
      sceneCue = '青铜 文物 实拍';
    } else if (/\b(?:night|dusk|twilight|lantern|evening)\b/.test(lowerRaw)) {
      sceneCue = '夜景';
    } else if (/\b(?:aerial|bird|panorama|river|mountain|skyline|cityscape)\b/.test(lowerRaw)) {
      sceneCue = '全景 航拍';
    } else if (/\b(?:alley|street|lane|courtyard|house|roof|eave|tile)\b/.test(lowerRaw)) {
      sceneCue = '古街 建筑';
    } else if (/\b(?:temple|pavilion|tower|hall|palace|museum|gate|bridge)\b/.test(lowerRaw)) {
      sceneCue = '地标 建筑';
    }
    return `${shortTopic} ${sceneCue}`.trim();
  }

  if (deckTitle?.trim() && shortTopic.length >= 2 && concise) {
    const conciseLower = concise.toLowerCase();
    const shortLower = shortTopic.toLowerCase();
    const conciseWordSet = new Set(conciseLower.split(/\s+/).filter(Boolean));
    const shortWords = shortTopic
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !TRAILING_EN_STOPWORDS.has(w.toLowerCase()));
    const alreadyAnchored =
      conciseLower.includes(shortLower) ||
      (shortWords.length > 0 && shortWords.every((w) => conciseLower.includes(w.toLowerCase()))) ||
      (!deckHasCjk && shortWords.some((w) => w.length >= 4 && conciseWordSet.has(w.toLowerCase())));
    if (!alreadyAnchored) {
      const prefix = shortTopic
        .split(/\s+/)
        .slice(0, 3)
        .filter((w) => !conciseWordSet.has(w.toLowerCase()))
        .join(' ')
        .trim();
      const merged = prefix ? `${prefix} ${concise}`.trim() : concise;
      concise = /[\u4e00-\u9fff]/.test(merged)
        ? truncateQueryCleanly(merged, 38)
        : merged.split(/\s+/).slice(0, 7).join(' ').trim();
    }
  }

  return concise || shortTopic || (deckTitle || '').trim().slice(0, 24);
}

export const EXPLICIT_NIGHT_OR_DUSK_RE =
  /(?:夜景|夜游|夜色|灯光|灯光秀|灯火|夜晚|不夜城|夜市|华灯|黄昏|日落|夕阳|晚霞|暮色|\b(?:dusk|night|nightscape|nighttime|twilight|sunset|lanterns?|evening)\b)/i;

const STRIP_ZH_NIGHT_TERMS_RE = /(?:夜景|夜游|夜色|灯光秀|灯火|夜晚|黄昏|暮色)/g;

/**
 * Builds a clean, native-language, high-signal real-world photography query for a slide or panel,
 * avoiding raw English AI art prompts on Chinese decks and ensuring distinct, domain-accurate scenes across slides.
 */
export function buildSlideRealPhotoQuery(params: {
  deckTitle: string;
  slideTitle?: string;
  itemTitle?: string;
  itemTitles?: string[];
  visualPrompt?: string;
  archetype?: string;
  language?: 'zh-CN' | 'en-US';
  slotIndex?: number;
  panelKind?: 'split-panel' | 'framed-photo' | 'card-photo' | 'backdrop';
  harmonizeTheme?: 'none' | 'dark' | 'light';
}): string {
  const {
    deckTitle,
    slideTitle = '',
    itemTitle = '',
    itemTitles = [],
    visualPrompt = '',
    archetype = '',
    language = 'zh-CN',
    slotIndex = 0,
    panelKind = 'framed-photo',
    harmonizeTheme = 'none',
  } = params;
  const isLightTheme = harmonizeTheme === 'light';
  const explicitNightTitle = EXPLICIT_NIGHT_OR_DUSK_RE.test(`${deckTitle} ${slideTitle}`);
  const safeVisualPromptForLight =
    isLightTheme && !explicitNightTitle
      ? visualPrompt.replace(STRIP_ZH_NIGHT_TERMS_RE, ' ')
      : visualPrompt;

  const titleProbe = `${deckTitle} ${slideTitle}`;
  const combinedProbe = `${deckTitle} ${slideTitle} ${visualPrompt}`;
  const isZh = language === 'zh-CN' || /[\u4e00-\u9fff]/.test(titleProbe);
  const rawCoreTopic = extractCoreTopicKeyword(deckTitle, slideTitle) || extractCoreTopicKeyword(slideTitle);
  const coreTopic = isZh ? buildAnchoredChineseTopic(deckTitle, rawCoreTopic) : rawCoreTopic;
  const isMuseum = isMuseumOrArtifactTopic(combinedProbe);
  const isAnimation = isAnimationOrFilmTopic(titleProbe);
  // Check tech classification strictly on deckTitle + slideTitle (not English AI art adjectives in visualPrompt!)
  const isTech = isTechOrBusinessTopic(titleProbe);
  const isTechLatinBrand = hasPredominantlyLatinBrand(rawCoreTopic) && (isTech || !/[\u4e00-\u9fff]/.test(coreTopic));

  const sanitizeSubject = (raw: string): string =>
    raw
      .replace(/^\d+(?:\.\d+)?\s*(?:[%％+＋xX倍年条座万亿个项期件尊]|km²?|m)\s*/g, '')
      .replace(/^(?:第[一二三四五六七八九十\d]+[章部分节维度步阶段座条个项]?|核心|四大|三大|五大|全景|探索|步入|启程|走进|对话|解锁|解码)\s*/g, '')
      .split(/[：:——\-—·|｜,，。！？]/)[0]
      .trim()
      .slice(0, isZh ? 14 : 32);

  // Abstract/metaphorical Chinese phrases (e.g. "井字棋盘格局" -> "井" triggers wells & ceiling caissons!)
  // should NEVER be preferred over concrete landmarks/entities or clean scene descriptors.
  const ABSTRACT_OR_AMBIGUOUS_ZH_RE =
    /(?:价值|维度|策略|优势|趋势|方案|总结|格局|棋盘|文脉|烟火|通达|史诗|巡礼|回响|图景|气象|魅力|基因|赋能|重构|跃迁|升级|协同|体系|机制|方法论|印记|传奇|征程|演进|设定|起源|内核|致敬|重温)/;

  if (isZh && !isTechLatinBrand && !isTech) {
    // 1) Animation / Comic / Film topics -> generic animated still cues
    if (isAnimation) {
      if (archetype === 'hero-cover') {
        return `${coreTopic} 动画 经典 场景`.trim();
      }
      if (archetype === 'closing-cta') {
        return `${coreTopic} 动画 剧照 高清`.trim();
      }
      const animCues = ['动画 剧照 角色', '经典 剧照 画面', '动画 经典 场景'];
      return `${coreTopic} ${animCues[Math.abs(slotIndex) % animCues.length]}`.trim();
    }

    // 2) Specific card photo inside a Bento/pillar card -> combine core topic + concrete subject
    if (itemTitle.trim()) {
      const subj = sanitizeSubject(itemTitle);
      if (subj.length >= 2 && !coreTopic.includes(subj) && !ABSTRACT_OR_AMBIGUOUS_ZH_RE.test(subj)) {
        return `${coreTopic} ${subj} 实景`.trim();
      }
      if (subj.length >= 2 && !coreTopic.includes(subj)) {
        // Fallback for compound card title like "73条街巷 井字棋盘格局" -> keep concrete prefix before space
        const concreteWord = subj.split(/\s+/).find((w) => w.length >= 2 && !ABSTRACT_OR_AMBIGUOUS_ZH_RE.test(w));
        if (concreteWord) return `${coreTopic} ${concreteWord} 实景`.trim();
      }
    }

    // 3) Museum / Archaeology / Artifact topics -> honor visualPrompt or generic museum/artifact cues
    if (isMuseum) {
      const vpLower = visualPrompt.trim();
      const wantsNightM = isLightTheme
        ? explicitNightTitle
        : EXPLICIT_NIGHT_OR_DUSK_RE.test(`${vpLower} ${deckTitle} ${slideTitle}`);
      if (archetype === 'hero-cover') {
        return `${coreTopic} 博物馆 文物 镇馆之宝${wantsNightM ? ' 夜景' : ''}`.trim();
      }
      if (archetype === 'closing-cta') {
        if (isLightTheme && !explicitNightTitle) {
          return `${coreTopic} 博物馆 新馆 建筑 实景`.trim();
        }
        return `${coreTopic} 博物馆 新馆 建筑 夜景`.trim();
      }
      if (vpLower && /[\u4e00-\u9fff]/.test(vpLower)) {
        const cleanedVp = cleanImageSearchQuery(vpLower, deckTitle);
        if (cleanedVp.length >= coreTopic.length + 2) {
          return cleanedVp;
        }
      }
      const artifactItem = itemTitles
        .map((t) => sanitizeSubject(t))
        .find((t) => t.length >= 2 && !coreTopic.includes(t) && !ABSTRACT_OR_AMBIGUOUS_ZH_RE.test(t));
      if (artifactItem) {
        return `${coreTopic} ${artifactItem} 文物`.trim();
      }
      const museumCues = ['青铜 文物 博物馆', '展厅 瑰宝 实拍', '博物馆 建筑 实景'];
      return `${coreTopic} ${museumCues[Math.abs(slotIndex) % museumCues.length]}`.trim();
    }

    // 3) Hero Cover -> iconic wide/panoramic landmark view of core topic (preserving night/dusk lighting cues ONLY when explicitly requested)
    if (archetype === 'hero-cover') {
      const wantsNight = isLightTheme
        ? explicitNightTitle
        : EXPLICIT_NIGHT_OR_DUSK_RE.test(`${visualPrompt} ${deckTitle} ${slideTitle}`);
      const moodSuffix = wantsNight ? '夜景' : '实景';
      // Extract concrete river/mountain/landmark cue from slideTitle or visualPrompt (e.g. "嘉陵江畔的..." -> "嘉陵江")
      const geoMatch = `${safeVisualPromptForLight} ${slideTitle}`.match(
        /([\u4e00-\u9fff]{2,4}(?:江|河|湖|山|岛|湾|谷|峰|海|城|塔|楼|桥|寺|宫|殿))/,
      );
      if (geoMatch?.[1] && !coreTopic.includes(geoMatch[1])) {
        return `${coreTopic} ${geoMatch[1]} ${moodSuffix}`.trim();
      }
      const titleCue = sanitizeSubject(slideTitle.split(/[：:]/)[1] || '');
      if (titleCue.length >= 2 && titleCue.length <= 8 && !ABSTRACT_OR_AMBIGUOUS_ZH_RE.test(titleCue) && !/简介|总览|报告/.test(titleCue)) {
        return `${coreTopic} ${titleCue} ${moodSuffix}`.trim();
      }
      return wantsNight
        ? `${coreTopic} 夜景 全景 摄影`.trim()
        : `${coreTopic} 全景 实景 摄影`.trim();
    }

    // 4) Closing CTA -> scenic vista distinct from cover (harmonized with light vs dark polarity!)
    if (archetype === 'closing-cta') {
      const vpCloseMatch = safeVisualPromptForLight.match(
        isLightTheme && !explicitNightTitle
          ? /([\u4e00-\u9fff]{2,5}(?:新馆|博物馆|建筑|古街|老街|江景|城楼|塔|桥|广场|地标))/
          : /([\u4e00-\u9fff]{2,5}(?:新馆|博物馆|建筑|古街|老街|江景|城楼|塔|桥|广场|地标|夜景))/,
      );
      if (vpCloseMatch?.[1] && !coreTopic.includes(vpCloseMatch[1])) {
        if (isLightTheme && !explicitNightTitle) {
          return `${coreTopic} ${vpCloseMatch[1]} 实景`.trim();
        }
        const hasNight = /夜景/.test(vpCloseMatch[1]);
        return `${coreTopic} ${vpCloseMatch[1]}${hasNight ? '' : ' 夜景'}`.trim();
      }
      if (isLightTheme && !explicitNightTitle) {
        return `${coreTopic} 航拍 全景 风光`.trim();
      }
      return `${coreTopic} 黄昏 夜景 风光`.trim();
    }

    // 5) Interior visual panel -> prefer Chinese visualPrompt or concrete landmark item
    if (visualPrompt.trim() && /[\u4e00-\u9fff]/.test(visualPrompt)) {
      return cleanImageSearchQuery(visualPrompt, deckTitle);
    }

    const concreteItem = itemTitles
      .map((t) => sanitizeSubject(t))
      .find((t) => t.length >= 2 && !coreTopic.includes(t) && !ABSTRACT_OR_AMBIGUOUS_ZH_RE.test(t));
    if (concreteItem) {
      return `${coreTopic} ${concreteItem} 实景`.trim();
    }

    const isHistoricTownTopic = /(?:古城|古镇|古村|老街|历史街区)/.test(`${coreTopic} ${slideTitle}`);
    const fallbackCues =
      panelKind === 'backdrop'
        ? isLightTheme && !explicitNightTitle
          ? ['全景 风光', '地标 建筑 风光', '航拍 风光 摄影']
          : ['全景 风光', '地标 建筑 风光', '黄昏 夜景 风光']
        : isHistoricTownTopic
          ? ['地标 古建筑 风光', '经典 建筑 风光', '古街 建筑 风光', '全景 风光 摄影']
          : ['地标 建筑 风光', '实景 风光 摄影', '经典 景观 实景', '全景 摄影'];
    const cue = fallbackCues[Math.abs(slotIndex) % fallbackCues.length];
    return `${coreTopic} ${cue}`.trim();
  }

  // Tech / Latin-brand / English decks: preserve concrete technical/domain keywords cleanly!
  if (itemTitle.trim()) {
    const subj = sanitizeSubject(itemTitle);
    if (subj.length >= 2) {
      return cleanImageSearchQuery(`${coreTopic} ${subj}`, deckTitle);
    }
  }
  if (visualPrompt.trim()) {
    return cleanImageSearchQuery(visualPrompt, deckTitle);
  }
  if (isTech && isZh) {
    const techCues = ['硬件 科技 实拍', '数据中心 架构', '产品 实景'];
    return `${coreTopic} ${techCues[Math.abs(slotIndex) % techCues.length]}`.trim();
  }
  if (archetype === 'closing-cta') {
    return isTech
      ? `${coreTopic} technology future hardware`.trim()
      : isLightTheme && !explicitNightTitle
        ? `${coreTopic} scenic architecture daylight panorama photography`.trim()
        : `${coreTopic} dusk night architecture photography`.trim();
  }
  return isTech ? `${coreTopic} hardware technology`.trim() : `${coreTopic} real photography`.trim();
}

const QUERY_NOISE_TOKENS = new Set([
  '实景', '实拍', '摄影', '高清', '大图', '照片', '图片',
  'real', 'photo', 'photography', 'editorial',
]);

function extractQuerySubjectTokens(query: string): string[] {
  const cleaned = query
    .replace(/[：:——\-—·|｜,，。！？"""''()（）【】[\]]/g, ' ')
    .trim();
  const tokens: string[] = [];
  for (const raw of cleaned.split(/\s+/)) {
    const part = raw.trim();
    if (!part || part.length < 2) continue;
    const lower = part.toLowerCase();
    if (QUERY_NOISE_TOKENS.has(lower) || TRAILING_EN_STOPWORDS.has(lower)) continue;
    tokens.push(lower);
  }
  return Array.from(new Set(tokens));
}

function computeQueryRelevanceAdjustment(
  query: string,
  title: string,
  url: string,
): { delta: number; matchedCount: number; secondaryMatched: number; hasSecondary: boolean; primaryMatched: boolean } {
  const subjectTokens = extractQuerySubjectTokens(query);
  if (subjectTokens.length === 0) {
    return { delta: 0, matchedCount: 0, secondaryMatched: 0, hasSecondary: false, primaryMatched: true };
  }
  let decodedUrl = url;
  try {
    decodedUrl = decodeURIComponent(url);
  } catch {
    // keep raw url
  }
  const haystack = `${title} ${decodedUrl}`.toLowerCase();
  const titleLower = title.toLowerCase();
  const primary = subjectTokens[0];
  const primaryStem = /^[\u4e00-\u9fff]{4,}$/.test(primary) ? primary.slice(0, 2) : primary;
  const primaryMatched = haystack.includes(primary) || haystack.includes(primaryStem);

  const secondaryTokens = subjectTokens.slice(1);
  let secondaryMatched = 0;
  for (const tok of secondaryTokens) {
    if (haystack.includes(tok)) secondaryMatched++;
  }
  const matchedCount = (primaryMatched ? 1 : 0) + secondaryMatched;

  // Strong match on both primary subject AND specific scene/modifier keywords (e.g. "阆中古城" + "夜景"/"街巷")
  if (primaryMatched && secondaryMatched >= 1) {
    const base = titleLower.includes(primary) ? 24 : 18;
    const extra = Math.min(14, secondaryMatched * 8);
    return {
      delta: base + extra,
      matchedCount,
      secondaryMatched,
      hasSecondary: secondaryTokens.length > 0,
      primaryMatched: true,
    };
  }
  if (primaryMatched) {
    return {
      delta: titleLower.includes(primary) || titleLower.includes(primaryStem) ? 10 : 5,
      matchedCount,
      secondaryMatched: 0,
      hasSecondary: secondaryTokens.length > 0,
      primaryMatched: true,
    };
  }
  // If title is non-empty and misses the primary subject completely (e.g. "什么是藻井" for "阆中古城" or "Blackwell Hotel" for "NVIDIA Blackwell")
  if (titleLower.trim().length >= 3) {
    return {
      delta: matchedCount === 0 ? -42 : -26,
      matchedCount,
      secondaryMatched,
      hasSecondary: secondaryTokens.length > 0,
      primaryMatched: false,
    };
  }
  return {
    delta: -10,
    matchedCount,
    secondaryMatched,
    hasSecondary: secondaryTokens.length > 0,
    primaryMatched: false,
  };
}

export function isBlockedCandidate(url: string, title: string): boolean {
  if (!isSafePublicHttpUrl(url)) return true;
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return true;
  }
  if (WATERMARK_HOST_RE.test(host)) return true;
  if (BAD_URL_PATTERN_RE.test(url)) return true;
  // Unwrap Baidu image-proxy URLs (e.g. gimg2.baidu.com/image_search/src=http%3A%2F%2Fimg.alicdn.com...)
  // so blocked e-commerce/stock/watermark origin hosts cannot sneak past WATERMARK_HOST_RE!
  if (/(?:^|\.)(?:gimg\d*|img\d*)\.baidu\.com$/i.test(host) || /\/image_search\/.*src=/i.test(url)) {
    const srcMatch = url.match(/(?:[/?&]|^)src=([^&]+)/i);
    if (srcMatch?.[1]) {
      try {
        let innerUrl = decodeURIComponent(srcMatch[1]);
        if (innerUrl.startsWith('//')) innerUrl = `https:${innerUrl}`;
        if (BAD_URL_PATTERN_RE.test(innerUrl)) return true;
        const innerHost = new URL(innerUrl).hostname.toLowerCase();
        if (WATERMARK_HOST_RE.test(innerHost)) return true;
      } catch {
        // ignore malformed embedded src
      }
    }
  }
  if (JUNK_TITLE_RE.test(title)) return true;
  return false;
}

function computeDimensionOrientationBonus(
  width: number | undefined,
  height: number | undefined,
  orientation: ImageOrientation,
): number {
  if (!width || !height || width <= 0 || height <= 0) return 0;
  let bonus = 0;
  const minSide = Math.min(width, height);
  if (minSide >= 700) bonus += 12;
  else if (minSide >= 450) bonus += 6;
  else if (minSide < 260) bonus -= 24;

  const ar = width / height;
  if (ar > 3.6 || ar < 0.28) bonus -= 30;

  if (orientation === 'landscape') {
    if (ar >= 1.3 && ar <= 2.2) bonus += 16;
    else if (ar < 0.95) bonus -= 18;
  } else if (orientation === 'portrait') {
    if (ar >= 0.52 && ar <= 0.92) bonus += 14;
    else if (ar > 1.45) bonus -= 12;
  } else if (orientation === 'square') {
    if (ar >= 0.72 && ar <= 1.38) bonus += 14;
    else if (ar > 1.9 || ar < 0.5) bonus -= 12;
  }
  return bonus;
}

export function scoreCandidate(
  cand: Omit<WebImageResult, 'score'>,
  orientation: ImageOrientation,
  rankIdx: number,
  query = '',
  harmonizeTheme: 'none' | 'dark' | 'light' = 'none',
): number {
  let score = Math.max(10, 62 - rankIdx * 3.5);
  const rel = query
    ? computeQueryRelevanceAdjustment(query, cand.title, cand.url)
    : { delta: 0, matchedCount: 1, secondaryMatched: 0, hasSecondary: false, primaryMatched: true };
  score += rel.delta;

  // Avoid double-counting Wikimedia in both PREFERRED_EDITORIAL_HOST_RE and source==='wikimedia',
  // and only grant full Wikimedia/editorial bonuses when the image matches the requested scene!
  const queryTokens = query ? extractQuerySubjectTokens(query) : [];
  const hasLatinPrimaryWithCjkContext =
    queryTokens.length >= 2 &&
    /^[a-z0-9-]+$/i.test(queryTokens[0]) &&
    queryTokens.slice(1).some((t) => /[\u4e00-\u9fff]/.test(t));

  if (cand.source === 'wikimedia') {
    if (!rel.primaryMatched) score -= 14;
    else if (!rel.hasSecondary || rel.secondaryMatched >= 1) score += 10;
    else if (hasLatinPrimaryWithCjkContext) score -= 28;
    else score -= 4;
  } else if (PREFERRED_EDITORIAL_HOST_RE.test(cand.host)) {
    score += rel.primaryMatched ? 14 : 2;
  }

  // Penalize English-only false-homonym matches when a Chinese-anchored Latin topic (e.g. "Beyond 乐队 演唱会")
  // hits a candidate matching ONLY the generic English word ("Beyond") with zero secondary topical match!
  if (hasLatinPrimaryWithCjkContext && rel.primaryMatched && rel.secondaryMatched === 0) {
    const candHaystack = `${cand.title} ${cand.url}`;
    const hasCjkInCand = /[\u4e00-\u9fff]/.test(candHaystack);
    if (!hasCjkInCand) {
      score -= 24;
    }
  }

  // Penalize military/DVIDS catalog photos when the query is NOT military/defense
  if (
    query &&
    !/(?:军|兵|部队|军演|国防|army|military|navy|air\s*force|soldier|defense)/i.test(query) &&
    /(?:\b\d{6}-[A-Z]-[A-Z0-9]{4,}-\d{3}\b|\b(?:u\.?s\.?\s*army|military\s+exercise)\b)/i.test(
      `${cand.title} ${cand.url}`,
    )
  ) {
    score -= 48;
  }
  // Penalize generic daytime park/lawn/pathway photos when the query asks for museum architecture, artifacts, or night scenes!
  if (
    query &&
    /(?:博物馆|新馆|建筑|夜景|文物|青铜|展厅|architecture|museum|night|bronze|artifact)/i.test(query) &&
    /(?:草坪|公园|绿地|小路|草地|林荫|lawn|grass|park\s+path|garden\s+lawn|trees\s+and\s+grass)/i.test(
      `${cand.title} ${cand.url}`,
    ) &&
    !/(?:草坪|公园|lawn|park)/i.test(query)
  ) {
    score -= 22;
  }
  // Deprioritize UGC/social-feed hosts that frequently stamp corner "@author" / WeChat "公众号" watermarks
  if (/(?:^|\.)(?:pics\d*\.baidu\.com|b\d+\.bdstatic\.com|bkimg\.cdn\.bcebos\.com|pic[a-z0-9]*\.zhimg\.com|wx\d+\.sinaimg\.cn|mmbiz\.qpic\.cn)$/i.test(cand.host)) {
    score -= 12;
  }
  // Slightly deprioritize wallpaper aggregators so genuine museum/editorial/documentary sources win first
  if (/wallpaper/i.test(cand.host)) {
    score -= 10;
  }
  if (cand.source === 'bing') score += 6;

  // Mild generic editorial/scenic photography signal (split daylight/general scenic vs dusk/night cues by theme polarity)
  if (rel.primaryMatched) {
    const queryWantsNight = EXPLICIT_NIGHT_OR_DUSK_RE.test(query);
    const hasDaylightOrScenicCue = /(?:风光摄影|摄影部落|航拍|全景|晨雾|地标|skyline|panorama|aerial|morning mist|daylight)/i.test(
      cand.title,
    );
    const hasDuskOrNightCue = /(?:黄昏|日落|夜景|夜游|夜色|灯光秀|夕阳|晚霞|golden hour|sunset|twilight|\bnight\s*view\b|\bnightscape\b)/i.test(
      cand.title,
    );
    const hasExplicitNightTitle = /(?:夜景|夜游|夜色|灯光秀|\bnight\s*view\b|\bnightscape\b|\bnighttime\b)/i.test(
      cand.title,
    );
    const isDemotedNightOnLight = harmonizeTheme === 'light' && !queryWantsNight && hasExplicitNightTitle;
    if (isDemotedNightOnLight) {
      score -= 8;
    } else if (hasDaylightOrScenicCue) {
      score += 6;
    } else if (hasDuskOrNightCue && (harmonizeTheme === 'dark' || harmonizeTheme === 'none' || queryWantsNight)) {
      score += 6;
    }
  }

  score += computeDimensionOrientationBonus(cand.width, cand.height, orientation);

  // Slight preference for direct JPEG/PNG URLs over obscure query proxies
  if (/\.(?:jpe?g|png)(?:$|\?)/i.test(cand.url)) score += 4;
  return score;
}

async function searchBingImages(
  query: string,
  orientation: ImageOrientation,
  limit = 14,
  harmonizeTheme: 'none' | 'dark' | 'light' = 'none',
): Promise<WebImageResult[]> {
  try {
    let qft = '+filterui:imagesize-large';
    if (orientation === 'landscape') qft += '+filterui:aspect-wide';
    else if (orientation === 'portrait') qft += '+filterui:aspect-tall';
    // Note: intentionally skip +filterui:aspect-square on Bing because it starves landmark queries
    // and forces off-topic square diagrams/ceilings; cover-cropping 4:3/3:4 photos looks much cleaner.

    const endpoint = `https://www.bing.com/images/async?q=${encodeURIComponent(query)}&first=0&count=${Math.min(20, limit + 6)}&mmasync=1&qft=${encodeURIComponent(qft)}`;
    const res = await fetch(endpoint, {
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const out: WebImageResult[] = [];
    const matches = html.matchAll(/class="iusc"[^>]*?\bm="([^"]+)"/g);
    let rank = 0;
    for (const m of matches) {
      try {
        const parsed = JSON.parse(decodeHtmlEntities(m[1])) as {
          murl?: string;
          turl?: string;
          t?: string;
        };
        const murl = (parsed.murl || '').trim();
        const turl = (parsed.turl || '').trim() || undefined;
        const title = (parsed.t || '').trim();
        if (!murl || isBlockedCandidate(murl, title)) continue;
        const host = normalizeDisplayHost(murl);
        // Extract dimension hints embedded in filename/URL like w1920_h1080 or 1200x800
        let width: number | undefined;
        let height: number | undefined;
        const whMatch =
          murl.match(/[/_-]w(\d{3,4})[/_-]?h(\d{3,4})/i) ||
          murl.match(/(\d{3,4})x(\d{3,4})/);
        if (whMatch) {
          width = Number(whMatch[1]);
          height = Number(whMatch[2]);
        }
        const base = {
          url: murl,
          thumbUrl: toReachableBingThumbUrl(turl),
          title,
          source: 'bing' as const,
          host,
          width,
          height,
        };
        out.push({ ...base, score: scoreCandidate(base, orientation, rank++, query, harmonizeTheme) });
        if (out.length >= limit) break;
      } catch {
        // skip malformed item
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function searchBaiduImages(
  query: string,
  orientation: ImageOrientation,
  limit = 12,
  harmonizeTheme: 'none' | 'dark' | 'light' = 'none',
): Promise<WebImageResult[]> {
  try {
    const endpoint = `https://image.baidu.com/search/acjson?tn=resultjson_com&ipn=rj&ct=201326592&fp=result&word=${encodeURIComponent(query)}&pn=0&rn=${Math.min(20, limit + 6)}`;
    const res = await fetch(endpoint, {
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: 'https://image.baidu.com/',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return [];
    const text = await res.text();
    let parsed: {
      data?: Array<{
        width?: number;
        height?: number;
        fromPageTitleEnc?: string;
        thumbURL?: string;
        middleURL?: string;
        hoverURL?: string;
        replaceUrl?: Array<{ ObjURL?: string }>;
      }>;
    };
    try {
      parsed = JSON.parse(text);
    } catch {
      return [];
    }
    const out: WebImageResult[] = [];
    let rank = 0;
    for (const item of parsed.data || []) {
      const objUrl = item.replaceUrl?.[0]?.ObjURL?.trim();
      const candUrl = (objUrl || item.hoverURL || item.middleURL || item.thumbURL || '').trim();
      const thumbUrl = (item.thumbURL || item.middleURL || '').trim() || undefined;
      const title = (item.fromPageTitleEnc || '').trim();
      if (!candUrl || isBlockedCandidate(candUrl, title)) continue;
      const w = Number(item.width) || undefined;
      const h = Number(item.height) || undefined;
      if (w && h && Math.min(w, h) < 220) continue;
      const host = normalizeDisplayHost(candUrl);
      const base = {
        url: candUrl,
        thumbUrl: thumbUrl && isSafePublicHttpUrl(thumbUrl) ? thumbUrl : undefined,
        title,
        source: 'baidu' as const,
        host,
        width: w,
        height: h,
      };
      out.push({ ...base, score: scoreCandidate(base, orientation, rank++, query, harmonizeTheme) });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

const WIKIMEDIA_UA = 'SlideCraftAI/1.0 (https://slidecraft.local; contact@slidecraft.local)';

function toConciseWikimediaQueries(rawQuery: string): string[] {
  const stripped = rawQuery
    .replace(
      /(?:实景摄影|高清实拍|实景|实拍|摄影|高清|大图|照片|图片|photography|photo|editorial|high[- ]?res|hd)/gi,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = stripped.split(' ').filter((t) => t.length >= 2);
  const queries: string[] = [];
  if (tokens.length >= 3 && !/[\u4e00-\u9fff]/.test(stripped)) {
    // For English queries (e.g. "NVIDIA Blackwell GPU"), keep 3 tokens so Wikimedia doesn't match "Blackwell Hotel"!
    queries.push(`${tokens[0]} ${tokens[1]} ${tokens[2]}`);
    queries.push(`${tokens[0]} ${tokens[1]}`);
  } else if (tokens.length >= 3) {
    // For Chinese multi-token queries (e.g. "三星堆 博物馆 新馆 建筑 夜景"), preserve specific architectural/artifact/lighting
    // modifiers instead of truncating blindly to bare "三星堆 博物馆" (which returns a daytime park lawn photo)!
    const t0 = tokens[0];
    const t1 = tokens[1];
    const t2 = tokens[2];
    const t3 = tokens[3];
    queries.push(`${t0} ${t1} ${t2}`);
    if (t3 && t3 !== t2) {
      queries.push(`${t0} ${t2} ${t3}`);
    } else if (/^(?:博物馆|遗址|景区|古城|古镇)$/.test(t1)) {
      queries.push(`${t0} ${t2}`);
    }
    const hasSpecificSceneMod = tokens
      .slice(2)
      .some((tk) => /(?:新馆|建筑|夜景|外观|展厅|文物|青铜|黄昏|灯光)/.test(tk));
    if (!hasSpecificSceneMod) {
      queries.push(`${t0} ${t1}`);
    }
  } else if (tokens.length === 2) {
    const t0 = tokens[0];
    const t1 = tokens[1];
    const t1NoOrdinal = t1.replace(/^(?:第?[一二三四五六七八九十\d]+[号代期件座尊]|No\.?\d+)/i, '').trim();
    queries.push(`${t0} ${t1}`);
    if (t1NoOrdinal.length >= 2 && t1NoOrdinal !== t1) {
      queries.push(`${t0} ${t1NoOrdinal}`);
    }
  } else if (tokens.length === 1) {
    const single = tokens[0];
    queries.push(single);
    // Split unspaced Chinese compounds like "三星堆青铜文明" -> "三星堆 青铜文明" / "三星堆"
    if (/^[\u4e00-\u9fff]{5,}$/.test(single)) {
      const splitMatch = single.match(/^([\u4e00-\u9fff]{2,4}?)(博物馆|遗址|青铜|黄金|文明|文化|建筑|风景|雕塑|文物|全景|介绍)/);
      if (splitMatch && splitMatch[1].length >= 2) {
        const suffix = single.slice(splitMatch[1].length);
        queries.push(`${splitMatch[1]} ${suffix}`);
        if (splitMatch[2] && suffix !== splitMatch[2]) {
          queries.push(`${splitMatch[1]}${splitMatch[2]}`);
        }
        if (!/(?:新馆|建筑|外观|展厅)$/.test(single)) {
          queries.push(splitMatch[1]);
        }
      } else {
        queries.push(single.slice(0, 3));
      }
    }
  } else if (rawQuery.trim()) {
    queries.push(rawQuery.trim());
  }
  return Array.from(new Set(queries));
}

async function queryWikimediaOnce(
  wikiQuery: string,
  orientation: ImageOrientation,
  limit: number,
  originalQuery: string,
  harmonizeTheme: 'none' | 'dark' | 'light' = 'none',
): Promise<WebImageResult[]> {
  const endpoint = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(wikiQuery)}&gsrnamespace=6&gsrlimit=${Math.min(12, limit + 4)}&prop=imageinfo&iiprop=url|size|mime&iiurlwidth=1280&format=json`;
  const res = await fetch(endpoint, {
    headers: { 'User-Agent': WIKIMEDIA_UA },
    signal: AbortSignal.timeout(4500),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    query?: {
      pages?: Record<
        string,
        {
          title?: string;
          imageinfo?: Array<{
            url?: string;
            thumburl?: string;
            width?: number;
            height?: number;
            mime?: string;
          }>;
        }
      >;
    };
  };
  const pages = Object.values(data?.query?.pages || {});
  const out: WebImageResult[] = [];
  let rank = 0;
  for (const p of pages) {
    const info = p.imageinfo?.[0];
    if (!info) continue;
    const mime = (info.mime || '').toLowerCase();
    if (!/^image\/(?:jpeg|jpg|png|webp)$/.test(mime)) continue;
    const url = (info.thumburl || info.url || '').trim();
    const title = (p.title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, '');
    if (!url || isBlockedCandidate(url, title)) continue;
    const w = Number(info.width) || undefined;
    const h = Number(info.height) || undefined;
    if (w && h && Math.min(w, h) < 280) continue;
    const host = normalizeDisplayHost(url);
    const base = {
      url,
      thumbUrl: info.thumburl && info.thumburl !== url ? info.thumburl : undefined,
      title,
      source: 'wikimedia' as const,
      host,
      width: w,
      height: h,
    };
    out.push({ ...base, score: scoreCandidate(base, orientation, rank++, originalQuery, harmonizeTheme) });
    if (out.length >= limit) break;
  }
  return out;
}

async function searchWikimediaImages(
  query: string,
  orientation: ImageOrientation,
  limit = 8,
  harmonizeTheme: 'none' | 'dark' | 'light' = 'none',
): Promise<WebImageResult[]> {
  try {
    const wikiQueries = toConciseWikimediaQueries(query);
    const collected: WebImageResult[] = [];
    const seen = new Set<string>();
    const targetCount = Math.min(8, limit);
    for (const wq of wikiQueries) {
      const hits = await queryWikimediaOnce(wq, orientation, limit, query, harmonizeTheme);
      for (const h of hits) {
        if (seen.has(h.url)) continue;
        seen.add(h.url);
        collected.push(h);
        if (collected.length >= targetCount) break;
      }
      if (collected.length >= Math.min(5, targetCount)) break;
    }
    return collected;
  } catch {
    return [];
  }
}

export async function searchWebImages(
  rawQuery: string,
  options?: {
    orientation?: ImageOrientation;
    limit?: number;
    language?: 'zh-CN' | 'en-US';
    excludeUrls?: Set<string>;
    harmonizeTheme?: 'none' | 'dark' | 'light';
    minWidth?: number;
    minHeight?: number;
  },
): Promise<WebImageResult[]> {
  const query = rawQuery.trim();
  if (!query) return [];
  const orientation = options?.orientation || 'any';
  const limit = Math.max(1, Math.min(24, options?.limit ?? 12));
  const harmonizeTheme = options?.harmonizeTheme || 'none';
  const hasCjk = /[\u4e00-\u9fff]/.test(query);

  const tasks: Array<Promise<WebImageResult[]>> = [
    searchBingImages(query, orientation, limit, harmonizeTheme),
    searchWikimediaImages(query, orientation, Math.min(8, limit), harmonizeTheme),
  ];
  if (hasCjk || options?.language === 'zh-CN') {
    tasks.push(searchBaiduImages(query, orientation, limit, harmonizeTheme));
  }

  const settled = await Promise.all(tasks);
  const all = settled.flat();

  const seen = new Set<string>(options?.excludeUrls ? Array.from(options.excludeUrls) : []);
  const hostCounts = new Map<string, number>();
  const deduped: WebImageResult[] = [];
  all.sort((a, b) => b.score - a.score);

  for (const item of all) {
    if (options?.minWidth && item.width && item.width < options.minWidth) continue;
    if (options?.minHeight && item.height && item.height < options.minHeight) continue;
    const key = item.url.split('?')[0].toLowerCase();
    if (seen.has(item.url) || seen.has(key) || (item.thumbUrl && seen.has(item.thumbUrl))) {
      continue;
    }
    const maxPerHost = item.source === 'wikimedia' ? 8 : 2;
    const prevHostCount = hostCounts.get(item.host) || 0;
    if (prevHostCount >= maxPerHost) {
      continue;
    }
    hostCounts.set(item.host, prevHostCount + 1);
    seen.add(item.url);
    seen.add(key);
    deduped.push(item);
    if (deduped.length >= limit) break;
  }

  return deduped;
}

function isBaiduOwnedImageHost(url: string): boolean {
  try {
    const host = normalizeDisplayHost(url);
    return /(?:^|\.)(?:baidu\.com|bdstatic\.com|bdimg\.com)$/i.test(host);
  } catch {
    return false;
  }
}

export async function proxyFetchWebImageBytes(
  url: string,
  source?: WebImageResult['source'],
  fallbackThumbUrl?: string,
): Promise<{ buffer: Buffer; mime: 'image/jpeg' | 'image/png' | 'image/webp' } | null> {
  const referer =
    source === 'baidu'
      ? 'https://image.baidu.com/'
      : source === 'bing'
        ? 'https://www.bing.com/'
        : undefined;
  // External editorial CDNs (Sina, ThePaper, Phoenix, QQ) reject foreign search-engine Referers with 403;
  // try no-Referer first on non-Baidu-hosted URLs, then fall back to Referer and fallbackThumbUrl!
  const preferNoReferer = !isBaiduOwnedImageHost(url);
  const first = preferNoReferer
    ? (await downloadRawImageBytes(url, undefined, 7500, 1024)) ||
      (referer ? await downloadRawImageBytes(url, referer, 6000, 1024) : null)
    : (await downloadRawImageBytes(url, referer, 7500, 1024)) ||
      (await downloadRawImageBytes(url, undefined, 6000, 1024));
  if (first) return first;
  if (fallbackThumbUrl && fallbackThumbUrl !== url && isSafePublicHttpUrl(fallbackThumbUrl)) {
    const fbNoRef = !isBaiduOwnedImageHost(fallbackThumbUrl);
    const fb = fbNoRef
      ? (await downloadRawImageBytes(fallbackThumbUrl, undefined, 7500, 1024)) ||
        (referer ? await downloadRawImageBytes(fallbackThumbUrl, referer, 6000, 1024) : null)
      : await downloadRawImageBytes(fallbackThumbUrl, referer, 7500, 1024);
    if (fb) return fb;
  }
  await new Promise((r) => setTimeout(r, 220));
  return downloadRawImageBytes(url, preferNoReferer ? undefined : referer, 7500, 1024);
}

async function probeSingleImageUrlOnce(
  targetUrl: string,
  referer: string | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (!isSafePublicHttpUrl(targetUrl)) return false;
  let host = '';
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  const isWikimedia = /\.wikimedia\.org$/i.test(host);
  const isBingThumb = /^th\.bing\.com$/i.test(host);
  try {
    const res = await fetchWithSafeRedirects(targetUrl, {
      headers: {
        'User-Agent': isWikimedia ? WIKIMEDIA_UA : BROWSER_UA,
        Accept: 'image/webp,image/jpeg,image/png,*/*;q=0.8',
        Range: 'bytes=0-2047',
        ...(referer && !isWikimedia && !isBingThumb ? { Referer: referer } : {}),
      },
      timeoutMs,
      maxHops: 3,
    });
    if (!res || (!res.ok && res.status !== 206)) {
      res?.body?.cancel().catch(() => {});
      return false;
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const cl = Number(res.headers.get('content-length') || 0);
    // Reject empty 0-byte responses (e.g. malformed Bing th queries)
    if (res.headers.has('content-length') && cl < 512) {
      res.body?.cancel().catch(() => {});
      return false;
    }
    if (ct.startsWith('image/') && !ct.includes('svg') && !ct.includes('gif')) {
      res.body?.cancel().catch(() => {});
      return true;
    }
    const reader = res.body?.getReader();
    if (!reader) return false;
    const firstChunk = await reader.read();
    reader.cancel().catch(() => {});
    if (!firstChunk.value || firstChunk.value.byteLength < 16) return false;
    const mime = detectImageMagic(Buffer.from(firstChunk.value));
    return Boolean(mime);
  } catch {
    return false;
  }
}

async function probeSingleImageUrl(
  targetUrl: string,
  source: WebImageResult['source'],
  timeoutMs = 3600,
): Promise<boolean> {
  if (!isSafePublicHttpUrl(targetUrl)) return false;
  const referer =
    source === 'baidu'
      ? 'https://image.baidu.com/'
      : source === 'bing'
        ? 'https://www.bing.com/'
        : undefined;
  const preferNoReferer = !isBaiduOwnedImageHost(targetUrl);
  if (preferNoReferer) {
    if (await probeSingleImageUrlOnce(targetUrl, undefined, timeoutMs)) return true;
    return referer ? probeSingleImageUrlOnce(targetUrl, referer, Math.max(1800, timeoutMs - 800)) : false;
  }
  if (await probeSingleImageUrlOnce(targetUrl, referer, timeoutMs)) return true;
  return probeSingleImageUrlOnce(targetUrl, undefined, Math.max(1800, timeoutMs - 800));
}

export async function probeReachableWebImages(
  candidates: WebImageResult[],
  maxKeep = 12,
): Promise<WebImageResult[]> {
  if (candidates.length === 0) return [];
  const pool = candidates.slice(0, 16);
  const checked = await Promise.all(
    pool.map(async (item): Promise<WebImageResult | null> => {
      const hasDistinctThumb = Boolean(item.thumbUrl && item.thumbUrl !== item.url);
      // Probe primary URL and CDN fallback IN PARALLEL -> cuts modal latency in half while still preferring full-res primary URL!
      const [primaryOk, thumbOk] = await Promise.all([
        probeSingleImageUrl(item.url, item.source, 3400),
        hasDistinctThumb
          ? probeSingleImageUrl(item.thumbUrl!, item.source, 3800)
          : Promise.resolve(false),
      ]);
      if (primaryOk) {
        return item;
      }
      if (thumbOk && item.thumbUrl) {
        const thumbHost = normalizeDisplayHost(item.thumbUrl, item.host);
        return {
          ...item,
          url: item.thumbUrl,
          host: thumbHost,
        };
      }
      return null;
    }),
  );

  const reachable: WebImageResult[] = [];
  const seenUrls = new Set<string>();
  for (const hit of checked) {
    if (!hit || seenUrls.has(hit.url)) continue;
    seenUrls.add(hit.url);
    reachable.push(hit);
    if (reachable.length >= maxKeep) break;
  }
  return reachable;
}

function detectImageMagic(buf: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (
    buf.slice(0, 4).toString('ascii') === 'RIFF' &&
    buf.slice(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function parsePureTsImageDimensions(
  buf: Buffer,
  mime: 'image/jpeg' | 'image/png' | 'image/webp',
): { width: number; height: number } | null {
  if (mime === 'image/png' && buf.length >= 24) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (mime === 'image/jpeg') {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buf[offset + 1];
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5) };
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
  }
  return null;
}

interface CachedRawImage {
  buffer: Buffer;
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  expiresAt: number;
}

const gWebImgCache = globalThis as typeof globalThis & {
  __slidecraftWebImgCache?: Map<string, CachedRawImage>;
};
if (!gWebImgCache.__slidecraftWebImgCache) {
  gWebImgCache.__slidecraftWebImgCache = new Map();
}
const rawImageByteCache = gWebImgCache.__slidecraftWebImgCache;

function cachePutRawImage(
  url: string,
  entry: { buffer: Buffer; mime: 'image/jpeg' | 'image/png' | 'image/webp' },
): void {
  if (entry.buffer.byteLength > 4 * 1024 * 1024) return;
  if (rawImageByteCache.size >= 48) {
    const oldestKey = rawImageByteCache.keys().next().value;
    if (oldestKey) rawImageByteCache.delete(oldestKey);
  }
  rawImageByteCache.set(url, {
    ...entry,
    expiresAt: Date.now() + 5 * 60 * 1000,
  });
}

async function downloadRawImageBytes(
  url: string,
  referer?: string,
  timeoutMs = 5500,
  minBytes = 2048,
): Promise<{ buffer: Buffer; mime: 'image/jpeg' | 'image/png' | 'image/webp' } | null> {
  if (!isSafePublicHttpUrl(url)) return null;
  const cached = rawImageByteCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return { buffer: cached.buffer, mime: cached.mime };
  }
  if (cached) rawImageByteCache.delete(url);

  try {
    const parsedHost = new URL(url).hostname;
    const isWikimedia = /\.wikimedia\.org$/i.test(parsedHost);
    const isBingThumb = /^th\.bing\.com$/i.test(parsedHost);
    const res = await fetchWithSafeRedirects(url, {
      headers: {
        'User-Agent': isWikimedia ? WIKIMEDIA_UA : BROWSER_UA,
        Accept: 'image/avif,image/webp,image/apng,image/jpeg,image/png,*/*;q=0.8',
        ...(referer && !isWikimedia && !isBingThumb ? { Referer: referer } : {}),
      },
      timeoutMs,
      maxHops: 3,
    });
    if (!res || !res.ok) return null;
    const lenHdr = Number(res.headers.get('content-length') || 0);
    if (lenHdr > 12 * 1024 * 1024) return null;
    const arr = await res.arrayBuffer();
    if (arr.byteLength < minBytes || arr.byteLength > 12 * 1024 * 1024) return null;
    const buf = Buffer.from(arr);
    const mime = detectImageMagic(buf);
    if (!mime) return null;
    const hit = { buffer: buf, mime };
    cachePutRawImage(url, hit);
    return hit;
  } catch {
    return null;
  }
}

export async function fetchAndNormalizeWebImage(
  params: {
    url: string;
    thumbUrl?: string;
    source?: WebImageResult['source'];
    maxEdge?: number;
    minEdge?: number;
    harmonizeTheme?: 'none' | 'dark' | 'light';
    surfaceHex?: string;
    rejectTextBanners?: boolean;
  },
): Promise<{
  dataUrl: string;
  width?: number;
  height?: number;
  usedUrl: string;
  aestheticScore?: number;
  atmosphericDusk?: boolean;
  ocrSnippets?: string[];
} | null> {
  const referer =
    params.source === 'baidu'
      ? 'https://image.baidu.com/'
      : params.source === 'bing'
        ? 'https://www.bing.com/'
        : undefined;

  const tryUrls = [params.url, ...(params.thumbUrl && params.thumbUrl !== params.url ? [params.thumbUrl] : [])];
  const minEdge = params.minEdge ?? 200;
  const maxEdge = params.maxEdge ?? 1440;

  for (let uIdx = 0; uIdx < tryUrls.length; uIdx++) {
    const targetUrl = tryUrls[uIdx];
    const isFallbackThumb = uIdx > 0;
    // Full-res primary URLs enforce strict minEdge; CDN fallback thumbnails must still clear a crisp minimum
    // resolution (>= 280px short side) so tiny 474x316 broadcast thumbnails don't degrade editorial slides!
    const effectiveMinEdge = isFallbackThumb ? Math.min(minEdge, 280) : minEdge;
    // External editorial CDNs (Sina, ThePaper, Phoenix, PConline, QQ) block foreign Referer headers like bing.com/baidu.com (403);
    // try no-referer first for non-Baidu-hosted URLs (both Bing AND Baidu results!), then fall back to search-engine Referer if needed.
    const preferNoReferer = !isBaiduOwnedImageHost(targetUrl);
    const dl = preferNoReferer
      ? (await downloadRawImageBytes(targetUrl, undefined)) ||
        (referer ? await downloadRawImageBytes(targetUrl, referer) : null)
      : (await downloadRawImageBytes(targetUrl, referer)) ||
        (await downloadRawImageBytes(targetUrl, undefined));
    if (!dl) continue;

    // Normalize via Python Pillow (handles WebP -> JPEG for PowerPoint/WPS compatibility, EXIF rotation, downscale, optional studio harmonization)
    try {
      const norm = await normalizeWebImageViaPython({
        imageBase64: `data:${dl.mime};base64,${dl.buffer.toString('base64')}`,
        maxEdge,
        minEdge: effectiveMinEdge,
        quality: 86,
        ...(params.harmonizeTheme && params.harmonizeTheme !== 'none'
          ? { harmonizeTheme: params.harmonizeTheme }
          : {}),
        ...(params.surfaceHex ? { surfaceHex: params.surfaceHex } : {}),
        ...(params.rejectTextBanners ? { rejectTextBanners: true } : {}),
      });
      if (norm.dataUrl) {
        return {
          dataUrl: norm.dataUrl,
          width: norm.width,
          height: norm.height,
          usedUrl: targetUrl,
          aestheticScore: norm.aestheticScore,
          atmosphericDusk: norm.atmosphericDusk,
          ...(Array.isArray(norm.ocrSnippets) && norm.ocrSnippets.length > 0
            ? { ocrSnippets: norm.ocrSnippets }
            : {}),
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // If the image is rejected by quality/watermark/OCR/banner/poster/letterbox rules, NEVER fall back to thumbUrl or raw buffer!
      if (
        /Social screenshot|Corner news watermark|Cinema black letterbox|Camera EXIF|Outlined center video-cover|Mirrored border|broadcast|ticker|OCR\s+|watermark|banner|letterbox|poster headline|subtitle|signature|Promotional ad|detected\b/i.test(
          msg,
        )
      ) {
        return null;
      }
      if (/Image too small|Extreme aspect ratio/i.test(msg)) {
        continue;
      }
      // Fallback: if already PPTX-compatible JPEG or PNG and reasonably sized, use directly when worker fails unexpectedly
      if (dl.mime === 'image/jpeg' || dl.mime === 'image/png') {
        const dims = parsePureTsImageDimensions(dl.buffer, dl.mime);
        if (dims && Math.min(dims.width, dims.height) < effectiveMinEdge) {
          continue;
        }
        if (dl.buffer.byteLength <= 3.5 * 1024 * 1024) {
          return {
            dataUrl: `data:${dl.mime};base64,${dl.buffer.toString('base64')}`,
            width: dims?.width,
            height: dims?.height,
            usedUrl: targetUrl,
          };
        }
      }
    }
  }

  return null;
}

function diversifyCandidatesBySource(candidates: WebImageResult[]): WebImageResult[] {
  // Drop heavily penalized off-topic / homonym / DVIDS military candidates (score < 12) completely
  // so they can NEVER slip through when higher-ranked downloads fail, AND keep strong candidates (>= 36)
  // ahead of weak ones so a low-score Wikimedia hit never preempts Wave 1!
  const viable = candidates.filter((c) => c.score >= 12);
  const tiers = [viable.filter((c) => c.score >= 36), viable.filter((c) => c.score < 36)];
  const sourceOrder: WebImageResult['source'][] = ['wikimedia', 'bing', 'baidu'];
  const out: WebImageResult[] = [];
  for (const tier of tiers) {
    if (tier.length === 0 || out.length >= 12) continue;
    const buckets = new Map<WebImageResult['source'], WebImageResult[]>();
    for (const c of tier) {
      const arr = buckets.get(c.source) || [];
      arr.push(c);
      buckets.set(c.source, arr);
    }
    let more = true;
    while (more && out.length < 12) {
      more = false;
      for (const src of sourceOrder) {
        const arr = buckets.get(src);
        if (arr && arr.length > 0) {
          out.push(arr.shift()!);
          more = true;
          if (out.length >= 12) break;
        }
      }
    }
  }
  return out;
}

export interface WebPhotoFetchOptions {
  deckTitle?: string;
  slideTitle?: string;
  /** When true (explicit per-slot VLM webQuery), never prepend generic deckTitle or fall back to deckTitle broad queries. */
  strictSlotQuery?: boolean;
  orientation?: ImageOrientation;
  language?: 'zh-CN' | 'en-US';
  excludeUrls?: Set<string>;
  /** Negative cache of URLs that already failed download/OCR/normalization in this slide or slot. */
  failedUrls?: Set<string>;
  /** Total wall-clock budget in milliseconds for this fetchBestWebImageForQuery call (prevents multi-minute storms). */
  timeoutBudgetMs?: number;
  maxEdge?: number;
  minEdge?: number;
  minWidth?: number;
  minHeight?: number;
  harmonizeTheme?: 'none' | 'dark' | 'light';
  surfaceHex?: string;
  aiConfig?: AiProviderConfig;
  enableVlmCurator?: boolean;
  referenceImageDataUrl?: string;
  /** Concise hint describing text overlaid on this photo slot so the VLM Photo Curator can assess legibility and return contrast guidance. */
  overlaidTextHint?: string;
  vlmCuratorOverride?: WebPhotoCuratorOverride;
  onCuratorDecision?: (d: {
    decision: 'selected' | 'none' | 'skipped';
    reason?: string;
    candidateCount: number;
  }) => void;
}

export interface ThemeAwareCandidateScoreInput {
  baseScore: number;
  aestheticScore: number;
  atmosphericDusk?: boolean;
  wantsDuskAtmosphere: boolean;
  harmonizeTheme?: 'none' | 'dark' | 'light';
}

export interface ThemeAwareCandidateScoreResult {
  /** Theme-neutral quality/relevance admissibility score (used for >= 20 gate so all-night pools still fall back smoothly). */
  admissibilityScore: number;
  /** Final ordering score including light-theme dusk demotion (-28) to offset neon-night aestheticScore bias. */
  rankScore: number;
  duskBonus: number;
  lightDuskPenalty: number;
}

export function computeThemeAwareCandidateScores(
  input: ThemeAwareCandidateScoreInput,
): ThemeAwareCandidateScoreResult {
  const { baseScore, aestheticScore, atmosphericDusk, wantsDuskAtmosphere, harmonizeTheme } = input;
  const duskBonus = wantsDuskAtmosphere
    ? atmosphericDusk
      ? 18
      : -12
    : harmonizeTheme === 'dark'
      ? atmosphericDusk
        ? 8
        : 0
      : 0;
  const lightDuskPenalty =
    harmonizeTheme === 'light' && !wantsDuskAtmosphere && atmosphericDusk ? -28 : 0;
  const admissibilityScore = baseScore + aestheticScore + duskBonus;
  const rankScore = admissibilityScore + lightDuskPenalty;
  return { admissibilityScore, rankScore, duskBonus, lightDuskPenalty };
}

/**
 * Orders admissible candidates by theme-aware `rankScore` and builds a bounded shortlist (default 6).
 * On light themes without an explicit night/dusk query, guarantees non-dusk daylight candidates receive
 * priority slots ahead of atmosphericDusk night shots, while preserving smooth all-night fallback.
 */
export function rankAndShortlistWebCandidates<
  T extends { rankScore: number; admissibilityScore: number; atmosphericDusk?: boolean },
>(
  admissible: T[],
  opts: { harmonizeTheme?: 'none' | 'dark' | 'light'; wantsDuskAtmosphere: boolean; limit?: number },
): T[] {
  const limit = Math.max(1, opts.limit ?? 6);
  const sorted = [...admissible].sort(
    (a, b) => b.rankScore - a.rankScore || b.admissibilityScore - a.admissibilityScore,
  );
  if (opts.harmonizeTheme === 'light' && !opts.wantsDuskAtmosphere && sorted.length > 0) {
    // Competitive daylight candidates (within 18 pts of best rankScore, easily covering worker.py's worst-case
    // overcast-daylight vs neon-night residual swing after the -28 penalty) always take priority slots ahead of
    // dusk/night shots; low-quality/off-topic daylight hits (e.g. rankScore 21 vs 80) never leapfrog strong dusk shots.
    const bestRank = sorted[0].rankScore;
    const competitiveDaylight = sorted.filter(
      (item) => !item.atmosphericDusk && item.rankScore >= bestRank - 18,
    );
    const rest = sorted.filter(
      (item) => Boolean(item.atmosphericDusk) || item.rankScore < bestRank - 18,
    );
    return [...competitiveDaylight, ...rest].slice(0, limit);
  }
  return sorted.slice(0, limit);
}

async function tryPickFromCandidates(
  candidates: WebImageResult[],
  orientation: ImageOrientation,
  cleaned: string,
  options?: Omit<WebPhotoFetchOptions, 'orientation' | 'language'> & {
    relaxedOrientation?: boolean;
    deadlineAt?: number;
  },
): Promise<{ result: WebImageDataResult | null; vlmRejectedAll: boolean }> {
  const minWidth = typeof options?.minWidth === 'number' && options.minWidth > 0 ? options.minWidth : 0;
  const minHeight = typeof options?.minHeight === 'number' && options.minHeight > 0 ? options.minHeight : 0;
  const preFiltered =
    minWidth > 0 || minHeight > 0
      ? candidates.filter(
          (c) => (!minWidth || !c.width || c.width >= minWidth) && (!minHeight || !c.height || c.height >= minHeight),
        )
      : candidates;
  const ordered = diversifyCandidatesBySource(preFiltered);
  const waveSize = 6;
  const wantsDuskAtmosphere = EXPLICIT_NIGHT_OR_DUSK_RE.test(cleaned);
  const useVlmCurator =
    options?.enableVlmCurator !== false &&
    Boolean(
      options?.vlmCuratorOverride ||
        hasUsableVisionConfig(options?.aiConfig),
    );

  const isExcluded = (cand: WebImageResult, usedUrl?: string): boolean => {
    const key = cand.url.split('?')[0].toLowerCase();
    const checkSet = (s?: Set<string>): boolean =>
      Boolean(
        s &&
          (s.has(cand.url) ||
            s.has(key) ||
            (cand.thumbUrl && s.has(cand.thumbUrl)) ||
            (usedUrl && (s.has(usedUrl) || s.has(usedUrl.split('?')[0].toLowerCase())))),
      );
    return checkSet(options?.excludeUrls) || checkSet(options?.failedUrls);
  };

  const markFailedUrl = (cand: WebImageResult): void => {
    const failed = options?.failedUrls;
    if (!failed) return;
    failed.add(cand.url);
    failed.add(cand.url.split('?')[0].toLowerCase());
    if (cand.thumbUrl) failed.add(cand.thumbUrl);
  };

  type EvaluatedPick = {
    cand: WebImageResult;
    normalized: NonNullable<Awaited<ReturnType<typeof fetchAndNormalizeWebImage>>>;
    isPrimary: boolean;
    minSide: number;
    aes: number;
    atmosphericDusk: boolean;
    admissibilityScore: number;
    rankScore: number;
  };
  const allWinners: EvaluatedPick[] = [];

  const commitPick = (
    pick: EvaluatedPick,
    curatedMeta?: {
      vlmCurated?: boolean;
      curatorReason?: string;
      recommendedTextColorHex?: string;
      recommendedTextShadow?: boolean;
    },
  ): WebImageDataResult | null => {
    const { cand, normalized } = pick;
    if (isExcluded(cand, normalized.usedUrl)) return null;
    if (options?.excludeUrls) {
      options.excludeUrls.add(cand.url);
      options.excludeUrls.add(cand.url.split('?')[0].toLowerCase());
      options.excludeUrls.add(normalized.usedUrl);
      options.excludeUrls.add(normalized.usedUrl.split('?')[0].toLowerCase());
      if (cand.thumbUrl) options.excludeUrls.add(cand.thumbUrl);
    }
    const actualHost = normalizeDisplayHost(normalized.usedUrl, cand.host);
    return {
      dataUrl: normalized.dataUrl,
      sourceUrl: normalized.usedUrl,
      title: cand.title || cleaned,
      host: actualHost,
      source: cand.source,
      width: normalized.width ?? cand.width,
      height: normalized.height ?? cand.height,
      ...(curatedMeta?.vlmCurated ? { vlmCurated: true } : {}),
      ...(curatedMeta?.curatorReason ? { curatorReason: curatedMeta.curatorReason } : {}),
      ...(curatedMeta?.recommendedTextColorHex
        ? { recommendedTextColorHex: curatedMeta.recommendedTextColorHex }
        : {}),
      ...(curatedMeta?.recommendedTextShadow !== undefined
        ? { recommendedTextShadow: curatedMeta.recommendedTextShadow }
        : {}),
    };
  };

  for (let start = 0; start < ordered.length && start < 12; start += waveSize) {
    if (options?.deadlineAt && Date.now() >= options.deadlineAt) break;
    const wave = ordered.slice(start, start + waveSize).filter((c) => !isExcluded(c));
    if (wave.length === 0) continue;
    const settled = await Promise.all(
      wave.map(async (cand): Promise<EvaluatedPick | null> => {
        const normalized = await fetchAndNormalizeWebImage({
          url: cand.url,
          thumbUrl: cand.thumbUrl,
          source: cand.source,
          maxEdge: options?.maxEdge ?? (orientation === 'landscape' ? 1600 : 1280),
          minEdge: options?.minEdge ?? (orientation === 'landscape' ? 320 : 200),
          harmonizeTheme: options?.harmonizeTheme,
          surfaceHex: options?.surfaceHex,
          rejectTextBanners: true,
        });
        if (!normalized) {
          markFailedUrl(cand);
          return null;
        }
        const actualW = normalized.width ?? cand.width;
        const actualH = normalized.height ?? cand.height;
        if (minWidth > 0 && actualW && actualW < minWidth) return null;
        if (minHeight > 0 && actualH && actualH < minHeight) return null;
        if (options?.minEdge && actualW && actualH && Math.min(actualW, actualH) < options.minEdge) return null;
        if (normalized.width && normalized.height && !options?.relaxedOrientation) {
          const ar = normalized.width / Math.max(1, normalized.height);
          if (orientation === 'landscape' && ar < 1.12) return null;
          if (orientation === 'portrait' && ar > 1.55) return null;
          if (orientation === 'square' && (ar > 1.95 || ar < 0.48)) return null;
        }
        // Reconcile pre-download URL-hint dimension bonus against TRUE downloaded dimensions
        // so high-res photos without "w...h..." in their URL compete fairly!
        const preDimBonus = computeDimensionOrientationBonus(cand.width, cand.height, orientation);
        const actualDimBonus = computeDimensionOrientationBonus(
          normalized.width,
          normalized.height,
          orientation,
        );
        const dimReconcile = actualDimBonus - preDimBonus;
        const isPrimary = normalized.usedUrl === cand.url;
        const minSide = Math.min(normalized.width || 0, normalized.height || 0);
        const resBonus = minSide >= 640 ? 14 : minSide >= 450 ? 8 : minSide >= 300 ? 2 : -10;
        // If primary URL failed and we fell back to a CDN thumbnail, revoke the dead primary host's editorial bonus!
        const deadEditorialRevoke =
          !isPrimary && cand.source !== 'wikimedia' && PREFERRED_EDITORIAL_HOST_RE.test(cand.host) ? -14 : 0;
        const primaryUrlBonus = isPrimary ? 18 : -16;
        const aes = typeof normalized.aestheticScore === 'number' ? normalized.aestheticScore : 0;
        const baseScore = cand.score + dimReconcile + resBonus + primaryUrlBonus + deadEditorialRevoke;
        const scored = computeThemeAwareCandidateScores({
          baseScore,
          aestheticScore: aes,
          atmosphericDusk: Boolean(normalized.atmosphericDusk),
          wantsDuskAtmosphere,
          harmonizeTheme: options?.harmonizeTheme,
        });
        return {
          cand,
          normalized,
          isPrimary,
          minSide,
          aes,
          atmosphericDusk: Boolean(normalized.atmosphericDusk),
          admissibilityScore: scored.admissibilityScore,
          rankScore: scored.rankScore,
        };
      }),
    );

    const waveWinners = settled.filter((x): x is EvaluatedPick => Boolean(x));
    allWinners.push(...waveWinners);

    if (useVlmCurator) {
      // Gather up to 4..6 viable candidates for 2x3 contact-sheet curation before stopping waves;
      // on light themes without explicit night query, keep scanning if wave 1 only yielded night shots.
      const viableNow = allWinners.filter(
        (x) => x.admissibilityScore >= 18 && (x.isPrimary || x.minSide >= 360),
      );
      const hasDaylightOrNotLight =
        options?.harmonizeTheme !== 'light' ||
        wantsDuskAtmosphere ||
        viableNow.some((x) => !x.atmosphericDusk);
      if (viableNow.length >= 4 && hasDaylightOrNotLight) break;
      continue;
    }

    // Offline / non-VLM fast path: short-circuit early when this wave already delivered a crisp, full-res, strongly on-topic PRIMARY photo
    // (on light themes without explicit night request, never short-circuit wave 1 on an atmosphericDusk night photo).
    const strongPrimaryWinners = allWinners
      .filter(
        (x) =>
          x.isPrimary &&
          x.minSide >= 420 &&
          x.aes >= -4 &&
          x.cand.score >= 36 &&
          x.admissibilityScore >= 52 &&
          x.rankScore >= 52 &&
          !(options?.harmonizeTheme === 'light' && !wantsDuskAtmosphere && x.atmosphericDusk),
      )
      .sort((a, b) => b.rankScore - a.rankScore || b.admissibilityScore - a.admissibilityScore);
    for (const pick of strongPrimaryWinners) {
      const committed = commitPick(pick);
      if (committed) return { result: committed, vlmRejectedAll: false };
    }
  }

  // Filter out junk / tiny non-primary CDN thumbnails using theme-neutral admissibilityScore
  // (so all-night candidate pools still qualify for smooth fallback rather than returning null).
  const admissibleWinners = allWinners.filter((x) => {
    if (x.admissibilityScore < 20) return false;
    if (!x.isPrimary && x.minSide < 360) return false;
    if (orientation === 'landscape' && x.minSide < 320 && !x.isPrimary) return false;
    return true;
  });
  const acceptablePool = rankAndShortlistWebCandidates(admissibleWinners, {
    harmonizeTheme: options?.harmonizeTheme,
    wantsDuskAtmosphere,
    limit: Math.max(1, admissibleWinners.length),
  });

  // Item (5): VLM Visual Photo Curator (2x3 Contact-Sheet Picker)
  if (useVlmCurator && acceptablePool.length > 0) {
    const shortlist = rankAndShortlistWebCandidates(acceptablePool, {
      harmonizeTheme: options?.harmonizeTheme,
      wantsDuskAtmosphere,
      limit: 6,
    });
    const curated = await curateWebPhotoCandidatesViaVlm({
      candidates: shortlist.map((p) => ({
        dataUrl: p.normalized.dataUrl,
        title: p.cand.title || cleaned,
        host: normalizeDisplayHost(p.normalized.usedUrl, p.cand.host),
        width: p.normalized.width ?? p.cand.width,
        height: p.normalized.height ?? p.cand.height,
        ...(p.normalized.ocrSnippets && p.normalized.ocrSnippets.length > 0
          ? { ocrSnippets: p.normalized.ocrSnippets }
          : {}),
      })),
      query: cleaned,
      deckTitle: options?.deckTitle,
      slideTitle: options?.slideTitle,
      referenceImageDataUrl: options?.referenceImageDataUrl,
      ...(options?.overlaidTextHint ? { overlaidTextHint: options.overlaidTextHint } : {}),
      orientation,
      harmonizeTheme: options?.harmonizeTheme,
      aiConfig: options?.aiConfig,
      curatorOverride: options?.vlmCuratorOverride,
    });
    options?.onCuratorDecision?.({
      decision: curated.decision,
      reason: curated.reason,
      candidateCount: shortlist.length,
    });
    if (curated.decision === 'selected' && curated.selectedIndex !== undefined) {
      const winner = shortlist[curated.selectedIndex];
      if (winner) {
        const committed = commitPick(winner, {
          vlmCurated: true,
          curatorReason: curated.reason,
          recommendedTextColorHex: curated.recommendedTextColorHex,
          recommendedTextShadow: curated.recommendedTextShadow,
        });
        if (committed) return { result: committed, vlmRejectedAll: false };
      }
    }
    if (curated.decision === 'none') {
      // VLM visually rejected EVERY candidate (watermarks / subtitles / off-topic) ->
      // return null cleanly so caller falls back to opaque 2K I2I instead of polluting the slide!
      return { result: null, vlmRejectedAll: true };
    }
    // If decision === 'skipped' (e.g. transient timeout), fall through to heuristic ranking below
  }

  for (const pick of acceptablePool) {
    const committed = commitPick(pick);
    if (committed) return { result: committed, vlmRejectedAll: false };
  }
  return { result: null, vlmRejectedAll: false };
}

/**
 * Pure contact-sheet curation helper for already-downloaded candidate photos (usable both in production
 * pre-fetched pools and deterministic offline unit tests).
 */
export async function curateDownloadedWebCandidates(params: {
  candidates: WebImageDataResult[];
  query: string;
  deckTitle?: string;
  slideTitle?: string;
  referenceImageDataUrl?: string;
  overlaidTextHint?: string;
  orientation?: ImageOrientation;
  harmonizeTheme?: 'none' | 'dark' | 'light';
  aiConfig?: AiProviderConfig;
  vlmCuratorOverride?: WebPhotoCuratorOverride;
}): Promise<{ winner: WebImageDataResult | null; decision: 'selected' | 'none' | 'skipped'; reason?: string }> {
  const pool = (params.candidates || []).filter((c) => Boolean(c?.dataUrl)).slice(0, 6);
  if (pool.length === 0) return { winner: null, decision: 'skipped', reason: 'empty pool' };
  const curated = await curateWebPhotoCandidatesViaVlm({
    candidates: pool.map((c) => ({
      dataUrl: c.dataUrl,
      title: c.title,
      host: c.host,
      width: c.width,
      height: c.height,
      ...(c.ocrSnippets && c.ocrSnippets.length > 0 ? { ocrSnippets: c.ocrSnippets } : {}),
    })),
    query: params.query,
    deckTitle: params.deckTitle,
    slideTitle: params.slideTitle,
    referenceImageDataUrl: params.referenceImageDataUrl,
    ...(params.overlaidTextHint ? { overlaidTextHint: params.overlaidTextHint } : {}),
    orientation: params.orientation,
    harmonizeTheme: params.harmonizeTheme,
    aiConfig: params.aiConfig,
    curatorOverride: params.vlmCuratorOverride,
  });
  if (curated.decision === 'selected' && curated.selectedIndex !== undefined && pool[curated.selectedIndex]) {
    return {
      winner: {
        ...pool[curated.selectedIndex],
        vlmCurated: true,
        ...(curated.reason ? { curatorReason: curated.reason } : {}),
        ...(curated.recommendedTextColorHex
          ? { recommendedTextColorHex: curated.recommendedTextColorHex }
          : {}),
        ...(curated.recommendedTextShadow !== undefined
          ? { recommendedTextShadow: curated.recommendedTextShadow }
          : {}),
      },
      decision: 'selected',
      reason: curated.reason,
    };
  }
  if (curated.decision === 'none') {
    return { winner: null, decision: 'none', reason: curated.reason };
  }
  return { winner: pool[0], decision: 'skipped', reason: curated.reason };
}

export async function fetchBestWebImageForQuery(
  rawQuery: string,
  options?: WebPhotoFetchOptions,
): Promise<WebImageDataResult | null> {
  const orientation = options?.orientation || 'any';
  const cleaned = cleanImageSearchQuery(rawQuery, options?.strictSlotQuery ? undefined : options?.deckTitle);
  if (!cleaned) return null;

  const failedUrls = options?.failedUrls ?? new Set<string>();
  const deadlineAt =
    typeof options?.timeoutBudgetMs === 'number' && options.timeoutBudgetMs > 0
      ? Date.now() + options.timeoutBudgetMs
      : undefined;
  const pickOpts = {
    ...options,
    failedUrls,
    ...(deadlineAt !== undefined ? { deadlineAt } : {}),
  };

  const primaryCandidates = await searchWebImages(cleaned, {
    orientation,
    limit: 12,
    language: options?.language,
    excludeUrls: options?.excludeUrls,
    harmonizeTheme: options?.harmonizeTheme,
    minWidth: options?.minWidth,
    minHeight: options?.minHeight,
  });

  const primaryPick = await tryPickFromCandidates(primaryCandidates, orientation, cleaned, pickOpts);
  if (primaryPick.result) return primaryPick.result;

  // CRITICAL: When the VLM curator visually inspected the primary candidate pool and explicitly
  // rejected ALL candidates as off-topic / wrong style / watermarked / promotional ads, NEVER
  // fall through to a broad generic query that brings back unrelated travel-agency or stock photos!
  // Returning null cleanly hands the slot back to style-faithful slot-guided I2I / SVG / sprite hydration.
  if (primaryPick.vlmRejectedAll) {
    return null;
  }
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    return null;
  }

  // For explicit per-slot VLM queries (`strictSlotQuery: true`), NEVER fall back to generic `deckTitle`
  // broad queries (e.g. "中国梦 实景 摄影" polluting a "复兴号 高铁" or "工程师 办公室" slot with ancient palaces!).
  if (options?.strictSlotQuery) {
    if (orientation !== 'any' && primaryCandidates.length > 0 && !primaryPick.vlmRejectedAll) {
      const relaxedPrimary = await tryPickFromCandidates(primaryCandidates, 'any', cleaned, {
        ...pickOpts,
        relaxedOrientation: true,
      });
      if (relaxedPrimary.result) return relaxedPrimary.result;
    }
    return null;
  }

  // Fallback retry with concise domain-aware core topic if primary candidates yielded 0 downloadable/matching hits
  const rawCoreTopic = extractCoreTopicKeyword(options?.deckTitle || rawQuery, options?.slideTitle);
  const anchoredTopic = buildAnchoredChineseTopic(options?.deckTitle, rawCoreTopic);
  const topicProbe = `${options?.deckTitle || ''} ${rawQuery}`;
  const broadQuery = anchoredTopic
    ? isMuseumOrArtifactTopic(topicProbe)
      ? `${anchoredTopic} 博物馆 文物`
      : isMusicOrBandTopic(topicProbe)
        ? `${anchoredTopic} 演唱会 舞台`
        : isAnimationOrFilmTopic(topicProbe)
          ? `${anchoredTopic} 动画 剧照`
          : isTechOrBusinessTopic(options?.deckTitle || rawQuery)
            ? `${anchoredTopic} technology`
            : /[\u4e00-\u9fff]/.test(anchoredTopic)
              ? `${anchoredTopic} 实景 摄影`
              : `${anchoredTopic} photography`
    : '';
  if (broadQuery && broadQuery !== cleaned) {
    const fallbackCandidates = await searchWebImages(broadQuery, {
      orientation,
      limit: 12,
      language: options?.language,
      excludeUrls: options?.excludeUrls,
      harmonizeTheme: options?.harmonizeTheme,
      minWidth: options?.minWidth,
      minHeight: options?.minHeight,
    });
    const fallbackPick = await tryPickFromCandidates(fallbackCandidates, orientation, broadQuery, pickOpts);
    if (fallbackPick.result) return fallbackPick.result;
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      return null;
    }

    // Final relaxed-orientation pass ONLY when VLM did not already visually reject both pools
    if (orientation !== 'any' && !(primaryPick.vlmRejectedAll && fallbackPick.vlmRejectedAll)) {
      if (primaryCandidates.length > 0 && !primaryPick.vlmRejectedAll) {
        const relaxedPrimary = await tryPickFromCandidates(primaryCandidates, 'any', cleaned, {
          ...pickOpts,
          relaxedOrientation: true,
        });
        if (relaxedPrimary.result) return relaxedPrimary.result;
      }
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        return null;
      }
      if (!fallbackPick.vlmRejectedAll) {
        const relaxedHit = await tryPickFromCandidates(fallbackCandidates, 'any', broadQuery, {
          ...pickOpts,
          relaxedOrientation: true,
        });
        if (relaxedHit.result) return relaxedHit.result;
      }
    }
  } else if (orientation !== 'any' && primaryCandidates.length > 0 && !primaryPick.vlmRejectedAll) {
    const relaxedPrimary = await tryPickFromCandidates(primaryCandidates, 'any', cleaned, {
      ...pickOpts,
      relaxedOrientation: true,
    });
    if (relaxedPrimary.result) return relaxedPrimary.result;
  }

  return null;
}

export async function searchWebFacts(
  topic: string,
  language: 'zh-CN' | 'en-US' = 'zh-CN',
): Promise<WebFactSnippet[]> {
  const cleanTopic = topic
    .trim()
    .replace(/(?:介绍|简介|汇报|报告|PPT|演示文稿|分享|主题|课件|分析)$/g, '')
    .trim();
  if (!cleanTopic) return [];

  const wikiHost = language === 'en-US' ? 'en.wikipedia.org' : 'zh.wikipedia.org';
  try {
    const searchUrl = `https://${wikiHost}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanTopic)}&srlimit=3&format=json`;
    const sRes = await fetch(searchUrl, {
      headers: { 'User-Agent': 'SlideCraftAI/1.0 (https://github.com/slidecraft)' },
      signal: AbortSignal.timeout(4500),
    });
    if (!sRes.ok) return [];
    const sJson = (await sRes.json()) as {
      query?: { search?: Array<{ pageid: number; title: string; snippet?: string }> };
    };
    const hits = (sJson.query?.search || []).slice(0, 3);
    if (hits.length === 0) return [];

    const pageIds = hits.map((h) => h.pageid).join('|');
    const extUrl = `https://${wikiHost}/w/api.php?action=query&pageids=${pageIds}&prop=extracts&exintro=1&explaintext=1&exchars=450&format=json`;
    const eRes = await fetch(extUrl, {
      headers: { 'User-Agent': 'SlideCraftAI/1.0 (https://github.com/slidecraft)' },
      signal: AbortSignal.timeout(4500),
    });
    if (!eRes.ok) {
      return hits.map((h) => ({
        title: h.title,
        snippet: (h.snippet || '').replace(/<[^>]+>/g, '').trim(),
        url: `https://${wikiHost}/wiki/${encodeURIComponent(h.title)}`,
      }));
    }
    const eJson = (await eRes.json()) as {
      query?: { pages?: Record<string, { title?: string; extract?: string }> };
    };
    const pages = eJson.query?.pages || {};
    const out: WebFactSnippet[] = [];
    for (const h of hits) {
      const p = pages[String(h.pageid)];
      const extract = (p?.extract || h.snippet || '').replace(/<[^>]+>/g, '').trim();
      if (!extract) continue;
      out.push({
        title: p?.title || h.title,
        snippet: extract.slice(0, 420),
        url: `https://${wikiHost}/wiki/${encodeURIComponent(p?.title || h.title)}`,
      });
    }
    return out;
  } catch {
    return [];
  }
}
