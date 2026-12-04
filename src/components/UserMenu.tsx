'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircle2,
  ChevronDown,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Shield,
  UserCheck,
  UserX,
  Users,
  X,
} from 'lucide-react';
import {
  isValidUsername,
  validatePasswordStrength,
  type PublicUser,
  type UserRole,
} from '@/lib/auth/config';

export const AI_CONFIG_STORAGE_KEY = 'slidecraft_ai_config_v1';

/**
 * Returns a per-user localStorage key when auth is enabled so shared browsers
 * never leak personal API keys across accounts, while preserving unauth mode.
 */
export function getScopedAiConfigStorageKey(
  authEnabled: boolean,
  userId?: string | null,
): string {
  if (authEnabled && userId) {
    return `${AI_CONFIG_STORAGE_KEY}:${userId}`;
  }
  return AI_CONFIG_STORAGE_KEY;
}

/**
 * Clean client-side redirect when an authenticated session expires or is revoked.
 * Uses server-supplied `loginPath` in `required` mode, or falls back to `/` so
 * custom `AUTH_LOGIN_PATH` deployments never redirect to a hidden `/login` 404.
 */
export function redirectToLogin(loginPath?: string): void {
  if (typeof window === 'undefined') return;
  const cleanLoginPath =
    loginPath && loginPath.startsWith('/') && !loginPath.startsWith('//') ? loginPath : '';
  if (!cleanLoginPath) {
    window.location.replace('/');
    return;
  }
  const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (
    window.location.pathname === cleanLoginPath ||
    window.location.pathname.startsWith(`${cleanLoginPath}/`)
  ) {
    return;
  }
  const target =
    currentPath && currentPath !== '/'
      ? `${cleanLoginPath}?next=${encodeURIComponent(currentPath)}`
      : cleanLoginPath;
  window.location.replace(target);
}

/**
 * Inspects an API Response + parsed payload and redirects cleanly when the server
 * returns `401` with `code === 'AUTH_REQUIRED'`.
 */
export function checkAuthRequiredResponse(
  res: Response,
  body?: { code?: string; loginPath?: string } | null,
): boolean {
  if (res.status === 401 && body?.code === 'AUTH_REQUIRED') {
    redirectToLogin(body?.loginPath);
    return true;
  }
  return false;
}

export interface UserMenuProps {
  authEnabled: boolean;
  user: PublicUser | null;
  allowServerKeys?: boolean;
  compact?: boolean;
  onUserUpdated?: (next: PublicUser) => void;
}

const MODAL_INPUT_CLS =
  'w-full rounded-[10px] border border-black/[0.10] bg-white px-3 py-2 text-[13.5px] text-[#1D1D1F] outline-none transition placeholder:text-[#8E8E93] focus:border-[#0071E3] focus:ring-2 focus:ring-[#0071E3]/15 dark:border-white/[0.10] dark:bg-[#141416] dark:text-[#F5F5F7] dark:placeholder:text-[#6E6E73] dark:focus:border-[#0A84FF] dark:focus:ring-[#0A84FF]/20 dark:[color-scheme:dark]';

function getUserInitial(user: PublicUser): string {
  const source = (user.displayName || user.username || '?').trim();
  return (source[0] || '?').toUpperCase();
}

