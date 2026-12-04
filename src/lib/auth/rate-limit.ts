import { NextResponse, type NextRequest } from 'next/server';

const MAX_BUCKETS = 5000;
const buckets = new Map<string, number[]>();

export interface RateLimitStatus {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

function pruneBucket(key: string, now: number, windowMs: number): number[] {
  const cutoff = now - windowMs;
  const existing = buckets.get(key);
  if (!existing || existing.length === 0) return [];
  const kept = existing.filter((ts) => ts > cutoff);
  if (kept.length === 0) {
    buckets.delete(key);
  } else {
    buckets.set(key, kept);
  }
  return kept;
}

function enforceMapCap(now: number): void {
  if (buckets.size < MAX_BUCKETS) return;
  // Evict oldest buckets first (Map preserves insertion order)
  const targetSize = Math.floor(MAX_BUCKETS * 0.8);
  for (const [k, stamps] of buckets) {
    if (buckets.size <= targetSize) break;
    const latest = stamps[stamps.length - 1] ?? 0;
    if (now - latest > 3600_000 || buckets.size > targetSize) {
      buckets.delete(k);
    }
  }
}

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): RateLimitStatus {
  const now = Date.now();
  const kept = pruneBucket(key, now, windowMs);
  if (kept.length >= limit) {
    const oldest = kept[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }
  return {
    allowed: true,
    remaining: Math.max(0, limit - kept.length),
    retryAfterSeconds: 0,
  };
}

export function recordRateLimitHit(
  key: string,
  limit: number,
  windowMs: number,
): RateLimitStatus {
  const now = Date.now();
  enforceMapCap(now);
  const kept = pruneBucket(key, now, windowMs);
  kept.push(now);
  buckets.delete(key);
  buckets.set(key, kept);
  if (kept.length >= limit) {
    const oldest = kept[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }
  return {
    allowed: true,
    remaining: Math.max(0, limit - kept.length),
    retryAfterSeconds: 0,
  };
}

export function consumeRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): RateLimitStatus {
  const status = checkRateLimit(key, limit, windowMs);
  if (!status.allowed) return status;
  return recordRateLimitHit(key, limit, windowMs);
}

export function resetRateLimitKey(key: string): void {
  buckets.delete(key);
}

export const GUEST_API_RATE_LIMIT = 90;
export const GUEST_API_WINDOW_MS = 15 * 60 * 1000;

/**
 * Lightweight sliding-window rate limiter for guest calls to expensive
 * AI / render / export endpoints (default 90 requests / 15 min per IP).
 * Never applied to `/api/auth/me`, `/api/health`, or `/api/decks` GET.
 */
export function checkGuestApiRateLimit(
  ip: string,
  limit: number = GUEST_API_RATE_LIMIT,
  windowMs: number = GUEST_API_WINDOW_MS,
): RateLimitStatus {
  const safeIp = (ip || 'unknown').trim().slice(0, 128) || 'unknown';
  const key = `guest:api:${safeIp}`;
  const current = checkRateLimit(key, limit, windowMs);
  if (!current.allowed) {
    return current;
  }
  recordRateLimitHit(key, limit, windowMs);
  return {
    allowed: true,
    remaining: Math.max(0, current.remaining - 1),
    retryAfterSeconds: 0,
  };
}

export function enforceGuestApiRateLimit(
  req: NextRequest,
  limit: number = GUEST_API_RATE_LIMIT,
  windowMs: number = GUEST_API_WINDOW_MS,
): NextResponse | null {
  const status = checkGuestApiRateLimit(getClientIp(req), limit, windowMs);
  if (!status.allowed) {
    return NextResponse.json(
      {
        error: '当前请求过于频繁，请稍后再试',
        code: 'RATE_LIMITED',
        retryAfterSeconds: status.retryAfterSeconds,
      },
      {
        status: 429,
        headers: { 'Retry-After': String(status.retryAfterSeconds) },
      },
    );
  }
  return null;
}

export function getClientIp(req: NextRequest): string {
  const cfIp = req.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp.slice(0, 128);
  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first.slice(0, 128);
  }
  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp.slice(0, 128);
  return 'unknown';
}

function getExpectedRequestHost(req: NextRequest): string {
  const forwardedHost = req.headers.get('x-forwarded-host');
  if (forwardedHost) {
    const primary = forwardedHost.split(',')[0]?.trim().toLowerCase();
    if (primary) return primary;
  }
  const host = req.headers.get('host')?.trim().toLowerCase();
  if (host) return host;
  return req.nextUrl.host.toLowerCase();
}

/**
 * Same-origin CSRF guard for state-changing `/api/auth/*` endpoints.
 * Rejects browser cross-site requests while allowing direct non-browser API calls
 * that omit Origin/Referer headers.
 */
export function assertSameOrigin(req: NextRequest): NextResponse | null {
  const fetchSite = (req.headers.get('sec-fetch-site') || '').trim().toLowerCase();
  if (fetchSite === 'cross-site') {
    return NextResponse.json(
      { error: '禁止跨站提交认证请求', code: 'CSRF_ORIGIN_MISMATCH' },
      { status: 403 },
    );
  }

  const expectedHost = getExpectedRequestHost(req);
  const origin = req.headers.get('origin')?.trim();
  if (origin) {
    if (origin === 'null') {
      return NextResponse.json(
        { error: '请求来源无效，已拒绝提交', code: 'CSRF_ORIGIN_MISMATCH' },
        { status: 403 },
      );
    }
    try {
      const originUrl = new URL(origin);
      if (originUrl.host.toLowerCase() !== expectedHost) {
        return NextResponse.json(
          { error: '请求来源与当前站点不匹配', code: 'CSRF_ORIGIN_MISMATCH' },
          { status: 403 },
        );
      }
      const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
      if (forwardedProto && originUrl.protocol !== `${forwardedProto}:`) {
        return NextResponse.json(
          { error: '请求协议与当前站点不匹配', code: 'CSRF_ORIGIN_MISMATCH' },
          { status: 403 },
        );
      }
    } catch {
      return NextResponse.json(
        { error: '请求来源格式无效', code: 'CSRF_ORIGIN_MISMATCH' },
        { status: 403 },
      );
    }
    return null;
  }

  const referer = req.headers.get('referer')?.trim();
  if (referer) {
    try {
      const refUrl = new URL(referer);
      if (refUrl.host.toLowerCase() !== expectedHost) {
        return NextResponse.json(
          { error: '请求来源与当前站点不匹配', code: 'CSRF_ORIGIN_MISMATCH' },
          { status: 403 },
        );
      }
    } catch {
      return NextResponse.json(
        { error: '请求来源格式无效', code: 'CSRF_ORIGIN_MISMATCH' },
        { status: 403 },
      );
    }
  }

  return null;
}
