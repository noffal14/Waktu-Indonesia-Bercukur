import { NextRequest, NextResponse } from 'next/server';
import { trySyncCustomerNonBlocking } from '@/lib/server/barber-mutations';
import { getAdminDb, verifyBearerToken } from '@/lib/server/firebase-admin';
import type { Customer } from '@/lib/types';

export const dynamic = 'force-dynamic';

function maskName(name?: string): string {
  const clean = name?.trim();
  if (!clean) return 'Tamu';
  if (clean.length <= 2) return `${clean.charAt(0)}***`;
  return `${clean.slice(0, 2)}***`;
}

export async function POST(req: NextRequest) {
  const auth = await verifyBearerToken(req);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, message: auth.message },
      { status: auth.status }
    );
  }

  if (auth.decoded.role === 'capster') {
    return NextResponse.json({ ok: true });
  }

  const uid = auth.decoded.uid;
  try {
    const db = getAdminDb();
    const custSnap = await db.collection('customers').doc(uid).get();
    if (custSnap.exists) {
      const cust = custSnap.data() as Customer;
      const [walkinSnap, bookingSnap] = await Promise.all([
        db.collection('queuePrivate').where('customerId', '==', uid).get(),
        db.collection('bookingsPrivate').where('customerId', '==', uid).get(),
      ]);

      const batch = db.batch();
      let hasBatchUpdates = false;
      for (const d of walkinSnap.docs) {
        const w = d.data() as { status?: string; id: string };
        if (w.status === 'Waiting' || w.status === 'In-Service') {
          batch.set(d.ref, { namaPelanggan: cust.nama }, { merge: true });
          batch.set(
            db.collection('queuePublic').doc(w.id),
            { namaSamaran: maskName(cust.nama) },
            { merge: true }
          );
          hasBatchUpdates = true;
        }
      }
      for (const d of bookingSnap.docs) {
        const b = d.data() as { status?: string };
        if (b.status === 'Booked' || b.status === 'In-Service') {
          batch.set(d.ref, { nama: cust.nama }, { merge: true });
          hasBatchUpdates = true;
        }
      }
      if (hasBatchUpdates) {
        await batch.commit();
      }
    }

    const sheetRes = await trySyncCustomerNonBlocking(uid);
    return NextResponse.json({ ok: true, sheetSynced: sheetRes.ok });
  } catch (err) {
    console.error('[API /customer/sync-sheet] Error:', err);
    return NextResponse.json({ ok: false, message: 'Gagal menyinkronkan profil.' });
  }
}
