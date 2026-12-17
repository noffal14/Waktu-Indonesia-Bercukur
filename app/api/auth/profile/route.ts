import { compare, hash } from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';
import {
  getRequestUser,
  isUniqueViolation,
  toPublicAuthUser,
} from '@/src/lib/auth-api';
import { db } from '@/src/lib/db';
import { users } from '@/src/lib/schema';

export const dynamic = 'force-dynamic';

export async function PATCH(request: NextRequest) {
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json(
      { ok: false, message: 'Data profil tidak valid.' },
      { status: 400 }
    );
  }

  try {
    const user = await getRequestUser(request);
    if (!user) {
      return NextResponse.json(
        { ok: false, message: 'Sesi tidak valid.' },
        { status: 401 }
      );
    }

    const payload = body as Record<string, unknown>;
    const name =
      typeof payload.nama === 'string' ? payload.nama.trim() : user.name;
    const email =
      typeof payload.email === 'string'
        ? payload.email.trim().toLowerCase()
        : user.email;
    const currentPassword =
      typeof payload.currentPassword === 'string'
        ? payload.currentPassword
        : '';
    const newPassword =
      typeof payload.newPassword === 'string' ? payload.newPassword : '';
    const confirmPassword =
      typeof payload.konfirmasiPassword === 'string'
        ? payload.konfirmasiPassword
        : '';
    const emailChanged = email !== user.email;

    if (user.role === 'pelanggan' && (name.length < 3 || name.length > 120)) {
      return NextResponse.json(
        { ok: false, message: 'Nama lengkap minimal 3 karakter.' },
        { status: 400 }
      );
    }
    if (
      user.role === 'pelanggan' &&
      (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160)
    ) {
      return NextResponse.json(
        { ok: false, message: 'Format email tidak valid.' },
        { status: 400 }
      );
    }
    if (newPassword) {
      if (newPassword.length < 6 || Buffer.byteLength(newPassword, 'utf8') > 72) {
        return NextResponse.json(
          { ok: false, message: 'Password baru harus 6–72 byte.' },
          { status: 400 }
        );
      }
      if (newPassword !== confirmPassword) {
        return NextResponse.json(
          { ok: false, message: 'Konfirmasi password baru tidak sama.' },
          { status: 400 }
        );
      }
    }

    if (emailChanged || newPassword) {
      const [storedUser] = await db
        .select({ passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.id, user.id))
        .limit(1);
      if (
        !storedUser ||
        !currentPassword ||
        !(await compare(currentPassword, storedUser.passwordHash))
      ) {
        return NextResponse.json(
          { ok: false, message: 'Password saat ini tidak sesuai.' },
          { status: 400 }
        );
      }
    }

    const passwordHash = newPassword ? await hash(newPassword, 12) : undefined;
    const favoriteCapsterId =
      typeof payload.capsterFavoritId === 'string'
        ? payload.capsterFavoritId.trim() || null
        : user.favoriteCapsterId;
    const [updatedUser] = await db
      .update(users)
      .set({
        ...(user.role === 'pelanggan'
          ? { name, email, favoriteCapsterId }
          : {}),
        ...(passwordHash ? { passwordHash } : {}),
      })
      .where(eq(users.id, user.id))
      .returning({
        id: users.id,
        name: users.name,
        email: users.email,
        whatsapp: users.whatsapp,
        favoriteCapsterId: users.favoriteCapsterId,
        role: users.role,
        createdAt: users.createdAt,
      });

    return NextResponse.json({
      ok: true,
      user: toPublicAuthUser({
        ...updatedUser,
        ...(user.capsterId ? { capsterId: user.capsterId } : {}),
      }),
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return NextResponse.json(
        { ok: false, message: 'Email sudah terdaftar. Silakan login.' },
        { status: 409 }
      );
    }
    console.error('[auth/profile] Request failed:', error);
    return NextResponse.json(
      { ok: false, message: 'Gagal memperbarui profil.' },
      { status: 500 }
    );
  }
}
