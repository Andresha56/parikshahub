import { Scenario, adminToken, http, urls, waitFor } from './ctx';
import { ensureExam, waitReady } from './s10-scoring';
import { DATA_SEED } from './s02-allocation';

const UNREADABLE = Number(process.env.S8_UNREADABLE ?? 300); // the brief's 3,000: S8_UNREADABLE=3000
const READABLE = 200;
const SHEETS = Number(process.env.S10_SHEETS ?? 3000);
const t = () => adminToken();
const status = async () => (await http('GET', `${urls.scoring}/admin/scoring/status`, undefined, t())).body;

export const s08: Scenario = {
  id: 8,
  title: `${UNREADABLE} sheets with unreadable marks go to a review queue; results wait for them, nothing else does`,
  async run(ctx) {
    await ensureExam(ctx);
    await waitReady();
    const s0 = await status();
    // Late batches: candidates beyond the main exam set, most of them with an unreadable mark.
    const all = (await http('GET', `${urls.scoring}/admin/scoring/candidates?limit=${SHEETS + UNREADABLE + READABLE}`, undefined, t())).body as { appNo: number; shift: number }[];
    const late = all.slice(SHEETS);
    ctx.check(`${late.length} more candidates available for the late batches`, late.length === UNREADABLE + READABLE, { have: all.length });
    for (const shift of [1, 2, 3]) {
      const mine = late.filter((c) => c.shift === shift);
      const unreadable = mine.filter((c) => late.indexOf(c) < UNREADABLE).length; // hub marks the first N of the batch
      const ordered = [...mine.filter((c) => late.indexOf(c) < UNREADABLE), ...mine.filter((c) => late.indexOf(c) >= UNREADABLE)];
      if (ordered.length) await http('POST', `${urls.hub}/admin/upload`, { batchId: `late-${DATA_SEED}-${shift}-${UNREADABLE}`, hubId: `hub-${shift}`, seed: DATA_SEED, shift, appNos: ordered.map((c) => c.appNo), unreadable });
    }
    const s1 = await waitFor('late sheets scored or flagged', async () => {
      const s = await status();
      return s.scored - s0.scored >= READABLE && s.flagged - s0.flagged >= UNREADABLE ? s : undefined;
    }, 300_000);
    ctx.check(`the ${READABLE} readable late sheets were scored while ${UNREADABLE} wait for a person (nothing blocked)`, s1.scored - s0.scored === READABLE && s1.flagged - s0.flagged === UNREADABLE, { s0, s1 });
    ctx.check('results are not ready, and say why', !s1.ready && s1.reasons.some((r: string) => r.includes(`${UNREADABLE} sheets waiting for a person`)), s1.reasons);
    const c = await http('POST', `${urls.scoring}/admin/results/compute`, { reason: 'too early' }, t());
    ctx.check('computing results is refused while reviews are open (invariant 6)', c.status === 409, c.body);

    const queue = (await http('GET', `${urls.scoring}/admin/scoring/reviews`, undefined, t())).body as { sheetId: string; answers: string }[];
    ctx.check(`review queue lists all ${UNREADABLE} sheets`, queue.length === UNREADABLE, { length: queue.length });
    // A person looks at each image and enters the mark (here: the unreadable bubble was left blank).
    for (const r of queue) await http('POST', `${urls.scoring}/admin/scoring/reviews/${r.sheetId}`, { answers: r.answers.replace(/\?/g, '-') }, t());
    const s2 = await waitReady();
    ctx.check('after review every sheet is scored and results are ready', s2.ready && s2.open_reviews === 0, s2);
  },
};
