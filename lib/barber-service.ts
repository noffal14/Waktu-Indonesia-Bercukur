import {
  addDaysWib,
  DEFAULT_DURATION_MINUTES,
  formatDateIndoWib,
  formatShortDateIndoWib,
  generateHourSlots,
  getOperationalHoursForDate,
  parseWibEpochMs,
  WALKIN_DAILY_QUOTA,
  getWibParts,
} from './barbershop-config';
import { CapsterProfile, getInitialCapsterProfile } from './capster-profile';
import { getInitialSystemPromos, isPromoActiveNow } from './services-catalog';
import type {
  BarberDatabaseState,
  Capster,
  CapsterSheetResponse,
  ComputedSlotInfo,
  Customer,
  DataAntreanWalkin,
  DataBooking,
  DataJadwalSlotCapster,
  DataKuotaAntrean,
  InServiceDetail,
  Promo,
  QueueEstimationSummary,
  SelectedServiceInput,
  ServiceResult,
  SlotStatus,
} from './types';

const CAPSTER_SESSION_STORAGE_KEY = 'wib_capster_session_id';
const CAPSTER_NOTICE_STORAGE_KEY = 'wib_capster_session_notice';

const LEGACY_LOCALSTORAGE_KEYS = [
  'wib_barbershop_state_v1',
  'wib_barbershop_state_v2',
  'wib_barbershop_state_v3',
  'wib_barbershop_state_v4',
  'wib_barbershop_state_v5',
  'wib_barbershop_state_v6',
  'wib_session_role',
  'wib_customer_session_id',
  'wib_customer_walkin_id',
  'wib_customer_booking_code',
];

export const SYSTEM_CAPSTERS: Capster[] = [
  {
    id: 'hasan',
    nama: 'Hasan',
    gelar: 'Capster Senior',
    spesialisasi: 'Classic Taper, Pompadour & Rapikan Jenggot',
    pengalaman: '2 tahun pengalaman menjadi capster di Waktu Indonesia Bercukur',
    username: 'hasan',
    fotoKey: 'hasan',
  },
];

export function clearLegacyBrowserStorage(): void {
  if (typeof window === 'undefined') return;
  for (const key of LEGACY_LOCALSTORAGE_KEYS) {
    window.localStorage.removeItem(key);
  }
}

export function getExistingCapsterSessionId(): string | null {
  if (typeof window === 'undefined') return null;
  return window.sessionStorage.getItem(CAPSTER_SESSION_STORAGE_KEY);
}

