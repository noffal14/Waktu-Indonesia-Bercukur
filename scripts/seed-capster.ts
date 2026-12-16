import fs from 'node:fs';
import path from 'node:path';
import { getAdminAuth, getAdminDb } from '../lib/server/firebase-admin';
import { getInitialCapsterProfile } from '../lib/capster-profile';
import { getInitialSystemPromos } from '../lib/services-catalog';
import { OPERATIONAL_HOURS, WALKIN_DAILY_QUOTA } from '../lib/barbershop-config';

function loadEnvFile(filename: string) {
  const fullPath = path.resolve(process.cwd(), filename);
  if (!fs.existsSync(fullPath)) return;
  const content = fs.readFileSync(fullPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

async function main() {
  loadEnvFile('.env.local');
  loadEnvFile('.env');

  const initialPassword = process.env.CAPSTER_INITIAL_PASSWORD?.trim();
  if (!initialPassword || initialPassword.length < 6) {
    console.error(
      'ERROR: CAPSTER_INITIAL_PASSWORD wajib diisi di .env.local atau environment variable (minimal 6 karakter).'
    );
    process.exit(1);
  }

  const email = 'hasan@capster.waktu-indonesia.app';
  const auth = getAdminAuth();
  const db = getAdminDb();

  let uid = '';
  try {
    const existing = await auth.getUserByEmail(email);
    uid = existing.uid;
    await auth.updateUser(uid, {
      password: initialPassword,
      displayName: 'Hasan',
      disabled: false,
    });
    console.log(`Akun capster Firebase Auth diperbarui (uid: ${uid}).`);
  } catch (err: unknown) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    if (code === 'auth/user-not-found') {
      const created = await auth.createUser({
        email,
        password: initialPassword,
        displayName: 'Hasan',
        emailVerified: true,
      });
      uid = created.uid;
      console.log(`Akun capster Firebase Auth dibuat (uid: ${uid}).`);
    } else {
      throw err;
    }
  }

  await auth.setCustomUserClaims(uid, {
    role: 'capster',
    capsterId: 'hasan',
    username: 'hasan',
  });

  const now = Date.now();

  await db.collection('capsters').doc(uid).set(
    {
      uid,
      capsterId: 'hasan',
      username: 'hasan',
      email,
      nama: 'Hasan',
      gelar: 'Capster Senior',
      role: 'capster',
      updatedAt: now,
    },
    { merge: true }
  );

  const profileRef = db.collection('capsterProfile').doc('hasan');
  const profileSnap = await profileRef.get();
  if (!profileSnap.exists) {
    await profileRef.set(getInitialCapsterProfile());
  }

  const configRef = db.collection('config').doc('operational');
  const configSnap = await configRef.get();
  if (!configSnap.exists) {
    await configRef.set({
      kuotaHarianDefault: WALKIN_DAILY_QUOTA,
      weekdayBuka: OPERATIONAL_HOURS.weekday.buka,
      weekdayTutup: OPERATIONAL_HOURS.weekday.tutup,
      weekendBuka: OPERATIONAL_HOURS.weekend.buka,
      weekendTutup: OPERATIONAL_HOURS.weekend.tutup,
      updatedAt: now,
    });
  }

  const defaultPromos = getInitialSystemPromos();
  for (const promo of defaultPromos) {
    const promoRef = db.collection('promos').doc(promo.id);
    const promoSnap = await promoRef.get();
    if (!promoSnap.exists) {
      await promoRef.set(promo);
    }
  }

  await db.collection('test').doc('connection').set({ ok: true, updatedAt: now }, { merge: true });

  console.log('Seed capster & data awal Firestore selesai tanpa error.');
  process.exit(0);
}

main().catch((err) => {
  console.error('Seed capster gagal:', err);
  process.exit(1);
});
