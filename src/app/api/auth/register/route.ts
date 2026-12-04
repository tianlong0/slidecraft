import { NextRequest, NextResponse } from 'next/server';
import {
  getAuthSecret,
  getInviteCodes,
  getRegistrationMode,
  isAuthEnabled,
} from '@/lib/auth/config';
import { buildMisconfiguredResponse, canUseServerKeys } from '@/lib/auth/guard';
import {
  assertSameOrigin,
  consumeRateLimit,
  getClientIp,
} from '@/lib/auth/rate-limit';
import { createSessionToken, setSessionCookie } from '@/lib/auth/session';
import {
  registerUserAtomic,
  toPublicUser,
  UserStoreError,
} from '@/lib/auth/user-store';

export const runtime = 'nodejs';

const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_IP_LIMIT = 10;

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

  const ip = getClientIp(req);
  const limitStatus = consumeRateLimit(
    `register:ip:${ip}`,
    REGISTER_IP_LIMIT,
    REGISTER_WINDOW_MS,
  );
  if (!limitStatus.allowed) {
    return NextResponse.json(
      {
        error: '注册请求过于频繁，请稍后再试',
        code: 'RATE_LIMITED',
        retryAfterSeconds: limitStatus.retryAfterSeconds,
      },
      {
        status: 429,
        headers: { 'Retry-After': String(limitStatus.retryAfterSeconds) },
      },
    );
  }

  let body: {
    username?: unknown;
    displayName?: unknown;
    password?: unknown;
    inviteCode?: unknown;
  };
  try {
    body = (await req.json()) as {
      username?: unknown;
      displayName?: unknown;
      password?: unknown;
      inviteCode?: unknown;
    };
  } catch {
    return NextResponse.json(
      { error: '请求体格式无效', code: 'INVALID_BODY' },
      { status: 400 },
    );
  }

  const username = typeof body.username === 'string' ? body.username : '';
  const displayName = typeof body.displayName === 'string' ? body.displayName : undefined;
  const password = typeof body.password === 'string' ? body.password : '';
  const inviteCode = typeof body.inviteCode === 'string' ? body.inviteCode : undefined;

  try {
    const { user, isFirstAdmin } = await registerUserAtomic({
      username,
      displayName,
      password,
      inviteCode,
      registrationMode: getRegistrationMode(),
      inviteCodes: getInviteCodes(),
    });

    const token = createSessionToken(
      {
        sub: user.id,
        u: user.username,
        r: user.role,
        v: user.tokenVersion,
      },
      secret,
    );
    const publicUser = toPublicUser(user);

    const res = NextResponse.json(
      {
        ok: true,
        user: publicUser,
        isFirstAdmin,
        allowServerKeys: canUseServerKeys(publicUser),
      },
      { status: 201 },
    );
    setSessionCookie(res, token, req);
    return res;
  } catch (err) {
    if (err instanceof UserStoreError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    const message = err instanceof Error ? err.message : '注册失败';
    return NextResponse.json({ error: message, code: 'REGISTER_FAILED' }, { status: 500 });
  }
}
