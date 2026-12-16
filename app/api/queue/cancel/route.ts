import { NextRequest, NextResponse } from 'next/server';
import { cancelCustomerWalkinServer } from '@/lib/server/barber-mutations';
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
      uid: auth.decoded.uid,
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