function formatShortDate(iso?: string): string {
  if (!iso) return '从未登录';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function UserMenu({
  authEnabled,
  user,
  allowServerKeys = false,
  compact = false,
  onUserUpdated,
}: UserMenuProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [usersModalOpen, setUsersModalOpen] = useState(false);
  const [portalMounted, setPortalMounted] = useState(false);

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);

  // Admin user manager state
  const [usersList, setUsersList] = useState<PublicUser[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [usersNotice, setUsersNotice] = useState<string | null>(null);
  const [createFormOpen, setCreateFormOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [newUserRole, setNewUserRole] = useState<UserRole>('user');
  const [creatingUser, setCreatingUser] = useState(false);
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [resetTargetId, setResetTargetId] = useState<string | null>(null);
  const [resetPasswordDraft, setResetPasswordDraft] = useState('');

  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setPortalMounted(true);
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!passwordModalOpen && !usersModalOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (passwordModalOpen && !passwordBusy) setPasswordModalOpen(false);
        if (usersModalOpen && !creatingUser) setUsersModalOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [passwordModalOpen, passwordBusy, usersModalOpen, creatingUser]);

  const fetchUsers = useCallback(async () => {
    setUsersLoading(true);
    setUsersError(null);
    try {
      const res = await fetch('/api/auth/users', { cache: 'no-store' });
      const data = (await res.json().catch(() => ({}))) as {
        users?: PublicUser[];
        error?: string;
        code?: string;
      };
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) {
        throw new Error(data.error || '加载账号列表失败');
      }
      setUsersList(Array.isArray(data.users) ? data.users : []);
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : '加载账号列表失败');
    } finally {
      setUsersLoading(false);
    }
  }, []);

  const openPasswordModal = () => {
    setMenuOpen(false);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setPasswordError(null);
    setPasswordSuccess(null);
    setPasswordModalOpen(true);
  };

  const openUsersModal = () => {
    setMenuOpen(false);
    setUsersError(null);
    setUsersNotice(null);
    setCreateFormOpen(false);
    setResetTargetId(null);
    setResetPasswordDraft('');
    setUsersModalOpen(true);
    void fetchUsers();
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    let redirectTo = '/';
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST' });
      const data = (await res.json().catch(() => ({}))) as { redirectTo?: string };
      if (data.redirectTo && data.redirectTo.startsWith('/') && !data.redirectTo.startsWith('//')) {
        redirectTo = data.redirectTo;
      }
    } catch {
      // Proceed to home/login even if request fails transiently
    } finally {
      if (typeof window !== 'undefined') {
        window.location.replace(redirectTo);
      }
    }
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (passwordBusy) return;
    setPasswordError(null);
    setPasswordSuccess(null);

    if (!currentPassword || !newPassword) {
      setPasswordError('请填写当前密码与新密码');
      return;
    }
    const strengthErr = validatePasswordStrength(newPassword);
    if (strengthErr) {
      setPasswordError(strengthErr);
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('两次输入的新密码不一致');
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordError('新密码不能与当前密码相同');
      return;
    }

    setPasswordBusy(true);
    try {
      const res = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        user?: PublicUser;
        error?: string;
        code?: string;
      };
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) {
        throw new Error(data.error || '修改密码失败');
      }
      if (data.user) {
        onUserUpdated?.(data.user);
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordSuccess('密码已更新，其他已登录设备的会话已自动失效');
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : '修改密码失败');
    } finally {
      setPasswordBusy(false);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingUser) return;
    setUsersError(null);
    setUsersNotice(null);

    const trimmedUsername = newUsername.trim();
    if (!isValidUsername(trimmedUsername)) {
      setUsersError('用户名需为 3–64 位，以小写字母或数字开头，可含 . _ @ + -');
      return;
    }
    const pwErr = validatePasswordStrength(newUserPassword);
    if (pwErr) {
      setUsersError(pwErr);
      return;
    }

    setCreatingUser(true);
    try {
      const res = await fetch('/api/auth/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: trimmedUsername,
          displayName: newDisplayName.trim() || undefined,
          password: newUserPassword,
          role: newUserRole,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        user?: PublicUser;
        error?: string;
        code?: string;
      };
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) {
        throw new Error(data.error || '创建账号失败');
      }
      setNewUsername('');
      setNewDisplayName('');
      setNewUserPassword('');
      setNewUserRole('user');
      setCreateFormOpen(false);
      setUsersNotice(`已创建账号「${data.user?.displayName || trimmedUsername}」`);
      await fetchUsers();
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : '创建账号失败');
    } finally {
      setCreatingUser(false);
    }
  };

  const handleToggleDisable = async (target: PublicUser) => {
    if (rowBusyId) return;
    setUsersError(null);
    setUsersNotice(null);
    setRowBusyId(target.id);
    try {
      const nextDisabled = !target.disabled;
      const res = await fetch('/api/auth/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: target.id, disabled: nextDisabled }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        user?: PublicUser;
        error?: string;
        code?: string;
      };
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) {
        throw new Error(data.error || '更新账号状态失败');
      }
      setUsersList((prev) =>
        prev.map((item) => (item.id === target.id && data.user ? data.user : item)),
      );
      setUsersNotice(
        nextDisabled
          ? `已停用账号「${target.displayName || target.username}」，其当前登录已立即失效`
          : `已恢复启用账号「${target.displayName || target.username}」`,
      );
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : '更新账号状态失败');
    } finally {
      setRowBusyId(null);
    }
  };

  const handleResetPassword = async (target: PublicUser) => {
    if (rowBusyId) return;
    setUsersError(null);
    setUsersNotice(null);
    const pwErr = validatePasswordStrength(resetPasswordDraft);
    if (pwErr) {
      setUsersError(pwErr);
      return;
    }

    setRowBusyId(target.id);
    try {
      const res = await fetch('/api/auth/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: target.id, password: resetPasswordDraft }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        user?: PublicUser;
        error?: string;
        code?: string;
      };
      if (checkAuthRequiredResponse(res, data)) return;
      if (!res.ok) {
        throw new Error(data.error || '重置密码失败');
      }
      if (data.user && user && target.id === user.id) {
        onUserUpdated?.(data.user);
      }
      setResetTargetId(null);
      setResetPasswordDraft('');
      setUsersNotice(`已为「${target.displayName || target.username}」重置密码`);
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : '重置密码失败');
    } finally {
      setRowBusyId(null);
    }
  };

  if (!authEnabled || !user) {
    return null;
  }

  const isAdmin = user.role === 'admin';
  const displayLabel = user.displayName || user.username;
  const initial = getUserInitial(user);

  return (
    <>
      <div ref={containerRef} className="relative shrink-0">
        <button
          type="button"
          data-testid="user-menu-trigger"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((prev) => !prev)}
          className={`inline-flex items-center gap-2 rounded-full border border-black/[0.08] bg-white/85 pl-1 pr-2.5 text-left shadow-[0_1px_2px_rgba(0,0,0,0.04)] backdrop-blur-xl transition hover:border-black/[0.16] hover:bg-white dark:border-white/[0.11] dark:bg-[#1C1C1E]/90 dark:shadow-none dark:hover:border-white/[0.22] dark:hover:bg-[#242428] ${
            compact ? 'h-8' : 'h-[34px]'
          }`}
        >
          <span
            className={`flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#0071E3] to-[#2997FF] font-semibold text-white dark:from-[#0A84FF] dark:to-[#409CFF] ${
              compact ? 'h-6 w-6 text-[11px]' : 'h-[26px] w-[26px] text-[11.5px]'
            }`}
          >
            {initial}
          </span>
          <span className="max-w-[88px] truncate text-[12.5px] font-medium text-[#1D1D1F] dark:text-[#F5F5F7]">
            {displayLabel}
          </span>
          {isAdmin && (
            <span className="hidden rounded-full bg-[#0071E3]/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[#0071E3] sm:inline-flex dark:bg-[#0A84FF]/20 dark:text-[#5AC8FA]">
              管理员
            </span>
          )}
          <ChevronDown
            className={`h-3.5 w-3.5 shrink-0 text-[#6E6E73] transition-transform duration-150 dark:text-[#A1A1A6] ${
              menuOpen ? 'rotate-180' : ''
            }`}
            strokeWidth={1.8}
          />
        </button>

        {menuOpen && (
          <div
            data-testid="user-menu-popover"
            role="menu"
            className="apple-enter absolute right-0 top-[calc(100%+8px)] z-50 w-[276px] overflow-hidden rounded-[18px] border border-black/[0.09] bg-white/95 p-2 shadow-[0_18px_46px_rgba(0,0,0,0.14),0_2px_8px_rgba(0,0,0,0.05)] backdrop-blur-2xl dark:border-white/[0.11] dark:bg-[#1C1C1E]/95 dark:shadow-[0_20px_52px_rgba(0,0,0,0.72)]"
          >
            {/* User Identity Card */}
            <div className="rounded-[12px] bg-[#F5F5F7]/90 px-3 py-2.5 dark:bg-[#141416]/90">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#0071E3] to-[#2997FF] text-sm font-semibold text-white dark:from-[#0A84FF] dark:to-[#409CFF]">
                  {initial}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13.5px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                      {displayLabel}
                    </span>
                    {isAdmin && (
                      <span className="shrink-0 rounded-full bg-[#0071E3]/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[#0071E3] dark:bg-[#0A84FF]/20 dark:text-[#5AC8FA]">
                        管理员
                      </span>
                    )}
                  </div>
                  <div className="truncate text-[11.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                    @{user.username}
                  </div>
                </div>
              </div>

              <div className="mt-2.5 flex items-center gap-1.5 border-t border-black/[0.06] pt-2 text-[11px] dark:border-white/[0.07]">
                <KeyRound
                  className={`h-3.5 w-3.5 shrink-0 ${
                    allowServerKeys
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-[#6E6E73] dark:text-[#A1A1A6]'
                  }`}
                  strokeWidth={1.8}
                />
                <span
                  data-testid="user-server-key-hint"
                  className={
                    allowServerKeys
                      ? 'font-medium text-emerald-700 dark:text-emerald-400'
                      : 'text-[#6E6E73] dark:text-[#A1A1A6]'
                  }
                >
                  {allowServerKeys ? '可共用服务器密钥' : '使用个人 API Key'}
                </span>
              </div>
            </div>

            {/* Menu Actions */}
            <div className="mt-1.5 space-y-0.5">
              <button
                type="button"
                role="menuitem"
                data-testid="change-password-btn"
                onClick={openPasswordModal}
                className="flex w-full items-center gap-2.5 rounded-[11px] px-3 py-2 text-[13px] font-medium text-[#1D1D1F] transition hover:bg-black/[0.05] dark:text-[#F5F5F7] dark:hover:bg-white/[0.07]"
              >
                <Lock className="h-4 w-4 text-[#6E6E73] dark:text-[#A1A1A6]" strokeWidth={1.75} />
                <span>修改密码</span>
              </button>

              {isAdmin && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="admin-users-btn"
                  onClick={openUsersModal}
                  className="flex w-full items-center gap-2.5 rounded-[11px] px-3 py-2 text-[13px] font-medium text-[#1D1D1F] transition hover:bg-black/[0.05] dark:text-[#F5F5F7] dark:hover:bg-white/[0.07]"
                >
                  <Users className="h-4 w-4 text-[#0071E3] dark:text-[#0A84FF]" strokeWidth={1.75} />
                  <span>账号管理</span>
                </button>
              )}

              <div className="my-1 border-t border-black/[0.06] dark:border-white/[0.08]" />

              <button
                type="button"
                role="menuitem"
                data-testid="logout-btn"
                disabled={loggingOut}
                onClick={handleLogout}
                className="flex w-full items-center gap-2.5 rounded-[11px] px-3 py-2 text-[13px] font-medium text-rose-600 transition hover:bg-rose-500/[0.08] disabled:opacity-50 dark:text-rose-400 dark:hover:bg-rose-500/[0.14]"
              >
                {loggingOut ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <LogOut className="h-4 w-4" strokeWidth={1.75} />
                )}
                <span>{loggingOut ? '正在退出...' : '退出登录'}</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Change Password Modal (Portaled to document.body to avoid backdrop-blur fixed trapping) */}
      {portalMounted &&
        passwordModalOpen &&
        createPortal(
          <div
            data-testid="change-password-modal"
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm"
            onClick={() => {
              if (!passwordBusy) setPasswordModalOpen(false);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="change-password-title"
              onClick={(e) => e.stopPropagation()}
              className="apple-enter w-full max-w-[420px] overflow-hidden rounded-[22px] border border-black/[0.09] bg-white shadow-[0_24px_64px_rgba(0,0,0,0.22)] dark:border-white/[0.11] dark:bg-[#1C1C1E] dark:shadow-[0_28px_72px_rgba(0,0,0,0.78)]"
            >
              <div className="flex items-center justify-between border-b border-black/[0.07] px-5 py-4 dark:border-white/[0.08]">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#0071E3]/10 text-[#0071E3] dark:bg-[#0A84FF]/20 dark:text-[#0A84FF]">
                    <Lock className="h-4 w-4" strokeWidth={1.85} />
                  </span>
                  <div>
                    <h2
                      id="change-password-title"
                      className="text-[15px] font-semibold tracking-[-0.015em] text-[#1D1D1F] dark:text-[#F5F5F7]"
                    >
                      修改登录密码
                    </h2>
                    <p className="text-[11.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                      修改成功后将自动吊销其他设备的旧登录会话
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="关闭"
                  onClick={() => setPasswordModalOpen(false)}
                  className="rounded-full p-1.5 text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <form onSubmit={handlePasswordSubmit} noValidate className="space-y-3.5 p-5">
                {passwordError && (
                  <div className="rounded-[12px] border border-rose-500/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-[12.5px] text-rose-700 dark:border-rose-400/25 dark:bg-rose-500/[0.14] dark:text-rose-300">
                    {passwordError}
                  </div>
                )}

                {passwordSuccess && (
                  <div className="flex items-center gap-2 rounded-[12px] border border-emerald-500/25 bg-emerald-500/[0.08] px-3.5 py-2.5 text-[12.5px] text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/[0.14] dark:text-emerald-300">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>{passwordSuccess}</span>
                  </div>
                )}

                <div>
                  <label className="mb-1 block text-xs font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                    当前密码
                  </label>
                  <input
                    type="password"
                    autoComplete="current-password"
                    data-testid="password-current-input"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="请输入当前登录密码"
                    className={MODAL_INPUT_CLS}
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                    新密码（至少 8 位）
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    data-testid="password-new-input"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="请输入 8 位以上新密码"
                    className={MODAL_INPUT_CLS}
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-[#6E6E73] dark:text-[#A1A1A6]">
                    确认新密码
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    data-testid="password-confirm-input"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="请再次输入新密码"
                    className={MODAL_INPUT_CLS}
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setPasswordModalOpen(false)}
                    className="rounded-full border border-black/[0.09] bg-[#F5F5F7] px-4 py-2 text-xs font-medium text-[#1D1D1F] transition hover:bg-[#EAEAEF] dark:border-white/[0.10] dark:bg-[#2C2C2E] dark:text-[#F5F5F7] dark:hover:bg-[#3A3A3C]"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    data-testid="password-submit-btn"
                    disabled={passwordBusy}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#0071E3] px-5 py-2 text-xs font-medium text-white shadow-[0_1px_4px_rgba(0,113,227,0.3)] transition hover:bg-[#0077ED] disabled:opacity-55 dark:bg-[#0A84FF] dark:hover:bg-[#2997FF]"
                  >
                    {passwordBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>保存新密码</span>
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}

      {/* Admin User Management Modal (Portaled to document.body) */}
      {portalMounted &&
        isAdmin &&
        usersModalOpen &&
        createPortal(
          <div
            data-testid="admin-users-modal"
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm"
            onClick={() => {
              if (!creatingUser && !rowBusyId) setUsersModalOpen(false);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="admin-users-title"
              onClick={(e) => e.stopPropagation()}
              className="apple-enter flex max-h-[82vh] w-full max-w-[720px] flex-col overflow-hidden rounded-[22px] border border-black/[0.09] bg-white shadow-[0_24px_64px_rgba(0,0,0,0.22)] dark:border-white/[0.11] dark:bg-[#1C1C1E] dark:shadow-[0_28px_72px_rgba(0,0,0,0.78)]"
            >
              {/* Modal Header */}
              <div className="flex shrink-0 items-center justify-between border-b border-black/[0.07] px-5 py-4 dark:border-white/[0.08]">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#0071E3]/10 text-[#0071E3] dark:bg-[#0A84FF]/20 dark:text-[#0A84FF]">
                    <Shield className="h-4 w-4" strokeWidth={1.85} />
                  </span>
                  <div>
                    <div className="flex items-center gap-2">
                      <h2
                        id="admin-users-title"
                        className="text-[15.5px] font-semibold tracking-[-0.015em] text-[#1D1D1F] dark:text-[#F5F5F7]"
                      >
                        账号管理
                      </h2>
                      <span className="rounded-full bg-[#F5F5F7] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[#6E6E73] dark:bg-[#2C2C2E] dark:text-[#A1A1A6]">
                        共 {usersList.length} 个账号
                      </span>
                    </div>
                    <p className="text-[11.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                      新建成员账号、重置密码或即时停用离职/异常会话
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="admin-create-toggle-btn"
                    onClick={() => {
                      setCreateFormOpen((prev) => !prev);
                      setUsersError(null);
                    }}
                    className="inline-flex items-center gap-1 rounded-full bg-[#0071E3] px-3.5 py-1.5 text-xs font-medium text-white shadow-[0_1px_4px_rgba(0,113,227,0.28)] transition hover:bg-[#0077ED] dark:bg-[#0A84FF] dark:hover:bg-[#2997FF]"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>{createFormOpen ? '收起表单' : '新建账号'}</span>
                  </button>
                  <button
                    type="button"
                    aria-label="刷新列表"
                    title="刷新列表"
                    disabled={usersLoading}
                    onClick={() => void fetchUsers()}
                    className="rounded-full p-1.5 text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#1D1D1F] disabled:opacity-45 dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
                  >
                    <RefreshCw className={`h-4 w-4 ${usersLoading ? 'animate-spin' : ''}`} />
                  </button>
                  <button
                    type="button"
                    aria-label="关闭"
                    onClick={() => setUsersModalOpen(false)}
                    className="rounded-full p-1.5 text-[#6E6E73] transition hover:bg-black/[0.06] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.08] dark:hover:text-[#F5F5F7]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* Modal Body */}
              <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
                {usersError && (
                  <div className="rounded-[12px] border border-rose-500/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-[12.5px] text-rose-700 dark:border-rose-400/25 dark:bg-rose-500/[0.14] dark:text-rose-300">
                    {usersError}
                  </div>
                )}

                {usersNotice && (
                  <div className="flex items-center gap-2 rounded-[12px] border border-emerald-500/25 bg-emerald-500/[0.08] px-3.5 py-2.5 text-[12.5px] text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/[0.14] dark:text-emerald-300">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>{usersNotice}</span>
                  </div>
                )}

                {/* Collapsible Create Account Card */}
                {createFormOpen && (
                  <form
                    data-testid="admin-create-user-form"
                    onSubmit={handleCreateUser}
                    noValidate
                    className="space-y-3 rounded-[16px] border border-black/[0.08] bg-[#F5F5F7] p-4 dark:border-white/[0.09] dark:bg-[#141416]"
                  >
                    <div className="text-[13px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                      创建新账号
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-xs text-[#6E6E73] dark:text-[#A1A1A6]">
                          用户名 / 邮箱 *
                        </label>
                        <input
                          type="text"
                          data-testid="admin-new-username-input"
                          value={newUsername}
                          onChange={(e) => setNewUsername(e.target.value)}
                          placeholder="如 alice 或 alice@team.cn"
                          className={MODAL_INPUT_CLS}
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs text-[#6E6E73] dark:text-[#A1A1A6]">
                          显示名称（选填）
                        </label>
                        <input
                          type="text"
                          data-testid="admin-new-displayname-input"
                          value={newDisplayName}
                          onChange={(e) => setNewDisplayName(e.target.value)}
                          placeholder="如 Alice"
                          className={MODAL_INPUT_CLS}
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs text-[#6E6E73] dark:text-[#A1A1A6]">
                          初始密码（至少 8 位）*
                        </label>
                        <input
                          type="password"
                          data-testid="admin-new-password-input"
                          value={newUserPassword}
                          onChange={(e) => setNewUserPassword(e.target.value)}
                          placeholder="设置初始登录密码"
                          className={MODAL_INPUT_CLS}
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs text-[#6E6E73] dark:text-[#A1A1A6]">
                          账号角色
                        </label>
                        <select
                          data-testid="admin-new-role-select"
                          value={newUserRole}
                          onChange={(e) => setNewUserRole(e.target.value as UserRole)}
                          className={MODAL_INPUT_CLS}
                        >
                          <option value="user">普通成员</option>
                          <option value="admin">管理员</option>
                        </select>
                      </div>
                    </div>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setCreateFormOpen(false)}
                        className="rounded-full border border-black/[0.09] bg-white px-3.5 py-1.5 text-xs font-medium text-[#6E6E73] transition hover:text-[#1D1D1F] dark:border-white/[0.10] dark:bg-[#1C1C1E] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]"
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        data-testid="admin-create-submit-btn"
                        disabled={creatingUser}
                        className="inline-flex items-center gap-1.5 rounded-full bg-[#0071E3] px-4 py-1.5 text-xs font-medium text-white transition hover:bg-[#0077ED] disabled:opacity-55 dark:bg-[#0A84FF] dark:hover:bg-[#2997FF]"
                      >
                        {creatingUser && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        <span>确认创建</span>
                      </button>
                    </div>
                  </form>
                )}

                {/* User Directory List */}
                {usersLoading && usersList.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-12 text-xs text-[#6E6E73] dark:text-[#A1A1A6]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>正在加载账号列表...</span>
                  </div>
                ) : usersList.length === 0 ? (
                  <div className="rounded-[16px] border border-dashed border-black/[0.10] py-10 text-center text-xs text-[#6E6E73] dark:border-white/[0.10] dark:text-[#A1A1A6]">
                    暂无账号记录
                  </div>
                ) : (
                  <div data-testid="admin-users-list" className="space-y-2">
                    {usersList.map((item) => {
                      const isSelf = item.id === user.id;
                      const isRowBusy = rowBusyId === item.id;
                      const isResettingThis = resetTargetId === item.id;
                      return (
                        <div
                          key={item.id}
                          data-testid={`admin-user-row-${item.username}`}
                          className={`rounded-[14px] border px-3.5 py-3 transition ${
                            item.disabled
                              ? 'border-black/[0.06] bg-[#F5F5F7]/70 opacity-80 dark:border-white/[0.06] dark:bg-[#141416]/70'
                              : 'border-black/[0.08] bg-white dark:border-white/[0.09] dark:bg-[#141416]'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <span
                                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white ${
                                  item.disabled
                                    ? 'bg-[#8E8E93]'
                                    : item.role === 'admin'
                                      ? 'bg-gradient-to-br from-[#0071E3] to-[#2997FF] dark:from-[#0A84FF] dark:to-[#409CFF]'
                                      : 'bg-[#3A3A3C] dark:bg-[#48484A]'
                                }`}
                              >
                                {getUserInitial(item)}
                              </span>
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate text-[13.5px] font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                                    {item.displayName || item.username}
                                  </span>
                                  {isSelf && (
                                    <span className="rounded-full bg-black/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-[#6E6E73] dark:bg-white/[0.10] dark:text-[#A1A1A6]">
                                      当前
                                    </span>
                                  )}
                                  <span
                                    className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold leading-none ${
                                      item.role === 'admin'
                                        ? 'bg-[#0071E3]/10 text-[#0071E3] dark:bg-[#0A84FF]/20 dark:text-[#5AC8FA]'
                                        : 'bg-black/[0.05] text-[#6E6E73] dark:bg-white/[0.08] dark:text-[#A1A1A6]'
                                    }`}
                                  >
                                    {item.role === 'admin' ? '管理员' : '成员'}
                                  </span>
                                  <span
                                    className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium leading-none ${
                                      item.disabled
                                        ? 'bg-rose-500/15 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300'
                                        : 'bg-emerald-500/15 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                                    }`}
                                  >
                                    {item.disabled ? '已停用' : '正常'}
                                  </span>
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                                  <span className="truncate">@{item.username}</span>
                                  <span>·</span>
                                  <span className="tabular-nums">
                                    最近登录：{formatShortDate(item.lastLoginAt)}
                                  </span>
                                </div>
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                data-testid={`admin-reset-pw-btn-${item.username}`}
                                disabled={isRowBusy}
                                onClick={() => {
                                  if (isResettingThis) {
                                    setResetTargetId(null);
                                    setResetPasswordDraft('');
                                  } else {
                                    setResetTargetId(item.id);
                                    setResetPasswordDraft('');
                                    setUsersError(null);
                                  }
                                }}
                                className="inline-flex items-center gap-1 rounded-full border border-black/[0.09] bg-[#F5F5F7] px-2.5 py-1 text-[11.5px] font-medium text-[#1D1D1F] transition hover:bg-[#E8E8ED] disabled:opacity-45 dark:border-white/[0.10] dark:bg-[#242428] dark:text-[#F5F5F7] dark:hover:bg-[#323236]"
                              >
                                <KeyRound className="h-3 w-3" />
                                <span>重置密码</span>
                              </button>

                              <button
                                type="button"
                                data-testid={`admin-toggle-disable-btn-${item.username}`}
                                disabled={isSelf || isRowBusy}
                                title={isSelf ? '不能停用当前登录的管理员账号' : undefined}
                                onClick={() => void handleToggleDisable(item)}
                                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                                  item.disabled
                                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:border-emerald-400/30 dark:bg-emerald-500/15 dark:text-emerald-300'
                                    : 'border-rose-500/25 bg-rose-500/[0.07] text-rose-600 hover:bg-rose-500/[0.13] dark:border-rose-400/25 dark:bg-rose-500/[0.12] dark:text-rose-300'
                                }`}
                              >
                                {isRowBusy ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : item.disabled ? (
                                  <UserCheck className="h-3 w-3" />
                                ) : (
                                  <UserX className="h-3 w-3" />
                                )}
                                <span>{item.disabled ? '启用' : '停用'}</span>
                              </button>
                            </div>
                          </div>

                          {/* Inline Reset Password Bar */}
                          {isResettingThis && (
                            <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-black/[0.06] pt-2.5 dark:border-white/[0.07]">
                              <input
                                type="password"
                                data-testid={`admin-reset-pw-input-${item.username}`}
                                value={resetPasswordDraft}
                                onChange={(e) => setResetPasswordDraft(e.target.value)}
                                placeholder="输入新密码（至少 8 位）"
                                className="min-w-[200px] flex-1 rounded-[9px] border border-black/[0.10] bg-white px-3 py-1.5 text-xs text-[#1D1D1F] outline-none focus:border-[#0071E3] focus:ring-2 focus:ring-[#0071E3]/15 dark:border-white/[0.10] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:focus:border-[#0A84FF]"
                              />
                              <button
                                type="button"
                                data-testid={`admin-reset-pw-confirm-${item.username}`}
                                disabled={isRowBusy}
                                onClick={() => void handleResetPassword(item)}
                                className="inline-flex items-center gap-1 rounded-full bg-[#0071E3] px-3 py-1.5 text-xs font-medium text-white transition hover:bg-[#0077ED] disabled:opacity-55 dark:bg-[#0A84FF] dark:hover:bg-[#2997FF]"
                              >
                                {isRowBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                                <span>确认重置</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setResetTargetId(null);
                                  setResetPasswordDraft('');
                                }}
                                className="rounded-full px-2.5 py-1.5 text-xs text-[#6E6E73] transition hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]"
                              >
                                取消
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
