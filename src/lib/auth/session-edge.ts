// Edge-safe HMAC-SHA256 session token verification using Web Crypto (`crypto.subtle`).
// Wire format matches Node `src/lib/auth/session.ts`: `<b64url(payloadJson)>.<b64url(hmacSha256)>`.

import type { UserRole } from './config';

export interface SessionPayload {
  sub: string;
  u: string;
  r: UserRole;
  v: number;
  iat: number;
  exp: number;
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/;
export const GUEST_ID_RE = /^guest_[a-f0-9]{16,64}$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> | null {
  if (!input || !B64URL_RE.test(input)) return null;
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const buf = new ArrayBuffer(bin.length);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function validateSessionPayloadShape(raw: unknown, nowSec?: number): SessionPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sub !== 'string' || !obj.sub.trim()) return null;
  if (typeof obj.u !== 'string' || !obj.u.trim()) return null;
  if (obj.r !== 'admin' && obj.r !== 'user') return null;
  if (typeof obj.v !== 'number' || !Number.isInteger(obj.v) || obj.v < 0) return null;
  if (typeof obj.iat !== 'number' || !Number.isFinite(obj.iat)) return null;
  if (typeof obj.exp !== 'number' || !Number.isFinite(obj.exp)) return null;

  const now = nowSec ?? Math.floor(Date.now() / 1000);
  if (obj.exp <= now) return null;
  if (obj.iat > now + 300) return null;

  return {
    sub: obj.sub,
    u: obj.u,
    r: obj.r,
    v: obj.v,
    iat: obj.iat,
    exp: obj.exp,
  };
}

export async function verifySessionTokenEdge(
  token: string | undefined | null,
  secret: string,
): Promise<SessionPayload | null> {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const sigBytes = base64UrlToBytes(sigB64);
  if (!sigBytes || sigBytes.length !== 32) return null;

  try {
    const keyData = textEncoder.encode(secret);
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyData,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const valid = await crypto.subtle.verify(
      'HMAC',
      cryptoKey,
      sigBytes,
      textEncoder.encode(payloadB64),
    );
    if (!valid) return null;

    const payloadBytes = base64UrlToBytes(payloadB64);
    if (!payloadBytes) return null;
    const parsed: unknown = JSON.parse(textDecoder.decode(payloadBytes));
    return validateSessionPayloadShape(parsed);
  } catch {
    return null;
  }
}

/**
 * Generates an HMAC-SHA256 signed guest token (`guest_<24 hex>.<b64url(sig)>`)
 * using Edge-compatible Web Crypto. Wire format matches Node `createGuestToken`.
 */
export async function createGuestTokenEdge(secret: string): Promise<string> {
  const rand = new Uint8Array(12);
  crypto.getRandomValues(rand);
  let hex = '';
  for (let i = 0; i < rand.length; i++) {
    hex += rand[i].toString(16).padStart(2, '0');
  }
  const guestId = `guest_${hex}`;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await crypto.subtle.sign('HMAC', cryptoKey, textEncoder.encode(guestId));
  const sigB64 = bytesToBase64Url(new Uint8Array(sigBuf));
  return `${guestId}.${sigB64}`;
}

/**
 * Verifies an HMAC-SHA256 signed guest token in Edge middleware and returns the
 * validated `guest_<hex>` identifier, or `null` if invalid/tampered.
 */
export async function verifyGuestTokenEdge(
  token: string | undefined | null,
  secret: string,
): Promise<string | null> {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [guestId, sigB64] = parts;
  if (!guestId || !sigB64 || !GUEST_ID_RE.test(guestId)) return null;

  const sigBytes = base64UrlToBytes(sigB64);
  if (!sigBytes || sigBytes.length !== 32) return null;

  try {
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      textEncoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const valid = await crypto.subtle.verify(
      'HMAC',
      cryptoKey,
      sigBytes,
      textEncoder.encode(guestId),
    );
    return valid ? guestId : null;
  } catch {
    return null;
  }
}
