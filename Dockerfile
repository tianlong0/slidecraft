# syntax=docker/dockerfile:1
# SlideCraft AI — Multi-arch (linux/amd64 & linux/arm64) production image
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NEXT_TELEMETRY_DISABLED=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# 1. System runtime: Python 3 + venv, OpenCV/Pillow shared libs, curl, and open-source CJK fonts
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 \
        python3-venv \
        python3-pip \
        ca-certificates \
        curl \
        fontconfig \
        fonts-noto-cjk \
        fonts-wqy-zenhei \
        fonts-wqy-microhei \
        fonts-arphic-ukai \
        fonts-dejavu-core \
        libglib2.0-0 \
        libgomp1 \
        libjpeg62-turbo \
        libpng16-16 \
        libwebp7 \
        libfreetype6 \
    && fc-cache -fv \
    && rm -rf /var/lib/apt/lists/*

# 2. Node.js dependencies (install full deps before setting NODE_ENV=production so `next build` succeeds)
COPY package.json package-lock.json ./
RUN npm ci

# 3. Playwright Chromium + OS shared libraries, symlinked to /usr/bin/chromium for auto-detection
RUN npx playwright-core install chromium --with-deps \
    && CHROME_BIN="$(node -e "console.log(require('playwright-core').chromium.executablePath())")" \
    && test -x "$CHROME_BIN" \
    && ln -sf "$CHROME_BIN" /usr/bin/chromium \
    && rm -rf /var/lib/apt/lists/*

# 4. Python virtual environment + vision/OCR/document worker dependencies
COPY python/requirements.txt ./python/requirements.txt
RUN python3 -m venv /app/.venv \
    && /app/.venv/bin/pip install --no-cache-dir --upgrade pip \
    && /app/.venv/bin/pip install --no-cache-dir -r python/requirements.txt

# Pre-warm lightweight RapidOCR ONNX models (~30 MB); non-fatal if building offline.
# PP-DocLayoutV3 ONNX weights are auto-downloaded lazily to /root/.cache/aippt/models on first run
# (mount a persistent volume or set AIPPT_LAYOUT_MODEL_PATH to reuse cached weights).
RUN /app/.venv/bin/python -c "from rapidocr import RapidOCR; RapidOCR()" || true

# 5. Copy application source and build Next.js production bundle
COPY . .
RUN npm run build \
    && mkdir -p /app/data

ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    PYTHON_EXECUTABLE=/app/.venv/bin/python \
    PLAYWRIGHT_EXECUTABLE_PATH=/usr/bin/chromium

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=25s --retries=3 \
    CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["npm", "run", "start"]
