import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import {
  isProtectedServerKeyError,
  resolveAiConfig,
} from '../src/lib/ai/config';
import {
  AUTH_COOKIE_NAME,
  AUTH_GUEST_COOKIE_NAME,
  getAuthSecret,
  getLoginPath,
  isAuthEnabled,
  isValidUsername,
  normalizeUsername,
  safeNextPath,
  validatePasswordStrength,
} from '../src/lib/auth/config';
import { canUseServerKeys } from '../src/lib/auth/guard';
import {
  hashPassword,
  timingSafeStringEqual,
  verifyPassword,
  verifyPasswordConstantTime,
} from '../src/lib/auth/password';
import {
  checkRateLimit,
  consumeRateLimit,
  recordRateLimitHit,
  resetRateLimitKey,
} from '../src/lib/auth/rate-limit';
import { createSessionToken, verifySessionToken } from '../src/lib/auth/session';
import {
  validateSessionPayloadShape,
  verifySessionTokenEdge,
} from '../src/lib/auth/session-edge';
import {
  changeUserPassword,
  createUser,
  findUserById,
  listUsers,
  updateUserByAdmin,
  UserStoreError,
} from '../src/lib/auth/user-store';
import { detectBrowserExecutable } from '../src/lib/compiler/browser-pool';
import { createShowcaseDemoDeck } from '../src/lib/demo/showcase-deck';

const PORT = 3196;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const GUEST_PORT = 3197;
const GUEST_BASE_URL = `http://127.0.0.1:${GUEST_PORT}`;
const TEST_SECRET = 'slidecraft-verify-auth-super-secret-key-2026-0123456789';

function extractCookieByName(res: Response, cookieName: string): string {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const cookies =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : [res.headers.get('set-cookie') || ''];
  for (const raw of cookies) {
    const match = raw.match(new RegExp(`(?:^|;\\s*)${cookieName}=([^;]*)`));
    if (match) {
      return `${cookieName}=${match[1]}`;
    }
  }
  return '';
}

function extractSessionCookie(res: Response): string {
  return extractCookieByName(res, AUTH_COOKIE_NAME);
}

function extractGuestCookie(res: Response): string {
  return extractCookieByName(res, AUTH_GUEST_COOKIE_NAME);
}

function parseGuestOwnerIdFromCookie(cookiePair: string): string {
  const prefix = `${AUTH_GUEST_COOKIE_NAME}=`;
  const val = cookiePair.startsWith(prefix) ? cookiePair.slice(prefix.length) : cookiePair;
  const dotIdx = val.indexOf('.');
  return dotIdx > 0 ? val.slice(0, dotIdx) : val;
}

function getAllSetCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

