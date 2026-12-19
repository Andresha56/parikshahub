import { hostname } from 'node:os';
import type { Db, Tx } from './db';
import { inbox } from './outbox-tables';
import { Envelope, upcast } from './events';
import { newRedis, redis } from './redis';
import { withTrace } from './trace';
import { log } from './log';

export type Handler = (tx: Tx, e: Envelope) => Promise<void | (() => Promise<unknown>)>;

const MAX_DELIVERIES = 5;
const IDLE_MS = 15_000;

// Redis Streams consumer group. With a database, each event is handled in one transaction together with an
// inbox row, so a redelivered or duplicated event is a no-op. A handler may return an action to
// run after commit (e.g. enqueueing a job with a deterministic id). Messages that keep failing
// are moved to dlq.<group> and logged as an alert, so they never block what is behind them.
// Without a database (db = null, for Redis-only read models) handlers must be idempotent on their own.
export async function consume(db: Db | null, group: string, streams: string[], handlers: Record<string, Handler>) {
  const conn = newRedis();
  const me = `${hostname()}-${process.pid}`;
  for (const s of streams) {
    await redis.xgroup('CREATE', s, group, '0', 'MKSTREAM').catch((e) => {
      if (!String(e).includes('BUSYGROUP')) throw e;
    });
  }

  const handle = async (stream: string, id: string, fields: string[]) => {
    const e = upcast(JSON.parse(fields[1]) as Envelope);
    const h = handlers[e.type];
    if (h) {
      await withTrace(e.traceId, async () => {
        let after = undefined as void | (() => Promise<unknown>);
        if (!db) after = await h(undefined as unknown as Tx, e);
        else await db.transaction(async (tx) => {
          const fresh = await tx.insert(inbox).values({ eventId: e.id }).onConflictDoNothing().returning();
          if (fresh.length) after = await h(tx, e);
        });
        if (after) await after();
      });
    }
    await redis.xack(stream, group, id);
  };

  const safe = (s: string, id: string, f: string[]) =>
    handle(s, id, f).catch((err) => log.warn({ err, stream: s, id, group }, 'event handling failed; will retry'));

  // Fast path: a whole read (up to 200 messages) in one transaction. If anything in it fails,
  // fall back to one message at a time so a single bad message cannot hold back the others.
  const handleBatch = async (s: string, msgs: [string, string[]][]) => {
    try {
      const evs = msgs.map(([, f]) => upcast(JSON.parse(f[1]) as Envelope));
      const afters: (() => Promise<unknown>)[] = [];
      if (!db) {
        for (const e of evs) if (handlers[e.type]) await withTrace(e.traceId, () => handlers[e.type](undefined as unknown as Tx, e));
      } else await db.transaction(async (tx) => {
        const ids = evs.filter((e) => handlers[e.type]).map((e) => ({ eventId: e.id }));
        const fresh = new Set(ids.length
          ? (await tx.insert(inbox).values(ids).onConflictDoNothing().returning()).map((r) => r.eventId) : []);
        for (const e of evs) {
          if (!fresh.delete(e.id)) continue; // already consumed, or a duplicate inside this batch
          const a = await withTrace(e.traceId, () => handlers[e.type](tx, e));
          if (a) afters.push(a);
        }
      });
      for (const a of afters) await a();
      await redis.xack(s, group, ...msgs.map(([id]) => id));
    } catch (err) {
      log.warn({ err, stream: s, group }, 'batch failed; retrying one by one');
      for (const [id, f] of msgs) await safe(s, id, f);
    }
  };

  (async () => {
    for (;;) {
      try {
        const res = (await conn.xreadgroup('GROUP', group, me, 'COUNT', 200, 'BLOCK', 2000,
          'STREAMS', ...streams, ...streams.map(() => '>'))) as [string, [string, string[]][]][] | null;
        for (const [s, msgs] of res ?? []) await handleBatch(s, msgs);
      } catch (err) {
        log.error({ err }, 'xreadgroup failed');
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  })();

  // Reclaim messages left pending by a crashed consumer (or that failed), with a delivery cap.
  setInterval(async () => {
    for (const s of streams) {
      try {
        const pend = (await redis.xpending(s, group, 'IDLE', IDLE_MS, '-', '+', 100)) as [string, string, number, number][];
        for (const [id, , , count] of pend) {
          if (count >= MAX_DELIVERIES) {
            const [[, f] = [id, []]] = (await redis.xrange(s, id, id)) as [string, string[]][];
            await redis.xadd(`dlq.${group}`, '*', 'stream', s, 'id', id, 'e', f[1] ?? '');
            await redis.xack(s, group, id);
            log.error({ stream: s, id, group, alert: true }, 'event moved to dead-letter stream');
            continue;
          }
          const claimed = (await redis.xclaim(s, group, me, IDLE_MS, id)) as [string, string[]][];
          for (const [cid, f] of claimed) if (f) await safe(s, cid, f);
        }
      } catch (err) {
        log.error({ err }, 'reclaim failed');
      }
    }
  }, 5000).unref();
}
