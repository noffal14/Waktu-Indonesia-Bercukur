import { NextRequest, NextResponse } from 'next/server';
import { deleteCustomerAccountServer } from '@/lib/server/neon-mutations';
import { getCurrentUser } from '@/src/lib/auth-api';
import {
  AUTH_SESSION_COOKIE,
  getAuthCookieOptions,
} from '@/src/lib/session';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const user = await getCurrentUser(req);
  if (!user) {
    return NextResponse.json(
      { ok: false, errorCode: 'AUTH_REQUIRED', message: 'Sesi tidak valid.' },
      { status: 401 }
    );
  }

  if (user.role === 'capster') {
    return NextResponse.json(
      {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Akun capster tidak dapat dihapus dari halaman ini.',
      },
      { status: 403 }
    );
  }

  const uid = user.id;
  try {
    await deleteCustomerAccountServer(uid);
    const response = NextResponse.json({ ok: true });
    response.cookies.set(AUTH_SESSION_COOKIE, '', {
      ...getAuthCookieOptions(),
      maxAge: 0,
    });
    return response;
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
