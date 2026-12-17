import { randomUUID } from 'node:crypto';
import {
  and,
  eq,
  inArray,
  lt,
  sql,
} from 'drizzle-orm';
import { db } from '@/src/lib/db';
import {
  bookingServices,
  bookingSlotLocks,
  bookings,
  capsterProfiles,
  capsterSchedules,
  capsterSessions,
  capsters,
  operationalConfig,
  promotionServices,
  promotions,
  queueSessions,
  scheduleManualSlots,
  users,
  walkinQueue,
} from '@/src/lib/schema';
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
  getInitialCapsterProfile,
  normalizeWaToLocal08,
  validateInstagramHandle,
} from '@/lib/capster-profile';
import {
  calculateServicesPricing,
  findServiceItemById,
  mapServiceCategoriesToSheetCategoryLabel,
} from '@/lib/server/pricing-helpers';
import { mapBooking, mapServiceLines, mapWalkin } from '@/lib/server/neon-state';
import {
  syncBookingToSheet,
  syncWalkinCompletedToSheet,
  upsertCustomerToSheet,
} from '@/lib/server/sheets-service';
import type {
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
import { isUniqueViolation } from '@/src/lib/auth-api';

function validateWhatsApp(phone: string): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const cleaned = phone.replace(/[\s\-().]/g, '');
  const normalized = cleaned.startsWith('+62')
    ? `62${cleaned.slice(3)}`
    : cleaned.startsWith('0')
      ? `62${cleaned.slice(1)}`
      : cleaned;
  return /^628\d{8,12}$/.test(normalized)
    ? { valid: true, normalized }
    : { valid: false, normalized, error: 'Nomor WhatsApp tidak valid.' };
}

type DbOrTx = typeof db;

const CAPSTER_SESSION_TTL_MS = 90_000;

function activeBookingStatus(status: string) {
  return status === 'Booked' || status === 'In-Service';
}

function getBookingSlots(booking: DataBooking): string[] {
  if (booking.slotTercakup?.length) return booking.slotTercakup;
  const hours = getOperationalHoursForDate(booking.tanggal);
  const count = booking.durasiTotalMenit
    ? Math.max(1, Math.ceil(booking.durasiTotalMenit / 60))
    : 1;
  const validHours = generateHourSlots(hours.buka, hours.tutup);
  const index = validHours.indexOf(booking.jamSlot);
  return index < 0 ? [booking.jamSlot] : validHours.slice(index, index + count);
}

function getSlotSpan(
  start: string,
  count: number,
  available: string[]
): string[] | null {
  const index = available.indexOf(start);
  if (index < 0 || index + count > available.length) return null;
  return available.slice(index, index + count);
}

function toCustomer(user: typeof users.$inferSelect): Customer {
  return {
    id: user.id,
    nama: user.name,
    nomorWhatsApp: user.whatsapp || '',
    email: user.email,
    capsterFavoritId: user.favoriteCapsterId || undefined,
    dibuatPada: user.createdAt.getTime(),
  };
}

async function loadPromos(): Promise<Promo[]> {
  const [rows, serviceRows] = await Promise.all([
    db.select().from(promotions),
    db.select().from(promotionServices),
  ]);
  return rows.map((row) => ({
    id: row.id,
    judul: row.title,
    deskripsi: row.description,
    layananId: serviceRows
      .filter((service) => service.promotionId === row.id)
      .map((service) => service.serviceId),
    diskonMin: row.discountMinPercent,
    diskonMax: row.discountMaxPercent,
    aktif: row.isActive,
    berlakuDari: row.validFrom || undefined,
    berlakuSampai: row.validUntil || undefined,
    diperbaruiOleh: row.updatedBy,
    diperbaruiPada: row.updatedAt.getTime(),
  }));
}

async function loadBooking(bookingId: string): Promise<DataBooking | null> {
  const [row] = await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  if (!row) return null;
  const lines = await db
    .select()
    .from(bookingServices)
    .where(eq(bookingServices.bookingId, bookingId));
  return mapBooking(row, mapServiceLines(lines));
}

async function loadWalkin(walkinId: string): Promise<DataAntreanWalkin | null> {
  const [row] = await db
    .select()
    .from(walkinQueue)
    .where(eq(walkinQueue.id, walkinId))
    .limit(1);
  return row ? mapWalkin(row) : null;
}

export async function getDefaultDailyQuotaServer(): Promise<number> {
  const [config] = await db.select().from(operationalConfig).limit(1);
  return config?.dailyWalkinQuota ?? WALKIN_DAILY_QUOTA;
}

export async function getDefaultOperationalDoc(): Promise<OperationalConfigDoc> {
  const [row] = await db.select().from(operationalConfig).limit(1);
  return row
    ? {
        kuotaHarianDefault: row.dailyWalkinQuota,
        weekdayBuka: row.weekdayOpen,
        weekdayTutup: row.weekdayClose,
        weekendBuka: row.weekendOpen,
        weekendTutup: row.weekendClose,
        updatedAt: row.updatedAt.getTime(),
      }
    : {
        kuotaHarianDefault: WALKIN_DAILY_QUOTA,
        weekdayBuka: OPERATIONAL_HOURS.weekday.buka,
        weekdayTutup: OPERATIONAL_HOURS.weekday.tutup,
        weekendBuka: OPERATIONAL_HOURS.weekend.buka,
        weekendTutup: OPERATIONAL_HOURS.weekend.tutup,
        updatedAt: Date.now(),
      };
}

