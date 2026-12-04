'use client';

import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  ShieldCheck,
  Sparkles,
  User,
} from 'lucide-react';
import { BrandPrismLogo, MoonGlyph, SunGlyph } from '@/components/Icons';
import {
  isValidUsername,
  safeNextPath,
  validatePasswordStrength,
  type AuthMeResponse,
} from '@/lib/auth/config';

type UiTheme = 'light' | 'dark';
type AuthMode = 'login' | 'register';

const UI_THEME_KEY = 'slidecraft_ui_theme_v1';

const INPUT_CLS =
  'w-full rounded-[12px] border border-black/[0.10] bg-[var(--apple-surface)] py-2.5 pl-10 pr-3.5 text-[14px] text-[var(--apple-ink)] outline-none transition placeholder:text-[#8E8E93] focus:border-[#0071E3] focus:ring-2 focus:ring-[#0071E3]/15 dark:border-white/[0.11] dark:bg-[#1C1C1E] dark:text-[#F5F5F7] dark:placeholder:text-[#6E6E73] dark:focus:border-[#0A84FF] dark:focus:ring-[#0A84FF]/20 dark:[color-scheme:dark]';

export default function LoginPage() {
  const [uiTheme, setUiTheme] = useState<UiTheme>('light');
  const [authInfo, setAuthInfo] = useState<AuthMeResponse | null>(null);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [redirecting, setRedirecting] = useState(false);
  const [safeNext, setSafeNext] = useState('/');
  const [mode, setMode] = useState<AuthMode>('login');

  // Form fields
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    // Sync theme with slidecraft_ui_theme_v1 and html.dark class
    try {
      const storedTheme = localStorage.getItem(UI_THEME_KEY);
      const initialDark =
        storedTheme === 'dark' ||
        (storedTheme === null && document.documentElement.classList.contains('dark'));
      const nextTheme: UiTheme = initialDark ? 'dark' : 'light';
      setUiTheme(nextTheme);
      document.documentElement.classList.toggle('dark', nextTheme === 'dark');
    } catch {
      // ignore storage errors
    }

    const params = new URLSearchParams(window.location.search);
    const nextPath = safeNextPath(params.get('next'));
    const forceReauth = params.get('reauth') === '1';
    setSafeNext(nextPath);

    let cancelled = false;
    fetch('/api/auth/me', { cache: 'no-store' })
      .then((r) => r.json() as Promise<AuthMeResponse>)
      .then((data) => {
        if (cancelled) return;
        if (!data.authEnabled || (data.authenticated && !forceReauth)) {
          setRedirecting(true);
          window.location.replace(nextPath);
          return;
        }
        setAuthInfo(data);
        if (data.misconfigured) {
          setErrorMsg('服务端认证密钥未正确配置（AUTH_SECRET 长度需至少 32 位），请联系管理员。');
        }
        if (!data.hasUsers) {
          setMode('register');
        } else {
          setMode('login');
        }
        setLoadingAuth(false);
      })
      .catch(() => {
        if (cancelled) return;
        setErrorMsg('无法连接认证服务，请刷新页面重试');
        setLoadingAuth(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const toggleUiTheme = () => {
    setUiTheme((prev) => {
      const next: UiTheme = prev === 'dark' ? 'light' : 'dark';
      document.documentElement.classList.toggle('dark', next === 'dark');
      try {
        localStorage.setItem(UI_THEME_KEY, next);
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const isDark = uiTheme === 'dark';
  const hasUsers = authInfo?.hasUsers ?? true;
  const accessMode = authInfo?.accessMode ?? 'required';
  const isGuestByok = accessMode === 'guest-byok';
  const registrationMode = authInfo?.registrationMode ?? 'invite';
  const isFirstSetup = Boolean(authInfo && !authInfo.hasUsers);
  const isAdminOnlyClosed = Boolean(authInfo && hasUsers && registrationMode === 'closed');
  const canRegister = isFirstSetup || registrationMode !== 'closed';
  const needsInviteCode = Boolean(authInfo && hasUsers && registrationMode === 'invite');
  const effectiveMode: AuthMode = canRegister ? mode : 'login';

  const switchMode = (nextMode: AuthMode) => {
    if (nextMode === 'register' && !canRegister) return;
    setMode(nextMode);
    setErrorMsg(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || authInfo?.misconfigured) return;
    setErrorMsg(null);

    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setErrorMsg('请输入账号和密码');
      return;
    }

    if (effectiveMode === 'register') {
      if (!isValidUsername(trimmedUser)) {
        setErrorMsg('账号需为 3–64 位，以小写字母或数字开头，支持字母、数字及 . _ @ + -');
        return;
      }
      const pwError = validatePasswordStrength(password);
      if (pwError) {
        setErrorMsg(pwError);
        return;
      }
      if (needsInviteCode && !inviteCode.trim()) {
        setErrorMsg('当前需要输入邀请码方可注册');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = effectiveMode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const payload =
        effectiveMode === 'register'
          ? {
              username: trimmedUser,
              displayName: displayName.trim() || undefined,
              password,
              ...(needsInviteCode ? { inviteCode: inviteCode.trim() } : {}),
            }
          : {
              username: trimmedUser,
              password,
            };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        code?: string;
      };
      if (!res.ok) {
        setErrorMsg(data.error || (effectiveMode === 'register' ? '注册失败，请重试' : '登录失败，请检查账号或密码'));
        return;
      }
      setRedirecting(true);
      window.location.replace(safeNext || '/');
    } catch {
      setErrorMsg('网络连接异常，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative flex min-h-screen flex-col overflow-x-clip bg-[var(--apple-canvas)] text-[var(--apple-ink)] transition-colors duration-300">
      {/* Subtle Apple Cool-Mist Ambient Vignette */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[520px] overflow-hidden"
      >
        <div
          className="absolute inset-0 dark:hidden"
          style={{
            background:
              'radial-gradient(ellipse 68% 54% at 50% 0%, rgba(0, 113, 227, 0.065) 0%, rgba(142, 142, 147, 0.03) 48%, transparent 76%)',
          }}
        />
        <div
          className="absolute inset-0 hidden dark:block"
          style={{
            background:
              'radial-gradient(ellipse 64% 50% at 50% 0%, rgba(10, 132, 255, 0.095) 0%, rgba(255, 255, 255, 0.04) 42%, transparent 76%)',
          }}
        />
      </div>

      {/* Minimalist Frosted Top Bar */}
      <header className="relative z-10 mx-auto flex h-[64px] w-full max-w-[1280px] items-center justify-between px-6 sm:px-8">
        <div className="flex items-center gap-2.5">
          <BrandPrismLogo className="h-[24px] w-[24px] shrink-0" />
          <span className="text-[19px] font-semibold tracking-[-0.025em] text-[#1D1D1F] dark:text-[#F5F5F7]">
            幻构
          </span>
          <span className="hidden text-[12.5px] font-medium text-[#6E6E73] sm:inline dark:text-[#A1A1A6]">
            · SlideCraft
          </span>
        </div>

        {/* Light/Dark Theme Toggle (Synced with slidecraft_ui_theme_v1) */}
        <button
          type="button"
          role="switch"
          aria-checked={isDark}
          aria-label={isDark ? '切换为浅色模式' : '切换为深色模式'}
          title={isDark ? '一键切换浅色模式' : '一键切换深色模式'}
          onClick={toggleUiTheme}
          data-testid="theme-toggle"
          className="relative inline-flex h-[32px] w-[58px] shrink-0 items-center justify-between rounded-full border border-black/[0.08] bg-[#F5F5F7] p-[3px] transition-colors hover:border-black/[0.16] dark:border-white/[0.10] dark:bg-[#1C1C1E] dark:hover:border-white/[0.20]"
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-[3px] h-[24px] w-[24px] translate-x-0 rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.14)] transition-transform duration-200 ease-out dark:translate-x-[26px] dark:bg-[#3A3A3C] dark:shadow-[0_1px_4px_rgba(0,0,0,0.45)]"
          />
          <span className="relative z-10 flex h-[24px] w-[24px] items-center justify-center text-[#1D1D1F] transition-colors dark:text-[#6E6E73]">
            <SunGlyph className="h-[13.5px] w-[13.5px]" />
          </span>
          <span className="relative z-10 flex h-[24px] w-[24px] items-center justify-center text-[#86868B] transition-colors dark:text-[#F5F5F7]">
            <MoonGlyph className="h-[13px] w-[13px]" />
          </span>
        </button>
      </header>

      {/* Centered Frosted Glass Auth Card */}
      <main className="relative z-10 flex flex-1 flex-col items-center justify-center px-5 pb-12 pt-2">
        <div className="apple-enter w-full max-w-[432px]">
          <div className="overflow-hidden rounded-[26px] border border-black/[0.08] bg-white/85 p-7 shadow-[0_24px_64px_-16px_rgba(0,0,0,0.10),0_2px_10px_rgba(0,0,0,0.03)] backdrop-blur-2xl sm:p-8 dark:border-white/[0.10] dark:bg-[#141416]/90 dark:shadow-[0_28px_72px_-16px_rgba(0,0,0,0.75)]">
            {/* Brand Emblem & Heading */}
            <div className="mb-6 text-center">
              <div className="mx-auto mb-3.5 flex h-12 w-12 items-center justify-center rounded-[15px] border border-black/[0.07] bg-[#F5F5F7] shadow-[0_2px_8px_rgba(0,0,0,0.04)] dark:border-white/[0.10] dark:bg-[#1C1C1E] dark:shadow-none">
                <BrandPrismLogo className="h-7 w-7" />
              </div>
              <h1 className="text-[22px] font-semibold tracking-[-0.025em] text-[#1D1D1F] dark:text-[#F5F5F7]">
                {isFirstSetup
                  ? '初始化管理员账号'
                  : effectiveMode === 'register'
                    ? '创建幻构账号'
                    : isAdminOnlyClosed
                      ? '管理员登录'
                      : '登录幻构 · SlideCraft'}
              </h1>
              <p className="mt-1.5 text-[13px] text-[#6E6E73] dark:text-[#A1A1A6]">
                {isAdminOnlyClosed && isGuestByok
                  ? '管理员身份验证 · 普通访客可免登录使用游客模式'
                  : '杂志级原生可编辑演示文稿引擎'}
              </p>
            </div>

            {loadingAuth || redirecting ? (
              <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-[13px] text-[#6E6E73] dark:text-[#A1A1A6]">
                <Loader2 className="h-5 w-5 animate-spin text-[#0071E3] dark:text-[#0A84FF]" />
                <span>{redirecting ? '正在进入工作台...' : '正在检查登录状态...'}</span>
              </div>
            ) : (
              <>
                {/* First-Time Setup Banner */}
                {isFirstSetup && (
                  <div
                    data-testid="first-setup-banner"
                    className="mb-5 flex items-start gap-2.5 rounded-[14px] border border-[#0071E3]/20 bg-[#0071E3]/[0.07] px-3.5 py-3 text-left dark:border-[#0A84FF]/30 dark:bg-[#0A84FF]/[0.14]"
                  >
                    <ShieldCheck
                      className="mt-0.5 h-4 w-4 shrink-0 text-[#0071E3] dark:text-[#409CFF]"
                      strokeWidth={1.9}
                    />
                    <div className="text-[12.5px] leading-relaxed">
                      <div className="font-semibold text-[#1D1D1F] dark:text-[#F5F5F7]">
                        首次使用：创建管理员账号
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[#6E6E73] dark:text-[#A1A1A6]">
                        首个注册的账号将自动拥有管理员权限，无需填写邀请码。
                      </p>
                    </div>
                  </div>
                )}

                {/* Segmented Login / Register Switcher */}
                {canRegister && (
                  <div
                    role="tablist"
                    aria-label="登录或注册"
                    className="mb-5 grid grid-cols-2 rounded-full border border-black/[0.07] bg-[#F5F5F7] p-1 dark:border-white/[0.09] dark:bg-[#1C1C1E]"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveMode === 'login'}
                      data-testid="auth-tab-login"
                      onClick={() => switchMode('login')}
                      className={`rounded-full py-1.5 text-[13px] transition-all ${
                        effectiveMode === 'login'
                          ? 'bg-white font-semibold text-[#1D1D1F] shadow-[0_1px_3px_rgba(0,0,0,0.08)] dark:bg-[#2C2C2E] dark:text-[#F5F5F7] dark:shadow-none'
                          : 'font-medium text-[#6E6E73] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]'
                      }`}
                    >
                      登录
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveMode === 'register'}
                      data-testid="auth-tab-register"
                      onClick={() => switchMode('register')}
                      className={`rounded-full py-1.5 text-[13px] transition-all ${
                        effectiveMode === 'register'
                          ? 'bg-white font-semibold text-[#1D1D1F] shadow-[0_1px_3px_rgba(0,0,0,0.08)] dark:bg-[#2C2C2E] dark:text-[#F5F5F7] dark:shadow-none'
                          : 'font-medium text-[#6E6E73] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:text-[#F5F5F7]'
                      }`}
                    >
                      {isFirstSetup ? '创建管理员' : '注册'}
                    </button>
                  </div>
                )}

                {/* Error Alert Banner */}
                {errorMsg && (
                  <div
                    role="alert"
                    data-testid="auth-error"
                    className="mb-4 flex items-start gap-2 rounded-[12px] border border-rose-500/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-rose-700 dark:border-rose-400/25 dark:bg-rose-500/[0.14] dark:text-rose-300"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.85} />
                    <span>{errorMsg}</span>
                  </div>
                )}

                {/* Auth Form */}
                <form
                  data-testid="auth-form"
                  onSubmit={handleSubmit}
                  noValidate
                  className="space-y-4"
                >
                  <div>
                    <label
                      htmlFor="auth-username"
                      className="mb-1.5 block text-[12.5px] font-medium text-[#1D1D1F] dark:text-[#E5E5EA]"
                    >
                      账号（用户名或邮箱）
                    </label>
                    <div className="relative">
                      <User
                        className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#86868B] dark:text-[#6E6E73]"
                        strokeWidth={1.75}
                      />
                      <input
                        id="auth-username"
                        type="text"
                        autoComplete="username"
                        autoCapitalize="none"
                        spellCheck={false}
                        data-testid="auth-username-input"
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder={
                          effectiveMode === 'register'
                            ? '例如 admin 或 name@example.com'
                            : '输入用户名或邮箱'
                        }
                        className={INPUT_CLS}
                      />
                    </div>
                  </div>

                  {effectiveMode === 'register' && (
                    <div>
                      <label
                        htmlFor="auth-displayname"
                        className="mb-1.5 block text-[12.5px] font-medium text-[#1D1D1F] dark:text-[#E5E5EA]"
                      >
                        昵称 / 显示名称
                        <span className="ml-1 font-normal text-[#86868B] dark:text-[#6E6E73]">
                          （选填）
                        </span>
                      </label>
                      <div className="relative">
                        <Sparkles
                          className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#86868B] dark:text-[#6E6E73]"
                          strokeWidth={1.75}
                        />
                        <input
                          id="auth-displayname"
                          type="text"
                          autoComplete="nickname"
                          data-testid="auth-displayname-input"
                          value={displayName}
                          onChange={(e) => setDisplayName(e.target.value)}
                          placeholder="在工作台右上角展示的名称"
                          className={INPUT_CLS}
                        />
                      </div>
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="auth-password"
                      className="mb-1.5 block text-[12.5px] font-medium text-[#1D1D1F] dark:text-[#E5E5EA]"
                    >
                      密码
                      {effectiveMode === 'register' && (
                        <span className="ml-1 font-normal text-[#86868B] dark:text-[#6E6E73]">
                          （至少 8 位）
                        </span>
                      )}
                    </label>
                    <div className="relative">
                      <Lock
                        className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#86868B] dark:text-[#6E6E73]"
                        strokeWidth={1.75}
                      />
                      <input
                        id="auth-password"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete={
                          effectiveMode === 'register' ? 'new-password' : 'current-password'
                        }
                        data-testid="auth-password-input"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={
                          effectiveMode === 'register' ? '请设置至少 8 位安全密码' : '输入登录密码'
                        }
                        className={`${INPUT_CLS} pr-10`}
                      />
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-label={showPassword ? '隐藏密码' : '显示密码'}
                        onClick={() => setShowPassword((prev) => !prev)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-1 text-[#86868B] transition hover:text-[#1D1D1F] dark:text-[#6E6E73] dark:hover:text-[#F5F5F7]"
                      >
                        {showPassword ? (
                          <EyeOff className="h-4 w-4" strokeWidth={1.75} />
                        ) : (
                          <Eye className="h-4 w-4" strokeWidth={1.75} />
                        )}
                      </button>
                    </div>
                  </div>

                  {effectiveMode === 'register' && needsInviteCode && (
                    <div>
                      <label
                        htmlFor="auth-invite"
                        className="mb-1.5 block text-[12.5px] font-medium text-[#1D1D1F] dark:text-[#E5E5EA]"
                      >
                        邀请码
                      </label>
                      <div className="relative">
                        <KeyRound
                          className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#86868B] dark:text-[#6E6E73]"
                          strokeWidth={1.75}
                        />
                        <input
                          id="auth-invite"
                          type="text"
                          autoComplete="off"
                          data-testid="auth-invite-input"
                          value={inviteCode}
                          onChange={(e) => setInviteCode(e.target.value)}
                          placeholder="请输入管理员提供的邀请码"
                          className={INPUT_CLS}
                        />
                      </div>
                    </div>
                  )}

                  <button
                    type="submit"
                    data-testid="auth-submit-btn"
                    disabled={submitting || Boolean(authInfo?.misconfigured)}
                    className="mt-2 inline-flex h-[44px] w-full items-center justify-center gap-2 rounded-full bg-[#0071E3] px-5 text-[14.5px] font-medium text-white shadow-[0_2px_12px_rgba(0,113,227,0.32)] transition hover:bg-[#0077ED] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-55 dark:bg-[#0A84FF] dark:shadow-[0_2px_14px_rgba(10,132,255,0.35)] dark:hover:bg-[#2997FF]"
                  >
                    {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                    <span>
                      {submitting
                        ? effectiveMode === 'register'
                          ? '正在创建账号...'
                          : '正在验证登录...'
                        : isFirstSetup && effectiveMode === 'register'
                          ? '创建管理员账号并进入'
                          : effectiveMode === 'register'
                            ? '注册并进入工作台'
                            : '登录'}
                    </span>
                  </button>
                </form>

                {!canRegister && !isGuestByok && (
                  <p className="mt-4 text-center text-[12px] text-[#6E6E73] dark:text-[#A1A1A6]">
                    当前已关闭公开注册，如需账号请联系系统管理员开通
                  </p>
                )}

                {isGuestByok && (
                  <div className="mt-4 flex justify-center">
                    <a
                      href="/"
                      data-testid="guest-return-link"
                      className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-medium text-[#6E6E73] transition-colors hover:bg-black/[0.04] hover:text-[#1D1D1F] dark:text-[#A1A1A6] dark:hover:bg-white/[0.06] dark:hover:text-[#F5F5F7]"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.8} />
                      <span>返回工作台（游客模式）</span>
                    </a>
                  </div>
                )}
              </>
            )}
          </div>

          <p className="mt-5 text-center text-[11.5px] text-[#86868B] dark:text-[#6E6E73]">
            {isGuestByok
              ? '游客使用自有 API Key 并在独立临时空间隔离存储，管理员数据永久独立保存'
              : '每位成员的演示文稿、企业母版与个人模型密钥均独立隔离存储'}
          </p>
        </div>
      </main>
    </div>
  );
}
