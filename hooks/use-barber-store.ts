'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  barberService,
  clearCapsterSessionId,
  clearCapsterSessionNoticeStorage,
  clearLegacyBrowserStorage,
  createInitialSystemState,
  formatTimeWibHHMM,
  getCapsterSessionNoticeStorage,
  getExistingCapsterSessionId,
  mergeSystemCapsters,
  setCapsterSessionNoticeStorage,
  SYSTEM_CAPSTERS,
} from '@/lib/barber-service';
import {
  formatLiveClockBannerWib,
  getShopOperationalStatus,
  getWibParts,
} from '@/lib/barbershop-config';
import {
  CapsterProfile,
  getInitialCapsterProfile,
} from '@/lib/capster-profile';
import { getInitialSystemPromos } from '@/lib/services-catalog';
import {
  BarberDatabaseState,
  Capster,
  ConnectionStatus,
  Customer,
  DataAntreanWalkin,
  DataBooking,
  DataJadwalSlotCapster,
  DataKuotaAntrean,
  OperationalConfigDoc,
  Promo,
  QueueEstimationSummary,
  SelectedServiceInput,
  ServiceResult,
  SessionRole,
} from '@/lib/types';

const KICKED_SESSION_MESSAGE =
  'Sesi berakhir karena akun masuk di perangkat lain';

interface AuthApiUser {
  id: string;
  name: string;
  email: string;
  username?: string | null;
  whatsapp: string | null;
  capsterFavoritId?: string | null;
  role: 'pelanggan' | 'capster';
  createdAt: string;
  capsterId?: string;
}

interface AuthApiResponse {
  ok: boolean;
  message?: string;
  user?: AuthApiUser;
}

async function authApiRequest(
  path: string,
  method: 'GET' | 'POST' | 'PATCH',
  body?: Record<string, unknown>
): Promise<{ response: Response | null; data: AuthApiResponse }> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    return {
      response: null,
      data: { ok: false, message: 'Koneksi internet bermasalah. Coba lagi.' },
    };
  }

  const bodyData: unknown = await response.json().catch(() => null);
  if (
    bodyData &&
    typeof bodyData === 'object' &&
    !Array.isArray(bodyData) &&
    'ok' in bodyData
  ) {
    return { response, data: bodyData as AuthApiResponse };
  }
  return {
    response,
    data: {
      ok: false,
      message: `Respons server tidak valid (HTTP ${response.status}).`,
    },
  };
}

function authUserToCustomer(
  user: AuthApiUser,
  capsterFavoritId?: string
): Customer {
  return {
    id: user.id,
    nama: user.name,
    nomorWhatsApp: user.whatsapp || '',
    email: user.email,
    capsterFavoritId:
      user.capsterFavoritId !== undefined
        ? user.capsterFavoritId || undefined
        : capsterFavoritId,
    dibuatPada: Date.parse(user.createdAt),
    totalKunjungan: 0,
  };
}

