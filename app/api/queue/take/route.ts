import { NextRequest, NextResponse } from 'next/server';
import { takeWalkinQueueServer } from '@/lib/server/barber-mutations';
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
        message: 'Akun capster tidak dapat mengambil nomor antrean pelanggan.',
      },
      { status: 403 }
    );
  }

  let body: { capsterId?: string } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  try {
    const res = await takeWalkinQueueServer({
      uid: auth.decoded.uid,
      capsterId: body.capsterId,
    });
    const status = res.ok
      ? 200
      : res.errorCode === 'AUTH_REQUIRED'
        ? 401
        : res.errorCode === 'QUOTA_FULL' || res.errorCode === 'DUPLICATE_WALKIN'
          ? 409
          : 400;
    return NextResponse.json(res, { status });
  } catch (err) {
    console.error('[API /queue/take] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: 'Terjadi kesalahan server saat mengambil nomor antrean.',
      },
      { status: 500 }
    );
  }
}
