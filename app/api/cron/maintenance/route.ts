import { NextRequest, NextResponse } from 'next/server';
import {
  expireLateBookingsAndQueues,
  retryPendingSheetSyncs,
} from '@/lib/server/barber-mutations';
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
    const expiry = await expireLateBookingsAndQueues(Date.now(), { force: true });
    const sheets = await retryPendingSheetSyncs();
    return NextResponse.json({
      ok: true,
      expiry,
      sheets,
    });
  } catch (err) {
    console.error('[Cron] maintenance gagal:', err);
    return NextResponse.json(
      { ok: false, message: 'Gagal menjalankan maintenance harian.' },
      { status: 500 }
    );
  }
}