export async function trySyncBookingNonBlocking(
  bookingId: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const booking = await loadBooking(bookingId);
    if (!booking) return { ok: false, error: 'Booking tidak ditemukan.' };
    const [user] = booking.customerId
      ? await db.select().from(users).where(eq(users.id, booking.customerId)).limit(1)
      : [];
    const synced = await syncBookingToSheet(booking, user ? toCustomer(user) : null);
    await db
      .update(bookings)
      .set({
        sheetSyncStatus: 'synced',
        sheetRowRef: synced.rowRef,
        sheetSyncError: null,
      })
      .where(eq(bookings.id, bookingId));
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db
      .update(bookings)
      .set({ sheetSyncStatus: 'failed', sheetSyncError: message.slice(0, 450) })
      .where(eq(bookings.id, bookingId));
    console.error(`[Sheet Sync] Gagal sinkron booking ${bookingId}:`, message);
    return { ok: false, error: message };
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
  try {
    const walkin = await loadWalkin(walkinId);
    if (!walkin) return { ok: false, error: 'Walk-in tidak ditemukan.' };
    const [row] = await db
      .select()
      .from(walkinQueue)
      .where(eq(walkinQueue.id, walkinId))
      .limit(1);
    const [user] = walkin.customerId
      ? await db.select().from(users).where(eq(users.id, walkin.customerId)).limit(1)
      : [];
    const hargaFinal = options?.totalHarga ?? walkin.hargaFinal ?? 50_000;
    const hargaNormal = options?.hargaNormal ?? hargaFinal;
    const potonganPromo =
      options?.potonganPromo ?? Math.max(0, hargaNormal - hargaFinal);
    const result = await syncWalkinCompletedToSheet(walkin, {
      layananText: options?.layananText || walkin.layananRingkas || 'Premium Haircut',
      kategoriText: options?.kategoriText || 'Haircut',
      hargaNormal,
      potonganPromo,
      totalHarga: hargaFinal,
      customer: user ? toCustomer(user) : null,
    });
    await db
      .update(walkinQueue)
      .set({
        sheetSyncStatus: 'synced',
        sheetRowRef: result.rowRef,
        sheetSyncError: null,
      })
      .where(eq(walkinQueue.id, walkinId));
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db
      .update(walkinQueue)
      .set({ sheetSyncStatus: 'failed', sheetSyncError: message.slice(0, 450) })
      .where(eq(walkinQueue.id, walkinId));
    console.error(`[Sheet Sync] Gagal sinkron walk-in ${walkinId}:`, message);
    return { ok: false, error: message };
  }
}

