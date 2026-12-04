import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getAuthDataDir,
  isValidUsername,
  normalizeUsername,
  validatePasswordStrength,
  type PublicUser,
  type RegistrationMode,
  type UserRole,
} from './config';
import { hashPassword, timingSafeStringEqual, verifyPassword } from './password';

export interface StoredUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  passwordHash: string;
  tokenVersion: number;
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
}

interface UserStoreFile {
  version: 1;
  users: StoredUser[];
}

export class UserStoreError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'UserStoreError';
    this.code = code;
    this.status = status;
  }
}

export function toPublicUser(user: StoredUser): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    disabled: user.disabled,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    ...(user.lastLoginAt ? { lastLoginAt: user.lastLoginAt } : {}),
  };
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  data: UserStoreFile;
}

const fileCache = new Map<string, CacheEntry>();
const writeLocks = new Map<string, Promise<unknown>>();

function resolveUsersFilePath(): string {
  const dir = getAuthDataDir();
  const absDir = path.isAbsolute(dir) ? dir : path.resolve(process.cwd(), dir);
  return path.join(absDir, 'users.json');
}

function withWriteLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(filePath) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.then(
    () => undefined,
    () => undefined,
  );
  writeLocks.set(filePath, tracked);
  tracked.finally(() => {
    if (writeLocks.get(filePath) === tracked) {
      writeLocks.delete(filePath);
    }
  });
  return next;
}

function parseStoreContent(raw: string): UserStoreFile {
  const parsed = JSON.parse(raw) as Partial<UserStoreFile>;
  if (!parsed || !Array.isArray(parsed.users)) {
    return { version: 1, users: [] };
  }
  const users: StoredUser[] = parsed.users.filter(
    (u): u is StoredUser =>
      Boolean(u) &&
      typeof u.id === 'string' &&
      typeof u.username === 'string' &&
      typeof u.passwordHash === 'string',
  );
  return { version: 1, users };
}

async function readStoreCached(filePath: string): Promise<UserStoreFile> {
  try {
    const stat = await fs.stat(filePath);
    const cached = fileCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.data;
    }
    const raw = await fs.readFile(filePath, 'utf8');
    const data = parseStoreContent(raw);
    fileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
    return data;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      fileCache.delete(filePath);
      return { version: 1, users: [] };
    }
    throw err;
  }
}

async function readStoreFresh(filePath: string): Promise<UserStoreFile> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return parseStoreContent(raw);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { version: 1, users: [] };
    }
    throw err;
  }
}

async function renameWithWindowsRetry(src: string, dest: string): Promise<void> {
  const maxAttempts = 6;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!retryable || attempt === maxAttempts - 1) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
    }
  }
}

async function writeStoreAtomic(filePath: string, store: UserStoreFile): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(store, null, 2);
  try {
    await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    await renameWithWindowsRetry(tmpPath, filePath);
    await fs.chmod(filePath, 0o600).catch(() => {});
    const stat = await fs.stat(filePath).catch(() => null);
    if (stat) {
      fileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data: store });
    } else {
      fileCache.delete(filePath);
    }
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    fileCache.delete(filePath);
    throw err;
  }
}

