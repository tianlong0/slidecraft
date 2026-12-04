import type { DesignSystem, ThemeId } from '@/lib/schema/slide-spec';

export type ManualThemeId = Exclude<ThemeId, 'auto-adaptive'>;

export const AUTO_ADAPTIVE_THEME: DesignSystem = {
  themeId: 'auto-adaptive',
  name: '智能随题定制 · Auto Art Direction',
  tagline: 'AI 担任美术总监，按主题与受众自动定制色板、明暗基调、字体与具象主视觉',
  isDark: false,
  palette: {
    bg: '#F7F5F0',
    surface: '#FFFFFF',
    surfaceAlt: '#EFECE4',
    textPrimary: '#18181B',
    textSecondary: '#4B4B52',
    textMuted: '#787882',
    accent: '#B45309',
    accentSoft: '#FEF3C7',
    accentAlt: '#0F766E',
    border: '#E4DFD5',
    gradientFrom: '#B45309',
    gradientTo: '#D97706',
  },
  typography: {
    headingFont: 'Microsoft YaHei',
    bodyFont: 'Microsoft YaHei',
    editorialFont: 'Noto Serif SC',
  },
  visualMood:
    'topic-tailored art direction, refined editorial studio lighting, authentic cultural or domain-grounded atmosphere, crisp high-contrast typography',
};

export const THEME_PRESETS: Record<ThemeId, DesignSystem> = {
  'auto-adaptive': AUTO_ADAPTIVE_THEME,
  'obsidian-gold': {
    themeId: 'obsidian-gold',
    name: '黑曜鎏金 · Obsidian Gold',
    tagline: '奢华发布会 / 高端战略 / 年度商业叙事',
    isDark: true,
    palette: {
      bg: '#090B10',
      surface: '#121622',
      surfaceAlt: '#1A2032',
      textPrimary: '#F7F5F0',
      textSecondary: '#C8C3B8',
      textMuted: '#8B90A0',
      accent: '#E2B866',
      accentSoft: '#2B2418',
      accentAlt: '#5EB6E5',
      border: '#272E42',
      gradientFrom: '#E2B866',
      gradientTo: '#B87E32',
    },
    typography: {
      headingFont: 'Microsoft YaHei',
      bodyFont: 'Microsoft YaHei',
      editorialFont: 'Noto Serif SC',
    },
    visualMood:
      'deep matte obsidian tonal palette, warm brushed champagne-gold studio rim lighting, refined chiaroscuro depth, clean executive color grading',
  },
  'editorial-ivory': {
    themeId: 'editorial-ivory',
    name: '杂志象牙 · Editorial Ivory',
    tagline: '品牌美学 / 咨询提案 / 建筑与人文设计',
    isDark: false,
    palette: {
      bg: '#F7F3EC',
      surface: '#FFFFFF',
      surfaceAlt: '#EFE9DE',
      textPrimary: '#1A1917',
      textSecondary: '#4E4A44',
      textMuted: '#857E74',
      accent: '#C2593F',
      accentSoft: '#F6E4DE',
      accentAlt: '#2E5E53',
      border: '#E2D9CB',
      gradientFrom: '#C2593F',
      gradientTo: '#E0875E',
    },
    typography: {
      headingFont: 'Microsoft YaHei',
      bodyFont: 'Microsoft YaHei',
      editorialFont: 'Noto Serif SC',
    },
    visualMood:
      'warm museum ivory paper tonal palette, soft natural daylight illumination, subtle fine-art print grain, calm archival editorial color grading',
  },
  'arctic-glass': {
    themeId: 'arctic-glass',
    name: '极地冰川 · Arctic Glass',
    tagline: '科技 SaaS / AI 产品 / 医疗健康与金融科技',
    isDark: false,
    palette: {
      bg: '#F3F7FC',
      surface: '#FFFFFF',
      surfaceAlt: '#E7F0FA',
      textPrimary: '#0F172A',
      textSecondary: '#334155',
      textMuted: '#64748B',
      accent: '#1D63ED',
      accentSoft: '#DCE9FE',
      accentAlt: '#0891B2',
      border: '#D5E1F0',
      gradientFrom: '#1D63ED',
      gradientTo: '#06B6D4',
    },
    typography: {
      headingFont: 'Microsoft YaHei',
      bodyFont: 'Microsoft YaHei',
      editorialFont: 'Microsoft YaHei',
    },
    visualMood:
      'crisp cool-white daylight tonal palette, clean translucent frosted-glass UI material, high-clarity Apple keynote studio illumination',
  },
  'emerald-executive': {
    themeId: 'emerald-executive',
    name: '深邃祖母绿 · Emerald Executive',
    tagline: '麦肯锡咨询风 / ESG 新能源 / 资本投研报告',
    isDark: true,
    palette: {
      bg: '#071714',
      surface: '#0E2420',
      surfaceAlt: '#15342E',
      textPrimary: '#F2F7F5',
      textSecondary: '#BED3CC',
      textMuted: '#7DA196',
      accent: '#2ED199',
      accentSoft: '#12382D',
      accentAlt: '#D9C27E',
      border: '#20473E',
      gradientFrom: '#2ED199',
      gradientTo: '#0F8E72',
    },
    typography: {
      headingFont: 'Microsoft YaHei',
      bodyFont: 'Microsoft YaHei',
      editorialFont: 'Noto Serif SC',
    },
    visualMood:
      'deep forest-emerald matte tonal palette, understated warm-mint and muted-gold ambient lighting, calm institutional executive studio grading',
  },
  'aurora-violet': {
    themeId: 'aurora-violet',
    name: '极光星云 · Aurora Violet',
    tagline: '大模型前沿 / 互联网创新 / 开发者大会',
    isDark: true,
    palette: {
      bg: '#0B0917',
      surface: '#141129',
      surfaceAlt: '#1E193C',
      textPrimary: '#F6F4FF',
      textSecondary: '#C5C0E2',
      textMuted: '#8680AB',
      accent: '#8B5CF6',
      accentSoft: '#271E4F',
      accentAlt: '#22D3EE',
      border: '#2D2754',
      gradientFrom: '#8B5CF6',
      gradientTo: '#22D3EE',
    },
    typography: {
      headingFont: 'Microsoft YaHei',
      bodyFont: 'Microsoft YaHei',
      editorialFont: 'Microsoft YaHei',
    },
    visualMood:
      'deep twilight-indigo tonal palette, subtle cool-violet and cyan edge lighting, modern frosted-glass material depth, high-contrast studio grading',
  },
  'swiss-minimal': {
    themeId: 'swiss-minimal',
    name: '瑞士网格 · Swiss Minimal',
    tagline: '硬核产品设计 / 学术研究 / 极简建筑感汇报',
    isDark: false,
    palette: {
      bg: '#FAFAFA',
      surface: '#FFFFFF',
      surfaceAlt: '#F0F0F2',
      textPrimary: '#111113',
      textSecondary: '#3F3F46',
      textMuted: '#71717A',
      accent: '#E11D48',
      accentSoft: '#FCE7EC',
      accentAlt: '#18181B',
      border: '#E4E4E7',
      gradientFrom: '#E11D48',
      gradientTo: '#FB7185',
    },
    typography: {
      headingFont: 'Microsoft YaHei',
      bodyFont: 'Microsoft YaHei',
      editorialFont: 'Microsoft YaHei',
    },
    visualMood:
      'crisp off-white architectural matte surface, Swiss international typographic discipline, clean neutral studio shadows with restrained crimson accent',
  },
};

