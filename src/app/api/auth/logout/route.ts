import { NextRequest, NextResponse } from 'next/server';
import { getAccessMode, getLoginPath } from '@/lib/auth/config';
import { assertSameOrigin } from '@/lib/auth/rate-limit';
import { clearSessionCookie } from '@/lib/auth/session';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const originErr = assertSameOrigin(req);
  if (originErr) return originErr;

  const redirectTo = getAccessMode() === 'guest-byok' ? '/' : getLoginPath();
  const res = NextResponse.json({ ok: true, redirectTo }, { status: 200 });
  clearSessionCookie(res, req);
  return res;
}