export function getOrCreateCapsterSessionId(): string {
  const existing = getExistingCapsterSessionId();
  if (existing) return existing;
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `cs-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  if (typeof window !== 'undefined') {
    window.sessionStorage.setItem(CAPSTER_SESSION_STORAGE_KEY, id);
  }
  return id;
}

export function clearCapsterSessionId(): void {
  if (typeof window !== 'undefined') {
    window.sessionStorage.removeItem(CAPSTER_SESSION_STORAGE_KEY);
  }
}

export function setCapsterSessionNoticeStorage(message: string): void {
  if (typeof window !== 'undefined') {
    window.sessionStorage.setItem(CAPSTER_NOTICE_STORAGE_KEY, message);
  }
}

export function getCapsterSessionNoticeStorage(): string | null {
  return typeof window === 'undefined'
    ? null
    : window.sessionStorage.getItem(CAPSTER_NOTICE_STORAGE_KEY);
}

export function clearCapsterSessionNoticeStorage(): void {
  if (typeof window !== 'undefined') {
    window.sessionStorage.removeItem(CAPSTER_NOTICE_STORAGE_KEY);
  }
}

export function normalizeWhatsAppTo628(phone: string): string {
  const cleaned = phone.replace(/[\s\-().]/g, '');
  if (cleaned.startsWith('+62')) return `62${cleaned.slice(3)}`;
  if (cleaned.startsWith('62')) return cleaned;
  if (cleaned.startsWith('0')) return `62${cleaned.slice(1)}`;
  return cleaned;
}

export function formatWhatsAppDisplay(phone: string): string {
  if (!phone) return '-';
  return phone.startsWith('62') ? `0${phone.slice(2)}` : phone;
}

export function validateIndonesianWhatsApp(phone: string): {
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
      error: 'Gunakan nomor WhatsApp Indonesia yang valid (format 08xx atau 628xx, 10–14 digit).',
    };
  }
  return { valid: true, normalized };
}

export function validateEmailOptional(email?: string): {
  valid: boolean;
  cleaned?: string;
  error?: string;
} {
  const trimmed = email?.trim() || '';
  if (!trimmed) return { valid: true, cleaned: undefined };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return {
      valid: false,
      error: 'Format email tidak valid (contoh: nama@email.com).',
    };
  }
  return { valid: true, cleaned: trimmed.toLowerCase() };
}

export function maskCustomerName(name?: string): string {
  const clean = name?.trim();
  if (!clean) return 'Tamu';
  return clean.length <= 2 ? `${clean.charAt(0)}***` : `${clean.slice(0, 2)}***`;
}

export function formatTimeWibHHMM(epochMs: number): string {
  return getWibParts(epochMs).hhmm;
}

export function formatDateIndo(dateStr: string): string {
  return formatDateIndoWib(dateStr);
}

export function formatShortDateIndo(dateStr: string): string {
  return formatShortDateIndoWib(dateStr);
}

export function addDaysYYYYMMDD(baseDateStr: string, days: number): string {
  return addDaysWib(baseDateStr, days);
}

export function parseSlotEpochMs(tanggal: string, jamSlot: string): number {
  return parseWibEpochMs(tanggal, jamSlot);
}

export function mergeSystemCapsters(profile: CapsterProfile): Capster[] {
  return SYSTEM_CAPSTERS.map((base) =>
    base.id === profile.capsterId
      ? {
          ...base,
          nama: profile.nama || base.nama,
          gelar: profile.gelar || base.gelar,
          pengalaman: profile.pengalaman || base.pengalaman,
        }
      : base
  );
}

export function createInitialSystemState(): BarberDatabaseState {
  const profile = getInitialCapsterProfile();
  return {
    version: 7,
    capsters: mergeSystemCapsters(profile),
    capsterProfile: profile,
    customers: [],
    walkinQueue: [],
    quotas: {},
    schedules: {},
    bookings: [],
    promos: getInitialSystemPromos(),
    lastUpdatedAt: Date.now(),
  };
}

async function apiRequest<T>(
  url: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH';
    body?: unknown;
    includeCapsterSession?: boolean;
  } = {}
): Promise<ServiceResult<T>> {
  const { method = 'POST', body, includeCapsterSession = false } = options;
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      ok: false,
      errorCode: 'INVALID_STATE',
      message: 'Koneksi terputus. Sambungkan internet terlebih dahulu.',
    };
  }
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (includeCapsterSession) {
    const sessionId = getExistingCapsterSessionId();
    if (sessionId) headers['x-capster-session-id'] = sessionId;
  }
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const result = (await response.json().catch(() => null)) as
      | (ServiceResult<T> & Record<string, unknown>)
      | null;
    if (!result) {
      return {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: `Server mengembalikan respons tidak valid (HTTP ${response.status}).`,
      };
    }
    if (!response.ok || result.ok === false) {
      return {
        ok: false,
        errorCode:
          (typeof result.errorCode === 'string'
            ? result.errorCode
            : undefined) as ServiceResult['errorCode'],
        message:
          (typeof result.message === 'string' && result.message) ||
          'Permintaan gagal diproses oleh server.',
        conflictBookings: result.conflictBookings as DataBooking[] | undefined,
      };
    }
    return result;
  } catch {
    return {
      ok: false,
      errorCode: 'SERVER_ERROR',
      message: 'Gagal terhubung ke server. Periksa koneksi internet Anda dan coba lagi.',
    };
  }
}

class BarberService {
  public async fetchServerTime(): Promise<{
    ok: boolean;
    serverNowMs: number;
    offsetMs: number;
  }> {
    const start = Date.now();
    try {
      const response = await fetch('/api/time', { cache: 'no-store' });
      const received = Date.now();
      if (!response.ok) return { ok: false, serverNowMs: received, offsetMs: 0 };
      const result = (await response.json()) as { serverNowMs?: number };
      if (typeof result.serverNowMs !== 'number') {
        return { ok: false, serverNowMs: received, offsetMs: 0 };
      }
      const serverNowMs = result.serverNowMs + Math.round((received - start) / 2);
      return { ok: true, serverNowMs, offsetMs: serverNowMs - received };
    } catch {
      return { ok: false, serverNowMs: Date.now(), offsetMs: 0 };
    }
  }

  public async fetchRealtimeState(): Promise<
    ServiceResult<{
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
    }>
  > {
    return apiRequest('/api/state', {
      method: 'GET',
      includeCapsterSession: true,
    });
  }

  public async logoutCustomer(): Promise<void> {
    const response = await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
    });
    if (!response.ok) throw new Error('Gagal mengakhiri sesi aplikasi.');
  }

  public deleteCustomerAccount(): Promise<ServiceResult<void>> {
    return apiRequest('/api/customer/delete-account', { body: {} });
  }

  public async startCapsterSession(): Promise<ServiceResult<Capster>> {
    const sessionId = getOrCreateCapsterSessionId();
    const deviceInfo =
      typeof navigator === 'undefined' ? 'Web Browser' : navigator.userAgent.slice(0, 160);
    const result = await apiRequest<{ capsterId?: string }>(
      '/api/capster/session',
      { body: { sessionId, deviceInfo } }
    );
    if (!result.ok) {
      clearCapsterSessionId();
      return {
        ok: false,
        errorCode: result.errorCode,
        message: result.message,
      };
    }
    const capsterId = result.data?.capsterId || 'hasan';
    return {
      ok: true,
      data: SYSTEM_CAPSTERS.find((capster) => capster.id === capsterId) || SYSTEM_CAPSTERS[0],
    };
  }

  public ensureCapsterSession(): Promise<ServiceResult<void>> {
    const sessionId = getExistingCapsterSessionId();
    if (!sessionId) {
      return Promise.resolve({
        ok: false,
        errorCode: 'SESSION_CONFLICT',
        message: 'Sesi berakhir karena akun masuk di perangkat lain',
      });
    }
    const deviceInfo =
      typeof navigator === 'undefined' ? 'Web Browser' : navigator.userAgent.slice(0, 160);
    return apiRequest('/api/capster/session', {
      body: { sessionId, deviceInfo },
    });
  }

  public sendCapsterHeartbeat(): Promise<ServiceResult<{ serverNowMs?: number }>> {
    const sessionId = getExistingCapsterSessionId();
    if (!sessionId) {
      return Promise.resolve({
        ok: false,
        errorCode: 'SESSION_CONFLICT',
        message: 'Sesi berakhir karena akun masuk di perangkat lain',
      });
    }
    return apiRequest('/api/capster/heartbeat', { body: { sessionId } });
  }

  public async logoutCapster(): Promise<void> {
    const sessionId = getExistingCapsterSessionId();
    try {
      if (sessionId) {
        const result = await apiRequest('/api/capster/logout', {
          body: { sessionId },
        });
        if (!result.ok) throw new Error(result.message || 'Gagal menutup sesi capster.');
      }
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (!response.ok) throw new Error('Gagal mengakhiri sesi aplikasi capster.');
    } finally {
      clearCapsterSessionId();
    }
  }

  public getActivePromos(state: BarberDatabaseState, nowMs = Date.now()): Promo[] {
    return (state.promos || []).filter((promo) => isPromoActiveNow(promo, nowMs));
  }

  public getQuotaForOperationalDay(
    state: BarberDatabaseState,
    day: string
  ): DataKuotaAntrean {
    const existing = state.quotas[day];
    const used = state.walkinQueue.filter(
      (item) =>
        (item.kunciHariOperasional || item.tanggal) === day &&
        item.status !== 'Canceled'
    ).length;
    return {
      tanggal: day,
      kuotaMaksimal:
        existing?.kuotaMaksimal ??
        state.operationalConfig?.kuotaHarianDefault ??
        WALKIN_DAILY_QUOTA,
      kuotaTerpakai: Math.max(existing?.kuotaTerpakai || 0, used),
    };
  }

  public getSlotSpanHours(
    start: string,
    count: number,
    hours: string[]
  ): string[] | null {
    const index = hours.indexOf(start);
    return index < 0 || index + count > hours.length
      ? null
      : hours.slice(index, index + count);
  }

  public getBookingCoveredSlots(booking: DataBooking): string[] {
    if (booking.slotTercakup?.length) return booking.slotTercakup;
    const hours = getOperationalHoursForDate(booking.tanggal);
    const slots = generateHourSlots(hours.buka, hours.tutup);
    const count = booking.durasiTotalMenit
      ? Math.max(1, Math.ceil(booking.durasiTotalMenit / 60))
      : 1;
    return this.getSlotSpanHours(booking.jamSlot, count, slots) || [booking.jamSlot];
  }

  public canStartSlotFitDuration(
    slots: ComputedSlotInfo[],
    startJam: string,
    slotsNeeded: number
  ): { ok: boolean; coveredSlots: string[]; reason?: string } {
    const startIndex = slots.findIndex((slot) => slot.jam === startJam);
    if (startIndex < 0) return { ok: false, coveredSlots: [], reason: 'Slot tidak ditemukan.' };
    const span = slots.slice(startIndex, startIndex + Math.max(1, Math.round(slotsNeeded)));
    if (span.length < Math.max(1, Math.round(slotsNeeded))) {
      return { ok: false, coveredSlots: [], reason: 'Durasi melewati jam tutup toko.' };
    }
    const blocked = span.find((slot) => slot.status !== 'Available');
    return blocked
      ? {
          ok: false,
          coveredSlots: span.map((slot) => slot.jam),
          reason: `Slot lanjutan pukul ${blocked.jam} WIB berstatus ${blocked.status}.`,
        }
      : { ok: true, coveredSlots: span.map((slot) => slot.jam) };
  }

  public getScheduleConfig(
    state: BarberDatabaseState,
    capsterId: string,
    tanggal: string
  ): DataJadwalSlotCapster {
    const existing = state.schedules[`${capsterId}_${tanggal}`];
    const hours = getOperationalHoursForDate(tanggal);
    return existing
      ? {
          ...existing,
          jamKerja: { buka: hours.buka, tutup: hours.tutup },
          manualSlots: existing.manualSlots || {},
        }
      : {
          capsterId,
          tanggal,
          jamKerja: { buka: hours.buka, tutup: hours.tutup },
          isLibur: false,
          manualSlots: {},
        };
  }

  public getComputedSlots(
    state: BarberDatabaseState,
    capsterId: string,
    tanggal: string,
    excludeBookingId?: string,
    nowMs = Date.now()
  ): { config: DataJadwalSlotCapster; slots: ComputedSlotInfo[] } {
    const config = this.getScheduleConfig(state, capsterId, tanggal);
    if (config.isLibur) return { config, slots: [] };
    const slots = generateHourSlots(config.jamKerja.buka, config.jamKerja.tutup).map(
      (jam): ComputedSlotInfo => {
        const booking = state.bookings.find(
          (item) =>
            item.id !== excludeBookingId &&
            item.capsterId === capsterId &&
            item.tanggal === tanggal &&
            (item.status === 'Booked' || item.status === 'In-Service') &&
            this.getBookingCoveredSlots(item).includes(jam)
        );
        const manual = config.manualSlots[jam];
        const sudahLewat = nowMs >= parseWibEpochMs(tanggal, jam);
        const status: SlotStatus = manual?.tipe === 'tidak_tersedia'
          ? 'Tidak Tersedia'
          : manual?.tipe === 'terisi_manual'
            ? 'Booked'
            : booking?.status === 'In-Service'
              ? 'Full'
              : booking
                ? 'Booked'
                : sudahLewat
                  ? 'Full'
                  : 'Available';
        const sumber: ComputedSlotInfo['sumber'] = manual?.tipe || (booking ? 'booking' : sudahLewat ? 'lewat' : 'default');
        return {
          capsterId,
          tanggal,
          jam,
          status,
          sumber,
          catatanManual: manual?.catatan,
          bookingId: booking?.id,
          bookingKode: booking?.kodeTiket,
          bookingNama: booking?.nama,
          bookingStatus: booking?.status,
          sudahLewat,
        };
      }
    );
    return { config, slots };
  }

  public getQueueEstimation(
    state: BarberDatabaseState,
    operationalDayKey: string,
    nowMs = Date.now()
  ): QueueEstimationSummary {
    const completed = [
      ...state.walkinQueue.filter(
        (item) =>
          (item.kunciHariOperasional || item.tanggal) === operationalDayKey &&
          item.status === 'Selesai' &&
          item.durasiAktual
      ).map((item) => item.durasiAktual as number),
      ...state.bookings.filter(
        (item) =>
          item.tanggal === operationalDayKey &&
          item.status === 'Selesai' &&
          item.durasiAktual
      ).map((item) => item.durasiAktual as number),
    ];
    const menggunakanDefault = completed.length === 0;
    const rataRataDurasiMenit = menggunakanDefault
      ? DEFAULT_DURATION_MINUTES
      : Math.round(completed.reduce((sum, duration) => sum + duration, 0) / completed.length);
    const waitingList = state.walkinQueue
      .filter((item) => (item.kunciHariOperasional || item.tanggal) === operationalDayKey && item.status === 'Waiting')
      .sort((a, b) => a.waktuAmbil - b.waktuAmbil);
    const sedangDilayaniWalkin = state.walkinQueue
      .filter((item) => (item.kunciHariOperasional || item.tanggal) === operationalDayKey && item.status === 'In-Service')
      .sort((a, b) => (a.waktuMulai || a.waktuAmbil) - (b.waktuMulai || b.waktuAmbil));
    const sedangDilayaniBooking = state.bookings
      .filter((item) => item.tanggal === operationalDayKey && item.status === 'In-Service')
      .sort((a, b) => (a.waktuMulai || a.waktuDibuat) - (b.waktuMulai || b.waktuDibuat));
    const inServiceDetails: InServiceDetail[] = [
      ...sedangDilayaniWalkin.map((item) => makeInServiceDetail(
        item.id, 'walkin', item.nomorAntrean, item.namaPelanggan, item.capsterId,
        item.waktuMulai || item.waktuAmbil, rataRataDurasiMenit, nowMs
      )),
      ...sedangDilayaniBooking.map((item) => makeInServiceDetail(
        item.id, 'booking', item.kodeTiket, item.nama, item.capsterId,
        item.waktuMulai || item.waktuDibuat, rataRataDurasiMenit, nowMs
      )),
    ].sort((a, b) => a.waktuMulai - b.waktuMulai);
    return {
      rataRataDurasiMenit,
      jumlahSelesaiHariIni: completed.length,
      menggunakanDefault,
      sedangDilayaniWalkin,
      sedangDilayaniBooking,
      inServiceDetails,
      sisaWaktuInServiceMenit: inServiceDetails.length
        ? Math.min(...inServiceDetails.map((detail) => detail.estimasiSisaMenit))
        : 0,
      waitingList,
    };
  }

  public takeWalkinQueue(params: { capsterId?: string }) {
    return apiRequest<{
      ticket: DataAntreanWalkin;
      antreanDiDepan: number;
      estimasiMenit: number;
    }>('/api/queue/take', { body: params });
  }
  public cancelCustomerWalkin(walkinId: string) {
    return apiRequest<void>('/api/queue/cancel', { body: { walkinId } });
  }
  public createBooking(params: {
    capsterId: string;
    tanggal: string;
    jamSlot: string;
    selectedServices?: SelectedServiceInput[];
  }) {
    return apiRequest<{ booking: DataBooking }>('/api/booking/create', { body: params });
  }
  public rescheduleBooking(params: {
    bookingId: string;
    newCapsterId: string;
    newTanggal: string;
    newJamSlot: string;
  }) {
    return apiRequest<{ booking: DataBooking }>('/api/booking/reschedule', { body: params });
  }
  public cancelCustomerBooking(bookingId: string) {
    return apiRequest<void>('/api/booking/cancel', { body: { bookingId } });
  }
  public executeCapsterAction(payload: Record<string, unknown>) {
    return apiRequest<void>('/api/capster/action', {
      body: payload,
      includeCapsterSession: true,
    });
  }
  public callWalkin(walkinId: string, _capsterId?: string) {
    return this.executeCapsterAction({ action: 'callWalkin', walkinId });
  }
  public completeWalkin(walkinId: string, options?: {
    overrideDurationMinutes?: number;
    selectedServices?: SelectedServiceInput[];
    hargaFinal?: number;
  }) {
    return this.executeCapsterAction({ action: 'completeWalkin', walkinId, ...options });
  }
  public cancelWalkin(walkinId: string) {
    return this.executeCapsterAction({ action: 'cancelWalkin', walkinId });
  }
  public startBookingService(bookingId: string) {
    return this.executeCapsterAction({ action: 'startBooking', bookingId });
  }
  public completeBooking(bookingId: string, options?: {
    overrideDurationMinutes?: number;
    hargaFinal?: number;
    diskonFinalPersen?: number;
  }) {
    return this.executeCapsterAction({ action: 'completeBooking', bookingId, ...options });
  }
  public cancelBookingManual(bookingId: string) {
    return this.executeCapsterAction({ action: 'cancelBookingManual', bookingId });
  }
  public updateDailyQuota(operationalDayKey: string, maxQuota: number) {
    return this.executeCapsterAction({ action: 'updateDailyQuota', operationalDayKey, maxQuota });
  }
  public setCapsterDayOff(params: {
    capsterId: string; tanggal: string; isLibur: boolean; alasanLibur?: string; forceCancelConflicts?: boolean;
  }) {
    return this.executeCapsterAction({ action: 'setCapsterDayOff', ...params });
  }
  public setCapsterSlotManual(params: {
    capsterId: string; tanggal: string; jam: string; mode: 'tersedia' | 'tidak_tersedia' | 'terisi_manual'; catatan?: string; forceCancelConflict?: boolean;
  }) {
    return this.executeCapsterAction({ action: 'setCapsterSlotManual', ...params });
  }
  public createPromo(params: {
    judul: string; deskripsi: string; layananId: string[]; diskonMin: number; diskonMax: number; aktif: boolean; berlakuDari?: string; berlakuSampai?: string;
  }) {
    return this.executeCapsterAction({ action: 'createPromo', ...params });
  }
  public updatePromo(promoId: string, params: {
    judul: string; deskripsi: string; layananId: string[]; diskonMin: number; diskonMax: number; aktif: boolean; berlakuDari?: string; berlakuSampai?: string;
  }) {
    return this.executeCapsterAction({ action: 'updatePromo', promoId, ...params });
  }
  public togglePromoActive(promoId: string) {
    return this.executeCapsterAction({ action: 'togglePromoActive', promoId });
  }
  public deletePromo(promoId: string) {
    return this.executeCapsterAction({ action: 'deletePromo', promoId });
  }
  public updateCapsterProfile(params: {
    pengalaman: string; nomorWhatsApp: string; instagramCapster: string; instagramBarbershop: string;
  }) {
    return this.executeCapsterAction({ action: 'updateCapsterProfile', ...params });
  }
  public async fetchCapsterSpreadsheet(params?: { tanggal?: string; search?: string }): Promise<CapsterSheetResponse> {
    const query = new URLSearchParams();
    if (params?.tanggal) query.set('tanggal', params.tanggal);
    if (params?.search) query.set('search', params.search);
    const suffix = query.size ? `?${query}` : '';
    const headers: Record<string, string> = {};
    const sessionId = getExistingCapsterSessionId();
    if (sessionId) headers['x-capster-session-id'] = sessionId;
    try {
      const response = await fetch(`/api/capster/sheet${suffix}`, {
        headers,
        cache: 'no-store',
        credentials: 'same-origin',
      });
      return (await response.json()) as CapsterSheetResponse;
    } catch {
      return { ok: false, message: 'Gagal mengambil data Google Spreadsheet.' };
    }
  }
  public retryCapsterSpreadsheetSync() {
    return apiRequest<{ attempted: number; succeeded: number; failed: number }>(
      '/api/capster/sheet/retry',
      { body: {}, includeCapsterSession: true }
    );
  }
}

function makeInServiceDetail(
  id: string,
  tipe: 'walkin' | 'booking',
  kodeAtauNomor: string,
  name: string | undefined,
  capsterId: string | undefined,
  waktuMulai: number,
  avgDuration: number,
  nowMs: number
): InServiceDetail {
  const elapsed = Math.max(0, Math.floor((nowMs - waktuMulai) / 60_000));
  const remaining = avgDuration - elapsed;
  return {
    id,
    tipe,
    kodeAtauNomor,
    namaTersamarkan: maskCustomerName(name),
    capsterId,
    waktuMulai,
    jamMulaiHHMM: formatTimeWibHHMM(waktuMulai),
    lamaBerjalanMenit: elapsed,
    estimasiSisaMenit: Math.max(0, remaining),
    melebihiEstimasi: remaining <= 0,
  };
}

export const barberService = new BarberService();
