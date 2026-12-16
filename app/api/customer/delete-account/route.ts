import { NextRequest, NextResponse } from 'next/server';
import { deleteCustomerAccountServer } from '@/lib/server/barber-mutations';
import { getAdminAuth, verifyBearerToken } from '@/lib/server/firebase-admin';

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
        message: 'Akun capster tidak dapat dihapus dari halaman ini.',
      },
      { status: 403 }
    );
  }

  const uid = auth.decoded.uid;
  try {
    await deleteCustomerAccountServer(uid);
    await getAdminAuth()
      .deleteUser(uid)
      .catch((err) => {
        console.warn('[API /customer/delete-account] Auth delete warning:', err);
      });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('[API /customer/delete-account] Error:', err);
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: 'Gagal menghapus akun pelanggan.',
      },
      { status: 500 }
    );
  }
}
