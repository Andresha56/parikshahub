import pg from 'pg';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { env } from './env';
import { log } from './log';

export type Db = NodePgDatabase<Record<string, unknown>>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

// Each service owns its own database. It creates it if missing and migrates on boot;
// an advisory lock keeps replicas from migrating at the same time.
export async function openDb(svc: string) {
  const url = env('DATABASE_URL');
  await ensureDatabase(url);
  const pool = new pg.Pool({ connectionString: url, max: Number(env('DB_POOL', '10')) });
  const db: Db = drizzle(pool);
  const c = await pool.connect();
  try {
    await c.query('select pg_advisory_lock(4242)');
    await migrate(db, { migrationsFolder: `drizzle/${svc}` });
  } finally {
    await c.query('select pg_advisory_unlock(4242)');
    c.release();
  }
  log.info({ svc }, 'db ready');
  return { db, pool };
}

async function ensureDatabase(url: string) {
  const u = new URL(url);
  const name = u.pathname.slice(1);
  u.pathname = '/postgres';
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    const r = await c.query('select 1 from pg_database where datname=$1', [name]);
    if (!r.rowCount) await c.query(`create database "${name.replace(/"/g, '')}"`).catch(() => {}); // a racing replica may win
  } finally {
    await c.end();
  }
}
