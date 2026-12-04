# Contributing to SlideCraft AI (幻构)

Thank you for considering contributing to **SlideCraft AI**! Whether you are fixing a bug, improving OOXML `.pptx` parity, adding model provider support, or enhancing documentation, we appreciate your help.

---

## 1. Contributor License Agreement (CLA)

SlideCraft AI is dual-licensed under **GNU AGPL-3.0** ([LICENSE](./LICENSE)) and optional commercial terms. Before your first Pull Request can be merged, please review [CLA.md](./CLA.md) and confirm your sign-off in your PR description or via a PR comment:

```text
I have read the CLA Document and I hereby sign the CLA
```

You retain full copyright ownership of your original contributions.

---

## 2. Engineering Philosophy

SlideCraft AI follows a **VLM-First, Thin Deterministic Execution** design:

- **Models make semantic & design decisions**: genre art direction, layout composition, palette polarity, scrim placement, chart label policies, and visual critique belong in structured LLM/VLM prompts and schemas.
- **TypeScript & Python stay deterministic**: Chromium DOM layout measurement, physical grid slicing, OCR/layout geometry extraction, and native OOXML (`.pptx`) compilation should remain clean, predictable, and free of brittle topic-specific regexes or pixel-heuristic overrides.

---

## 3. Local Development Setup

### Prerequisites

- **Node.js**: 20.x or 22.x (with `npm`)
- **Python**: 3.10 – 3.12 (with `venv`)
- **Chromium / Chrome / Edge**: installed locally or via Playwright (`playwright-core`)

### Option A: Local Dev (Recommended for Contributors)

```bash
# 1. Clone and install Node dependencies
git clone https://github.com/tianlong0/slidecraft.git
cd slidecraft
npm install

# 2. Install Chromium for Playwright-Core layout metrics & PDF export
npx playwright-core install chromium

# 3. Create a local Python virtual environment (auto-detected by src/lib/python/bridge.ts)
python3 -m venv .venv
# Windows PowerShell: .\.venv\Scripts\Activate.ps1
# macOS / Linux:      source .venv/bin/activate
pip install --upgrade pip
pip install -r python/requirements.txt

# 4. Optional: copy .env.example to .env.local (or enter API keys directly in UI Settings)
cp .env.example .env.local

# 5. Start Next.js dev server at http://localhost:3000
npm run dev
```

> **Note**: `src/lib/python/bridge.ts` automatically resolves Python in order: `PYTHON_EXECUTABLE` env var → local `./.venv` → system `python3` (Linux/macOS) or `python` (Windows).

### Option B: Docker Compose Verification

To test the exact production container image (Node 22 + Python 3 `.venv` + Chromium + CJK fonts):

```bash
docker compose up -d --build
curl -fsS http://localhost:3000/api/health
```

---

## 4. Verification Checklist Before Opening a PR

Please run the relevant checks locally before submitting:

```bash
# 1. TypeScript type-checking
npx tsc --noEmit

# 2. Python worker syntax verification
python -m py_compile python/worker.py python/raw_perception.py python/visual_plan_ops.py python/asset_sheet.py python/photo_locate.py python/layout_detector.py

# 3. Production Next.js build
npm run build

# 4. Auth & multi-tenant regression suite (when touching auth or storage)
npx tsx scripts/verify-auth.ts
```

---

## 5. Pull Request Guidelines

- **Keep PRs focused**: One feature, bug fix, or refactor per PR makes reviews much faster.
- **Visual changes**: Include before/after screenshots (and `.pptx` render comparisons if modifying export or layout code).
- **Security & privacy hygiene**: Never commit `.env.local`, API keys, invite codes, local user paths, or files under `data/`.
- **Bilingual docs**: If you add a new user-facing capability or environment variable, please update both [README.md](./README.md), [README_EN.md](./README_EN.md), and [.env.example](./.env.example).

Thank you for helping build the next generation of native editable AI presentations!
