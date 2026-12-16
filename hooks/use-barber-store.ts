'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signOut } from 'firebase/auth';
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
import { firebaseAuth, testFirestoreConnection } from '@/lib/firebase-client';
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
  const [firestoreInSync, setFirestoreInSync] = useState(false);
  const [firestoreHasError, setFirestoreHasError] = useState(false);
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

  const handleCapsterSessionKicked = useCallback(async (message?: string) => {
    const noticeText = message || KICKED_SESSION_MESSAGE;
    clearCapsterSessionId();
    setCapsterSessionNoticeStorage(noticeText);
    setCapsterSessionNotice(noticeText);
    setLoggedInCapsterId(null);
    setSessionRole((prev) => (prev === 'capster' ? null : prev));
    await signOut(firebaseAuth).catch(() => {});
  }, []);

  const clearCapsterSessionNotice = useCallback(() => {
    clearCapsterSessionNoticeStorage();
    setCapsterSessionNotice(null);
  }, []);

  // 1. Mount: cleanup legacy localStorage, test Firestore, clock tick & sync, browser online/offline listeners
  useEffect(() => {
    clearLegacyBrowserStorage();
    void testFirestoreConnection();

    const initialSyncTimer = window.setTimeout(() => {
      setBrowserOnline(
        typeof navigator !== 'undefined' ? navigator.onLine : true
      );
      void syncServerClock();
    }, 0);

    const handleOnline = () => {
      setBrowserOnline(true);
      setFirestoreHasError(false);
      void syncServerClock();
    };
    const handleOffline = () => {
      setBrowserOnline(false);
      setFirestoreInSync(false);
    };
    const handleVisibility = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        !isOfflineRef.current
      ) {
        void syncServerClock();
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);

    const clockInterval = window.setInterval(() => {
      setNowMs(Date.now() + offsetRef.current);
    }, 1000);

    const serverTimeInterval = window.setInterval(() => {
      if (!isOfflineRef.current) {
        void syncServerClock();
      }
    }, 60_000);

    return () => {
      window.clearTimeout(initialSyncTimer);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.clearInterval(clockInterval);
      window.clearInterval(serverTimeInterval);
    };
  }, [syncServerClock]);

  // 2. Public Firestore Realtime Listeners
  useEffect(() => {
    const seenMask = {
      quotas: false,
      walkins: false,
      bookings: false,
    };
    const markPublicPart = () => {
      if (seenMask.quotas && seenMask.walkins && seenMask.bookings) {
        setPublicReady(true);
      }
    };

    const unsub = barberService.subscribePublicRealtimeState({
      onOperationalConfig: (cfg) => {
        setOperationalConfig(cfg);
      },
      onQuotas: (next) => {
        setQuotas(next);
        seenMask.quotas = true;
        markPublicPart();
      },
      onPublicWalkins: (items) => {
        setPublicWalkins(items);
        seenMask.walkins = true;
        markPublicPart();
      },
      onPublicBookings: (items) => {
        setPublicBookings(items);
        seenMask.bookings = true;
        markPublicPart();
      },
      onSchedules: (next) => {
        setSchedules(next);
      },
      onPromos: (next) => {
        setPromos(next);
      },
      onCapsterProfile: (next) => {
        setCapsterProfile(next);
      },
      onSyncMeta: (meta) => {
        if (!meta.fromCache) {
          setFirestoreHasError(false);
          setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
        }
      },
      onSnapshotsInSync: () => {
        setPublicReady(true);
        if (!isOfflineRef.current) {
          setFirestoreInSync(true);
          setFirestoreHasError(false);
          setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
        }
      },
      onError: () => {
        setFirestoreHasError(true);
        setPublicReady(true);
      },
    });

    // Safety timeout agar skeleton tidak menggantung jika offline / cache kosong
    const fallbackTimer = window.setTimeout(() => {
      setPublicReady(true);
    }, 2500);

    return () => {
      window.clearTimeout(fallbackTimer);
      unsub();
    };
  }, []);

  // 3. Firebase Auth Listener + Capster Single-Device Validation
  useEffect(() => {
    let active = true;
    const unsubAuth = onAuthStateChanged(firebaseAuth, async (user) => {
      if (!active) return;
      if (!user) {
        setAuthUid(null);
        setSessionRole(null);
        setLoggedInCapsterId(null);
        setCustomers([]);
        setPrivateWalkins([]);
        setPrivateBookings([]);
        setAuthReady(true);
        return;
      }

      try {
        const tokenRes = await user.getIdTokenResult();
        if (!active) return;

        if (tokenRes.claims?.role === 'capster') {
          const existingSessId = getExistingCapsterSessionId();
          if (!existingSessId) {
            await handleCapsterSessionKicked(KICKED_SESSION_MESSAGE);
            if (active) setAuthReady(true);
            return;
          }
          const sessCheck = await barberService.ensureCapsterSession();
          if (!active) return;
          if (!sessCheck.ok && (sessCheck.errorCode === 'SESSION_CONFLICT' || sessCheck.errorCode === 'UNAUTHORIZED')) {
            await handleCapsterSessionKicked(KICKED_SESSION_MESSAGE);
            if (active) setAuthReady(true);
            return;
          }
          setAuthUid(user.uid);
          setSessionRole('capster');
          setLoggedInCapsterId('hasan');
          setAuthReady(true);
        } else {
          setAuthUid(user.uid);
          setSessionRole('pelanggan');
          setLoggedInCapsterId(null);
          setAuthReady(true);
        }
      } catch {
        if (!active) return;
        setAuthUid(user.uid);
        setSessionRole('pelanggan');
        setLoggedInCapsterId(null);
        setAuthReady(true);
      }
    });

    const authFallback = window.setTimeout(() => {
      if (active) setAuthReady(true);
    }, 2500);

    return () => {
      active = false;
      window.clearTimeout(authFallback);
      unsubAuth();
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

  // 5. Private Firestore Realtime Listeners (Customer own data OR Capster all operational data)
  useEffect(() => {
    if (!sessionRole || !authUid) return;
    const unsubPrivate = barberService.subscribePrivateRealtimeState({
      role: sessionRole,
      uid: authUid,
      onCustomers: (list) => setCustomers(list),
      onPrivateWalkins: (list) => setPrivateWalkins(list),
      onPrivateBookings: (list) => setPrivateBookings(list),
      onError: () => {
        setFirestoreHasError(true);
      },
    });
    return () => {
      unsubPrivate();
    };
  }, [sessionRole, authUid]);

  // 6. Capster 30-second Single-Device Heartbeat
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
    if (!publicReady || firestoreHasError || !firestoreInSync) {
      return 'menghubungkan';
    }
    return 'terhubung';
  }, [isOffline, publicReady, firestoreHasError, firestoreInSync]);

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
    await syncServerClock();
    setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
  }, [syncServerClock]);

  // =========================================================================
  // CUSTOMER AUTH & MUTATIONS (ASYNC)
  // =========================================================================

  const registerCustomer = useCallback(
    async (params: {
      nama: string;
      nomorWhatsApp: string;
      email?: string;
      password: string;
      capsterFavoritId?: string;
    }) => {
      const res = await barberService.registerCustomer(params);
      if (res.ok && res.data) {
        setAuthUid(res.data.customer.id);
        setSessionRole('pelanggan');
        setLoggedInCapsterId(null);
        setCustomers([res.data.customer]);
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    []
  );

  const loginCustomer = useCallback(
    async (nomorWhatsApp: string, password: string) => {
      const res = await barberService.loginCustomer(nomorWhatsApp, password);
      if (res.ok && res.data) {
        setAuthUid(res.data.customer.id);
        setSessionRole('pelanggan');
        setLoggedInCapsterId(null);
        setCustomers([res.data.customer]);
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    []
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
      email?: string;
      capsterFavoritId?: string;
      currentPassword?: string;
      newPassword?: string;
    }) => {
      const res = await barberService.updateCustomerProfile(params);
      if (res.ok && res.data) {
        setCustomers((prev) =>
          prev.some((c) => c.id === res.data!.customer.id)
            ? prev.map((c) =>
                c.id === res.data!.customer.id ? res.data!.customer : c
              )
            : [res.data!.customer]
        );
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    []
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
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    []
  );

  const cancelCustomerWalkin = useCallback(async (walkinId: string) => {
    const res = await barberService.cancelCustomerWalkin(walkinId);
    if (res.ok) {
      setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
    }
    return res;
  }, []);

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
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    []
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
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    []
  );

  const cancelCustomerBooking = useCallback(async (bookingId: string) => {
    const res = await barberService.cancelCustomerBooking(bookingId);
    if (res.ok) {
      setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
    }
    return res;
  }, []);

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
        setLastSyncedFormatted(formatTimeWibHHMM(Date.now() + offsetRef.current));
      }
      return res;
    },
    [handleCapsterSessionKicked]
  );

  const loginCapster = useCallback(
    async (username: string, password: string): Promise<ServiceResult<Capster>> => {
      const res = await barberService.loginCapster(username, password);
      if (res.ok && res.data) {
        clearCapsterSessionNoticeStorage();
        setCapsterSessionNotice(null);
        setAuthUid(firebaseAuth.currentUser?.uid || 'hasan');
        setSessionRole('capster');
        setLoggedInCapsterId(res.data.id);
      }
      return res;
    },
    []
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

  const changeCapsterPassword = useCallback(
    (params: {
      currentPassword: string;
      newPassword: string;
      confirmPassword: string;
    }) => barberService.changeCapsterPassword(params),
    []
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
    changeCapsterPassword,
    fetchCapsterSpreadsheet,
    retryCapsterSpreadsheetSync,
  };
}
