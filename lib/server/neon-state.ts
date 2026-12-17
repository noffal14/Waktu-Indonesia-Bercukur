import { and, asc, eq, gte, inArray, or } from 'drizzle-orm';
import {
  bookings,
  bookingServices,
  capsterProfiles,
  capsterSchedules,
  capsters,
  operationalConfig as operationalConfigTable,
  promotions,
  promotionServices,
  queueSessions,
  scheduleManualSlots,
  users,
  walkinQueue,
} from '@/src/lib/schema';
import { db } from '@/src/lib/db';
import { getInitialCapsterProfile } from '@/lib/capster-profile';
import {
  getOperationalSessionKey,
  getWibParts,
} from '@/lib/barbershop-config';
import type {
  BarberDatabaseState,
  BookedServiceLine,
  Capster,
  Customer,
  DataAntreanWalkin,
  DataBooking,
  DataJadwalSlotCapster,
  DataKuotaAntrean,
  ManualSlotEntry,
  OperationalConfigDoc,
  Promo,
} from '@/lib/types';
import type { AuthUser } from '@/src/lib/auth-api';

export function mapWalkin(row: typeof walkinQueue.$inferSelect): DataAntreanWalkin {
  return {
    id: row.id,
    nomorAntrean: row.queueNumber,
    tanggal: row.serviceDate,
    kunciHariOperasional: row.operationalDay,
    namaPelanggan: row.customerName || row.publicName || 'Tamu',
    nomorWhatsApp: row.whatsapp || undefined,
    waktuAmbil: row.pickedAt.getTime(),
    status: row.status,
    capsterId: row.capsterId || undefined,
    waktuMulai: row.startedAt?.getTime(),
    waktuSelesai: row.finishedAt?.getTime(),
    durasiAktual: row.actualDurationMinutes ?? undefined,
    layananRingkas: row.serviceSummary || undefined,
    hargaFinal: row.finalPrice ?? undefined,
    sheetSyncStatus: row.sheetSyncStatus || undefined,
    sheetRowRef: row.sheetRowRef || undefined,
    sheetSyncError: row.sheetSyncError || undefined,
    ...(row.customerId ? { customerId: row.customerId } : {}),
  };
}

export function mapBooking(
  row: typeof bookings.$inferSelect,
  lines: BookedServiceLine[] = []
): DataBooking {
  return {
    id: row.id,
    kodeTiket: row.ticketCode,
    customerId: row.customerId || undefined,
    nama: row.customerName,
    nomorWhatsApp: row.whatsapp,
    capsterId: row.capsterId,
    tanggal: row.bookingDate,
    jamSlot: row.startTime.slice(0, 5),
    status: row.status,
    alasanBatal: row.cancelReason,
    catatanBatal: row.cancelNote || undefined,
    waktuDibuat: row.createdAt.getTime(),
    waktuMulai: row.startedAt?.getTime(),
    waktuSelesai: row.finishedAt?.getTime(),
    durasiAktual: row.actualDurationMinutes ?? undefined,
    layananDipilih: lines,
    durasiTotalMenit: row.totalDurationMinutes ?? undefined,
    slotTercakup: row.coveredSlots.map((time) => time.slice(0, 5)),
    subtotalHarga: row.subtotalPrice ?? undefined,
    potonganMin: row.discountMin ?? undefined,
    potonganMax: row.discountMax ?? undefined,
    totalEstimasiMin: row.estimatedTotalMin ?? undefined,
    totalEstimasiMax: row.estimatedTotalMax ?? undefined,
    promoJudul: row.promoTitles,
    hargaFinal: row.finalPrice ?? undefined,
    diskonFinalPersen: row.finalDiscountPercent ?? undefined,
    sheetSyncStatus: row.sheetSyncStatus || undefined,
    sheetRowRef: row.sheetRowRef || undefined,
    sheetSyncError: row.sheetSyncError || undefined,
  };
}

export function mapServiceLines(
  rows: (typeof bookingServices.$inferSelect)[]
): BookedServiceLine[] {
  return rows.map((row) => ({
    itemId: row.serviceId || '',
    nama: row.serviceName,
    kategoriNama: row.categoryName,
    hargaSatuan: row.unitPrice,
    qty: row.quantity,
    durasiMenit: row.durationMinutes,
    diskonMinPersen: row.discountMinPercent,
    diskonMaxPersen: row.discountMaxPercent,
  }));
}

