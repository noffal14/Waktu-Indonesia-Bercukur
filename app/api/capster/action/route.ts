import { NextRequest, NextResponse } from 'next/server';
import {
  executeCapsterActionServer,
  type CapsterActionPayload,
} from '@/lib/server/barber-mutations';
import { verifyCapsterSessionRequest } from '@/lib/server/firebase-admin';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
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

  let body: CapsterActionPayload;
  try {
    body = (await req.json()) as CapsterActionPayload;
  } catch {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Payload aksi capster tidak valid.',
      },
      { status: 400 }
    );
  }

  if (!body || typeof body.action !== 'string') {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Jenis aksi wajib disertakan.',
      },
      { status: 400 }
    );
  }

  try {
    const capsterName =
      typeof sessionCheck.decoded.name === 'string'
        ? sessionCheck.decoded.name
        : 'Hasan';
    const res = await executeCapsterActionServer(body, capsterName);
    const status = res.ok
      ? 200
      : res.errorCode === 'BOOKING_CONFLICT'
        ? 409
        : res.errorCode === 'NOT_FOUND'
          ? 404
          : 400;
    return NextResponse.json(res, { status });
  } catch (err) {
    console.error('[API /capster/action] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: 'Terjadi kesalahan saat memproses aksi capster.',
      },
      { status: 500 }
    );
  }
}
