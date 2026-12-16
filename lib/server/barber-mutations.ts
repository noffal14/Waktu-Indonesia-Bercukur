import {
  DEFAULT_DURATION_MINUTES,
  LATE_TOLERANCE_MINUTES,
  OPERATIONAL_HOURS,
  RESCHEDULE_MIN_LEAD_MINUTES,
  WALKIN_DAILY_QUOTA,
  generateHourSlots,
  getOperationalHoursForDate,
  getOperationalSessionKey,
  getShopOperationalStatus,
  getWibParts,
  parseWibEpochMs,
} from '@/lib/barbershop-config';
import {
  CapsterProfile,
  getInitialCapsterProfile,
  normalizeWaToLocal08,
  validateInstagramHandle,
} from '@/lib/capster-profile';
import {
  calculateServicesPricing,
  findServiceItemById,
  mapServiceCategoriesToSheetCategoryLabel,
} from '@/lib/server/pricing-helpers';
import { getAdminDb } from '@/lib/server/firebase-admin';
import {
  syncBookingToSheet,
  syncWalkinCompletedToSheet,
  upsertCustomerToSheet,
} from '@/lib/server/sheets-service';
import type {
  BookedServiceLine,
  Customer,
  DataAntreanWalkin,
  DataBooking,
  DataJadwalSlotCapster,
  ManualSlotEntry,
  OperationalConfigDoc,
  Promo,
  SelectedServiceInput,
  ServiceResult,
} from '@/lib/types';

function maskCustomerName(name?: string): string {
  const clean = name?.trim();
  if (!clean) return 'Tamu';
  if (clean.length <= 2) return `${clean.charAt(0)}***`;
  return `${clean.slice(0, 2)}***`;
}

function normalizeWhatsAppTo628(phone: string): string {
  const cleaned = phone.replace(/[\s\-().]/g, '');
  if (cleaned.startsWith('+62')) return '62' + cleaned.slice(3);
  if (cleaned.startsWith('62')) return cleaned;
  if (cleaned.startsWith('0')) return '62' + cleaned.slice(1);
  return cleaned;
}

function validateIndonesianWhatsApp(phone: string): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const cleaned = phone.replace(/[\s\-().]/g, '');
  if (!cleaned) {
    return { valid: false, normalized: '', error: 'Nomor WhatsApp wajib diisi.' };
  }
  const normalized = normalizeWhatsAppTo628(cleaned);
  if (!/^628\d{8,12}$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      error:
        'Gunakan nomor WhatsApp Indonesia yang valid (format 08xx atau 628xx, 10–14 digit).',
    };
  }
  return { valid: true, normalized };
}

export function buildSlotLockId(
  capsterId: string,
  tanggal: string,
  jam: string
): string {
  return `${capsterId}_${tanggal}_${jam.replace(':', '')}`;
}

function getSlotSpanHours(
  startJam: string,
  slotsNeeded: number,
  validHours: string[]
): string[] | null {
  const safeNeeded = Math.max(1, Math.round(slotsNeeded));
  const idx = validHours.indexOf(startJam);
  if (idx === -1 || idx + safeNeeded > validHours.length) {
    return null;
  }
  return validHours.slice(idx, idx + safeNeeded);
}

function getBookingCoveredSlots(booking: DataBooking): string[] {
  if (Array.isArray(booking.slotTercakup) && booking.slotTercakup.length > 0) {
    return booking.slotTercakup;
  }
  const opHours = getOperationalHoursForDate(booking.tanggal);
  const validHours = generateHourSlots(opHours.buka, opHours.tutup);
  const needed = booking.durasiTotalMenit
    ? Math.max(1, Math.ceil(booking.durasiTotalMenit / 60))
    : 1;
  return getSlotSpanHours(booking.jamSlot, needed, validHours) || [booking.jamSlot];
}

export async function getDefaultDailyQuotaServer(): Promise<number> {
  try {
    const db = getAdminDb();
    const snap = await db.collection('config').doc('operational').get();
    if (snap.exists) {
      const data = snap.data() as Partial<OperationalConfigDoc>;
      if (
        typeof data.kuotaHarianDefault === 'number' &&
        data.kuotaHarianDefault >= 0
      ) {
        return data.kuotaHarianDefault;
      }
    }
  } catch {
    // Fallback default
  }
  return WALKIN_DAILY_QUOTA;
}

export async function trySyncBookingNonBlocking(
  bookingId: string
): Promise<{ ok: boolean; error?: string }> {
  const db = getAdminDb();
  const privRef = db.collection('bookingsPrivate').doc(bookingId);
  try {
    const snap = await privRef.get();
    if (!snap.exists) return { ok: false, error: 'Booking tidak ditemukan.' };
    const booking = snap.data() as DataBooking;

    let customer: Customer | null = null;
    if (booking.customerId) {
      const custSnap = await db
        .collection('customers')
        .doc(booking.customerId)
        .get();
      if (custSnap.exists) {
        customer = custSnap.data() as Customer;
      }
    }

    const res = await syncBookingToSheet(booking, customer);
    await privRef.set(
      {
        sheetSyncStatus: 'synced',
        sheetRowRef: res.rowRef,
        sheetSyncError: null,
      },
      { merge: true }
    );
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await privRef
      .set(
        {
          sheetSyncStatus: 'failed',
          sheetSyncError: msg.slice(0, 450),
        },
        { merge: true }
      )
      .catch(() => {});
    console.error(`[Sheet Sync] Gagal sinkron booking ${bookingId}:`, msg);
    return { ok: false, error: msg };
  }
}

export async function trySyncWalkinNonBlocking(
  walkinId: string,
  options?: {
    layananText?: string;
    kategoriText?: string;
    hargaNormal?: number;
    potonganPromo?: number;
    totalHarga?: number;
  }
): Promise<{ ok: boolean; error?: string }> {
  const db = getAdminDb();
  const privRef = db.collection('queuePrivate').doc(walkinId);
  try {
    const snap = await privRef.get();
    if (!snap.exists) return { ok: false, error: 'Walk-in tidak ditemukan.' };
    const walkin = snap.data() as DataAntreanWalkin & {
      sheetKategoriText?: string;
      sheetHargaNormal?: number;
      sheetPotonganPromo?: number;
    };

    let customer: Customer | null = null;
    if (walkin.customerId) {
      const custSnap = await db
        .collection('customers')
        .doc(walkin.customerId)
        .get();
      if (custSnap.exists) {
        customer = custSnap.data() as Customer;
      }
    }

    const hargaFinal =
      options?.totalHarga ?? walkin.hargaFinal ?? 50_000;
    const hargaNormal =
      options?.hargaNormal ?? walkin.sheetHargaNormal ?? hargaFinal;
    const potonganPromo =
      options?.potonganPromo ??
      walkin.sheetPotonganPromo ??
      Math.max(0, hargaNormal - hargaFinal);

    const res = await syncWalkinCompletedToSheet(walkin, {
      layananText:
        options?.layananText || walkin.layananRingkas || 'Premium Haircut',
      kategoriText:
        options?.kategoriText || walkin.sheetKategoriText || 'Haircut',
      hargaNormal,
      potonganPromo,
      totalHarga: hargaFinal,
      customer,
    });

    await privRef.set(
      {
        sheetSyncStatus: 'synced',
        sheetRowRef: res.rowRef,
        sheetSyncError: null,
      },
      { merge: true }
    );
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await privRef
      .set(
        {
          sheetSyncStatus: 'failed',
          sheetSyncError: msg.slice(0, 450),
        },
        { merge: true }
      )
      .catch(() => {});
    console.error(`[Sheet Sync] Gagal sinkron walk-in ${walkinId}:`, msg);
    return { ok: false, error: msg };
  }
}

