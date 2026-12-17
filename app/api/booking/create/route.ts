import { NextRequest, NextResponse } from 'next/server';
import { createBookingServer } from '@/lib/server/neon-mutations';
import { getCurrentUser } from '@/src/lib/auth-api';
import type { SelectedServiceInput } from '@/lib/types';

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
      uid: user.id,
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
