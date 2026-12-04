import { NextRequest, NextResponse } from 'next/server';
import { getAuthSecret, type UserRole } from '@/lib/auth/config';
import { buildMisconfiguredResponse, requireAdmin } from '@/lib/auth/guard';
import { assertSameOrigin } from '@/lib/auth/rate-limit';
import { createSessionToken, setSessionCookie } from '@/lib/auth/session';
import {
  createUser,
  listUsers,
  toPublicUser,
  updateUserByAdmin,
  UserStoreError,
} from '@/lib/auth/user-store';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const users = await listUsers();
  return NextResponse.json(
    { users },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(req: NextRequest) {
  const originErr = assertSameOrigin(req);
  if (originErr) return originErr;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  let body: {
    username?: unknown;
    displayName?: unknown;
    password?: unknown;
    role?: unknown;
  };
  try {
    body = (await req.json()) as {
      username?: unknown;
      displayName?: unknown;
      password?: unknown;
      role?: unknown;
    };
  } catch {
    return NextResponse.json(
      { error: '请求体格式无效', code: 'INVALID_BODY' },
      { status: 400 },
    );
  }

  const username = typeof body.username === 'string' ? body.username : '';
  const displayName = typeof body.displayName === 'string' ? body.displayName : undefined;
  const password = typeof body.password === 'string' ? body.password : '';
  const role: UserRole = body.role === 'admin' ? 'admin' : 'user';

  try {
    const created = await createUser({
      username,
      displayName,
      password,
      role,
      firstUserAutoAdmin: false,
    });
    return NextResponse.json(
      { ok: true, user: toPublicUser(created) },
      { status: 201 },
    );
  } catch (err) {
    if (err instanceof UserStoreError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    const message = err instanceof Error ? err.message : '创建用户失败';
    return NextResponse.json({ error: message, code: 'CREATE_USER_FAILED' }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const originErr = assertSameOrigin(req);
  if (originErr) return originErr;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;
  if (!auth.user) {
    return NextResponse.json(
      { error: '仅管理员可执行此操作', code: 'ADMIN_REQUIRED' },
      { status: 403 },
    );
  }

  let body: {
    userId?: unknown;
    id?: unknown;
    disabled?: unknown;
    password?: unknown;
    displayName?: unknown;
    role?: unknown;
  };
  try {
    body = (await req.json()) as {
      userId?: unknown;
      id?: unknown;
      disabled?: unknown;
      password?: unknown;
      displayName?: unknown;
      role?: unknown;
    };
  } catch {
    return NextResponse.json(
      { error: '请求体格式无效', code: 'INVALID_BODY' },
      { status: 400 },
    );
  }

  const targetUserId =
    typeof body.userId === 'string' && body.userId.trim()
      ? body.userId.trim()
      : typeof body.id === 'string' && body.id.trim()
        ? body.id.trim()
        : '';
  if (!targetUserId) {
    return NextResponse.json(
      { error: '缺少目标用户 ID', code: 'MISSING_USER_ID' },
      { status: 400 },
    );
  }

  const disabled = typeof body.disabled === 'boolean' ? body.disabled : undefined;
  const password =
    typeof body.password === 'string' && body.password.length > 0
      ? body.password
      : undefined;
  const displayName = typeof body.displayName === 'string' ? body.displayName : undefined;
  const role: UserRole | undefined =
    body.role === 'admin' || body.role === 'user' ? body.role : undefined;

  if (
    disabled === undefined &&
    password === undefined &&
    displayName === undefined &&
    role === undefined
  ) {
    return NextResponse.json(
      { error: '未提供可更新的字段', code: 'NO_CHANGES' },
      { status: 400 },
    );
  }

  try {
    const updated = await updateUserByAdmin(auth.user.id, targetUserId, {
      disabled,
      password,
      displayName,
      role,
    });
    const res = NextResponse.json(
      { ok: true, user: toPublicUser(updated) },
      { status: 200 },
    );

    // If admin updated their own password or role, refresh their active session cookie
    if (updated.id === auth.user.id && (password || role)) {
      const secret = getAuthSecret();
      if (!secret) {
        return buildMisconfiguredResponse();
      }
      const freshToken = createSessionToken(
        {
          sub: updated.id,
          u: updated.username,
          r: updated.role,
          v: updated.tokenVersion,
        },
        secret,
      );
      setSessionCookie(res, freshToken, req);
    }

    return res;
  } catch (err) {
    if (err instanceof UserStoreError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    const message = err instanceof Error ? err.message : '更新用户失败';
    return NextResponse.json({ error: message, code: 'UPDATE_USER_FAILED' }, { status: 500 });
  }
}
