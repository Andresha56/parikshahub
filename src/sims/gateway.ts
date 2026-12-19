// Payment gateway simulator. Charges are recorded in a ledger the scenario runner reads to prove
// nobody paid twice. Faults are switched on through /admin/faults.
import express from 'express';
import { createHmac, randomUUID } from 'node:crypto';

type Order = { orderId: string; amount: number; callbackUrl: string; status: 'CREATED' | 'PAID' | 'CANCELLED'; paymentId?: string; lagLeft: number };
type Entry = { kind: 'capture' | 'refund'; orderId: string; paymentId: string; amount: number; at: string; idempotencyKey?: string };

const defaults = {
  payTimeout: false, // charge the customer, then answer the pay call with 504 as if it timed out
  duplicateCallbacks: 1, // how many copies of each callback to send
  holdLastCallback: false, // keep the last copy back until POST /admin/release (an "hour-late" callback)
  dropCallbacks: false, // never send callbacks (only the status query can find the payment)
  statusLag: 0, // status query keeps saying CREATED for this many calls after payment
  statusError: false, // status query answers 503
  refundTimeout: false, // perform the refund, then answer 504 as if it timed out
};
let faults = { ...defaults };
const orders = new Map<string, Order>();
const ledger: Entry[] = [];
const refundKeys = new Map<string, Entry>();
let held: (() => Promise<void>)[] = [];
const secret = process.env.GATEWAY_SECRET ?? 'gw-dev-secret';

const app = express();
app.use(express.json());

async function deliver(url: string, body: object) {
  const raw = JSON.stringify(body);
  const sig = createHmac('sha256', secret).update(raw).digest('hex');
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gateway-signature': sig }, body: raw });
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200 * 2 ** i));
  }
}

app.post('/orders', (req, res) => {
  const { orderId, amount, callbackUrl } = req.body;
  if (!orders.has(orderId)) orders.set(orderId, { orderId, amount, callbackUrl, status: 'CREATED', lagLeft: 0 });
  res.json({ orderId, status: orders.get(orderId)!.status });
});

// The customer pays. A PAID or CANCELLED order cannot be paid again.
app.post('/orders/:id/pay', (req, res) => {
  const o = orders.get(req.params.id);
  if (!o) return void res.status(404).json({ error: 'no such order' });
  if (o.status !== 'CREATED') return void res.status(409).json({ error: `order is ${o.status}` });
  o.status = 'PAID';
  o.paymentId = `pay_${randomUUID()}`;
  o.lagLeft = faults.statusLag;
  ledger.push({ kind: 'capture', orderId: o.orderId, paymentId: o.paymentId, amount: o.amount, at: new Date().toISOString() });
  const body = { orderId: o.orderId, paymentId: o.paymentId, status: 'PAID', amount: o.amount };
  if (!faults.dropCallbacks) {
    const n = Math.max(1, faults.duplicateCallbacks);
    for (let i = 0; i < n; i++) {
      const send = () => deliver(o.callbackUrl, body);
      if (faults.holdLastCallback && i === n - 1) held.push(send);
      else setTimeout(send, 50 * i);
    }
  }
  if (faults.payTimeout) return void res.status(504).json({ error: 'gateway timeout' });
  res.json(body);
});

app.get('/orders/:id', (req, res) => {
  if (faults.statusError) return void res.status(503).json({ error: 'unavailable' });
  const o = orders.get(req.params.id);
  if (!o) return void res.status(404).json({ error: 'no such order' });
  if (o.status === 'PAID' && o.lagLeft > 0) {
    o.lagLeft--;
    return void res.json({ orderId: o.orderId, status: 'CREATED' });
  }
  res.json({ orderId: o.orderId, status: o.status, paymentId: o.paymentId, amount: o.amount });
});

// Cancel is atomic with pay: if the customer already paid, the answer says PAID.
app.post('/orders/:id/cancel', (req, res) => {
  const o = orders.get(req.params.id);
  if (!o) return void res.status(404).json({ error: 'no such order' });
  if (o.status === 'CREATED') o.status = 'CANCELLED';
  res.json({ orderId: o.orderId, status: o.status, paymentId: o.paymentId, amount: o.amount });
});

// Refunds are deduplicated on the merchant's idempotency key, and never exceed the capture.
app.post('/refunds', (req, res) => {
  const { paymentId, amount, idempotencyKey } = req.body;
  const prior = refundKeys.get(idempotencyKey);
  if (prior) return void res.json(prior);
  const cap = ledger.find((e) => e.kind === 'capture' && e.paymentId === paymentId);
  if (!cap) return void res.status(404).json({ error: 'no such payment' });
  const already = ledger.filter((e) => e.kind === 'refund' && e.paymentId === paymentId).reduce((s, e) => s + e.amount, 0);
  if (already + amount > cap.amount) return void res.status(409).json({ error: 'refund exceeds capture' });
  const e: Entry = { kind: 'refund', orderId: cap.orderId, paymentId, amount, at: new Date().toISOString(), idempotencyKey };
  ledger.push(e);
  refundKeys.set(idempotencyKey, e);
  if (faults.refundTimeout) return void res.status(504).json({ error: 'gateway timeout' });
  res.json(e);
});

app.post('/admin/faults', (req, res) => { faults = { ...defaults, ...req.body }; res.json(faults); });
app.post('/admin/release', async (_req, res) => {
  const h = held; held = [];
  await Promise.all(h.map((f) => f()));
  res.json({ released: h.length });
});
app.get('/admin/ledger', (_req, res) => { res.json(ledger); });
app.get('/health', (_req, res) => { res.json({ ok: true }); });

app.listen(Number(process.env.PORT ?? 4100), () => console.log('gateway simulator listening'));
