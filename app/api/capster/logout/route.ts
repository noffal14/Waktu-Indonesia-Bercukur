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
      { ok: false, message: tokenCheck.message },
      { status: tokenCheck.status }
    );
  }
  if (tokenCheck.decoded.role !== 'capster') {
    return NextResponse.json(
      { ok: false, message: 'Hanya capster yang dapat menutup sesi ini.' },
      { status: 403 }
    );
  }

  let body: { sessionId?: string } = {};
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

  try {
    const db = getAdminDb();
    const sessRef = db.collection('capsterSessions').doc(CAPSTER_DOC_ID);
    const now = Date.now();

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessRef);
      if (!snap.exists) return;
      const data = snap.data() as Partial<CapsterSessionDoc>;
      const isExpired =
        !data.lastSeen || now - data.lastSeen > CAPSTER_SESSION_TTL_MS;
      if (!sessionId || data.sessionId === sessionId || isExpired) {
        tx.delete(sessRef);
      }
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[Capster Logout] Error:', err);
    return NextResponse.json(
      { ok: false, message: 'Gagal membersihkan sesi server.' },
      { status: 500 }
    );
  }
}
