import { Ctx, Scenario, adminToken, dockerService, http, urls, waitFor } from './ctx';
import { ensureSeated } from './s04-admitcards';
import { DATA_SEED } from './s02-allocation';
import { trueKey } from '../sims/exam';
import { signToken } from '../lib/auth';
import { redis } from '../lib/redis';

const SHEETS = Number(process.env.S10_SHEETS ?? 3000);
const t = () => adminToken();
type Cand = { applicantId: string; appNo: number; shift: number };

const status = async () => (await http('GET', `${urls.scoring}/admin/scoring/status`, undefined, t())).body;
const entriesOf = (shift: number) => trueKey(shift).split('').map((a) => ({ accept: [a] }));
const publishKey = (shift: number, kind: string, entries: object[], reason: string) =>
  http('POST', `${urls.scoring}/admin/keys`, { shift, kind, entries, reason }, t());
export const waitReady = () => waitFor('every sheet scored against the latest key', async () => { const s = await status(); return s.ready ? s : undefined; }, 600_000);

export async function computeRevision(reason: string) {
  const before = (await http('GET', `${urls.scoring}/admin/results/revisions`, undefined, t())).body[0]?.id ?? 0;
  const c = await http('POST', `${urls.scoring}/admin/results/compute`, { reason }, t());
  if (c.status !== 202) throw new Error(`compute refused: ${JSON.stringify(c.body)}`);
  return waitFor(`revision after ${before}`, async () => {
    const top = (await http('GET', `${urls.scoring}/admin/results/revisions`, undefined, t())).body[0];
    return top && top.id > before ? top : undefined;
  }, 300_000);
}
const preview = (rev: number, applicantId: string) => waitFor(`revision ${rev} in the read model`, async () => {
  const r = await http('GET', `${urls.results}/admin/results/${rev}/${applicantId}`, undefined, t());
  return r.status === 200 ? r.body : undefined;
}, 120_000);

// Exam setup: SHEETS seated candidates write the paper; their sheets come in through the hub simulator.
export async function ensureExam(ctx: Ctx): Promise<Cand[]> {
  await ensureSeated(ctx);
  const cands: Cand[] = await waitFor('scoring knows the seated candidates', async () => {
    const c = (await http('GET', `${urls.scoring}/admin/scoring/candidates?limit=${SHEETS}`, undefined, t())).body;
    return c.length >= SHEETS ? c : undefined;
  }, 300_000);
  // A person rules on any corrupt sheets still waiting (left behind by scenario 16).
  const corrupt = (await http('GET', `${urls.scanning}/admin/scan/summary`, undefined, t())).body.corrupt as { sheetId: string }[];
  for (const c of corrupt) await http('POST', `${urls.scanning}/admin/scan/sheets/${c.sheetId}/resolve`, { decision: 'unusable; candidate re-examined separately' }, t());
  for (const shift of [1, 2, 3]) {
    const appNos = cands.filter((c) => c.shift === shift).map((c) => c.appNo);
    if (appNos.length) await http('POST', `${urls.hub}/admin/upload`, { batchId: `exam-${DATA_SEED}-${shift}-${SHEETS}`, hubId: `hub-${shift}`, seed: DATA_SEED, shift, appNos });
  }
  // Every shift needs a key before sheets can be scored at all.
  const s = await status();
  for (const shift of [1, 2, 3]) if (!s.keys[shift]) await publishKey(shift, 'FINAL', entriesOf(shift), 'initial key');
  await waitFor('scoring has every exam sheet', async () => {
    const x = await status();
    return x.scored + x.unscored + x.flagged >= SHEETS ? x : undefined;
  }, 300_000);
  return cands;
}

