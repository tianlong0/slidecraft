import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import {
  AUTH_COOKIE_NAME,
  AUTH_GUEST_COOKIE_NAME,
  getAccessMode,
  getAllowServerKeysMode,
  getAuthSecret,
  getLoginPath,
  isAuthEnabled,
  type PublicUser,
} from './config';
import { clearSessionCookie, verifyGuestToken, verifySessionToken } from './session';
import { findUserById, toPublicUser } from './user-store';

export interface SessionLookupResult {
  user: PublicUser | null;
  hadCookie: boolean;
  misconfigured: boolean;
}

export type AuthGuardResult =
  | {
      ok: true;
      user: PublicUser | null;
      authEnabled: boolean;
      isGuest: boolean;
      ownerId: string | undefined;
      allowServerKeys: boolean;
    }
  | { ok: false; response: NextResponse };

export const AUTH_MISCONFIGURED_ERROR = '服务端认证密钥未正确配置（AUTH_SECRET 至少 32 位）';

export function buildMisconfiguredResponse(): NextResponse {
  return NextResponse.json(
    { error: AUTH_MISCONFIGURED_ERROR, code: 'AUTH_MISCONFIGURED' },
    { status: 503 },
  );
}

/**
 * Resolves the authenticated user from the request cookie by verifying:
 * 1. HMAC-SHA256 signature & expiration
 * 2. Live user record in `users.json` (`!disabled` and matching `tokenVersion`)
 */
export async function getSessionUser(req: NextRequest): Promise<SessionLookupResult> {
  if (!isAuthEnabled()) {
    return { user: null, hadCookie: false, misconfigured: false };
  }
  const secret = getAuthSecret();
  const token = req.cookies.get(AUTH_COOKIE_NAME)?.value;
  const hadCookie = Boolean(token);
  if (!secret) {
    return { user: null, hadCookie, misconfigured: true };
  }
  if (!token) {
    return { user: null, hadCookie: false, misconfigured: false };
  }

  const payload = verifySessionToken(token, secret);
  if (!payload) {
    return { user: null, hadCookie: true, misconfigured: false };
  }

  const stored = await findUserById(payload.sub);
  if (!stored || stored.disabled || stored.tokenVersion !== payload.v) {
    return { user: null, hadCookie: true, misconfigured: false };
  }

  return { user: toPublicUser(stored), hadCookie: true, misconfigured: false };
}

export async function requireAuth(req: NextRequest): Promise<AuthGuardResult> {
  if (!isAuthEnabled()) {
    return {
      ok: true,
      user: null,
      authEnabled: false,
      isGuest: false,
      ownerId: undefined,
      allowServerKeys: true,
    };
  }

  const { user, hadCookie, misconfigured } = await getSessionUser(req);
  if (misconfigured) {
    return { ok: false, response: buildMisconfiguredResponse() };
  }
  if (user) {
    return {
      ok: true,
      user,
      authEnabled: true,
      isGuest: false,
      ownerId: user.id,
      allowServerKeys: canUseServerKeys(user),
    };
  }

  if (getAccessMode() === 'guest-byok') {
    const secret = getAuthSecret();
    if (!secret) {
      return { ok: false, response: buildMisconfiguredResponse() };
    }
    const guestToken = req.cookies.get(AUTH_GUEST_COOKIE_NAME)?.value;
    const verifiedGuestId = verifyGuestToken(guestToken, secret);
    const ownerId = verifiedGuestId || `guest_ephemeral_${randomBytes(8).toString('hex')}`;
    return {
      ok: true,
      user: null,
      authEnabled: true,
      isGuest: true,
      ownerId,
      allowServerKeys: false,
    };
  }

  const res = NextResponse.json(
    { error: '请先登录', code: 'AUTH_REQUIRED', loginPath: getLoginPath() },
    { status: 401 },
  );
  if (hadCookie) {
    clearSessionCookie(res, req);
  }
  return { ok: false, response: res };
}

export async function requireAdmin(req: NextRequest): Promise<AuthGuardResult> {
  if (!isAuthEnabled()) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: '当前未启用账号认证系统', code: 'AUTH_DISABLED' },
        { status: 403 },
      ),
    };
  }

  const { user, hadCookie, misconfigured } = await getSessionUser(req);
  if (misconfigured) {
    return { ok: false, response: buildMisconfiguredResponse() };
  }
  if (!user) {
    const res = NextResponse.json(
      { error: '请先登录', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
    if (hadCookie) {
      clearSessionCookie(res, req);
    }
    return { ok: false, response: res };
  }
  if (user.role !== 'admin') {
    return {
      ok: false,
      response: NextResponse.json(
        { error: '仅管理员可执行此操作', code: 'ADMIN_REQUIRED' },
        { status: 403 },
      ),
    };
  }
  return {
    ok: true,
    user,
    authEnabled: true,
    isGuest: false,
    ownerId: user.id,
    allowServerKeys: canUseServerKeys(user),
  };
}

/**
 * Determines whether the caller is allowed to fall back to server `.env` AI keys.
 * Honors `AUTH_ALLOW_SERVER_KEYS` (`admin` default | `all` | `none`).
 */
export function canUseServerKeys(user: Pick<PublicUser, 'role'> | null | undefined): boolean {
  if (!isAuthEnabled()) return true;
  const mode = getAllowServerKeysMode();
  if (mode === 'admin') return user?.role === 'admin';
  if (mode === 'all') return Boolean(user);
  return false;
}