export async function trySyncCustomerNonBlocking(
  uid: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const db = getAdminDb();
    const snap = await db.collection('customers').doc(uid).get();
    if (!snap.exists) return { ok: false, error: 'Pelanggan tidak ditemukan.' };
    const customer = snap.data() as Customer;
    await upsertCustomerToSheet(customer);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[Sheet Sync] Gagal upsert pelanggan ${uid}:`, msg);
    return { ok: false, error: msg };
  }
}

let lastMaintenanceCheckMs = 0;

export async function expireLateBookingsAndQueues(
  nowMs: number = Date.now(),
  options?: { force?: boolean }
): Promise<{ expiredBookings: number; expiredWalkins: number }> {
  if (!options?.force && nowMs - lastMaintenanceCheckMs < 20_000) {
    return { expiredBookings: 0, expiredWalkins: 0 };
  }
  lastMaintenanceCheckMs = nowMs;

  const db = getAdminDb();
  let expiredBookings = 0;
  let expiredWalkins = 0;
  const canceledBookingIds: string[] = [];

  try {
    const bookedSnap = await db
      .collection('bookingsPrivate')
      .where('status', '==', 'Booked')
      .get();

    for (const docSnap of bookedSnap.docs) {
      const b = docSnap.data() as DataBooking;
      const slotMs = parseWibEpochMs(b.tanggal, b.jamSlot);
      const deadlineMs = slotMs + LATE_TOLERANCE_MINUTES * 60_000;
      if (nowMs > deadlineMs) {
        const updated = await db.runTransaction(async (tx) => {
          const privRef = db.collection('bookingsPrivate').doc(b.id);
          const pubRef = db.collection('bookingsPublic').doc(b.id);
          const latest = await tx.get(privRef);
          if (!latest.exists) return false;
          const latestData = latest.data() as DataBooking;
          if (latestData.status !== 'Booked') return false;

          tx.set(
            privRef,
            {
              status: 'Canceled',
              alasanBatal: 'otomatis',
              catatanBatal: 'Terlambat melewati batas toleransi 15 menit',
              sheetSyncStatus: 'pending',
            },
            { merge: true }
          );
          tx.set(
            pubRef,
            {
              status: 'Canceled',
            },
            { merge: true }
          );

          for (const jam of getBookingCoveredSlots(latestData)) {
            const lockId = buildSlotLockId(
              latestData.capsterId,
              latestData.tanggal,
              jam
            );
            tx.delete(db.collection('slotLocks').doc(lockId));
          }
          return true;
        });

        if (updated) {
          expiredBookings++;
          canceledBookingIds.push(b.id);
        }
      }
    }

    const activeSessionKey = getOperationalSessionKey(nowMs);
    const waitingSnap = await db
      .collection('queuePrivate')
      .where('status', '==', 'Waiting')
      .get();

    for (const docSnap of waitingSnap.docs) {
      const w = docSnap.data() as DataAntreanWalkin;
      const itemKey = w.kunciHariOperasional || w.tanggal;
      const itemHours = getOperationalHoursForDate(itemKey);
      const itemCloseMs = parseWibEpochMs(itemKey, itemHours.tutup);
      if (itemKey < activeSessionKey || nowMs >= itemCloseMs) {
        await db.runTransaction(async (tx) => {
          const privRef = db.collection('queuePrivate').doc(w.id);
          const pubRef = db.collection('queuePublic').doc(w.id);
          const latest = await tx.get(privRef);
          if (!latest.exists) return;
          if ((latest.data() as DataAntreanWalkin).status !== 'Waiting') return;
          tx.set(privRef, { status: 'Kedaluwarsa' }, { merge: true });
          tx.set(pubRef, { status: 'Kedaluwarsa' }, { merge: true });
        });
        expiredWalkins++;
      }
    }

    for (const bId of canceledBookingIds) {
      await trySyncBookingNonBlocking(bId);
    }
  } catch (err) {
    console.error('[Maintenance] Gagal evaluasi kedaluwarsa:', err);
  }

  return { expiredBookings, expiredWalkins };
}

export async function runDailyReset(nowMs: number = Date.now()): Promise<{
  sessionKey: string;
  created: boolean;
  expiredBookings: number;
  expiredWalkins: number;
}> {
  const db = getAdminDb();
  const sessionKey = getOperationalSessionKey(nowMs);
  const defaultQuota = await getDefaultDailyQuotaServer();

  const created = await db.runTransaction(async (tx) => {
    const sessRef = db.collection('queueSessions').doc(sessionKey);
    const sessSnap = await tx.get(sessRef);
    if (!sessSnap.exists) {
      tx.set(sessRef, {
        sessionKey,
        kuotaMaksimal: defaultQuota,
        kuotaTerpakai: 0,
        counter: 0,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      return true;
    }
    return false;
  });

  const exp = await expireLateBookingsAndQueues(nowMs, { force: true });
  return {
    sessionKey,
    created,
    ...exp,
  };
}

export async function retryPendingSheetSyncs(): Promise<{
  attempted: number;
  succeeded: number;
  failed: number;
}> {
  const db = getAdminDb();
  let attempted = 0;
  let succeeded = 0;
  let failed = 0;

  const [bookingSnap, walkinSnap] = await Promise.all([
    db
      .collection('bookingsPrivate')
      .where('sheetSyncStatus', 'in', ['pending', 'failed'])
      .get(),
    db
      .collection('queuePrivate')
      .where('sheetSyncStatus', 'in', ['pending', 'failed'])
      .get(),
  ]);

  for (const docSnap of bookingSnap.docs) {
    attempted++;
    const res = await trySyncBookingNonBlocking(docSnap.id);
    if (res.ok) succeeded++;
    else failed++;
  }

  for (const docSnap of walkinSnap.docs) {
    const data = docSnap.data() as DataAntreanWalkin;
    if (data.status !== 'Selesai') continue;
    attempted++;
    const res = await trySyncWalkinNonBlocking(docSnap.id);
    if (res.ok) succeeded++;
    else failed++;
  }

  return { attempted, succeeded, failed };
}

export async function takeWalkinQueueServer(params: {
  uid: string;
  capsterId?: string;
}): Promise<
  ServiceResult<{
    ticket: DataAntreanWalkin;
    antreanDiDepan: number;
    estimasiMenit: number;
  }>
> {
  const nowMs = Date.now();
  await expireLateBookingsAndQueues(nowMs);

  const shopStatus = getShopOperationalStatus(nowMs);
  if (!shopStatus.isOpen) {
    return {
      ok: false,
      errorCode: 'SHOP_CLOSED',
      message:
        shopStatus.closedMessage ||
        'Barbershop sedang tutup di luar jam operasional.',
    };
  }

  const db = getAdminDb();
  const opKey = shopStatus.operationalDayKey;
  const defaultQuota = await getDefaultDailyQuotaServer();

  const txResult = await db.runTransaction<
    ServiceResult<{
      ticket: DataAntreanWalkin;
      antreanDiDepan: number;
      estimasiMenit: number;
    }>
  >(async (tx) => {
    const custRef = db.collection('customers').doc(params.uid);
    const sessRef = db.collection('queueSessions').doc(opKey);
    const todayWalkinsQuery = db
      .collection('queuePrivate')
      .where('kunciHariOperasional', '==', opKey);
    const todayBookingsQuery = db
      .collection('bookingsPublic')
      .where('tanggal', '==', opKey);
    const custBookingsQuery = db
      .collection('bookingsPrivate')
      .where('customerId', '==', params.uid);

    const [custSnap, sessSnap, walkinsSnap, pubBookingsSnap, custBookingsSnap] =
      await Promise.all([
        tx.get(custRef),
        tx.get(sessRef),
        tx.get(todayWalkinsQuery),
        tx.get(todayBookingsQuery),
        tx.get(custBookingsQuery),
      ]);

    if (!custSnap.exists) {
      return {
        ok: false,
        errorCode: 'AUTH_REQUIRED',
        message: 'Silakan masuk ke akun pelanggan terlebih dahulu.',
      };
    }
    const customer = custSnap.data() as Customer;

    const sessionData = sessSnap.exists
      ? (sessSnap.data() as {
          kuotaMaksimal: number;
          kuotaTerpakai: number;
          counter: number;
          createdAt: number;
        })
      : {
          kuotaMaksimal: defaultQuota,
          kuotaTerpakai: 0,
          counter: 0,
          createdAt: nowMs,
        };

    const todayWalkins = walkinsSnap.docs.map(
      (d) => d.data() as DataAntreanWalkin
    );

    const existingActive = todayWalkins.find(
      (w) =>
        w.customerId === customer.id &&
        (w.status === 'Waiting' || w.status === 'In-Service')
    );
    if (existingActive) {
      return {
        ok: false,
        errorCode: 'DUPLICATE_WALKIN',
        message: `Anda sudah memiliki antrean walk-in aktif hari ini (${existingActive.nomorAntrean}). Satu pelanggan hanya boleh memegang satu antrean aktif per hari.`,
      };
    }

    // Hitung estimasi waktu tunggu saat ini dari data live di transaksi
    const completedDurations: number[] = [];
    for (const w of todayWalkins) {
      if (w.status === 'Selesai' && typeof w.durasiAktual === 'number' && w.durasiAktual > 0) {
        completedDurations.push(w.durasiAktual);
      }
    }
    for (const docSnap of pubBookingsSnap.docs) {
      const b = docSnap.data() as DataBooking;
      if (b.status === 'Selesai' && typeof b.durasiAktual === 'number' && b.durasiAktual > 0) {
        completedDurations.push(b.durasiAktual);
      }
    }

    const avgDurasi =
      completedDurations.length > 0
        ? Math.round(
            completedDurations.reduce((a, v) => a + v, 0) /
              completedDurations.length
          )
        : DEFAULT_DURATION_MINUTES;

    const waitingList = todayWalkins
      .filter((w) => w.status === 'Waiting')
      .sort((a, b) => a.waktuAmbil - b.waktuAmbil);

    const inServiceStarts: number[] = [];
    for (const w of todayWalkins) {
      if (w.status === 'In-Service') {
        inServiceStarts.push(w.waktuMulai || w.waktuAmbil);
      }
    }
    for (const docSnap of pubBookingsSnap.docs) {
      const b = docSnap.data() as DataBooking;
      if (b.status === 'In-Service') {
        inServiceStarts.push(b.waktuMulai || b.waktuDibuat);
      }
    }

    const sisaInServiceMin =
      inServiceStarts.length > 0
        ? Math.min(
            ...inServiceStarts.map((startMs) =>
              Math.max(0, avgDurasi - Math.max(0, Math.floor((nowMs - startMs) / 60_000)))
            )
          )
        : 0;

    const antreanDiDepan = waitingList.length;
    const estimasiMenit = sisaInServiceMin + antreanDiDepan * avgDurasi;
    const estimatedServiceStartMs = nowMs + estimasiMenit * 60_000;

    const custBookings = custBookingsSnap.docs.map((d) => d.data() as DataBooking);
    const conflictingBooking = custBookings.find((b) => {
      if (b.tanggal !== opKey) return false;
      if (b.status === 'In-Service') return true;
      if (b.status !== 'Booked') return false;
      const slotMs = parseWibEpochMs(b.tanggal, b.jamSlot);
      return Math.abs(estimatedServiceStartMs - slotMs) < 60 * 60_000;
    });

    if (conflictingBooking) {
      return {
        ok: false,
        errorCode: 'SCHEDULE_CONFLICT',
        message: `Waktu perkiraan walk-in bentrok dengan jadwal booking aktif Anda pukul ${conflictingBooking.jamSlot} WIB (${conflictingBooking.kodeTiket}).`,
      };
    }

    const activeQuotaUsed = todayWalkins.filter(
      (q) => q.status !== 'Canceled'
    ).length;
    const kuotaTerpakai = Math.max(sessionData.kuotaTerpakai, activeQuotaUsed);

    if (kuotaTerpakai >= sessionData.kuotaMaksimal) {
      return {
        ok: false,
        errorCode: 'QUOTA_FULL',
        message:
          'Kuota antrean walk-in hari ini sudah penuh. Silakan lakukan booking untuk hari berikutnya.',
      };
    }

    const nextSeq = Math.max(sessionData.counter, todayWalkins.length) + 1;
    const nomorAntrean = `A${String(nextSeq).padStart(3, '0')}`;
    const ticketId = `wk-${opKey}-${nextSeq}-${Math.random().toString(36).slice(2, 6)}`;
    const chosenCapster = params.capsterId || customer.capsterFavoritId || 'hasan';

    const newTicket: DataAntreanWalkin = {
      id: ticketId,
      nomorAntrean,
      tanggal: opKey,
      kunciHariOperasional: opKey,
      customerId: customer.id,
      namaPelanggan: customer.nama,
      nomorWhatsApp: customer.nomorWhatsApp,
      waktuAmbil: nowMs,
      status: 'Waiting',
      capsterId: chosenCapster,
    };

    tx.set(
      sessRef,
      {
        sessionKey: opKey,
        kuotaMaksimal: sessionData.kuotaMaksimal,
        kuotaTerpakai: kuotaTerpakai + 1,
        counter: nextSeq,
        createdAt: sessionData.createdAt || nowMs,
        updatedAt: nowMs,
      },
      { merge: true }
    );

    tx.set(db.collection('queuePublic').doc(ticketId), {
      id: ticketId,
      nomorAntrean,
      tanggal: opKey,
      kunciHariOperasional: opKey,
      namaSamaran: maskCustomerName(customer.nama),
      status: 'Waiting',
      capsterId: chosenCapster,
      waktuAmbil: nowMs,
    });

    tx.set(db.collection('queuePrivate').doc(ticketId), newTicket);

    return {
      ok: true,
      data: {
        ticket: newTicket,
        antreanDiDepan,
        estimasiMenit,
      },
    };
  });

  return txResult;
}

export async function cancelCustomerWalkinServer(params: {
  uid: string;
  walkinId: string;
}): Promise<ServiceResult<void>> {
  const db = getAdminDb();
  const nowMs = Date.now();

  return db.runTransaction<ServiceResult<void>>(async (tx) => {
    const privRef = db.collection('queuePrivate').doc(params.walkinId);
    const pubRef = db.collection('queuePublic').doc(params.walkinId);
    const privSnap = await tx.get(privRef);
    if (!privSnap.exists) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        message: 'Antrean tidak ditemukan pada akun Anda.',
      };
    }

    const target = privSnap.data() as DataAntreanWalkin;
    if (target.customerId !== params.uid) {
      return {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Antrean ini bukan milik akun Anda.',
      };
    }
    if (target.status !== 'Waiting') {
      return {
        ok: false,
        errorCode: 'INVALID_STATE',
        message: 'Hanya antrean berstatus Waiting yang dapat dibatalkan.',
      };
    }

    const opKey = target.kunciHariOperasional || target.tanggal;
    const sessRef = db.collection('queueSessions').doc(opKey);
    const sessSnap = await tx.get(sessRef);

    tx.set(privRef, { status: 'Canceled' }, { merge: true });
    tx.set(pubRef, { status: 'Canceled' }, { merge: true });

    if (sessSnap.exists) {
      const sData = sessSnap.data() as { kuotaTerpakai?: number };
      tx.set(
        sessRef,
        {
          kuotaTerpakai: Math.max(0, (sData.kuotaTerpakai || 1) - 1),
          updatedAt: nowMs,
        },
        { merge: true }
      );
    }

    return { ok: true };
  });
}

export async function createBookingServer(params: {
  uid: string;
  capsterId: string;
  tanggal: string;
  jamSlot: string;
  selectedServices?: SelectedServiceInput[];
}): Promise<ServiceResult<{ booking: DataBooking }>> {
  const nowMs = Date.now();
  await expireLateBookingsAndQueues(nowMs);

  const todayStr = getWibParts(nowMs).dateStr;
  if (params.tanggal < todayStr) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      message: 'Tidak dapat memilih tanggal yang sudah lewat.',
    };
  }

  const servicesInput: SelectedServiceInput[] =
    params.selectedServices !== undefined
      ? params.selectedServices
      : [{ itemId: 'premium-haircut', qty: 1 }];

  if (servicesInput.length === 0) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      message: 'Pilih minimal satu layanan sebelum membuat booking.',
    };
  }

  const db = getAdminDb();
  const promosSnap = await db.collection('promos').get();
  const promos = promosSnap.docs.map((d) => d.data() as Promo);
  const pricing = calculateServicesPricing(servicesInput, promos, nowMs);

  if (pricing.lines.length === 0) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      message: 'Layanan yang dipilih tidak valid.',
    };
  }

  const opHours = getOperationalHoursForDate(params.tanggal);
  const validHours = generateHourSlots(opHours.buka, opHours.tutup);
  if (!validHours.includes(params.jamSlot)) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      message: `Jam slot harus dalam jam operasional (${opHours.label}).`,
    };
  }

  const coveredSlots = getSlotSpanHours(
    params.jamSlot,
    pricing.slotsNeeded,
    validHours
  );
  if (!coveredSlots) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      message: `Durasi layanan (${pricing.durasiTotalMenit} menit / ${
        pricing.slotsNeeded
      } slot) melewati jam tutup operasional (${opHours.tutup.replace(
        ':',
        '.'
      )} WIB). Silakan pilih jam mulai lebih awal.`,
    };
  }

  const slotStartMs = parseWibEpochMs(params.tanggal, params.jamSlot);
  if (nowMs >= slotStartMs) {
    return {
      ok: false,
      errorCode: 'SLOT_TAKEN',
      message: 'Slot jam tersebut sudah terlewat. Silakan pilih slot berikutnya.',
    };
  }

  const capsterId = params.capsterId || 'hasan';
  const scheduleDocId = `${capsterId}_${params.tanggal}`;

  const txResult = await db.runTransaction<
    ServiceResult<{ booking: DataBooking }>
  >(async (tx) => {
    const custRef = db.collection('customers').doc(params.uid);
    const schedRef = db.collection('schedules').doc(scheduleDocId);
    const sameDateBookingsQuery = db
      .collection('bookingsPublic')
      .where('tanggal', '==', params.tanggal);

    const lockRefs = coveredSlots.map((jam) =>
      db.collection('slotLocks').doc(buildSlotLockId(capsterId, params.tanggal, jam))
    );

    const shopStatus = getShopOperationalStatus(nowMs);
    const todayWalkinsQuery =
      params.tanggal === todayStr
        ? db
            .collection('queuePrivate')
            .where('kunciHariOperasional', '==', shopStatus.operationalDayKey)
        : null;

    const [custSnap, schedSnap, sameDateSnap, walkinsSnap, ...lockSnaps] =
      await Promise.all([
        tx.get(custRef),
        tx.get(schedRef),
        tx.get(sameDateBookingsQuery),
        todayWalkinsQuery ? tx.get(todayWalkinsQuery) : Promise.resolve(null),
        ...lockRefs.map((r) => tx.get(r)),
      ]);

    if (!custSnap.exists) {
      return {
        ok: false,
        errorCode: 'AUTH_REQUIRED',
        message: 'Silakan masuk ke akun pelanggan terlebih dahulu.',
      };
    }
    const customer = custSnap.data() as Customer;

    if (schedSnap.exists) {
      const sched = schedSnap.data() as DataJadwalSlotCapster;
      if (sched.isLibur) {
        return {
          ok: false,
          errorCode: 'CAPSTER_OFF',
          message:
            'Capster tidak beroperasi pada tanggal ini. Silakan pilih tanggal lain.',
        };
      }
      for (const jam of coveredSlots) {
        const manual = sched.manualSlots?.[jam];
        if (manual?.tipe === 'tidak_tersedia' || manual?.tipe === 'terisi_manual') {
          return {
            ok: false,
            errorCode: 'SLOT_TAKEN',
            message: 'Slot baru saja diambil, silakan pilih slot lain',
          };
        }
      }
    }

    // Pastikan tidak ada slot lock aktif pada jam yang tercakup
    for (const lSnap of lockSnaps) {
      if (lSnap.exists) {
        return {
          ok: false,
          errorCode: 'SLOT_TAKEN',
          message: 'Slot baru saja diambil, silakan pilih slot lain',
        };
      }
    }

    // Fallback check terhadap bookingsPublic jika ada booking lama tanpa slotLock
    const sameDateBookings = sameDateSnap.docs.map((d) => d.data() as DataBooking);
    const conflictPub = sameDateBookings.find(
      (b) =>
        b.capsterId === capsterId &&
        (b.status === 'Booked' || b.status === 'In-Service') &&
        getBookingCoveredSlots(b).some((s) => coveredSlots.includes(s))
    );
    if (conflictPub) {
      return {
        ok: false,
        errorCode: 'SLOT_TAKEN',
        message: 'Slot baru saja diambil, silakan pilih slot lain',
      };
    }

    // Cek bentrok walk-in aktif hari ini
    if (walkinsSnap) {
      const todayWalkins = walkinsSnap.docs.map(
        (d) => d.data() as DataAntreanWalkin
      );
      const activeWalkin = todayWalkins.find(
        (w) =>
          w.customerId === customer.id &&
          (w.status === 'Waiting' || w.status === 'In-Service')
      );
      if (activeWalkin) {
        const completedW = todayWalkins
          .filter((w) => w.status === 'Selesai' && (w.durasiAktual || 0) > 0)
          .map((w) => w.durasiAktual as number);
        const avgDur =
          completedW.length > 0
            ? Math.round(completedW.reduce((a, v) => a + v, 0) / completedW.length)
            : DEFAULT_DURATION_MINUTES;
        const waitingList = todayWalkins
          .filter((w) => w.status === 'Waiting')
          .sort((a, b) => a.waktuAmbil - b.waktuAmbil);
        const posIdx = waitingList.findIndex((w) => w.id === activeWalkin.id);
        const estServiceMs =
          activeWalkin.status === 'In-Service'
            ? nowMs
            : nowMs + Math.max(0, posIdx) * avgDur * 60_000;
        const slotEndMs = slotStartMs + pricing.slotsNeeded * 60 * 60_000;
        if (
          estServiceMs >= slotStartMs - 60 * 60_000 &&
          estServiceMs < slotEndMs
        ) {
          return {
            ok: false,
            errorCode: 'SCHEDULE_CONFLICT',
            message: `Slot pukul ${params.jamSlot} WIB berdekatan dengan perkiraan giliran walk-in aktif Anda (${activeWalkin.nomorAntrean}). Pilih jam lebih akhir atau batalkan walk-in terlebih dahulu.`,
          };
        }
      }
    }

    const compactDate = params.tanggal.replace(/-/g, '');
    const seq = sameDateBookings.length + 1;
    const kodeTiket = `BK-${compactDate}-${String(seq).padStart(3, '0')}`;
    const bookingId = `bk-${nowMs}-${Math.random().toString(36).slice(2, 6)}`;

    const newBooking: DataBooking = {
      id: bookingId,
      kodeTiket,
      customerId: customer.id,
      nama: customer.nama,
      nomorWhatsApp: customer.nomorWhatsApp,
      capsterId,
      tanggal: params.tanggal,
      jamSlot: params.jamSlot,
      status: 'Booked',
      alasanBatal: null,
      waktuDibuat: nowMs,
      layananDipilih: pricing.lines,
      durasiTotalMenit: pricing.durasiTotalMenit,
      slotTercakup: coveredSlots,
      subtotalHarga: pricing.subtotalHarga,
      potonganMin: pricing.potonganMin,
      potonganMax: pricing.potonganMax,
      totalEstimasiMin: pricing.totalEstimasiMin,
      totalEstimasiMax: pricing.totalEstimasiMax,
      promoJudul: pricing.promoJudul,
      sheetSyncStatus: 'pending',
    };

    for (const lockRef of lockRefs) {
      tx.set(lockRef, {
        bookingId,
        capsterId,
        tanggal: params.tanggal,
        createdAt: nowMs,
      });
    }

    tx.set(db.collection('bookingsPublic').doc(bookingId), {
      id: bookingId,
      capsterId,
      tanggal: params.tanggal,
      jamSlot: params.jamSlot,
      slotTercakup: coveredSlots,
      status: 'Booked',
      durasiTotalMenit: pricing.durasiTotalMenit,
      waktuDibuat: nowMs,
    });

    tx.set(db.collection('bookingsPrivate').doc(bookingId), newBooking);

    return { ok: true, data: { booking: newBooking } };
  });

  if (txResult.ok && txResult.data) {
    await trySyncBookingNonBlocking(txResult.data.booking.id);
    const refreshed = await db
      .collection('bookingsPrivate')
      .doc(txResult.data.booking.id)
      .get();
    if (refreshed.exists) {
      txResult.data.booking = refreshed.data() as DataBooking;
    }
  }

  return txResult;
}

export async function rescheduleBookingServer(params: {
  uid: string;
  bookingId: string;
  newCapsterId: string;
  newTanggal: string;
  newJamSlot: string;
}): Promise<ServiceResult<{ booking: DataBooking }>> {
  const nowMs = Date.now();
  await expireLateBookingsAndQueues(nowMs);

  const todayStr = getWibParts(nowMs).dateStr;
  if (params.newTanggal < todayStr) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      message: 'Tidak dapat memilih tanggal yang sudah lewat.',
    };
  }

  const newSlotStartMs = parseWibEpochMs(params.newTanggal, params.newJamSlot);
  if (nowMs >= newSlotStartMs) {
    return {
      ok: false,
      errorCode: 'SLOT_TAKEN',
      message: 'Slot jam tujuan sudah terlewat.',
    };
  }

  const db = getAdminDb();

  const txResult = await db.runTransaction<
    ServiceResult<{ booking: DataBooking }>
  >(async (tx) => {
    const privRef = db.collection('bookingsPrivate').doc(params.bookingId);
    const pubRef = db.collection('bookingsPublic').doc(params.bookingId);
    const privSnap = await tx.get(privRef);

    if (!privSnap.exists) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        message: 'Booking tidak ditemukan pada akun Anda.',
      };
    }

    const existing = privSnap.data() as DataBooking;
    if (existing.customerId !== params.uid) {
      return {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Booking ini bukan milik akun Anda.',
      };
    }
    if (existing.status !== 'Booked') {
      return {
        ok: false,
        errorCode: 'INVALID_STATE',
        message: 'Hanya booking berstatus Booked yang dapat diubah jadwalnya.',
      };
    }

    const oldSlotMs = parseWibEpochMs(existing.tanggal, existing.jamSlot);
    if (nowMs > oldSlotMs - RESCHEDULE_MIN_LEAD_MINUTES * 60_000) {
      return {
        ok: false,
        errorCode: 'RESCHEDULE_TOO_LATE',
        message:
          'Ubah jadwal hanya diperbolehkan minimal 60 menit sebelum jam slot dimulai.',
      };
    }

    const slotsNeeded = existing.durasiTotalMenit
      ? Math.max(1, Math.ceil(existing.durasiTotalMenit / 60))
      : existing.slotTercakup?.length || 1;

    const opHours = getOperationalHoursForDate(params.newTanggal);
    const validHours = generateHourSlots(opHours.buka, opHours.tutup);
    const newCoveredSlots = getSlotSpanHours(
      params.newJamSlot,
      slotsNeeded,
      validHours
    );
    if (!newCoveredSlots) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: `Durasi booking (${slotsNeeded} slot) melewati jam tutup toko (${opHours.tutup.replace(
          ':',
          '.'
        )} WIB).`,
      };
    }

    const newCapsterId = params.newCapsterId || existing.capsterId || 'hasan';
    const schedRef = db
      .collection('schedules')
      .doc(`${newCapsterId}_${params.newTanggal}`);
    const newLockRefs = newCoveredSlots.map((jam) =>
      db
        .collection('slotLocks')
        .doc(buildSlotLockId(newCapsterId, params.newTanggal, jam))
    );

    const [schedSnap, ...lockSnaps] = await Promise.all([
      tx.get(schedRef),
      ...newLockRefs.map((r) => tx.get(r)),
    ]);

    if (schedSnap.exists) {
      const sched = schedSnap.data() as DataJadwalSlotCapster;
      if (sched.isLibur) {
        return {
          ok: false,
          errorCode: 'CAPSTER_OFF',
          message: 'Capster tidak beroperasi pada tanggal yang dipilih.',
        };
      }
      for (const jam of newCoveredSlots) {
        const manual = sched.manualSlots?.[jam];
        if (manual?.tipe === 'tidak_tersedia' || manual?.tipe === 'terisi_manual') {
          return {
            ok: false,
            errorCode: 'SLOT_TAKEN',
            message: 'Slot baru saja diambil, silakan pilih slot lain',
          };
        }
      }
    }

    for (const lSnap of lockSnaps) {
      if (lSnap.exists) {
        const lData = lSnap.data() as { bookingId?: string };
        if (lData.bookingId !== existing.id) {
          return {
            ok: false,
            errorCode: 'SLOT_TAKEN',
            message: 'Slot baru saja diambil, silakan pilih slot lain',
          };
        }
      }
    }

    // Bebaskan lock lama yang tidak lagi dipakai
    const oldCovered = getBookingCoveredSlots(existing);
    for (const oldJam of oldCovered) {
      const oldLockId = buildSlotLockId(
        existing.capsterId,
        existing.tanggal,
        oldJam
      );
      tx.delete(db.collection('slotLocks').doc(oldLockId));
    }

    for (const newLockRef of newLockRefs) {
      tx.set(newLockRef, {
        bookingId: existing.id,
        capsterId: newCapsterId,
        tanggal: params.newTanggal,
        createdAt: nowMs,
      });
    }

    const updatedBooking: DataBooking = {
      ...existing,
      capsterId: newCapsterId,
      tanggal: params.newTanggal,
      jamSlot: params.newJamSlot,
      slotTercakup: newCoveredSlots,
      sheetSyncStatus: 'pending',
    };

    tx.set(privRef, updatedBooking, { merge: true });
    tx.set(
      pubRef,
      {
        capsterId: newCapsterId,
        tanggal: params.newTanggal,
        jamSlot: params.newJamSlot,
        slotTercakup: newCoveredSlots,
      },
      { merge: true }
    );

    return { ok: true, data: { booking: updatedBooking } };
  });

  if (txResult.ok && txResult.data) {
    await trySyncBookingNonBlocking(txResult.data.booking.id);
  }

  return txResult;
}

export async function cancelCustomerBookingServer(params: {
  uid: string;
  bookingId: string;
}): Promise<ServiceResult<void>> {
  const db = getAdminDb();

  const txResult = await db.runTransaction<ServiceResult<void>>(async (tx) => {
    const privRef = db.collection('bookingsPrivate').doc(params.bookingId);
    const pubRef = db.collection('bookingsPublic').doc(params.bookingId);
    const privSnap = await tx.get(privRef);

    if (!privSnap.exists) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        message: 'Booking tidak ditemukan pada akun Anda.',
      };
    }

    const target = privSnap.data() as DataBooking;
    if (target.customerId !== params.uid) {
      return {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Booking ini bukan milik akun Anda.',
      };
    }
    if (target.status !== 'Booked') {
      return {
        ok: false,
        errorCode: 'INVALID_STATE',
        message: 'Hanya booking berstatus Booked yang dapat dibatalkan.',
      };
    }

    tx.set(
      privRef,
      {
        status: 'Canceled',
        alasanBatal: 'manual',
        catatanBatal: 'Dibatalkan oleh pelanggan',
        sheetSyncStatus: 'pending',
      },
      { merge: true }
    );
    tx.set(pubRef, { status: 'Canceled' }, { merge: true });

    for (const jam of getBookingCoveredSlots(target)) {
      tx.delete(
        db
          .collection('slotLocks')
          .doc(buildSlotLockId(target.capsterId, target.tanggal, jam))
      );
    }

    return { ok: true };
  });

  if (txResult.ok) {
    await trySyncBookingNonBlocking(params.bookingId);
  }

  return txResult;
}

export async function deleteCustomerAccountServer(
  uid: string
): Promise<ServiceResult<void>> {
  const db = getAdminDb();
  const nowMs = Date.now();
  const canceledBookingIds: string[] = [];

  await db.runTransaction(async (tx) => {
    const custRef = db.collection('customers').doc(uid);
    const walkinQuery = db
      .collection('queuePrivate')
      .where('customerId', '==', uid);
    const bookingQuery = db
      .collection('bookingsPrivate')
      .where('customerId', '==', uid);

    const [custSnap, walkinSnap, bookingSnap] = await Promise.all([
      tx.get(custRef),
      tx.get(walkinQuery),
      tx.get(bookingQuery),
    ]);

    for (const d of walkinSnap.docs) {
      const w = d.data() as DataAntreanWalkin;
      if (w.status === 'Waiting') {
        tx.set(d.ref, { status: 'Canceled' }, { merge: true });
        tx.set(
          db.collection('queuePublic').doc(w.id),
          { status: 'Canceled' },
          { merge: true }
        );
        const opKey = w.kunciHariOperasional || w.tanggal;
        const sessRef = db.collection('queueSessions').doc(opKey);
        const sessSnap = await tx.get(sessRef);
        if (sessSnap.exists) {
          const cur = (sessSnap.data() as { kuotaTerpakai?: number })
            .kuotaTerpakai;
          tx.set(
            sessRef,
            {
              kuotaTerpakai: Math.max(0, (cur || 1) - 1),
              updatedAt: nowMs,
            },
            { merge: true }
          );
        }
      }
    }

    for (const d of bookingSnap.docs) {
      const b = d.data() as DataBooking;
      if (b.status === 'Booked') {
        canceledBookingIds.push(b.id);
        tx.set(
          d.ref,
          {
            status: 'Canceled',
            alasanBatal: 'manual',
            catatanBatal: 'Akun pelanggan dihapus',
            sheetSyncStatus: 'pending',
          },
          { merge: true }
        );
        tx.set(
          db.collection('bookingsPublic').doc(b.id),
          { status: 'Canceled' },
          { merge: true }
        );
        for (const jam of getBookingCoveredSlots(b)) {
          tx.delete(
            db
              .collection('slotLocks')
              .doc(buildSlotLockId(b.capsterId, b.tanggal, jam))
          );
        }
      }
    }

    if (custSnap.exists) {
      tx.delete(custRef);
    }
  });

  for (const bId of canceledBookingIds) {
    await trySyncBookingNonBlocking(bId);
  }

  return { ok: true };
}

export type CapsterActionPayload =
  | { action: 'callWalkin'; walkinId: string; capsterId?: string }
  | {
      action: 'completeWalkin';
      walkinId: string;
      overrideDurationMinutes?: number;
      selectedServices?: SelectedServiceInput[];
      hargaFinal?: number;
    }
  | { action: 'cancelWalkin'; walkinId: string }
  | { action: 'startBooking'; bookingId: string }
  | {
      action: 'completeBooking';
      bookingId: string;
      overrideDurationMinutes?: number;
      hargaFinal?: number;
      diskonFinalPersen?: number;
    }
  | { action: 'cancelBookingManual'; bookingId: string }
  | {
      action: 'updateDailyQuota';
      operationalDayKey: string;
      maxQuota: number;
    }
  | {
      action: 'setCapsterDayOff';
      capsterId: string;
      tanggal: string;
      isLibur: boolean;
      alasanLibur?: string;
      forceCancelConflicts?: boolean;
    }
  | {
      action: 'setCapsterSlotManual';
      capsterId: string;
      tanggal: string;
      jam: string;
      mode: 'tersedia' | 'tidak_tersedia' | 'terisi_manual';
      catatan?: string;
      forceCancelConflict?: boolean;
    }
  | {
      action: 'createPromo';
      judul: string;
      deskripsi: string;
      layananId: string[];
      diskonMin: number;
      diskonMax: number;
      aktif: boolean;
      berlakuDari?: string;
      berlakuSampai?: string;
    }
  | {
      action: 'updatePromo';
      promoId: string;
      judul: string;
      deskripsi: string;
      layananId: string[];
      diskonMin: number;
      diskonMax: number;
      aktif: boolean;
      berlakuDari?: string;
      berlakuSampai?: string;
    }
  | { action: 'togglePromoActive'; promoId: string }
  | { action: 'deletePromo'; promoId: string }
  | {
      action: 'updateCapsterProfile';
      pengalaman: string;
      nomorWhatsApp: string;
      instagramCapster: string;
      instagramBarbershop: string;
    };

export async function executeCapsterActionServer(
  payload: CapsterActionPayload,
  capsterName = 'Hasan'
): Promise<ServiceResult<void>> {
  const db = getAdminDb();
  const nowMs = Date.now();
  await expireLateBookingsAndQueues(nowMs);

  switch (payload.action) {
    case 'callWalkin': {
      return db.runTransaction<ServiceResult<void>>(async (tx) => {
        const privRef = db.collection('queuePrivate').doc(payload.walkinId);
        const pubRef = db.collection('queuePublic').doc(payload.walkinId);
        const snap = await tx.get(privRef);
        if (!snap.exists) {
          return {
            ok: false,
            errorCode: 'NOT_FOUND',
            message: 'Antrean tidak ditemukan.',
          };
        }
        const target = snap.data() as DataAntreanWalkin;
        if (target.status !== 'Waiting') {
          return {
            ok: false,
            errorCode: 'INVALID_STATE',
            message: 'Hanya antrean berstatus Waiting yang dapat dipanggil.',
          };
        }
        const update = {
          status: 'In-Service',
          capsterId: payload.capsterId || 'hasan',
          waktuMulai: nowMs,
        };
        tx.set(privRef, update, { merge: true });
        tx.set(pubRef, update, { merge: true });
        return { ok: true };
      });
    }

    case 'completeWalkin': {
      const promosSnap = await db.collection('promos').get();
      const promos = promosSnap.docs.map((d) => d.data() as Promo);
      const servicesInput: SelectedServiceInput[] =
        payload.selectedServices && payload.selectedServices.length > 0
          ? payload.selectedServices
          : [{ itemId: 'premium-haircut', qty: 1 }];
      const pricing = calculateServicesPricing(servicesInput, promos, nowMs);
      const layananText =
        pricing.lines.length > 0
          ? pricing.lines
              .map((l) => (l.qty > 1 ? `${l.nama} (${l.qty}x)` : l.nama))
              .join(', ')
          : 'Premium Haircut';
      const kategoriText = mapServiceCategoriesToSheetCategoryLabel(
        pricing.lines.map((l) => l.kategoriNama || l.nama)
      );
      const hargaNormal =
        pricing.subtotalHarga > 0 ? pricing.subtotalHarga : 50_000;
      const hargaFinal =
        typeof payload.hargaFinal === 'number' && payload.hargaFinal >= 0
          ? Math.round(payload.hargaFinal)
          : pricing.totalEstimasiMax > 0
            ? pricing.totalEstimasiMax
            : hargaNormal;
      const potonganPromo = Math.max(0, hargaNormal - hargaFinal);

      const txRes = await db.runTransaction<ServiceResult<void>>(async (tx) => {
        const privRef = db.collection('queuePrivate').doc(payload.walkinId);
        const pubRef = db.collection('queuePublic').doc(payload.walkinId);
        const snap = await tx.get(privRef);
        if (!snap.exists) {
          return {
            ok: false,
            errorCode: 'NOT_FOUND',
            message: 'Antrean tidak ditemukan.',
          };
        }
        const target = snap.data() as DataAntreanWalkin;
        if (target.status !== 'In-Service') {
          return {
            ok: false,
            errorCode: 'INVALID_STATE',
            message:
              'Layanan harus berstatus In-Service sebelum diselesaikan.',
          };
        }
        const elapsedMin = target.waktuMulai
          ? Math.max(1, Math.round((nowMs - target.waktuMulai) / 60_000))
          : DEFAULT_DURATION_MINUTES;
        const durasiAktual =
          typeof payload.overrideDurationMinutes === 'number' &&
          payload.overrideDurationMinutes > 0
            ? Math.round(payload.overrideDurationMinutes)
            : elapsedMin;

        tx.set(
          privRef,
          {
            status: 'Selesai',
            waktuSelesai: nowMs,
            durasiAktual,
            layananRingkas: layananText,
            hargaFinal,
            sheetKategoriText: kategoriText,
            sheetHargaNormal: hargaNormal,
            sheetPotonganPromo: potonganPromo,
            sheetSyncStatus: 'pending',
          },
          { merge: true }
        );
        tx.set(
          pubRef,
          {
            status: 'Selesai',
            waktuSelesai: nowMs,
            durasiAktual,
            layananRingkas: layananText,
          },
          { merge: true }
        );

        if (target.customerId) {
          const custRef = db.collection('customers').doc(target.customerId);
          const custSnap = await tx.get(custRef);
          if (custSnap.exists) {
            const curTotal = (custSnap.data() as Customer).totalKunjungan || 0;
            tx.set(custRef, { totalKunjungan: curTotal + 1 }, { merge: true });
          }
        }
        return { ok: true };
      });

      if (txRes.ok) {
        await trySyncWalkinNonBlocking(payload.walkinId, {
          layananText,
          kategoriText,
          hargaNormal,
          potonganPromo,
          totalHarga: hargaFinal,
        });
      }
      return txRes;
    }

    case 'cancelWalkin': {
      return db.runTransaction<ServiceResult<void>>(async (tx) => {
        const privRef = db.collection('queuePrivate').doc(payload.walkinId);
        const pubRef = db.collection('queuePublic').doc(payload.walkinId);
        const snap = await tx.get(privRef);
        if (!snap.exists) {
          return {
            ok: false,
            errorCode: 'NOT_FOUND',
            message: 'Antrean tidak ditemukan.',
          };
        }
        const target = snap.data() as DataAntreanWalkin;
        if (target.status !== 'Waiting') {
          return {
            ok: false,
            errorCode: 'INVALID_STATE',
            message: 'Hanya antrean berstatus Waiting yang dapat dibatalkan.',
          };
        }
        const opKey = target.kunciHariOperasional || target.tanggal;
        const sessRef = db.collection('queueSessions').doc(opKey);
        const sessSnap = await tx.get(sessRef);

        tx.set(privRef, { status: 'Canceled' }, { merge: true });
        tx.set(pubRef, { status: 'Canceled' }, { merge: true });
        if (sessSnap.exists) {
          const cur = (sessSnap.data() as { kuotaTerpakai?: number })
            .kuotaTerpakai;
          tx.set(
            sessRef,
            {
              kuotaTerpakai: Math.max(0, (cur || 1) - 1),
              updatedAt: nowMs,
            },
            { merge: true }
          );
        }
        return { ok: true };
      });
    }

    case 'startBooking': {
      return db.runTransaction<ServiceResult<void>>(async (tx) => {
        const privRef = db.collection('bookingsPrivate').doc(payload.bookingId);
        const pubRef = db.collection('bookingsPublic').doc(payload.bookingId);
        const snap = await tx.get(privRef);
        if (!snap.exists) {
          return {
            ok: false,
            errorCode: 'NOT_FOUND',
            message: 'Booking tidak ditemukan.',
          };
        }
        const target = snap.data() as DataBooking;
        if (target.status !== 'Booked') {
          return {
            ok: false,
            errorCode: 'INVALID_STATE',
            message: 'Booking harus berstatus Booked untuk diproses.',
          };
        }
        tx.set(
          privRef,
          { status: 'In-Service', waktuMulai: nowMs },
          { merge: true }
        );
        tx.set(
          pubRef,
          { status: 'In-Service', waktuMulai: nowMs },
          { merge: true }
        );
        return { ok: true };
      });
    }

    case 'completeBooking': {
      const txRes = await db.runTransaction<ServiceResult<void>>(async (tx) => {
        const privRef = db.collection('bookingsPrivate').doc(payload.bookingId);
        const pubRef = db.collection('bookingsPublic').doc(payload.bookingId);
        const snap = await tx.get(privRef);
        if (!snap.exists) {
          return {
            ok: false,
            errorCode: 'NOT_FOUND',
            message: 'Booking tidak ditemukan.',
          };
        }
        const target = snap.data() as DataBooking;
        if (target.status !== 'In-Service') {
          return {
            ok: false,
            errorCode: 'INVALID_STATE',
            message: 'Booking harus berstatus In-Service sebelum diselesaikan.',
          };
        }
        const elapsedMin = target.waktuMulai
          ? Math.max(1, Math.round((nowMs - target.waktuMulai) / 60_000))
          : DEFAULT_DURATION_MINUTES;
        const durasiAktual =
          typeof payload.overrideDurationMinutes === 'number' &&
          payload.overrideDurationMinutes > 0
            ? Math.round(payload.overrideDurationMinutes)
            : elapsedMin;

        const fallbackHarga =
          target.totalEstimasiMax ?? target.subtotalHarga ?? 50_000;
        const resolvedHargaFinal =
          typeof payload.hargaFinal === 'number' && payload.hargaFinal >= 0
            ? Math.round(payload.hargaFinal)
            : fallbackHarga;

        const updatePriv: Record<string, unknown> = {
          status: 'Selesai',
          waktuSelesai: nowMs,
          durasiAktual,
          hargaFinal: resolvedHargaFinal,
          sheetSyncStatus: 'pending',
        };
        if (typeof payload.diskonFinalPersen === 'number') {
          updatePriv.diskonFinalPersen = payload.diskonFinalPersen;
        }

        tx.set(privRef, updatePriv, { merge: true });
        tx.set(
          pubRef,
          {
            status: 'Selesai',
            waktuSelesai: nowMs,
            durasiAktual,
          },
          { merge: true }
        );

        for (const jam of getBookingCoveredSlots(target)) {
          tx.delete(
            db
              .collection('slotLocks')
              .doc(buildSlotLockId(target.capsterId, target.tanggal, jam))
          );
        }

        if (target.customerId) {
          const custRef = db.collection('customers').doc(target.customerId);
          const custSnap = await tx.get(custRef);
          if (custSnap.exists) {
            const curTotal = (custSnap.data() as Customer).totalKunjungan || 0;
            tx.set(custRef, { totalKunjungan: curTotal + 1 }, { merge: true });
          }
        }
        return { ok: true };
      });

      if (txRes.ok) {
        await trySyncBookingNonBlocking(payload.bookingId);
      }
      return txRes;
    }

    case 'cancelBookingManual': {
      const txRes = await db.runTransaction<ServiceResult<void>>(async (tx) => {
        const privRef = db.collection('bookingsPrivate').doc(payload.bookingId);
        const pubRef = db.collection('bookingsPublic').doc(payload.bookingId);
        const snap = await tx.get(privRef);
        if (!snap.exists) {
          return {
            ok: false,
            errorCode: 'NOT_FOUND',
            message: 'Booking tidak ditemukan.',
          };
        }
        const target = snap.data() as DataBooking;
        if (target.status !== 'Booked') {
          return {
            ok: false,
            errorCode: 'INVALID_STATE',
            message: 'Hanya booking aktif yang dapat dibatalkan.',
          };
        }
        tx.set(
          privRef,
          {
            status: 'Canceled',
            alasanBatal: 'manual',
            catatanBatal: 'Dibatalkan oleh capster (terlambat > 15 menit)',
            sheetSyncStatus: 'pending',
          },
          { merge: true }
        );
        tx.set(pubRef, { status: 'Canceled' }, { merge: true });

        for (const jam of getBookingCoveredSlots(target)) {
          tx.delete(
            db
              .collection('slotLocks')
              .doc(buildSlotLockId(target.capsterId, target.tanggal, jam))
          );
        }
        return { ok: true };
      });

      if (txRes.ok) {
        await trySyncBookingNonBlocking(payload.bookingId);
      }
      return txRes;
    }

    case 'updateDailyQuota': {
      const safeMax = Math.max(0, Math.min(200, Math.round(payload.maxQuota)));
      const sessRef = db
        .collection('queueSessions')
        .doc(payload.operationalDayKey);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(sessRef);
        if (!snap.exists) {
          tx.set(sessRef, {
            sessionKey: payload.operationalDayKey,
            kuotaMaksimal: safeMax,
            kuotaTerpakai: 0,
            counter: 0,
            createdAt: nowMs,
            updatedAt: nowMs,
          });
        } else {
          tx.set(
            sessRef,
            { kuotaMaksimal: safeMax, updatedAt: nowMs },
            { merge: true }
          );
        }
      });
      return { ok: true };
    }

    case 'setCapsterDayOff': {
      const todayStr = getWibParts(nowMs).dateStr;
      if (payload.tanggal < todayStr) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Tanggal yang sudah lewat tidak dapat diubah.',
        };
      }

      const canceledIds: string[] = [];
      const txRes = await db.runTransaction<ServiceResult<void>>(async (tx) => {
        const bookingsQuery = db
          .collection('bookingsPrivate')
          .where('tanggal', '==', payload.tanggal);
        const schedRef = db
          .collection('schedules')
          .doc(`${payload.capsterId}_${payload.tanggal}`);

        const [bookingsSnap, schedSnap] = await Promise.all([
          tx.get(bookingsQuery),
          tx.get(schedRef),
        ]);

        const conflicts = payload.isLibur
          ? bookingsSnap.docs
              .map((d) => d.data() as DataBooking)
              .filter(
                (b) =>
                  b.capsterId === payload.capsterId &&
                  (b.status === 'Booked' || b.status === 'In-Service')
              )
          : [];

        if (conflicts.length > 0 && !payload.forceCancelConflicts) {
          return {
            ok: false,
            errorCode: 'BOOKING_CONFLICT',
            conflictBookings: conflicts,
            message: `Terdapat ${conflicts.length} booking pelanggan aktif pada tanggal ini. Batalkan booking tersebut secara eksplisit sebelum menandai hari libur.`,
          };
        }

        for (const cb of conflicts) {
          canceledIds.push(cb.id);
          tx.set(
            db.collection('bookingsPrivate').doc(cb.id),
            {
              status: 'Canceled',
              alasanBatal: 'capster_tidak_tersedia',
              catatanBatal:
                payload.alasanLibur?.trim() ||
                'Capster menandai libur/izin pada tanggal ini',
              sheetSyncStatus: 'pending',
            },
            { merge: true }
          );
          tx.set(
            db.collection('bookingsPublic').doc(cb.id),
            { status: 'Canceled' },
            { merge: true }
          );
          for (const jam of getBookingCoveredSlots(cb)) {
            tx.delete(
              db
                .collection('slotLocks')
                .doc(buildSlotLockId(cb.capsterId, cb.tanggal, jam))
            );
          }
        }

        const opHours = getOperationalHoursForDate(payload.tanggal);
        const existingSched = schedSnap.exists
          ? (schedSnap.data() as DataJadwalSlotCapster)
          : null;

        tx.set(schedRef, {
          capsterId: payload.capsterId,
          tanggal: payload.tanggal,
          jamKerja: { buka: opHours.buka, tutup: opHours.tutup },
          isLibur: payload.isLibur,
          alasanLibur: payload.isLibur
            ? payload.alasanLibur?.trim() || 'Libur / Izin Capster'
            : null,
          manualSlots: existingSched?.manualSlots || {},
        });

        return { ok: true };
      });

      for (const id of canceledIds) {
        await trySyncBookingNonBlocking(id);
      }
      return txRes;
    }

    case 'setCapsterSlotManual': {
      const todayStr = getWibParts(nowMs).dateStr;
      if (payload.tanggal < todayStr) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Tanggal yang sudah lewat tidak dapat diubah.',
        };
      }

      const canceledIds: string[] = [];
      const txRes = await db.runTransaction<ServiceResult<void>>(async (tx) => {
        const bookingsQuery = db
          .collection('bookingsPrivate')
          .where('tanggal', '==', payload.tanggal);
        const schedRef = db
          .collection('schedules')
          .doc(`${payload.capsterId}_${payload.tanggal}`);

        const [bookingsSnap, schedSnap] = await Promise.all([
          tx.get(bookingsQuery),
          tx.get(schedRef),
        ]);

        const activeBooking = bookingsSnap.docs
          .map((d) => d.data() as DataBooking)
          .find(
            (b) =>
              b.capsterId === payload.capsterId &&
              (b.status === 'Booked' || b.status === 'In-Service') &&
              getBookingCoveredSlots(b).includes(payload.jam)
          );

        if (
          activeBooking &&
          payload.mode !== 'tersedia' &&
          !payload.forceCancelConflict
        ) {
          return {
            ok: false,
            errorCode: 'BOOKING_CONFLICT',
            conflictBookings: [activeBooking],
            message: `Slot ${payload.jam} WIB sudah dibooking oleh ${activeBooking.nama} (${activeBooking.kodeTiket}). Konfirmasi pembatalan booking ini sebelum mengubah status slot.`,
          };
        }

        if (activeBooking && payload.forceCancelConflict) {
          canceledIds.push(activeBooking.id);
          tx.set(
            db.collection('bookingsPrivate').doc(activeBooking.id),
            {
              status: 'Canceled',
              alasanBatal: 'capster_tidak_tersedia',
              catatanBatal:
                payload.mode === 'tidak_tersedia'
                  ? payload.catatan?.trim() ||
                    'Slot ditandai tidak tersedia oleh capster'
                  : 'Slot dialihkan oleh capster',
              sheetSyncStatus: 'pending',
            },
            { merge: true }
          );
          tx.set(
            db.collection('bookingsPublic').doc(activeBooking.id),
            { status: 'Canceled' },
            { merge: true }
          );
          for (const jam of getBookingCoveredSlots(activeBooking)) {
            tx.delete(
              db
                .collection('slotLocks')
                .doc(
                  buildSlotLockId(
                    activeBooking.capsterId,
                    activeBooking.tanggal,
                    jam
                  )
                )
            );
          }
        }

        const opHours = getOperationalHoursForDate(payload.tanggal);
        const existingSched = schedSnap.exists
          ? (schedSnap.data() as DataJadwalSlotCapster)
          : null;
        const nextManualSlots: Record<string, ManualSlotEntry> = {
          ...(existingSched?.manualSlots || {}),
        };

        if (payload.mode === 'tersedia') {
          delete nextManualSlots[payload.jam];
        } else {
          nextManualSlots[payload.jam] = {
            tipe: payload.mode,
            catatan: payload.catatan?.trim() || undefined,
          };
        }

        tx.set(schedRef, {
          capsterId: payload.capsterId,
          tanggal: payload.tanggal,
          jamKerja: { buka: opHours.buka, tutup: opHours.tutup },
          isLibur: existingSched?.isLibur || false,
          alasanLibur: existingSched?.alasanLibur || null,
          manualSlots: nextManualSlots,
        });

        return { ok: true };
      });

      for (const id of canceledIds) {
        await trySyncBookingNonBlocking(id);
      }
      return txRes;
    }

    case 'createPromo':
    case 'updatePromo': {
      const judul = payload.judul.trim();
      if (judul.length < 3) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Judul promo wajib diisi minimal 3 karakter.',
        };
      }
      const validIds = Array.from(
        new Set(payload.layananId.filter((id) => Boolean(findServiceItemById(id))))
      );
      if (validIds.length === 0) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Pilih minimal satu layanan yang mendapat promo.',
        };
      }
      const minVal = Math.round(Number(payload.diskonMin));
      const maxVal = Math.round(Number(payload.diskonMax));
      if (
        Number.isNaN(minVal) ||
        Number.isNaN(maxVal) ||
        minVal < 0 ||
        maxVal > 100 ||
        minVal > maxVal
      ) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message:
            'Persentase diskon harus berada di antara 0–100% dan diskon minimal tidak boleh melebihi diskon maksimal.',
        };
      }
      const dari = payload.berlakuDari?.trim() || null;
      const sampai = payload.berlakuSampai?.trim() || null;
      if (dari && sampai && dari > sampai) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message:
            'Tanggal mulai promo tidak boleh lebih akhir dari tanggal berakhir.',
        };
      }

      const promoId =
        payload.action === 'updatePromo'
          ? payload.promoId
          : `promo-${nowMs}-${Math.random().toString(36).slice(2, 6)}`;

      const promoRef = db.collection('promos').doc(promoId);
      if (payload.action === 'updatePromo') {
        const snap = await promoRef.get();
        if (!snap.exists) {
          return {
            ok: false,
            errorCode: 'NOT_FOUND',
            message: 'Promo tidak ditemukan.',
          };
        }
      }

      await promoRef.set({
        id: promoId,
        judul,
        deskripsi: payload.deskripsi.trim(),
        layananId: validIds,
        diskonMin: minVal,
        diskonMax: maxVal,
        aktif: Boolean(payload.aktif),
        berlakuDari: dari,
        berlakuSampai: sampai,
        diperbaruiOleh: capsterName,
        diperbaruiPada: nowMs,
      });

      return { ok: true };
    }

    case 'togglePromoActive': {
      const promoRef = db.collection('promos').doc(payload.promoId);
      const snap = await promoRef.get();
      if (!snap.exists) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          message: 'Promo tidak ditemukan.',
        };
      }
      const cur = snap.data() as Promo;
      await promoRef.set(
        {
          aktif: !cur.aktif,
          diperbaruiOleh: capsterName,
          diperbaruiPada: nowMs,
        },
        { merge: true }
      );
      return { ok: true };
    }

    case 'deletePromo': {
      const promoRef = db.collection('promos').doc(payload.promoId);
      const snap = await promoRef.get();
      if (!snap.exists) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          message: 'Promo tidak ditemukan.',
        };
      }
      await promoRef.delete();
      return { ok: true };
    }

    case 'updateCapsterProfile': {
      const pengalamanTrim = payload.pengalaman.trim();
      if (pengalamanTrim.length < 5) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Teks pengalaman capster wajib diisi minimal 5 karakter.',
        };
      }
      const waCheck = validateIndonesianWhatsApp(payload.nomorWhatsApp);
      if (!waCheck.valid) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: waCheck.error,
        };
      }
      const igCapsterCheck = validateInstagramHandle(
        payload.instagramCapster,
        'Instagram Capster'
      );
      if (!igCapsterCheck.valid) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: igCapsterCheck.error,
        };
      }
      const igShopCheck = validateInstagramHandle(
        payload.instagramBarbershop,
        'Instagram Barbershop'
      );
      if (!igShopCheck.valid) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: igShopCheck.error,
        };
      }

      const profileRef = db.collection('capsterProfile').doc('hasan');
      const snap = await profileRef.get();
      const base: CapsterProfile = snap.exists
        ? (snap.data() as CapsterProfile)
        : getInitialCapsterProfile();

      await profileRef.set({
        ...base,
        pengalaman: pengalamanTrim,
        nomorWhatsApp: normalizeWaToLocal08(waCheck.normalized),
        instagramCapster: igCapsterCheck.cleaned,
        instagramBarbershop: igShopCheck.cleaned,
        diperbaruiPada: nowMs,
      });

      return { ok: true };
    }
  }
}

export async function getDefaultOperationalDoc(): Promise<OperationalConfigDoc> {
  return {
    kuotaHarianDefault: WALKIN_DAILY_QUOTA,
    weekdayBuka: OPERATIONAL_HOURS.weekday.buka,
    weekdayTutup: OPERATIONAL_HOURS.weekday.tutup,
    weekendBuka: OPERATIONAL_HOURS.weekend.buka,
    weekendTutup: OPERATIONAL_HOURS.weekend.tutup,
    updatedAt: Date.now(),
  };
}

export type { BookedServiceLine };
