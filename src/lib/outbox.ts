import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { outbox } from './outbox-tables';
export { outbox, inbox } from './outbox-tables';
import type { Tx } from './db';
import { traceId } from './trace';
import { now } from './clock';
import { redis } from './redis';
import { log } from './log';
import { env } from './env';

export async function emit(tx: Tx, type: string, version: number, data: unknown) {
  await emitMany(tx, type, version, [data]);
}

// Bulk work (an allocation run, a demo import) announces many events in the same transaction as its rows.
export async function emitMany(tx: Tx, type: string, version: number, items: unknown[]) {
  const at = now();
  const t = traceId();
  for (let i = 0; i < items.length; i += 5000) {
    await tx.insert(outbox).values(items.slice(i, i + 5000).map((data) => ({ id: randomUUID(), type, version, data, traceId: t, occurredAt: at })));
  }
}

export const streamOf = (svc: string) => `ev.${svc}`;

// One relay per service (leader chosen by a Postgres advisory lock held on its own connection).
// Crash after XADD but before marking published => the event is re-sent; consumers dedupe by id.
export async function startRelay(pool: pg.Pool, svc: string) {
  const leaderConn = new pg.Client({ connectionString: env('DATABASE_URL') });
  await leaderConn.connect();
  const stream = streamOf(svc);
  let leader = false;
  const loop = async () => {
    try {
      if (!leader) leader = (await leaderConn.query('select pg_try_advisory_lock(777) as ok')).rows[0].ok;
      if (!leader) return void setTimeout(loop, 2000);
      const { rows } = await pool.query(
        'select seq,id,type,version,data,trace_id,occurred_at from outbox where published_at is null order by seq limit 2000');
      if (rows.length) {
        const p = redis.pipeline();
        for (const r of rows) {
          p.xadd(stream, '*', 'e', JSON.stringify({
            id: r.id, type: r.type, version: r.version, data: r.data, traceId: r.trace_id,
            occurredAt: r.occurred_at.toISOString(), producer: svc,
          }));
        }
        await p.exec();
        await pool.query('update outbox set published_at = now() where seq = any($1)', [rows.map((r) => r.seq)]);
      }
      setTimeout(loop, rows.length === 2000 ? 0 : 100);
    } catch (err) {
      log.error({ err }, 'outbox relay failed; retrying');
      setTimeout(loop, 1000);
    }
  };
  loop();
}
