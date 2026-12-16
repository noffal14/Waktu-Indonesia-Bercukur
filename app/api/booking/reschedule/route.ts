import { NextRequest, NextResponse } from 'next/server';
import { rescheduleBookingServer } from '@/lib/server/barber-mutations';
import { verifyBearerToken } from '@/lib/server/firebase-admin';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const auth = await verifyBearerToken(req);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, errorCode: 'AUTH_REQUIRED', message: auth.message },
      { status: auth.status }
    );
  }
  if (auth.decoded.role === 'capster') {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Akun capster tidak dapat mengubah jadwal booking pelanggan.',
      },
      { status: 403 }
    );
  }

  let body: {
    bookingId?: string;
    newCapsterId?: string;
    newTanggal?: string;
    newJamSlot?: string;
  } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  if (!body.bookingId || !body.newTanggal || !body.newJamSlot) {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'ID booking, tanggal baru, dan jam baru wajib diisi.',
      },
      { status: 400 }
    );
  }

  try {
    const res = await rescheduleBookingServer({
      uid: auth.decoded.uid,
      bookingId: body.bookingId,
      newCapsterId: body.newCapsterId || 'hasan',
      newTanggal: body.newTanggal,
      newJamSlot: body.newJamSlot,
    });
    const status = res.ok
      ? 200
      : res.errorCode === 'UNAUTHORIZED'
        ? 403
        : res.errorCode === 'NOT_FOUND'
          ? 404
          : res.errorCode === 'SLOT_TAKEN'
            ? 409
            : 400;
    return NextResponse.json(res, { status });
  } catch (err) {
    console.error('[API /booking/reschedule] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: 'Gagal mengubah jadwal booking.',
      },
      { status: 500 }
    );
  }
}
