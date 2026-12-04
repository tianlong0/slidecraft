// Edge-safe authentication configuration & validation helpers.
// IMPORTANT: Keep this module free of Node.js built-ins (node:fs, node:crypto, node:path)
// so it can be imported directly by Next.js Edge Middleware (`src/middleware.ts`).

export type UserRole = 'admin' | 'user';
export type AuthAccessMode = 'required' | 'guest-byok';
export type RegistrationMode = 'invite' | 'open' | 'closed';
export type CookieSecureMode = 'true' | 'false' | 'auto';
export type AllowServerKeysMode = 'admin' | 'all' | 'none';

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
}

export interface AuthMeResponse {
  authEnabled: boolean;
  accessMode: AuthAccessMode;
  authenticated: boolean;
  isGuest: boolean;
  user: PublicUser | null;
  registrationMode: RegistrationMode;
  hasUsers: boolean;
  allowServerKeys: boolean;
  misconfigured?: boolean;
}

export const AUTH_COOKIE_NAME = 'sc_session';
export const AUTH_GUEST_COOKIE_NAME = 'sc_guest';
export const AUTH_GUEST_COOKIE_MAX_AGE_SECONDS = 7 * 86400;
export const AUTH_SECRET_MIN_LENGTH = 32;
export const AUTH_MIN_PASSWORD_LENGTH = 8;
export const AUTH_MAX_PASSWORD_LENGTH = 128;
export const DEFAULT_AUTH_LOGIN_PATH = '/login';

const USERNAME_RE = /^[a-z0-9][a-z0-9._@+-]{2,63}$/;
const LOGIN_PATH_RE = /^\/[a-zA-Z0-9][a-zA-Z0-9/_-]{0,63}$/;

function parseBooleanEnv(raw?: string): boolean | null {
  const v = (raw || '').trim().toLowerCase();
  if (!v) return null;
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  return null;
}

/**
 * Explicit opt-in authentication switch.
 * NEVER auto-enables from `NODE_ENV=production` so local `next start` suites stay unaffected.
 */
export function isAuthEnabled(): boolean {
  const explicit = parseBooleanEnv(process.env.AUTH_ENABLED);
  if (explicit !== null) return explicit;
  const legacy = parseBooleanEnv(process.env.SLIDECRAFT_AUTH_REQUIRED);
  if (legacy !== null) return legacy;
  return false;
}

/**
 * Returns the configured HMAC secret if it meets the >=32-char requirement,
 * otherwise `null` (callers MUST fail closed with 503 AUTH_MISCONFIGURED when auth is enabled).
 */
export function getAuthSecret(): string | null {
  const secret = (process.env.AUTH_SECRET || '').trim();
  if (secret.length < AUTH_SECRET_MIN_LENGTH) {
    return null;
  }
  return secret;
}

export function getSessionTtlSeconds(): number {
  const raw = Number(process.env.AUTH_SESSION_TTL_DAYS);
  const days = Number.isFinite(raw) && raw >= 1 && raw <= 30 ? raw : 7;
  return Math.round(days * 86400);
}

export function getCookieSecureMode(): CookieSecureMode {
  const raw = (process.env.AUTH_COOKIE_SECURE || '').trim().toLowerCase();
  if (raw === 'true' || raw === '1') return 'true';
  if (raw === 'false' || raw === '0') return 'false';
  return 'auto';
}

export function getAccessMode(): AuthAccessMode {
  const raw = (process.env.AUTH_ACCESS_MODE || '').trim().toLowerCase();
  if (raw === 'guest-byok' || raw === 'guest') return 'guest-byok';
  return 'required';
}

export function getGuestTtlHours(): number {
  const raw = Number(process.env.AUTH_GUEST_TTL_HOURS);
  return Number.isFinite(raw) && raw >= 1 && raw <= 720 ? raw : 48;
}

