import { NextRequest, NextResponse } from 'next/server';
import { getRequestUser, toPublicAuthUser } from '@/src/lib/auth-api';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const user = await getRequestUser(request);
    if (!user) {
      return NextResponse.json(
        { ok: false, message: 'Sesi tidak valid.' },
        { status: 401, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    return NextResponse.json(
      { ok: true, user: toPublicAuthUser(user) },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('[auth/me] Request failed:', error);
    return NextResponse.json(
      { ok: false, message: 'Gagal memuat sesi pengguna.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
