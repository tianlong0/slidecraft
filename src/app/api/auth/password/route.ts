import { NextRequest, NextResponse } from 'next/server';
import { getAuthSecret } from '@/lib/auth/config';
import { buildMisconfiguredResponse, requireAuth } from '@/lib/auth/guard';
import { assertSameOrigin } from '@/lib/auth/rate-limit';
import { createSessionToken, setSessionCookie } from '@/lib/auth/session';
import {
  changeUserPassword,
  toPublicUser,
  UserStoreError,
} from '@/lib/auth/user-store';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const originErr = assertSameOrigin(req);
  if (originErr) return originErr;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  if (!auth.authEnabled) {
    return NextResponse.json(
      { error: '当前未启用账号认证系统', code: 'AUTH_DISABLED' },
      { status: 403 },
    );
  }
  if (!auth.user || auth.isGuest) {
    return NextResponse.json(
      { error: '请先登录', code: 'AUTH_REQUIRED' },
      { status: 401 },
    );
  }

  const secret = getAuthSecret();
  if (!secret) {
    return buildMisconfiguredResponse();
  }

  let body: { currentPassword?: unknown; oldPassword?: unknown; newPassword?: unknown };
  try {
    body = (await req.json()) as {
      currentPassword?: unknown;
      oldPassword?: unknown;
      newPassword?: unknown;
    };
  } catch {
    return NextResponse.json(
      { error: '请求体格式无效', code: 'INVALID_BODY' },
      { status: 400 },
    );
  }

  const oldPassword =
    typeof body.currentPassword === 'string'
      ? body.currentPassword
      : typeof body.oldPassword === 'string'
        ? body.oldPassword
        : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

  if (!oldPassword || !newPassword) {
    return NextResponse.json(
      { error: '请输入当前密码和新密码', code: 'MISSING_FIELDS' },
      { status: 400 },
    );
  }

  if (oldPassword === newPassword) {
    return NextResponse.json(
      { error: '新密码不能与当前密码相同', code: 'PASSWORD_UNCHANGED' },
      { status: 400 },
    );
  }

  try {
    const updated = await changeUserPassword(auth.user.id, oldPassword, newPassword);
    const token = createSessionToken(
      {
        sub: updated.id,
        u: updated.username,
        r: updated.role,
        v: updated.tokenVersion,
      },
      secret,
    );

    const res = NextResponse.json(
      { ok: true, user: toPublicUser(updated) },
      { status: 200 },
    );
    setSessionCookie(res, token, req);
    return res;
  } catch (err) {
    if (err instanceof UserStoreError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    const message = err instanceof Error ? err.message : '修改密码失败';
    return NextResponse.json({ error: message, code: 'PASSWORD_CHANGE_FAILED' }, { status: 500 });
  }
}
