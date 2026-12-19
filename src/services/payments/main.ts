import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { openDb } from '../../lib/db';
import { emit, startRelay, streamOf } from '../../lib/outbox';
import { consume } from '../../lib/bus';
import { listen, makeApp } from '../../lib/http';
import { requireRole } from '../../lib/auth';
import { now, startClock } from '../../lib/clock';
import { env } from '../../lib/env';
import { log } from '../../lib/log';
import { captures, feeAccounts, orders, payables, refunds } from './schema';
import { gateway, verifyGatewaySignature } from './gateway';
import { applyCapture, enqueueReconcile, enqueueRefund, reconcileOrder } from './ledger';

export const FEE = 500;
const ORDER_TTL_MS = 15 * 60_000;

async function main() {
  await startClock();
  const { db, pool } = await openDb('payments');
  await startRelay(pool, 'payments');

  await consume(db, 'payments', [streamOf('applicant'), streamOf('scoring')], {
    'objection.filed': async (tx, e) => {
      await tx.insert(payables).values({ refId: e.data.objectionId, applicantId: e.data.applicantId, purpose: 'OBJECTION', amount: e.data.amount }).onConflictDoNothing();
    },
    // Upheld objection: refund its capture. At most one refund per capture (unique), so exactly once.
    'objection.decided': async (tx, e) => {
      if (!e.data.upheld) return;
      const [c] = await tx.select({ paymentId: captures.gatewayPaymentId, amount: captures.amount, applicantId: captures.applicantId })
        .from(captures).innerJoin(orders, eq(orders.id, captures.orderId))
        .where(and(eq(orders.refId, e.data.objectionId), eq(orders.purpose, 'OBJECTION')));
      if (!c) return;
      const id = randomUUID();
      const made = await tx.insert(refunds).values({ id, gatewayPaymentId: c.paymentId, applicantId: c.applicantId, amount: c.amount, reason: 'OBJECTION_UPHELD', status: 'PENDING', createdAt: now() })
        .onConflictDoNothing().returning();
      if (made.length) return () => enqueueRefund(id);
    },
    'applicant.registered': async (tx, e) => {
      await tx.insert(feeAccounts).values({
        applicantId: e.data.applicantId, amountDue: e.data.feeWaiver ? 0 : FEE, waived: e.data.feeWaiver,
      }).onConflictDoNothing();
    },
  });

  const app = makeApp();
  const callbackUrl = `${env('PAYMENTS_PUBLIC_URL', 'http://127.0.0.1:4002')}/gateway/callback`;
  const payUrl = (id: string) => `${env('GATEWAY_PUBLIC_URL', 'http://127.0.0.1:4100')}/orders/${id}/pay`;

  // Start (or resume) paying the fee. Never leaves two payable orders: an older open order is
  // reconciled first, and cancelled at the gateway before a new one is created. If the gateway
  // says the cancel lost a race with a payment, that payment is recorded instead.
  app.post('/fees/:applicantId/order', requireRole('candidate'), async (req, res) => {
    const applicantId = String(req.params.applicantId);
    if (res.locals.user.sub !== applicantId) return void res.status(403).json({ error: 'forbidden' });

    const [acct] = await db.select().from(feeAccounts).where(eq(feeAccounts.applicantId, applicantId));
    if (!acct) return void res.status(409).json({ error: 'registration still processing', retryAfterMs: 500 });
    if (acct.waived) return void res.status(400).json({ error: 'fee waived' });
    if (acct.paidOrderId) return void res.json({ status: 'PAID' });

    const [open] = await db.select().from(orders)
      .where(and(eq(orders.applicantId, applicantId), eq(orders.purpose, 'FEE'), eq(orders.status, 'CREATED')));
    if (open) {
      let s: string;
      try { s = await reconcileOrder(db, open.id); } catch {
        // Gateway unreachable: hand back the same order; creating another could allow a second charge.
        return void res.json({ status: 'CREATED', orderId: open.id, amount: open.amount, payUrl: payUrl(open.id) });
      }
      if (s === 'PAID') return void res.json({ status: 'PAID' });
      if (s === 'CREATED') {
        if (now().getTime() - open.createdAt.getTime() < ORDER_TTL_MS) {
          return void res.json({ status: 'CREATED', orderId: open.id, amount: open.amount, payUrl: payUrl(open.id) });
        }
        const c = await gateway.cancel(open.id);
        if (c.body.status === 'PAID') {
          await applyCapture(db, open.id, c.body.paymentId, c.body.amount);
          return void res.json({ status: 'PAID' });
        }
        if (c.body.status !== 'CANCELLED') return void res.status(503).json({ error: 'gateway busy, retry' });
        await db.update(orders).set({ status: 'CANCELLED', updatedAt: now() }).where(eq(orders.id, open.id));
      }
    }

    const id = randomUUID();
    try {
      await db.insert(orders).values({ id, applicantId, purpose: 'FEE', amount: acct.amountDue, status: 'CREATED', createdAt: now(), updatedAt: now() });
    } catch {
      return void res.status(409).json({ error: 'another payment attempt is in progress, retry' });
    }
    const g = await gateway.createOrder(id, acct.amountDue, callbackUrl).catch(() => null);
    if (!g || g.status >= 300) log.warn({ orderId: id }, 'gateway create failed; order will be reconciled');
    res.status(201).json({ status: 'CREATED', orderId: id, amount: acct.amountDue, payUrl: payUrl(id) });
  });

  // Pay for an objection: one live order per objection, reused on retry.
  app.post('/orders/objection/:objectionId', requireRole('candidate'), async (req, res) => {
    const refId = String(req.params.objectionId);
    const [p] = await db.select().from(payables).where(eq(payables.refId, refId));
    if (!p) return void res.status(409).json({ error: 'objection still processing', retryAfterMs: 500 });
    if (p.applicantId !== res.locals.user.sub) return void res.status(403).json({ error: 'forbidden' });
    const live = async () => (await db.select().from(orders)
      .where(and(eq(orders.refId, refId), eq(orders.purpose, 'OBJECTION'), sql`status in ('CREATED', 'PAID')`)))[0];
    let o = await live();
    if (!o) {
      const id = randomUUID();
      try {
        await db.insert(orders).values({ id, applicantId: p.applicantId, purpose: 'OBJECTION', refId, amount: p.amount, status: 'CREATED', createdAt: now(), updatedAt: now() });
        await gateway.createOrder(id, p.amount, callbackUrl).catch(() => null);
      } catch { /* a concurrent request created it */ }
      o = (await live())!;
    }
    res.json({ status: o.status, orderId: o.id, amount: o.amount, payUrl: payUrl(o.id) });
  });

  // Gateway callback: verify the signature, then ask the gateway what actually happened.
  app.post('/gateway/callback', async (req, res) => {
    if (!verifyGatewaySignature((req as any).rawBody, req.header('x-gateway-signature'))) {
      return void res.status(401).json({ error: 'bad signature' });
    }
    const orderId = String(req.body.orderId);
    const s = await reconcileOrder(db, orderId).catch((err) => {
      log.warn({ err, orderId }, 'status query failed');
      return 'UNKNOWN';
    });
    if (s !== 'PAID' && s !== 'FAILED' && s !== 'CANCELLED') await enqueueReconcile(orderId);
    res.json({ ok: true });
  });

  app.get('/admin/fees/:applicantId', requireRole('admin', 'finance'), async (req, res) => {
    const a = String(req.params.applicantId);
    res.json({
      account: (await db.select().from(feeAccounts).where(eq(feeAccounts.applicantId, a)))[0] ?? null,
      orders: await db.select().from(orders).where(eq(orders.applicantId, a)),
      captures: await db.select().from(captures).where(eq(captures.applicantId, a)),
      refunds: await db.select().from(refunds).where(eq(refunds.applicantId, a)),
    });
  });

  // Invariant 1, checked on our own data. The scenario runner cross-checks the gateway's ledger too.
  app.get('/admin/invariants', requireRole('admin', 'finance'), async (_req, res) => {
    const q = async (s: ReturnType<typeof sql>) => (await db.execute(s)).rows;
    const unrefundedDuplicates = await q(sql`
      select c.applicant_id, count(*)::int as n from captures c join orders o on o.id = c.order_id
      where o.purpose = 'FEE' and not exists (select 1 from refunds r where r.gateway_payment_id = c.gateway_payment_id)
      group by 1 having count(*) > 1`);
    const doubleFeePaidEvents = await q(sql`
      select data->>'applicantId' as applicant_id, count(*)::int as n from outbox
      where type = 'payment.fee_paid' group by 1 having count(*) > 1`);
    const paidWithoutCapture = await q(sql`
      select f.applicant_id from fee_accounts f left join captures c on c.order_id = f.paid_order_id
      where f.paid_order_id is not null and c.gateway_payment_id is null`);
    const pendingRefunds = (await q(sql`select count(*)::int as n from refunds where status = 'PENDING'`))[0].n;
    const ok = !unrefundedDuplicates.length && !doubleFeePaidEvents.length && !paidWithoutCapture.length;
    res.json({ ok, unrefundedDuplicates, doubleFeePaidEvents, paidWithoutCapture, pendingRefunds });
  });

  listen(app, Number(env('PORT', '4002')));
}
main();