async function waitForHealth(baseUrl = BASE_URL, timeoutMs = 35000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry until server listens
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Isolated auth server did not become healthy at ${baseUrl} within ${timeoutMs}ms`);
}

async function runUnitChecks(): Promise<void> {
  console.log('\n=== Part 1: Auth Unit & Security Invariant Checks ===');

  const envBackup: Record<string, string | undefined> = {
    AUTH_ENABLED: process.env.AUTH_ENABLED,
    SLIDECRAFT_AUTH_REQUIRED: process.env.SLIDECRAFT_AUTH_REQUIRED,
    AUTH_SECRET: process.env.AUTH_SECRET,
    AUTH_ALLOW_SERVER_KEYS: process.env.AUTH_ALLOW_SERVER_KEYS,
    AUTH_DATA_DIR: process.env.AUTH_DATA_DIR,
    NODE_ENV: process.env.NODE_ENV,
    AI_LLM_BASE_URL: process.env.AI_LLM_BASE_URL,
    AI_LLM_API_KEY: process.env.AI_LLM_API_KEY,
    AI_LLM_MODEL: process.env.AI_LLM_MODEL,
    AI_VISION_API_KEY: process.env.AI_VISION_API_KEY,
    AI_VISION_MODEL: process.env.AI_VISION_MODEL,
    AI_IMAGE_PROVIDER: process.env.AI_IMAGE_PROVIDER,
    AI_IMAGE_API_KEY: process.env.AI_IMAGE_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    AI_ASSET_API_KEY: process.env.AI_ASSET_API_KEY,
  };

  const unitTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-auth-unit-'));

  try {
    // 1. Default-off invariant (never auto-enabled on NODE_ENV=production)
    delete process.env.AUTH_ENABLED;
    delete process.env.SLIDECRAFT_AUTH_REQUIRED;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    assert.equal(isAuthEnabled(), false, 'AUTH_ENABLED must default to false even when NODE_ENV=production');

    process.env.AUTH_ENABLED = 'false';
    assert.equal(isAuthEnabled(), false);
    process.env.AUTH_ENABLED = 'true';
    assert.equal(isAuthEnabled(), true);

    // Secret length enforcement (>=32 chars)
    process.env.AUTH_SECRET = 'short-secret-under-32-chars';
    assert.equal(getAuthSecret(), null, 'AUTH_SECRET < 32 chars must return null (fail-closed)');
    process.env.AUTH_SECRET = TEST_SECRET;
    assert.equal(getAuthSecret(), TEST_SECRET);
    console.log('  [PASS] Default-off auth & >=32-char secret fail-closed enforcement');

    // 2. scrypt hash / verify & constant-time checks
    const pw = 'SlideCraft#Sec2026!';
    const h1 = hashPassword(pw);
    const h2 = hashPassword(pw);
    assert.ok(h1.startsWith('scrypt$16384$8$1$'), 'Hash format must record scrypt N=16384,r=8,p=1');
    assert.notEqual(h1, h2, 'Distinct random salts must yield distinct hashes');
    assert.equal(verifyPassword(pw, h1), true);
    assert.equal(verifyPassword(pw, h2), true);
    assert.equal(verifyPassword('WrongPassword#2026', h1), false);
    assert.equal(verifyPassword('', h1), false);
    assert.equal(verifyPassword(pw, 'scrypt$16384$8$1$bad$hash'), false);
    assert.equal(verifyPasswordConstantTime(pw, null), false);
    assert.equal(verifyPasswordConstantTime(pw, h1), true);
    assert.equal(timingSafeStringEqual('VIP2026', 'VIP2026'), true);
    assert.equal(timingSafeStringEqual('VIP2026', 'VIP2027'), false);
    assert.equal(timingSafeStringEqual('VIP2026', 'VIP'), false);
    console.log('  [PASS] scrypt password hashing, salting & timing-safe verification');

    // 3. Node <-> Edge HMAC-SHA256 token parity, tamper & expiry rejection
    const token = createSessionToken(
      { sub: 'usr_parity_1', u: 'alice', r: 'admin', v: 3 },
      TEST_SECRET,
      3600,
    );
    const nodePayload = verifySessionToken(token, TEST_SECRET);
    const edgePayload = await verifySessionTokenEdge(token, TEST_SECRET);
    assert.ok(nodePayload, 'Node verifySessionToken must accept valid token');
    assert.ok(edgePayload, 'Edge verifySessionTokenEdge must accept Node-signed token');
    assert.deepEqual(edgePayload, nodePayload, 'Node and Edge decoded payloads must match identically');
    assert.equal(nodePayload.sub, 'usr_parity_1');
    assert.equal(nodePayload.u, 'alice');
    assert.equal(nodePayload.r, 'admin');
    assert.equal(nodePayload.v, 3);

    // Tampered payload
    const [rawPayloadB64, rawSigB64] = token.split('.');
    const flippedPayload =
      (rawPayloadB64[0] === 'A' ? 'B' : 'A') + rawPayloadB64.slice(1);
    const tamperedPayloadToken = `${flippedPayload}.${rawSigB64}`;
    assert.equal(verifySessionToken(tamperedPayloadToken, TEST_SECRET), null);
    assert.equal(await verifySessionTokenEdge(tamperedPayloadToken, TEST_SECRET), null);

    // Tampered signature
    const flippedSig = (rawSigB64[0] === 'A' ? 'B' : 'A') + rawSigB64.slice(1);
    const tamperedSigToken = `${rawPayloadB64}.${flippedSig}`;
    assert.equal(verifySessionToken(tamperedSigToken, TEST_SECRET), null);
    assert.equal(await verifySessionTokenEdge(tamperedSigToken, TEST_SECRET), null);

    // Wrong secret
    assert.equal(verifySessionToken(token, `${TEST_SECRET}-wrong`), null);
    assert.equal(await verifySessionTokenEdge(token, `${TEST_SECRET}-wrong`), null);

    // Properly signed but expired token
    const nowSec = Math.floor(Date.now() / 1000);
    const expiredPayloadB64 = Buffer.from(
      JSON.stringify({ sub: 'usr_exp', u: 'bob', r: 'user', v: 1, iat: nowSec - 7200, exp: nowSec - 5 }),
      'utf8',
    ).toString('base64url');
    const expiredSigB64 = createHmac('sha256', TEST_SECRET)
      .update(expiredPayloadB64)
      .digest('base64url');
    const expiredToken = `${expiredPayloadB64}.${expiredSigB64}`;
    assert.equal(verifySessionToken(expiredToken, TEST_SECRET), null, 'Node must reject expired token');
    assert.equal(
      await verifySessionTokenEdge(expiredToken, TEST_SECRET),
      null,
      'Edge must reject expired token',
    );
    assert.equal(
      validateSessionPayloadShape({ sub: 'u1', u: 'bob', r: 'user', v: 1, iat: nowSec + 600, exp: nowSec + 3600 }),
      null,
      'Future iat beyond clock skew must be rejected',
    );
    console.log('  [PASS] Node<->Edge HMAC token parity, tamper & expiry rejection');

    // 4. Open-redirect blocking & username/password validators
    assert.equal(safeNextPath('/'), '/');
    assert.equal(safeNextPath('/studio?id=deck_1#slide-2'), '/studio?id=deck_1#slide-2');
    assert.equal(safeNextPath('https://evil.example/steal'), '/');
    assert.equal(safeNextPath('//evil.example/steal'), '/');
    assert.equal(safeNextPath('/\\evil.example'), '/');
    assert.equal(safeNextPath('javascript:alert(1)'), '/');
    assert.equal(safeNextPath('/login'), '/');
    assert.equal(safeNextPath('/login?next=/'), '/');
    assert.equal(safeNextPath('/ok\r\nX-Injected: 1'), '/');

    // Custom AUTH_LOGIN_PATH validation & safeNextPath loop guard
    const savedLoginPath = process.env.AUTH_LOGIN_PATH;
    const savedProtectedKeys = process.env.AUTH_PROTECTED_KEYS;
    const savedUnitLlmKey = process.env.AI_LLM_API_KEY;
    try {
      delete process.env.AUTH_LOGIN_PATH;
      assert.equal(getLoginPath(), '/login');
      process.env.AUTH_LOGIN_PATH = 'custom-portal/';
      assert.equal(getLoginPath(), '/custom-portal');
      assert.equal(safeNextPath('/custom-portal'), '/');
      assert.equal(safeNextPath('/custom-portal?reauth=1'), '/');
      process.env.AUTH_LOGIN_PATH = '/api/steal';
      assert.equal(getLoginPath(), '/login', 'AUTH_LOGIN_PATH under /api must fall back to /login');
      process.env.AUTH_LOGIN_PATH = '//evil.example';
      assert.equal(getLoginPath(), '/login', 'Protocol-relative AUTH_LOGIN_PATH must fall back to /login');

      // Server-key protection lock (blocks non-admin submission of server/protected keys)
      process.env.AI_LLM_API_KEY = 'sk-unit-server-llm-secret';
      process.env.AUTH_PROTECTED_KEYS = 'sk-unit-extra-secret-a, sk-unit-extra-secret-b';
      assert.throws(
        () => resolveAiConfig({ llmApiKey: 'sk-unit-server-llm-secret' }, { allowEnvKeys: false }),
        (err: unknown) => isProtectedServerKeyError(err),
        'Non-admin submitting server AI_LLM_API_KEY must be blocked',
      );
      assert.throws(
        () => resolveAiConfig({ visionApiKey: 'Bearer sk-unit-extra-secret-b' }, { allowEnvKeys: false }),
        (err: unknown) => isProtectedServerKeyError(err),
        'Non-admin submitting AUTH_PROTECTED_KEYS with Bearer prefix must be blocked',
      );
      const adminAllowed = resolveAiConfig(
        { llmApiKey: 'sk-unit-server-llm-secret' },
        { allowEnvKeys: true },
      );
      assert.equal(adminAllowed.llmApiKey, 'sk-unit-server-llm-secret', 'Admin may use server-protected key');
      const guestOwnKey = resolveAiConfig(
        { llmApiKey: 'sk-guest-personal-key-001' },
        { allowEnvKeys: false },
      );
      assert.equal(guestOwnKey.llmApiKey, 'sk-guest-personal-key-001', 'Non-admin own key must pass');
    } finally {
      if (savedLoginPath === undefined) delete process.env.AUTH_LOGIN_PATH;
      else process.env.AUTH_LOGIN_PATH = savedLoginPath;
      if (savedProtectedKeys === undefined) delete process.env.AUTH_PROTECTED_KEYS;
      else process.env.AUTH_PROTECTED_KEYS = savedProtectedKeys;
      if (savedUnitLlmKey === undefined) delete process.env.AI_LLM_API_KEY;
      else process.env.AI_LLM_API_KEY = savedUnitLlmKey;
    }
    assert.equal(normalizeUsername('  Alice.Dev@Team.CN '), 'alice.dev@team.cn');
    assert.equal(isValidUsername('alice.dev@team.cn'), true);
    assert.equal(isValidUsername('ab'), false);
    assert.equal(isValidUsername('_leading'), false);
    assert.ok(validatePasswordStrength('short7') !== null);
    assert.equal(validatePasswordStrength('StrongPass#2026'), null);
    console.log('  [PASS] safeNextPath open-redirect blocking & input validators');

    // 5. User store tokenVersion revocation & admin self-disable guard
    process.env.AUTH_DATA_DIR = unitTmpDir;
    const u1 = await createUser({
      username: 'unit_admin',
      displayName: 'Unit Admin',
      password: 'UnitPassword#1',
      firstUserAutoAdmin: true,
    });
    assert.equal(u1.role, 'admin');
    assert.equal(u1.tokenVersion, 1);

    await assert.rejects(
      () => changeUserPassword(u1.id, 'WrongOldPass!', 'UnitPassword#2'),
      (err: unknown) => err instanceof UserStoreError && err.code === 'INVALID_PASSWORD',
    );
    const u1AfterPw = await changeUserPassword(u1.id, 'UnitPassword#1', 'UnitPassword#2');
    assert.equal(u1AfterPw.tokenVersion, 2, 'Password change must bump tokenVersion');

    await assert.rejects(
      () => updateUserByAdmin(u1.id, u1.id, { disabled: true }),
      (err: unknown) => err instanceof UserStoreError && err.code === 'CANNOT_DISABLE_SELF',
    );

    const u2 = await createUser({
      username: 'unit_member',
      password: 'MemberPassword#1',
      role: 'user',
    });
    const u2Disabled = await updateUserByAdmin(u1.id, u2.id, { disabled: true });
    assert.equal(u2Disabled.disabled, true);
    assert.equal(u2Disabled.tokenVersion, 2, 'Disabling user must bump tokenVersion');
    const fetchedU2 = await findUserById(u2.id);
    assert.equal(fetchedU2?.tokenVersion, 2);
    const publicList = await listUsers();
    assert.equal(publicList.length, 2);
    assert.equal('passwordHash' in publicList[0], false, 'listUsers must never expose passwordHash');
    console.log('  [PASS] User store tokenVersion revocation & admin guards');

    // 6. Sliding-window rate limiter
    const rlKey = `verify-auth-rl-${randomBytes(4).toString('hex')}`;
    resetRateLimitKey(rlKey);
    assert.equal(checkRateLimit(rlKey, 3, 60_000).allowed, true);
    recordRateLimitHit(rlKey, 3, 60_000);
    recordRateLimitHit(rlKey, 3, 60_000);
    assert.equal(checkRateLimit(rlKey, 3, 60_000).allowed, true);
    recordRateLimitHit(rlKey, 3, 60_000);
    const blocked = checkRateLimit(rlKey, 3, 60_000);
    assert.equal(blocked.allowed, false, '4th check after 3 hits must be rate-limited');
    assert.ok(blocked.retryAfterSeconds >= 1);
    resetRateLimitKey(rlKey);
    assert.equal(checkRateLimit(rlKey, 3, 60_000).allowed, true);
    // Also check consumeRateLimit enforces cap cleanly
    const rlKey2 = `verify-auth-consume-${randomBytes(4).toString('hex')}`;
    assert.equal(consumeRateLimit(rlKey2, 3, 60_000).allowed, true);
    assert.equal(consumeRateLimit(rlKey2, 3, 60_000).allowed, true);
    consumeRateLimit(rlKey2, 3, 60_000);
    assert.equal(consumeRateLimit(rlKey2, 3, 60_000).allowed, false);
    resetRateLimitKey(rlKey2);
    console.log('  [PASS] Sliding-window rate limiter & reset');

    // 7. resolveAiConfig(..., { allowEnvKeys: false }) & canUseServerKeys policy
    process.env.AI_LLM_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
    process.env.AI_LLM_API_KEY = 'sk-server-llm-secret';
    process.env.AI_LLM_MODEL = 'gemini-4-neon';
    process.env.AI_VISION_API_KEY = 'sk-server-vision-secret';
    process.env.AI_VISION_MODEL = 'gemini-4-hydrogen';
    process.env.AI_IMAGE_PROVIDER = 'gemini';
    process.env.AI_IMAGE_API_KEY = 'sk-server-image-secret';
    process.env.GEMINI_API_KEY = 'sk-server-gemini-secret';
    process.env.AI_ASSET_API_KEY = 'sk-server-asset-secret';

    const withEnv = resolveAiConfig(null, { allowEnvKeys: true });
    assert.equal(withEnv.llmApiKey, 'sk-server-llm-secret');
    assert.equal(withEnv.visionApiKey, 'sk-server-vision-secret');
    assert.equal(withEnv.imageApiKey, 'sk-server-image-secret');
    assert.equal(withEnv.assetApiKey, 'sk-server-asset-secret');

    const withoutEnv = resolveAiConfig(null, { allowEnvKeys: false });
    assert.equal(withoutEnv.llmApiKey, '', 'allowEnvKeys=false must block AI_LLM_API_KEY');
    assert.equal(withoutEnv.visionApiKey, '', 'allowEnvKeys=false must block AI_VISION_API_KEY');
    assert.equal(withoutEnv.imageApiKey, '', 'allowEnvKeys=false must block AI_IMAGE_API_KEY & GEMINI_API_KEY');
    assert.equal(withoutEnv.assetApiKey, '', 'allowEnvKeys=false must block AI_ASSET_API_KEY');
    assert.equal(
      withoutEnv.llmBaseUrl,
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'allowEnvKeys=false must still keep non-secret baseUrl defaults',
    );
    assert.equal(withoutEnv.llmModel, 'gemini-4-neon');

    const withClientKey = resolveAiConfig(
      { llmApiKey: 'sk-user-personal-key' },
      { allowEnvKeys: false },
    );
    assert.equal(withClientKey.llmApiKey, 'sk-user-personal-key');
    assert.equal(withClientKey.visionApiKey, 'sk-user-personal-key', 'Should fall back to user own llmApiKey, not env');
    assert.equal(withClientKey.imageApiKey, 'sk-user-personal-key', 'Should reuse user own Gemini key, not env');
    assert.equal(withClientKey.assetApiKey, '', 'Should never pick AI_ASSET_API_KEY from env');

    process.env.AUTH_ENABLED = 'true';
    process.env.AUTH_ALLOW_SERVER_KEYS = 'admin';
    assert.equal(canUseServerKeys({ role: 'admin' }), true);
    assert.equal(canUseServerKeys({ role: 'user' }), false);
    assert.equal(canUseServerKeys(null), false);
    process.env.AUTH_ALLOW_SERVER_KEYS = 'all';
    assert.equal(canUseServerKeys({ role: 'user' }), true);
    assert.equal(canUseServerKeys(null), false);
    process.env.AUTH_ALLOW_SERVER_KEYS = 'none';
    assert.equal(canUseServerKeys({ role: 'admin' }), false);
    process.env.AUTH_ENABLED = 'false';
    assert.equal(canUseServerKeys(null), true);
    console.log('  [PASS] resolveAiConfig(allowEnvKeys=false) & canUseServerKeys policy');
  } finally {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) {
        delete (process.env as Record<string, string | undefined>)[k];
      } else {
        (process.env as Record<string, string | undefined>)[k] = v;
      }
    }
    await fs.rm(unitTmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runLiveServerAndPlaywrightSuite(): Promise<void> {
  console.log('\n=== Part 2: Live Isolated Auth Server API & Isolation E2E ===');

  const authDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-auth-live-'));
  const screenshotDir =
    process.env.VERIFY_AUTH_SCREENSHOT_DIR ||
    path.join(process.cwd(), 'data', 'exports', 'auth_verify');
  await fs.mkdir(screenshotDir, { recursive: true });

  const nextBin = path.join(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(process.execPath, [nextBin, 'start', '-p', String(PORT), '-H', '127.0.0.1'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AUTH_ENABLED: 'true',
      AUTH_ACCESS_MODE: 'required',
      AUTH_SECRET: TEST_SECRET,
      AUTH_REGISTRATION_MODE: 'invite',
      AUTH_INVITE_CODES: 'VIP2026',
      AUTH_ALLOW_SERVER_KEYS: 'admin',
      AUTH_COOKIE_SECURE: 'false',
      AUTH_DATA_DIR: authDataDir,
      AUTH_ADMIN_USERNAME: '',
      AUTH_ADMIN_PASSWORD: '',
      AI_LLM_API_KEY: 'sk-verify-server-llm-key',
      AI_VISION_API_KEY: 'sk-verify-server-vision-key',
      AI_VISION_MODEL: 'gpt-4o',
      AI_IMAGE_PROVIDER: 'procedural',
      AI_IMAGE_API_KEY: '',
    },
  });

  const serverLogs: string[] = [];
  child.stdout?.on('data', (chunk) => serverLogs.push(String(chunk)));
  child.stderr?.on('data', (chunk) => serverLogs.push(String(chunk)));

  const createdUserIds: string[] = [];
  let browser: import('playwright-core').Browser | null = null;

  try {
    await waitForHealth();
    console.log(`  [PASS] Isolated Auth server healthy at ${BASE_URL}`);

    // 1. Unauthenticated probes
    const unauthDecksRes = await fetch(`${BASE_URL}/api/decks`);
    assert.equal(unauthDecksRes.status, 401);
    const unauthDecksBody = (await unauthDecksRes.json()) as { code?: string };
    assert.equal(unauthDecksBody.code, 'AUTH_REQUIRED');

    const unauthSseRes = await fetch(`${BASE_URL}/api/generate/deck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauthSseRes.status, 401, 'SSE /api/generate/deck must reject unauth with 401 before opening stream');
    const unauthSseBody = (await unauthSseRes.json()) as { code?: string };
    assert.equal(unauthSseBody.code, 'AUTH_REQUIRED');

    const unauthHomeRes = await fetch(`${BASE_URL}/`, { redirect: 'manual' });
    assert.ok(
      unauthHomeRes.status === 307 || unauthHomeRes.status === 302,
      `Unauth / must redirect, got ${unauthHomeRes.status}`,
    );
    const loc = unauthHomeRes.headers.get('location') || '';
    assert.ok(loc.includes('/login'), `Expected redirect to /login, got ${loc}`);

    const unauthMeRes = await fetch(`${BASE_URL}/api/auth/me`);
    assert.equal(unauthMeRes.status, 200, '/api/auth/me must ALWAYS return HTTP 200');
    const unauthMe = (await unauthMeRes.json()) as {
      authEnabled: boolean;
      authenticated: boolean;
      user: unknown;
      registrationMode: string;
      hasUsers: boolean;
      allowServerKeys: boolean;
    };
    assert.equal(unauthMe.authEnabled, true);
    assert.equal(unauthMe.authenticated, false);
    assert.equal(unauthMe.user, null);
    assert.equal(unauthMe.registrationMode, 'invite');
    assert.equal(unauthMe.hasUsers, false);
    assert.equal(unauthMe.allowServerKeys, false);

    const unauthHealthRes = await fetch(`${BASE_URL}/api/health`);
    assert.equal(unauthHealthRes.status, 200);
    const unauthHealth = (await unauthHealthRes.json()) as {
      ok: boolean;
      authEnabled: boolean;
      browserExecutable: string | null;
      hasEnvLlmKey: boolean;
      hasEnvVisionKey: boolean;
      hasEnvImageKey: boolean;
    };
    assert.equal(unauthHealth.ok, true);
    assert.equal(unauthHealth.authEnabled, true);
    assert.equal(unauthHealth.browserExecutable, null, 'Unauth /api/health must redact browserExecutable');
    assert.equal(unauthHealth.hasEnvLlmKey, false, 'Unauth /api/health must hide hasEnvLlmKey');
    assert.equal(unauthHealth.hasEnvVisionKey, false, 'Unauth /api/health must hide hasEnvVisionKey');
    assert.equal(unauthHealth.hasEnvImageKey, false);

    // Cross-origin CSRF guard
    const csrfRes = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://attacker.example',
      },
      body: JSON.stringify({ username: 'evil_user', password: 'EvilPassword#2026' }),
    });
    assert.equal(csrfRes.status, 403);
    const csrfBody = (await csrfRes.json()) as { code?: string };
    assert.equal(csrfBody.code, 'CSRF_ORIGIN_MISMATCH');
    console.log('  [PASS] Unauth 401/redirect, /api/auth/me=200, redacted /api/health & CSRF guard');

    // 2. Register User 1 (first user -> auto admin, no invite needed)
    const reg1Res = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin_chief',
        displayName: '张总监',
        password: 'AdminPassword#2026',
      }),
    });
    assert.equal(reg1Res.status, 201, 'First user registration must succeed without invite code');
    const reg1Body = (await reg1Res.json()) as {
      ok: boolean;
      isFirstAdmin: boolean;
      allowServerKeys: boolean;
      user: { id: string; username: string; role: string };
    };
    assert.equal(reg1Body.ok, true);
    assert.equal(reg1Body.isFirstAdmin, true);
    assert.equal(reg1Body.user.role, 'admin');
    assert.equal(reg1Body.allowServerKeys, true);
    const user1Id = reg1Body.user.id;
    createdUserIds.push(user1Id);

    const setCookie1Raw = getAllSetCookies(reg1Res).join('; ');
    assert.ok(setCookie1Raw.includes('HttpOnly'), 'Session cookie must set HttpOnly');
    assert.ok(/samesite=lax/i.test(setCookie1Raw), 'Session cookie must set SameSite=Lax');
    const user1Cookie = extractSessionCookie(reg1Res);
    assert.ok(user1Cookie.startsWith(`${AUTH_COOKIE_NAME}=`), 'Must receive sc_session cookie');

    // Verify Admin /api/health reveals server env keys
    const adminHealthRes = await fetch(`${BASE_URL}/api/health`, {
      headers: { Cookie: user1Cookie },
    });
    assert.equal(adminHealthRes.status, 200);
    const adminHealth = (await adminHealthRes.json()) as {
      hasEnvLlmKey: boolean;
      hasEnvVisionKey: boolean;
      browserExecutable: string | null;
    };
    assert.equal(adminHealth.hasEnvLlmKey, true, 'Admin must see hasEnvLlmKey=true when AUTH_ALLOW_SERVER_KEYS=admin');
    assert.equal(adminHealth.hasEnvVisionKey, true, 'Admin must see hasEnvVisionKey=true');

    // User 1 saves a deck and verifies /api/decks lists it
    const user1Deck = createShowcaseDemoDeck('obsidian-gold', '管理员机密演示');
    user1Deck.id = `auth_verify_u1_${Date.now().toString(36)}`;
    user1Deck.title = 'Q4 董事会战略机密文稿';

    const save1Res = await fetch(`${BASE_URL}/api/decks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: user1Cookie,
      },
      body: JSON.stringify({ deck: user1Deck }),
    });
    assert.equal(save1Res.status, 200);
    const save1Body = (await save1Res.json()) as { deck: { id: string } };
    assert.equal(save1Body.deck.id, user1Deck.id);

    const list1Res = await fetch(`${BASE_URL}/api/decks`, {
      headers: { Cookie: user1Cookie },
    });
    assert.equal(list1Res.status, 200);
    const list1Body = (await list1Res.json()) as { decks: Array<{ id: string }> };
    assert.ok(
      list1Body.decks.some((d) => d.id === user1Deck.id),
      'User 1 /api/decks must list User 1 saved deck',
    );
    // Check .meta.json sidecar exists in User 1 isolated directory
    const metaSidecarPath = path.join(
      process.cwd(),
      'data',
      'decks',
      'users',
      user1Id,
      `${user1Deck.id}.meta.json`,
    );
    await fs.access(metaSidecarPath);
    console.log('  [PASS] User 1 first-admin bootstrap, deck save/list & .meta.json sidecar');

    // 3. Register User 2 (invite enforcement, cross-user isolation, server-key hiding)
    const reg2NoInvite = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'member_alice',
        displayName: '林设计师',
        password: 'AlicePassword#2026',
      }),
    });
    assert.equal(reg2NoInvite.status, 403, 'User 2 without invite code must be rejected with 403');
    const reg2NoInviteBody = (await reg2NoInvite.json()) as { code?: string };
    assert.equal(reg2NoInviteBody.code, 'INVITE_CODE_REQUIRED');

    const reg2BadInvite = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'member_alice',
        displayName: '林设计师',
        password: 'AlicePassword#2026',
        inviteCode: 'WRONG_CODE',
      }),
    });
    assert.equal(reg2BadInvite.status, 403, 'Wrong invite code must be rejected with 403');
    const reg2BadInviteBody = (await reg2BadInvite.json()) as { code?: string };
    assert.equal(reg2BadInviteBody.code, 'INVALID_INVITE_CODE');

    const reg2Ok = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'member_alice',
        displayName: '林设计师',
        password: 'AlicePassword#2026',
        inviteCode: 'VIP2026',
      }),
    });
    assert.equal(reg2Ok.status, 201);
    const reg2Body = (await reg2Ok.json()) as {
      ok: boolean;
      allowServerKeys: boolean;
      user: { id: string; role: string };
    };
    assert.equal(reg2Body.user.role, 'user');
    assert.equal(reg2Body.allowServerKeys, false);
    const user2Id = reg2Body.user.id;
    createdUserIds.push(user2Id);
    const user2Cookie = extractSessionCookie(reg2Ok);
    assert.ok(user2Cookie.startsWith(`${AUTH_COOKIE_NAME}=`));

    // Verify User 2 cannot list, read, delete, or export User 1's deck
    const list2Res = await fetch(`${BASE_URL}/api/decks`, {
      headers: { Cookie: user2Cookie },
    });
    assert.equal(list2Res.status, 200);
    const list2Body = (await list2Res.json()) as { decks: Array<{ id: string }> };
    assert.equal(list2Body.decks.length, 0, 'User 2 /api/decks must not see User 1 decks');

    const getU1AsU2 = await fetch(`${BASE_URL}/api/decks/${user1Deck.id}`, {
      headers: { Cookie: user2Cookie },
    });
    assert.equal(getU1AsU2.status, 404, 'User 2 reading User 1 deck must return 404');

    const delU1AsU2 = await fetch(`${BASE_URL}/api/decks/${user1Deck.id}`, {
      method: 'DELETE',
      headers: { Cookie: user2Cookie },
    });
    const delU1Body = (await delU1AsU2.json().catch(() => ({}))) as { ok?: boolean };
    assert.ok(
      delU1AsU2.status === 404 || delU1Body.ok === false,
      `User 2 deleting User 1 deck must not succeed (status=${delU1AsU2.status}, ok=${delU1Body.ok})`,
    );

    const exportU1AsU2 = await fetch(`${BASE_URL}/api/export/pptx`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: user2Cookie,
      },
      body: JSON.stringify({ deckId: user1Deck.id }),
    });
    assert.equal(exportU1AsU2.status, 400, 'User 2 exporting User 1 deck by deckId must fail');

    // Confirm User 1's deck is still completely intact!
    const getU1AfterAttack = await fetch(`${BASE_URL}/api/decks/${user1Deck.id}`, {
      headers: { Cookie: user1Cookie },
    });
    assert.equal(getU1AfterAttack.status, 200, 'User 1 deck must remain intact after User 2 delete attempt');

    // Verify /api/health hides env keys for non-admin User 2
    const user2HealthRes = await fetch(`${BASE_URL}/api/health`, {
      headers: { Cookie: user2Cookie },
    });
    assert.equal(user2HealthRes.status, 200);
    const user2Health = (await user2HealthRes.json()) as {
      hasEnvLlmKey: boolean;
      hasEnvVisionKey: boolean;
      hasEnvImageKey: boolean;
    };
    assert.equal(user2Health.hasEnvLlmKey, false, 'Non-admin /api/health must hide hasEnvLlmKey');
    assert.equal(user2Health.hasEnvVisionKey, false, 'Non-admin /api/health must hide hasEnvVisionKey');
    assert.equal(user2Health.hasEnvImageKey, false);

    // Non-admin blocked from /api/auth/users
    const user2AdminApi = await fetch(`${BASE_URL}/api/auth/users`, {
      headers: { Cookie: user2Cookie },
    });
    assert.equal(user2AdminApi.status, 403);
    console.log('  [PASS] Invite gate, per-user deck isolation, non-admin key hiding & RBAC');

    // 4. Admin creates User 3 via /api/auth/users & disables User 2 -> immediate cookie revocation
    const createU3Res = await fetch(`${BASE_URL}/api/auth/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: user1Cookie,
      },
      body: JSON.stringify({
        username: 'member_bob',
        displayName: '陈工程师',
        password: 'BobPassword#2026',
        role: 'user',
      }),
    });
    assert.equal(createU3Res.status, 201);
    const createU3Body = (await createU3Res.json()) as {
      ok: boolean;
      user: { id: string; username: string; role: string };
    };
    createdUserIds.push(createU3Body.user.id);

    const adminUsersListRes = await fetch(`${BASE_URL}/api/auth/users`, {
      headers: { Cookie: user1Cookie },
    });
    assert.equal(adminUsersListRes.status, 200);
    const adminUsersText = await adminUsersListRes.text();
    assert.equal(adminUsersText.includes('passwordHash'), false, '/api/auth/users must never leak passwordHash');
    const adminUsersJson = JSON.parse(adminUsersText) as { users: Array<{ username: string }> };
    assert.equal(adminUsersJson.users.length, 3);

    // Admin cannot disable self
    const selfDisableRes = await fetch(`${BASE_URL}/api/auth/users`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: user1Cookie,
      },
      body: JSON.stringify({ userId: user1Id, disabled: true }),
    });
    assert.equal(selfDisableRes.status, 400);

    // Admin disables User 2
    const disableU2Res = await fetch(`${BASE_URL}/api/auth/users`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: user1Cookie,
      },
      body: JSON.stringify({ userId: user2Id, disabled: true }),
    });
    assert.equal(disableU2Res.status, 200);

    // User 2's existing cookie is immediately rejected with 401
    const u2RevokedRes = await fetch(`${BASE_URL}/api/decks`, {
      headers: { Cookie: user2Cookie },
    });
    assert.equal(u2RevokedRes.status, 401, 'Disabled user existing cookie must be immediately rejected with 401');
    const u2RevokedMe = await fetch(`${BASE_URL}/api/auth/me`, {
      headers: { Cookie: user2Cookie },
    });
    assert.equal(u2RevokedMe.status, 200);
    const u2RevokedMeBody = (await u2RevokedMe.json()) as { authenticated: boolean; user: unknown };
    assert.equal(u2RevokedMeBody.authenticated, false);
    assert.equal(u2RevokedMeBody.user, null);

    // User 2 fresh login blocked with 403 ACCOUNT_DISABLED
    const u2Relogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'member_alice', password: 'AlicePassword#2026' }),
    });
    assert.equal(u2Relogin.status, 403);
    const u2ReloginBody = (await u2Relogin.json()) as { code?: string };
    assert.equal(u2ReloginBody.code, 'ACCOUNT_DISABLED');
    console.log('  [PASS] Admin user create/list, self-disable protection & instant disable revocation');

    // 5. Password change bumps tokenVersion -> old cookie rejected, new cookie works
    const bobLoginRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'member_bob', password: 'BobPassword#2026' }),
    });
    assert.equal(bobLoginRes.status, 200);
    const bobOldCookie = extractSessionCookie(bobLoginRes);
    assert.ok(bobOldCookie.startsWith(`${AUTH_COOKIE_NAME}=`));

    const bobPreCheck = await fetch(`${BASE_URL}/api/decks`, {
      headers: { Cookie: bobOldCookie },
    });
    assert.equal(bobPreCheck.status, 200);

    const bobChangePwRes = await fetch(`${BASE_URL}/api/auth/password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: bobOldCookie,
      },
      body: JSON.stringify({
        currentPassword: 'BobPassword#2026',
        newPassword: 'BobNewPassword#2027',
      }),
    });
    assert.equal(bobChangePwRes.status, 200);
    const bobNewCookie = extractSessionCookie(bobChangePwRes);
    assert.ok(bobNewCookie && bobNewCookie !== bobOldCookie, 'Password change must issue fresh session cookie');

    const bobOldRejected = await fetch(`${BASE_URL}/api/decks`, {
      headers: { Cookie: bobOldCookie },
    });
    assert.equal(bobOldRejected.status, 401, 'Old cookie after password change must be rejected with 401');

    const bobNewAccepted = await fetch(`${BASE_URL}/api/decks`, {
      headers: { Cookie: bobNewCookie },
    });
    assert.equal(bobNewAccepted.status, 200, 'New cookie after password change must work');

    const bobLogoutRes = await fetch(`${BASE_URL}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: bobNewCookie },
    });
    assert.equal(bobLogoutRes.status, 200);
    const logoutCookieHeader = getAllSetCookies(bobLogoutRes).join('; ');
    assert.ok(/max-age=0/i.test(logoutCookieHeader), 'Logout must clear sc_session cookie');
    console.log('  [PASS] Password change tokenVersion revocation, fresh cookie & logout');

    // === Part 3: Playwright Visual QA & 4 Full-Window Screenshots ===
    console.log('\n=== Part 3: Playwright Visual QA & Light/Dark Screenshots (1280x800) ===');
    const executablePath = detectBrowserExecutable();
    assert.ok(executablePath, 'Playwright browser executable missing');
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const unexpectedHttpErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        unexpectedHttpErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
      }
    });

    // 3a. Unauth / redirects to /login (Light theme)
    await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle' });
    assert.ok(page.url().includes('/login'), `Expected browser redirect to /login, got ${page.url()}`);
    await page.getByTestId('auth-form').waitFor({ state: 'visible', timeout: 10000 });
    const isLightInitially = await page.evaluate(() => !document.documentElement.classList.contains('dark'));
    assert.equal(isLightInitially, true, 'Login page should default to Light theme');
    await page.waitForTimeout(250);
    const loginLightPath = path.join(screenshotDir, 'auth_login_light.png');
    await page.screenshot({ path: loginLightPath, fullPage: false });
    console.log(`  [SHOT] ${loginLightPath}`);

    // 3b. Toggle Dark theme on Login page & verify actual card surface darkens (guards Tailwind v3 opacity drops)
    await page.getByTestId('theme-toggle').click();
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    await page.waitForTimeout(300);
    const darkCardRgb = await page.evaluate(() => {
      const form = document.querySelector('[data-testid="auth-form"]');
      const card = form?.parentElement;
      if (!card) return null;
      const bg = getComputedStyle(card).backgroundColor;
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      return m ? { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), bg } : { r: 255, g: 255, b: 255, bg };
    });
    assert.ok(darkCardRgb, 'Login card element must exist');
    assert.ok(
      darkCardRgb.r < 60 && darkCardRgb.g < 60 && darkCardRgb.b < 60,
      `Dark-theme login card background must be dark (<60 RGB), got ${darkCardRgb.bg}`,
    );
    const loginDarkPath = path.join(screenshotDir, 'auth_login_dark.png');
    await page.screenshot({ path: loginDarkPath, fullPage: false });
    console.log(`  [SHOT] ${loginDarkPath}`);

    // 3c. Toggle back to Light & switch to Register tab (with Invite Code input)
    await page.getByTestId('theme-toggle').click();
    await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));
    await page.getByTestId('auth-tab-register').click();
    await page.getByTestId('auth-invite-input').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(250);
    const registerInviteLightPath = path.join(screenshotDir, 'auth_register_invite_light.png');
    await page.screenshot({ path: registerInviteLightPath, fullPage: false });
    console.log(`  [SHOT] ${registerInviteLightPath}`);

    // 3d. Log in as Admin via UI -> verify UserMenu, scoped storage, and Account Manager modal
    await page.getByTestId('auth-tab-login').click();
    await page.getByTestId('auth-username-input').fill('admin_chief');
    await page.getByTestId('auth-password-input').fill('AdminPassword#2026');
    await Promise.all([
      page.waitForURL((u) => u.pathname === '/', { timeout: 15000 }),
      page.getByTestId('auth-submit-btn').click(),
    ]);

    await page.getByTestId('user-menu-trigger').waitFor({ state: 'visible', timeout: 10000 });
    const triggerText = await page.getByTestId('user-menu-trigger').innerText();
    assert.ok(triggerText.includes('张总监'), `UserMenu trigger should display 张总监, got: ${triggerText}`);
    assert.ok(triggerText.includes('管理员'), `UserMenu trigger should show 管理员 badge, got: ${triggerText}`);

    // Open UserMenu popover & verify server-key hint + Admin button
    await page.getByTestId('user-menu-trigger').click();
    await page.getByTestId('user-menu-popover').waitFor({ state: 'visible', timeout: 5000 });
    const keyHint = await page.getByTestId('user-server-key-hint').innerText();
    assert.ok(keyHint.includes('可共用服务器密钥'), `Expected admin server key hint, got: ${keyHint}`);

    // Open Admin Account Manager modal & verify all 3 accounts render cleanly
    await page.getByTestId('admin-users-btn').click();
    await page.getByTestId('admin-users-modal').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByTestId('admin-user-row-admin_chief').waitFor({ state: 'visible', timeout: 8000 });
    await page.getByTestId('admin-user-row-member_alice').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByTestId('admin-user-row-member_bob').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(300);

    const userMenuAdminPath = path.join(screenshotDir, 'auth_usermenu_admin_light.png');
    await page.screenshot({ path: userMenuAdminPath, fullPage: false });
    console.log(`  [SHOT] ${userMenuAdminPath}`);

    // Close modal with Escape, open UserMenu and log out cleanly
    await page.keyboard.press('Escape');
    await page.getByTestId('admin-users-modal').waitFor({ state: 'hidden', timeout: 5000 });
    await page.getByTestId('user-menu-trigger').click();
    await page.getByTestId('logout-btn').waitFor({ state: 'visible', timeout: 5000 });
    await Promise.all([
      page.waitForURL((u) => u.pathname === '/login', { timeout: 10000 }),
      page.getByTestId('logout-btn').click(),
    ]);
    await page.getByTestId('auth-form').waitFor({ state: 'visible', timeout: 8000 });

    assert.equal(consoleErrors.length, 0, `Unexpected browser console errors: ${consoleErrors.join(' | ')}`);
    assert.equal(pageErrors.length, 0, `Unexpected browser page errors: ${pageErrors.join(' | ')}`);
    assert.equal(
      unexpectedHttpErrors.length,
      0,
      `Unexpected HTTP >=400 responses during Playwright flows: ${unexpectedHttpErrors.join(' | ')}`,
    );
    console.log('  [PASS] Playwright E2E UI flows & 4 screenshots (0 console / page / 4xx errors)');
  } catch (err) {
    if (serverLogs.length > 0) {
      console.error('\n--- Isolated Auth Server Logs ---\n' + serverLogs.slice(-30).join(''));
    }
    throw err;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    if (!child.killed) {
      child.kill('SIGKILL');
    }
    await fs.rm(authDataDir, { recursive: true, force: true }).catch(() => {});
    for (const uid of createdUserIds) {
      await fs
        .rm(path.join(process.cwd(), 'data', 'decks', 'users', uid), { recursive: true, force: true })
        .catch(() => {});
      await fs
        .rm(path.join(process.cwd(), 'data', 'templates', 'users', uid), { recursive: true, force: true })
        .catch(() => {});
    }
  }
}

