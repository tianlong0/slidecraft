<div align="center">

# SlideCraft AI (幻构)

**Gen-3 AI-Native Presentation Engine: Dynamic Storyboard Blueprint → VLM-Sovereign Decomposition → 100% Native Editable `.pptx`**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](./LICENSE)
[![Next.js 15](https://img.shields.io/badge/Next.js-15-000000?logo=nextdotjs&logoColor=white)](https://nextjs.org/)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)](./python/requirements.txt)
[![Docker Ready](https://img.shields.io/badge/Docker-Compose%20Ready-2496ED?logo=docker&logoColor=white)](./docker-compose.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-cwppt.cn-10B981?logo=googlechrome&logoColor=white)](https://cwppt.cn)

[简体中文](./README.md) | **English**

</div>

> **Live Demo: [https://cwppt.cn](https://cwppt.cn)** *(No sign-up required — runs in `guest-byok` privacy mode)*
>
> Open **Model Settings** (top right) and enter your own API key to start creating decks or reconstructing reference slides immediately. Your key is stored **only in your own browser `localStorage`**, transmitted strictly for your own requests, and **never persisted to the server database or shared across users**. Guest decks are isolated per session and automatically pruned.

<p align="center">
  <img src="./docs/images/studio-editor.jpg" alt="SlideCraft AI Online Studio & Native Editable Canvas" width="100%" />
</p>

---

## Why Gen-3 AI Presentations?

For the past two years, AI presentation tools have been trapped in a painful trade-off: **rigid template fillers** (editable, but visually repetitive) versus **single-image-per-slide generators** (visually appealing at first glance, but flattened bitmaps with garbled text, broken charts, and high generation cost).

**SlideCraft AI** unifies **AI Creation**, **Reference Image / PDF Reconstruction**, and **Old Deck Redesign** on a single VLM-First architecture: it generates a compact **Dynamic Storyboard Grid (up to `3×3`)** to lock cohesive art direction across slides, then decomposes every slide through multimodal vision planning, real Chromium DOM text measurement, and a native OOXML compiler — delivering **genre-authentic aesthetics, 100% native editability, and true Web ↔ PowerPoint / WPS WYSIWYG parity**.

| Dimension | Gen 1: Fixed Templates + Text Fill | Gen 2: Single-Image-per-Slide / Image-to-PPT | Gen 3: **SlideCraft AI** |
| :--- | :--- | :--- | :--- |
| **Aesthetics & Genre Freedom** | Repetitive gray cards and corporate templates; fails on editorial, storybook, or artistic topics | Strong first impression, but style, typography, and headers drift between slides | **Full-Genre Aesthetic Liberation**: VLM designs authentic art media, palettes, and asymmetric compositions per topic |
| **Native Editability in PowerPoint / WPS** | Editable, but locked to rigid template boxes | Flattened raster images; garbled CJK/Latin text; uneditable tables and charts | **100% Native Editable `.pptx`**: semantic `<p:grpSp>` groups, native Excel-backed `<c:chart>`, `<a:tbl>` tables, `<a:custGeom>` vectors & clean cutout assets |
| **Generation Cost & Multi-Slide Cohesion** | No image generation, low visual ceiling | 10 slides require 10 separate image calls — costly and stylistically inconsistent | **Compact Dynamic Grid (`1×1`–`3×3`)** batch blueprints + `DeckDesignMemory` cross-slide unity |
| **Outline-to-Deck Copy Fidelity** | Hard truncation or layout overflow | Image models hallucinate cards, drop facts, or misspell text | **Outline-as-SSoT**: lossless fidelity to your outline, bullet hierarchy, and 3 content density tiers |
| **Web ↔ `.pptx` WYSIWYG Parity** | Web preview often shifts upon export | Visually identical only because everything is frozen as a static screenshot | **Real Chromium DOM Metrics** + shared cover-crop geometry + desktop font mapping for 1:1 export parity |
| **Live Crafting Experience** | Static loading spinners | Wait blindly for each raster image | Instant read-only Studio preview with a **Live Virtual Designer Cursor**, toolbar highlights, and progressive layer assembly |

---

## Real Output Showcase

### 1. Multi-Genre 100% Native Editable `.pptx` Exports

No more forcing every topic into a gray business-consulting deck. From obsidian aerospace keynotes and hand-painted watercolor storybooks to full-bleed heritage editorials and custom 3D voxel styles — every headline, plaque, bullet, vector, and image remains natively editable in PowerPoint and WPS.

<p align="center">
  <img src="./docs/images/multi-genre-pptx.jpg" alt="Multi-Genre 100% Native Editable PPTX Exports" width="100%" />
</p>

### 2. Core Paradigm: 1× Dynamic Storyboard Blueprint → N× Native Editable Slides

Instead of paying for one full image per slide, SlideCraft picks the tightest grid for your deck length (`1×1`, `2×1`, `3×1`, `2×2`, `3×2`, `3×3`), locks unified visual DNA in one pass, and reconstructs each slide into zero-crop native OOXML elements.

<p align="center">
  <img src="./docs/images/storyboard-to-native.jpg" alt="Single 3x1 Dynamic Storyboard Grid Decomposed into 3 Native Editable PPTX Slides" width="100%" />
</p>

### 3. Verified WYSIWYG Parity: Reference Slice → Web Studio HTML → Exported `.pptx`

Side-by-side verification across light serif/illustration and dark sci-fi layouts confirms near-1:1 visual fidelity from storyboard reference to online Chromium canvas to exported `.pptx` rendered natively in WPS / PowerPoint.

<p align="center">
  <img src="./docs/images/wysiwyg-parity.jpg" alt="Side-by-Side Parity: Reference Slice vs Web Studio HTML vs Exported PPTX" width="100%" />
</p>

### 4. Three Unified Workspaces: AI Creation · Reference Reconstruction · Deck Redesign

<table>
  <tr>
    <td width="50%">
      <img src="./docs/images/workspace-create.jpg" alt="AI Creation Workspace" width="100%" />
      <p align="center"><b>AI Creation</b>: Enter a topic or import <code>.docx / .pdf / .md / .txt</code> with 3 content density levels & custom art styles</p>
    </td>
    <td width="50%">
      <img src="./docs/images/workspace-reconstruct.jpg" alt="Reference Image Reconstruction Workspace" width="100%" />
      <p align="center"><b>Reference Reconstruction</b>: Drag-and-drop or paste single slides, multi-images, grids, or PDFs (up to 15 pages) → native <code>.pptx</code></p>
    </td>
  </tr>
</table>

---

## Architecture Pipeline

```mermaid
flowchart LR
    A["Input (Topic / Document / Ref Image / Old PPTX)"] --> B["Art Direction & Outline-as-SSoT"]
    B --> C["Dynamic Storyboard Grid (1x1 to 3x3 Batches)"]
    C --> D["Stage 0: RapidOCR + PP-DocLayoutV3 Perception"]
    D --> E["Stage 1: VLM-Sovereign Layout, Palette & Scrim Plan"]
    E --> F["3-Tier Asset Engine (Native / SVG custGeom / I2I Cutout)"]
    F --> G["Chromium Exact DOM Metrics + DeckDesignMemory"]
    G --> H["Online Studio & 100% Native .pptx / HD PDF Export"]
```

- **LLM/VLM Brain + Thin Deterministic Execution**: Genre art direction, layout weight, color polarity, feathering scrims, and chart label policies are decided by structured multimodal models; TypeScript and Python handle deterministic grid slicing, Chromium layout measurement, and native OOXML compilation.
- **3-Tier Asset Reconstruction (Zero Raw Background Cropping)**:
  - **Tier 1**: Native vector shapes, semantic `<p:grpSp>` groups, native Excel-backed `<c:chart>` charts, `<a:tbl>` tables, and edge-to-edge gradient scrims;
  - **Tier 2**: `<svg>` icons and graphic motifs compiled directly into editable PowerPoint `<a:custGeom>` vectors;
  - **Tier 3**: Clean-plate / transparent-cutout I2I asset synthesis, plus optional VLM-curated real-world web photography for photographic subjects (strictly zero web search on stylized/storybook/cartoon genres).
- **Zero-QA Direct Output + Optional Surgical Vision QA**: Clean decks ship directly from Stage 0–4 without pixel heuristics (`AI_ENABLE_VISION_QA=false` by default). Turning Vision QA on activates a non-regressive surgical repair loop triggered only on genuine layout defects.

---

## Core Capabilities & Model Matrix

### Multi-Provider Matrix & Independent 6-Tier Thinking Depth

Mix and match providers for Text LLM, Vision LLM, Storyboard Image Generation, and Transparent Foreground Assets directly in **Model Settings**. Both Text and Vision models independently support **`auto | off | low | medium | high | xhigh`** thinking levels (automatically clamped to each model's native capabilities with graceful parameter fallback):

| Provider | Representative Text & Vision Models | Image / Foreground Asset Models | Highlights |
| :--- | :--- | :--- | :--- |
| **DeepSeek** | `deepseek-flash` (native vision), `deepseek-v4-pro` | Pair with any image provider | 1M context window, 4-tier native thinking control |
| **Google Gemini** | `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon`, `gemini-3.8-flash` | `gemini-nano-banana-2.1`, `imagen-4.0-generate-001` | Single API key covers orchestration, vision & storyboard grids |
| **Alibaba Qwen (DashScope)** | `qwen4-max`, `qwen3.8-max`, `qwen3-vl-plus`, `qwen3-vl-flash` | `qwen-image-3.0-pro`, `wan2.7-image-pro` | Unified DashScope key for reasoning, vision & image synthesis |
| **ByteDance Doubao (Ark)** | `doubao-seed-2-1-pro`, `doubao-seed-2-1-turbo`, `doubao-seed-code` | `doubao-seedream-5-5-261028` (native transparent PNG) | Supports direct model IDs or custom `ep-...` endpoints |
| **OpenAI** | `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-5` | `gpt-image-2.6-sunburst` / `flare` (transparent + SVG) | Full support for `max_completion_tokens` & reasoning effort |
| **Anthropic Claude** | `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-haiku-5-5` | Pair with any image provider | Strong long-horizon narrative structuring & visual reconstruction |
| **Custom / OpenAI-Compatible** | Any OpenAI-compatible endpoint | OpenAI-compatible image API or local `procedural` engine | Plug in self-hosted gateways, relays, or local models |

### Additional Studio Features

- **3 Content Density Modes (`concise / balanced / detailed`)**: Persists end-to-end across outline authoring, one-click density rewrites, and final slide rendering, with spoken script separated into `speakerNotes`.
- **Interactive Online Studio**: Direct inline text editing, drag/resize, layers & properties inspector, Undo/Redo, native chart & table data editing, curated web photo search/replace, single-slide AI editing, fullscreen presentation mode, corporate `.pptx` master template export, and 16:9 HD PDF export.
- **Built-In Multi-Tenant Auth & `guest-byok` Mode**: Ready for private team deployments, invite-only onboarding, admin-managed server keys, or public BYOK sandboxes.

---

## Quick Start

### Option A: Docker Compose (Recommended — 1 Command)

Pre-packaged with Node.js 22, Python 3 `.venv`, Playwright Chromium, and open-source CJK fonts (Noto CJK / WenQuanYi / UKai) for both `amd64` and `arm64`:

```bash
git clone https://github.com/tianlong0/slidecraft.git
cd slidecraft
docker compose up -d
```

Open **`http://localhost:3000`**, click **Model Settings** in the top-right corner, and enter your API key to begin.

> To set server-side default keys or enable authentication, copy `.env.example` to `.env` (or `.env.local` and uncomment `env_file` in `docker-compose.yml`), then run `docker compose up -d`.

### Option B: Local Development

**Prerequisites**: Node.js 20+ (22 recommended) and Python 3.10–3.12.

```bash
# 1. Clone and install Node dependencies
git clone https://github.com/tianlong0/slidecraft.git
cd slidecraft
npm install

# 2. Install Playwright Chromium (for exact DOM layout metrics & PDF export)
npx playwright-core install chromium

# 3. Create a local Python virtual environment (auto-detected at ./.venv)
python3 -m venv .venv
# Windows PowerShell: .\.venv\Scripts\Activate.ps1
# macOS / Linux:      source .venv/bin/activate
pip install --upgrade pip
pip install -r python/requirements.txt

# 4. Optional: configure server-side defaults (or configure keys directly in UI Settings)
cp .env.example .env.local

# 5. Start the dev server at http://localhost:3000
npm run dev
```

---

## Deployment, Access Modes & BYOK Privacy

See [`.env.example`](./.env.example) for the full list of environment variables. Key production settings:

| Variable | Values / Default | Purpose |
| :--- | :--- | :--- |
| `AUTH_ENABLED` | `false` (default) / `true` | Enables multi-user login & workspace isolation (opt-in; off for local dev) |
| `AUTH_ACCESS_MODE` | `required` (default) / `guest-byok` | `required` gates all routes behind login; `guest-byok` lets public visitors use Studio in strict BYOK mode while admins/members sign in at `/login` |
| `AUTH_SECRET` | Required (`>=32` random chars) | Mandatory HMAC session secret when `AUTH_ENABLED=true` (e.g. `openssl rand -hex 32`) |
| `AUTH_ALLOW_SERVER_KEYS` | `admin` (default) / `all` / `none` | Controls who can fall back to server `AI_*_API_KEY` env vars; non-admins/guests are **strictly blocked** both from fallback and from submitting any server-managed key (`403 SERVER_KEY_PROTECTED`) |
| `AUTH_LOGIN_PATH` | `/login` (default) | Optional custom login URL path (e.g. `/admin-portal`); hides `/login` behind HTTP `404` when set |
| `AUTH_PROTECTED_KEYS` | empty (comma-separated) | Optional additional protected API keys blocked from non-admin/guest client submission |
| `AUTH_REGISTRATION_MODE` | `invite` (default) / `open` / `closed` | Post-admin self-registration policy (`invite` pairs with `AUTH_INVITE_CODES`) |
| `AUTH_GUEST_TTL_HOURS` | `48` (range `1..720`) | Retention window (hours) before isolated guest workspaces are auto-pruned |
| `AI_ENABLE_VISION_QA` | `false` (default) / `true` | Optional post-build Vision QA surgical repair pass |
| `AI_ENABLE_WEB_SEARCH` | `false` (default) / `true` | Optional VLM-curated web photography for real-world photographic topics |

### BYOK Privacy Guarantees

- **Client-Side Only Storage**: API keys configured in the browser live strictly in your own `localStorage` — they are never written to the server's user store or deck files.
- **Strict Tenant & Quota Isolation**: Under `AUTH_ACCESS_MODE=guest-byok`, each guest receives an isolated HttpOnly session workspace, and server-side key fallback is unconditionally disabled for guest traffic.

---

## License, Commercial Licensing & Sponsorship

### Open-Source License (GNU AGPL-3.0)

SlideCraft AI is licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)**.

- You are free to use, study, modify, and self-host the software under AGPL-3.0;
- Under Section 13 of AGPL-3.0, if you modify this software and make it available to users over a network (e.g., as a hosted web app or SaaS), you must provide complete corresponding source code to all network users and retain existing copyright and license notices.

### Commercial Dual-Licensing

For organizations that wish to deploy or distribute SlideCraft AI without AGPL-3.0 copyleft obligations, **Commercial Licenses** are available:

- Closed-source / proprietary SaaS operation or private enterprise delivery;
- OEM / SDK embedding inside commercial products;
- White-labeling and brand / attribution removal;
- Priority enterprise support, custom provider integration, and architecture consulting.

### Contributing

Issues and Pull Requests are warmly welcome! Before submitting your first PR, please review:

- Contribution Guide: [CONTRIBUTING.md](./CONTRIBUTING.md)
- Contributor License Agreement: [CLA.md](./CLA.md) *(enables sustainable AGPL-3.0 + commercial dual-licensing while contributors retain full ownership of their original work)*

### Commercial Inquiries & Sponsorship

> **Commercial Licensing / Enterprise Deployment / Sponsorship (Maintainer: `tianlong0`)**
>
> - **GitHub Repository**: [tianlong0/slidecraft](https://github.com/tianlong0/slidecraft)
> - **Commercial & Licensing Email**: *(to be added by maintainer `tianlong0`)*
> - **Community / WeChat Contact**: *(to be added by maintainer `tianlong0`)*
> - **Sponsors**: *(to be added by maintainer `tianlong0` — GitHub Sponsors / donations)*

If SlideCraft AI saves you hours on presentation design, please consider giving the repository a **Star ⭐**!