function buildUserRecord(params: {
  username: string;
  displayName?: string;
  password: string;
  role: UserRole;
}): StoredUser {
  const normalized = normalizeUsername(params.username);
  if (!isValidUsername(normalized)) {
    throw new UserStoreError(
      'INVALID_USERNAME',
      '账号格式须为 3-64 位小写字母、数字或邮箱格式（仅支持 . _ @ + -）',
      400,
    );
  }
  const pwErr = validatePasswordStrength(params.password);
  if (pwErr) {
    throw new UserStoreError('WEAK_PASSWORD', pwErr, 400);
  }
  const cleanDisplay = (params.displayName || '').trim().slice(0, 40) || normalized;
  const now = new Date().toISOString();
  return {
    id: `usr_${randomBytes(9).toString('hex')}`,
    username: normalized,
    displayName: cleanDisplay,
    role: params.role,
    passwordHash: hashPassword(params.password),
    tokenVersion: 1,
    disabled: false,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Idempotently bootstraps an initial admin account from AUTH_ADMIN_USERNAME / AUTH_ADMIN_PASSWORD
 * when users.json is empty. Never overwrites existing users.
 */
export async function ensureBootstrapAdmin(): Promise<void> {
  const rawUser = (process.env.AUTH_ADMIN_USERNAME || '').trim();
  const rawPass = process.env.AUTH_ADMIN_PASSWORD || '';
  if (!rawUser || !rawPass) return;

  const filePath = resolveUsersFilePath();
  const current = await readStoreCached(filePath);
  if (current.users.length > 0) return;

  await withWriteLock(filePath, async () => {
    const fresh = await readStoreFresh(filePath);
    if (fresh.users.length > 0) return;

    const normalized = normalizeUsername(rawUser);
    if (!isValidUsername(normalized) || validatePasswordStrength(rawPass) !== null) {
      return;
    }
    const admin = buildUserRecord({
      username: normalized,
      displayName: (process.env.AUTH_ADMIN_DISPLAY_NAME || '').trim() || '管理员',
      password: rawPass,
      role: 'admin',
    });
    await writeStoreAtomic(filePath, { version: 1, users: [admin] });
  });
}

export async function hasAnyUsers(): Promise<boolean> {
  await ensureBootstrapAdmin();
  const store = await readStoreCached(resolveUsersFilePath());
  return store.users.length > 0;
}

export async function listUsers(): Promise<PublicUser[]> {
  await ensureBootstrapAdmin();
  const store = await readStoreCached(resolveUsersFilePath());
  return store.users
    .map(toPublicUser)
    .sort((a, b) => {
      if (a.role !== b.role) return a.role === 'admin' ? -1 : 1;
      return a.createdAt.localeCompare(b.createdAt);
    });
}

export async function findUserById(id: string): Promise<StoredUser | null> {
  if (!id) return null;
  await ensureBootstrapAdmin();
  const store = await readStoreCached(resolveUsersFilePath());
  return store.users.find((u) => u.id === id) ?? null;
}

export async function findUserByUsername(username: string): Promise<StoredUser | null> {
  const normalized = normalizeUsername(username);
  if (!normalized) return null;
  await ensureBootstrapAdmin();
  const store = await readStoreCached(resolveUsersFilePath());
  return store.users.find((u) => u.username === normalized) ?? null;
}

export async function createUser(input: {
  username: string;
  displayName?: string;
  password: string;
  role?: UserRole;
  firstUserAutoAdmin?: boolean;
}): Promise<StoredUser> {
  await ensureBootstrapAdmin();
  const filePath = resolveUsersFilePath();
  return withWriteLock(filePath, async () => {
    const store = await readStoreFresh(filePath);
    const normalized = normalizeUsername(input.username);
    if (store.users.some((u) => u.username === normalized)) {
      throw new UserStoreError('USERNAME_TAKEN', '该账号已被注册，请换一个账号名', 409);
    }
    const effectiveRole: UserRole =
      input.firstUserAutoAdmin && store.users.length === 0
        ? 'admin'
        : input.role === 'admin'
          ? 'admin'
          : 'user';
    const record = buildUserRecord({
      username: normalized,
      displayName: input.displayName,
      password: input.password,
      role: effectiveRole,
    });
    await writeStoreAtomic(filePath, {
      version: 1,
      users: [...store.users, record],
    });
    return record;
  });
}

function matchesAnyInviteCode(provided: string, validCodes: string[]): boolean {
  let matched = false;
  for (const code of validCodes) {
    if (timingSafeStringEqual(provided, code)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * Atomic registration enforcing first-user-admin OR invite/open/closed policy
 * inside the same write lock so concurrent first registrations cannot race.
 */
export async function registerUserAtomic(input: {
  username: string;
  displayName?: string;
  password: string;
  inviteCode?: string;
  registrationMode: RegistrationMode;
  inviteCodes: string[];
}): Promise<{ user: StoredUser; isFirstAdmin: boolean }> {
  await ensureBootstrapAdmin();
  const filePath = resolveUsersFilePath();

  return withWriteLock(filePath, async () => {
    const store = await readStoreFresh(filePath);
    const isFirstAdmin = store.users.length === 0;

    if (!isFirstAdmin) {
      if (input.registrationMode === 'closed') {
        throw new UserStoreError(
          'REGISTRATION_CLOSED',
          '当前已关闭自助注册，请联系管理员创建账号',
          403,
        );
      }
      if (input.registrationMode === 'invite') {
        const cleanInvite = (input.inviteCode || '').trim();
        if (!cleanInvite) {
          throw new UserStoreError('INVITE_CODE_REQUIRED', '请输入邀请码后再注册', 403);
        }
        if (
          input.inviteCodes.length === 0 ||
          !matchesAnyInviteCode(cleanInvite, input.inviteCodes)
        ) {
          throw new UserStoreError('INVALID_INVITE_CODE', '邀请码无效或已失效', 403);
        }
      }
    }

    const normalized = normalizeUsername(input.username);
    if (store.users.some((u) => u.username === normalized)) {
      throw new UserStoreError('USERNAME_TAKEN', '该账号已被注册，请直接登录或更换账号', 409);
    }

    const record = buildUserRecord({
      username: normalized,
      displayName: input.displayName,
      password: input.password,
      role: isFirstAdmin ? 'admin' : 'user',
    });

    await writeStoreAtomic(filePath, {
      version: 1,
      users: [...store.users, record],
    });
    return { user: record, isFirstAdmin };
  });
}

export async function changeUserPassword(
  userId: string,
  oldPassword: string,
  newPassword: string,
): Promise<StoredUser> {
  const pwErr = validatePasswordStrength(newPassword);
  if (pwErr) {
    throw new UserStoreError('WEAK_PASSWORD', pwErr, 400);
  }
  const filePath = resolveUsersFilePath();
  return withWriteLock(filePath, async () => {
    const store = await readStoreFresh(filePath);
    const idx = store.users.findIndex((u) => u.id === userId);
    if (idx < 0) {
      throw new UserStoreError('USER_NOT_FOUND', '用户不存在', 404);
    }
    const existing = store.users[idx];
    if (existing.disabled) {
      throw new UserStoreError('ACCOUNT_DISABLED', '该账号已被停用', 403);
    }
    if (!verifyPassword(oldPassword, existing.passwordHash)) {
      throw new UserStoreError('INVALID_PASSWORD', '当前密码不正确', 400);
    }
    const updated: StoredUser = {
      ...existing,
      passwordHash: hashPassword(newPassword),
      tokenVersion: existing.tokenVersion + 1,
      updatedAt: new Date().toISOString(),
    };
    const nextUsers = [...store.users];
    nextUsers[idx] = updated;
    await writeStoreAtomic(filePath, { version: 1, users: nextUsers });
    return updated;
  });
}

export async function updateUserByAdmin(
  actorUserId: string,
  targetUserId: string,
  patch: {
    disabled?: boolean;
    password?: string;
    displayName?: string;
    role?: UserRole;
  },
): Promise<StoredUser> {
  if (patch.password !== undefined) {
    const pwErr = validatePasswordStrength(patch.password);
    if (pwErr) {
      throw new UserStoreError('WEAK_PASSWORD', pwErr, 400);
    }
  }

  const filePath = resolveUsersFilePath();
  return withWriteLock(filePath, async () => {
    const store = await readStoreFresh(filePath);
    const idx = store.users.findIndex((u) => u.id === targetUserId);
    if (idx < 0) {
      throw new UserStoreError('USER_NOT_FOUND', '未找到指定账号', 404);
    }
    const target = store.users[idx];

    if (target.id === actorUserId && patch.disabled === true) {
      throw new UserStoreError('CANNOT_DISABLE_SELF', '不能停用当前正在使用的管理员账号', 400);
    }

    const nextDisabled =
      typeof patch.disabled === 'boolean' ? patch.disabled : target.disabled;
    const nextRole: UserRole =
      patch.role === 'admin' || patch.role === 'user' ? patch.role : target.role;

    if (target.role === 'admin' && (nextDisabled || nextRole !== 'admin')) {
      const otherActiveAdmins = store.users.filter(
        (u) => u.id !== target.id && u.role === 'admin' && !u.disabled,
      );
      if (otherActiveAdmins.length === 0) {
        throw new UserStoreError(
          'LAST_ADMIN_PROTECTED',
          '至少需要保留一位启用中的管理员账号',
          400,
        );
      }
    }

    let tokenVersion = target.tokenVersion;
    const passwordChanged = typeof patch.password === 'string' && patch.password.length > 0;
    const newlyDisabled = !target.disabled && nextDisabled;
    const roleChanged = nextRole !== target.role;
    if (passwordChanged || newlyDisabled || roleChanged) {
      tokenVersion += 1;
    }

    const cleanDisplay =
      typeof patch.displayName === 'string' && patch.displayName.trim()
        ? patch.displayName.trim().slice(0, 40)
        : target.displayName;

    const updated: StoredUser = {
      ...target,
      displayName: cleanDisplay,
      role: nextRole,
      disabled: nextDisabled,
      passwordHash: passwordChanged ? hashPassword(patch.password!) : target.passwordHash,
      tokenVersion,
      updatedAt: new Date().toISOString(),
    };

    const nextUsers = [...store.users];
    nextUsers[idx] = updated;
    await writeStoreAtomic(filePath, { version: 1, users: nextUsers });
    return updated;
  });
}

export async function touchUserLastLogin(userId: string): Promise<void> {
  const filePath = resolveUsersFilePath();
  await withWriteLock(filePath, async () => {
    const store = await readStoreFresh(filePath);
    const idx = store.users.findIndex((u) => u.id === userId);
    if (idx < 0) return;
    const nextUsers = [...store.users];
    nextUsers[idx] = {
      ...nextUsers[idx],
      lastLoginAt: new Date().toISOString(),
    };
    await writeStoreAtomic(filePath, { version: 1, users: nextUsers });
  }).catch(() => {
    // Non-fatal metadata update
  });
}
