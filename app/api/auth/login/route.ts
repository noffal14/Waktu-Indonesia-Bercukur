import { randomBytes } from 'node:crypto';
import { compare, hash } from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';
import {
  clearLoginAttempts,
  getLoginRateLimitKeys,
  getRequestIp,
  isLoginRateLimited,
  recordFailedLogin,
  toPublicAuthUser,
} from '@/src/lib/auth-api';
import { db } from '@/src/lib/db';
import { capsters, users } from '@/src/lib/schema';
import {
  AUTH_SESSION_COOKIE,
  createAppSession,
  getAuthCookieOptions,
} from '@/src/lib/session';

export const dynamic = 'force-dynamic';

const dummyPasswordHash = hash(randomBytes(32).toString('hex'), 12);
const INVALID_CREDENTIALS = 'Email atau password salah.';

export async function POST(request: NextRequest) {
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json(
      { ok: false, message: INVALID_CREDENTIALS },
      { status: 401 }
    );
  }

  const payload = body as Record<string, unknown>;
  const email =
    typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const password =
    typeof payload.password === 'string' ? payload.password : '';
  const requestedRole = payload.role;
  const role =
    requestedRole === 'capster' || requestedRole === 'pelanggan'
      ? requestedRole
      : 'pelanggan';
  const validRole =
    requestedRole === undefined ||
    requestedRole === 'capster' ||
    requestedRole === 'pelanggan';
  const validEmail =
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 160;
  const rateLimitKeys = getLoginRateLimitKeys(email, getRequestIp(request));

  try {
    if (await isLoginRateLimited(rateLimitKeys)) {
      return NextResponse.json(
        {
          ok: false,
          message: 'Terlalu banyak percobaan gagal. Coba lagi dalam 15 menit.',
        },
        { status: 429 }
      );
    }

    const [user] = validEmail
      ? await db
          .select()
          .from(users)
          .where(eq(users.email, email))
          .limit(1)
      : [];
    const hashToCompare = user?.passwordHash || (await dummyPasswordHash);
    const passwordMatches = await compare(password || ' ', hashToCompare);
    let capsterId: string | undefined;

    if (user?.role === 'capster') {
      const [capster] = await db
        .select({ id: capsters.id })
        .from(capsters)
        .where(eq(capsters.userId, user.id))
        .limit(1);
      capsterId = capster?.id;
    }

    if (
      !user ||
      !validRole ||
      user.role !== role ||
      !passwordMatches ||
      (role === 'capster' && !capsterId)
    ) {
      await recordFailedLogin(rateLimitKeys);
      return NextResponse.json(
        { ok: false, message: INVALID_CREDENTIALS },
        { status: 401 }
      );
    }

    await clearLoginAttempts(rateLimitKeys);
    const sessionToken = await createAppSession({
      userId: user.id,
      role: user.role,
      capsterId,
    });
    const response = NextResponse.json({
      ok: true,
      user: toPublicAuthUser({ ...user, capsterId }),
    });
    response.cookies.set(
      AUTH_SESSION_COOKIE,
      sessionToken,
      getAuthCookieOptions()
    );

    return response;
  } catch (error) {
    console.error('[auth/login] Request failed:', error);
    return NextResponse.json(
      { ok: false, message: 'Login gagal. Coba lagi.' },
      { status: 500 }
    );
  }
}
