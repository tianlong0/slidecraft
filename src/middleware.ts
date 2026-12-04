import { NextResponse, type NextRequest } from 'next/server';
import {
  AUTH_COOKIE_NAME,
  AUTH_GUEST_COOKIE_MAX_AGE_SECONDS,
  AUTH_GUEST_COOKIE_NAME,
  DEFAULT_AUTH_LOGIN_PATH,
  getAccessMode,
  getAuthSecret,
  getLoginPath,
  isAuthEnabled,
  safeNextPath,
  shouldUseSecureCookieFromRequest,
} from '@/lib/auth/config';
import {
  createGuestTokenEdge,
  verifyGuestTokenEdge,
  verifySessionTokenEdge,
} from '@/lib/auth/session-edge';

const STATIC_EXT_RE = /\.(?:svg|png|jpg|jpeg|gif|webp|ico|woff|woff2|ttf|otf|css|js|map)$/i;
const HIDDEN_LOGIN_404_PATH = '/_not-found';
const INTERNAL_LOGIN_REWRITE_HEADER = 'x-sc-internal-login-rewrite';
const INTERNAL_LOGIN_REWRITE_NONCE = (() => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
})();

function isPublicBypassPath(pathname: string): boolean {
  if (pathname.startsWith('/_next/')) return true;
  if (
    pathname === '/favicon.ico' ||
    pathname === '/robots.txt' ||
    pathname === '/sitemap.xml' ||
    pathname === '/manifest.json' ||
    pathname === '/manifest.webmanifest'
  ) {
    return true;
  }
  if (pathname === '/api/health' || pathname.startsWith('/api/health/')) return true;
  if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) return true;
  if (!pathname.startsWith('/api/') && STATIC_EXT_RE.test(pathname)) return true;
  return false;
}

/**
 * Resolves the external public origin when running behind reverse proxies
 * (Cloudflare / Nginx / Caddy) so `Location` redirects never emit `localhost:3000`.
 */
function resolvePublicOrigin(req: NextRequest): string {
  const forwardedProto = req.headers
    .get('x-forwarded-proto')
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  const forwardedHost = req.headers
    .get('x-forwarded-host')
    ?.split(',')[0]
    ?.trim();
  const rawHost = forwardedHost || req.headers.get('host')?.trim() || '';

  if (rawHost && !/[\s/\\@]/.test(rawHost)) {
    const proto =
      forwardedProto === 'https' || forwardedProto === 'http'
        ? forwardedProto
        : req.nextUrl.protocol.replace(/:$/, '') || 'http';
    try {
      return new URL(`${proto}://${rawHost}`).origin;
    } catch {
      // fall back to req.nextUrl.origin
    }
  }
  return req.nextUrl.origin;
}

