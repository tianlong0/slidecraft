import fs from 'node:fs';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';

const CANDIDATE_EXECUTABLES: string[] = [
  process.env.PLAYWRIGHT_EXECUTABLE_PATH || '',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].filter(Boolean);

export function detectBrowserExecutable(): string | undefined {
  for (const candidate of CANDIDATE_EXECUTABLES) {
    try {
      if (candidate && fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // ignore inaccessible paths
    }
  }
  return undefined;
}

let browserPromise: Promise<Browser> | null = null;

async function getBrowser(): Promise<Browser> {
  if (browserPromise) {
    try {
      const existing = await browserPromise;
      if (existing.isConnected()) {
        return existing;
      }
    } catch {
      browserPromise = null;
    }
  }

  const executablePath = detectBrowserExecutable();
  if (!executablePath) {
    throw new Error(
      '未检测到 Chrome / Edge / Chromium 浏览器，请在 .env.local 中设置 PLAYWRIGHT_EXECUTABLE_PATH',
    );
  }

  browserPromise = chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--font-render-hinting=none',
    ],
  });

  const browser = await browserPromise;
  browser.on('disconnected', () => {
    browserPromise = null;
  });

  return browser;
}

export async function withChromiumPage<T>(
  options: { width?: number; height?: number; deviceScaleFactor?: number },
  handler: (page: Page, context: BrowserContext) => Promise<T>,
): Promise<T> {
  const browser = await getBrowser();
  const context = await browser.newContext({
    viewport: {
      width: options.width ?? 1280,
      height: options.height ?? 720,
    },
    deviceScaleFactor: options.deviceScaleFactor ?? 1,
  });

  const page = await context.newPage();
  try {
    return await handler(page, context);
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

export async function closeBrowserPool(): Promise<void> {
  if (!browserPromise) return;
  try {
    const browser = await browserPromise;
    await browser.close();
  } catch {
    // ignore
  } finally {
    browserPromise = null;
  }
}
