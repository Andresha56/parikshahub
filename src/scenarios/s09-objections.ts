import { Scenario, adminToken, http, urls, waitFor } from './ctx';
import { ensureSeated } from './s04-admitcards';
import { signToken } from '../lib/auth';

const COUNT = Number(process.env.S9_COUNT ?? 1200); // the board's 12,000 scaled down; set S9_COUNT=12000 for the full run
const t = () => adminToken();

async function pool<T>(items: T[], n: number, fn: (x: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } }));
}

export const s09: Scenario = {
  id: 9,
  title: `${COUNT.toLocaleString('en-IN')} objections filed and paid; upheld ones refunded exactly once`,
  async run(ctx) {
    await ensureSeated(ctx);
    const cands = (await http('GET', `${urls.scoring}/admin/scoring/candidates?limit=${COUNT}`, undefined, t())).body as { applicantId: string; shift: number }[];
    const base = (ctx.seed * 7) % 140; // five questions per run: base+1 .. base+5
    const upheldQs = [base + 1, base + 2];
    await http('POST', `${urls.gateway}/admin/faults`, { duplicateCallbacks: 2, refundTimeout: true });

    const orders: { orderId: string; shift: number; question: number }[] = [];
    await pool(cands, 40, async (c, i) => {
      const tok = signToken({ sub: c.applicantId, role: 'candidate' });
      const question = base + 1 + (i % 5);
      const o = (await http('POST', `${urls.scoring}/objections`, { question, claim: 'two options are correct' }, tok)).body;
      const order = await waitFor('objection order', async () => {
        const r = await http('POST', `${urls.payments}/orders/objection/${o.objectionId}`, {}, tok);
        return r.status === 200 ? r.body : undefined;
      });
      if (order.status === 'CREATED') await http('POST', `${urls.gateway}/orders/${order.orderId}/pay`);
      orders.push({ orderId: order.orderId, shift: c.shift, question });
    });
    ctx.check(`${orders.length} objections filed and paid`, orders.length === cands.length);

    // Decide every question, twice (a repeated decision must change nothing).
    await waitFor('payments confirmed', async () => {
      const s = (await http('GET', `${urls.scoring}/admin/objections/summary`, undefined, t())).body as { status: string; n: number }[];
      return !s.some((r) => r.status === 'FILED');
    }, 180_000);
    for (const round of [1, 2]) {
      for (const shift of [1, 2, 3]) for (let q = base + 1; q <= base + 5; q++) {
        await http('POST', `${urls.scoring}/admin/objections/decide`, { shift, question: q, upheld: upheldQs.includes(q), note: `expert panel (round ${round})` }, t());
      }
    }

    const upheld = new Set(orders.filter((o) => upheldQs.includes(o.question)).map((o) => o.orderId));
    await waitFor('refunds issued', async () => {
      const l = (await http('GET', `${urls.gateway}/admin/ledger`)).body as any[];
      const n = l.filter((e) => e.kind === 'refund' && upheld.has(e.orderId)).length;
      return n >= upheld.size;
    }, 180_000);
    await new Promise((r) => setTimeout(r, 3000)); // give any wrong second refund time to appear
    const fresh = (await http('GET', `${urls.gateway}/admin/ledger`)).body as any[];
    const refundsPerOrder = new Map<string, number>();
    for (const e of fresh) if (e.kind === 'refund') refundsPerOrder.set(e.orderId, (refundsPerOrder.get(e.orderId) ?? 0) + 1);
    const mine = orders.map((o) => o.orderId);
    ctx.check(`each of the ${upheld.size} upheld objections refunded exactly once (₹100)`, [...upheld].every((id) => refundsPerOrder.get(id) === 1), [...upheld].filter((id) => refundsPerOrder.get(id) !== 1).slice(0, 5));
    ctx.check('no rejected objection refunded', mine.filter((id) => !upheld.has(id)).every((id) => !refundsPerOrder.has(id)));
    ctx.check('each objection charged exactly once', mine.every((id) => fresh.filter((e) => e.kind === 'capture' && e.orderId === id).length === 1));
    await http('POST', `${urls.gateway}/admin/faults`, {});
    const inv = (await http('GET', `${urls.payments}/admin/invariants`, undefined, t())).body;
    ctx.check('invariant 1 holds', inv.ok === true, inv);
  },
};
