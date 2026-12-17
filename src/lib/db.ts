import { Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import * as schema from './schema';

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('DATABASE_URL harus diatur untuk mengakses database.');
}

const pool = new Pool({ connectionString: databaseUrl });

export const db = drizzle(pool, { schema });