export async function trySyncCustomerNonBlocking(
  uid: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const [user] = await db
      .select()
      .from(users)
      .where(and(eq(users.id, uid), eq(users.role, 'pelanggan')))
      .limit(1);
    if (!user) return { ok: false, error: 'Pelanggan tidak ditemukan.' };
    await upsertCustomerToSheet(toCustomer(user));
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[Sheet Sync] Gagal sinkron profil pelanggan ${uid}:`, message);
    return { ok: false, error: message };
  }
}

let lastMaintenanceCheckMs = 0;
export async function expireLateBookingsAndQueues(
  nowMs = Date.now(),
  options?: { force?: boolean }
): Promise<{ expiredBookings: number; expiredWalkins: number }> {
  if (!options?.force && nowMs - lastMaintenanceCheckMs < 20_000) {
    return { expiredBookings: 0, expiredWalkins: 0 };
  }
  lastMaintenanceCheckMs = nowMs;
  let expiredBookings = 0;
  let expiredWalkins = 0;
  const today = getWibParts(nowMs).dateStr;
  const activeDay = getOperationalSessionKey(nowMs);
  const candidates = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.status, 'Booked'), lt(bookings.bookingDate, today)));
  const dueToday = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.status, 'Booked'), eq(bookings.bookingDate, today)));
  for (const candidate of [...candidates, ...dueToday]) {
    const deadline =
      parseWibEpochMs(candidate.bookingDate, candidate.startTime.slice(0, 5)) +
      LATE_TOLERANCE_MINUTES * 60_000;
    if (nowMs <= deadline) continue;
    const updated = await db
      .update(bookings)
      .set({
        status: 'Canceled',
        cancelReason: 'otomatis',
        cancelNote: 'Terlambat melewati batas toleransi 15 menit',
        sheetSyncStatus: 'pending',
      })
      .where(and(eq(bookings.id, candidate.id), eq(bookings.status, 'Booked')))
      .returning({ id: bookings.id });
    if (updated.length) {
      expiredBookings++;
      await db
        .delete(bookingSlotLocks)
        .where(eq(bookingSlotLocks.bookingId, candidate.id));
      void trySyncBookingNonBlocking(candidate.id);
    }
  }
  const waiting = await db
    .select()
    .from(walkinQueue)
    .where(eq(walkinQueue.status, 'Waiting'));
  for (const item of waiting) {
    const hours = getOperationalHoursForDate(item.operationalDay);
    const closeMs = parseWibEpochMs(item.operationalDay, hours.tutup);
    if (item.operationalDay >= activeDay && nowMs < closeMs) continue;
    const updated = await db
      .update(walkinQueue)
      .set({ status: 'Kedaluwarsa' })
      .where(and(eq(walkinQueue.id, item.id), eq(walkinQueue.status, 'Waiting')))
      .returning({ id: walkinQueue.id });
    expiredWalkins += updated.length;
  }
  return { expiredBookings, expiredWalkins };
}

export async function runDailyReset(nowMs = Date.now()): Promise<{
  sessionKey: string;
  created: boolean;
  expiredBookings: number;
  expiredWalkins: number;
}> {
  const sessionKey = getOperationalSessionKey(nowMs);
  const maxQuota = await getDefaultDailyQuotaServer();
  const created = await db
    .insert(queueSessions)
    .values({
      operationalDay: sessionKey,
      maxQuota,
      usedQuota: 0,
      counter: 0,
    })
    .onConflictDoNothing()
    .returning({ operationalDay: queueSessions.operationalDay });
  const expired = await expireLateBookingsAndQueues(nowMs, { force: true });
  return { sessionKey, created: created.length > 0, ...expired };
}

export async function retryPendingSheetSyncs(): Promise<{
  attempted: number;
  succeeded: number;
  failed: number;
}> {
  const [bookingRows, walkinRows] = await Promise.all([
    db.select({ id: bookings.id }).from(bookings).where(
      inArray(bookings.sheetSyncStatus, ['pending', 'failed'])
    ),
    db.select({ id: walkinQueue.id }).from(walkinQueue).where(
      and(
        inArray(walkinQueue.sheetSyncStatus, ['pending', 'failed']),
        eq(walkinQueue.status, 'Selesai')
      )
    ),
  ]);
  let succeeded = 0;
  let failed = 0;
  for (const { id } of bookingRows) {
    if ((await trySyncBookingNonBlocking(id)).ok) succeeded++;
    else failed++;
  }
  for (const { id } of walkinRows) {
    if ((await trySyncWalkinNonBlocking(id)).ok) succeeded++;
    else failed++;
  }
  return { attempted: bookingRows.length + walkinRows.length, succeeded, failed };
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
  const shop = getShopOperationalStatus(nowMs);
  if (!shop.isOpen) {
    return {
      ok: false,
      errorCode: 'SHOP_CLOSED',
      message: shop.closedMessage || 'Barbershop sedang tutup.',
    };
  }
  const [customer] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, params.uid), eq(users.role, 'pelanggan')))
    .limit(1);
  if (!customer) {
    return {
      ok: false,
      errorCode: 'AUTH_REQUIRED',
      message: 'Silakan masuk ke akun pelanggan terlebih dahulu.',
    };
  }
  const defaultQuota = await getDefaultDailyQuotaServer();
  try {
    return await db.transaction(async (tx) => {
      const [lockedCustomer] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, customer.id), eq(users.role, 'pelanggan')))
        .for('update')
        .limit(1);
      if (!lockedCustomer) {
        return {
          ok: false,
          errorCode: 'AUTH_REQUIRED',
          message: 'Silakan masuk ke akun pelanggan terlebih dahulu.',
        };
      }
      await tx
        .insert(queueSessions)
        .values({
          operationalDay: shop.operationalDayKey,
          maxQuota: defaultQuota,
          usedQuota: 0,
          counter: 0,
        })
        .onConflictDoNothing();
      const [session] = await tx
        .select()
        .from(queueSessions)
        .where(eq(queueSessions.operationalDay, shop.operationalDayKey))
        .for('update')
        .limit(1);
      if (!session) throw new Error('Sesi antrean gagal dibuat.');

      const [existing] = await tx
        .select()
        .from(walkinQueue)
        .where(
          and(
            eq(walkinQueue.customerId, customer.id),
            eq(walkinQueue.operationalDay, shop.operationalDayKey),
            inArray(walkinQueue.status, ['Waiting', 'In-Service'])
          )
        )
        .limit(1);
      if (existing) {
        return {
          ok: false,
          errorCode: 'DUPLICATE_WALKIN',
          message: `Anda sudah memiliki antrean aktif hari ini (${existing.queueNumber}).`,
        };
      }
      if (session.usedQuota >= session.maxQuota) {
        return {
          ok: false,
          errorCode: 'QUOTA_FULL',
          message: 'Kuota antrean walk-in hari ini sudah penuh.',
        };
      }
      const todayWalkins = await tx
        .select()
        .from(walkinQueue)
        .where(eq(walkinQueue.operationalDay, shop.operationalDayKey));
      const todayBookings = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.bookingDate, shop.operationalDayKey));
      const completedDurations = [
        ...todayWalkins
          .filter((item) => item.status === 'Selesai' && item.actualDurationMinutes)
          .map((item) => item.actualDurationMinutes as number),
        ...todayBookings
          .filter((item) => item.status === 'Selesai' && item.actualDurationMinutes)
          .map((item) => item.actualDurationMinutes as number),
      ];
      const avg =
        completedDurations.length > 0
          ? Math.round(
              completedDurations.reduce((sum, duration) => sum + duration, 0) /
                completedDurations.length
            )
          : DEFAULT_DURATION_MINUTES;
      const waiting = todayWalkins.filter((item) => item.status === 'Waiting');
      const inServiceStarts = [
        ...todayWalkins
          .filter((item) => item.status === 'In-Service')
          .map((item) => item.startedAt?.getTime() || item.pickedAt.getTime()),
        ...todayBookings
          .filter((item) => item.status === 'In-Service')
          .map((item) => item.startedAt?.getTime() || item.createdAt.getTime()),
      ];
      const inServiceRemaining = inServiceStarts.length
        ? Math.min(
            ...inServiceStarts.map((startedAt) =>
              Math.max(0, avg - Math.floor((nowMs - startedAt) / 60_000))
            )
          )
        : 0;
      const estimatedMinutes = inServiceRemaining + waiting.length * avg;
      const estimatedStart = nowMs + estimatedMinutes * 60_000;
      const customerBookings = todayBookings.filter(
        (item) =>
          item.customerId === customer.id &&
          (item.status === 'Booked' || item.status === 'In-Service')
      );
      const bookingConflict = customerBookings.find((booking) => {
        if (booking.status === 'In-Service') return true;
        const slot = parseWibEpochMs(
          booking.bookingDate,
          booking.startTime.slice(0, 5)
        );
        return Math.abs(estimatedStart - slot) < 60 * 60_000;
      });
      if (bookingConflict) {
        return {
          ok: false,
          errorCode: 'SCHEDULE_CONFLICT',
          message: `Waktu perkiraan walk-in bentrok dengan booking pukul ${bookingConflict.startTime.slice(0, 5)} WIB.`,
        };
      }
      const ahead = waiting.length;
      const number = session.counter + 1;
      const id = randomUUID();
      const row = {
        id,
        queueNumber: `A${String(number).padStart(3, '0')}`,
        serviceDate: shop.operationalDayKey,
        operationalDay: shop.operationalDayKey,
        customerId: customer.id,
        customerName: customer.name,
        publicName: `${customer.name.slice(0, 2)}***`,
        whatsapp: customer.whatsapp || '',
        capsterId: params.capsterId || customer.favoriteCapsterId || 'hasan',
        pickedAt: new Date(nowMs),
        status: 'Waiting' as const,
        sheetSyncStatus: 'pending' as const,
      };
      await tx.insert(walkinQueue).values(row);
      await tx
        .update(queueSessions)
        .set({
          counter: number,
          usedQuota: session.usedQuota + 1,
          updatedAt: new Date(nowMs),
        })
        .where(eq(queueSessions.operationalDay, shop.operationalDayKey));
      const ticket: DataAntreanWalkin = {
        id: row.id,
        nomorAntrean: row.queueNumber,
        tanggal: row.serviceDate,
        kunciHariOperasional: row.operationalDay,
        namaPelanggan: row.customerName,
        nomorWhatsApp: row.whatsapp,
        waktuAmbil: nowMs,
        status: 'Waiting',
        capsterId: row.capsterId,
        customerId: row.customerId || undefined,
      };
      return {
        ok: true,
        data: {
          ticket,
          antreanDiDepan: ahead,
          estimasiMenit: estimatedMinutes,
        },
      };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return {
        ok: false,
        errorCode: 'DUPLICATE_WALKIN',
        message: 'Anda sudah memiliki antrean aktif hari ini.',
      };
    }
    throw error;
  }
}

export async function cancelCustomerWalkinServer(params: {
  uid: string;
  walkinId: string;
}): Promise<ServiceResult<void>> {
  return db.transaction(async (tx) => {
    const [target] = await tx
      .select()
      .from(walkinQueue)
      .where(eq(walkinQueue.id, params.walkinId))
      .for('update')
      .limit(1);
    if (!target) {
      return { ok: false, errorCode: 'NOT_FOUND', message: 'Antrean tidak ditemukan.' };
    }
    if (target.customerId !== params.uid) {
      return { ok: false, errorCode: 'UNAUTHORIZED', message: 'Antrean ini bukan milik akun Anda.' };
    }
    if (target.status !== 'Waiting') {
      return { ok: false, errorCode: 'INVALID_STATE', message: 'Hanya antrean Waiting yang dapat dibatalkan.' };
    }
    await tx
      .update(walkinQueue)
      .set({ status: 'Canceled' })
      .where(eq(walkinQueue.id, target.id));
    await tx
      .update(queueSessions)
      .set({
        usedQuota: sql`GREATEST(0, ${queueSessions.usedQuota} - 1)`,
        updatedAt: new Date(),
      })
      .where(eq(queueSessions.operationalDay, target.operationalDay));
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
  const now = new Date();
  const nowMs = now.getTime();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.tanggal)) {
    return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Tanggal booking tidak valid.' };
  }
  if (params.tanggal < getWibParts(nowMs).dateStr) {
    return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Tidak dapat memilih tanggal yang sudah lewat.' };
  }
  const [customer] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, params.uid), eq(users.role, 'pelanggan')))
    .limit(1);
  if (!customer) {
    return { ok: false, errorCode: 'AUTH_REQUIRED', message: 'Silakan masuk ke akun pelanggan terlebih dahulu.' };
  }
  const capsterId = params.capsterId || customer.favoriteCapsterId || 'hasan';
  const [capster] = await db
    .select({ id: capsters.id })
    .from(capsters)
    .where(and(eq(capsters.id, capsterId), eq(capsters.isActive, true)))
    .limit(1);
  if (!capster) {
    return { ok: false, errorCode: 'NOT_FOUND', message: 'Capster tidak ditemukan.' };
  }
  const selections = params.selectedServices ?? [{ itemId: 'premium-haircut', qty: 1 }];
  const promos = await loadPromos();
  const pricing = calculateServicesPricing(selections, promos, nowMs);
  if (!pricing.lines.length) {
    return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Pilih layanan yang valid.' };
  }
  const hours = getOperationalHoursForDate(params.tanggal);
  const validTimes = generateHourSlots(hours.buka, hours.tutup);
  const covered = getSlotSpan(params.jamSlot, pricing.slotsNeeded, validTimes);
  if (!covered) {
    return { ok: false, errorCode: 'VALIDATION_ERROR', message: `Durasi layanan melewati jam tutup (${hours.tutup} WIB).` };
  }
  if (nowMs >= parseWibEpochMs(params.tanggal, params.jamSlot)) {
    return { ok: false, errorCode: 'SLOT_TAKEN', message: 'Slot jam tersebut sudah terlewat.' };
  }
  const [schedule] = await db
    .select()
    .from(capsterSchedules)
    .where(
      and(
        eq(capsterSchedules.capsterId, capsterId),
        eq(capsterSchedules.scheduleDate, params.tanggal)
      )
    )
    .limit(1);
  if (schedule?.isDayOff) {
    return { ok: false, errorCode: 'CAPSTER_OFF', message: 'Capster tidak beroperasi pada tanggal ini.' };
  }
  if (schedule) {
    const manual = await db
      .select()
      .from(scheduleManualSlots)
      .where(
        and(
          eq(scheduleManualSlots.capsterId, capsterId),
          eq(scheduleManualSlots.scheduleDate, params.tanggal),
          inArray(scheduleManualSlots.slotTime, covered)
        )
      );
    if (manual.length) {
      return { ok: false, errorCode: 'SLOT_TAKEN', message: 'Slot baru saja diambil, silakan pilih slot lain.' };
    }
  }
  const today = getWibParts(nowMs).dateStr;
  const currentOpDay = getOperationalSessionKey(nowMs);
  const activeWalkins = params.tanggal === today
    ? await db
        .select()
        .from(walkinQueue)
        .where(
          and(
            eq(walkinQueue.customerId, customer.id),
            eq(walkinQueue.operationalDay, currentOpDay),
            inArray(walkinQueue.status, ['Waiting', 'In-Service'])
          )
        )
    : [];
  if (activeWalkins.length) {
    return { ok: false, errorCode: 'SCHEDULE_CONFLICT', message: 'Batalkan antrean aktif sebelum membuat booking.' };
  }
  const id = randomUUID();
  const ticketCode = `BK-${params.tanggal.replace(/-/g, '')}-${id.slice(0, 6).toUpperCase()}`;
  const booking: DataBooking = {
    id,
    kodeTiket: ticketCode,
    customerId: customer.id,
    nama: customer.name,
    nomorWhatsApp: customer.whatsapp || '',
    capsterId,
    tanggal: params.tanggal,
    jamSlot: params.jamSlot,
    status: 'Booked',
    alasanBatal: null,
    waktuDibuat: nowMs,
    layananDipilih: pricing.lines,
    durasiTotalMenit: pricing.durasiTotalMenit,
    slotTercakup: covered,
    subtotalHarga: pricing.subtotalHarga,
    potonganMin: pricing.potonganMin,
    potonganMax: pricing.potonganMax,
    totalEstimasiMin: pricing.totalEstimasiMin,
    totalEstimasiMax: pricing.totalEstimasiMax,
    promoJudul: pricing.promoJudul,
    sheetSyncStatus: 'pending',
  };
  try {
    const created = await db.transaction(async (tx) => {
      const [lockedCustomer] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, customer.id), eq(users.role, 'pelanggan')))
        .for('update')
        .limit(1);
      if (!lockedCustomer) return 'customer-missing';
      const [activeWalkin] = await tx
        .select({ id: walkinQueue.id })
        .from(walkinQueue)
        .where(
          and(
            eq(walkinQueue.customerId, customer.id),
            eq(walkinQueue.operationalDay, currentOpDay),
            inArray(walkinQueue.status, ['Waiting', 'In-Service'])
          )
        )
        .limit(1);
      if (activeWalkin) return 'active-walkin';
      await tx.insert(bookings).values({
        id,
        ticketCode,
        customerId: customer.id,
        customerName: customer.name,
        whatsapp: customer.whatsapp || '',
        capsterId,
        bookingDate: params.tanggal,
        startTime: params.jamSlot,
        coveredSlots: covered,
        status: 'Booked',
        createdAt: now,
        totalDurationMinutes: pricing.durasiTotalMenit,
        subtotalPrice: pricing.subtotalHarga,
        discountMin: pricing.potonganMin,
        discountMax: pricing.potonganMax,
        estimatedTotalMin: pricing.totalEstimasiMin,
        estimatedTotalMax: pricing.totalEstimasiMax,
        promoTitles: pricing.promoJudul,
        sheetSyncStatus: 'pending',
      });
      await tx.insert(bookingServices).values(
        pricing.lines.map((line) => ({
          bookingId: id,
          serviceId: line.itemId || null,
          serviceName: line.nama,
          categoryName: line.kategoriNama,
          unitPrice: line.hargaSatuan,
          quantity: line.qty,
          durationMinutes: line.durasiMenit,
          discountMinPercent: line.diskonMinPersen,
          discountMaxPercent: line.diskonMaxPersen,
        }))
      );
      await tx.insert(bookingSlotLocks).values(
        covered.map((slotTime) => ({ capsterId, bookingDate: params.tanggal, slotTime, bookingId: id }))
      );
      return 'created';
    });
    if (created === 'customer-missing') {
      return { ok: false, errorCode: 'AUTH_REQUIRED', message: 'Silakan masuk ke akun pelanggan terlebih dahulu.' };
    }
    if (created === 'active-walkin') {
      return { ok: false, errorCode: 'SCHEDULE_CONFLICT', message: 'Batalkan antrean aktif sebelum membuat booking.' };
    }
  } catch (error) {
    if (isUniqueViolation(error)) {
      return { ok: false, errorCode: 'SLOT_TAKEN', message: 'Slot baru saja diambil, silakan pilih slot lain.' };
    }
    throw error;
  }
  await trySyncBookingNonBlocking(id);
  return { ok: true, data: { booking: (await loadBooking(id)) || booking } };
}

export async function rescheduleBookingServer(params: {
  uid: string;
  bookingId: string;
  newCapsterId: string;
  newTanggal: string;
  newJamSlot: string;
}): Promise<ServiceResult<{ booking: DataBooking }>> {
  const nowMs = Date.now();
  if (params.newTanggal < getWibParts(nowMs).dateStr) {
    return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Tidak dapat memilih tanggal yang sudah lewat.' };
  }
  const existing = await loadBooking(params.bookingId);
  if (!existing) return { ok: false, errorCode: 'NOT_FOUND', message: 'Booking tidak ditemukan.' };
  if (existing.customerId !== params.uid) {
    return { ok: false, errorCode: 'UNAUTHORIZED', message: 'Booking ini bukan milik akun Anda.' };
  }
  if (existing.status !== 'Booked') {
    return { ok: false, errorCode: 'INVALID_STATE', message: 'Hanya booking Booked yang dapat diubah jadwalnya.' };
  }
  if (nowMs > parseWibEpochMs(existing.tanggal, existing.jamSlot) - RESCHEDULE_MIN_LEAD_MINUTES * 60_000) {
    return { ok: false, errorCode: 'RESCHEDULE_TOO_LATE', message: 'Ubah jadwal minimal 60 menit sebelum slot dimulai.' };
  }
  const capsterId = params.newCapsterId || existing.capsterId;
  const hours = getOperationalHoursForDate(params.newTanggal);
  const times = generateHourSlots(hours.buka, hours.tutup);
  const slots = getSlotSpan(
    params.newJamSlot,
    Math.max(1, Math.ceil((existing.durasiTotalMenit || 60) / 60)),
    times
  );
  if (!slots) return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Durasi booking melewati jam tutup toko.' };
  const [schedule] = await db.select().from(capsterSchedules).where(
    and(eq(capsterSchedules.capsterId, capsterId), eq(capsterSchedules.scheduleDate, params.newTanggal))
  ).limit(1);
  if (schedule?.isDayOff) return { ok: false, errorCode: 'CAPSTER_OFF', message: 'Capster tidak beroperasi pada tanggal yang dipilih.' };
  const id = existing.id;
  try {
    await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(bookings).where(eq(bookings.id, id)).for('update').limit(1);
      if (!locked || locked.customerId !== params.uid || locked.status !== 'Booked') {
        throw new Error('BOOKING_CHANGED');
      }
      await tx.delete(bookingSlotLocks).where(eq(bookingSlotLocks.bookingId, id));
      await tx.insert(bookingSlotLocks).values(
        slots.map((slotTime) => ({ capsterId, bookingDate: params.newTanggal, slotTime, bookingId: id }))
      );
      await tx.update(bookings).set({
        capsterId,
        bookingDate: params.newTanggal,
        startTime: params.newJamSlot,
        coveredSlots: slots,
        sheetSyncStatus: 'pending',
      }).where(eq(bookings.id, id));
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return { ok: false, errorCode: 'SLOT_TAKEN', message: 'Slot baru saja diambil, silakan pilih slot lain.' };
    }
    if (error instanceof Error && error.message === 'BOOKING_CHANGED') {
      return { ok: false, errorCode: 'INVALID_STATE', message: 'Booking sudah berubah atau tidak lagi aktif.' };
    }
    throw error;
  }
  await trySyncBookingNonBlocking(id);
  const booking = await loadBooking(id);
  return booking ? { ok: true, data: { booking } } : { ok: false, errorCode: 'NOT_FOUND', message: 'Booking tidak ditemukan.' };
}

export async function cancelCustomerBookingServer(params: {
  uid: string;
  bookingId: string;
}): Promise<ServiceResult<void>> {
  const result = await db.transaction<ServiceResult<void>>(async (tx) => {
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .for('update')
      .limit(1);
    if (!booking) return { ok: false, errorCode: 'NOT_FOUND', message: 'Booking tidak ditemukan.' };
    if (booking.customerId !== params.uid) return { ok: false, errorCode: 'UNAUTHORIZED', message: 'Booking ini bukan milik akun Anda.' };
    if (booking.status !== 'Booked') return { ok: false, errorCode: 'INVALID_STATE', message: 'Hanya booking Booked yang dapat dibatalkan.' };
    await tx.update(bookings).set({
      status: 'Canceled',
      cancelReason: 'manual',
      cancelNote: 'Dibatalkan oleh pelanggan',
      sheetSyncStatus: 'pending',
    }).where(eq(bookings.id, booking.id));
    await tx.delete(bookingSlotLocks).where(eq(bookingSlotLocks.bookingId, booking.id));
    return { ok: true };
  });
  if (result.ok) void trySyncBookingNonBlocking(params.bookingId);
  return result;
}

export async function deleteCustomerAccountServer(uid: string): Promise<ServiceResult<void>> {
  await db.transaction(async (tx) => {
    const activeWalkins = await tx.select().from(walkinQueue).where(
      and(eq(walkinQueue.customerId, uid), eq(walkinQueue.status, 'Waiting'))
    );
    for (const walkin of activeWalkins) {
      await tx.update(walkinQueue).set({ status: 'Canceled' }).where(eq(walkinQueue.id, walkin.id));
      await tx.update(queueSessions).set({
        usedQuota: sql`GREATEST(0, ${queueSessions.usedQuota} - 1)`,
      }).where(eq(queueSessions.operationalDay, walkin.operationalDay));
    }
    const activeBookings = await tx.select({ id: bookings.id }).from(bookings).where(
      and(eq(bookings.customerId, uid), eq(bookings.status, 'Booked'))
    );
    for (const booking of activeBookings) {
      await tx.update(bookings).set({
        status: 'Canceled',
        cancelReason: 'manual',
        cancelNote: 'Akun pelanggan dihapus',
        sheetSyncStatus: 'pending',
      }).where(eq(bookings.id, booking.id));
      await tx.delete(bookingSlotLocks).where(eq(bookingSlotLocks.bookingId, booking.id));
    }
    await tx.delete(users).where(eq(users.id, uid));
  });
  return { ok: true };
}

export type CapsterActionPayload =
  | { action: 'callWalkin'; walkinId: string; capsterId?: string }
  | { action: 'completeWalkin'; walkinId: string; overrideDurationMinutes?: number; selectedServices?: SelectedServiceInput[]; hargaFinal?: number }
  | { action: 'cancelWalkin'; walkinId: string }
  | { action: 'startBooking'; bookingId: string }
  | { action: 'completeBooking'; bookingId: string; overrideDurationMinutes?: number; hargaFinal?: number; diskonFinalPersen?: number }
  | { action: 'cancelBookingManual'; bookingId: string }
  | { action: 'updateDailyQuota'; operationalDayKey: string; maxQuota: number }
  | { action: 'setCapsterDayOff'; capsterId: string; tanggal: string; isLibur: boolean; alasanLibur?: string; forceCancelConflicts?: boolean }
  | { action: 'setCapsterSlotManual'; capsterId: string; tanggal: string; jam: string; mode: 'tersedia' | 'tidak_tersedia' | 'terisi_manual'; catatan?: string; forceCancelConflict?: boolean }
  | { action: 'createPromo'; judul: string; deskripsi: string; layananId: string[]; diskonMin: number; diskonMax: number; aktif: boolean; berlakuDari?: string; berlakuSampai?: string }
  | { action: 'updatePromo'; promoId: string; judul: string; deskripsi: string; layananId: string[]; diskonMin: number; diskonMax: number; aktif: boolean; berlakuDari?: string; berlakuSampai?: string }
  | { action: 'togglePromoActive'; promoId: string }
  | { action: 'deletePromo'; promoId: string }
  | { action: 'updateCapsterProfile'; pengalaman: string; nomorWhatsApp: string; instagramCapster: string; instagramBarbershop: string };

export async function executeCapsterActionServer(
  payload: CapsterActionPayload,
  capsterId: string,
  capsterName = 'Capster'
): Promise<ServiceResult<void>> {
  const now = new Date();
  const nowMs = now.getTime();
  switch (payload.action) {
    case 'callWalkin': {
      return db.transaction(async (tx) => {
        const [target] = await tx
          .select()
          .from(walkinQueue)
          .where(eq(walkinQueue.id, payload.walkinId))
          .for('update')
          .limit(1);
        if (
          !target ||
          target.status !== 'Waiting' ||
          (target.capsterId && target.capsterId !== capsterId)
        ) {
          return {
            ok: false,
            errorCode: 'INVALID_STATE',
            message: 'Antrean tidak ditemukan, bukan milik Anda, atau sudah berubah.',
          } satisfies ServiceResult<void>;
        }
        await tx
          .update(walkinQueue)
          .set({ status: 'In-Service', capsterId, startedAt: now })
          .where(eq(walkinQueue.id, target.id));
        return { ok: true } satisfies ServiceResult<void>;
      });
    }
    case 'completeWalkin': {
      const [target] = await db.select().from(walkinQueue).where(eq(walkinQueue.id, payload.walkinId)).limit(1);
      if (!target || target.status !== 'In-Service' || target.capsterId !== capsterId) {
        return { ok: false, errorCode: 'INVALID_STATE', message: 'Antrean harus sedang dilayani oleh Anda.' };
      }
      const promos = await loadPromos();
      const input = payload.selectedServices?.length ? payload.selectedServices : [{ itemId: 'premium-haircut', qty: 1 }];
      const pricing = calculateServicesPricing(input, promos, nowMs);
      const normalPrice = pricing.subtotalHarga || 50_000;
      const finalPrice = typeof payload.hargaFinal === 'number' && payload.hargaFinal >= 0
        ? Math.round(payload.hargaFinal)
        : pricing.totalEstimasiMax || normalPrice;
      const linesText = pricing.lines.map((line) => line.qty > 1 ? `${line.nama} (${line.qty}x)` : line.nama).join(', ') || 'Premium Haircut';
      const duration = payload.overrideDurationMinutes && payload.overrideDurationMinutes > 0
        ? Math.round(payload.overrideDurationMinutes)
        : target.startedAt
          ? Math.max(1, Math.round((nowMs - target.startedAt.getTime()) / 60_000))
          : DEFAULT_DURATION_MINUTES;
      const result = await db.update(walkinQueue).set({
        status: 'Selesai',
        finishedAt: now,
        actualDurationMinutes: duration,
        serviceSummary: linesText,
        finalPrice,
        sheetSyncStatus: 'pending',
      }).where(and(eq(walkinQueue.id, target.id), eq(walkinQueue.status, 'In-Service'))).returning({ id: walkinQueue.id });
      if (!result.length) return { ok: false, errorCode: 'INVALID_STATE', message: 'Antrean sudah berubah.' };
      void trySyncWalkinNonBlocking(target.id, {
        layananText: linesText,
        kategoriText: mapServiceCategoriesToSheetCategoryLabel(pricing.lines.map((line) => line.kategoriNama)),
        hargaNormal: normalPrice,
        potonganPromo: Math.max(0, normalPrice - finalPrice),
        totalHarga: finalPrice,
      });
      return { ok: true };
    }
    case 'cancelWalkin': {
      const [target] = await db.select().from(walkinQueue).where(eq(walkinQueue.id, payload.walkinId)).limit(1);
      if (!target || target.status !== 'Waiting' || (target.capsterId && target.capsterId !== capsterId)) {
        return { ok: false, errorCode: 'INVALID_STATE', message: 'Hanya antrean Waiting milik Anda yang dapat dibatalkan.' };
      }
      await db.transaction(async (tx) => {
        await tx.update(walkinQueue).set({ status: 'Canceled' }).where(eq(walkinQueue.id, target.id));
        await tx.update(queueSessions).set({ usedQuota: sql`GREATEST(0, ${queueSessions.usedQuota} - 1)` }).where(eq(queueSessions.operationalDay, target.operationalDay));
      });
      return { ok: true };
    }
    case 'startBooking': {
      const result = await db.update(bookings).set({
        status: 'In-Service',
        startedAt: now,
      }).where(and(
        eq(bookings.id, payload.bookingId),
        eq(bookings.capsterId, capsterId),
        eq(bookings.status, 'Booked'),
      )).returning({ id: bookings.id });
      return result.length ? { ok: true } : { ok: false, errorCode: 'INVALID_STATE', message: 'Booking tidak aktif atau bukan milik Anda.' };
    }
    case 'completeBooking': {
      const [target] = await db.select().from(bookings).where(and(eq(bookings.id, payload.bookingId), eq(bookings.capsterId, capsterId))).limit(1);
      if (!target || target.status !== 'In-Service') return { ok: false, errorCode: 'INVALID_STATE', message: 'Booking harus sedang dilayani.' };
      const duration = payload.overrideDurationMinutes && payload.overrideDurationMinutes > 0
        ? Math.round(payload.overrideDurationMinutes)
        : target.startedAt
          ? Math.max(1, Math.round((nowMs - target.startedAt.getTime()) / 60_000))
          : DEFAULT_DURATION_MINUTES;
      const fallbackPrice = target.estimatedTotalMax ?? target.subtotalPrice ?? 50_000;
      const finalPrice = typeof payload.hargaFinal === 'number' && payload.hargaFinal >= 0 ? Math.round(payload.hargaFinal) : fallbackPrice;
      await db.transaction(async (tx) => {
        await tx.update(bookings).set({
          status: 'Selesai',
          finishedAt: now,
          actualDurationMinutes: duration,
          finalPrice,
          finalDiscountPercent: payload.diskonFinalPersen,
          sheetSyncStatus: 'pending',
        }).where(eq(bookings.id, target.id));
        await tx.delete(bookingSlotLocks).where(eq(bookingSlotLocks.bookingId, target.id));
      });
      void trySyncBookingNonBlocking(target.id);
      return { ok: true };
    }
    case 'cancelBookingManual': {
      const [target] = await db.select().from(bookings).where(and(eq(bookings.id, payload.bookingId), eq(bookings.capsterId, capsterId))).limit(1);
      if (!target || target.status !== 'Booked') return { ok: false, errorCode: 'INVALID_STATE', message: 'Hanya booking aktif milik Anda yang dapat dibatalkan.' };
      await db.transaction(async (tx) => {
        await tx.update(bookings).set({
          status: 'Canceled',
          cancelReason: 'manual',
          cancelNote: 'Dibatalkan oleh capster (terlambat > 15 menit)',
          sheetSyncStatus: 'pending',
        }).where(eq(bookings.id, target.id));
        await tx.delete(bookingSlotLocks).where(eq(bookingSlotLocks.bookingId, target.id));
      });
      void trySyncBookingNonBlocking(target.id);
      return { ok: true };
    }
    case 'updateDailyQuota': {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(payload.operationalDayKey)) return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Tanggal kuota tidak valid.' };
      const maxQuota = Math.max(0, Math.min(200, Math.round(payload.maxQuota)));
      const [current] = await db.select().from(queueSessions).where(eq(queueSessions.operationalDay, payload.operationalDayKey)).limit(1);
      if (current) await db.update(queueSessions).set({ maxQuota, updatedAt: now }).where(eq(queueSessions.operationalDay, payload.operationalDayKey));
      else await db.insert(queueSessions).values({ operationalDay: payload.operationalDayKey, maxQuota, usedQuota: 0, counter: 0 });
      return { ok: true };
    }
    case 'setCapsterDayOff': {
      if (payload.tanggal < getWibParts(nowMs).dateStr) return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Tanggal yang sudah lewat tidak dapat diubah.' };
      const activeRows = await db.select().from(bookings).where(and(eq(bookings.capsterId, capsterId), eq(bookings.bookingDate, payload.tanggal), inArray(bookings.status, ['Booked', 'In-Service'])));
      const active = await Promise.all(activeRows.map(async (row) => {
        const lines = await db.select().from(bookingServices).where(eq(bookingServices.bookingId, row.id));
        return mapBooking(row, mapServiceLines(lines));
      }));
      if (payload.isLibur && active.length && !payload.forceCancelConflicts) {
        return { ok: false, errorCode: 'BOOKING_CONFLICT', conflictBookings: active, message: `Terdapat ${active.length} booking aktif. Batalkan secara eksplisit sebelum menandai hari libur.` };
      }
      await db.transaction(async (tx) => {
        if (payload.isLibur && payload.forceCancelConflicts) {
          for (const booking of active) {
            await tx.update(bookings).set({
              status: 'Canceled',
              cancelReason: 'capster_tidak_tersedia',
              cancelNote: payload.alasanLibur?.trim() || 'Capster menandai libur/izin',
              sheetSyncStatus: 'pending',
            }).where(eq(bookings.id, booking.id));
            await tx.delete(bookingSlotLocks).where(eq(bookingSlotLocks.bookingId, booking.id));
          }
        }
        const hours = getOperationalHoursForDate(payload.tanggal);
        await tx.insert(capsterSchedules).values({
          capsterId,
          scheduleDate: payload.tanggal,
          workStart: hours.buka,
          workEnd: hours.tutup,
          isDayOff: payload.isLibur,
          dayOffReason: payload.isLibur ? payload.alasanLibur?.trim() || 'Libur / Izin Capster' : null,
        }).onConflictDoUpdate({
          target: [capsterSchedules.capsterId, capsterSchedules.scheduleDate],
          set: {
            isDayOff: payload.isLibur,
            dayOffReason: payload.isLibur ? payload.alasanLibur?.trim() || 'Libur / Izin Capster' : null,
          },
        });
      });
      for (const booking of active) if (payload.forceCancelConflicts) void trySyncBookingNonBlocking(booking.id);
      return { ok: true };
    }
    case 'setCapsterSlotManual': {
      if (payload.tanggal < getWibParts(nowMs).dateStr) return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Tanggal yang sudah lewat tidak dapat diubah.' };
      const activeRows = await db.select().from(bookings).where(and(eq(bookings.capsterId, capsterId), eq(bookings.bookingDate, payload.tanggal), inArray(bookings.status, ['Booked', 'In-Service'])));
      let conflict: DataBooking | undefined;
      for (const row of activeRows) {
        const lines = await db.select().from(bookingServices).where(eq(bookingServices.bookingId, row.id));
        const mapped = mapBooking(row, mapServiceLines(lines));
        if (getBookingSlots(mapped).includes(payload.jam)) conflict = mapped;
      }
      if (conflict && payload.mode !== 'tersedia' && !payload.forceCancelConflict) {
        return { ok: false, errorCode: 'BOOKING_CONFLICT', conflictBookings: [conflict], message: `Slot ${payload.jam} WIB sudah dibooking oleh ${conflict.nama} (${conflict.kodeTiket}).` };
      }
      await db.transaction(async (tx) => {
        if (conflict && payload.forceCancelConflict) {
          await tx.update(bookings).set({
            status: 'Canceled',
            cancelReason: 'capster_tidak_tersedia',
            cancelNote: payload.catatan?.trim() || 'Slot diubah oleh capster',
            sheetSyncStatus: 'pending',
          }).where(eq(bookings.id, conflict.id));
          await tx.delete(bookingSlotLocks).where(eq(bookingSlotLocks.bookingId, conflict.id));
        }
        const hours = getOperationalHoursForDate(payload.tanggal);
        await tx.insert(capsterSchedules).values({
          capsterId,
          scheduleDate: payload.tanggal,
          workStart: hours.buka,
          workEnd: hours.tutup,
        }).onConflictDoNothing();
        await tx.delete(scheduleManualSlots).where(and(
          eq(scheduleManualSlots.capsterId, capsterId),
          eq(scheduleManualSlots.scheduleDate, payload.tanggal),
          eq(scheduleManualSlots.slotTime, payload.jam),
        ));
        if (payload.mode !== 'tersedia') {
          await tx.insert(scheduleManualSlots).values({
            capsterId,
            scheduleDate: payload.tanggal,
            slotTime: payload.jam,
            type: payload.mode,
            note: payload.catatan?.trim() || null,
          });
        }
      });
      if (conflict && payload.forceCancelConflict) void trySyncBookingNonBlocking(conflict.id);
      return { ok: true };
    }
    case 'createPromo':
    case 'updatePromo': {
      const title = payload.judul.trim();
      const serviceIds = [...new Set(payload.layananId.filter((id) => Boolean(findServiceItemById(id))))];
      if (title.length < 3 || !serviceIds.length) return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Judul promo dan minimal satu layanan wajib diisi.' };
      if (payload.diskonMin < 0 || payload.diskonMax > 100 || payload.diskonMin > payload.diskonMax) return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Rentang diskon tidak valid.' };
      if (payload.berlakuDari && payload.berlakuSampai && payload.berlakuDari > payload.berlakuSampai) return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Tanggal promo tidak valid.' };
      const id = payload.action === 'updatePromo' ? payload.promoId : `promo-${randomUUID()}`;
      await db.transaction(async (tx) => {
        await tx.insert(promotions).values({
          id,
          title,
          description: payload.deskripsi.trim(),
          discountMinPercent: Math.round(payload.diskonMin),
          discountMaxPercent: Math.round(payload.diskonMax),
          isActive: payload.aktif,
          validFrom: payload.berlakuDari || null,
          validUntil: payload.berlakuSampai || null,
          updatedBy: capsterName,
          updatedAt: now,
        }).onConflictDoUpdate({
          target: promotions.id,
          set: {
            title,
            description: payload.deskripsi.trim(),
            discountMinPercent: Math.round(payload.diskonMin),
            discountMaxPercent: Math.round(payload.diskonMax),
            isActive: payload.aktif,
            validFrom: payload.berlakuDari || null,
            validUntil: payload.berlakuSampai || null,
            updatedBy: capsterName,
            updatedAt: now,
          },
        });
        await tx.delete(promotionServices).where(eq(promotionServices.promotionId, id));
        await tx.insert(promotionServices).values(serviceIds.map((serviceId) => ({ promotionId: id, serviceId })));
      });
      return { ok: true };
    }
    case 'togglePromoActive': {
      const [promo] = await db.select().from(promotions).where(eq(promotions.id, payload.promoId)).limit(1);
      if (!promo) return { ok: false, errorCode: 'NOT_FOUND', message: 'Promo tidak ditemukan.' };
      await db.update(promotions).set({ isActive: !promo.isActive, updatedBy: capsterName, updatedAt: now }).where(eq(promotions.id, promo.id));
      return { ok: true };
    }
    case 'deletePromo': {
      const deleted = await db.delete(promotions).where(eq(promotions.id, payload.promoId)).returning({ id: promotions.id });
      return deleted.length ? { ok: true } : { ok: false, errorCode: 'NOT_FOUND', message: 'Promo tidak ditemukan.' };
    }
    case 'updateCapsterProfile': {
      const experience = payload.pengalaman.trim();
      if (experience.length < 5) return { ok: false, errorCode: 'VALIDATION_ERROR', message: 'Pengalaman capster wajib diisi minimal 5 karakter.' };
      const wa = validateWhatsApp(payload.nomorWhatsApp);
      if (!wa.valid) return { ok: false, errorCode: 'VALIDATION_ERROR', message: wa.error };
      const igBarber = validateInstagramHandle(payload.instagramCapster, 'Instagram Capster');
      const igShop = validateInstagramHandle(payload.instagramBarbershop, 'Instagram Barbershop');
      if (!igBarber.valid) return { ok: false, errorCode: 'VALIDATION_ERROR', message: igBarber.error };
      if (!igShop.valid) return { ok: false, errorCode: 'VALIDATION_ERROR', message: igShop.error };
      const [profile] = await db.select().from(capsterProfiles).where(eq(capsterProfiles.capsterId, capsterId)).limit(1);
      const defaults = getInitialCapsterProfile();
      await db.insert(capsterProfiles).values({
        capsterId,
        name: profile?.name || defaults.nama,
        title: profile?.title || defaults.gelar,
        experience,
        whatsapp: normalizeWaToLocal08(wa.normalized),
        instagramCapster: igBarber.cleaned,
        instagramBarbershop: igShop.cleaned,
        updatedAt: now,
      }).onConflictDoUpdate({
        target: capsterProfiles.capsterId,
        set: {
          experience,
          whatsapp: normalizeWaToLocal08(wa.normalized),
          instagramCapster: igBarber.cleaned,
          instagramBarbershop: igShop.cleaned,
          updatedAt: now,
        },
      });
      return { ok: true };
    }
  }
}
