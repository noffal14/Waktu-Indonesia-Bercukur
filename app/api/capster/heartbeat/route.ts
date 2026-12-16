import { NextRequest, NextResponse } from 'next/server';
import { expireLateBookingsAndQueues } from '@/lib/server/barber-mutations';
import {
  CAPSTER_DOC_ID,
  getAdminDb,
  verifyCapsterSessionRequest,
} from '@/lib/server/firebase-admin';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  let body: { sessionId?: string } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const check = await verifyCapsterSessionRequest(req, body.sessionId);
  if (!check.ok) {
    return NextResponse.json(
      {
        ok: false,
        errorCode: check.code,
        message: check.message,
      },
      { status: check.status }
    );
  }

  const now = Date.now();
  try {
    const db = getAdminDb();
    await db
      .collection('capsterSessions')
      .doc(CAPSTER_DOC_ID)
      .set({ lastSeen: now }, { merge: true });

    await expireLateBookingsAndQueues(now).catch(() => {});

    return NextResponse.json({
      ok: true,
      serverNowMs: now,
    });
  } catch (err) {
    console.error('[Capster Heartbeat] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: 'Gagal memperbarui heartbeat sesi.',
      },
      { status: 500 }
    );
  }
}