export const MANUAL_THEME_LIST: DesignSystem[] = (
  [
    'obsidian-gold',
    'editorial-ivory',
    'arctic-glass',
    'emerald-executive',
    'aurora-violet',
    'swiss-minimal',
  ] as ManualThemeId[]
).map((id) => THEME_PRESETS[id]);

export const THEME_LIST: DesignSystem[] = MANUAL_THEME_LIST;

export function resolveConcreteThemeId(
  themeId: ThemeId,
  fallback: ManualThemeId = 'obsidian-gold',
): ManualThemeId {
  if (themeId === 'auto-adaptive') return fallback;
  return themeId in THEME_PRESETS ? (themeId as ManualThemeId) : fallback;
}

export function cloneThemePreset(
  themeId: ThemeId,
  overrides?: Partial<
    Pick<DesignSystem, 'brandName' | 'brandLogoDataUrl' | 'customStylePrompt'>
  >,
): DesignSystem {
  const base = THEME_PRESETS[themeId] ?? THEME_PRESETS['obsidian-gold'];
  return {
    ...base,
    palette: { ...base.palette },
    typography: { ...base.typography },
    ...(base.visualMotifs
      ? {
          visualMotifs: {
            ...base.visualMotifs,
            accentMotifs: base.visualMotifs.accentMotifs
              ? [...base.visualMotifs.accentMotifs]
              : undefined,
          },
        }
      : {}),
    brandName: overrides?.brandName,
    brandLogoDataUrl: overrides?.brandLogoDataUrl,
    customStylePrompt: overrides?.customStylePrompt,
  };
}
