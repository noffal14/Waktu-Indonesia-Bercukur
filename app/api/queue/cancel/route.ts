import { NextRequest, NextResponse } from 'next/server';
import { cancelCustomerWalkinServer } from '@/lib/server/neon-mutations';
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

  let body: { walkinId?: string } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  if (!body.walkinId) {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'ID antrean wajib diisi.',
      },
      { status: 400 }
    );
  }

  try {
    const res = await cancelCustomerWalkinServer({
      uid: user.id,
      walkinId: body.walkinId,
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
    console.error('[API /queue/cancel] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: 'Gagal membatalkan antrean.',
      },
      { status: 500 }
    );
  }
}
