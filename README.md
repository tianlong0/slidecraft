<div align="center">

# SlideCraft AI · 幻构

**第三代 AI 原生演示文稿引擎：动态宫格蓝图 → VLM 语义分解 → 100% 原生可编辑 `.pptx`**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](./LICENSE)
[![Next.js 15](https://img.shields.io/badge/Next.js-15-000000?logo=nextdotjs&logoColor=white)](https://nextjs.org/)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)](./python/requirements.txt)
[![Docker Ready](https://img.shields.io/badge/Docker-Compose%20Ready-2496ED?logo=docker&logoColor=white)](./docker-compose.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-cwppt.cn-10B981?logo=googlechrome&logoColor=white)](https://cwppt.cn)

**简体中文** | [English](./README_EN.md)

</div>

> **在线体验：[https://cwppt.cn](https://cwppt.cn)**（免注册即用，运行于 `guest-byok` 隐私模式）
>
> 在右上角 **「模型设置」** 填入您自己的模型 API Key 即可开箱创作或还原参考图。您的 Key **仅保存在当前浏览器本地 `localStorage`**，仅随您本人当次请求透传，**绝不落库、绝不与其他访客共享**；访客文稿存储于会话级隔离目录并定期自动清理。

<p align="center">
  <img src="./docs/images/studio-editor.jpg" alt="SlideCraft AI 在线编辑工作台与全题材原生画布" width="100%" />
</p>

---

## 为什么是第三代 AI PPT？

过去两年，AI PPT 工具主要停留在两条互相割裂的路线：要么**套死板模板**（可编辑但毫无美感），要么**逐页生成整张图片**（好看但文字是像素、图表改不了、成本极高）。

**SlideCraft AI（幻构）** 以统一引擎打通「主题创作」「参考图还原」「旧稿焕新」三大场景：先按页数生成最紧凑的 **动态宫格蓝图（最高 `3×3`）** 锁定整套画风与构图，再经多模态视觉大模型主导分解、Chromium 真实 DOM 测高与原生 OOXML 编译器，交付 **全题材高审美、100% 原生可编辑、网页与 PowerPoint / WPS 所见即所得** 的 `.pptx` 文稿。

| 维度 | 第一代：固定模板 + 文案填空 | 第二代：一页一图 / 整图转 PPT | 第三代：**SlideCraft AI（幻构）** |
| :--- | :--- | :--- | :--- |
| **视觉审美与题材自由度** | 千篇一律的灰底卡片与商业模板，难以胜任绘本、人文、艺术等题材 | 初始画面观感较好，但跨页画风、字号与页眉极易漂移 | **全题材审美解放**：大模型独立定制艺术媒介、构图与色板，跨页统一且不套公式 |
| **PowerPoint / WPS 原生可编辑性** | 原生可改，但排版死板、版式受模板锁死 | 画面主体被压成不可改位图；文字常错字乱码、图表与表格无法改数据 | **100% 原生可编辑**：`<p:grpSp>` 语义编组、原生 `<c:chart>` 图表、`<a:tbl>` 表格、`<a:custGeom>` 矢量与独立透明前景 |
| **生图成本与跨页一致性** | 无生图，但视觉上限低 | 10 页需调 10 次生图，昂贵且每页自成一派 | **动态紧凑宫格（`1×1`–`3×3`）** 批量定调 + `DeckDesignMemory` 跨页记忆锁 |
| **大纲与成稿文案一致性** | 依赖规则硬截断，常溢出或丢字 | 图像模型极易拼错汉字、私自扩写或产生幻觉卡片 | **大纲唯一真相源（Outline-as-SSoT）**：严格对齐标题、要点与三档密度，零删字、零口吃 |
| **网页 ↔ `.pptx` 所见即所得** | 网页预览与导出常错位 | 整图导出看似一致，实则丧失二次编辑价值 | **Chromium 真实 DOM 测高** + 共享裁剪几何 + 桌面中文字体映射，实测 1:1 还原 |
| **实时创作观摩体验** | 长时间静态转圈等待 | 逐页盲等整图出炉 | 蓝图就绪即进 Studio 只读观摩，**虚拟设计师光标**实时呈现图层分解与对齐过程 |

---

## 实测效果展示

### 1. 全题材 100% 原生可编辑 `.pptx` 实测导出

告别「万物皆商业灰卡片」：从深空重型火箭白皮书、水彩手绘童话绘本、全幅摄影人文画报，到自由定制的 3D 体素方块画风，所有文字、矢量卡片与图层均可在 PowerPoint / WPS 中自由改字、拖拽与换色。

<p align="center">
  <img src="./docs/images/multi-genre-pptx.jpg" alt="全题材 100% 原生可编辑 .pptx 实测导出" width="100%" />
</p>

### 2. 核心范式：单张动态宫格蓝图 → 原生可编辑分页

无需昂贵的「一页一图」。系统按目标页数自动选择最紧凑宫格（`1×1`、`2×1`、`3×1`、`2×2`、`3×2`、`3×3`），一次锁定整套画风与叙事节奏，再经 VLM 感知分解与三层资产重构，零直切输出原生 `.pptx`。

<p align="center">
  <img src="./docs/images/storyboard-to-native.jpg" alt="单张 3x1 动态宫格蓝图分解为 3 页原生可编辑 PPTX" width="100%" />
</p>

### 3. 所见即所得实测：分镜参考 → 网页画布 → PowerPoint / WPS 导出

从宫格分镜切图、Chromium 在线可编辑画布，到真实导出的原生 `.pptx` 渲染结果，深浅主题、衬线字体、图文遮罩与版心留白保持高度一致。

<p align="center">
  <img src="./docs/images/wysiwyg-parity.jpg" alt="分镜参考图、网页画布与原生 PPTX 导出三列实测对比" width="100%" />
</p>

### 4. 三大统一工作台：智能创作 · 参考图还原 · 旧稿焕新

<table>
  <tr>
    <td width="50%">
      <img src="./docs/images/workspace-create.jpg" alt="智能创作工作台" width="100%" />
      <p align="center"><b>智能创作</b>：输入主题或导入 <code>.docx / .pdf / .md / .txt</code>，三档内容密度 + 自由画风定制</p>
    </td>
    <td width="50%">
      <img src="./docs/images/workspace-reconstruct.jpg" alt="参考图原生还原工作台" width="100%" />
      <p align="center"><b>参考图还原</b>：拖入或粘贴单图、多图、宫格长图与 PDF（最多 15 页），1:1 重构为原生 <code>.pptx</code></p>
    </td>
  </tr>
</table>

---

## 核心技术架构

```mermaid
flowchart LR
    A["输入源 (主题 / 文档 / 参考图 / 旧 PPTX)"] --> B["艺术定调 & 大纲唯一真相源 (Outline-as-SSoT)"]
    B --> C["动态宫格蓝图 (1x1 至 3x3 紧凑分批)"]
    C --> D["Stage 0: RapidOCR + PP-DocLayoutV3 感知"]
    D --> E["Stage 1: VLM 主导版式 / 配色 / 遮罩 / 语义规划"]
    E --> F["三层资产引擎 (原生形状表图 / SVG custGeom / I2I 抠图与网图)"]
    F --> G["Chromium 真实 DOM 测高 & DeckDesignMemory 跨页统一"]
    G --> H["在线 Studio 编辑器 & 100% 原生 .pptx / 高清 PDF 导出"]
```

- **大脑决策 + 最薄确定性执行层**：题材理解、艺术媒介、版式重心、配色极性、羽化遮罩与图表标签策略由大模型主权规划；TypeScript / Python 专注确定性物理切线、Chromium 排版测高与原生 OOXML 编译。
- **三层资产复刻（零参考图直切）**：
  - **Tier 1**：原生形状、语义 `<p:grpSp>` 编组、Excel 数据驱动 `<c:chart>` 图表、原生 `<a:tbl>` 表格与渐变羽化遮罩；
  - **Tier 2**：`<svg>` 图标与装饰插画自动转写为 PowerPoint 原生 `<a:custGeom>` 可编辑矢量；
  - **Tier 3**：不透明洁净底图 / 透明通道前景抠图 I2I 重绘，以及实景摄影题材可选的 VLM 终审联网配图（非摄影/绘本/卡通类严守零联网）。
- **Zero-QA 前段直出 + 可选外科视觉医生**：默认关闭视觉医生即可凭借前段规划与 DOM 测高直接产出干净成稿；开启 `AI_ENABLE_VISION_QA=true` 后，仅在存在真实溢出或结构缺陷时触发非退化外科修复。

---

## 核心功能与模型支持

### 多厂商模型矩阵与独立 6 档思考深度

在右上角 **「模型设置」** 中可自由组合不同厂商的文本模型、视觉模型、蓝图生图模型与透明前景素材模型，文本与视觉独立支持 **`auto | off | low | medium | high | xhigh`** 六档思考深度（按具体模型能力自动适配与平滑降级）：

| 厂商 / 平台 | 代表文本与视觉模型 | 图像 / 素材生成支持 | 说明 |
| :--- | :--- | :--- | :--- |
| **DeepSeek 官方** | `deepseek-flash`（原生看图）、`deepseek-v4-pro` | 可搭配任意生图厂商 | 1M 上下文，支持 4 档深度思考控制 |
| **Google Gemini** | `gemini-4-neon`、`gemini-4-hydrogen`、`gemini-4-carbon`、`gemini-3.8-flash` | `gemini-nano-banana-2.1`、`imagen-4.0-generate-001` | 同 Key 一站式覆盖编排、视觉与宫格生图 |
| **阿里云百炼 (Qwen)** | `qwen4-max`、`qwen3.8-max`、`qwen3-vl-plus`、`qwen3-vl-flash` | `qwen-image-3.0-pro`、`wan2.7-image-pro` | 同一把百炼 Key 覆盖推理、看图与图像生成 |
| **字节火山方舟 (豆包)** | `doubao-seed-2-1-pro`、`doubao-seed-2-1-turbo`、`doubao-seed-code` | `doubao-seedream-5-5-261028`（支持原生透明通道） | 支持直连模型或填写 `ep-...` 接入点 |
| **OpenAI 官方** | `gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6.1-terra`、`gpt-5` | `gpt-image-2.6-sunburst` / `flare`（透明前景 + 矢量） | 完整兼容 `max_completion_tokens` 与推理深度 |
| **Anthropic Claude** | `claude-sonnet-5-5`、`claude-opus-5-5`、`claude-haiku-5-5` | 可搭配任意生图厂商 | 长程文案编排与精细参考图分解表现优异 |
| **自定义 / 兼容中转站** | 任意 OpenAI 协议兼容接口 | OpenAI 兼容图像端点或本地 `procedural` 引擎 | 灵活对接自建网关、代理或私有部署模型 |

### 更多工作台能力

- **三档内容密度（`精简 / 适中 / 详实`）**：贯穿大纲生成、大纲页「按此密度重写」与最终排版，口播讲稿自动沉入 `speakerNotes` 演讲备注。
- **在线 Studio 自由编辑**：双击改字、自由拖拽缩放、图层与属性面板、Undo/Redo、原生图表与表格数据编辑、联网搜图替换、AI 单页精修、全屏放映，以及 `.pptx`（支持挂载企业 `.pptx` 母版）与 16:9 高清 PDF 导出。
- **内置多租户鉴权与 `guest-byok` 公开演示模式**：开箱支持私有团队邀请注册、管理员密钥托管与公开 BYOK 沙箱隔离。

---

## 快速开始

### 方式一：Docker Compose 一键部署（推荐）

内置 Node.js 22、Python 3 虚拟环境、Playwright Chromium 与开源中文字体（Noto CJK / 文泉驿 / 楷体），无需手动配置任何本机环境：

```bash
git clone https://github.com/tianlong0/slidecraft.git
cd slidecraft
docker compose up -d
```

启动后访问 **`http://localhost:3000`**，点击右上角 **「模型设置」** 填入您的 API Key 即可使用。

> 如需在服务端预置默认密钥或开启多用户鉴权，可复制 `.env.example` 为 `.env`（或 `.env.local` 并在 `docker-compose.yml` 中取消 `env_file` 注释），然后重新执行 `docker compose up -d`。

### 方式二：本地源码运行（开发者模式）

**环境要求**：Node.js 20+（推荐 22）、Python 3.10–3.12。

```bash
# 1. 克隆项目并安装前端 / 服务端依赖
git clone https://github.com/tianlong0/slidecraft.git
cd slidecraft
npm install

# 2. 安装 Playwright Chromium（用于真实 DOM 排版测高与 PDF 导出）
npx playwright-core install chromium

# 3. 创建本地 Python 虚拟环境（后端会自动探测 ./.venv）
python3 -m venv .venv
# Windows PowerShell: .\.venv\Scripts\Activate.ps1
# macOS / Linux:      source .venv/bin/activate
pip install --upgrade pip
pip install -r python/requirements.txt

# 4. 可选：配置服务端默认环境变量（不配也可直接在页面「模型设置」中填写）
cp .env.example .env.local

# 5. 启动开发服务器（http://localhost:3000）
npm run dev
```

---

## 部署配置与多租户安全模式

完整环境变量说明请参考 [`.env.example`](./.env.example)。面向公网或团队部署时，推荐关注以下核心配置：

| 环境变量 | 可选值 / 默认值 | 说明 |
| :--- | :--- | :--- |
| `AUTH_ENABLED` | `false`（默认）/ `true` | 是否开启多用户登录与工作区隔离（本地开发默认关闭） |
| `AUTH_ACCESS_MODE` | `required`（默认）/ `guest-byok` | `required` 强制登录访问；`guest-byok` 允许公开访客免登录以 BYOK 模式体验，管理员与成员走 `/login` |
| `AUTH_SECRET` | 必填（`>=32` 位随机字符） | 开启 `AUTH_ENABLED=true` 时必填，可用 `openssl rand -hex 32` 生成 |
| `AUTH_ALLOW_SERVER_KEYS` | `admin`（默认）/ `all` / `none` | 控制谁可回退使用服务端 `AI_*_API_KEY`；在 `guest-byok` 模式下，访客**永远禁止**使用服务端密钥，且禁止非管理员在网页中提交任何服务端托管密钥（`403 SERVER_KEY_PROTECTED`） |
| `AUTH_LOGIN_PATH` | `/login`（默认） | 可自定义登录页入口路径（例如 `/admin-portal`）；设置后原 `/login` 自动返回 `404` 隐藏 |
| `AUTH_PROTECTED_KEYS` | 留空（逗号分隔） | 可选额外受保护密钥列表（除 `AI_*_API_KEY` 外），禁止游客/非管理员账号在前端提交使用 |
| `AUTH_REGISTRATION_MODE` | `invite`（默认）/ `open` / `closed` | 首个管理员注册后的新成员注册策略；`invite` 配合 `AUTH_INVITE_CODES` 使用 |
| `AUTH_GUEST_TTL_HOURS` | `48`（范围 `1..720`） | `guest-byok` 模式下访客隔离文稿的自动保留时长（小时） |
| `AI_ENABLE_VISION_QA` | `false`（默认）/ `true` | 是否启用生成后的视觉医生外科复检修复循环 |
| `AI_ENABLE_WEB_SEARCH` | `false`（默认）/ `true` | 是否为实景摄影题材启用 VLM 终审联网配图 |

### BYOK 密钥与隐私保障机制

- **浏览器端本地保存**：前端填写的 API Key 仅持久化在用户本机浏览器 `localStorage`，不会写入服务端用户数据库或磁盘文稿。
- **严格隔离与防越权**：在 `AUTH_ACCESS_MODE=guest-byok` 模式下，访客由独立 HttpOnly Cookie 标识并路由至独立临时存储目录，服务端强制拒绝回退使用宿主 `AI_*_API_KEY`，杜绝访客盗刷宿主额度或跨用户串读文稿。

---

## 开源协议、商业授权与赞助支持

### 开源协议（GNU AGPL-3.0）

本项目以 **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)** 开源发布。

- 您可以自由使用、学习、修改与自托管本项目；
- 若您修改本项目并**通过网络对外提供服务（SaaS / Web 应用）**，依据 AGPL-3.0 第 13 条，您必须向所有通过网络交互的用户公开修改后的完整源代码，并保留原有版权声明与协议声明。

### 商业双许可（Commercial Dual-Licensing）

如果您的企业或团队存在以下需求，且不希望受 GNU AGPL-3.0 传染性条款约束，欢迎申请 **SlideCraft AI 商业授权**：

- 闭源商用部署、SaaS 商业运营或私有化定制交付；
- 将引擎嵌入商业软件、OEM / SDK 集成；
- 移除或替换开源署名、页眉品牌标识（白标定制）；
- 企业级优先技术支持、专属模型适配与架构咨询。

### 参与贡献

欢迎提交 Issue 与 Pull Request！提交贡献前请先阅读：

- 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)
- 贡献者许可协议：[CLA.md](./CLA.md)（确保项目能长期同时维护 AGPL-3.0 开源版与商业双许可，贡献者保留原创著作权）

### 商业合作与赞助支持

> **商业授权咨询 / 私有化部署 / 项目赞助（维护者 `tianlong0` 专属联系位）**
>
> - **GitHub Issues / Discussions**：[tianlong0/slidecraft](https://github.com/tianlong0/slidecraft)
> - **商业授权邮箱**：*（待维护者 `tianlong0` 补充商务联系邮箱）*
> - **微信 / 交流群**：*（待维护者 `tianlong0` 补充联系方式或二维码）*
> - **GitHub Sponsors / 赞助支持**：*（待维护者 `tianlong0` 补充赞助链接）*

如果 SlideCraft AI 为你节省了制作 PPT 的时间，欢迎点亮右上角的 **Star ⭐** 支持项目持续进化！
