import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/src/lib/auth-api';
import { openCapsterSession } from '@/lib/server/capster-session';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!user) {
    return NextResponse.json(
      { ok: false, errorCode: 'UNAUTHORIZED', message: 'Sesi login tidak valid.' },
      { status: 401 }
    );
  }
  let body: { sessionId?: string; deviceInfo?: string } = {};
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Payload sesi tidak valid.' },
      { status: 400 }
    );
  }
  const sessionId = (
    body.sessionId || request.headers.get('x-capster-session-id') || ''
  ).trim();
  if (!sessionId) {
    return NextResponse.json(
      { ok: false, errorCode: 'VALIDATION_ERROR', message: 'ID sesi capster wajib disertakan.' },
      { status: 400 }
    );
  }
  try {
    const result = await openCapsterSession(
      user,
      sessionId,
      String(body.deviceInfo || 'Perangkat Web').slice(0, 180)
    );
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, errorCode: result.code, message: result.message },
        { status: result.status }
      );
    }
    return NextResponse.json({ ok: true, data: { capsterId: result.capsterId } });
  } catch (error) {
    console.error('[capster/session] Failed to open Neon session:', error);
    return NextResponse.json(
      { ok: false, errorCode: 'SERVER_ERROR', message: 'Gagal membuka sesi capster.' },
      { status: 500 }
    );
  }
}