export async function middleware(req: NextRequest) {
  if (!isAuthEnabled()) {
    return NextResponse.next();
  }

  const { pathname } = req.nextUrl;
  if (pathname === HIDDEN_LOGIN_404_PATH || isPublicBypassPath(pathname)) {
    return NextResponse.next();
  }

  const loginPath = getLoginPath();
  const hasCustomLoginPath = loginPath !== DEFAULT_AUTH_LOGIN_PATH;

  const buildInternalRewriteUrl = (targetPathname: string, keepSearch: boolean): URL => {
    const rewriteUrl = req.nextUrl.clone();
    // Behind HTTPS reverse proxies (Caddy/Nginx/Cloudflare), Next.js may populate
    // `req.nextUrl` with `https://localhost:3000`, which causes NextResponse.rewrite
    // to proxy over TLS to the plain-HTTP loopback server (EPROTO 500).
    if (
      rewriteUrl.protocol === 'https:' &&
      (rewriteUrl.hostname === 'localhost' || rewriteUrl.hostname === '127.0.0.1')
    ) {
      rewriteUrl.protocol = 'http:';
    }
    rewriteUrl.pathname = targetPathname;
    if (!keepSearch) {
      rewriteUrl.search = '';
    }
    return rewriteUrl;
  };

  // Allow the internal rewrite from custom AUTH_LOGIN_PATH -> /login to render /login
  // while keeping direct external hits to /login hidden behind HTTP 404.
  if (
    hasCustomLoginPath &&
    (pathname === DEFAULT_AUTH_LOGIN_PATH || pathname.startsWith(`${DEFAULT_AUTH_LOGIN_PATH}/`))
  ) {
    if (
      pathname === DEFAULT_AUTH_LOGIN_PATH &&
      req.headers.get(INTERNAL_LOGIN_REWRITE_HEADER) === INTERNAL_LOGIN_REWRITE_NONCE
    ) {
      const cleanHeaders = new Headers(req.headers);
      cleanHeaders.delete(INTERNAL_LOGIN_REWRITE_HEADER);
      return NextResponse.next({ request: { headers: cleanHeaders } });
    }
    return NextResponse.rewrite(buildInternalRewriteUrl(HIDDEN_LOGIN_404_PATH, false), {
      status: 404,
    });
  }

  const serveLoginRoute = () => {
    if (!hasCustomLoginPath) {
      return NextResponse.next();
    }
    const rewriteHeaders = new Headers(req.headers);
    rewriteHeaders.set(INTERNAL_LOGIN_REWRITE_HEADER, INTERNAL_LOGIN_REWRITE_NONCE);
    return NextResponse.rewrite(buildInternalRewriteUrl(DEFAULT_AUTH_LOGIN_PATH, true), {
      request: { headers: rewriteHeaders },
    });
  };

  const secret = getAuthSecret();
  if (!secret) {
    if (pathname === loginPath) {
      return serveLoginRoute();
    }
    return NextResponse.json(
      {
        error: '服务端认证密钥未正确配置（AUTH_SECRET 至少 32 位）',
        code: 'AUTH_MISCONFIGURED',
      },
      { status: 503 },
    );
  }

  const token = req.cookies.get(AUTH_COOKIE_NAME)?.value;
  const payload = await verifySessionTokenEdge(token, secret);

  if (pathname === loginPath) {
    if (payload && req.nextUrl.searchParams.get('reauth') !== '1') {
      const nextTarget = safeNextPath(req.nextUrl.searchParams.get('next'));
      const redirectUrl = new URL(nextTarget, resolvePublicOrigin(req));
      return NextResponse.redirect(redirectUrl);
    }
    return serveLoginRoute();
  }

  if (payload) {
    return NextResponse.next();
  }

  if (getAccessMode() === 'guest-byok') {
    const existingGuestToken = req.cookies.get(AUTH_GUEST_COOKIE_NAME)?.value;
    const verifiedGuestId = await verifyGuestTokenEdge(existingGuestToken, secret);
    if (verifiedGuestId) {
      return NextResponse.next();
    }

    const signedGuestToken = await createGuestTokenEdge(secret);
    const requestHeaders = new Headers(req.headers);
    const existingCookieHeader = req.headers.get('cookie') || '';
    const cookiePairs = existingCookieHeader
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part && !part.startsWith(`${AUTH_GUEST_COOKIE_NAME}=`));
    cookiePairs.push(`${AUTH_GUEST_COOKIE_NAME}=${signedGuestToken}`);
    requestHeaders.set('cookie', cookiePairs.join('; '));

    const res = NextResponse.next({
      request: { headers: requestHeaders },
    });
    res.cookies.set(AUTH_GUEST_COOKIE_NAME, signedGuestToken, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: shouldUseSecureCookieFromRequest(req),
      maxAge: AUTH_GUEST_COOKIE_MAX_AGE_SECONDS,
    });
    return res;
  }

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return NextResponse.json(
      { error: '请先登录', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }

  const requestedPath = `${pathname}${req.nextUrl.search}`;
  const safeNext = safeNextPath(requestedPath);
  const loginRedirect =
    safeNext && safeNext !== '/'
      ? `${loginPath}?next=${encodeURIComponent(safeNext)}`
      : loginPath;
  return NextResponse.redirect(new URL(loginRedirect, resolvePublicOrigin(req)));
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
