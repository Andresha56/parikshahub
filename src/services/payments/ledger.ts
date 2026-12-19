import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../lib/db';
import { emit } from '../../lib/outbox';
import { now } from '../../lib/clock';
import { enqueue } from '../../lib/queue';
import { log } from '../../lib/log';
import { captures, feeAccounts, orders, refunds } from './schema';
import { gateway } from './gateway';

export const REFUND_QUEUE = 'payments.refunds';
export const RECONCILE_QUEUE = 'payments.reconcile';

// A callback whose status query does not (yet) say PAID is retried on back-off by the worker.
// The job throws while the order is still open, so BullMQ keeps re-asking: 1s, 2s, 4s ... ~2 min.
export const enqueueReconcile = (orderId: string) =>
  enqueue(RECONCILE_QUEUE, { orderId }, { jobId: `rec-${orderId}-${Date.now()}`, delay: 1000 });

// The status query is the source of truth. Callbacks are only a hint to come and ask,
// so a forged, repeated, late or wrong callback cannot mark anything paid by itself.
export async function reconcileOrder(db: Db, orderId: string): Promise<string> {
  const q = await gateway.status(orderId);
  if (q.status === 404) {
    // Our create call never reached the gateway: nothing can have been charged.
    await markOrder(db, orderId, 'FAILED');
    return 'FAILED';
  }
  if (q.status !== 200) throw new Error(`gateway status query returned ${q.status}`);
  const s = q.body.status as string;
  if (s === 'PAID') return applyCapture(db, orderId, q.body.paymentId, q.body.amount);
  if (s === 'FAILED' || s === 'CANCELLED') await markOrder(db, orderId, s);
  return s;
}

async function markOrder(db: Db, orderId: string, status: string) {
  await db.update(orders).set({ status, updatedAt: now() })
    .where(and(eq(orders.id, orderId), eq(orders.status, 'CREATED')));
}

// Record a confirmed capture exactly once. If the applicant's fee was already paid by another
// order, this capture is a double charge: record a refund (at most one per capture) and queue it.
export async function applyCapture(db: Db, orderId: string, paymentId: string, amount: number) {
  let refundId: string | undefined;
  await db.transaction(async (tx) => {
    const [o] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
    if (!o) throw new Error(`unknown order ${orderId}`);
    const fresh = await tx.insert(captures)
      .values({ gatewayPaymentId: paymentId, orderId, applicantId: o.applicantId, amount, capturedAt: now() })
      .onConflictDoNothing().returning();
    if (!fresh.length) return; // already applied: duplicate or late callback
    await tx.update(orders).set({ status: 'PAID', updatedAt: now() }).where(eq(orders.id, orderId));
    if (o.purpose !== 'FEE') {
      await emit(tx, 'payment.order_paid', 1, { orderId, applicantId: o.applicantId, purpose: o.purpose, refId: o.refId, paymentId, amount });
      return;
    }
    const won = await tx.update(feeAccounts).set({ paidOrderId: orderId, paidAt: now() })
      .where(and(eq(feeAccounts.applicantId, o.applicantId), isNull(feeAccounts.paidOrderId))).returning();
    if (won.length) {
      await emit(tx, 'payment.fee_paid', 1, { applicantId: o.applicantId, orderId, paymentId, amount });
      return;
    }
    refundId = randomUUID();
    await tx.insert(refunds).values({ id: refundId, gatewayPaymentId: paymentId, applicantId: o.applicantId,
      amount, reason: 'DUPLICATE_FEE', status: 'PENDING', createdAt: now() });
    await emit(tx, 'payment.duplicate_charge_detected', 1, { applicantId: o.applicantId, orderId, paymentId, amount, refundId });
    log.warn({ applicantId: o.applicantId, paymentId, alert: true }, 'duplicate fee capture; refund queued');
  });
  if (refundId) await enqueueRefund(refundId);
  return 'PAID';
}

export const enqueueRefund = (refundId: string) => enqueue(REFUND_QUEUE, { refundId }, { jobId: refundId, priority: 1 });

// Issue a recorded refund. The gateway dedupes on our refund id; we mark DONE (and announce it) once.
export async function executeRefund(db: Db, refundId: string) {
  const [r] = await db.select().from(refunds).where(eq(refunds.id, refundId));
  if (!r || r.status === 'DONE') return;
  const res = await gateway.refund(r.gatewayPaymentId, r.amount, r.id);
  if (res.status !== 200) throw new Error(`gateway refund returned ${res.status}`);
  await db.transaction(async (tx) => {
    const done = await tx.update(refunds).set({ status: 'DONE', doneAt: now() })
      .where(and(eq(refunds.id, refundId), eq(refunds.status, 'PENDING'))).returning();
    if (done.length) await emit(tx, 'payment.refunded', 1, { refundId, applicantId: r.applicantId, paymentId: r.gatewayPaymentId, amount: r.amount, reason: r.reason });
  });
}
