'use client';

import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, type Auth } from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  type Firestore,
} from 'firebase/firestore';
import firebaseAppletConfig from '@/firebase-applet-config.json';

function resolveClientConfig() {
  const envApiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY?.trim();
  const envAuthDomain = process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN?.trim();
  const envProjectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim();
  const envStorageBucket =
    process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET?.trim();
  const envMessagingSenderId =
    process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID?.trim();
  const envAppId = process.env.NEXT_PUBLIC_FIREBASE_APP_ID?.trim();
  const envDatabaseId = process.env.NEXT_PUBLIC_FIREBASE_DATABASE_ID?.trim();

  const useEnv = Boolean(envApiKey && envProjectId && envAppId);

  const config = {
    apiKey: useEnv ? envApiKey! : firebaseAppletConfig.apiKey,
    authDomain: useEnv ? envAuthDomain || '' : firebaseAppletConfig.authDomain,
    projectId: useEnv ? envProjectId! : firebaseAppletConfig.projectId,
    storageBucket: useEnv
      ? envStorageBucket || ''
      : firebaseAppletConfig.storageBucket,
    messagingSenderId: useEnv
      ? envMessagingSenderId || ''
      : firebaseAppletConfig.messagingSenderId,
    appId: useEnv ? envAppId! : firebaseAppletConfig.appId,
  };

  const rawDatabaseId = useEnv
    ? envDatabaseId || ''
    : firebaseAppletConfig.firestoreDatabaseId || '';

  const databaseId =
    rawDatabaseId && rawDatabaseId !== '(default)' ? rawDatabaseId : undefined;

  return { config, databaseId };
}

const { config: resolvedConfig, databaseId: resolvedDatabaseId } =
  resolveClientConfig();

export const firebaseApp: FirebaseApp = getApps().length
  ? getApp()
  : initializeApp(resolvedConfig);

export const firebaseAuth: Auth = getAuth(firebaseApp);

function initFirestoreClient(): Firestore {
  if (typeof window === 'undefined') {
    return resolvedDatabaseId
      ? getFirestore(firebaseApp, resolvedDatabaseId)
      : getFirestore(firebaseApp);
  }
  try {
    const settings = {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    };
    return resolvedDatabaseId
      ? initializeFirestore(firebaseApp, settings, resolvedDatabaseId)
      : initializeFirestore(firebaseApp, settings);
  } catch {
    return resolvedDatabaseId
      ? getFirestore(firebaseApp, resolvedDatabaseId)
      : getFirestore(firebaseApp);
  }
}

export const firestoreDb: Firestore = initFirestoreClient();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: firebaseAuth.currentUser?.uid,
      email: firebaseAuth.currentUser?.email,
      emailVerified: firebaseAuth.currentUser?.emailVerified,
      isAnonymous: firebaseAuth.currentUser?.isAnonymous,
      tenantId: firebaseAuth.currentUser?.tenantId,
      providerInfo:
        firebaseAuth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

let connectionTested = false;
export async function testFirestoreConnection(): Promise<boolean> {
  if (typeof window === 'undefined') return true;
  if (connectionTested) return true;
  connectionTested = true;
  try {
    await getDocFromServer(doc(firestoreDb, 'test', 'connection'));
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('the client is offline')
    ) {
      console.error(
        'Koneksi Firestore gagal (offline / konfigurasi NEXT_PUBLIC_FIREBASE_* belum tepat).'
      );
      return false;
    }
    return true;
  }
}
