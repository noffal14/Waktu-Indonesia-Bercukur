import { NextRequest, NextResponse } from 'next/server';
import { and, eq, inArray } from 'drizzle-orm';
import { getCurrentUser } from '@/src/lib/auth-api';
import { db } from '@/src/lib/db';
import { bookings, users, walkinQueue } from '@/src/lib/schema';
import { trySyncCustomerNonBlocking } from '@/lib/server/neon-mutations';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const user = await getCurrentUser(request);
  if (!user) {
    return NextResponse.json(
      { ok: false, message: 'Sesi tidak valid.' },
      { status: 401 }
    );
  }
  if (user.role !== 'pelanggan') {
    return NextResponse.json({ ok: true });
  }
  try {
    const [storedUser] = await db
      .select()
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);
    if (!storedUser) {
      return NextResponse.json(
        { ok: false, message: 'Pelanggan tidak ditemukan.' },
        { status: 404 }
      );
    }
    await db.transaction(async (tx) => {
      await tx
        .update(walkinQueue)
        .set({
          customerName: storedUser.name,
          publicName: `${storedUser.name.slice(0, 2)}***`,
          whatsapp: storedUser.whatsapp || '',
        })
        .where(
          and(
            eq(walkinQueue.customerId, user.id),
            inArray(walkinQueue.status, ['Waiting', 'In-Service'])
          )
        );
      await tx
        .update(bookings)
        .set({
          customerName: storedUser.name,
          whatsapp: storedUser.whatsapp || '',
        })
        .where(
          and(
            eq(bookings.customerId, user.id),
            inArray(bookings.status, ['Booked', 'In-Service'])
          )
        );
    });
    const sheet = await trySyncCustomerNonBlocking(user.id);
    return NextResponse.json({ ok: true, sheetSynced: sheet.ok });
  } catch (error) {
    console.error('[api/customer/sync-sheet] Failed to sync profile:', error);
    return NextResponse.json(
      { ok: false, message: 'Gagal menyinkronkan profil.' },
      { status: 500 }
    );
  }
}
