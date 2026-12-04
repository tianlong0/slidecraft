import { cloneThemePreset } from '@/lib/themes/presets';
import type { DeckSpec, ThemeId } from '@/lib/schema/slide-spec';
import {
  buildEditorialIllustrationSvg,
  buildMasterContentArtSvg,
  buildMasterCoverArtSvg,
  svgToDataUrl,
} from '@/lib/visuals/svg-art';

export function createShowcaseDemoDeck(
  themeId: ThemeId = 'obsidian-gold',
  brandName = '幻构动力 · SlideCraft',
): DeckSpec {
  const deckTitle = '2026 智能商业增长引擎：产品战略与年度发布';
  const ds = cloneThemePreset(themeId, { brandName });
  ds.deckTitle = deckTitle;
  ds.masterCoverBg = svgToDataUrl(buildMasterCoverArtSvg(ds, 'showcase-cover'));
  ds.masterContentBg = svgToDataUrl(buildMasterContentArtSvg(ds, 'showcase-content'));

  const now = new Date().toISOString();

  return {
    id: `demo_${Date.now().toString(36)}`,
    title: deckTitle,
    subtitle: '以高审美分层视觉架构与确定性排版内核，重构下一代企业级可编辑演示体验',
    language: 'zh-CN',
    themeId,
    designSystem: ds,
    createdAt: now,
    updatedAt: now,
    slides: [
      {
        id: 'slide-1',
        archetype: 'hero-cover',
        kicker: '2026 PRODUCT STRATEGY · 年度战略发布',
        title: '智构商业增长新引擎\n视觉与效率的双重跃迁',
        subtitle:
          '告别传统套壳软件的死板方框与不可编辑图片。通过分层视觉资产、声明式排版与原生编译，实现交付级精品演示。',
        takeaway: '2026 Q4 · 客户交付演示版',
        speakerNotes: '开场点明核心价值：既要达到设计师级视觉水准，又必须 100% 兼容 WPS 与 Office 原生修改。',
        items: [
          {
            tag: 'DESIGN LAYER',
            title: '无字高质感底图与品牌视觉锁',
          },
          {
            tag: 'LAYOUT KERNEL',
            title: 'Chromium 实测零溢出自动精修',
          },
          {
            tag: '100% EDITABLE',
            title: 'WPS / PowerPoint 原生组件导出',
          },
        ],
      },
      {
        id: 'slide-2',
        archetype: 'agenda-roadmap',
        kicker: '01 · STRATEGIC AGENDA',
        title: '本次战略发布与方案汇报核心议程',
        subtitle: '从行业痛点切入，完整拆解技术护城河、商业业绩与下一年度交付路线',
        takeaway: '核心主线：为什么「高审美 + 全可编辑」是下一代办公工具的分水岭',
        speakerNotes: '用清晰的四段式议程引导听众快速建立全局预期。',
        items: [
          {
            tag: 'PAIN POINT',
            title: '行业困局与代差机会',
            description: '拆解现有 AI PPT 工具“好看改不了、能改不好看”的不可能三角',
            highlight: true,
          },
          {
            tag: 'ARCHITECTURE',
            title: '四位一体核心引擎',
            description: '设计系统锁、声明式 DSL、无头排版编译器与视觉质检闭环',
          },
          {
            tag: 'TRACTION',
            title: '增长数据与标杆验证',
            description: '过去四个季度核心指标增速、客户留存表现与效率提升实测',
          },
          {
            tag: 'ROADMAP',
            title: '2026 商业化演进蓝图',
            description: '从单点生成走向企业级母版洗稿、多模态参考复刻与生态集成',
          },
        ],
      },
      {
        id: 'slide-3',
        archetype: 'bento-grid',
        kicker: '02 · PRODUCT MATRIX',
        title: '面向企业交付的四维核心能力矩阵',
        subtitle: '以确定性工程替代大模型盲猜像素，保障每一页皆可上台演讲',
        takeaway: '核心突破：把排版计算交给浏览器内核，把创意审美交给分层视觉引擎',
        speakerNotes: '重点强调第一个高亮主卡片的分层编译能力，以及右侧对中文排版的深度优化。',
        items: [
          {
            tag: 'CORE ENGINE',
            value: '99.4%',
            title: '声明式排版与原生 OOXML 无损编译',
            description:
              '大模型只负责声明高层级语义布局（Bento、双栏、指标卡），编译器自动计算精确几何坐标并注入东亚字体标签。',
            highlight: true,
            bullets: [
              '内置 12 套经由设计团队打磨的现代版式原型',
              '导出文件在 WPS 12.1 中文字、图表、表格全原生可改',
              '彻底解决传统脚本导出在中文环境下回退宋体的问题',
            ],
          },
          {
            tag: 'VISUAL ART',
            title: '风格参考锁与无字分层资产',
            description: '先锁定全局色板与光影氛围，再生成干净无字的封面主视觉与独立插画，零擦除糊斑。',
            bullets: ['支持上传客户参考图自动提炼色板', '6 套高对比度商业设计系统一键切换'],
          },
          {
            tag: 'AUTO AUDIT',
            title: '双级视觉质检自愈闭环',
            description: '第一级毫秒级 DOM 测算自动消除文字溢出；第二级可选视觉大模型打分定向精修。',
            bullets: ['4 轮自动字号与行距自适应防溢出', '高密度信息页零遮挡、零越界'],
          },
          {
            tag: 'DOC TO DECK',
            title: '长文档与标书级信息提纯',
            description: '原生支持解析 Word、PDF、Markdown 方案文档，自动提炼金句标题与可编辑图表数据。',
          },
        ],
      },
      {
        id: 'slide-4',
        archetype: 'big-metrics',
        kicker: '03 · VERIFIED IMPACT',
        title: '核心生产力指标与商业验证表现',
        subtitle: '基于首批 120+ 咨询顾问与企业市场团队的真实交付周期统计',
        takeaway: '对比传统人工从零排版或通用 AI 返工，单份汇报净交付耗时平均下降 78%',
        speakerNotes: '用大数字直观证明投入产出比，重点突出 100% 可编辑率避免二次重做。',
        items: [
          {
            tag: 'EFFICIENCY',
            value: '4.6',
            unit: '倍',
            delta: '耗时降低 78%',
            title: '专业级汇报制作提效幅度',
            description: '从长篇 Word 方案到可上台演示稿，平均制作周期由 6.5 小时缩短至 1.4 小时',
            highlight: true,
          },
          {
            tag: 'FIDELITY',
            value: '100',
            unit: '%',
            delta: '零死图锁定',
            title: 'WPS / Office 原生编辑率',
            description: '每一处标题、卡片、数据图表与对比表格均可双击直改，彻底告别整图覆盖',
          },
          {
            tag: 'OVERFLOW FREE',
            value: '0',
            unit: '处',
            delta: 'Chromium 实测',
            title: '导出页面文字溢出与遮挡',
            description: '通过 1280×720 真实字体度量与多轮自愈微调，从物理层消灭排版崩坏',
          },
        ],
      },
      {
        id: 'slide-5',
        archetype: 'magazine-asymmetric',
        kicker: '04 · ARCHITECTURAL INSIGHT',
        title: '为什么「分层视觉 + 中间语言」能打破精美度天花板',
        subtitle: '将视觉审美与结构化可编辑解耦，各司其职而非强行二选一',
        takeaway: '设计感来自光影、克制留白与材质深度；可编辑来自原生矢量与标准化组件',
        speakerNotes: '配合左侧高质感视觉主图与极简杂志排版，向客户解释我们的技术路线与普通市面 AI PPT 的本质区别。',
        visual: {
          mode: 'bespoke-illustration',
          placement: 'left',
          imageDataUrl: svgToDataUrl(
            buildEditorialIllustrationSvg(ds, 'layered-architecture', 0),
          ),
        },
        items: [
          {
            title: '视觉层独立渲染，告别程序员扁平色块',
            description: '背景光影、体积感网格与概念插画由视觉引擎专门生成高分辨率无字图层，拉满第一眼高级感。',
          },
          {
            title: '排版层声明语义，杜绝大模型盲算像素',
            description: 'AI 不再猜 x/y 坐标，而是像前端工程师写现代布局一样声明主次层级与网格关系。',
          },
          {
            title: '编译层严格校验，1:1 对齐本地字体度量',
            description: '在本地微软雅黑与思源黑体环境中实际渲染测量，确保网页所见即 WPS 所得。',
          },
        ],
      },
      {
        id: 'slide-6',
        archetype: 'data-chart',
        kicker: '05 · GROWTH ANALYTICS',
        title: '年度交付效率与企业付费转化趋势',
        subtitle: '右侧图表为真实 PowerPoint 原生图表对象，导出后可在 WPS 中直接修改数据源',
        takeaway: 'Q3 上线「原生图表 + 企业级排版闭环」后，客户复购率与单客产出双双跨越拐点',
        speakerNotes: '提示客户在 WPS 中双击右侧图表即可直接弹出 Excel 数据表修改数值。',
        chart: {
          type: 'bar',
          title: '2026 各季度标杆客户交付量与满意度对比',
          labels: ['Q1 基线版', 'Q2 模板引擎', 'Q3 分层视觉', 'Q4 智构完全体'],
          series: [
            { name: '月均交付页数(百页)', values: [28, 54, 96, 152] },
            { name: '一次过稿率(%)', values: [42, 61, 83, 94] },
          ],
          unit: '页/率',
        },
        items: [
          {
            tag: 'INFLECTION',
            value: '94%',
            title: '客户一次过稿满意度',
            description: '引入设计系统约束后，无需大改版式即可直接用于高层与客户正式提案。',
          },
          {
            tag: 'SCALE',
            value: '5.4x',
            title: '单团队季度交付产能跃升',
            description: '售前与咨询团队可将更多精力投入业务逻辑打磨，而非熬夜对齐文本框。',
          },
          {
            tag: 'NATIVE CHART',
            title: '真·原生可编辑数据图表',
            description: '拒绝导出死图！所有柱状、折线与饼图均由原生 DrawingML 图表 XML 构建。',
          },
        ],
      },
      {
        id: 'slide-7',
        archetype: 'timeline-flow',
        kicker: '06 · EXECUTION ROADMAP',
        title: '2026 平台能力与客户成功演进路线图',
        subtitle: '聚焦可落地的阶段性里程碑，从单机精修工具演进为企业演示生产力平台',
        takeaway: '每一阶段均以真实客户闭环收费和可量化质量门禁作为唯一验收标准',
        speakerNotes: '清晰展示产品迭代节奏，让客户对长期服务与升级路径放心。',
        items: [
          {
            tag: 'PHASE 01 · 当期上线',
            title: '高颜值内核与本地工作台',
            description: '打通文档解析、大纲编排、实时预览与 WPS 无损导出全链路',
            highlight: true,
            bullets: ['12 套精雕商业原型', '6 套精选主题与品牌 Logo', 'Chromium 零溢出校验'],
          },
          {
            tag: 'PHASE 02 · 1个月内',
            title: '参考图 4 层逆向还原',
            description: '支持客户上传现成海报或 AI 死图，自动拆解文字、图标与背景',
            bullets: ['OCR 精准文本层还原', '前景插画自动抠图分层', '无痕背景修复补全'],
          },
          {
            tag: 'PHASE 03 · 2个月内',
            title: '企业私有母版洗稿引擎',
            description: '深度解析甲方固有 .pptx 母版规范，一键将杂乱旧稿洗净重排',
            bullets: ['严格锁定客户字体与页眉页脚', '旧 PPT 批量逻辑重塑', '部门级知识库素材复用'],
          },
          {
            tag: 'PHASE 04 · Q4 生态',
            title: '云端协作与多端 API 开放',
            description: '开放企业级 SaaS 协作空间与自动化报告生成接口',
            bullets: ['团队权限与额度计费', 'CRM / BI 数据定时出报告', '多语言出海版本同步上线'],
          },
        ],
      },
      {
        id: 'slide-8',
        archetype: 'comparison-matrix',
        kicker: '07 · COMPETITIVE MOAT',
        title: '跨代际架构对比：为什么选择幻构 AI 引擎',
        subtitle: '下方矩阵为原生 PowerPoint 表格对象，支持在 WPS 中自由增删行列与调整格式',
        takeaway: '我们不与免费通用工具卷低价，而是以「可商用视觉上限 + 原生修改体验」赢下高价值场景',
        speakerNotes: '如果客户问起与普通 AI PPT 网站的区别，可以直接用这页四维对比清晰作答。',
        table: {
          headers: ['核心评估维度', '传统模板套壳 AI', '纯整页 AI 生图工具', '幻构 AI（分层编译方案）'],
          rows: [
            ['视觉设计上限', '千篇一律，方框堆砌质感差', '极高，媲美专业工作室', '极高，无字高质感分层视觉'],
            ['WPS / Office 可编辑性', '可编辑但排版极易错位', '死图一张，错别字无法修改', '100% 原生文本框/图表/表格'],
            ['长文本与多栏抗溢出', '经常文字截断或溢出框外', '长中文易乱码或严重幻觉', 'Chromium 实测多轮自动修排版'],
            ['品牌定制与风格一致性', '仅能粗暴替换单调背景色', '各页画风易飘移不统一', '全局设计系统 + 品牌 Logo 锁'],
            ['模型与部署自由度', '绑定单一云端厂商', '闭源黑盒，按张高价计费', '可插拔国内外模型 / 私有化部署'],
          ],
          highlightCol: 3,
        },
      },
      {
        id: 'slide-9',
        archetype: 'closing-cta',
        kicker: 'THANK YOU · 立即开启交付',
        title: '让每一份关键演示\n都配得上您的商业野心',
        subtitle:
          '现在即可点击右上角「导出 WPS 可编辑 .pptx」，在您的 WPS Office 12.1 中亲自双击文字、拖拽卡片与修改图表数据，验收真正零妥协的交付品质。',
        speakerNotes: '引导客户现场导出 .pptx 并在本地 WPS 中亲自试改一个标题和一张图表，完成最终惊艳闭环。',
        items: [
          {
            tag: 'ACTION 01',
            title: '立即导出 WPS 原生验收',
            description: '支持完整 .pptx（含原生图表/表格）与高清 16:9 PDF 双格式一键交付',
          },
          {
            tag: 'ACTION 02',
            title: '接入您自己的模型 Key',
            description: '支持 DeepSeek、千问、豆包、Gemini 与生图 API 随时切换配置',
          },
          {
            tag: 'ACTION 03',
            title: '上传业务文档一键试炼',
            description: '导入真实客户的 Word / PDF 需求文档，3 分钟生成定制化提案初稿',
          },
        ],
      },
    ],
  };
}
