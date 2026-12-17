import { config } from 'dotenv';
import { hash } from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { getInitialCapsterProfile } from '../lib/capster-profile';
import { ALL_SERVICE_ITEMS, getInitialSystemPromos, SERVICE_CATALOG } from '../lib/services-catalog';
import { OPERATIONAL_HOURS, WALKIN_DAILY_QUOTA } from '../lib/barbershop-config';
import {
  capsterProfiles,
  capsters,
  operationalConfig,
  promotionServices,
  promotions,
  serviceCategories,
  services,
  users,
} from '../src/lib/schema';

config({ path: '.env.local' });
config();

let dbClient: typeof import('../src/lib/db').db | undefined;

async function seed() {
  const { db } = await import('../src/lib/db');
  dbClient = db;
  const initialPassword = process.env.CAPSTER_INITIAL_PASSWORD?.trim();
  if (!initialPassword || initialPassword.length < 6) {
    throw new Error(
      'CAPSTER_INITIAL_PASSWORD wajib diatur di .env.local atau environment.'
    );
  }
  const email = 'hasan@capster.waktu-indonesia.app';
  const passwordHash = await hash(initialPassword, 12);
  const now = new Date();

  await db.transaction(async (tx) => {
    const [existingUser] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    const [capsterUser] = existingUser
      ? await tx
          .update(users)
          .set({
            name: 'Hasan',
            passwordHash,
            whatsapp: '083869157107',
            role: 'capster',
          })
          .where(eq(users.id, existingUser.id))
          .returning({ id: users.id })
      : await tx
          .insert(users)
          .values({
            name: 'Hasan',
            email,
            passwordHash,
            whatsapp: '083869157107',
            role: 'capster',
          })
          .returning({ id: users.id });
    if (!capsterUser) throw new Error('Gagal menyiapkan akun Neon capster.');

    await tx
      .insert(capsters)
      .values({
        id: 'hasan',
        userId: capsterUser.id,
        username: 'hasan',
        email,
        name: 'Hasan',
        title: 'Capster Senior',
        specialization: 'Classic Taper, Pompadour & Rapikan Jenggot',
        experience: '2 tahun pengalaman menjadi capster di Waktu Indonesia Bercukur',
        photoKey: 'hasan',
        isActive: true,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: capsters.id,
        set: {
          userId: capsterUser.id,
          email,
          name: 'Hasan',
          title: 'Capster Senior',
          specialization: 'Classic Taper, Pompadour & Rapikan Jenggot',
          experience: '2 tahun pengalaman menjadi capster di Waktu Indonesia Bercukur',
          photoKey: 'hasan',
          isActive: true,
          updatedAt: now,
        },
      });

    const profile = getInitialCapsterProfile();
    await tx
      .insert(capsterProfiles)
      .values({
        capsterId: 'hasan',
        name: profile.nama,
        title: profile.gelar,
        experience: profile.pengalaman,
        whatsapp: profile.nomorWhatsApp,
        instagramCapster: profile.instagramCapster,
        instagramBarbershop: profile.instagramBarbershop,
        updatedAt: new Date(profile.diperbaruiPada),
      })
      .onConflictDoNothing();

    await tx
      .insert(operationalConfig)
      .values({
        id: 1,
        dailyWalkinQuota: WALKIN_DAILY_QUOTA,
        weekdayOpen: OPERATIONAL_HOURS.weekday.buka,
        weekdayClose: OPERATIONAL_HOURS.weekday.tutup,
        weekendOpen: OPERATIONAL_HOURS.weekend.buka,
        weekendClose: OPERATIONAL_HOURS.weekend.tutup,
        updatedAt: now,
      })
      .onConflictDoNothing();

    for (const [sortOrder, category] of SERVICE_CATALOG.entries()) {
      await tx
        .insert(serviceCategories)
        .values({
          id: category.id,
          name: category.nama,
          sortOrder,
          isActive: true,
        })
        .onConflictDoUpdate({
          target: serviceCategories.id,
          set: { name: category.nama, sortOrder, isActive: true },
        });
    }
    for (const [sortOrder, item] of ALL_SERVICE_ITEMS.entries()) {
      await tx
        .insert(services)
        .values({
          id: item.id,
          categoryId: item.kategoriId,
          name: item.nama,
          price: item.harga,
          durationMinutes: item.durasiMenit,
          perUnit: item.perUnit || false,
          sortOrder,
          isActive: true,
        })
        .onConflictDoUpdate({
          target: services.id,
          set: {
            categoryId: item.kategoriId,
            name: item.nama,
            price: item.harga,
            durationMinutes: item.durasiMenit,
            perUnit: item.perUnit || false,
            sortOrder,
            isActive: true,
          },
        });
    }

    for (const promo of getInitialSystemPromos()) {
      const [existingPromo] = await tx
        .select({ id: promotions.id })
        .from(promotions)
        .where(eq(promotions.id, promo.id))
        .limit(1);
      if (existingPromo) continue;
      await tx.insert(promotions).values({
        id: promo.id,
        title: promo.judul,
        description: promo.deskripsi,
        discountMinPercent: promo.diskonMin,
        discountMaxPercent: promo.diskonMax,
        isActive: promo.aktif,
        validFrom: promo.berlakuDari || null,
        validUntil: promo.berlakuSampai || null,
        updatedBy: promo.diperbaruiOleh,
        updatedAt: new Date(promo.diperbaruiPada),
      });
      await tx.insert(promotionServices).values(
        promo.layananId.map((serviceId) => ({
          promotionId: promo.id,
          serviceId,
        }))
      );
    }
  });

  console.log('Seed Neon untuk capster, layanan, konfigurasi, dan promo selesai.');
}

seed()
  .catch((error) => {
    console.error('Seed Neon gagal:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (dbClient) await dbClient.$client.end();
  });
