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

// Redis Streams consumer group. Each event is handled in one DB transaction together with an
// inbox row, so a redelivered or duplicated event is a no-op. A handler may return an action to
// run after commit (e.g. enqueueing a job with a deterministic id). Messages that keep failing
// are moved to dlq.<group> and logged as an alert, so they never block what is behind them.
export async function consume(db: Db, group: string, streams: string[], handlers: Record<string, Handler>) {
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
        await db.transaction(async (tx) => {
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

  (async () => {
    for (;;) {
      try {
        const res = (await conn.xreadgroup('GROUP', group, me, 'COUNT', 100, 'BLOCK', 2000,
          'STREAMS', ...streams, ...streams.map(() => '>'))) as [string, [string, string[]][]][] | null;
        for (const [s, msgs] of res ?? []) for (const [id, f] of msgs) await safe(s, id, f);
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
