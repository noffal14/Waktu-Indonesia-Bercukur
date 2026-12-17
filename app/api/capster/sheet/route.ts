import { NextRequest, NextResponse } from 'next/server';
import { requireCapsterSession } from '@/lib/server/capster-session';
import { readCapsterSpreadsheetData } from '@/lib/server/sheets-service';
import { db } from '@/src/lib/db';
import { bookings, bookingServices, walkinQueue } from '@/src/lib/schema';
import { eq, inArray } from 'drizzle-orm';
import { mapBooking, mapServiceLines, mapWalkin } from '@/lib/server/neon-state';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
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

  const tanggal = req.nextUrl.searchParams.get('tanggal') || '';
  const search = req.nextUrl.searchParams.get('search') || '';

  try {
    const [sheetRes, bookingRows, walkinRows] = await Promise.all([
      readCapsterSpreadsheetData({ tanggal, search }),
      db.select().from(bookings),
      db.select().from(walkinQueue).where(eq(walkinQueue.status, 'Selesai')),
    ]);
    const bookingLines = bookingRows.length
      ? await db.select().from(bookingServices).where(
          inArray(bookingServices.bookingId, bookingRows.map((row) => row.id))
        )
      : [];

    let synced = 0;
    let pending = 0;
    let failed = 0;
    const failedItems: Array<{
      id: string;
      tipe: 'booking' | 'walkin';
      kode: string;
      nama: string;
      error?: string;
    }> = [];

    for (const row of bookingRows) {
      const b = mapBooking(
        row,
        mapServiceLines(bookingLines.filter((line) => line.bookingId === row.id))
      );
      const st = b.sheetSyncStatus || 'pending';
      if (st === 'synced') synced++;
      else if (st === 'failed') {
        failed++;
        failedItems.push({
          id: b.id,
          tipe: 'booking',
          kode: b.kodeTiket,
          nama: b.nama,
          error: b.sheetSyncError,
        });
      } else {
        pending++;
      }
    }

    for (const row of walkinRows) {
      const w = mapWalkin(row);
      const st = w.sheetSyncStatus || 'pending';
      if (st === 'synced') synced++;
      else if (st === 'failed') {
        failed++;
        failedItems.push({
          id: w.id,
          tipe: 'walkin',
          kode: w.nomorAntrean,
          nama: w.namaPelanggan || 'Tamu',
          error: w.sheetSyncError,
        });
      } else {
        pending++;
      }
    }

    return NextResponse.json({
      ...sheetRes,
      syncStats: {
        synced,
        pending,
        failed,
        failedItems,
      },
    });
  } catch (err) {
    console.error('[API /capster/sheet] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : 'Gagal membaca data Google Spreadsheet.',
      },
      { status: 500 }
    );
  }
}
