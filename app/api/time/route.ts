import { NextResponse } from 'next/server';
import {
  getOperationalSessionKey,
  getWibParts,
} from '@/lib/barbershop-config';

export const dynamic = 'force-dynamic';

export async function GET() {
  const serverNowMs = Date.now();
  const parts = getWibParts(serverNowMs);
  return NextResponse.json(
    {
      ok: true,
      serverNowMs,
      dateStr: parts.dateStr,
      hhmm: parts.hhmm,
      hhDotMm: parts.hhDotMm,
      operationalDayKey: getOperationalSessionKey(serverNowMs),
    },
    {
      headers: {
        'Cache-Control': 'no-store, max-age=0',
      },
    }
  );
}
