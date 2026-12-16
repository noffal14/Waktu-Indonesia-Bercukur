import { NextRequest, NextResponse } from 'next/server';
import {
  getAdminDb,
  verifyCapsterSessionRequest,
} from '@/lib/server/firebase-admin';
import { readCapsterSpreadsheetData } from '@/lib/server/sheets-service';
import type { DataAntreanWalkin, DataBooking } from '@/lib/types';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const sessionCheck = await verifyCapsterSessionRequest(req);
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
    const db = getAdminDb();
    const [sheetRes, bookingSnap, walkinSnap] = await Promise.all([
      readCapsterSpreadsheetData({ tanggal, search }),
      db.collection('bookingsPrivate').get(),
      db.collection('queuePrivate').where('status', '==', 'Selesai').get(),
    ]);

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

    for (const d of bookingSnap.docs) {
      const b = d.data() as DataBooking;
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

    for (const d of walkinSnap.docs) {
      const w = d.data() as DataAntreanWalkin;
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
