import { NextRequest, NextResponse } from 'next/server';
import {
  getAuthSecret,
  isAuthEnabled,
  normalizeUsername,
} from '@/lib/auth/config';
import { buildMisconfiguredResponse, canUseServerKeys } from '@/lib/auth/guard';
import { verifyPasswordConstantTime } from '@/lib/auth/password';
import {
  assertSameOrigin,
  checkRateLimit,
  getClientIp,
  recordRateLimitHit,
  resetRateLimitKey,
} from '@/lib/auth/rate-limit';
import { createSessionToken, setSessionCookie } from '@/lib/auth/session';
import {
  findUserByUsername,
  toPublicUser,
  touchUserLastLogin,
} from '@/lib/auth/user-store';

export const runtime = 'nodejs';

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_IP_FAIL_LIMIT = 10;
const LOGIN_USER_FAIL_LIMIT = 5;

export async function POST(req: NextRequest) {
  if (!isAuthEnabled()) {
    return NextResponse.json(
      { error: '当前未启用账号认证系统', code: 'AUTH_DISABLED' },
      { status: 403 },
    );
  }

  const secret = getAuthSecret();
  if (!secret) {
    return buildMisconfiguredResponse();
  }

  const originErr = assertSameOrigin(req);
  if (originErr) return originErr;

  let body: { username?: unknown; password?: unknown };
  try {
    body = (await req.json()) as { username?: unknown; password?: unknown };
  } catch {
    return NextResponse.json(
      { error: '请求体格式无效', code: 'INVALID_BODY' },
      { status: 400 },
    );
  }

  const rawUsername = typeof body.username === 'string' ? body.username : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const normalizedUsername = normalizeUsername(rawUsername);

  if (!normalizedUsername || !password) {
    return NextResponse.json(
      { error: '请输入账号和密码', code: 'MISSING_CREDENTIALS' },
      { status: 400 },
    );
  }

  const ip = getClientIp(req);
  const ipKey = `login:ip:${ip}`;
  const userKey = `login:user:${normalizedUsername}`;

  const ipLimit = checkRateLimit(ipKey, LOGIN_IP_FAIL_LIMIT, LOGIN_WINDOW_MS);
  const userLimit = checkRateLimit(userKey, LOGIN_USER_FAIL_LIMIT, LOGIN_WINDOW_MS);
  if (!ipLimit.allowed || !userLimit.allowed) {
    const retryAfterSeconds = Math.max(ipLimit.retryAfterSeconds, userLimit.retryAfterSeconds);
    return NextResponse.json(
      {
        error: `登录失败次数过多，请在 ${Math.ceil(retryAfterSeconds / 60)} 分钟后重试`,
        code: 'RATE_LIMITED',
        retryAfterSeconds,
      },
      {
        status: 429,
        headers: { 'Retry-After': String(retryAfterSeconds) },
      },
    );
  }

  const user = await findUserByUsername(normalizedUsername);
  const passwordOk = verifyPasswordConstantTime(password, user?.passwordHash);

  if (!user || !passwordOk) {
    recordRateLimitHit(ipKey, LOGIN_IP_FAIL_LIMIT, LOGIN_WINDOW_MS);
    recordRateLimitHit(userKey, LOGIN_USER_FAIL_LIMIT, LOGIN_WINDOW_MS);
    return NextResponse.json(
      { error: '账号或密码错误', code: 'INVALID_CREDENTIALS' },
      { status: 401 },
    );
  }

  if (user.disabled) {
    recordRateLimitHit(ipKey, LOGIN_IP_FAIL_LIMIT, LOGIN_WINDOW_MS);
    return NextResponse.json(
      { error: '该账号已被停用，请联系管理员', code: 'ACCOUNT_DISABLED' },
      { status: 403 },
    );
  }

  resetRateLimitKey(userKey);
  await touchUserLastLogin(user.id);

  const token = createSessionToken(
    {
      sub: user.id,
      u: user.username,
      r: user.role,
      v: user.tokenVersion,
    },
    secret,
  );
  const publicUser = toPublicUser({ ...user, lastLoginAt: new Date().toISOString() });

  const res = NextResponse.json(
    {
      ok: true,
      user: publicUser,
      allowServerKeys: canUseServerKeys(publicUser),
    },
    { status: 200 },
  );
  setSessionCookie(res, token, req);
  return res;
}