export const s10: Scenario = {
  id: 10,
  title: 'Revised key changes 3 answers and drops 1 question: sheets rescored, normalisation recomputed, changes explained',
  async run(ctx) {
    const cands = await ensureExam(ctx);
    const provisional = entriesOf(1).map((e, q) => (q < 3 ? { accept: ['ABCD'[('ABCD'.indexOf(e.accept[0]) + 1) % 4]] } : e));
    await publishKey(1, 'PROVISIONAL', provisional, 'provisional key');
    await publishKey(2, 'FINAL', entriesOf(2), 'final key');
    await publishKey(3, 'FINAL', entriesOf(3), 'final key');
    await waitReady();
    const r1 = await computeRevision('provisional result');
    ctx.check('provisional revision is marked not final (cannot be published)', r1.final === false, r1);

    const revised = entriesOf(1).map((e, q) => (q === 9 ? { ...e, dropped: true } : e)); // fixes Q1-3, drops Q10
    const k = (await publishKey(1, 'FINAL', revised, 'objections upheld: Q1-Q3 corrected, Q10 dropped')).body;
    ctx.check(`revised key for shift 1 queues ${k.rescoring} sheets for rescoring`, k.rescoring > 0, k);
    const ready = await waitReady();
    ctx.check('every affected sheet rescored against the revised key', ready.stale === 0 && ready.unscored === 0, ready);
    const r2 = await computeRevision('final result after revised key');
    ctx.check('revised revision is final', r2.final === true, r2);
    ctx.check('normalisation recomputed (overall stats changed)', JSON.stringify(r1.stats.overall) !== JSON.stringify(r2.stats.overall), { r1: r1.stats.overall, r2: r2.stats.overall });

    const c1 = cands.find((c) => c.shift === 1)!;
    const res = await preview(r2.id, c1.applicantId);
    const qs = res.changes.map((c: any) => c.question);
    const sum = res.changes.reduce((s: number, c: any) => s + c.delta, 0);
    ctx.check('shift-1 candidate sees exactly Q1, Q2, Q3, Q10 as changed', JSON.stringify(qs) === '[1,2,3,10]', res.changes);
    ctx.check('the per-question changes add up to the change in raw marks', res.previous && Math.abs(res.raw - res.previous.raw - sum) < 1e-9, { raw: res.raw, previous: res.previous, sum });
    const c2 = cands.find((c) => c.shift === 2)!;
    const res2 = await preview(r2.id, c2.applicantId);
    ctx.check('shift-2 candidate: raw unchanged, no question changes, normalised recomputed', res2.changes.length === 0 && res2.raw === res2.previous.raw, res2);

    const tr = (await http('GET', `${urls.scoring}/admin/results/trace/${c1.applicantId}`, undefined, t())).body;
    ctx.check('invariant 5: the mark traces to sheet image, key version and normalisation revision',
      !!tr.sheet?.objectKey && !!tr.sheet?.sha256 && tr.key?.kind === 'FINAL' && tr.normalisation?.revision === r2.id, tr);
  },
};

export const s11: Scenario = {
  id: 11,
  title: 'A scoring worker crashes halfway through re-scoring',
  async run(ctx) {
    await ensureExam(ctx);
    await waitReady();
    const n = (await status()).scored;
    await redis.set('fault:scoring:crash-after', Math.max(20, Math.floor(n / 6)));
    const latest = (await status()).keys;
    const rescore = await Promise.all([1, 2, 3].map((sh) => publishKey(sh, latest[sh].kind, entriesOf(sh).map((e, q) => (sh === 1 && q === 9 ? { ...e, dropped: true } : e)), 're-issue (rescoring drill)')));
    const queued = rescore.reduce((s, r) => s + r.body.rescoring, 0);
    ctx.check(`${queued} sheets queued for re-scoring`, queued > 0);
    const ready = await waitReady();
    ctx.check('the fault fired: a scoring worker was killed mid-chunk', Number(await redis.get('fault:scoring:crash-after')) <= 0);
    ctx.check('re-scoring finished: every sheet scored exactly once against the new key', ready.stale === 0 && ready.unscored === 0 && ready.scored === n, { ready, before: n });
  },
};

export const s12: Scenario = {
  id: 12,
  title: 'Results go live at the announced minute for everyone; lookups keep working with scoring stopped',
  async run(ctx) {
    const cands = await ensureExam(ctx);
    let rev = (await http('GET', `${urls.scoring}/admin/results/revisions`, undefined, t())).body.find((r: any) => r.final);
    if (!rev) { await waitReady(); rev = await computeRevision('final result'); }
    await preview(rev.id, cands[0].applicantId);
    const nowAt = new Date((await http('GET', `${urls.results}/admin/clock`)).body.now);
    const at = new Date(Math.ceil((nowAt.getTime() + 10 * 60_000) / 60_000) * 60_000); // next whole minute, 10+ min ahead
    const pub = await http('POST', `${urls.scoring}/admin/results/publish`, { revision: rev.id, at: at.toISOString(), reason: 'results announced' }, t());
    ctx.check(`revision ${rev.id} scheduled for ${at.toISOString()}`, pub.status === 202, pub);

    const sample = cands.slice(0, 50).map((c) => signToken({ sub: c.applicantId, role: 'candidate' }));
    const live = async () => (await Promise.all(sample.map((tok) => http('GET', `${urls.results}/results/me`, undefined, tok))));
    await new Promise((r) => setTimeout(r, 1500));
    const early = await live();
    ctx.check('before the announced minute: nobody sees this revision', early.every((r) => r.status === 425 || r.body?.current?.revision !== rev.id), early.map((r) => r.status).slice(0, 5));

    const stopped = dockerService('stop', 'scoring') + dockerService('stop', 'scoring-worker');
    ctx.check(`scoring services stopped (${stopped} containers)`, stopped > 0);
    try {
      await ctx.advanceClock(at.getTime() - nowAt.getTime() + 1000);
      const burst = (await Promise.all(Array.from({ length: 10 }, live))).flat();
      ctx.check(`at the minute: all ${burst.length} lookups see revision ${rev.id}, with scoring down`,
        burst.every((r) => r.status === 200 && r.body.current.revision === rev.id), burst.filter((r) => r.status !== 200).slice(0, 3).map((r) => r.body));
    } finally {
      dockerService('start', 'scoring');
      dockerService('start', 'scoring-worker');
    }
  },
};
