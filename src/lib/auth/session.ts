import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextRequest, NextResponse } from 'next/server';
import {
  AUTH_COOKIE_NAME,
  AUTH_GUEST_COOKIE_MAX_AGE_SECONDS,
  AUTH_GUEST_COOKIE_NAME,
  getSessionTtlSeconds,
  shouldUseSecureCookieFromRequest,
  type UserRole,
} from './config';
import {
  GUEST_ID_RE,
  validateSessionPayloadShape,
  type SessionPayload,
} from './session-edge';

export type { SessionPayload };

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export interface CreateSessionInput {
  sub: string;
  u: string;
  r: UserRole;
  v: number;
}

export function createSessionToken(
  input: CreateSessionInput,
  secret: string,
  ttlSeconds?: number,
): string {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + Math.max(60, Math.round(ttlSeconds ?? getSessionTtlSeconds()));
  const payload: SessionPayload = {
    sub: input.sub,
    u: input.u,
    r: input.r,
    v: input.v,
    iat,
    exp,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

export function verifySessionToken(
  token: string | undefined | null,
  secret: string,
): SessionPayload | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  try {
    const providedSig = Buffer.from(sigB64, 'base64url');
    const expectedSig = createHmac('sha256', secret).update(payloadB64).digest();
    if (providedSig.length !== expectedSig.length) return null;
    if (!timingSafeEqual(providedSig, expectedSig)) return null;

    const jsonStr = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(jsonStr);
    return validateSessionPayloadShape(parsed);
  } catch {
    return null;
  }
}

export function createGuestToken(secret: string): string {
  const guestId = `guest_${randomBytes(12).toString('hex')}`;
  const sigB64 = createHmac('sha256', secret).update(guestId).digest('base64url');
  return `${guestId}.${sigB64}`;
}

export function verifyGuestToken(
  token: string | undefined | null,
  secret: string,
): string | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [guestId, sigB64] = parts;
  if (!guestId || !sigB64 || !GUEST_ID_RE.test(guestId) || !B64URL_RE.test(sigB64)) {
    return null;
  }

  try {
    const providedSig = Buffer.from(sigB64, 'base64url');
    const expectedSig = createHmac('sha256', secret).update(guestId).digest();
    if (providedSig.length !== expectedSig.length) return null;
    if (providedSig.toString('base64url') !== sigB64) return null;
    if (!timingSafeEqual(providedSig, expectedSig)) return null;
    return guestId;
  } catch {
    return null;
  }
}

export function shouldUseSecureCookie(req?: NextRequest | Request): boolean {
  return shouldUseSecureCookieFromRequest(req);
}

export function setSessionCookie(
  res: NextResponse,
  token: string,
  req?: NextRequest | Request,
  maxAgeSeconds?: number,
): void {
  res.cookies.set(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: shouldUseSecureCookie(req),
    maxAge: maxAgeSeconds ?? getSessionTtlSeconds(),
  });
}

export function setGuestCookie(
  res: NextResponse,
  token: string,
  req?: NextRequest | Request,
  maxAgeSeconds: number = AUTH_GUEST_COOKIE_MAX_AGE_SECONDS,
): void {
  res.cookies.set(AUTH_GUEST_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: shouldUseSecureCookie(req),
    maxAge: maxAgeSeconds,
  });
}

export function clearSessionCookie(res: NextResponse, req?: NextRequest | Request): void {
  res.cookies.set(AUTH_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: shouldUseSecureCookie(req),
    maxAge: 0,
    expires: new Date(0),
  });
}
