import { NextRequest, NextResponse } from 'next/server';
import { retryPendingSheetSyncs } from '@/lib/server/neon-mutations';
import { requireCapsterSession } from '@/lib/server/capster-session';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const sessionCheck = await requireCapsterSession(req);
  if (!sessionCheck.ok) {
    return NextResponse.json(
      {
        ok: false,
        errorCode: sessionCheck.code,
        message: sessionCheck.message,
      },
      { status: sessionCheck.status }
    );
  }

  try {
    const result = await retryPendingSheetSyncs();
    return NextResponse.json({
      ok: true,
      ...result,
    });
  } catch (err) {
    console.error('[API /capster/sheet/retry] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        message: 'Gagal melakukan sinkronisasi ulang ke Google Spreadsheet.',
      },
      { status: 500 }
    );
  }
}
