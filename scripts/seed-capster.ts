import { config } from 'dotenv';
import { hash } from 'bcryptjs';
import { and, eq } from 'drizzle-orm';
import { capsters, users } from '../src/lib/schema';

config({ path: '.env.local' });

async function seedCapster() {
  const initialPassword = process.env.CAPSTER_INITIAL_PASSWORD;
  if (
    !initialPassword ||
    initialPassword.length < 6 ||
    Buffer.byteLength(initialPassword, 'utf8') > 72
  ) {
    throw new Error(
      'CAPSTER_INITIAL_PASSWORD wajib diatur dan memiliki 6–72 byte.'
    );
  }

  const passwordHash = await hash(initialPassword, 12);
  const { db } = await import('../src/lib/db');
  try {
    await db.transaction(async (tx) => {
      const [existingCapster] = await tx
        .select()
        .from(capsters)
        .where(eq(capsters.id, 'hasan'))
        .limit(1);
      const [emailAccount] = await tx
        .select()
        .from(users)
        .where(
          and(
            eq(users.email, 'hasan@capster.waktu-indonesia.app'),
            eq(users.role, 'capster')
          )
        )
        .limit(1);
      const [linkedAccount] = existingCapster?.userId
        ? await tx
            .select()
            .from(users)
            .where(eq(users.id, existingCapster.userId))
            .limit(1)
        : [];
      const account = linkedAccount || emailAccount;

      const [user] = account
        ? await tx
            .update(users)
            .set({ username: 'hasan', passwordHash, role: 'capster' })
            .where(eq(users.id, account.id))
            .returning()
        : await tx
            .insert(users)
            .values({
              name: 'Hasan',
              email: 'hasan@capster.waktu-indonesia.app',
              username: 'hasan',
              passwordHash,
              role: 'capster',
              whatsapp: '083869157107',
            })
            .returning();

      if (!user) throw new Error('Gagal menyiapkan akun Neon capster Hasan.');

      await tx
        .insert(capsters)
        .values({
          id: 'hasan',
          userId: user.id,
          username: 'hasan',
          email: user.email,
          name: 'Hasan',
          title: existingCapster?.title || 'Capster Senior',
          specialization:
            existingCapster?.specialization ||
            'Classic Taper, Pompadour & Rapikan Jenggot',
          experience:
            existingCapster?.experience ||
            '2 tahun pengalaman menjadi capster di Waktu Indonesia Bercukur',
          photoKey: existingCapster?.photoKey || 'hasan',
          isActive: existingCapster?.isActive ?? true,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: capsters.id,
          set: {
            userId: user.id,
            username: 'hasan',
            email: user.email,
            name: 'Hasan',
            updatedAt: new Date(),
          },
        });
    });

    console.log('Akun capster Hasan berhasil disiapkan (username: hasan).');
  } finally {
    await db.$client.end();
  }
}

seedCapster().catch((error) => {
  console.error('Gagal menyiapkan akun capster Hasan:', error);
  process.exitCode = 1;
});
