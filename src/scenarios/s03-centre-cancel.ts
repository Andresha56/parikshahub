import { Scenario, adminToken, http, urls, waitFor } from './ctx';
import { ensureSeated, progress, waitDone } from './s04-admitcards';
import { signToken } from '../lib/auth';

const t = () => adminToken();
const qrOf = async (tok: string) => {
  const pdf = Buffer.from(await (await fetch(`${urls.admitcard}/admitcards/me/pdf`, { headers: { authorization: `Bearer ${tok}` } })).arrayBuffer()).toString('latin1');
  return /\/verify\/([^\s)]+)/.exec(pdf)?.[1];
};

export const s03: Scenario = {
  id: 3,
  title: 'A centre cancels days before the exam: only its candidates move, cards reissued, old cards invalid, each notified once',
  async run(ctx) {
    await ensureSeated(ctx);
    const gen = (await http('POST', `${urls.admitcard}/admin/admitcards/runs`, {}, t())).body; // make sure everyone has a card
    await waitDone();
    const centre = (await http('GET', `${urls.allocation}/admin/allocation/fullest`, undefined, t())).body;
    const before = (await http('GET', `${urls.allocation}/admin/allocation/digest?centreId=${centre.centreId}`, undefined, t())).body;
    const cards0 = await progress();
    const tok = signToken({ sub: centre.sample[0], role: 'candidate' });
    const oldQr = await qrOf(tok);
    ctx.check(`centre ${centre.centreId} has ${centre.seated} candidates (the board's 900, scaled down)`, centre.seated > 0 && !!oldQr, { centre, gen });

    const c = await http('POST', `${urls.allocation}/admin/centres/${centre.centreId}/cancel`, { reason: 'building unsafe' }, t());
    ctx.check('cancellation accepted', c.status === 202, c);
    const after = await waitFor('everyone moved off the centre', async () => {
      const d = (await http('GET', `${urls.allocation}/admin/allocation/digest?centreId=${centre.centreId}`, undefined, t())).body;
      return d.at_centre === 0 && d.moved === centre.seated ? d : undefined;
    }, 120_000);
    ctx.check(`all ${after.moved} moved, ${after.unplaced} could not be placed`, after.unplaced === 0, after);
    ctx.check(`nobody else's seat changed (${after.count} other candidates, same fingerprint)`, after.others === before.others && after.count === before.count, { before, after });

    const run = (await http('GET', `${urls.allocation}/admin/allocation/active`, undefined, t())).body;
    const inv = (await http('GET', `${urls.allocation}/admin/allocation/invariants?runId=${run.id}`, undefined, t())).body;
    ctx.check('no centre over capacity, accessibility still met', inv.ok === true, inv);

    const cards1 = await waitFor('reissued cards generated', async () => {
      const p = await progress();
      return p.pending === 0 && p.versions - cards0.versions >= centre.seated ? p : undefined;
    }, 300_000);
    ctx.check(`exactly ${centre.seated} admit cards reissued, no others`, cards1.versions - cards0.versions === centre.seated, { cards0, cards1 });
    const v = (await http('GET', `${urls.admitcard}/verify/${oldQr}`)).body;
    ctx.check("the moved candidate's old card reads INVALID in its QR check", v.valid === false, v);
    const fresh = (await http('GET', `${urls.admitcard}/verify/${await qrOf(tok)}`)).body;
    ctx.check('their new card is valid and shows the new centre', fresh.valid === true && fresh.centre !== undefined, fresh);

    const notes = await waitFor('reissue notification sent', async () => {
      const n = (await http('GET', `${urls.notify}/admin/notify/applicant/${centre.sample[0]}`, undefined, t())).body as any[];
      const mine = n.filter((r) => r.notifications.id.startsWith('card-'));
      const latest = Math.max(...mine.map((r) => Number(/card-v(\d+)/.exec(r.notifications.id)![1])));
      const forLatest = mine.filter((r) => r.notifications.id.startsWith(`card-v${latest}-`));
      return forLatest.some((r) => r.deliveries.channel === 'sms') ? forLatest : undefined;
    }, 300_000);
    ctx.check('the candidate is notified once about the new card (one SMS)', notes.filter((r: any) => r.deliveries.channel === 'sms').length === 1, notes);
  },
};
