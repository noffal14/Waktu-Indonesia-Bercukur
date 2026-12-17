import { and, eq } from 'drizzle-orm';
import { capsterSessions } from '@/src/lib/schema';
import { db } from '@/src/lib/db';
import { getCurrentUser, type AuthUser } from '@/src/lib/auth-api';

export const CAPSTER_SESSION_TTL_MS = 90_000;

type CapsterSessionCheck =
  | { ok: true; user: AuthUser; sessionId: string }
  | { ok: false; status: number; code: string; message: string };

export async function requireCapsterSession(
  request: Request,
  overrideSessionId?: string
): Promise<CapsterSessionCheck> {
  const user = await getCurrentUser(request);
  if (!user) {
    return {
      ok: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: 'Sesi login tidak valid atau telah kedaluwarsa.',
    };
  }
  if (user.role !== 'capster' || !user.capsterId) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'Akses ditolak: hanya akun capster yang diizinkan.',
    };
  }
  const sessionId = (
    overrideSessionId || request.headers.get('x-capster-session-id') || ''
  ).trim();
  if (!sessionId) {
    return {
      ok: false,
      status: 403,
      code: 'SESSION_REQUIRED',
      message: 'ID sesi aktif capster tidak ditemukan.',
    };
  }
  const [session] = await db
    .select()
    .from(capsterSessions)
    .where(eq(capsterSessions.capsterId, user.capsterId))
    .limit(1);
  if (!session || session.sessionId !== sessionId) {
    return {
      ok: false,
      status: 401,
      code: 'SESSION_CONFLICT',
      message: 'Sesi berakhir karena akun masuk di perangkat lain',
    };
  }
  if (Date.now() - session.lastSeen.getTime() > CAPSTER_SESSION_TTL_MS) {
    return {
      ok: false,
      status: 401,
      code: 'SESSION_EXPIRED',
      message: 'Sesi capster kedaluwarsa karena tidak ada aktivitas.',
    };
  }
  return { ok: true, user, sessionId };
}

export async function openCapsterSession(
  user: AuthUser,
  sessionId: string,
  deviceInfo: string
): Promise<
  | { ok: true; capsterId: string }
  | { ok: false; status: number; code: string; message: string }
> {
  if (user.role !== 'capster' || !user.capsterId) {
    return {
      ok: false,
      status: 403,
      code: 'UNAUTHORIZED',
      message: 'Akun ini bukan akun capster.',
    };
  }
  const now = new Date();
  return db.transaction(async (tx) => {
    await tx
      .insert(capsterSessions)
      .values({
        capsterId: user.capsterId!,
        sessionId,
        deviceInfo,
        loginAt: now,
        lastSeen: now,
      })
      .onConflictDoNothing();
    const [existing] = await tx
      .select()
      .from(capsterSessions)
      .where(eq(capsterSessions.capsterId, user.capsterId!))
      .for('update')
      .limit(1);
    if (!existing) throw new Error('Sesi capster gagal dibuat.');
    const expired =
      now.getTime() - existing.lastSeen.getTime() > CAPSTER_SESSION_TTL_MS;
    if (existing.sessionId !== sessionId && !expired) {
      return {
        ok: false,
        status: 409,
        code: 'SESSION_CONFLICT',
        message:
          'Akun capster sedang aktif di perangkat lain. Keluar dari perangkat tersebut terlebih dahulu.',
      };
    }
    await tx
      .update(capsterSessions)
      .set({
        sessionId,
        deviceInfo: deviceInfo.slice(0, 180),
        loginAt:
          existing.sessionId === sessionId && !expired
            ? existing.loginAt
            : now,
        lastSeen: now,
      })
      .where(eq(capsterSessions.capsterId, user.capsterId!));
    return { ok: true, capsterId: user.capsterId! };
  });
}

export async function touchCapsterSession(
  capsterId: string,
  sessionId: string
): Promise<boolean> {
  const updated = await db
    .update(capsterSessions)
    .set({ lastSeen: new Date() })
    .where(
      and(
        eq(capsterSessions.capsterId, capsterId),
        eq(capsterSessions.sessionId, sessionId)
      )
    )
    .returning({ capsterId: capsterSessions.capsterId });
  return updated.length > 0;
}

export async function closeCapsterSession(
  capsterId: string,
  sessionId: string
): Promise<void> {
  await db
    .delete(capsterSessions)
    .where(
      and(
        eq(capsterSessions.capsterId, capsterId),
        eq(capsterSessions.sessionId, sessionId)
      )
    );
}