async function runGuestByokLiveSuite(): Promise<void> {
  console.log('\n=== Part 4: Live AUTH_ACCESS_MODE=guest-byok API, Isolation & Playwright QA ===');

  const guestAuthDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-auth-guest-byok-'));
  const screenshotDir =
    process.env.VERIFY_AUTH_SCREENSHOT_DIR ||
    path.join(process.cwd(), 'data', 'exports', 'auth_verify');
  await fs.mkdir(screenshotDir, { recursive: true });

  const nextBin = path.join(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(process.execPath, [nextBin, 'start', '-p', String(GUEST_PORT), '-H', '127.0.0.1'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AUTH_ENABLED: 'true',
      AUTH_ACCESS_MODE: 'guest-byok',
      AUTH_LOGIN_PATH: '/custom-admin-portal',
      AUTH_PROTECTED_KEYS: 'sk-test-extra-protected-key-999',
      AUTH_SECRET: TEST_SECRET,
      AUTH_REGISTRATION_MODE: 'closed',
      AUTH_ALLOW_SERVER_KEYS: 'admin',
      AUTH_COOKIE_SECURE: 'false',
      AUTH_DATA_DIR: guestAuthDataDir,
      AUTH_ADMIN_USERNAME: '',
      AUTH_ADMIN_PASSWORD: '',
      AI_LLM_API_KEY: 'sk-test-server-secret-key-1234567890',
      AI_VISION_API_KEY: 'sk-test-server-vision-key-1234567890',
      AI_VISION_MODEL: 'gpt-4o',
      AI_IMAGE_PROVIDER: 'procedural',
      AI_IMAGE_API_KEY: '',
    },
  });

  const serverLogs: string[] = [];
  child.stdout?.on('data', (chunk) => serverLogs.push(String(chunk)));
  child.stderr?.on('data', (chunk) => serverLogs.push(String(chunk)));

  const createdUserIds: string[] = [];
  const createdGuestIds = new Set<string>();
  let browser: import('playwright-core').Browser | null = null;

  try {
    await waitForHealth(GUEST_BASE_URL);
    console.log(`  [PASS] Isolated guest-byok server healthy at ${GUEST_BASE_URL}`);

    // 1. Unauth GET / -> 200 (no redirect to /login) + Set-Cookie: sc_guest=...; HttpOnly
    const guestAHomeRes = await fetch(`${GUEST_BASE_URL}/`, { redirect: 'manual' });
    assert.equal(
      guestAHomeRes.status,
      200,
      `Unauth GET / in guest-byok must return 200 without redirect, got ${guestAHomeRes.status} (location=${guestAHomeRes.headers.get('location')})`,
    );
    const guestASetCookies = getAllSetCookies(guestAHomeRes);
    const guestARawHeader = guestASetCookies.find((c) => c.includes(`${AUTH_GUEST_COOKIE_NAME}=`)) || '';
    assert.ok(guestARawHeader, 'Unauth GET / in guest-byok must set sc_guest cookie');
    assert.ok(/httponly/i.test(guestARawHeader), `sc_guest cookie must be HttpOnly, got: ${guestARawHeader}`);
    const guestACookie = extractGuestCookie(guestAHomeRes);
    const guestAId = parseGuestOwnerIdFromCookie(guestACookie);
    assert.ok(guestAId.startsWith('guest_'), `Expected guest_* ownerId in sc_guest, got ${guestAId}`);
    createdGuestIds.add(guestAId);
    console.log(`  [PASS] Unauth GET / -> 200 + Set-Cookie sc_guest (${guestAId}, HttpOnly)`);

    // 2. Guest A: /api/health, /api/auth/me, /api/auth/users
    const guestAHealthRes = await fetch(`${GUEST_BASE_URL}/api/health`, {
      headers: { Cookie: guestACookie },
    });
    assert.equal(guestAHealthRes.status, 200);
    const guestAHealth = (await guestAHealthRes.json()) as {
      ok: boolean;
      hasEnvLlmKey: boolean;
      hasEnvVisionKey: boolean;
      hasEnvImageKey: boolean;
      browserExecutable: string | null;
    };
    assert.equal(guestAHealth.ok, true);
    assert.equal(guestAHealth.hasEnvLlmKey, false, 'Guest A /api/health must report hasEnvLlmKey=false');
    assert.equal(guestAHealth.hasEnvVisionKey, false, 'Guest A /api/health must report hasEnvVisionKey=false');
    assert.equal(guestAHealth.browserExecutable, null, 'Guest A /api/health must redact browserExecutable=null');

    const guestAMeRes = await fetch(`${GUEST_BASE_URL}/api/auth/me`, {
      headers: { Cookie: guestACookie },
    });
    assert.equal(guestAMeRes.status, 200);
    const guestAMe = (await guestAMeRes.json()) as {
      authEnabled: boolean;
      authenticated: boolean;
      accessMode: string;
      isGuest: boolean;
      allowServerKeys: boolean;
      registrationMode: string;
      user: unknown;
    };
    assert.equal(guestAMe.authEnabled, true);
    assert.equal(guestAMe.authenticated, false);
    assert.equal(guestAMe.accessMode, 'guest-byok');
    assert.equal(guestAMe.isGuest, true);
    assert.equal(guestAMe.allowServerKeys, false);
    assert.equal(guestAMe.registrationMode, 'closed');
    assert.equal(guestAMe.user, null);
    assert.ok(
      !JSON.stringify(guestAMe).includes('custom-admin-portal'),
      'Unauth /api/auth/me must never leak custom AUTH_LOGIN_PATH',
    );

    // Custom AUTH_LOGIN_PATH hides /login behind 404 while serving login UI at /custom-admin-portal
    // (tested both directly and behind simulated HTTPS reverse-proxy headers)
    const hiddenLoginRes = await fetch(`${GUEST_BASE_URL}/login`, { redirect: 'manual' });
    assert.equal(hiddenLoginRes.status, 404, 'GET /login must return 404 when AUTH_LOGIN_PATH is customized');
    const customLoginRes = await fetch(`${GUEST_BASE_URL}/custom-admin-portal`, { redirect: 'manual' });
    assert.equal(customLoginRes.status, 200, 'GET /custom-admin-portal must return 200');
    const proxiedHiddenLoginRes = await fetch(`${GUEST_BASE_URL}/login`, {
      redirect: 'manual',
      headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'demo.example.com' },
    });
    assert.equal(proxiedHiddenLoginRes.status, 404, 'Proxied HTTPS GET /login must return 404 (not EPROTO 500)');
    const proxiedCustomLoginRes = await fetch(`${GUEST_BASE_URL}/custom-admin-portal`, {
      redirect: 'manual',
      headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'demo.example.com' },
    });
    assert.equal(proxiedCustomLoginRes.status, 200, 'Proxied HTTPS GET /custom-admin-portal must return 200 (not EPROTO 500)');

    // Server-key theft lock: Guest submitting server key or AUTH_PROTECTED_KEYS gets 403 SERVER_KEY_PROTECTED
    const stolenTestRes = await fetch(`${GUEST_BASE_URL}/api/ai/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: guestACookie },
      body: JSON.stringify({
        target: 'llm',
        aiConfig: { llmApiKey: 'sk-test-server-secret-key-1234567890' },
      }),
    });
    assert.equal(stolenTestRes.status, 403, 'Guest submitting server AI_LLM_API_KEY to /api/ai/test must get 403');
    const stolenTestBody = (await stolenTestRes.json()) as { code?: string };
    assert.equal(stolenTestBody.code, 'SERVER_KEY_PROTECTED');

    const stolenOutlineRes = await fetch(`${GUEST_BASE_URL}/api/generate/outline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: guestACookie },
      body: JSON.stringify({
        topic: '盗刷测试',
        aiConfig: { llmApiKey: 'Bearer sk-test-extra-protected-key-999' },
      }),
    });
    assert.equal(stolenOutlineRes.status, 403, 'Guest submitting AUTH_PROTECTED_KEYS to /api/generate/outline must get 403');
    const stolenOutlineBody = (await stolenOutlineRes.json()) as { code?: string };
    assert.equal(stolenOutlineBody.code, 'SERVER_KEY_PROTECTED');

    const stolenDeckRes = await fetch(`${GUEST_BASE_URL}/api/generate/deck`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: guestACookie },
      body: JSON.stringify({
        outline: {},
        aiConfig: { visionApiKey: 'sk-test-server-vision-key-1234567890' },
      }),
    });
    assert.equal(stolenDeckRes.status, 403, 'Guest submitting server AI_VISION_API_KEY to /api/generate/deck must get 403');
    const stolenDeckBody = (await stolenDeckRes.json()) as { code?: string };
    assert.equal(stolenDeckBody.code, 'SERVER_KEY_PROTECTED');
    console.log('  [PASS] Custom AUTH_LOGIN_PATH (/login=404) & 403 SERVER_KEY_PROTECTED guest lock');

    const guestAUsersRes = await fetch(`${GUEST_BASE_URL}/api/auth/users`, {
      headers: { Cookie: guestACookie },
    });
    assert.equal(guestAUsersRes.status, 401, 'Guest A accessing /api/auth/users must receive 401');
    console.log('  [PASS] Guest A /api/health redacted, /api/auth/me guest-byok, /api/auth/users=401');

    // 3. Guest A saves a deck -> stored under data/decks/guests/<guestAId>/; Guest B isolated
    const guestADeck = createShowcaseDemoDeck('obsidian-gold', '游客 A 隔离演示');
    guestADeck.id = `guest_verify_a_${Date.now().toString(36)}`;
    guestADeck.title = '游客 A 专属演示文稿';

    const saveGuestARes = await fetch(`${GUEST_BASE_URL}/api/decks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: guestACookie,
      },
      body: JSON.stringify({ deck: guestADeck }),
    });
    assert.equal(saveGuestARes.status, 200);

    const guestADeckDiskPath = path.join(
      process.cwd(),
      'data',
      'decks',
      'guests',
      guestAId,
      `${guestADeck.id}.json`,
    );
    await fs.access(guestADeckDiskPath);

    const listGuestARes = await fetch(`${GUEST_BASE_URL}/api/decks`, {
      headers: { Cookie: guestACookie },
    });
    assert.equal(listGuestARes.status, 200);
    const listGuestABody = (await listGuestARes.json()) as { decks: Array<{ id: string }> };
    assert.ok(
      listGuestABody.decks.some((d) => d.id === guestADeck.id),
      'Guest A /api/decks must list Guest A saved deck',
    );

    // Mint Guest B with a separate sc_guest cookie
    const guestBHomeRes = await fetch(`${GUEST_BASE_URL}/`, { redirect: 'manual' });
    assert.equal(guestBHomeRes.status, 200);
    const guestBCookie = extractGuestCookie(guestBHomeRes);
    const guestBId = parseGuestOwnerIdFromCookie(guestBCookie);
    assert.ok(guestBId.startsWith('guest_') && guestBId !== guestAId, 'Guest B must receive distinct sc_guest id');
    createdGuestIds.add(guestBId);

    const listGuestBRes = await fetch(`${GUEST_BASE_URL}/api/decks`, {
      headers: { Cookie: guestBCookie },
    });
    assert.equal(listGuestBRes.status, 200);
    const listGuestBBody = (await listGuestBRes.json()) as { decks: Array<{ id: string }> };
    assert.deepEqual(listGuestBBody.decks, [], 'Guest B /api/decks must return [] (isolated from Guest A)');

    const getGuestAAsGuestB = await fetch(`${GUEST_BASE_URL}/api/decks/${guestADeck.id}`, {
      headers: { Cookie: guestBCookie },
    });
    assert.equal(getGuestAAsGuestB.status, 404, 'Guest B reading Guest A deck must return 404');
    console.log('  [PASS] Guest A deck persisted under data/decks/guests/ & isolated from Guest B');

    // 4. Admin registers first -> hasEnvLlmKey=true, isolated /api/decks=[]; second register -> 403 REGISTRATION_CLOSED
    const adminRegRes = await fetch(`${GUEST_BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'guest_mode_admin',
        displayName: '站长管理员',
        password: 'AdminPassword#2026',
      }),
    });
    assert.equal(adminRegRes.status, 201, 'First admin registration must succeed even when registrationMode=closed');
    const adminRegBody = (await adminRegRes.json()) as {
      ok: boolean;
      isFirstAdmin: boolean;
      allowServerKeys: boolean;
      user: { id: string; role: string };
    };
    assert.equal(adminRegBody.ok, true);
    assert.equal(adminRegBody.isFirstAdmin, true);
    assert.equal(adminRegBody.user.role, 'admin');
    assert.equal(adminRegBody.allowServerKeys, true);
    createdUserIds.push(adminRegBody.user.id);
    const adminCookie = extractSessionCookie(adminRegRes);
    assert.ok(adminCookie.startsWith(`${AUTH_COOKIE_NAME}=`), 'Admin registration must return sc_session cookie');

    const adminHealthRes = await fetch(`${GUEST_BASE_URL}/api/health`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(adminHealthRes.status, 200);
    const adminHealth = (await adminHealthRes.json()) as { hasEnvLlmKey: boolean };
    assert.equal(adminHealth.hasEnvLlmKey, true, 'Admin /api/health must show hasEnvLlmKey=true');

    const adminDecksRes = await fetch(`${GUEST_BASE_URL}/api/decks`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(adminDecksRes.status, 200);
    const adminDecksBody = (await adminDecksRes.json()) as { decks: Array<{ id: string }> };
    assert.deepEqual(adminDecksBody.decks, [], 'Admin /api/decks must be [] (isolated from Guest A)');

    const secondRegRes = await fetch(`${GUEST_BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'blocked_second_user',
        displayName: '未授权注册者',
        password: 'SecondPassword#2026',
      }),
    });
    assert.equal(secondRegRes.status, 403, 'Second registration with AUTH_REGISTRATION_MODE=closed must return 403');
    const secondRegBody = (await secondRegRes.json()) as { code?: string };
    assert.equal(secondRegBody.code, 'REGISTRATION_CLOSED');
    console.log('  [PASS] Admin bootstrap (hasEnvLlmKey=true, isolated decks=[]) & 2nd register 403 REGISTRATION_CLOSED');

    // 5. Playwright Visual QA (1280x800, 0 console/page/4xx errors, 2 Light screenshots)
    const executablePath = detectBrowserExecutable();
    assert.ok(executablePath, 'Playwright browser executable missing');
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu'],
    });

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const unexpectedHttpErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        unexpectedHttpErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
      }
    });

    // 5a. Unauth guest lands directly on / with ZERO login button in top bar
    await page.goto(`${GUEST_BASE_URL}/`, { waitUntil: 'networkidle' });
    assert.equal(
      new URL(page.url()).pathname,
      '/',
      `Guest-byok / must stay on / without redirect, got ${page.url()}`,
    );
    await page.getByTestId('theme-toggle').waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(300);

    // Track browser guest cookie for cleanup
    const ctxCookies = await context.cookies();
    const browserGuestCookie = ctxCookies.find((c) => c.name === AUTH_GUEST_COOKIE_NAME);
    assert.ok(browserGuestCookie, 'Browser context must receive sc_guest cookie on /');
    createdGuestIds.add(parseGuestOwnerIdFromCookie(browserGuestCookie.value));

    const isHomeLight = await page.evaluate(() => !document.documentElement.classList.contains('dark'));
    assert.equal(isHomeLight, true, 'Guest home page should default to Light theme');

    const topBarAuthCheck = await page.evaluate(() => {
      const userMenuCount = document.querySelectorAll('[data-testid="user-menu-trigger"]').length;
      const loginLinks = document.querySelectorAll('header a[href*="/login"], nav a[href*="/login"]').length;
      const headerItems = Array.from(document.querySelectorAll('header button, header a, nav button, nav a'))
        .map((el) => (el.textContent || '').trim())
        .filter((txt) => /登录|注册|Sign\s*in|Log\s*in/i.test(txt));
      return { userMenuCount, loginLinks, headerItems };
    });
    assert.equal(topBarAuthCheck.userMenuCount, 0, 'Guest home top bar must render ZERO user-menu-trigger');
    assert.equal(topBarAuthCheck.loginLinks, 0, 'Guest home top bar must render ZERO /login links');
    assert.deepEqual(
      topBarAuthCheck.headerItems,
      [],
      `Guest home top bar must render ZERO login/register buttons, found: ${topBarAuthCheck.headerItems.join(', ')}`,
    );

    const guestHomeShot = path.join(screenshotDir, 'guest_home_clean_light.png');
    await page.screenshot({ path: guestHomeShot, fullPage: false });
    console.log(`  [SHOT] ${guestHomeShot}`);

    // 5b. Custom login path (/custom-admin-portal) after admin exists -> Admin-Only form with ZERO Register tab
    await page.goto(`${GUEST_BASE_URL}/custom-admin-portal`, { waitUntil: 'networkidle' });
    assert.equal(
      new URL(page.url()).pathname,
      '/custom-admin-portal',
      `Custom login URL must stay /custom-admin-portal, got ${page.url()}`,
    );
    await page.getByTestId('auth-form').waitFor({ state: 'visible', timeout: 10000 });
    await page.getByTestId('guest-return-link').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(250);

    const registerTabCount = await page.getByTestId('auth-tab-register').count();
    assert.equal(registerTabCount, 0, 'Admin-Only /login must render ZERO Register tab');
    const loginTabCount = await page.getByTestId('auth-tab-login').count();
    assert.equal(loginTabCount, 0, 'Admin-Only /login must hide segmented Login/Register tab switcher');

    const adminLoginShot = path.join(screenshotDir, 'admin_only_login_light.png');
    await page.screenshot({ path: adminLoginShot, fullPage: false });
    console.log(`  [SHOT] ${adminLoginShot}`);

    assert.equal(consoleErrors.length, 0, `Unexpected browser console errors (guest-byok): ${consoleErrors.join(' | ')}`);
    assert.equal(pageErrors.length, 0, `Unexpected browser page errors (guest-byok): ${pageErrors.join(' | ')}`);
    assert.equal(
      unexpectedHttpErrors.length,
      0,
      `Unexpected HTTP >=400 responses (guest-byok): ${unexpectedHttpErrors.join(' | ')}`,
    );
    console.log('  [PASS] Guest-byok Playwright E2E & 2 screenshots (0 console / page / 4xx errors)');
  } catch (err) {
    if (serverLogs.length > 0) {
      console.error('\n--- Isolated Guest-BYOK Server Logs ---\n' + serverLogs.slice(-30).join(''));
    }
    throw err;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    if (!child.killed) {
      child.kill('SIGKILL');
    }
    await fs.rm(guestAuthDataDir, { recursive: true, force: true }).catch(() => {});
    for (const uid of createdUserIds) {
      await fs
        .rm(path.join(process.cwd(), 'data', 'decks', 'users', uid), { recursive: true, force: true })
        .catch(() => {});
      await fs
        .rm(path.join(process.cwd(), 'data', 'templates', 'users', uid), { recursive: true, force: true })
        .catch(() => {});
    }
    for (const gid of createdGuestIds) {
      await fs
        .rm(path.join(process.cwd(), 'data', 'decks', 'guests', gid), { recursive: true, force: true })
        .catch(() => {});
      await fs
        .rm(path.join(process.cwd(), 'data', 'templates', 'guests', gid), { recursive: true, force: true })
        .catch(() => {});
    }
  }
}

async function main() {
  await runUnitChecks();
  await runLiveServerAndPlaywrightSuite();
  await runGuestByokLiveSuite();
  console.log('\nALL AUTH VERIFICATION CHECKS PASSED!');
}

main().catch((err) => {
  console.error('\nverify-auth FAILED:', err);
  process.exit(1);
});
