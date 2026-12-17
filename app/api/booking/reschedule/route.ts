import { NextRequest, NextResponse } from 'next/server';
import { rescheduleBookingServer } from '@/lib/server/neon-mutations';
import { getCurrentUser } from '@/src/lib/auth-api';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const user = await getCurrentUser(req);
  if (!user) {
    return NextResponse.json(
      { ok: false, errorCode: 'AUTH_REQUIRED', message: 'Sesi login tidak valid.' },
      { status: 401 }
    );
  }
  if (user.role !== 'pelanggan') {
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
      uid: user.id,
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