export async function getBarberRealtimeState(
  user: AuthUser | null
): Promise<{
  publicState: Pick<
    BarberDatabaseState,
    | 'capsters'
    | 'capsterProfile'
    | 'operationalConfig'
    | 'walkinQueue'
    | 'quotas'
    | 'schedules'
    | 'bookings'
    | 'promos'
  >;
  customers: Customer[];
  privateWalkins: DataAntreanWalkin[];
  privateBookings: DataBooking[];
}> {
  const nowMs = Date.now();
  const today = getWibParts(nowMs).dateStr;
  const operationalDay = getOperationalSessionKey(nowMs);
  const activeQueueStatuses = ['Waiting', 'In-Service'] as const;
  const [configRows, quotaRows, queueRows, bookingRows, capsterRows, profileRows,
    scheduleRows, manualRows, promoRows, promotionServiceRows] = await Promise.all([
    db.select().from(operationalConfigTable).limit(1),
    db.select().from(queueSessions),
    db.select().from(walkinQueue).where(
      or(
        gte(walkinQueue.operationalDay, operationalDay),
        inArray(walkinQueue.status, [...activeQueueStatuses])
      )
    ),
    db.select().from(bookings).where(
      or(gte(bookings.bookingDate, today), inArray(bookings.status, ['Booked', 'In-Service']))
    ),
    db.select().from(capsters).where(eq(capsters.isActive, true)).orderBy(asc(capsters.name)),
    db.select().from(capsterProfiles),
    db.select().from(capsterSchedules).where(gte(capsterSchedules.scheduleDate, today)),
    db.select().from(scheduleManualSlots).where(gte(scheduleManualSlots.scheduleDate, today)),
    db.select().from(promotions),
    db.select().from(promotionServices),
  ]);

  const configRow = configRows[0];
  const operationalConfigState: OperationalConfigDoc | undefined = configRow
    ? {
        kuotaHarianDefault: configRow.dailyWalkinQuota,
        weekdayBuka: configRow.weekdayOpen,
        weekdayTutup: configRow.weekdayClose,
        weekendBuka: configRow.weekendOpen,
        weekendTutup: configRow.weekendClose,
        updatedAt: configRow.updatedAt.getTime(),
      }
    : undefined;
  const quotas: Record<string, DataKuotaAntrean> = Object.fromEntries(
    quotaRows.map((row) => [
      row.operationalDay,
      {
        tanggal: row.operationalDay,
        kuotaMaksimal: row.maxQuota,
        kuotaTerpakai: row.usedQuota,
      },
    ])
  );
  const scheduleMap: Record<string, DataJadwalSlotCapster> = {};
  for (const row of scheduleRows) {
    const key = `${row.capsterId}_${row.scheduleDate}`;
    const manualSlots: Record<string, ManualSlotEntry> = {};
    for (const slot of manualRows) {
      if (
        slot.capsterId === row.capsterId &&
        slot.scheduleDate === row.scheduleDate
      ) {
        manualSlots[slot.slotTime.slice(0, 5)] = {
          tipe: slot.type,
          catatan: slot.note || undefined,
        };
      }
    }
    scheduleMap[key] = {
      capsterId: row.capsterId,
      tanggal: row.scheduleDate,
      jamKerja: {
        buka: row.workStart.slice(0, 5),
        tutup: row.workEnd.slice(0, 5),
      },
      isLibur: row.isDayOff,
      alasanLibur: row.dayOffReason || undefined,
      manualSlots,
    };
  }
  const servicesByBooking = new Map<string, BookedServiceLine[]>();
  const allBookingServices = bookingRows.length
    ? await db.select().from(bookingServices).where(
        inArray(bookingServices.bookingId, bookingRows.map((row) => row.id))
      )
    : [];
  for (const row of allBookingServices) {
    const lines = servicesByBooking.get(row.bookingId) || [];
    lines.push(...mapServiceLines([row]));
    servicesByBooking.set(row.bookingId, lines);
  }
  const mappedBookings = bookingRows.map((row) =>
    mapBooking(row, servicesByBooking.get(row.id) || [])
  );
  const promoIdsByPromo = new Map<string, string[]>();
  for (const row of promotionServiceRows) {
    const serviceIds = promoIdsByPromo.get(row.promotionId) || [];
    serviceIds.push(row.serviceId);
    promoIdsByPromo.set(row.promotionId, serviceIds);
  }
  const promos: Promo[] = promoRows.map((row) => ({
    id: row.id,
    judul: row.title,
    deskripsi: row.description,
    layananId: promoIdsByPromo.get(row.id) || [],
    diskonMin: row.discountMinPercent,
    diskonMax: row.discountMaxPercent,
    aktif: row.isActive,
    berlakuDari: row.validFrom || undefined,
    berlakuSampai: row.validUntil || undefined,
    diperbaruiOleh: row.updatedBy,
    diperbaruiPada: row.updatedAt.getTime(),
  }));
  const profileRow = profileRows[0];
  const capsterProfile = profileRow
    ? {
        capsterId: profileRow.capsterId,
        nama: profileRow.name,
        gelar: profileRow.title,
        pengalaman: profileRow.experience,
        nomorWhatsApp: profileRow.whatsapp,
        instagramCapster: profileRow.instagramCapster,
        instagramBarbershop: profileRow.instagramBarbershop,
        diperbaruiPada: profileRow.updatedAt.getTime(),
      }
    : getInitialCapsterProfile();
  const mappedCapsters: Capster[] = capsterRows.map((row) => ({
    id: row.id,
    nama: row.name,
    gelar: row.title,
    spesialisasi: row.specialization,
    pengalaman: row.experience,
    username: row.username,
    fotoKey: (row.photoKey || 'hasan') as Capster['fotoKey'],
  }));

  let visibleWalkins = queueRows;
  let customerRows: (typeof users.$inferSelect)[] = [];
  if (user?.role === 'pelanggan') {
    visibleWalkins = queueRows.filter((row) => row.customerId === user.id);
  } else if (user?.role === 'capster') {
    customerRows = await db.select().from(users).where(eq(users.role, 'pelanggan'));
  }

  const customers = customerRows.map((row) => ({
    id: row.id,
    nama: row.name,
    nomorWhatsApp: row.whatsapp || '',
    email: row.email,
    capsterFavoritId: row.favoriteCapsterId || undefined,
    dibuatPada: row.createdAt.getTime(),
  }));
  let personalWalkinRows = visibleWalkins;
  let personalBookingRows = bookingRows;
  if (user?.role === 'pelanggan') {
    [personalWalkinRows, personalBookingRows] = await Promise.all([
      db.select().from(walkinQueue).where(eq(walkinQueue.customerId, user.id)),
      db.select().from(bookings).where(eq(bookings.customerId, user.id)),
    ]);
  }
  const personalServiceRows = personalBookingRows.length
    ? await db.select().from(bookingServices).where(
        inArray(
          bookingServices.bookingId,
          personalBookingRows.map((row) => row.id)
        )
      )
    : [];
  const personalLines = new Map<string, BookedServiceLine[]>();
  for (const row of personalServiceRows) {
    const lines = personalLines.get(row.bookingId) || [];
    lines.push(...mapServiceLines([row]));
    personalLines.set(row.bookingId, lines);
  }
  const privateWalkins = user ? personalWalkinRows.map(mapWalkin) : [];
  const privateBookings = user
    ? user.role === 'capster'
      ? mappedBookings
      : personalBookingRows.map((row) =>
          mapBooking(row, personalLines.get(row.id) || [])
        )
    : [];

  return {
    publicState: {
      capsters: mappedCapsters,
      capsterProfile,
      operationalConfig: operationalConfigState,
      walkinQueue: queueRows.map((row) => ({
        ...mapWalkin(row),
        namaPelanggan: row.publicName || 'Tamu',
        nomorWhatsApp: undefined,
        customerId: undefined,
      })),
      quotas,
      schedules: scheduleMap,
      bookings: mappedBookings.map((row) => ({
        ...row,
        nama: 'Pelanggan',
        nomorWhatsApp: '',
        customerId: undefined,
        layananDipilih: undefined,
        hargaFinal: undefined,
      })),
      promos,
    },
    customers:
      user?.role === 'pelanggan'
        ? [
            {
              id: user.id,
              nama: user.name,
              nomorWhatsApp: user.whatsapp || '',
              email: user.email,
              capsterFavoritId: user.favoriteCapsterId || undefined,
              dibuatPada: user.createdAt.getTime(),
            },
          ]
        : customers,
    privateWalkins,
    privateBookings,
  };
}
