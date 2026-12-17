import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/src/lib/auth-api';
import { closeCapsterSession } from '@/lib/server/capster-session';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!user) {
    return NextResponse.json(
      { ok: false, message: 'Sesi login tidak valid.' },
      { status: 401 }
    );
  }
  if (user.role !== 'capster' || !user.capsterId) {
    return NextResponse.json(
      { ok: false, message: 'Hanya capster yang dapat menutup sesi ini.' },
      { status: 403 }
    );
  }
  let body: { sessionId?: string } = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const sessionId = (
    body.sessionId || request.headers.get('x-capster-session-id') || ''
  ).trim();
  if (sessionId) await closeCapsterSession(user.capsterId, sessionId);
  return NextResponse.json({ ok: true });
}
