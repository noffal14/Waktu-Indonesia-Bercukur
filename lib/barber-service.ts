import {
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  reauthenticateWithCredential,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  onSnapshotsInSync,
  query,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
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
import {
  CapsterProfile,
  getInitialCapsterProfile,
} from './capster-profile';
import {
  firebaseAuth,
  firestoreDb,
  handleFirestoreError,
  OperationType,
} from './firebase-client';
import {
  getInitialSystemPromos,
  isPromoActiveNow,
} from './services-catalog';
import {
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
  OperationalConfigDoc,
  Promo,
  QueueEstimationSummary,
  SelectedServiceInput,
  ServiceResult,
  SessionRole,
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
  'wib_capster_session_id',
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

export function waToSyntheticEmail(wa628: string): string {
  return `${wa628}@pelanggan.waktu-indonesia.app`;
}

export function capsterUsernameToEmail(username: string): string {
  return `${username.trim().toLowerCase()}@capster.waktu-indonesia.app`;
}

export function clearLegacyBrowserStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    for (const key of LEGACY_LOCALSTORAGE_KEYS) {
      if (window.localStorage.getItem(key) !== null) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // Abaikan jika akses storage dibatasi
  }
}

export function getExistingCapsterSessionId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(CAPSTER_SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function getOrCreateCapsterSessionId(): string {
  const fallback = `cs-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  if (typeof window === 'undefined') return fallback;
  try {
    const existing = window.sessionStorage.getItem(CAPSTER_SESSION_STORAGE_KEY);
    if (existing) return existing;
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : fallback;
    window.sessionStorage.setItem(CAPSTER_SESSION_STORAGE_KEY, generated);
    return generated;
  } catch {
    return fallback;
  }
}

export function clearCapsterSessionId(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(CAPSTER_SESSION_STORAGE_KEY);
  } catch {
    // Abaikan
  }
}

export function setCapsterSessionNoticeStorage(message: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(CAPSTER_NOTICE_STORAGE_KEY, message);
  } catch {
    // Abaikan
  }
}

export function getCapsterSessionNoticeStorage(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(CAPSTER_NOTICE_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearCapsterSessionNoticeStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(CAPSTER_NOTICE_STORAGE_KEY);
  } catch {
    // Abaikan
  }
}

export function normalizeWhatsAppTo628(phone: string): string {
  const cleaned = phone.replace(/[\s\-().]/g, '');
  if (cleaned.startsWith('+62')) {
    return '62' + cleaned.slice(3);
  }
  if (cleaned.startsWith('62')) {
    return cleaned;
  }
  if (cleaned.startsWith('0')) {
    return '62' + cleaned.slice(1);
  }
  return cleaned;
}

export function formatWhatsAppDisplay(wa628: string): string {
  if (!wa628) return '-';
  if (wa628.startsWith('62')) {
    return '0' + wa628.slice(2);
  }
  return wa628;
}

export function validateIndonesianWhatsApp(phone: string): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const cleaned = phone.replace(/[\s\-().]/g, '');
  if (!cleaned) {
    return {
      valid: false,
      normalized: '',
      error: 'Nomor WhatsApp wajib diisi.',
    };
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

export function validateEmailOptional(email?: string): {
  valid: boolean;
  cleaned?: string;
  error?: string;
} {
  const trimmed = email?.trim() || '';
  if (!trimmed) {
    return { valid: true, cleaned: undefined };
  }
  const ok = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
  if (!ok) {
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
  if (clean.length <= 2) return `${clean.charAt(0)}***`;
  return `${clean.slice(0, 2)}***`;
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
  return SYSTEM_CAPSTERS.map((base) => {
    if (base.id === profile.capsterId) {
      return {
        ...base,
        nama: profile.nama || base.nama,
        gelar: profile.gelar || base.gelar,
        pengalaman: profile.pengalaman || base.pengalaman,
      };
    }
    return base;
  });
}

export function createInitialSystemState(): BarberDatabaseState {
  const initialProfile = getInitialCapsterProfile();
  return {
    version: 7,
    capsters: mergeSystemCapsters(initialProfile),
    capsterProfile: initialProfile,
    customers: [],
    walkinQueue: [],
    quotas: {},
    schedules: {},
    bookings: [],
    promos: getInitialSystemPromos(),
    lastUpdatedAt: Date.now(),
  };
}

export interface PublicRealtimeData {
  operationalConfig?: OperationalConfigDoc;
  quotas: Record<string, DataKuotaAntrean>;
  publicWalkins: DataAntreanWalkin[];
  publicBookings: DataBooking[];
  schedules: Record<string, DataJadwalSlotCapster>;
  promos: Promo[];
  capsterProfile: CapsterProfile;
}

export interface PrivateRealtimeData {
  customers: Customer[];
  privateWalkins: DataAntreanWalkin[];
  privateBookings: DataBooking[];
}

export interface PublicQueueDocRaw {
  id: string;
  nomorAntrean: string;
  tanggal: string;
  kunciHariOperasional?: string;
  namaSamaran?: string;
  status: DataAntreanWalkin['status'];
  capsterId?: string;
  waktuAmbil: number;
  waktuMulai?: number;
  waktuSelesai?: number;
  durasiAktual?: number;
  layananRingkas?: string;
}

export interface PublicBookingDocRaw {
  id: string;
  capsterId: string;
  tanggal: string;
  jamSlot: string;
  slotTercakup?: string[];
  status: DataBooking['status'];
  durasiTotalMenit?: number;
  waktuDibuat: number;
  waktuMulai?: number;
  waktuSelesai?: number;
  durasiAktual?: number;
}

function mapAuthErrorToIndonesian(err: unknown, context: 'login' | 'register' | 'password'): string {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';

  if (code === 'auth/email-already-in-use') {
    return 'Nomor sudah terdaftar, silakan masuk';
  }
  if (
    code === 'auth/invalid-credential' ||
    code === 'auth/wrong-password' ||
    code === 'auth/user-not-found'
  ) {
    if (context === 'password') {
      return 'Password saat ini tidak sesuai.';
    }
    return 'Nomor WhatsApp atau password tidak sesuai.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Terlalu banyak percobaan gagal. Coba lagi beberapa saat lagi.';
  }
  if (code === 'auth/network-request-failed') {
    return 'Koneksi internet bermasalah. Periksa jaringan Anda lalu coba lagi.';
  }
  if (code === 'auth/weak-password') {
    return 'Password terlalu lemah. Gunakan minimal 6 karakter.';
  }
  return err instanceof Error ? err.message : 'Terjadi kesalahan autentikasi.';
}

async function getCurrentIdToken(forceRefresh = false): Promise<string | null> {
  const user = firebaseAuth.currentUser;
  if (!user) return null;
  try {
    return await user.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}

async function apiRequest<T>(
  url: string,
  options: {
    method?: 'GET' | 'POST';
    body?: unknown;
    includeCapsterSession?: boolean;
    requireAuth?: boolean;
  } = {}
): Promise<ServiceResult<T>> {
  const {
    method = 'POST',
    body,
    includeCapsterSession = false,
    requireAuth = true,
  } = options;

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return {
      ok: false,
      errorCode: 'INVALID_STATE',
      message: 'Koneksi terputus. Sambungkan internet terlebih dahulu.',
    };
  }

  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (requireAuth) {
    const token = await getCurrentIdToken();
    if (!token) {
      return {
        ok: false,
        errorCode: 'AUTH_REQUIRED',
        message: 'Sesi login Anda belum aktif. Silakan masuk kembali.',
      };
    }
    headers['Authorization'] = `Bearer ${token}`;
  }

  if (includeCapsterSession) {
    const sessId = getExistingCapsterSessionId();
    if (sessId) {
      headers['x-capster-session-id'] = sessId;
    }
  }

  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });

    const json = (await res.json().catch(() => null)) as
      | (ServiceResult<T> & Record<string, unknown>)
      | null;

    if (!json) {
      return {
        ok: false,
        errorCode: 'SERVER_ERROR',
        message: `Server mengembalikan respons tidak valid (HTTP ${res.status}).`,
      };
    }

    if (!res.ok || json.ok === false) {
      return {
        ok: false,
        errorCode:
          (json.errorCode as ServiceResult['errorCode']) ||
          (res.status === 409
            ? 'SESSION_CONFLICT'
            : res.status === 401 || res.status === 403
              ? 'UNAUTHORIZED'
              : 'SERVER_ERROR'),
        message:
          (typeof json.message === 'string' && json.message) ||
          'Permintaan gagal diproses oleh server.',
        conflictBookings: json.conflictBookings as DataBooking[] | undefined,
      };
    }

    return json;
  } catch {
    return {
      ok: false,
      errorCode: 'SERVER_ERROR',
      message:
        'Gagal terhubung ke server. Periksa koneksi internet Anda dan coba lagi.',
    };
  }
}

class BarberFirebaseService {
  // =========================================================================
  // SINKRONISASI WAKTU SERVER WIB
  // =========================================================================

  public async fetchServerTime(): Promise<{
    ok: boolean;
    serverNowMs: number;
    offsetMs: number;
  }> {
    const t0 = Date.now();
    try {
      const res = await fetch('/api/time', { cache: 'no-store' });
      const t1 = Date.now();
      if (!res.ok) {
        return { ok: false, serverNowMs: t1, offsetMs: 0 };
      }
      const data = (await res.json()) as { serverNowMs?: number };
      if (typeof data.serverNowMs !== 'number') {
        return { ok: false, serverNowMs: t1, offsetMs: 0 };
      }
      const rttHalf = Math.round((t1 - t0) / 2);
      const estimatedServerNow = data.serverNowMs + rttHalf;
      return {
        ok: true,
        serverNowMs: estimatedServerNow,
        offsetMs: estimatedServerNow - t1,
      };
    } catch {
      return { ok: false, serverNowMs: Date.now(), offsetMs: 0 };
    }
  }

  // =========================================================================
  // REAL-TIME FIRESTORE LISTENERS
  // =========================================================================

  public subscribePublicRealtimeState(params: {
    onOperationalConfig: (cfg: OperationalConfigDoc | undefined) => void;
    onQuotas: (quotas: Record<string, DataKuotaAntrean>) => void;
    onPublicWalkins: (items: DataAntreanWalkin[]) => void;
    onPublicBookings: (items: DataBooking[]) => void;
    onSchedules: (schedules: Record<string, DataJadwalSlotCapster>) => void;
    onPromos: (promos: Promo[]) => void;
    onCapsterProfile: (profile: CapsterProfile) => void;
    onSyncMeta?: (meta: { fromCache: boolean; serverTimestampMs: number }) => void;
    onSnapshotsInSync?: () => void;
    onError?: (err: unknown) => void;
  }): Unsubscribe {
    const unsubs: Unsubscribe[] = [];

    unsubs.push(
      onSnapshot(
        doc(firestoreDb, 'config', 'operational'),
        { includeMetadataChanges: true },
        (snap) => {
          params.onSyncMeta?.({
            fromCache: snap.metadata.fromCache,
            serverTimestampMs: Date.now(),
          });
          if (snap.exists()) {
            params.onOperationalConfig(snap.data() as OperationalConfigDoc);
          }
        },
        (err) => {
          params.onError?.(err);
          try {
            handleFirestoreError(err, OperationType.GET, 'config/operational');
          } catch {
            // Logged by handleFirestoreError
          }
        }
      )
    );

    unsubs.push(
      onSnapshot(
        collection(firestoreDb, 'queueSessions'),
        { includeMetadataChanges: true },
        (snap) => {
          const quotas: Record<string, DataKuotaAntrean> = {};
          snap.forEach((d) => {
            const raw = d.data() as {
              sessionKey?: string;
              kuotaMaksimal?: number;
              kuotaTerpakai?: number;
            };
            const key = raw.sessionKey || d.id;
            quotas[key] = {
              tanggal: key,
              kuotaMaksimal:
                typeof raw.kuotaMaksimal === 'number'
                  ? raw.kuotaMaksimal
                  : WALKIN_DAILY_QUOTA,
              kuotaTerpakai:
                typeof raw.kuotaTerpakai === 'number' ? raw.kuotaTerpakai : 0,
            };
          });
          params.onQuotas(quotas);
          params.onSyncMeta?.({
            fromCache: snap.metadata.fromCache,
            serverTimestampMs: Date.now(),
          });
        },
        (err) => {
          params.onError?.(err);
        }
      )
    );

    unsubs.push(
      onSnapshot(
        collection(firestoreDb, 'queuePublic'),
        { includeMetadataChanges: true },
        (snap) => {
          const items: DataAntreanWalkin[] = snap.docs.map((d) => {
            const raw = d.data() as PublicQueueDocRaw;
            return {
              id: raw.id || d.id,
              nomorAntrean: raw.nomorAntrean,
              tanggal: raw.tanggal,
              kunciHariOperasional: raw.kunciHariOperasional || raw.tanggal,
              namaPelanggan: raw.namaSamaran || 'Tamu',
              waktuAmbil: raw.waktuAmbil,
              status: raw.status,
              capsterId: raw.capsterId || 'hasan',
              waktuMulai: raw.waktuMulai,
              waktuSelesai: raw.waktuSelesai,
              durasiAktual: raw.durasiAktual,
              layananRingkas: raw.layananRingkas,
            };
          });
          params.onPublicWalkins(items);
          params.onSyncMeta?.({
            fromCache: snap.metadata.fromCache,
            serverTimestampMs: Date.now(),
          });
        },
        (err) => {
          params.onError?.(err);
        }
      )
    );

    unsubs.push(
      onSnapshot(
        collection(firestoreDb, 'bookingsPublic'),
        { includeMetadataChanges: true },
        (snap) => {
          const items: DataBooking[] = snap.docs.map((d) => {
            const raw = d.data() as PublicBookingDocRaw;
            return {
              id: raw.id || d.id,
              kodeTiket: (raw.id || d.id).slice(0, 12).toUpperCase(),
              nama: 'Pelanggan',
              nomorWhatsApp: '',
              capsterId: raw.capsterId || 'hasan',
              tanggal: raw.tanggal,
              jamSlot: raw.jamSlot,
              slotTercakup: raw.slotTercakup,
              status: raw.status,
              alasanBatal: null,
              durasiTotalMenit: raw.durasiTotalMenit,
              waktuDibuat: raw.waktuDibuat,
              waktuMulai: raw.waktuMulai,
              waktuSelesai: raw.waktuSelesai,
              durasiAktual: raw.durasiAktual,
            };
          });
          params.onPublicBookings(items);
          params.onSyncMeta?.({
            fromCache: snap.metadata.fromCache,
            serverTimestampMs: Date.now(),
          });
        },
        (err) => {
          params.onError?.(err);
        }
      )
    );

    unsubs.push(
      onSnapshot(
        collection(firestoreDb, 'schedules'),
        { includeMetadataChanges: true },
        (snap) => {
          const schedules: Record<string, DataJadwalSlotCapster> = {};
          snap.forEach((d) => {
            schedules[d.id] = d.data() as DataJadwalSlotCapster;
          });
          params.onSchedules(schedules);
          params.onSyncMeta?.({
            fromCache: snap.metadata.fromCache,
            serverTimestampMs: Date.now(),
          });
        },
        (err) => {
          params.onError?.(err);
        }
      )
    );

    unsubs.push(
      onSnapshot(
        collection(firestoreDb, 'promos'),
        { includeMetadataChanges: true },
        (snap) => {
          const promos = snap.docs.map((d) => d.data() as Promo);
          params.onPromos(
            promos.length > 0 ? promos : getInitialSystemPromos()
          );
          params.onSyncMeta?.({
            fromCache: snap.metadata.fromCache,
            serverTimestampMs: Date.now(),
          });
        },
        (err) => {
          params.onError?.(err);
        }
      )
    );

    unsubs.push(
      onSnapshot(
        doc(firestoreDb, 'capsterProfile', 'hasan'),
        { includeMetadataChanges: true },
        (snap) => {
          if (snap.exists()) {
            params.onCapsterProfile({
              ...getInitialCapsterProfile(),
              ...(snap.data() as Partial<CapsterProfile>),
            });
          } else {
            params.onCapsterProfile(getInitialCapsterProfile());
          }
          params.onSyncMeta?.({
            fromCache: snap.metadata.fromCache,
            serverTimestampMs: Date.now(),
          });
        },
        (err) => {
          params.onError?.(err);
        }
      )
    );

    if (params.onSnapshotsInSync) {
      unsubs.push(onSnapshotsInSync(firestoreDb, params.onSnapshotsInSync));
    }

    return () => {
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }

  public subscribePrivateRealtimeState(params: {
    role: Exclude<SessionRole, null>;
    uid: string;
    onCustomers: (customers: Customer[]) => void;
    onPrivateWalkins: (items: DataAntreanWalkin[]) => void;
    onPrivateBookings: (items: DataBooking[]) => void;
    onError?: (err: unknown) => void;
  }): Unsubscribe {
    const unsubs: Unsubscribe[] = [];

    if (params.role === 'pelanggan') {
      unsubs.push(
        onSnapshot(
          doc(firestoreDb, 'customers', params.uid),
          (snap) => {
            if (snap.exists()) {
              params.onCustomers([snap.data() as Customer]);
            } else {
              params.onCustomers([]);
            }
          },
          (err) => {
            params.onError?.(err);
          }
        )
      );

      unsubs.push(
        onSnapshot(
          query(
            collection(firestoreDb, 'queuePrivate'),
            where('customerId', '==', params.uid)
          ),
          (snap) => {
            params.onPrivateWalkins(
              snap.docs.map((d) => d.data() as DataAntreanWalkin)
            );
          },
          (err) => {
            params.onError?.(err);
          }
        )
      );

      unsubs.push(
        onSnapshot(
          query(
            collection(firestoreDb, 'bookingsPrivate'),
            where('customerId', '==', params.uid)
          ),
          (snap) => {
            params.onPrivateBookings(
              snap.docs.map((d) => d.data() as DataBooking)
            );
          },
          (err) => {
            params.onError?.(err);
          }
        )
      );
    } else if (params.role === 'capster') {
      unsubs.push(
        onSnapshot(
          collection(firestoreDb, 'customers'),
          (snap) => {
            params.onCustomers(snap.docs.map((d) => d.data() as Customer));
          },
          (err) => {
            params.onError?.(err);
          }
        )
      );

      unsubs.push(
        onSnapshot(
          collection(firestoreDb, 'queuePrivate'),
          (snap) => {
            params.onPrivateWalkins(
              snap.docs.map((d) => d.data() as DataAntreanWalkin)
            );
          },
          (err) => {
            params.onError?.(err);
          }
        )
      );

      unsubs.push(
        onSnapshot(
          collection(firestoreDb, 'bookingsPrivate'),
          (snap) => {
            params.onPrivateBookings(
              snap.docs.map((d) => d.data() as DataBooking)
            );
          },
          (err) => {
            params.onError?.(err);
          }
        )
      );
    }

    return () => {
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }

  // =========================================================================
  // AUTH PELANGGAN & CAPSTER (FIREBASE AUTH + SERVER SESSION LOCK)
  // =========================================================================

  public async registerCustomer(params: {
    nama: string;
    nomorWhatsApp: string;
    email?: string;
    password: string;
    capsterFavoritId?: string;
  }): Promise<ServiceResult<{ customer: Customer }>> {
    if (firebaseAuth.currentUser) {
      const existingToken = await firebaseAuth.currentUser
        .getIdTokenResult()
        .catch(() => null);
      if (existingToken?.claims?.role === 'capster') {
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message:
            'Anda sedang masuk sebagai capster. Keluar terlebih dahulu untuk mendaftar sebagai pelanggan.',
        };
      }
    }

    const namaTrim = params.nama.trim();
    if (namaTrim.length < 3) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Nama lengkap wajib diisi minimal 3 karakter.',
      };
    }

    const waCheck = validateIndonesianWhatsApp(params.nomorWhatsApp);
    if (!waCheck.valid) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: waCheck.error,
      };
    }

    const emailCheck = validateEmailOptional(params.email);
    if (!emailCheck.valid) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: emailCheck.error,
      };
    }

    if (!params.password || params.password.length < 6) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Password wajib diisi minimal 6 karakter.',
      };
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        ok: false,
        errorCode: 'INVALID_STATE',
        message: 'Koneksi terputus. Sambungkan internet untuk mendaftar akun.',
      };
    }

    try {
      const cred = await createUserWithEmailAndPassword(
        firebaseAuth,
        waToSyntheticEmail(waCheck.normalized),
        params.password
      );

      const validCapster = SYSTEM_CAPSTERS.some(
        (c) => c.id === params.capsterFavoritId
      )
        ? params.capsterFavoritId
        : SYSTEM_CAPSTERS[0]?.id;

      const customerPayload: Customer = {
        id: cred.user.uid,
        nama: namaTrim,
        nomorWhatsApp: waCheck.normalized,
        email: emailCheck.cleaned ?? undefined,
        capsterFavoritId: validCapster,
        dibuatPada: Date.now(),
        totalKunjungan: 0,
      };

      const firestorePayload: Record<string, unknown> = {
        id: customerPayload.id,
        nama: customerPayload.nama,
        nomorWhatsApp: customerPayload.nomorWhatsApp,
        dibuatPada: customerPayload.dibuatPada,
        totalKunjungan: 0,
      };
      if (customerPayload.email) {
        firestorePayload.email = customerPayload.email;
      }
      if (customerPayload.capsterFavoritId) {
        firestorePayload.capsterFavoritId = customerPayload.capsterFavoritId;
      }

      await setDoc(doc(firestoreDb, 'customers', cred.user.uid), firestorePayload);

      // Sinkronisasi non-blocking ke Database_Pelanggan Google Sheet
      await apiRequest('/api/customer/sync-sheet', {
        method: 'POST',
        body: {},
        requireAuth: true,
      }).catch(() => {});

      return {
        ok: true,
        data: { customer: customerPayload },
      };
    } catch (err) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: mapAuthErrorToIndonesian(err, 'register'),
      };
    }
  }

  public async loginCustomer(
    nomorWhatsApp: string,
    password: string
  ): Promise<ServiceResult<{ customer: Customer }>> {
    const trimmedInput = nomorWhatsApp.trim().toLowerCase();
    if (
      SYSTEM_CAPSTERS.some(
        (c) => c.username.trim().toLowerCase() === trimmedInput
      )
    ) {
      return {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Akun ini bukan akun pelanggan.',
      };
    }

    if (firebaseAuth.currentUser) {
      const existingToken = await firebaseAuth.currentUser
        .getIdTokenResult()
        .catch(() => null);
      if (existingToken?.claims?.role === 'capster') {
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message: 'Akun ini bukan akun pelanggan.',
        };
      }
    }

    const waCheck = validateIndonesianWhatsApp(nomorWhatsApp);
    if (!waCheck.valid) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: waCheck.error,
      };
    }
    if (!password) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Password wajib diisi.',
      };
    }

    try {
      const cred = await signInWithEmailAndPassword(
        firebaseAuth,
        waToSyntheticEmail(waCheck.normalized),
        password
      );

      const tokenRes = await cred.user.getIdTokenResult(true);
      if (tokenRes.claims?.role === 'capster') {
        await signOut(firebaseAuth);
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message: 'Akun ini bukan akun pelanggan.',
        };
      }

      const custRef = doc(firestoreDb, 'customers', cred.user.uid);
      const custSnap = await getDoc(custRef);

      let customer: Customer;
      if (custSnap.exists()) {
        customer = custSnap.data() as Customer;
      } else {
        customer = {
          id: cred.user.uid,
          nama: 'Pelanggan',
          nomorWhatsApp: waCheck.normalized,
          capsterFavoritId: SYSTEM_CAPSTERS[0]?.id,
          dibuatPada: Date.now(),
          totalKunjungan: 0,
        };
        await setDoc(custRef, customer);
      }

      return { ok: true, data: { customer } };
    } catch (err) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: mapAuthErrorToIndonesian(err, 'login'),
      };
    }
  }

  public async logoutCustomer(): Promise<void> {
    try {
      await signOut(firebaseAuth);
    } catch {
      // Abaikan error signOut
    }
  }

  public async updateCustomerProfile(params: {
    nama: string;
    email?: string;
    capsterFavoritId?: string;
    currentPassword?: string;
    newPassword?: string;
  }): Promise<ServiceResult<{ customer: Customer }>> {
    const user = firebaseAuth.currentUser;
    if (!user) {
      return {
        ok: false,
        errorCode: 'AUTH_REQUIRED',
        message: 'Sesi pelanggan tidak aktif.',
      };
    }

    const namaTrim = params.nama.trim();
    if (namaTrim.length < 3) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Nama lengkap minimal 3 karakter.',
      };
    }

    const emailCheck = validateEmailOptional(params.email);
    if (!emailCheck.valid) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: emailCheck.error,
      };
    }

    if (params.newPassword) {
      if (params.newPassword.length < 6) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Password baru minimal 6 karakter.',
        };
      }
      if (!params.currentPassword) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Password saat ini wajib diisi untuk mengganti password.',
        };
      }
      if (!user.email) {
        return {
          ok: false,
          errorCode: 'INVALID_STATE',
          message: 'Identitas akun tidak lengkap.',
        };
      }
      try {
        const credential = EmailAuthProvider.credential(
          user.email,
          params.currentPassword
        );
        await reauthenticateWithCredential(user, credential);
        await updatePassword(user, params.newPassword);
      } catch (err) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: mapAuthErrorToIndonesian(err, 'password'),
        };
      }
    }

    const custRef = doc(firestoreDb, 'customers', user.uid);
    const snap = await getDoc(custRef);
    if (!snap.exists()) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        message: 'Akun pelanggan tidak ditemukan.',
      };
    }

    const existing = snap.data() as Customer;
    const nextEmail = emailCheck.cleaned ?? null;
    const nextCapster = params.capsterFavoritId?.trim() || null;

    await updateDoc(custRef, {
      nama: namaTrim,
      email: nextEmail,
      capsterFavoritId: nextCapster,
    });

    const updatedCustomer: Customer = {
      ...existing,
      nama: namaTrim,
      email: nextEmail || undefined,
      capsterFavoritId: nextCapster || undefined,
    };

    // Sinkronkan nama pada tiket aktif + upsert Database_Pelanggan di Sheet (non-blocking)
    await apiRequest('/api/customer/sync-sheet', {
      method: 'POST',
      body: {},
      requireAuth: true,
    }).catch(() => {});

    return {
      ok: true,
      data: { customer: updatedCustomer },
    };
  }

  public async deleteCustomerAccount(): Promise<ServiceResult<void>> {
    const res = await apiRequest<void>('/api/customer/delete-account', {
      method: 'POST',
      body: {},
      requireAuth: true,
    });
    if (res.ok) {
      await signOut(firebaseAuth).catch(() => {});
    }
    return res;
  }

  public async loginCapster(
    username: string,
    password: string
  ): Promise<ServiceResult<Capster>> {
    if (firebaseAuth.currentUser) {
      const tokenRes = await firebaseAuth.currentUser
        .getIdTokenResult()
        .catch(() => null);
      if (tokenRes && tokenRes.claims?.role !== 'capster') {
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message: 'Akun ini bukan akun capster.',
        };
      }
    }

    const cleanUser = username.trim().toLowerCase();
    if (!cleanUser || !password) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Username dan password wajib diisi.',
      };
    }

    const waCheck = validateIndonesianWhatsApp(username);
    if (waCheck.valid) {
      return {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Akun ini bukan akun capster.',
      };
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        ok: false,
        errorCode: 'INVALID_STATE',
        message: 'Koneksi terputus. Sambungkan internet untuk login capster.',
      };
    }

    try {
      const cred = await signInWithEmailAndPassword(
        firebaseAuth,
        capsterUsernameToEmail(cleanUser),
        password
      );

      const tokenRes = await cred.user.getIdTokenResult(true);
      if (tokenRes.claims?.role !== 'capster') {
        await signOut(firebaseAuth);
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message: 'Akun ini bukan akun capster.',
        };
      }

      const sessionId = getOrCreateCapsterSessionId();
      const deviceInfo =
        typeof navigator !== 'undefined'
          ? navigator.userAgent.slice(0, 160)
          : 'Web Browser';

      const sessRes = await apiRequest<void>('/api/capster/session', {
        method: 'POST',
        body: { sessionId, deviceInfo },
        includeCapsterSession: true,
        requireAuth: true,
      });

      if (!sessRes.ok) {
        clearCapsterSessionId();
        await signOut(firebaseAuth).catch(() => {});
        return {
          ok: false,
          errorCode: sessRes.errorCode || 'SESSION_CONFLICT',
          message:
            sessRes.message ||
            'Akun capster sedang aktif di perangkat lain. Keluar dari perangkat tersebut terlebih dahulu.',
        };
      }

      clearCapsterSessionNoticeStorage();
      const capster =
        SYSTEM_CAPSTERS.find((c) => c.username === cleanUser) ||
        SYSTEM_CAPSTERS[0];
      return { ok: true, data: capster };
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code || '')
          : '';
      if (
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password' ||
        code === 'auth/user-not-found'
      ) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          message: 'Username atau password salah.',
        };
      }
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: mapAuthErrorToIndonesian(err, 'login'),
      };
    }
  }

  public async ensureCapsterSession(): Promise<ServiceResult<void>> {
    const sessionId = getExistingCapsterSessionId();
    if (!sessionId) {
      return {
        ok: false,
        errorCode: 'SESSION_CONFLICT',
        message: 'Sesi berakhir karena akun masuk di perangkat lain',
      };
    }
    const deviceInfo =
      typeof navigator !== 'undefined'
        ? navigator.userAgent.slice(0, 160)
        : 'Web Browser';
    return apiRequest<void>('/api/capster/session', {
      method: 'POST',
      body: { sessionId, deviceInfo },
      includeCapsterSession: true,
      requireAuth: true,
    });
  }

  public async sendCapsterHeartbeat(): Promise<
    ServiceResult<{ serverNowMs?: number }>
  > {
    const sessionId = getExistingCapsterSessionId();
    if (!sessionId) {
      return {
        ok: false,
        errorCode: 'SESSION_CONFLICT',
        message: 'Sesi berakhir karena akun masuk di perangkat lain',
      };
    }
    return apiRequest<{ serverNowMs?: number }>('/api/capster/heartbeat', {
      method: 'POST',
      body: { sessionId },
      includeCapsterSession: true,
      requireAuth: true,
    });
  }

  public async logoutCapster(): Promise<void> {
    const sessionId = getExistingCapsterSessionId();
    try {
      if (firebaseAuth.currentUser && sessionId) {
        await apiRequest('/api/capster/logout', {
          method: 'POST',
          body: { sessionId },
          includeCapsterSession: true,
          requireAuth: true,
        });
      }
    } catch {
      // Abaikan error saat logout
    } finally {
      clearCapsterSessionId();
      await signOut(firebaseAuth).catch(() => {});
    }
  }

  public async changeCapsterPassword(params: {
    currentPassword: string;
    newPassword: string;
    confirmPassword: string;
  }): Promise<ServiceResult<void>> {
    const user = firebaseAuth.currentUser;
    if (!user || !user.email) {
      return {
        ok: false,
        errorCode: 'UNAUTHORIZED',
        message: 'Sesi capster tidak aktif.',
      };
    }
    if (!params.currentPassword) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Password saat ini wajib diisi.',
      };
    }
    if (!params.newPassword || params.newPassword.length < 6) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Password baru wajib minimal 6 karakter.',
      };
    }
    if (params.newPassword !== params.confirmPassword) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: 'Konfirmasi password baru tidak sama.',
      };
    }

    try {
      const credential = EmailAuthProvider.credential(
        user.email,
        params.currentPassword
      );
      await reauthenticateWithCredential(user, credential);
      await updatePassword(user, params.newPassword);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        message: mapAuthErrorToIndonesian(err, 'password'),
      };
    }
  }

  // =========================================================================
  // KUOTA, JADWAL & ESTIMASI MURNI (BERBASIS STATE REALTIME + SERVER TIME)
  // =========================================================================

  public getActivePromos(
    state: BarberDatabaseState,
    nowMs: number = Date.now()
  ): Promo[] {
    return (state.promos || []).filter((p) => isPromoActiveNow(p, nowMs));
  }

  public getQuotaForOperationalDay(
    state: BarberDatabaseState,
    operationalDayKey: string
  ): DataKuotaAntrean {
    const existing = state.quotas[operationalDayKey];
    const defaultMax =
      state.operationalConfig?.kuotaHarianDefault ?? WALKIN_DAILY_QUOTA;
    const countUsed = state.walkinQueue.filter(
      (q) =>
        (q.kunciHariOperasional || q.tanggal) === operationalDayKey &&
        q.status !== 'Canceled'
    ).length;

    return {
      tanggal: operationalDayKey,
      kuotaMaksimal: existing ? existing.kuotaMaksimal : defaultMax,
      kuotaTerpakai: existing
        ? Math.max(existing.kuotaTerpakai, countUsed)
        : countUsed,
    };
  }

  public getSlotSpanHours(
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

  public getBookingCoveredSlots(booking: DataBooking): string[] {
    if (
      Array.isArray(booking.slotTercakup) &&
      booking.slotTercakup.length > 0
    ) {
      return booking.slotTercakup;
    }
    const opHours = getOperationalHoursForDate(booking.tanggal);
    const validHours = generateHourSlots(opHours.buka, opHours.tutup);
    const needed = booking.durasiTotalMenit
      ? Math.max(1, Math.ceil(booking.durasiTotalMenit / 60))
      : 1;
    return (
      this.getSlotSpanHours(booking.jamSlot, needed, validHours) || [
        booking.jamSlot,
      ]
    );
  }

  public canStartSlotFitDuration(
    slots: ComputedSlotInfo[],
    startJam: string,
    slotsNeeded: number
  ): { ok: boolean; coveredSlots: string[]; reason?: string } {
    const safeNeeded = Math.max(1, Math.round(slotsNeeded));
    const idx = slots.findIndex((s) => s.jam === startJam);
    if (idx === -1) {
      return { ok: false, coveredSlots: [], reason: 'Slot tidak ditemukan.' };
    }
    if (idx + safeNeeded > slots.length) {
      return {
        ok: false,
        coveredSlots: [],
        reason: `Durasi ${safeNeeded} slot melewati jam tutup toko.`,
      };
    }
    const span = slots.slice(idx, idx + safeNeeded);
    const blocked = span.find((s) => s.status !== 'Available');
    if (blocked) {
      return {
        ok: false,
        coveredSlots: span.map((s) => s.jam),
        reason: `Slot lanjutan pukul ${blocked.jam} WIB berstatus ${blocked.status}.`,
      };
    }
    return { ok: true, coveredSlots: span.map((s) => s.jam) };
  }

  public getScheduleConfig(
    state: BarberDatabaseState,
    capsterId: string,
    tanggal: string
  ): DataJadwalSlotCapster {
    const key = `${capsterId}_${tanggal}`;
    const existing = state.schedules[key];
    const defaultHours = getOperationalHoursForDate(tanggal);
    if (existing) {
      return {
        ...existing,
        jamKerja: {
          buka: defaultHours.buka,
          tutup: defaultHours.tutup,
        },
        manualSlots: existing.manualSlots || {},
      };
    }
    return {
      capsterId,
      tanggal,
      jamKerja: { buka: defaultHours.buka, tutup: defaultHours.tutup },
      isLibur: false,
      manualSlots: {},
    };
  }

  public getComputedSlots(
    state: BarberDatabaseState,
    capsterId: string,
    tanggal: string,
    excludeBookingId?: string,
    nowMs: number = Date.now()
  ): {
    config: DataJadwalSlotCapster;
    slots: ComputedSlotInfo[];
  } {
    const config = this.getScheduleConfig(state, capsterId, tanggal);
    if (config.isLibur) {
      return { config, slots: [] };
    }
    const hours = generateHourSlots(config.jamKerja.buka, config.jamKerja.tutup);

    const slots: ComputedSlotInfo[] = hours.map((jam) => {
      const slotEpoch = parseWibEpochMs(tanggal, jam);
      const activeBooking = state.bookings.find(
        (b) =>
          b.id !== excludeBookingId &&
          b.capsterId === capsterId &&
          b.tanggal === tanggal &&
          (b.status === 'Booked' || b.status === 'In-Service') &&
          this.getBookingCoveredSlots(b).includes(jam)
      );
      const manualEntry = config.manualSlots[jam];
      const sudahLewat = nowMs >= slotEpoch;

      let status: SlotStatus = 'Available';
      let sumber: ComputedSlotInfo['sumber'] = 'default';

      if (manualEntry?.tipe === 'tidak_tersedia') {
        status = 'Tidak Tersedia';
        sumber = 'tidak_tersedia';
      } else if (manualEntry?.tipe === 'terisi_manual') {
        status = 'Booked';
        sumber = 'terisi_manual';
      } else if (activeBooking) {
        status = activeBooking.status === 'In-Service' ? 'Full' : 'Booked';
        sumber = 'booking';
      } else if (sudahLewat) {
        status = 'Full';
        sumber = 'lewat';
      }

      return {
        capsterId,
        tanggal,
        jam,
        status,
        sumber,
        catatanManual: manualEntry?.catatan,
        bookingId: activeBooking?.id,
        bookingKode: activeBooking?.kodeTiket,
        bookingNama: activeBooking?.nama,
        bookingStatus: activeBooking?.status,
        sudahLewat,
      };
    });

    return { config, slots };
  }

  public getQueueEstimation(
    state: BarberDatabaseState,
    operationalDayKey: string,
    nowMs: number = Date.now()
  ): QueueEstimationSummary {
    const completedWalkins = state.walkinQueue.filter(
      (q) =>
        (q.kunciHariOperasional || q.tanggal) === operationalDayKey &&
        q.status === 'Selesai' &&
        typeof q.durasiAktual === 'number' &&
        q.durasiAktual > 0
    );
    const completedBookings = state.bookings.filter(
      (b) =>
        b.tanggal === operationalDayKey &&
        b.status === 'Selesai' &&
        typeof b.durasiAktual === 'number' &&
        b.durasiAktual > 0
    );

    const durations = [
      ...completedWalkins.map((w) => w.durasiAktual as number),
      ...completedBookings.map((b) => b.durasiAktual as number),
    ];

    const jumlahSelesaiHariIni = durations.length;
    const menggunakanDefault = jumlahSelesaiHariIni === 0;
    const rataRataDurasiMenit = menggunakanDefault
      ? DEFAULT_DURATION_MINUTES
      : Math.round(durations.reduce((acc, v) => acc + v, 0) / durations.length);

    const waitingList = state.walkinQueue
      .filter(
        (q) =>
          (q.kunciHariOperasional || q.tanggal) === operationalDayKey &&
          q.status === 'Waiting'
      )
      .sort((a, b) => a.waktuAmbil - b.waktuAmbil);

    const sedangDilayaniWalkin = state.walkinQueue
      .filter(
        (q) =>
          (q.kunciHariOperasional || q.tanggal) === operationalDayKey &&
          q.status === 'In-Service'
      )
      .sort(
        (a, b) =>
          (a.waktuMulai || a.waktuAmbil) - (b.waktuMulai || b.waktuAmbil)
      );

    const sedangDilayaniBooking = state.bookings
      .filter(
        (b) => b.tanggal === operationalDayKey && b.status === 'In-Service'
      )
      .sort(
        (a, b) =>
          (a.waktuMulai || a.waktuDibuat) - (b.waktuMulai || b.waktuDibuat)
      );

    const inServiceDetails: InServiceDetail[] = [
      ...sedangDilayaniWalkin.map((w) => {
        const startMs = w.waktuMulai || w.waktuAmbil;
        const lamaBerjalanMenit = Math.max(
          0,
          Math.floor((nowMs - startMs) / 60_000)
        );
        const sisaRaw = rataRataDurasiMenit - lamaBerjalanMenit;
        return {
          id: w.id,
          tipe: 'walkin' as const,
          kodeAtauNomor: w.nomorAntrean,
          namaTersamarkan: maskCustomerName(w.namaPelanggan),
          capsterId: w.capsterId,
          waktuMulai: startMs,
          jamMulaiHHMM: formatTimeWibHHMM(startMs),
          lamaBerjalanMenit,
          estimasiSisaMenit: Math.max(0, sisaRaw),
          melebihiEstimasi: sisaRaw <= 0,
        };
      }),
      ...sedangDilayaniBooking.map((b) => {
        const startMs = b.waktuMulai || b.waktuDibuat;
        const lamaBerjalanMenit = Math.max(
          0,
          Math.floor((nowMs - startMs) / 60_000)
        );
        const sisaRaw = rataRataDurasiMenit - lamaBerjalanMenit;
        return {
          id: b.id,
          tipe: 'booking' as const,
          kodeAtauNomor: b.kodeTiket,
          namaTersamarkan: maskCustomerName(b.nama),
          capsterId: b.capsterId,
          waktuMulai: startMs,
          jamMulaiHHMM: formatTimeWibHHMM(startMs),
          lamaBerjalanMenit,
          estimasiSisaMenit: Math.max(0, sisaRaw),
          melebihiEstimasi: sisaRaw <= 0,
        };
      }),
    ].sort((a, b) => a.waktuMulai - b.waktuMulai);

    const sisaWaktuInServiceMenit =
      inServiceDetails.length > 0
        ? Math.min(...inServiceDetails.map((d) => d.estimasiSisaMenit))
        : 0;

    return {
      rataRataDurasiMenit,
      jumlahSelesaiHariIni,
      menggunakanDefault,
      sedangDilayaniWalkin,
      sedangDilayaniBooking,
      inServiceDetails,
      sisaWaktuInServiceMenit,
      waitingList,
    };
  }

  // =========================================================================
  // AKSI PELANGGAN (TRANSAKSI SERVER ATOMIK)
  // =========================================================================

  public async takeWalkinQueue(params: {
    capsterId?: string;
  }): Promise<
    ServiceResult<{
      ticket: DataAntreanWalkin;
      antreanDiDepan: number;
      estimasiMenit: number;
    }>
  > {
    return apiRequest('/api/queue/take', {
      method: 'POST',
      body: { capsterId: params.capsterId || 'hasan' },
      requireAuth: true,
    });
  }

  public async cancelCustomerWalkin(
    walkinId: string
  ): Promise<ServiceResult<void>> {
    return apiRequest('/api/queue/cancel', {
      method: 'POST',
      body: { walkinId },
      requireAuth: true,
    });
  }

  public async createBooking(params: {
    capsterId: string;
    tanggal: string;
    jamSlot: string;
    selectedServices?: SelectedServiceInput[];
  }): Promise<ServiceResult<{ booking: DataBooking }>> {
    return apiRequest('/api/booking/create', {
      method: 'POST',
      body: params,
      requireAuth: true,
    });
  }

  public async rescheduleBooking(params: {
    bookingId: string;
    newCapsterId: string;
    newTanggal: string;
    newJamSlot: string;
  }): Promise<ServiceResult<{ booking: DataBooking }>> {
    return apiRequest('/api/booking/reschedule', {
      method: 'POST',
      body: params,
      requireAuth: true,
    });
  }

  public async cancelCustomerBooking(
    bookingId: string
  ): Promise<ServiceResult<void>> {
    return apiRequest('/api/booking/cancel', {
      method: 'POST',
      body: { bookingId },
      requireAuth: true,
    });
  }

  // =========================================================================
  // AKSI CAPSTER (VERIFIKASI ROLE + SESSION ID SERVER-SIDE)
  // =========================================================================

  public async executeCapsterAction(
    payload: Record<string, unknown>
  ): Promise<ServiceResult<void>> {
    return apiRequest('/api/capster/action', {
      method: 'POST',
      body: payload,
      includeCapsterSession: true,
      requireAuth: true,
    });
  }

  public callWalkin(walkinId: string, capsterId?: string) {
    return this.executeCapsterAction({
      action: 'callWalkin',
      walkinId,
      capsterId,
    });
  }

  public completeWalkin(
    walkinId: string,
    options?: {
      overrideDurationMinutes?: number;
      selectedServices?: SelectedServiceInput[];
      hargaFinal?: number;
    }
  ) {
    return this.executeCapsterAction({
      action: 'completeWalkin',
      walkinId,
      overrideDurationMinutes: options?.overrideDurationMinutes,
      selectedServices: options?.selectedServices,
      hargaFinal: options?.hargaFinal,
    });
  }

  public cancelWalkin(walkinId: string) {
    return this.executeCapsterAction({
      action: 'cancelWalkin',
      walkinId,
    });
  }

  public startBookingService(bookingId: string) {
    return this.executeCapsterAction({
      action: 'startBooking',
      bookingId,
    });
  }

  public completeBooking(
    bookingId: string,
    options?: {
      overrideDurationMinutes?: number;
      hargaFinal?: number;
      diskonFinalPersen?: number;
    }
  ) {
    return this.executeCapsterAction({
      action: 'completeBooking',
      bookingId,
      overrideDurationMinutes: options?.overrideDurationMinutes,
      hargaFinal: options?.hargaFinal,
      diskonFinalPersen: options?.diskonFinalPersen,
    });
  }

  public cancelBookingManual(bookingId: string) {
    return this.executeCapsterAction({
      action: 'cancelBookingManual',
      bookingId,
    });
  }

  public updateDailyQuota(operationalDayKey: string, maxQuota: number) {
    return this.executeCapsterAction({
      action: 'updateDailyQuota',
      operationalDayKey,
      maxQuota,
    });
  }

  public setCapsterDayOff(params: {
    capsterId: string;
    tanggal: string;
    isLibur: boolean;
    alasanLibur?: string;
    forceCancelConflicts?: boolean;
  }) {
    return this.executeCapsterAction({
      action: 'setCapsterDayOff',
      ...params,
    });
  }

  public setCapsterSlotManual(params: {
    capsterId: string;
    tanggal: string;
    jam: string;
    mode: 'tersedia' | 'tidak_tersedia' | 'terisi_manual';
    catatan?: string;
    forceCancelConflict?: boolean;
  }) {
    return this.executeCapsterAction({
      action: 'setCapsterSlotManual',
      ...params,
    });
  }

  public createPromo(params: {
    judul: string;
    deskripsi: string;
    layananId: string[];
    diskonMin: number;
    diskonMax: number;
    aktif: boolean;
    berlakuDari?: string;
    berlakuSampai?: string;
  }) {
    return this.executeCapsterAction({
      action: 'createPromo',
      ...params,
    });
  }

  public updatePromo(
    promoId: string,
    params: {
      judul: string;
      deskripsi: string;
      layananId: string[];
      diskonMin: number;
      diskonMax: number;
      aktif: boolean;
      berlakuDari?: string;
      berlakuSampai?: string;
    }
  ) {
    return this.executeCapsterAction({
      action: 'updatePromo',
      promoId,
      ...params,
    });
  }

  public togglePromoActive(promoId: string) {
    return this.executeCapsterAction({
      action: 'togglePromoActive',
      promoId,
    });
  }

  public deletePromo(promoId: string) {
    return this.executeCapsterAction({
      action: 'deletePromo',
      promoId,
    });
  }

  public updateCapsterProfile(params: {
    pengalaman: string;
    nomorWhatsApp: string;
    instagramCapster: string;
    instagramBarbershop: string;
  }) {
    return this.executeCapsterAction({
      action: 'updateCapsterProfile',
      ...params,
    });
  }

  // =========================================================================
  // SPREADSHEET KEUANGAN & PELANGGAN (KHUSUS CAPSTER)
  // =========================================================================

  public async fetchCapsterSpreadsheet(params?: {
    tanggal?: string;
    search?: string;
  }): Promise<CapsterSheetResponse> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        ok: false,
        message: 'Koneksi terputus. Tidak dapat memuat data Google Sheets.',
      };
    }

    const token = await getCurrentIdToken();
    if (!token) {
      return {
        ok: false,
        message: 'Sesi capster belum aktif.',
      };
    }

    const queryParams = new URLSearchParams();
    if (params?.tanggal) queryParams.set('tanggal', params.tanggal);
    if (params?.search) queryParams.set('search', params.search);
    const qs = queryParams.toString();
    const url = qs ? `/api/capster/sheet?${qs}` : '/api/capster/sheet';

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    const sessId = getExistingCapsterSessionId();
    if (sessId) headers['x-capster-session-id'] = sessId;

    try {
      const res = await fetch(url, { headers, cache: 'no-store' });
      const json = (await res.json()) as CapsterSheetResponse;
      return json;
    } catch {
      return {
        ok: false,
        message: 'Gagal mengambil data Google Spreadsheet.',
      };
    }
  }

  public async retryCapsterSpreadsheetSync(): Promise<
    ServiceResult<{ attempted: number; succeeded: number; failed: number }>
  > {
    return apiRequest('/api/capster/sheet/retry', {
      method: 'POST',
      body: {},
      includeCapsterSession: true,
      requireAuth: true,
    });
  }
}

export const barberService = new BarberFirebaseService();
