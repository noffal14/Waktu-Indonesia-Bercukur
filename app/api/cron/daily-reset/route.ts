import { NextRequest, NextResponse } from 'next/server';
import { runDailyReset } from '@/lib/server/barber-mutations';
import { verifyCronSecret } from '@/lib/server/firebase-admin';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  if (!verifyCronSecret(req)) {
    return NextResponse.json(
      { ok: false, message: 'Unauthorized cron request.' },
      { status: 401 }
    );
  }

  try {
    const result = await runDailyReset(Date.now());
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error('[Cron] daily-reset gagal:', err);
    return NextResponse.json(
      { ok: false, message: 'Gagal menjalankan reset harian.' },
      { status: 500 }
    );
  }
}
