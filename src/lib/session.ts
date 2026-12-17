import { jwtVerify, SignJWT } from 'jose';

export const AUTH_SESSION_COOKIE = 'wib_session';
export const AUTH_SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

export type AppRole = 'pelanggan' | 'capster';

export interface AppSession {
  userId: string;
  role: AppRole;
  capsterId?: string;
}

function getAuthSecret(): Uint8Array {
  const secret = process.env.AUTH_SECRET;
  if (!secret || new TextEncoder().encode(secret).length < 32) {
    throw new Error('AUTH_SECRET harus diatur dan memiliki minimal 32 byte.');
  }
  return new TextEncoder().encode(secret);
}

export async function createAppSession(session: AppSession): Promise<string> {
  return new SignJWT({
    role: session.role,
    ...(session.capsterId ? { capsterId: session.capsterId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(session.userId)
    .setIssuedAt()
    .setExpirationTime(`${AUTH_SESSION_MAX_AGE_SECONDS}s`)
    .sign(getAuthSecret());
}

export async function verifyAppSession(
  token?: string
): Promise<AppSession | null> {
  if (!token) return null;
  const secret = getAuthSecret();

  try {
    const { payload } = await jwtVerify(token, secret, {
      algorithms: ['HS256'],
    });
    if (
      typeof payload.sub !== 'string' ||
      (payload.role !== 'pelanggan' && payload.role !== 'capster')
    ) {
      return null;
    }

    return {
      userId: payload.sub,
      role: payload.role,
      capsterId:
        typeof payload.capsterId === 'string' ? payload.capsterId : undefined,
    };
  } catch {
    return null;
  }
}

export function getAuthCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    maxAge: AUTH_SESSION_MAX_AGE_SECONDS,
  };
}
