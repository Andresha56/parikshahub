import { and, eq, lt } from 'drizzle-orm';
import { openDb } from '../../lib/db';
import { now, startClock } from '../../lib/clock';
import { work, queue } from '../../lib/queue';
import { log } from '../../lib/log';
import { orders, refunds } from './schema';
import { RECONCILE_QUEUE, REFUND_QUEUE, enqueueRefund, executeRefund, reconcileOrder } from './ledger';

// Payments worker: issues refunds from a queue, and sweeps for anything a crash or lost
// callback left behind (open orders the gateway may have charged, refunds never queued).
// Every step is idempotent, so running several copies of this worker is safe.
async function main() {
  await startClock();
  const { db } = await openDb('payments');

  work<{ refundId: string }>(REFUND_QUEUE, (job) => executeRefund(db, job.data.refundId), 5);
  work<{ orderId: string }>(RECONCILE_QUEUE, async (job) => {
    const s = await reconcileOrder(db, job.data.orderId);
    if (s === 'CREATED') throw new Error('gateway does not confirm the payment yet');
  }, 20);

  const sweep = async () => {
    const stale = await db.select({ id: orders.id }).from(orders)
      .where(and(eq(orders.status, 'CREATED'), lt(orders.createdAt, new Date(now().getTime() - 60_000)))).limit(500);
    for (const o of stale) await reconcileOrder(db, o.id).catch((err) => log.warn({ err, orderId: o.id }, 'reconcile failed'));

    const pending = await db.select({ id: refunds.id }).from(refunds).where(eq(refunds.status, 'PENDING')).limit(500);
    for (const r of pending) {
      const job = await queue(REFUND_QUEUE).getJob(r.id);
      if (!job) await enqueueRefund(r.id);
      else if (await job.isFailed()) await job.retry();
    }
  };
  const loop = () => sweep().catch((err) => log.error({ err }, 'sweep failed')).finally(() => setTimeout(loop, 5000));
  loop();
  log.info('payments worker started');
}
main();
