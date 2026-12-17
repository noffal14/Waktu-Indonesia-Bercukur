import { NextRequest, NextResponse } from 'next/server';
import { expireLateBookingsAndQueues } from '@/lib/server/neon-mutations';
import {
  requireCapsterSession,
  touchCapsterSession,
} from '@/lib/server/capster-session';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  let body: { sessionId?: string } = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const check = await requireCapsterSession(request, body.sessionId);
  if (!check.ok) {
    return NextResponse.json(
      { ok: false, errorCode: check.code, message: check.message },
      { status: check.status }
    );
  }
  try {
    const updated = await touchCapsterSession(
      check.user.capsterId!,
      check.sessionId
    );
    if (!updated) {
      return NextResponse.json(
        { ok: false, errorCode: 'SESSION_CONFLICT', message: 'Sesi capster telah berakhir.' },
        { status: 401 }
      );
    }
    await expireLateBookingsAndQueues(Date.now());
    return NextResponse.json({ ok: true, serverNowMs: Date.now() });
  } catch (error) {
    console.error('[capster/heartbeat] Failed to update session:', error);
    return NextResponse.json(
      { ok: false, errorCode: 'SERVER_ERROR', message: 'Gagal memperbarui sesi capster.' },
      { status: 500 }
    );
  }
}
