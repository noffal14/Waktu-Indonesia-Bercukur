import {
  cert,
  getApp,
  getApps,
  initializeApp,
  type App,
} from 'firebase-admin/app';
import { getAuth, type Auth, type DecodedIdToken } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import type { NextRequest } from 'next/server';
import firebaseAppletConfig from '@/firebase-applet-config.json';

export const CAPSTER_SESSION_TTL_MS = 90_000;
export const CAPSTER_DOC_ID = 'hasan';

function getAdminConfig() {
  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID?.trim();
  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL?.trim();
  const privateKeyRaw = process.env.FIREBASE_ADMIN_PRIVATE_KEY;
  const privateKey = privateKeyRaw
    ? privateKeyRaw.replace(/\\n/g, '\n')
    : undefined;
  const adminDbId = process.env.FIREBASE_ADMIN_DATABASE_ID?.trim();

  const hasCert = Boolean(projectId && clientEmail && privateKey);

  const resolvedProjectId =
    projectId ||
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim() ||
    firebaseAppletConfig.projectId;

  let resolvedDatabaseId: string | undefined;
  if (adminDbId && adminDbId !== '(default)') {
    resolvedDatabaseId = adminDbId;
  } else if (
    !hasCert &&
    firebaseAppletConfig.firestoreDatabaseId &&
    firebaseAppletConfig.firestoreDatabaseId !== '(default)'
  ) {
    resolvedDatabaseId = firebaseAppletConfig.firestoreDatabaseId;
  }

  return {
    hasCert,
    projectId: resolvedProjectId,
    clientEmail,
    privateKey,
    databaseId: resolvedDatabaseId,
  };
}

export function hasExplicitAdminCredentials(): boolean {
  const cfg = getAdminConfig();
  return cfg.hasCert;
}

function getOrCreateAdminApp(): App {
  if (getApps().length > 0) {
    return getApp();
  }
  const cfg = getAdminConfig();
  if (cfg.hasCert && cfg.clientEmail && cfg.privateKey && cfg.projectId) {
    return initializeApp({
      credential: cert({
        projectId: cfg.projectId,
        clientEmail: cfg.clientEmail,
        privateKey: cfg.privateKey,
      }),
      projectId: cfg.projectId,
    });
  }
  return initializeApp({
    projectId: cfg.projectId,
  });
}

export function getAdminAuth(): Auth {
  return getAuth(getOrCreateAdminApp());
}

export function getAdminDb(): Firestore {
  const app = getOrCreateAdminApp();
  const cfg = getAdminConfig();
  return cfg.databaseId ? getFirestore(app, cfg.databaseId) : getFirestore(app);
}

export function extractBearerToken(req: NextRequest | Request): string | null {
  const authHeader = req.headers.get('authorization') || '';
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  return token || null;
}

export async function verifyBearerToken(
  req: NextRequest | Request
): Promise<
  | { ok: true; decoded: DecodedIdToken; token: string }
  | { ok: false; status: number; message: string }
> {
  const token = extractBearerToken(req);
  if (!token) {
    return {
      ok: false,
      status: 401,
      message: 'Token autentikasi tidak ditemukan.',
    };
  }
  try {
    const decoded = await getAdminAuth().verifyIdToken(token);
    return { ok: true, decoded, token };
  } catch {
    return {
      ok: false,
      status: 401,
      message: 'Sesi login tidak valid atau telah kedaluwarsa.',
    };
  }
}

export async function verifyCapsterSessionRequest(
  req: NextRequest | Request,
  overrideSessionId?: string
): Promise<
  | {
      ok: true;
      decoded: DecodedIdToken;
      sessionId: string;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
    }
> {
  const tokenCheck = await verifyBearerToken(req);
  if (!tokenCheck.ok) {
    return {
      ok: false,
      status: tokenCheck.status,
      code: 'UNAUTHORIZED',
      message: tokenCheck.message,
    };
  }

  if (tokenCheck.decoded.role !== 'capster') {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'Akses ditolak: hanya akun capster yang diizinkan.',
    };
  }

  const sessionId = (
    overrideSessionId ||
    req.headers.get('x-capster-session-id') ||
    ''
  ).trim();

  if (!sessionId) {
    return {
      ok: false,
      status: 403,
      code: 'SESSION_REQUIRED',
      message: 'ID sesi aktif capster tidak ditemukan.',
    };
  }

  try {
    const db = getAdminDb();
    const sessionSnap = await db
      .collection('capsterSessions')
      .doc(CAPSTER_DOC_ID)
      .get();

    if (!sessionSnap.exists) {
      return {
        ok: false,
        status: 401,
        code: 'SESSION_CONFLICT',
        message: 'Sesi capster telah berakhir. Silakan masuk kembali.',
      };
    }

    const data = sessionSnap.data() as {
      sessionId?: string;
      lastSeen?: number;
    };
    const now = Date.now();
    const expired =
      !data.lastSeen || now - data.lastSeen > CAPSTER_SESSION_TTL_MS;

    if (data.sessionId !== sessionId) {
      return {
        ok: false,
        status: 401,
        code: 'SESSION_CONFLICT',
        message: 'Sesi berakhir karena akun masuk di perangkat lain',
      };
    }

    if (expired) {
      return {
        ok: false,
        status: 401,
        code: 'SESSION_EXPIRED',
        message: 'Sesi capster kedaluwarsa karena tidak ada aktivitas.',
      };
    }

    return {
      ok: true,
      decoded: tokenCheck.decoded,
      sessionId,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 500,
      code: 'SERVER_ERROR',
      message: msg.includes('PERMISSION_DENIED')
        ? 'Server belum memiliki akses IAM Firestore Admin (periksa FIREBASE_ADMIN_* di environment variable).'
        : 'Gagal memverifikasi sesi capster.',
    };
  }
}

export function verifyCronSecret(req: NextRequest | Request): boolean {
  const expected = process.env.CRON_SECRET?.trim();
  if (!expected) return false;
  const authHeader = req.headers.get('authorization') || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const headerSecret = req.headers.get('x-cron-secret')?.trim() || '';
  return bearer === expected || headerSecret === expected;
}
