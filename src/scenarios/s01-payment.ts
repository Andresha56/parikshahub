import { Ctx, Scenario, adminToken, http, urls, waitFor } from './ctx';

// The candidate's browser would follow payUrl; the runner reaches the gateway at its own address.
const pay = (orderId: string) => http('POST', `${urls.gateway}/orders/${orderId}/pay`);

// Checks invariant 1 for one applicant against both our records and the gateway's own ledger.
async function checkCharged(ctx: Ctx, label: string, applicantId: string) {
  const fees = (await http('GET', `${urls.payments}/admin/fees/${applicantId}`, undefined, adminToken())).body;
  const ledger = (await http('GET', `${urls.gateway}/admin/ledger`)).body as any[];
  const mine = new Set(fees.orders.map((o: any) => o.id));
  const net = ledger.filter((e) => mine.has(e.orderId)).reduce((s, e) => s + (e.kind === 'capture' ? e.amount : -e.amount), 0);
  ctx.check(`${label}: gateway shows the applicant charged exactly ₹500 net`, net === 500, { net, ledger: ledger.filter((e) => mine.has(e.orderId)) });
  ctx.check(`${label}: exactly one capture recorded`, fees.captures.length === 1, fees.captures);
  ctx.check(`${label}: fee account marked paid`, !!fees.account?.paidOrderId, fees.account);
}

export const s01: Scenario = {
  id: 1,
  title: 'Gateway times out, then sends the success callback twice, one an hour late',
  async run(ctx) {
    // Part A: the scenario as written.
    await http('POST', `${urls.gateway}/admin/faults`, { payTimeout: true, duplicateCallbacks: 2, holdLastCallback: true, statusLag: 2 });
    const a = await ctx.registerApplicant();
    const order = await waitFor('fee order', async () => {
      const r = await http('POST', `${urls.payments}/fees/${a.applicantId}/order`, {}, a.token);
      return r.status === 201 ? r.body : undefined;
    });
    const p1 = await pay(order.orderId);
    ctx.check('A: the pay call times out (504) after charging', p1.status === 504, p1);

    // The candidate, seeing a timeout, tries again. They must not be able to pay a second time.
    const again = await http('POST', `${urls.payments}/fees/${a.applicantId}/order`, {}, a.token);
    const sameOrPaid = again.body.status === 'PAID' || again.body.orderId === order.orderId;
    ctx.check('A: retrying gives back the same order (or PAID), never a new one', sameOrPaid, again);
    if (again.body.orderId) {
      const second = await pay(again.body.orderId);
      ctx.check('A: paying the same order again is refused', second.status === 409, second);
    }

    await waitFor('applicant fee status PAID', async () => {
      const me = await http('GET', `${urls.applicant}/applicants/me`, undefined, a.token);
      return me.body?.feeStatus === 'PAID';
    });
    await ctx.advanceClock(60 * 60_000); // an hour passes
    const rel = await http('POST', `${urls.gateway}/admin/release`);
    ctx.check('A: the hour-late callback was delivered', rel.body.released === 1, rel.body);
    await new Promise((r) => setTimeout(r, 1000));
    await checkCharged(ctx, 'A', a.applicantId);

    // Part B: no callback ever arrives and the status query is down for a while.
    // Only the worker's reconciliation sweep can find the payment.
    await http('POST', `${urls.gateway}/admin/faults`, { dropCallbacks: true, statusError: true });
    const b = await ctx.registerApplicant();
    const ob = await waitFor('fee order', async () => {
      const r = await http('POST', `${urls.payments}/fees/${b.applicantId}/order`, {}, b.token);
      return r.status === 201 ? r.body : undefined;
    });
    await pay(ob.orderId);
    await new Promise((r) => setTimeout(r, 1000));
    await http('POST', `${urls.gateway}/admin/faults`, { dropCallbacks: true }); // status query recovers
    await ctx.advanceClock(2 * 60_000); // order is now old enough for the sweep
    await waitFor('sweep finds the silent payment', async () => {
      const me = await http('GET', `${urls.applicant}/applicants/me`, undefined, b.token);
      return me.body?.feeStatus === 'PAID';
    }, 30_000);
    await checkCharged(ctx, 'B', b.applicantId);

    await http('POST', `${urls.gateway}/admin/faults`, {});
    const inv = (await http('GET', `${urls.payments}/admin/invariants`, undefined, adminToken())).body;
    ctx.check('invariant 1 holds across all applicants', inv.ok === true, inv);
  },
};
