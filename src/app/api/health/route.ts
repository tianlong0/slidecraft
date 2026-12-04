import { NextRequest, NextResponse } from 'next/server';
import { hasUsableVisionConfig, resolveAiConfig } from '@/lib/ai/config';
import { isAuthEnabled } from '@/lib/auth/config';
import { canUseServerKeys, getSessionUser } from '@/lib/auth/guard';
import { detectBrowserExecutable } from '@/lib/compiler/browser-pool';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const authEnabled = isAuthEnabled();
  const { user } = authEnabled ? await getSessionUser(req) : { user: null };
  const isAuthedOrOpen = !authEnabled || Boolean(user);
  const allowServerKeys = isAuthedOrOpen && canUseServerKeys(user);

  const detectedBrowser = detectBrowserExecutable() || null;
  const browserExecutable = isAuthedOrOpen ? detectedBrowser : null;

  const envCfg = allowServerKeys ? resolveAiConfig(null, { allowEnvKeys: true }) : null;
  const hasEnvLlmKey = allowServerKeys && Boolean(process.env.AI_LLM_API_KEY?.trim());
  const hasEnvVisionKey = allowServerKeys && Boolean(envCfg && hasUsableVisionConfig(envCfg));
  const hasEnvImageKey =
    allowServerKeys &&
    Boolean(
      process.env.AI_IMAGE_API_KEY?.trim() ||
        (process.env.AI_IMAGE_PROVIDER === 'gemini' && process.env.GEMINI_API_KEY?.trim()),
    );
  const hasEnvGeminiImageKey =
    allowServerKeys &&
    Boolean(
      (process.env.AI_IMAGE_PROVIDER === 'gemini' && hasEnvImageKey) ||
        (process.env.AI_LLM_BASE_URL?.includes('generativelanguage.googleapis.com') &&
          hasEnvLlmKey),
    );

  return NextResponse.json({
    ok: true,
    authEnabled,
    browserReady: Boolean(detectedBrowser),
    browserExecutable,
    hasEnvLlmKey,
    hasEnvVisionKey,
    hasEnvImageKey: hasEnvImageKey || hasEnvGeminiImageKey,
    hasEnvGeminiImageKey,
    defaultLlmModel: process.env.AI_LLM_MODEL?.trim() || 'deepseek-flash',
  });
}
