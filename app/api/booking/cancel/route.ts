import { NextRequest, NextResponse } from 'next/server';
import { cancelCustomerBookingServer } from '@/lib/server/neon-mutations';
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
        message: 'Gunakan aksi dashboard capster.',
      },
      { status: 403 }
    );
  }

  let body: { bookingId?: string } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  if (!body.bookingId) {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'ID booking wajib diisi.',
      },
      { status: 400 }
    );
  }

  try {
    const res = await cancelCustomerBookingServer({
      uid: user.id,
      bookingId: body.bookingId,
    });
    const status = res.ok
      ? 200
      : res.errorCode === 'UNAUTHORIZED'
        ? 403
        : res.errorCode === 'NOT_FOUND'
          ? 404
          : 400;
    return NextResponse.json(res, { status });
  } catch (err) {
    console.error('[API /booking/cancel] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: 'Gagal membatalkan booking.',
      },
      { status: 500 }
    );
  }
}