export function shouldUseSecureCookieFromRequest(req?: {
  headers: { get(name: string): string | null };
  url?: string;
}): boolean {
  const mode = getCookieSecureMode();
  if (mode === 'true') return true;
  if (mode === 'false') return false;
  if (!req) return false;

  const forwardedProto = req.headers.get('x-forwarded-proto');
  if (forwardedProto) {
    const primary = forwardedProto.split(',')[0]?.trim().toLowerCase();
    if (primary === 'https') return true;
    if (primary === 'http') return false;
  }
  if (req.url) {
    try {
      return new URL(req.url).protocol === 'https:';
    } catch {
      return false;
    }
  }
  return false;
}

export function getRegistrationMode(): RegistrationMode {
  const raw = (process.env.AUTH_REGISTRATION_MODE || '').trim().toLowerCase();
  if (raw === 'open') return 'open';
  if (raw === 'closed') return 'closed';
  return 'invite';
}

export function getInviteCodes(): string[] {
  const raw = process.env.AUTH_INVITE_CODES || '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function getAllowServerKeysMode(): AllowServerKeysMode {
  const raw = (process.env.AUTH_ALLOW_SERVER_KEYS || '').trim().toLowerCase();
  if (raw === 'all') return 'all';
  if (raw === 'none') return 'none';
  return 'admin';
}

export function getAuthDataDir(): string {
  const custom = (process.env.AUTH_DATA_DIR || '').trim();
  return custom || 'data/auth';
}

/**
 * Configurable login page path (default `/login`).
 * Setting e.g. `AUTH_LOGIN_PATH=/admin-portal` serves the login UI at that path
 * and hides `/login` behind HTTP 404.
 */
export function getLoginPath(): string {
  const raw = (process.env.AUTH_LOGIN_PATH || '').trim();
  if (!raw) return DEFAULT_AUTH_LOGIN_PATH;
  const prefixed = raw.startsWith('/') ? raw : `/${raw}`;
  const normalized = prefixed.replace(/\/+$/, '');
  if (!normalized || normalized === '/' || normalized.includes('//')) {
    return DEFAULT_AUTH_LOGIN_PATH;
  }
  if (!LOGIN_PATH_RE.test(normalized)) {
    return DEFAULT_AUTH_LOGIN_PATH;
  }
  const lower = normalized.toLowerCase();
  if (
    lower === '/api' ||
    lower.startsWith('/api/') ||
    lower === '/_next' ||
    lower.startsWith('/_next/') ||
    lower === '/favicon.ico'
  ) {
    return DEFAULT_AUTH_LOGIN_PATH;
  }
  return normalized;
}

export function normalizeUsername(raw: string): string {
  return (raw || '').trim().toLowerCase();
}

export function isValidUsername(raw: string): boolean {
  return USERNAME_RE.test(normalizeUsername(raw));
}

export function validatePasswordStrength(password: string): string | null {
  if (typeof password !== 'string' || password.length < AUTH_MIN_PASSWORD_LENGTH) {
    return `密码长度至少需要 ${AUTH_MIN_PASSWORD_LENGTH} 位`;
  }
  if (password.length > AUTH_MAX_PASSWORD_LENGTH) {
    return `密码长度不能超过 ${AUTH_MAX_PASSWORD_LENGTH} 位`;
  }
  return null;
}

/**
 * Open-redirect guard for `?next=` parameters.
 * Only permits same-origin relative paths starting with a single `/` and excludes login routes.
 */
export function safeNextPath(raw?: string | null): string {
  if (!raw) return '/';
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('/')) return '/';
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return '/';
  if (/[\r\n\t\0\\]/.test(trimmed)) return '/';
  try {
    const parsed = new URL(trimmed, 'http://localhost');
    if (parsed.origin !== 'http://localhost') return '/';
    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return '/';
    const configuredLoginPath = getLoginPath();
    if (
      parsed.pathname === DEFAULT_AUTH_LOGIN_PATH ||
      parsed.pathname.startsWith(`${DEFAULT_AUTH_LOGIN_PATH}/`) ||
      parsed.pathname === configuredLoginPath ||
      parsed.pathname.startsWith(`${configuredLoginPath}/`)
    ) {
      return '/';
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}
