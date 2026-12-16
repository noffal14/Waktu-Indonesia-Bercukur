import { NextRequest, NextResponse } from 'next/server';
import { createBookingServer } from '@/lib/server/barber-mutations';
import { verifyBearerToken } from '@/lib/server/firebase-admin';
import type { SelectedServiceInput } from '@/lib/types';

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
        message: 'Akun capster tidak dapat membuat booking pelanggan.',
      },
      { status: 403 }
    );
  }

  let body: {
    capsterId?: string;
    tanggal?: string;
    jamSlot?: string;
    selectedServices?: SelectedServiceInput[];
  } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  if (!body.tanggal || !body.jamSlot) {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Tanggal dan jam slot wajib diisi.',
      },
      { status: 400 }
    );
  }

  try {
    const res = await createBookingServer({
      uid: auth.decoded.uid,
      capsterId: body.capsterId || 'hasan',
      tanggal: body.tanggal,
      jamSlot: body.jamSlot,
      selectedServices: body.selectedServices,
    });
    const status = res.ok
      ? 200
      : res.errorCode === 'AUTH_REQUIRED'
        ? 401
        : res.errorCode === 'SLOT_TAKEN'
          ? 409
          : 400;
    return NextResponse.json(res, { status });
  } catch (err) {
    console.error('[API /booking/create] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: 'Gagal membuat booking slot.',
      },
      { status: 500 }
    );
  }
}
