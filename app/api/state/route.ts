import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/src/lib/auth-api';
import { requireCapsterSession } from '@/lib/server/capster-session';
import { getBarberRealtimeState } from '@/lib/server/neon-state';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (user?.role === 'capster') {
      const sessionCheck = await requireCapsterSession(request);
      if (!sessionCheck.ok) {
        return NextResponse.json(
          {
            ok: false,
            errorCode: sessionCheck.code,
            message: sessionCheck.message,
          },
          {
            status: sessionCheck.status,
            headers: { 'Cache-Control': 'no-store' },
          }
        );
      }
    }
    const state = await getBarberRealtimeState(user);
    return NextResponse.json(
      { ok: true, data: state },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('[api/state] Failed to load Neon state:', error);
    return NextResponse.json(
      { ok: false, message: 'Gagal memuat data barbershop.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