export function useBarberStore() {
  const [hydrated, setHydrated] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [publicReady, setPublicReady] = useState(false);

  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const offsetRef = useRef(0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const [browserOnline, setBrowserOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [stateLoaded, setStateLoaded] = useState(false);
  const [stateHasError, setStateHasError] = useState(false);
  const [lastSyncedFormatted, setLastSyncedFormatted] = useState<string>(() =>
    formatTimeWibHHMM(Date.now())
  );

  // Realtime Public Slices
  const [operationalConfig, setOperationalConfig] = useState<
    OperationalConfigDoc | undefined
  >(undefined);
  const [quotas, setQuotas] = useState<Record<string, DataKuotaAntrean>>({});
  const [publicWalkins, setPublicWalkins] = useState<DataAntreanWalkin[]>([]);
  const [publicBookings, setPublicBookings] = useState<DataBooking[]>([]);
  const [schedules, setSchedules] = useState<
    Record<string, DataJadwalSlotCapster>
  >({});
  const [promos, setPromos] = useState<Promo[]>(() => getInitialSystemPromos());
  const [capsterProfile, setCapsterProfile] = useState<CapsterProfile>(() =>
    getInitialCapsterProfile()
  );

  // Realtime Private Slices
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [privateWalkins, setPrivateWalkins] = useState<DataAntreanWalkin[]>([]);
  const [privateBookings, setPrivateBookings] = useState<DataBooking[]>([]);

  // Auth & Single-Device Capster Session State
  const [sessionRole, setSessionRole] = useState<SessionRole>(null);
  const [authUid, setAuthUid] = useState<string | null>(null);
  const [loggedInCapsterId, setLoggedInCapsterId] = useState<string | null>(
    null
  );
  const [capsterSessionNotice, setCapsterSessionNotice] = useState<
    string | null
  >(() => getCapsterSessionNoticeStorage());

  const isOffline = !browserOnline;
  const isOfflineRef = useRef(isOffline);
  const stateRequestRef = useRef(false);
  useEffect(() => {
    isOfflineRef.current = isOffline;
  }, [isOffline]);

  const syncServerClock = useCallback(async () => {
    if (isOfflineRef.current) return;
    const res = await barberService.fetchServerTime();
    if (res.ok) {
      offsetRef.current = res.offsetMs;
      setServerOffsetMs(res.offsetMs);
      const syncedNow = Date.now() + res.offsetMs;
      setNowMs(syncedNow);
      setLastSyncedFormatted(formatTimeWibHHMM(syncedNow));
    }
  }, []);

  const refreshNeonState = useCallback(async () => {
    if (isOfflineRef.current || stateRequestRef.current) return;
    stateRequestRef.current = true;
    try {
      const result = await barberService.fetchRealtimeState();
      if (!result.ok || !result.data) {
        setStateHasError(true);
        setPublicReady(true);
        return;
      }
      const { publicState, customers: nextCustomers, privateWalkins: nextWalkins, privateBookings: nextBookings } = result.data;
      setOperationalConfig(publicState.operationalConfig);
      setQuotas(publicState.quotas);
      setPublicWalkins(publicState.walkinQueue);
      setPublicBookings(publicState.bookings);
      setSchedules(publicState.schedules);
      setPromos(publicState.promos.length ? publicState.promos : getInitialSystemPromos());
      setCapsterProfile(publicState.capsterProfile);
      setCustomers(nextCustomers);
      setPrivateWalkins(nextWalkins);
      setPrivateBookings(nextBookings);
      setStateHasError(false);
      setStateLoaded(true);
      setPublicReady(true);
      setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
    } catch (error) {
      console.error('[state] Neon state refresh failed:', error);
      setStateHasError(true);
      setPublicReady(true);
    } finally {
      stateRequestRef.current = false;
    }
  }, []);

  const handleCapsterSessionKicked = useCallback(async (message?: string) => {
    const noticeText = message || KICKED_SESSION_MESSAGE;
    clearCapsterSessionId();
    setCapsterSessionNoticeStorage(noticeText);
    setCapsterSessionNotice(noticeText);
    setLoggedInCapsterId(null);
    setSessionRole((prev) => (prev === 'capster' ? null : prev));
    const { response } = await authApiRequest('/api/auth/logout', 'POST', {});
    if (!response?.ok) {
      console.error('[auth/session] Failed to clear the app session cookie.');
    }
  }, []);

  const clearCapsterSessionNotice = useCallback(() => {
    clearCapsterSessionNoticeStorage();
    setCapsterSessionNotice(null);
  }, []);

  // Initial data load, polling, clock sync, and browser connectivity.
  useEffect(() => {
    clearLegacyBrowserStorage();
    void Promise.resolve().then(() =>
      Promise.all([syncServerClock(), refreshNeonState()])
    );

    const handleOnline = () => {
      setBrowserOnline(true);
      setStateHasError(false);
      void refreshNeonState();
      void syncServerClock();
    };
    const handleOffline = () => setBrowserOnline(false);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && !isOfflineRef.current) {
        void refreshNeonState();
        void syncServerClock();
      }
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);
    const stateTimer = window.setInterval(() => {
      if (!isOfflineRef.current) void refreshNeonState();
    }, 7000);
    const clockTimer = window.setInterval(() => {
      setNowMs(Date.now() + offsetRef.current);
    }, 1000);
    const serverTimeTimer = window.setInterval(() => {
      if (!isOfflineRef.current) void syncServerClock();
    }, 60_000);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.clearInterval(stateTimer);
      window.clearInterval(clockTimer);
      window.clearInterval(serverTimeTimer);
    };
  }, [refreshNeonState, syncServerClock]);

  // Restore the signed Neon session and validate the capster's device session.
  useEffect(() => {
    let active = true;
    const restoreSession = async () => {
      try {
        const { response, data } = await authApiRequest('/api/auth/me', 'GET');
        if (!active) return;
        if (response?.status === 401) {
          setAuthUid(null);
          setSessionRole(null);
          setLoggedInCapsterId(null);
          setCustomers([]);
          return;
        }
        if (!response?.ok || !data.ok || !data.user) {
          throw new Error(data.message || 'Gagal memulihkan sesi aplikasi.');
        }
        const user = data.user;
        if (user.role === 'capster') {
          const session = await barberService.ensureCapsterSession();
          if (!active) return;
          if (!session.ok) {
            await handleCapsterSessionKicked(session.message);
            return;
          }
          setAuthUid(user.id);
          setSessionRole('capster');
          setLoggedInCapsterId(user.capsterId || 'hasan');
        } else {
          setAuthUid(user.id);
          setSessionRole('pelanggan');
          setLoggedInCapsterId(null);
          setCustomers([authUserToCustomer(user)]);
        }
      } catch (error) {
        if (active) {
          console.error('[auth/session] Session restore failed:', error);
          setAuthUid(null);
          setSessionRole(null);
          setLoggedInCapsterId(null);
          setCustomers([]);
        }
      } finally {
        if (active) setAuthReady(true);
      }
    };
    void restoreSession();
    return () => {
      active = false;
    };
  }, [handleCapsterSessionKicked]);

  // 4. Hydrated flag derived via callback timer once authReady & publicReady settle
  useEffect(() => {
    if (authReady && publicReady && !hydrated) {
      const t = window.setTimeout(() => {
        setHydrated(true);
      }, 0);
      return () => window.clearTimeout(t);
    }
  }, [authReady, publicReady, hydrated]);

  // Capster 30-second Single-Device Heartbeat
  useEffect(() => {
    if (sessionRole !== 'capster') return;

    const runHeartbeat = async () => {
      if (isOfflineRef.current) return;
      const res = await barberService.sendCapsterHeartbeat();
      if (!res.ok && (res.errorCode === 'SESSION_CONFLICT' || res.errorCode === 'UNAUTHORIZED')) {
        await handleCapsterSessionKicked(KICKED_SESSION_MESSAGE);
        return;
      }
      if (res.ok && typeof res.data?.serverNowMs === 'number') {
        const nextOffset = res.data.serverNowMs - Date.now();
        offsetRef.current = nextOffset;
        setServerOffsetMs(nextOffset);
        setNowMs(res.data.serverNowMs);
      }
    };

    const intervalId = window.setInterval(() => {
      void runHeartbeat();
    }, 30_000);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [sessionRole, handleCapsterSessionKicked]);

  // 7. Merge Public + Private Realtime Data into BarberDatabaseState
  const dbState: BarberDatabaseState = useMemo(() => {
    const base = createInitialSystemState();

    const walkinMap = new Map<string, DataAntreanWalkin>();
    for (const pub of publicWalkins) {
      walkinMap.set(pub.id, pub);
    }
    for (const priv of privateWalkins) {
      const existingPub = walkinMap.get(priv.id);
      walkinMap.set(priv.id, existingPub ? { ...existingPub, ...priv } : priv);
    }

    const bookingMap = new Map<string, DataBooking>();
    for (const pub of publicBookings) {
      bookingMap.set(pub.id, pub);
    }
    for (const priv of privateBookings) {
      const existingPub = bookingMap.get(priv.id);
      bookingMap.set(priv.id, existingPub ? { ...existingPub, ...priv } : priv);
    }

    return {
      ...base,
      capsters: mergeSystemCapsters(capsterProfile),
      capsterProfile,
      operationalConfig,
      customers,
      walkinQueue: Array.from(walkinMap.values()),
      quotas,
      schedules,
      bookings: Array.from(bookingMap.values()),
      promos,
      lastUpdatedAt: nowMs,
    };
  }, [
    capsterProfile,
    operationalConfig,
    customers,
    publicWalkins,
    privateWalkins,
    quotas,
    schedules,
    publicBookings,
    privateBookings,
    promos,
    nowMs,
  ]);

  const connectionStatus: ConnectionStatus = useMemo(() => {
    if (isOffline) return 'offline';
    if (!publicReady || stateHasError || !stateLoaded) {
      return 'menghubungkan';
    }
    return 'terhubung';
  }, [isOffline, publicReady, stateHasError, stateLoaded]);

  const shopStatus = useMemo(() => getShopOperationalStatus(nowMs), [nowMs]);
  const todayStr = shopStatus.todayStr;
  const operationalDayKey = shopStatus.operationalDayKey;

  const liveClockText = useMemo(
    () => formatLiveClockBannerWib(nowMs),
    [nowMs]
  );

  const currentClockHHMM = useMemo(() => getWibParts(nowMs).hhmm, [nowMs]);

  const todayQuota = useMemo(
    () => barberService.getQuotaForOperationalDay(dbState, operationalDayKey),
    [dbState, operationalDayKey]
  );

  const activePromos: Promo[] = useMemo(
    () => barberService.getActivePromos(dbState, nowMs),
    [dbState, nowMs]
  );

  const queueEstimation: QueueEstimationSummary = useMemo(
    () => barberService.getQueueEstimation(dbState, operationalDayKey, nowMs),
    [dbState, operationalDayKey, nowMs]
  );

  const currentCustomer: Customer | null = useMemo(() => {
    if (sessionRole !== 'pelanggan' || !authUid) return null;
    return dbState.customers.find((c) => c.id === authUid) || null;
  }, [sessionRole, dbState.customers, authUid]);

  const loggedInCapster: Capster | null = useMemo(() => {
    if (sessionRole !== 'capster' || !loggedInCapsterId) return null;
    return (
      dbState.capsters.find((c) => c.id === loggedInCapsterId) ||
      SYSTEM_CAPSTERS[0]
    );
  }, [sessionRole, dbState.capsters, loggedInCapsterId]);

  const activeCustomerWalkin: DataAntreanWalkin | null = useMemo(() => {
    if (!currentCustomer) return null;
    const custWalkins = dbState.walkinQueue
      .filter(
        (w) =>
          w.customerId === currentCustomer.id &&
          (w.kunciHariOperasional || w.tanggal) === operationalDayKey
      )
      .sort((a, b) => b.waktuAmbil - a.waktuAmbil);
    return (
      custWalkins.find(
        (w) => w.status === 'Waiting' || w.status === 'In-Service'
      ) ||
      custWalkins[0] ||
      null
    );
  }, [dbState.walkinQueue, currentCustomer, operationalDayKey]);

  const activeCustomerBooking: DataBooking | null = useMemo(() => {
    if (!currentCustomer) return null;
    const custBookings = dbState.bookings
      .filter((b) => b.customerId === currentCustomer.id)
      .sort((a, b) => b.waktuDibuat - a.waktuDibuat);
    return (
      custBookings.find(
        (b) => b.status === 'Booked' || b.status === 'In-Service'
      ) ||
      custBookings[0] ||
      null
    );
  }, [dbState.bookings, currentCustomer]);

  const refreshFromStore = useCallback(async () => {
    if (isOfflineRef.current) return;
    await Promise.all([syncServerClock(), refreshNeonState()]);
    setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
  }, [refreshNeonState, syncServerClock]);

  // =========================================================================
  // CUSTOMER AUTH & MUTATIONS (ASYNC)
  // =========================================================================

  const registerCustomer = useCallback(
    async (params: {
      nama: string;
      nomorWhatsApp?: string;
      email: string;
      password: string;
      konfirmasiPassword: string;
      capsterFavoritId?: string;
    }) => {
      const { response, data } = await authApiRequest(
        '/api/auth/register',
        'POST',
        params
      );
      if (!response?.ok || !data.ok || !data.user) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR' as const,
          message: data.message || 'Pendaftaran gagal. Coba lagi.',
        };
      }

      const customer = authUserToCustomer(
        data.user,
        params.capsterFavoritId
      );
      setAuthUid(customer.id);
      setSessionRole('pelanggan');
      setLoggedInCapsterId(null);
      setCustomers([customer]);
      void refreshNeonState();
      setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      return { ok: true, data: { customer } };
    },
    [refreshNeonState]
  );

  const loginCustomer = useCallback(
    async (email: string, password: string) => {
      const { response, data } = await authApiRequest('/api/auth/login', 'POST', {
        email,
        password,
        role: 'pelanggan',
      });
      if (!response?.ok || !data.ok || !data.user) {
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED' as const,
          message: data.message || 'Email atau password salah.',
        };
      }

      const customer = authUserToCustomer(data.user);
      setAuthUid(customer.id);
      setSessionRole('pelanggan');
      setLoggedInCapsterId(null);
      setCustomers([customer]);
      void refreshNeonState();
      setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      return { ok: true, data: { customer } };
    },
    [refreshNeonState]
  );

  const logoutCustomer = useCallback(async () => {
    await barberService.logoutCustomer();
    setAuthUid(null);
    setCustomers([]);
    setPrivateWalkins([]);
    setPrivateBookings([]);
    setSessionRole((prev) => (prev === 'pelanggan' ? null : prev));
  }, []);

  const updateCustomerProfile = useCallback(
    async (params: {
      nama: string;
      email: string;
      capsterFavoritId?: string;
      currentPassword?: string;
      newPassword?: string;
      konfirmasiPassword?: string;
    }) => {
      const { response, data } = await authApiRequest(
        '/api/auth/profile',
        'PATCH',
        params
      );
      if (!response?.ok || !data.ok || !data.user) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR' as const,
          message: data.message || 'Gagal menyimpan perubahan profil.',
        };
      }

      const customer = authUserToCustomer(data.user);
      setCustomers((prev) =>
        prev.some((c) => c.id === customer.id)
          ? prev.map((c) => (c.id === customer.id ? customer : c))
          : [customer]
      );
      void refreshNeonState();
      setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      return { ok: true, data: { customer } };
    },
    [refreshNeonState]
  );

  const deleteCustomerAccount = useCallback(async () => {
    const res = await barberService.deleteCustomerAccount();
    if (res.ok) {
      setAuthUid(null);
      setSessionRole(null);
      setCustomers([]);
      setPrivateWalkins([]);
      setPrivateBookings([]);
    }
    return res;
  }, []);

  const takeWalkinQueue = useCallback(
    async (params: { customerId?: string; capsterId?: string }) => {
      if (isOfflineRef.current) {
        return {
          ok: false,
          errorCode: 'INVALID_STATE' as const,
          message:
            'Koneksi terputus. Tidak dapat mengambil nomor antrean baru saat offline.',
        };
      }
      const res = await barberService.takeWalkinQueue({
        capsterId: params.capsterId,
      });
      if (res.ok) {
        void refreshNeonState();
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    [refreshNeonState]
  );

  const cancelCustomerWalkin = useCallback(async (walkinId: string) => {
    const res = await barberService.cancelCustomerWalkin(walkinId);
    if (res.ok) {
      void refreshNeonState();
      setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
    }
    return res;
  }, [refreshNeonState]);

  const createBooking = useCallback(
    async (params: {
      customerId?: string;
      capsterId: string;
      tanggal: string;
      jamSlot: string;
      selectedServices?: SelectedServiceInput[];
    }) => {
      if (isOfflineRef.current) {
        return {
          ok: false,
          errorCode: 'INVALID_STATE' as const,
          message:
            'Koneksi terputus. Sambungkan internet untuk mengunci slot booking.',
        };
      }
      const res = await barberService.createBooking({
        capsterId: params.capsterId,
        tanggal: params.tanggal,
        jamSlot: params.jamSlot,
        selectedServices: params.selectedServices,
      });
      if (res.ok) {
        void refreshNeonState();
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    [refreshNeonState]
  );

  const rescheduleBooking = useCallback(
    async (params: {
      bookingId: string;
      newCapsterId: string;
      newTanggal: string;
      newJamSlot: string;
    }) => {
      if (isOfflineRef.current) {
        return {
          ok: false,
          errorCode: 'INVALID_STATE' as const,
          message: 'Koneksi terputus. Sambungkan internet untuk mengubah jadwal.',
        };
      }
      const res = await barberService.rescheduleBooking(params);
      if (res.ok) {
        void refreshNeonState();
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    [refreshNeonState]
  );

  const cancelCustomerBooking = useCallback(async (bookingId: string) => {
    const res = await barberService.cancelCustomerBooking(bookingId);
    if (res.ok) {
      void refreshNeonState();
      setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
    }
    return res;
  }, [refreshNeonState]);

  // =========================================================================
  // CAPSTER AUTH & DASHBOARD ACTIONS (ASYNC + SINGLE-DEVICE GUARD)
  // =========================================================================

  const runGuardedCapsterCall = useCallback(
    async <T>(
      fn: () => Promise<ServiceResult<T>>
    ): Promise<ServiceResult<T>> => {
      const res = await fn();
      if (!res.ok && res.errorCode === 'SESSION_CONFLICT') {
        await handleCapsterSessionKicked(res.message || KICKED_SESSION_MESSAGE);
      } else if (res.ok) {
        void refreshNeonState();
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    [handleCapsterSessionKicked, refreshNeonState]
  );

  const loginCapster = useCallback(
    async (username: string, password: string): Promise<ServiceResult<Capster>> => {
      const { response, data } = await authApiRequest('/api/auth/login', 'POST', {
        username,
        password,
        role: 'capster',
      });
      if (!response?.ok || !data.ok || !data.user) {
        return {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message: data.message || 'Username atau password salah.',
        };
      }

      const sessionResult = await barberService.startCapsterSession();
      if (!sessionResult.ok || !sessionResult.data) {
        await authApiRequest('/api/auth/logout', 'POST', {});
        return sessionResult;
      }

      clearCapsterSessionNoticeStorage();
      setCapsterSessionNotice(null);
      setAuthUid(data.user.id);
      setSessionRole('capster');
      setLoggedInCapsterId(sessionResult.data.id);
      void refreshNeonState();
      return sessionResult;
    },
    [refreshNeonState]
  );

  const logoutCapster = useCallback(async () => {
    setLoggedInCapsterId(null);
    setSessionRole((prev) => (prev === 'capster' ? null : prev));
    await barberService.logoutCapster();
  }, []);

  const callWalkin = useCallback(
    (walkinId: string, capsterId?: string) =>
      runGuardedCapsterCall(() => barberService.callWalkin(walkinId, capsterId)),
    [runGuardedCapsterCall]
  );

  const completeWalkin = useCallback(
    (
      walkinId: string,
      options?: {
        overrideDurationMinutes?: number;
        selectedServices?: SelectedServiceInput[];
        hargaFinal?: number;
      }
    ) =>
      runGuardedCapsterCall(() =>
        barberService.completeWalkin(walkinId, options)
      ),
    [runGuardedCapsterCall]
  );

  const cancelWalkin = useCallback(
    (walkinId: string) =>
      runGuardedCapsterCall(() => barberService.cancelWalkin(walkinId)),
    [runGuardedCapsterCall]
  );

  const startBookingService = useCallback(
    (bookingId: string) =>
      runGuardedCapsterCall(() => barberService.startBookingService(bookingId)),
    [runGuardedCapsterCall]
  );

  const completeBooking = useCallback(
    (
      bookingId: string,
      options?: {
        overrideDurationMinutes?: number;
        hargaFinal?: number;
        diskonFinalPersen?: number;
      }
    ) =>
      runGuardedCapsterCall(() =>
        barberService.completeBooking(bookingId, options)
      ),
    [runGuardedCapsterCall]
  );

  const cancelBookingManual = useCallback(
    (bookingId: string) =>
      runGuardedCapsterCall(() => barberService.cancelBookingManual(bookingId)),
    [runGuardedCapsterCall]
  );

  const updateDailyQuota = useCallback(
    (targetOperationalDayKey: string, maxQuota: number) =>
      runGuardedCapsterCall(() =>
        barberService.updateDailyQuota(targetOperationalDayKey, maxQuota)
      ),
    [runGuardedCapsterCall]
  );

  const setCapsterDayOff = useCallback(
    (params: {
      capsterId: string;
      tanggal: string;
      isLibur: boolean;
      alasanLibur?: string;
      forceCancelConflicts?: boolean;
    }) => runGuardedCapsterCall(() => barberService.setCapsterDayOff(params)),
    [runGuardedCapsterCall]
  );

  const setCapsterSlotManual = useCallback(
    (params: {
      capsterId: string;
      tanggal: string;
      jam: string;
      mode: 'tersedia' | 'tidak_tersedia' | 'terisi_manual';
      catatan?: string;
      forceCancelConflict?: boolean;
    }) =>
      runGuardedCapsterCall(() => barberService.setCapsterSlotManual(params)),
    [runGuardedCapsterCall]
  );

  const createPromo = useCallback(
    (params: {
      judul: string;
      deskripsi: string;
      layananId: string[];
      diskonMin: number;
      diskonMax: number;
      aktif: boolean;
      berlakuDari?: string;
      berlakuSampai?: string;
    }) => runGuardedCapsterCall(() => barberService.createPromo(params)),
    [runGuardedCapsterCall]
  );

  const updatePromo = useCallback(
    (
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
    ) =>
      runGuardedCapsterCall(() => barberService.updatePromo(promoId, params)),
    [runGuardedCapsterCall]
  );

  const togglePromoActive = useCallback(
    (promoId: string) =>
      runGuardedCapsterCall(() => barberService.togglePromoActive(promoId)),
    [runGuardedCapsterCall]
  );

  const deletePromo = useCallback(
    (promoId: string) =>
      runGuardedCapsterCall(() => barberService.deletePromo(promoId)),
    [runGuardedCapsterCall]
  );

  const updateCapsterProfile = useCallback(
    (params: {
      pengalaman: string;
      nomorWhatsApp: string;
      instagramCapster: string;
      instagramBarbershop: string;
    }) =>
      runGuardedCapsterCall(() => barberService.updateCapsterProfile(params)),
    [runGuardedCapsterCall]
  );

  const updateCapsterCredentials = useCallback(
    async (params: {
      username: string;
      currentPassword: string;
      newPassword: string;
      confirmPassword: string;
    }) => {
      const { response, data } = await authApiRequest('/api/auth/profile', 'PATCH', {
        username: params.username,
        currentPassword: params.currentPassword,
        newPassword: params.newPassword,
        konfirmasiPassword: params.confirmPassword,
      });
      if (response?.ok && data.ok) {
        await refreshNeonState();
        return { ok: true };
      }
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR' as const,
        message: data.message || 'Gagal memperbarui login capster.',
      };
    },
    [refreshNeonState]
  );

  const fetchCapsterSpreadsheet = useCallback(
    async (params?: { tanggal?: string; search?: string }) => {
      const res = await barberService.fetchCapsterSpreadsheet(params);
      if (
        !res.ok &&
        res.message?.toLowerCase().includes('perangkat lain')
      ) {
        await handleCapsterSessionKicked(KICKED_SESSION_MESSAGE);
      }
      return res;
    },
    [handleCapsterSessionKicked]
  );

  const retryCapsterSpreadsheetSync = useCallback(
    () =>
      runGuardedCapsterCall(() => barberService.retryCapsterSpreadsheetSync()),
    [runGuardedCapsterCall]
  );

  return {
    hydrated,
    dbState,
    nowMs,
    serverOffsetMs,
    todayStr,
    operationalDayKey,
    shopStatus,
    liveClockText,
    currentClockHHMM,
    todayQuota,
    activePromos,
    queueEstimation,
    sessionRole,
    currentCustomer,
    loggedInCapster,
    capsterProfile,
    activeCustomerWalkin,
    activeCustomerBooking,
    isOffline,
    connectionStatus,
    lastSyncedFormatted,
    capsterSessionNotice,
    clearCapsterSessionNotice,
    refreshFromStore,
    registerCustomer,
    loginCustomer,
    logoutCustomer,
    updateCustomerProfile,
    deleteCustomerAccount,
    takeWalkinQueue,
    cancelCustomerWalkin,
    createBooking,
    rescheduleBooking,
    cancelCustomerBooking,
    loginCapster,
    logoutCapster,
    callWalkin,
    completeWalkin,
    cancelWalkin,
    startBookingService,
    completeBooking,
    cancelBookingManual,
    updateDailyQuota,
    setCapsterDayOff,
    setCapsterSlotManual,
    createPromo,
    updatePromo,
    togglePromoActive,
    deletePromo,
    updateCapsterProfile,
    updateCapsterCredentials,
    fetchCapsterSpreadsheet,
    retryCapsterSpreadsheetSync,
  };
}
