import type { DesignSystem } from '@/lib/schema/slide-spec';

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function svgToDataUrl(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

export function buildMasterCoverArtSvg(designSystem: DesignSystem, seed = 'cover'): string {
  const { palette, isDark } = designSystem;
  const h = hashString(`${designSystem.themeId}-${seed}`);
  const angle = 112 + (h % 38);
  const orb1X = 76 + (h % 14);
  const orb1Y = 22 + (h % 20);
  const orb2X = 58 + ((h >> 3) % 18);
  const orb2Y = 76 + ((h >> 4) % 12);
  const beamOpacity1 = isDark ? 0.34 : 0.22;
  const beamOpacity2 = isDark ? 0.24 : 0.16;
  const waveFill1 = isDark ? 0.2 : 0.14;
  const waveFill2 = isDark ? 0.12 : 0.09;
  const grainOpacity = isDark ? 0.045 : 0.035;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" width="1280" height="720">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${palette.bg}"/>
      <stop offset="52%" stop-color="${palette.surface}"/>
      <stop offset="100%" stop-color="${palette.bg}"/>
    </linearGradient>
    <radialGradient id="orbPrimary" cx="${orb1X}%" cy="${orb1Y}%" r="60%">
      <stop offset="0%" stop-color="${palette.accent}" stop-opacity="${beamOpacity1}"/>
      <stop offset="40%" stop-color="${palette.gradientTo}" stop-opacity="${(beamOpacity1 * 0.45).toFixed(3)}"/>
      <stop offset="100%" stop-color="${palette.bg}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="orbSecondary" cx="${orb2X}%" cy="${orb2Y}%" r="54%">
      <stop offset="0%" stop-color="${palette.accentAlt}" stop-opacity="${beamOpacity2}"/>
      <stop offset="55%" stop-color="${palette.accentAlt}" stop-opacity="0.05"/>
      <stop offset="100%" stop-color="${palette.bg}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="silkWave1" x1="0%" y1="0%" x2="100%" y2="100%" gradientTransform="rotate(${angle}, 0.5, 0.5)">
      <stop offset="0%" stop-color="${palette.gradientFrom}" stop-opacity="${waveFill1}"/>
      <stop offset="55%" stop-color="${palette.accentAlt}" stop-opacity="${(waveFill1 * 0.55).toFixed(3)}"/>
      <stop offset="100%" stop-color="${palette.bg}" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="silkWave2" x1="10%" y1="100%" x2="90%" y2="0%">
      <stop offset="0%" stop-color="${palette.accentAlt}" stop-opacity="${waveFill2}"/>
      <stop offset="60%" stop-color="${palette.gradientTo}" stop-opacity="${(waveFill2 * 0.7).toFixed(3)}"/>
      <stop offset="100%" stop-color="${palette.bg}" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="rimHighlight" x1="0%" y1="100%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${palette.accent}" stop-opacity="0"/>
      <stop offset="45%" stop-color="${palette.accent}" stop-opacity="${isDark ? 0.52 : 0.4}"/>
      <stop offset="100%" stop-color="${palette.accentAlt}" stop-opacity="0.08"/>
    </linearGradient>
    <filter id="studioBlur" x="-25%" y="-25%" width="150%" height="150%">
      <feGaussianBlur stdDeviation="32"/>
    </filter>
    <pattern id="microTexture" width="24" height="24" patternUnits="userSpaceOnUse">
      <circle cx="12" cy="12" r="0.65" fill="${palette.textPrimary}" fill-opacity="${grainOpacity}"/>
    </pattern>
  </defs>

  <rect width="1280" height="720" fill="url(#bgGrad)"/>
  <rect width="1280" height="720" fill="url(#orbPrimary)"/>
  <rect width="1280" height="720" fill="url(#orbSecondary)"/>

  <!-- Layered architectural silk planes on the right hemisphere -->
  <path d="M 610 -80 C 840 160, 720 440, 1080 800 L 1360 800 L 1360 -80 Z" fill="url(#silkWave1)" filter="url(#studioBlur)"/>
  <path d="M 760 760 C 890 460, 1040 310, 1340 140 L 1340 760 Z" fill="url(#silkWave2)" filter="url(#studioBlur)"/>

  <!-- Sculptural luminous edge arcs (subtle gallery depth) -->
  <path d="M 690 740 C 840 420, 990 250, 1310 65" fill="none" stroke="url(#rimHighlight)" stroke-width="2"/>
  <path d="M 790 740 C 940 470, 1080 330, 1320 185" fill="none" stroke="${palette.accentAlt}" stroke-opacity="${isDark ? 0.22 : 0.16}" stroke-width="1.2"/>

  <!-- Soft translucent glass prism highlight -->
  <g opacity="${isDark ? 0.32 : 0.25}" transform="translate(1030, 320) rotate(-18)">
    <rect x="-130" y="-170" width="260" height="340" rx="44" fill="url(#silkWave1)" stroke="${palette.accent}" stroke-opacity="0.35" stroke-width="1"/>
    <rect x="-80" y="-110" width="220" height="260" rx="34" fill="url(#silkWave2)" stroke="${palette.accentAlt}" stroke-opacity="0.25" stroke-width="1"/>
  </g>

  <!-- Lightweight pure-vector micro-texture -->
  <rect width="1280" height="720" fill="url(#microTexture)"/>
</svg>`;
}

export function buildMasterContentArtSvg(designSystem: DesignSystem, seed = 'content'): string {
  const { palette, isDark } = designSystem;
  const h = hashString(`${designSystem.themeId}-${seed}`);
  const cornerGlow = isDark ? 0.14 : 0.10;
  const secGlow = isDark ? 0.09 : 0.06;
  const cx = 86 + (h % 10);

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" width="1280" height="720">
  <defs>
    <linearGradient id="cBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${palette.bg}"/>
      <stop offset="100%" stop-color="${isDark ? palette.surface : palette.bg}"/>
    </linearGradient>
    <radialGradient id="topRightGlow" cx="${cx}%" cy="8%" r="52%">
      <stop offset="0%" stop-color="${palette.accent}" stop-opacity="${cornerGlow}"/>
      <stop offset="100%" stop-color="${palette.bg}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="bottomLeftGlow" cx="8%" cy="94%" r="44%">
      <stop offset="0%" stop-color="${palette.accentAlt}" stop-opacity="${secGlow}"/>
      <stop offset="100%" stop-color="${palette.bg}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1280" height="720" fill="url(#cBg)"/>
  <rect width="1280" height="720" fill="url(#topRightGlow)"/>
  <rect width="1280" height="720" fill="url(#bottomLeftGlow)"/>
  <path d="M 960 -20 Q 1120 140 1300 220" fill="none" stroke="${palette.accent}" stroke-opacity="${isDark ? 0.14 : 0.1}" stroke-width="1.2"/>
</svg>`;
}

export function buildEditorialIllustrationSvg(
  designSystem: DesignSystem,
  topicHint = 'strategy',
  variantIndex = 0,
): string {
  const { palette, isDark } = designSystem;
  const mode = (hashString(topicHint) + variantIndex) % 6;
  const glassFill = isDark ? 'rgba(255,255,255,0.07)' : 'rgba(255,255,255,0.78)';
  const innerStroke = isDark ? 'rgba(255,255,255,0.18)' : 'rgba(15,23,42,0.12)';

  const commonDefs = `
    <linearGradient id="illBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${palette.surface}"/>
      <stop offset="100%" stop-color="${palette.surfaceAlt}"/>
    </linearGradient>
    <linearGradient id="accentGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${palette.gradientFrom}"/>
      <stop offset="100%" stop-color="${palette.gradientTo}"/>
    </linearGradient>
    <linearGradient id="altGrad" x1="0%" y1="100%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${palette.accentAlt}" stop-opacity="0.9"/>
      <stop offset="100%" stop-color="${palette.accent}" stop-opacity="0.35"/>
    </linearGradient>
    <radialGradient id="halo" cx="50%" cy="46%" r="54%">
      <stop offset="0%" stop-color="${palette.accent}" stop-opacity="${isDark ? 0.34 : 0.22}"/>
      <stop offset="60%" stop-color="${palette.accentAlt}" stop-opacity="${isDark ? 0.12 : 0.08}"/>
      <stop offset="100%" stop-color="${palette.surface}" stop-opacity="0"/>
    </radialGradient>
    <filter id="glowBlur" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="16"/>
    </filter>
  `;

  let body = '';
  if (mode === 0) {
    // Stacked translucent isometric glass architecture + core sphere
    body = `
      <g transform="translate(320, 360)">
        <ellipse cx="0" cy="155" rx="200" ry="42" fill="${palette.accent}" fill-opacity="0.14" filter="url(#glowBlur)"/>
        <polygon points="0,-175 195,-76 0,23 -195,-76" fill="url(#accentGrad)" fill-opacity="0.26" stroke="${palette.accent}" stroke-width="1.5"/>
        <polygon points="0,-100 195,-1 0,98 -195,-1" fill="${glassFill}" stroke="${innerStroke}" stroke-width="1.5"/>
        <polygon points="0,-25 195,74 0,173 -195,74" fill="url(#altGrad)" fill-opacity="0.28" stroke="${palette.accentAlt}" stroke-width="1.5"/>
        <circle cx="0" cy="-98" r="42" fill="url(#accentGrad)"/>
        <circle cx="-12" cy="-112" r="14" fill="#FFFFFF" fill-opacity="0.28"/>
      </g>
    `;
  } else if (mode === 1) {
    // Volumetric silk ribbons + sculptural crescent
    body = `
      <g>
        <path d="M -40 520 C 120 260, 360 440, 680 140 L 680 740 L -40 740 Z" fill="url(#accentGrad)" fill-opacity="0.22"/>
        <path d="M -20 600 C 180 340, 420 500, 680 240 L 680 740 L -20 740 Z" fill="url(#altGrad)" fill-opacity="0.25"/>
        <circle cx="320" cy="300" r="135" fill="url(#accentGrad)" fill-opacity="0.88"/>
        <circle cx="370" cy="260" r="120" fill="${palette.surface}" fill-opacity="0.92"/>
        <circle cx="290" cy="330" r="56" fill="${glassFill}" stroke="${innerStroke}" stroke-width="1.5"/>
      </g>
    `;
  } else if (mode === 2) {
    // Rising glass momentum columns + curve
    body = `
      <g transform="translate(80, 120)">
        <rect x="34" y="290" width="80" height="195" rx="18" fill="${glassFill}" stroke="${innerStroke}" stroke-width="1.5"/>
        <rect x="144" y="218" width="80" height="267" rx="18" fill="${glassFill}" stroke="${palette.border}" stroke-width="1.5"/>
        <rect x="254" y="138" width="80" height="347" rx="18" fill="url(#altGrad)" fill-opacity="0.38" stroke="${palette.accentAlt}" stroke-width="1.5"/>
        <rect x="364" y="56" width="80" height="429" rx="18" fill="url(#accentGrad)" fill-opacity="0.92"/>
        <path d="M 74 265 Q 205 182 404 34" fill="none" stroke="${palette.accent}" stroke-width="2.5" stroke-dasharray="6 6"/>
        <circle cx="404" cy="34" r="10" fill="${palette.textPrimary}" stroke="${palette.accent}" stroke-width="3"/>
      </g>
    `;
  } else if (mode === 3) {
    // Architectural crystal prisms
    body = `
      <g transform="translate(320, 360)">
        <polygon points="0,-220 180,-40 0,210 -180,-40" fill="url(#accentGrad)" fill-opacity="0.22" stroke="${palette.accent}" stroke-width="1.5"/>
        <polygon points="0,-220 180,-40 0,30" fill="url(#accentGrad)" fill-opacity="0.45"/>
        <polygon points="0,-220 -180,-40 0,30" fill="${glassFill}" stroke="${innerStroke}" stroke-width="1.2"/>
        <polygon points="0,30 180,-40 0,210" fill="url(#altGrad)" fill-opacity="0.32"/>
        <line x1="0" y1="-220" x2="0" y2="210" stroke="${innerStroke}" stroke-width="1.5"/>
      </g>
    `;
  } else if (mode === 4) {
    // Editorial Swiss Bauhaus composition
    body = `
      <g transform="translate(76, 98)">
        <rect x="24" y="24" width="230" height="230" rx="34" fill="${glassFill}" stroke="${innerStroke}" stroke-width="1.5"/>
        <circle cx="322" cy="224" r="142" fill="url(#accentGrad)" fill-opacity="0.88"/>
        <rect x="115" y="285" width="275" height="196" rx="28" fill="${palette.surface}" fill-opacity="0.88" stroke="${palette.accentAlt}" stroke-width="2"/>
        <circle cx="195" cy="383" r="48" fill="url(#altGrad)" fill-opacity="0.72"/>
        <rect x="270" y="346" width="88" height="14" rx="7" fill="${palette.accent}"/>
        <rect x="270" y="378" width="60" height="14" rx="7" fill="${palette.textMuted}" fill-opacity="0.45"/>
      </g>
    `;
  } else {
    // Precision orbital topology
    body = `
      <g transform="translate(320, 360)">
        <circle cx="0" cy="0" r="215" fill="none" stroke="${palette.border}" stroke-width="1.5"/>
        <circle cx="0" cy="0" r="154" fill="none" stroke="${palette.accent}" stroke-opacity="0.5" stroke-width="1.5" stroke-dasharray="8 8"/>
        <circle cx="0" cy="0" r="92" fill="url(#accentGrad)" fill-opacity="0.22" stroke="${palette.accent}" stroke-width="2"/>
        <circle cx="0" cy="0" r="38" fill="url(#accentGrad)"/>
        <circle cx="154" cy="-10" r="15" fill="${palette.accentAlt}"/>
        <circle cx="-116" cy="-106" r="12" fill="${palette.accent}"/>
        <circle cx="96" cy="122" r="18" fill="${palette.surface}" stroke="${palette.accent}" stroke-width="3"/>
      </g>
    `;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 720" width="640" height="720">
  <defs>${commonDefs}</defs>
  <rect width="640" height="720" rx="20" fill="url(#illBg)"/>
  <rect width="640" height="720" rx="20" fill="url(#halo)"/>
  ${body}
</svg>`;
}

function safeHex(val: string | undefined, fallback: string): string {
  if (!val) return fallback;
  const cleaned = val.trim();
  return /^#[0-9A-Fa-f]{6}$/.test(cleaned) ? cleaned.toUpperCase() : fallback;
}

function mixHex(aHex: string, bHex: string, t: number): string {
  const pa = [
    parseInt(aHex.slice(1, 3), 16),
    parseInt(aHex.slice(3, 5), 16),
    parseInt(aHex.slice(5, 7), 16),
  ];
  const pb = [
    parseInt(bHex.slice(1, 3), 16),
    parseInt(bHex.slice(3, 5), 16),
    parseInt(bHex.slice(5, 7), 16),
  ];
  const r = Math.round(pa[0] + (pb[0] - pa[0]) * t);
  const g = Math.round(pa[1] + (pb[1] - pa[1]) * t);
  const b = Math.round(pa[2] + (pb[2] - pa[2]) * t);
  return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

/**
 * Synthesizes a 100% NATIVE-EDITABLE vector scene SVG (using strictly <rect>/<path>/<circle>/<ellipse>/<polygon>
 * with solid hex paint & opacities — ZERO <linearGradient>/<filter>/transform — <= 42 primitives) so that
 * pptx-compiler compiles every offline visual slot directly into native editable PowerPoint <a:custGeom> shapes!
 */
export function buildNativeVectorSceneSvg(params: {
  prompt: string;
  width?: number;
  height?: number;
  designSystem: DesignSystem;
  slotColors?: [string, string, string, string];
  toneHint?: 'night' | 'warm-dark' | 'daylight' | 'bright';
  variantIndex?: number;
}): string {
  const { prompt, designSystem, slotColors, toneHint, variantIndex = 0 } = params;
  const { palette, isDark } = designSystem;
  const W = 320;
  const H = 220;

  const darkScene = toneHint === 'night' || toneHint === 'warm-dark' || (toneHint === undefined && isDark);
  const topHex = safeHex(slotColors?.[0], darkScene ? '#1F242D' : '#D9E2EC');
  const midHex = safeHex(slotColors?.[1], darkScene ? '#2C2F36' : '#8FA1B3');
  const botHex = safeHex(slotColors?.[2], darkScene ? '#1B1D22' : '#4A5568');
  const accHex = safeHex(slotColors?.[3], safeHex(palette.accent, '#C89B54'));

  const skyMid = mixHex(topHex, midHex, 0.5);
  const deepHex = mixHex(botHex, '#121316', 0.45);
  const softMist = mixHex(topHex, '#FAF6EE', darkScene ? 0.08 : 0.48);
  const warmGlow = mixHex(accHex, '#FDE6B8', 0.42);
  const roofSlate = mixHex(deepHex, '#262C36', 0.52);
  const foliageHex = mixHex(midHex, '#2F4D3A', 0.50);
  const p = (prompt || '').toLowerCase();
  const varMod = (hashString(prompt || 'scene') + variantIndex) % 3;
  // AGENTS.md #4 domain guardrail: prevent modern, rock, tech, gaming, cartoon, civic, patriotic,
  // educational, environmental, corporate, or waste-sorting topics from accidentally matching
  // classical Chinese heritage river-town / lantern-alley / stoneware-cuisine figurative SVGs!
  const isModernOrStylizedTopic =
    /beyond|rock|band|music|guitar|concert|stage|vinyl|tech|ai|cloud|chip|code|saas|finance|minecraft|spongebob|cartoon|anime|pixel|trash|waste|recycl|eco|environment|civic|school|edu|corporate|business|medical|energy|space|rocket|train|摇滚|乐队|音乐|吉他|演唱|专辑|唱片|黑胶|科技|人工智能|芯片|数据|算法|游戏|我的世界|海绵宝宝|卡通|动漫|绘本|垃圾|分类|环保|回收|厨余|有害|雷锋|志愿|中国梦|复兴|党建|支部|爱国|奋斗|教育|校园|宣讲|汇报|企业|商业|医疗|工业|现代|工程|能源|交通|高铁|火箭|航天|都市/.test(
      p,
    );
  const isWasteOrSurvivalFoodText =
    /剩菜|剩饭|厨余|垃圾|瓜皮|果壳|饱食度|维持生命|收集食物/.test(p);

  let layers = '';
  if (/地图|区位|路线|导航|\bmap\b|\broute\b/.test(p)) {
    // Minimalist vector cartography
    layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${deepHex}"/>
  <path d="M 0 144 Q 68 118 128 148 Q 204 176 320 132 L 320 174 Q 214 202 126 176 Q 60 156 0 178 Z" fill="${midHex}" fill-opacity="0.55"/>
  <path d="M 24 28 L 138 48 L 182 114 L 284 90" fill="none" stroke="${accHex}" stroke-width="2" stroke-opacity="0.72"/>
  <path d="M 74 14 L 62 126 M 148 16 L 164 132 M 224 20 L 210 130" fill="none" stroke="${accHex}" stroke-width="1.2" stroke-opacity="0.45"/>
  <path d="M 18 76 L 298 64 M 28 106 L 288 118" fill="none" stroke="${accHex}" stroke-width="1.2" stroke-opacity="0.40"/>
  <circle cx="164" cy="82" r="18" fill="${accHex}" fill-opacity="0.20"/>
  <circle cx="164" cy="82" r="6" fill="${accHex}"/>
  <circle cx="102" cy="58" r="4" fill="${warmGlow}"/>
  <circle cx="236" cy="96" r="4" fill="${warmGlow}"/>`;
  } else if (!isModernOrStylizedTopic && /航拍|风水|嘉陵江|江|河|山水|半岛|古城.*全景|aerial|river|landscape|ancient.*town/.test(p)) {
    // Sweeping river bend + distant layered peaks + stepped ancient town roofs + stone arch bridge
    const riverHex = mixHex(midHex, darkScene ? '#233645' : '#4C7A94', 0.55);
    const riverHi = mixHex(riverHex, warmGlow, 0.25);
    layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <rect x="0" y="42" width="${W}" height="56" fill="${skyMid}" fill-opacity="0.45"/>
  <circle cx="256" cy="44" r="12" fill="${warmGlow}" fill-opacity="${darkScene ? '0.22' : '0.26'}"/>
  <path d="M 0 88 Q 52 54 114 78 Q 186 42 254 72 Q 290 58 320 74 L 320 128 L 0 128 Z" fill="${mixHex(topHex, midHex, 0.7)}" fill-opacity="0.72"/>
  <path d="M 0 106 Q 74 74 158 98 Q 238 68 320 96 L 320 146 L 0 146 Z" fill="${mixHex(midHex, foliageHex, 0.45)}"/>
  <rect x="0" y="128" width="${W}" height="92" fill="${botHex}"/>
  <path d="M 22 152 C 36 86, 272 86, 294 152 C 308 194, 240 218, 160 218 C 76 218, 8 194, 22 152 Z" fill="${riverHex}"/>
  <path d="M 52 152 C 66 106, 248 106, 264 152 C 272 180, 220 198, 160 198 C 98 198, 44 180, 52 152 Z" fill="${foliageHex}"/>
  <path d="M 68 156 C 82 118, 232 118, 248 156 C 254 176, 210 190, 160 190 C 108 190, 62 176, 68 156 Z" fill="${roofSlate}"/>
  <polygon points="88,162 112,146 136,162" fill="${midHex}"/>
  <polygon points="124,158 156,138 188,158" fill="${mixHex(midHex, accHex, 0.35)}"/>
  <polygon points="172,162 200,144 228,162" fill="${midHex}"/>
  <polygon points="110,174 144,154 178,174" fill="${deepHex}"/>
  <polygon points="154,176 186,158 218,176" fill="${deepHex}"/>
  <rect x="134" y="160" width="48" height="7" fill="${warmGlow}" fill-opacity="${darkScene ? '0.85' : '0.45'}"/>
  <rect x="96" y="168" width="24" height="5" fill="${warmGlow}" fill-opacity="${darkScene ? '0.72' : '0.32'}"/>
  <rect x="196" y="168" width="24" height="5" fill="${warmGlow}" fill-opacity="${darkScene ? '0.72' : '0.32'}"/>
  <path d="M 38 192 Q 96 178 154 196 Q 222 210 286 190" fill="none" stroke="${riverHi}" stroke-width="2.5" stroke-opacity="0.65"/>
  <path d="M 64 202 L 106 184 L 114 188 L 72 206 Z" fill="${softMist}" fill-opacity="0.65"/>`;
  } else if (!isModernOrStylizedTopic && (/灯笼|夜景|夜市|红灯|民俗|night|lantern|dusk/.test(p) || (toneHint === 'warm-dark' && !/牛肉|醋|皮影|川剧/.test(p)))) {
    // Atmospheric lantern-lit night ancient street with perspective eaves & warm cobblestones
    const lanternRed = '#C42B23';
    layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${deepHex}"/>
  <rect x="0" y="138" width="${W}" height="82" fill="${mixHex(botHex, '#181412', 0.5)}"/>
  <polygon points="0,16 118,74 118,166 0,202" fill="${mixHex(deepHex, '#2A1D18', 0.72)}"/>
  <polygon points="320,16 202,74 202,166 320,202" fill="${mixHex(deepHex, '#2A1D18', 0.72)}"/>
  <polygon points="0,12 132,76 118,86 0,34" fill="${roofSlate}"/>
  <polygon points="320,12 188,76 202,86 320,34" fill="${roofSlate}"/>
  <polygon points="118,166 202,166 292,220 28,220" fill="${mixHex(botHex, accHex, 0.25)}" fill-opacity="0.75"/>
  <rect x="136" y="108" width="48" height="58" fill="${mixHex(deepHex, '#38251C', 0.6)}"/>
  <path d="M 122 108 Q 160 88 198 108 L 188 114 L 132 114 Z" fill="${roofSlate}"/>
  <rect x="150" y="132" width="20" height="34" fill="${warmGlow}" fill-opacity="0.48"/>
  <circle cx="56" cy="78" r="24" fill="${warmGlow}" fill-opacity="0.22"/>
  <ellipse cx="56" cy="78" rx="11" ry="14" fill="${lanternRed}"/>
  <rect x="52" y="63" width="8" height="3" fill="${warmGlow}"/>
  <circle cx="98" cy="96" r="17" fill="${warmGlow}" fill-opacity="0.22"/>
  <ellipse cx="98" cy="96" rx="8" ry="11" fill="${lanternRed}"/>
  <circle cx="264" cy="78" r="24" fill="${warmGlow}" fill-opacity="0.22"/>
  <ellipse cx="264" cy="78" rx="11" ry="14" fill="${lanternRed}"/>
  <rect x="260" y="63" width="8" height="3" fill="${warmGlow}"/>
  <circle cx="222" cy="96" r="17" fill="${warmGlow}" fill-opacity="0.22"/>
  <ellipse cx="222" cy="96" rx="8" ry="11" fill="${lanternRed}"/>
  <ellipse cx="160" cy="192" rx="64" ry="12" fill="${warmGlow}" fill-opacity="0.24"/>`;
  } else if (!isModernOrStylizedTopic && /醋|酒|酱|瓶|瓶装|vinegar|bottle|jar/.test(p)) {
    // Traditional artisanal vinegar / stoneware bottles & jar still-life
    const bottleDark = mixHex(deepHex, '#2B1610', 0.65);
    const labelGold = '#E4C07A';
    layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <rect x="0" y="136" width="${W}" height="84" fill="${botHex}"/>
  <ellipse cx="160" cy="176" rx="118" ry="20" fill="${deepHex}" fill-opacity="0.35"/>
  <ellipse cx="92" cy="138" rx="34" ry="38" fill="${mixHex(midHex, '#4A2C1D', 0.55)}"/>
  <rect x="70" y="96" width="44" height="14" rx="4" fill="${accHex}"/>
  <rect x="74" y="124" width="36" height="24" rx="3" fill="${labelGold}"/>
  <rect x="148" y="68" width="48" height="106" rx="10" fill="${bottleDark}"/>
  <rect x="162" y="42" width="20" height="30" rx="3" fill="${bottleDark}"/>
  <rect x="160" y="36" width="24" height="10" rx="2" fill="#9B1D1E"/>
  <rect x="156" y="102" width="32" height="44" rx="3" fill="${labelGold}"/>
  <rect x="164" y="110" width="16" height="28" fill="#8A1A1B"/>
  <rect x="210" y="82" width="44" height="92" rx="9" fill="${bottleDark}"/>
  <rect x="223" y="58" width="18" height="28" rx="3" fill="${bottleDark}"/>
  <rect x="221" y="52" width="22" height="9" rx="2" fill="#9B1D1E"/>
  <rect x="218" y="112" width="28" height="38" rx="3" fill="${labelGold}"/>`;
  } else if (!isModernOrStylizedTopic && !isWasteOrSurvivalFoodText && /牛肉|美食|小吃|非遗|皮影|川剧|戏曲|菜|食|茶|food|cuisine|opera|shadow/.test(p)) {
    const isShadow = /皮影|shadow/.test(p);
    const isOpera = /川剧|戏曲|opera/.test(p);
    if (isShadow) {
      // Warm backlit shadow-puppetry stage screen
      layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${mixHex(accHex, '#F2C572', 0.52)}"/>
  <rect x="0" y="156" width="${W}" height="64" fill="${deepHex}"/>
  <circle cx="160" cy="96" r="88" fill="#FCE5B0" fill-opacity="0.58"/>
  <path d="M 88 158 L 106 104 L 128 118 L 122 158 Z" fill="#1C1512"/>
  <circle cx="110" cy="86" r="14" fill="#1C1512"/>
  <path d="M 96 76 Q 112 58 134 74" fill="none" stroke="#1C1512" stroke-width="4"/>
  <path d="M 122 114 L 154 98" fill="none" stroke="#1C1512" stroke-width="3.5"/>
  <path d="M 192 158 L 204 102 L 232 114 L 226 158 Z" fill="#1C1512"/>
  <circle cx="212" cy="84" r="14" fill="#1C1512"/>
  <path d="M 198 114 L 166 102" fill="none" stroke="#1C1512" stroke-width="3.5"/>`;
    } else if (isOpera) {
      // Sichuan opera face-changing stage figure in crimson & gold robes
      layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${deepHex}"/>
  <rect x="0" y="148" width="${W}" height="72" fill="${botHex}"/>
  <circle cx="160" cy="94" r="68" fill="${accHex}" fill-opacity="0.22"/>
  <path d="M 96 184 L 122 96 L 198 96 L 224 184 Z" fill="#A61D22"/>
  <path d="M 64 114 Q 98 96 126 112 L 116 146 Q 82 142 64 114 Z" fill="#F4EDE0"/>
  <path d="M 256 114 Q 222 96 194 112 L 204 146 Q 238 142 256 114 Z" fill="#2A5E9E"/>
  <ellipse cx="160" cy="72" rx="18" ry="22" fill="#F6E9D6"/>
  <path d="M 134 58 Q 160 32 186 58 L 178 66 L 142 66 Z" fill="#D9A74A"/>
  <circle cx="140" cy="54" r="6" fill="#C42B23"/>
  <circle cx="180" cy="54" r="6" fill="#C42B23"/>
  <rect x="148" y="110" width="24" height="58" rx="4" fill="#D9A74A"/>`;
    } else {
      // Plated culinary delicacy on stoneware bowl
      layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <rect x="0" y="114" width="${W}" height="106" fill="${botHex}"/>
  <ellipse cx="160" cy="144" rx="108" ry="44" fill="${deepHex}" fill-opacity="0.38"/>
  <ellipse cx="160" cy="126" rx="100" ry="48" fill="#F4ECE1"/>
  <ellipse cx="160" cy="120" rx="84" ry="38" fill="${mixHex(midHex, '#6B2F1F', 0.5)}"/>
  <ellipse cx="132" cy="112" rx="30" ry="16" fill="#8C3626"/>
  <ellipse cx="184" cy="118" rx="32" ry="17" fill="#73291C"/>
  <ellipse cx="158" cy="104" rx="28" ry="14" fill="${accHex}"/>
  <ellipse cx="150" cy="128" rx="26" ry="12" fill="#9E4229"/>
  <circle cx="144" cy="108" r="5" fill="#4C7A3C"/>
  <circle cx="176" cy="108" r="5" fill="#4C7A3C"/>
  <circle cx="162" cy="118" r="4" fill="${warmGlow}"/>`;
    }
  } else if (!isModernOrStylizedTopic && /街|巷|四合院|院落|民居|胡同|木雕|alley|courtyard|lane/.test(p)) {
    const isCourtyard = /四合院|院落|民居|courtyard/.test(p);
    layers = isCourtyard
      ? `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <rect x="0" y="142" width="${W}" height="78" fill="${mixHex(botHex, '#A6A095', 0.35)}"/>
  <path d="M 42 104 Q 160 66 278 104 L 258 114 L 62 114 Z" fill="${roofSlate}"/>
  <rect x="68" y="114" width="184" height="58" fill="${mixHex(midHex, '#4A3C31', 0.45)}"/>
  <rect x="82" y="114" width="10" height="58" fill="#5A2E20"/>
  <rect x="134" y="114" width="10" height="58" fill="#5A2E20"/>
  <rect x="176" y="114" width="10" height="58" fill="#5A2E20"/>
  <rect x="228" y="114" width="10" height="58" fill="#5A2E20"/>
  <rect x="144" y="128" width="32" height="44" fill="${deepHex}"/>
  <rect x="140" y="116" width="40" height="10" fill="${accHex}"/>
  <circle cx="46" cy="148" r="28" fill="${foliageHex}"/>
  <circle cx="274" cy="148" r="28" fill="${foliageHex}"/>
  <polygon points="124,172 196,172 224,220 96,220" fill="${mixHex(topHex, botHex, 0.4)}"/>`
      : `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <rect x="0" y="130" width="${W}" height="90" fill="${botHex}"/>
  <polygon points="0,10 112,66 112,158 0,206" fill="${deepHex}"/>
  <polygon points="320,10 208,66 208,158 320,206" fill="${deepHex}"/>
  <polygon points="0,30 120,76 112,88 0,52" fill="${roofSlate}"/>
  <polygon points="320,30 200,76 208,88 320,52" fill="${roofSlate}"/>
  <rect x="112" y="88" width="96" height="70" fill="${mixHex(midHex, deepHex, 0.45)}"/>
  <polygon points="98,90 160,64 222,90" fill="${roofSlate}"/>
  <rect x="144" y="114" width="32" height="44" fill="${accHex}" fill-opacity="0.72"/>
  <polygon points="112,158 208,158 286,220 34,220" fill="${mixHex(botHex, topHex, 0.35)}"/>
  <path d="M 160 158 L 160 220" fill="none" stroke="${deepHex}" stroke-width="1.5" stroke-opacity="0.35"/>`;
  } else if (!isModernOrStylizedTopic && /祠|庙|楼|阁|贡院|科举|城门|古建|三国|飞檐|建筑|temple|pavilion|tower|palace|gate|building/.test(p)) {
    // 3 distinct classical Chinese architectural silhouettes keyed by keyword + variantIndex!
    const isTower = /城楼|钟楼|鼓楼|古楼|高楼|楼阁|塔|阁|tower|pagoda/.test(p) || varMod === 2;
    const isGateWall = /贡院|科举|城门|gate|exam/.test(p) || varMod === 1;
    if (isTower) {
      // Multi-story soaring riverside pagoda/pavilion over tiled rooftops
      layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <rect x="0" y="72" width="${W}" height="74" fill="${skyMid}" fill-opacity="0.55"/>
  <path d="M 0 132 Q 72 108 154 128 Q 236 104 320 124 L 320 220 L 0 220 Z" fill="${botHex}"/>
  <path d="M 122 52 Q 160 32 198 52 L 188 58 L 132 58 Z" fill="${roofSlate}"/>
  <rect x="138" y="58" width="44" height="22" fill="${mixHex(accHex, '#6B2A22', 0.45)}"/>
  <path d="M 104 84 Q 160 62 216 84 L 204 92 L 116 92 Z" fill="${roofSlate}"/>
  <rect x="124" y="92" width="72" height="28" fill="${mixHex(accHex, '#6B2A22', 0.55)}"/>
  <path d="M 88 124 Q 160 98 232 124 L 218 134 L 102 134 Z" fill="${roofSlate}"/>
  <rect x="112" y="134" width="96" height="44" fill="${deepHex}"/>
  <rect x="148" y="146" width="24" height="32" rx="12" fill="${warmGlow}" fill-opacity="0.45"/>
  <polygon points="0,164 68,144 134,174 0,188" fill="${mixHex(roofSlate, midHex, 0.35)}"/>
  <polygon points="188,174 256,146 320,164 320,188" fill="${mixHex(roofSlate, midHex, 0.35)}"/>
  <polygon points="24,186 112,164 196,192 24,220" fill="${deepHex}"/>
  <polygon points="136,194 236,166 320,188 320,220" fill="${roofSlate}"/>`;
    } else if (isGateWall) {
      // Vermilion-walled classical Imperial Hall / Courtyard Gatehouse
      const wallRed = mixHex(accHex, '#8E2924', 0.55);
      layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <rect x="0" y="158" width="${W}" height="62" fill="${mixHex(botHex, '#A39C92', 0.4)}"/>
  <rect x="16" y="112" width="288" height="58" fill="${wallRed}"/>
  <rect x="16" y="106" width="288" height="8" fill="${roofSlate}"/>
  <circle cx="42" cy="96" r="34" fill="${foliageHex}" fill-opacity="0.85"/>
  <circle cx="278" cy="96" r="34" fill="${foliageHex}" fill-opacity="0.85"/>
  <path d="M 68 88 Q 160 52 252 88 L 234 98 L 86 98 Z" fill="${roofSlate}"/>
  <rect x="94" y="98" width="132" height="72" fill="${mixHex(deepHex, '#3D241C', 0.55)}"/>
  <rect x="114" y="114" width="26" height="56" fill="#2A1612"/>
  <rect x="147" y="112" width="26" height="58" fill="#1F110E"/>
  <rect x="180" y="114" width="26" height="56" fill="#2A1612"/>
  <rect x="136" y="100" width="48" height="12" fill="${warmGlow}"/>
  <rect x="80" y="168" width="160" height="10" fill="${softMist}"/>`;
    } else {
      // Grand ceremonial temple facade with upturned double eaves & timber pillars
      layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <rect x="0" y="64" width="${W}" height="68" fill="${skyMid}" fill-opacity="0.52"/>
  <rect x="0" y="154" width="${W}" height="66" fill="${botHex}"/>
  <circle cx="46" cy="138" r="36" fill="${foliageHex}" fill-opacity="0.86"/>
  <circle cx="274" cy="138" r="36" fill="${foliageHex}" fill-opacity="0.86"/>
  <path d="M 76 74 Q 160 40 244 74 L 222 84 L 98 84 Z" fill="${roofSlate}"/>
  <rect x="112" y="84" width="96" height="22" fill="${mixHex(midHex, deepHex, 0.35)}"/>
  <path d="M 46 116 Q 160 76 274 116 L 246 126 L 74 126 Z" fill="${roofSlate}"/>
  <rect x="86" y="126" width="148" height="46" fill="${mixHex(midHex, deepHex, 0.42)}"/>
  <rect x="102" y="126" width="10" height="46" fill="${accHex}"/>
  <rect x="138" y="126" width="10" height="46" fill="${accHex}"/>
  <rect x="172" y="126" width="10" height="46" fill="${accHex}"/>
  <rect x="208" y="126" width="10" height="46" fill="${accHex}"/>
  <rect x="134" y="130" width="52" height="13" fill="${warmGlow}" fill-opacity="0.82"/>
  <rect x="64" y="170" width="192" height="14" fill="${softMist}"/>`;
    }
  } else {
    // Universal modern editorial geometric / architectural scene in exact slot palette
    if (varMod === 0) {
      layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <rect x="0" y="96" width="${W}" height="124" fill="${botHex}"/>
  <circle cx="228" cy="68" r="46" fill="${accHex}" fill-opacity="0.38"/>
  <rect x="34" y="64" width="68" height="118" rx="6" fill="${midHex}"/>
  <rect x="114" y="42" width="84" height="140" rx="6" fill="${deepHex}"/>
  <rect x="210" y="88" width="76" height="94" rx="6" fill="${mixHex(midHex, accHex, 0.35)}"/>
  <path d="M 28 164 Q 124 98 292 52" fill="none" stroke="${warmGlow}" stroke-width="2.5"/>`;
    } else if (varMod === 1) {
      layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <path d="M 0 132 Q 96 76 196 118 Q 264 146 320 96 L 320 220 L 0 220 Z" fill="${midHex}"/>
  <path d="M 0 162 Q 112 122 214 156 Q 272 174 320 144 L 320 220 L 0 220 Z" fill="${botHex}"/>
  <circle cx="102" cy="76" r="34" fill="${accHex}" fill-opacity="0.72"/>
  <circle cx="102" cy="76" r="18" fill="${warmGlow}" fill-opacity="0.55"/>`;
    } else {
      layers = `
  <rect x="0" y="0" width="${W}" height="${H}" fill="${topHex}"/>
  <polygon points="0,220 132,68 258,220" fill="${midHex}"/>
  <polygon points="118,220 228,88 320,220" fill="${botHex}"/>
  <circle cx="240" cy="58" r="26" fill="${accHex}" fill-opacity="0.78"/>
  <rect x="0" y="176" width="${W}" height="44" fill="${deepHex}" fill-opacity="0.52"/>`;
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}">${layers}</svg>`;
}
