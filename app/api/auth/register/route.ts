import { randomUUID } from 'node:crypto';
import { hash } from 'bcryptjs';
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/src/lib/db';
import { users } from '@/src/lib/schema';
import {
  isUniqueViolation,
  toPublicAuthUser,
} from '@/src/lib/auth-api';
import {
  AUTH_SESSION_COOKIE,
  createAppSession,
  getAuthCookieOptions,
} from '@/src/lib/session';

export const dynamic = 'force-dynamic';

function normalizeWhatsApp(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  if (!digits) return '';
  const normalized = digits.startsWith('62')
    ? digits
    : digits.startsWith('0')
      ? `62${digits.slice(1)}`
      : digits.startsWith('8')
        ? `62${digits}`
        : digits;
  return /^628\d{8,12}$/.test(normalized) ? normalized : null;
}

export async function POST(request: NextRequest) {
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json(
      { ok: false, message: 'Data pendaftaran tidak valid.' },
      { status: 400 }
    );
  }

  const payload = body as Record<string, unknown>;
  const name = typeof payload.nama === 'string' ? payload.nama.trim() : '';
  const email =
    typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const password =
    typeof payload.password === 'string' ? payload.password : '';
  const confirmPassword =
    typeof payload.konfirmasiPassword === 'string'
      ? payload.konfirmasiPassword
      : '';
  const rawWhatsApp =
    typeof payload.nomorWhatsApp === 'string'
      ? payload.nomorWhatsApp.trim()
      : '';
  const whatsapp = normalizeWhatsApp(rawWhatsApp);

  if (name.length < 3 || name.length > 120) {
    return NextResponse.json(
      { ok: false, message: 'Nama lengkap wajib diisi minimal 3 karakter.' },
      { status: 400 }
    );
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    return NextResponse.json(
      { ok: false, message: 'Format email tidak valid.' },
      { status: 400 }
    );
  }
  if (password.length < 6 || Buffer.byteLength(password, 'utf8') > 72) {
    return NextResponse.json(
      {
        ok: false,
        message: 'Password harus 6–72 byte.',
      },
      { status: 400 }
    );
  }
  if (password !== confirmPassword) {
    return NextResponse.json(
      { ok: false, message: 'Konfirmasi password tidak sama.' },
      { status: 400 }
    );
  }
  if (whatsapp === null) {
    return NextResponse.json(
      { ok: false, message: 'Nomor WhatsApp tidak valid.' },
      { status: 400 }
    );
  }

  const id = randomUUID();
  const createdAt = new Date();
  const favoriteCapsterId =
    payload.capsterFavoritId === 'hasan' ? 'hasan' : null;

  try {
    const passwordHash = await hash(password, 12);
    const sessionToken = await createAppSession({
      userId: id,
      role: 'pelanggan',
    });
    const [user] = await db
      .insert(users)
      .values({
        id,
        name,
        email,
        passwordHash,
        whatsapp: whatsapp || null,
        favoriteCapsterId,
        role: 'pelanggan',
        createdAt,
      })
      .returning({
        id: users.id,
        name: users.name,
        email: users.email,
        whatsapp: users.whatsapp,
        favoriteCapsterId: users.favoriteCapsterId,
        role: users.role,
        createdAt: users.createdAt,
      });

    const response = NextResponse.json({
      ok: true,
      user: toPublicAuthUser(user),
    });
    response.cookies.set(
      AUTH_SESSION_COOKIE,
      sessionToken,
      getAuthCookieOptions()
    );
    return response;
  } catch (error) {
    if (isUniqueViolation(error)) {
      return NextResponse.json(
        { ok: false, message: 'Email sudah terdaftar. Silakan login.' },
        { status: 409 }
      );
    }
    console.error('[auth/register] Request failed:', error);
    return NextResponse.json(
      { ok: false, message: 'Pendaftaran gagal. Coba lagi.' },
      { status: 500 }
    );
  }
}
