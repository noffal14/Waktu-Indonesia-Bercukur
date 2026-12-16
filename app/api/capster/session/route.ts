import { NextRequest, NextResponse } from 'next/server';
import {
  CAPSTER_DOC_ID,
  CAPSTER_SESSION_TTL_MS,
  getAdminDb,
  verifyBearerToken,
} from '@/lib/server/firebase-admin';
import type { CapsterSessionDoc } from '@/lib/types';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const tokenCheck = await verifyBearerToken(req);
  if (!tokenCheck.ok) {
    return NextResponse.json(
      { ok: false, errorCode: 'UNAUTHORIZED', message: tokenCheck.message },
      { status: tokenCheck.status }
    );
  }

  if (tokenCheck.decoded.role !== 'capster') {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Akun ini bukan akun capster.',
      },
      { status: 403 }
    );
  }

  let body: { sessionId?: string; deviceInfo?: string } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const sessionId = (
    body.sessionId ||
    req.headers.get('x-capster-session-id') ||
    ''
  ).trim();

  if (!sessionId) {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'ID sesi capster wajib disertakan.',
      },
      { status: 400 }
    );
  }

  const deviceInfo = String(body.deviceInfo || 'Perangkat Web').slice(0, 180);
  const db = getAdminDb();
  const sessRef = db.collection('capsterSessions').doc(CAPSTER_DOC_ID);
  const now = Date.now();

  try {
    const result = await db.runTransaction<{
      ok: boolean;
      status: number;
      errorCode?: string;
      message?: string;
    }>(async (tx) => {
      const snap = await tx.get(sessRef);
      if (snap.exists) {
        const current = snap.data() as Partial<CapsterSessionDoc>;
        const isExpired =
          !current.lastSeen || now - current.lastSeen > CAPSTER_SESSION_TTL_MS;

        if (current.sessionId && current.sessionId !== sessionId && !isExpired) {
          return {
            ok: false,
            status: 409,
            errorCode: 'SESSION_CONFLICT',
            message:
              'Akun capster sedang aktif di perangkat lain. Keluar dari perangkat tersebut terlebih dahulu.',
          };
        }

        const loginAt =
          current.sessionId === sessionId && current.loginAt
            ? current.loginAt
            : now;

        tx.set(sessRef, {
          sessionId,
          deviceInfo,
          loginAt,
          lastSeen: now,
        });
        return { ok: true, status: 200 };
      }

      tx.set(sessRef, {
        sessionId,
        deviceInfo,
        loginAt: now,
        lastSeen: now,
      });
      return { ok: true, status: 200 };
    });

    return NextResponse.json(result, { status: result.status });
  } catch (err) {
    console.error('[Capster Session] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: 'Gagal mengunci sesi capster di server.',
      },
      { status: 500 }
    );
  }
}
