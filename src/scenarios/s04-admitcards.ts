import { Ctx, Scenario, adminToken, http, urls, waitFor } from './ctx';
import { COUNT, DATA_SEED, s02 } from './s02-allocation';
import { demoApplicant } from '../services/applicant/demo';
import { signToken } from '../lib/auth';
import { redis } from '../lib/redis';

const t = () => adminToken();
export const progress = async () => (await http('GET', `${urls.admitcard}/admin/admitcards/progress`, undefined, t())).body;
const candidateToken = (i: number) => signToken({ sub: demoApplicant(DATA_SEED, i).id, role: 'candidate' });

// Make sure there is an allocation, and that the admit card service has caught up with it.
export async function ensureSeated(ctx: Ctx) {
  if ((await progress()).seated < COUNT) await s02.run(ctx);
  let last = -1;
  return waitFor('admit card service caught up with seat events', async () => {
    const p = await progress();
    const steady = p.seated === last && p.seated >= COUNT;
    last = p.seated;
    return steady ? p : undefined;
  }, 300_000);
}

export const waitDone = () => waitFor('admit card generation finished', async () => {
  const p = await progress();
  return p.pending === 0 && p.queue.active === 0 && p.queue.prioritized === 0 && p.queue.waiting === 0 ? p : undefined;
}, 900_000);

export const s04: Scenario = {
  id: 4,
  title: 'Admit cards generated in the background; a worker is killed halfway; no gaps, no duplicates (+ scenario 6: lookups during generation)',
  async run(ctx) {
    const before = await ensureSeated(ctx);
    const killAt = Math.max(50, Math.floor(before.seated / 3));
    await redis.set('fault:admitcard:crash-after', killAt);
    const run = (await http('POST', `${urls.admitcard}/admin/admitcards/runs`, { regenerateAll: before.generated > 0 }, t())).body;
    ctx.check(`bulk run queued: ${run.total} cards in ${run.chunks} chunks`, run.total >= before.seated, run);

    // Scenario 6: while generation runs, 200 candidates check where their card is, 10 times each.
    const statuses: number[] = [];
    let aheadSeen = false;
    await Promise.all(Array.from({ length: 200 }, async (_, k) => {
      const tok = candidateToken(Math.floor((k / 200) * COUNT));
      for (let n = 0; n < 10; n++) {
        const r = await http('GET', `${urls.admitcard}/admitcards/me`, undefined, tok);
        statuses.push(r.status);
        if (typeof r.body?.ahead === 'number') aheadSeen = true;
      }
    }));
    ctx.check('scenario 6: 2,000 status lookups during generation all answered', statuses.every((s) => s === 200), statuses.filter((s) => s !== 200).slice(0, 5));
    ctx.check('scenario 6: queued candidates are told how many cards are ahead of theirs', aheadSeen);

    const done = await waitDone();
    ctx.check('the fault fired: a worker killed itself mid-chunk', Number(await redis.get('fault:admitcard:crash-after')) <= 0);
    const inv = (await http('GET', `${urls.admitcard}/admin/admitcards/invariants`, undefined, t())).body;
    ctx.check('no gaps: every seated candidate has a current card, every card has its PDF', inv.ok === true, inv);
    ctx.check('no duplicates: exactly one new card version per candidate', done.generated === done.seated, done);

    const tok = candidateToken(7);
    const me = (await http('GET', `${urls.admitcard}/admitcards/me`, undefined, tok)).body;
    const pdf = await fetch(`${urls.admitcard}/admitcards/me/pdf`, { headers: { authorization: `Bearer ${tok}` } });
    const text = Buffer.from(await pdf.arrayBuffer()).toString('latin1');
    ctx.check('candidate downloads a PDF', me.status === 'READY' && text.startsWith('%PDF'), me);
    const qr = /\/verify\/([^\s)]+)/.exec(text)?.[1];
    const v = (await http('GET', `${urls.admitcard}/verify/${qr}`)).body;
    ctx.check('its QR code verifies as valid', v.valid === true, v);
    const other = (await http('GET', `${urls.admitcard}/admitcards/me/pdf`, undefined, signToken({ sub: demoApplicant(DATA_SEED, 8).id, role: 'candidate' })));
    ctx.check("invariant 10: a candidate's token only ever returns their own card", !String(other.body ?? '').includes(demoApplicant(DATA_SEED, 7).name));
  },
};

export const s05: Scenario = {
  id: 5,
  title: 'Photo updated after card generation: only that card is regenerated, ahead of the bulk run',
  async run(ctx) {
    await ensureSeated(ctx);
    await waitDone();
    const late = COUNT - 3; // near the end of the bulk order
    const tok = candidateToken(late);
    const old = (await http('GET', `${urls.admitcard}/admitcards/me`, undefined, tok)).body;
    const oldPdf = Buffer.from(await (await fetch(`${urls.admitcard}/admitcards/me/pdf`, { headers: { authorization: `Bearer ${tok}` } })).arrayBuffer()).toString('latin1');
    const oldQr = /\/verify\/([^\s)]+)/.exec(oldPdf)?.[1];

    // Part A: nothing else running. Exactly one card changes.
    const p0 = await progress();
    const up = await http('PUT', `${urls.applicant}/applicants/me/photo`, { imageBase64: Buffer.from(`photo-${ctx.seed}-${Date.now()}`).toString('base64') }, tok);
    ctx.check('photo uploaded', up.status === 200, up);
    const fresh = await waitFor('card regenerated with the new photo', async () => {
      const me = (await http('GET', `${urls.admitcard}/admitcards/me`, undefined, tok)).body;
      return me.status === 'READY' && me.cardVersion === old.cardVersion + 1 ? me : undefined;
    }, 60_000);
    const p1 = await progress();
    ctx.check('only that card was regenerated', p1.reissued - p0.reissued <= 1 && p1.pending === 0, { before: p0, after: p1 });
    const ov = (await http('GET', `${urls.admitcard}/verify/${oldQr}`)).body;
    ctx.check('the old card now reads INVALID in its QR check', ov.valid === false, ov);
    ctx.check(`new card is version ${fresh.cardVersion}`, true);

    // Part B: a bulk reissue of every card is running; a photo change jumps ahead of it.
    const run = (await http('POST', `${urls.admitcard}/admin/admitcards/runs`, { regenerateAll: true }, t())).body;
    const cur = (await http('GET', `${urls.admitcard}/admitcards/me`, undefined, tok)).body;
    await http('PUT', `${urls.applicant}/applicants/me/photo`, { imageBase64: Buffer.from(`photo2-${Date.now()}`).toString('base64') }, tok);
    const jumped = await waitFor('urgent card done', async () => {
      const me = (await http('GET', `${urls.admitcard}/admitcards/me`, undefined, tok)).body;
      return me.status === 'READY' && me.cardVersion > (cur.cardVersion ?? old.cardVersion) ? await progress() : undefined;
    }, 120_000);
    ctx.check(`urgent card finished while the bulk run still had ${jumped.pending} of ${run.total} cards to go`, jumped.pending > run.total / 2, jumped);
    await waitDone();
  },
};
