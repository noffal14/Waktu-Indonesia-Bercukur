import { createHmac } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { authLoginAttempts, capsters, users } from './schema';
import { db } from './db';
import { AUTH_SESSION_COOKIE, verifyAppSession } from './session';

const LOGIN_ATTEMPT_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  username?: string | null;
  whatsapp: string | null;
  favoriteCapsterId: string | null;
  role: 'pelanggan' | 'capster';
  createdAt: Date;
  capsterId?: string;
}

export async function getCurrentUser(request: Request): Promise<AuthUser | null> {
  const token = request.headers
    .get('cookie')
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${AUTH_SESSION_COOKIE}=`))
    ?.slice(AUTH_SESSION_COOKIE.length + 1);
  const session = await verifyAppSession(
    token
  );
  if (!session) return null;

  const [user] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      username: users.username,
      whatsapp: users.whatsapp,
      favoriteCapsterId: users.favoriteCapsterId,
      role: users.role,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.id, session.userId))
    .limit(1);

  if (!user || user.role !== session.role) return null;
  if (user.role === 'pelanggan') return user;

  const [capster] = await db
    .select({ id: capsters.id })
    .from(capsters)
    .where(eq(capsters.userId, user.id))
    .limit(1);
  if (!capster) return null;

  return { ...user, capsterId: capster.id };
}

export const getRequestUser = getCurrentUser;

function hashRateLimitKey(type: 'email' | 'username' | 'ip', value: string): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret || new TextEncoder().encode(secret).length < 32) {
    throw new Error('AUTH_SECRET harus diatur dan memiliki minimal 32 byte.');
  }
  return createHmac('sha256', secret).update(`${type}:${value}`).digest('hex');
}

export function getLoginRateLimitKeys(
  identifier: string,
  ip: string,
  identifierType: 'email' | 'username' = 'email'
): string[] {
  return [
    hashRateLimitKey(identifierType, identifier),
    hashRateLimitKey('ip', ip || 'unknown'),
  ];
}

export async function isLoginRateLimited(keys: string[]): Promise<boolean> {
  const rows = await db
    .select({
      failedAttempts: authLoginAttempts.failedAttempts,
      windowStartedAt: authLoginAttempts.windowStartedAt,
    })
    .from(authLoginAttempts)
    .where(inArray(authLoginAttempts.key, keys));
  const windowStart = Date.now() - LOGIN_WINDOW_MS;

  return rows.some(
    (row) =>
      row.failedAttempts >= LOGIN_ATTEMPT_LIMIT &&
      row.windowStartedAt.getTime() > windowStart
  );
}

export async function recordFailedLogin(keys: string[]): Promise<void> {
  const now = new Date();
  const expiredBefore = new Date(now.getTime() - LOGIN_WINDOW_MS);

  await db
    .insert(authLoginAttempts)
    .values(
      keys.map((key) => ({
        key,
        failedAttempts: 1,
        windowStartedAt: now,
        updatedAt: now,
      }))
    )
    .onConflictDoUpdate({
      target: authLoginAttempts.key,
      set: {
        failedAttempts: sql`CASE WHEN ${authLoginAttempts.windowStartedAt} <= ${expiredBefore} THEN 1 ELSE ${authLoginAttempts.failedAttempts} + 1 END`,
        windowStartedAt: sql`CASE WHEN ${authLoginAttempts.windowStartedAt} <= ${expiredBefore} THEN ${now} ELSE ${authLoginAttempts.windowStartedAt} END`,
        updatedAt: now,
      },
    });
}

export async function clearLoginAttempts(keys: string[]): Promise<void> {
  await db
    .delete(authLoginAttempts)
    .where(
      and(
        inArray(authLoginAttempts.key, keys),
        sql`${authLoginAttempts.failedAttempts} > 0`
      )
    );
}

export function getRequestIp(request: Request): string {
  const forwardedFor = request.headers.get('x-forwarded-for');
  if (forwardedFor) return forwardedFor.split(',')[0]?.trim() || 'unknown';
  return request.headers.get('x-real-ip')?.trim() || 'unknown';
}

export function isUniqueViolation(error: unknown): boolean {
  const seen = new Set<object>();
  let current = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if ('code' in current && current.code === '23505') return true;
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}

export function toPublicAuthUser(user: AuthUser) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    ...(user.username ? { username: user.username } : {}),
    whatsapp: user.whatsapp,
    capsterFavoritId: user.favoriteCapsterId,
    role: user.role,
    createdAt: user.createdAt.toISOString(),
    ...(user.capsterId ? { capsterId: user.capsterId } : {}),
  };
}
