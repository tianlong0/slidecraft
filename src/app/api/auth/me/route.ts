import { NextRequest, NextResponse } from 'next/server';
import {
  AUTH_GUEST_COOKIE_NAME,
  getAccessMode,
  getAuthSecret,
  getRegistrationMode,
  isAuthEnabled,
  type AuthMeResponse,
} from '@/lib/auth/config';
import { canUseServerKeys, getSessionUser } from '@/lib/auth/guard';
import {
  clearSessionCookie,
  createGuestToken,
  setGuestCookie,
  verifyGuestToken,
} from '@/lib/auth/session';
import { hasAnyUsers } from '@/lib/auth/user-store';

export const runtime = 'nodejs';

/**
 * ALWAYS returns HTTP 200 (never 401/503) so browser 4xx monitors and unauth mode
 * stay completely silent and zero-regression.
 */
export async function GET(req: NextRequest) {
  const authEnabled = isAuthEnabled();
  const accessMode = getAccessMode();
  const registrationMode = getRegistrationMode();

  if (!authEnabled) {
    const payload: AuthMeResponse = {
      authEnabled: false,
      accessMode,
      authenticated: false,
      isGuest: false,
      user: null,
      registrationMode,
      hasUsers: false,
      allowServerKeys: true,
    };
    return NextResponse.json(payload, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const [{ user, hadCookie, misconfigured }, hasUsers] = await Promise.all([
    getSessionUser(req),
    hasAnyUsers().catch(() => false),
  ]);

  const authenticated = Boolean(user);
  const isGuest = !authenticated && !misconfigured && accessMode === 'guest-byok';

  const payload: AuthMeResponse = {
    authEnabled: true,
    accessMode,
    authenticated,
    isGuest,
    user,
    registrationMode,
    hasUsers,
    allowServerKeys: authenticated && user ? canUseServerKeys(user) : false,
    ...(misconfigured ? { misconfigured: true } : {}),
  };

  const res = NextResponse.json(payload, {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
  });

  if (hadCookie && !user && !misconfigured) {
    clearSessionCookie(res, req);
  }

  if (isGuest) {
    const secret = getAuthSecret();
    if (secret) {
      const existingGuest = req.cookies.get(AUTH_GUEST_COOKIE_NAME)?.value;
      if (!verifyGuestToken(existingGuest, secret)) {
        setGuestCookie(res, createGuestToken(secret), req);
      }
    }
  }

  return res;
}
