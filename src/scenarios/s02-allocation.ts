import { Scenario, adminToken, http, urls, waitFor } from './ctx';

// Scale: S2_COUNT applicants (default 30,000 for the test suite; 900000 for the full board).
// Centre capacities are scaled so seats/applicants keeps the real ratio (450 centres, ~9.45 lakh seats).
export const COUNT = Number(process.env.S2_COUNT ?? 30_000);
export const DATA_SEED = 2026; // demo data is fixed so repeated runs see the same applicants

export const s02: Scenario = {
  id: 2,
  title: `Allocation for ${COUNT.toLocaleString('en-IN')} applicants: no centre overfilled, accessibility met, rerun identical`,
  async run(ctx) {
    const t = adminToken();
    const before = (await http('GET', `${urls.allocation}/admin/allocation/stats`, undefined, t)).body;
    const bulk = await http('POST', `${urls.applicant}/admin/applicants/bulk`, { count: COUNT, seed: DATA_SEED }, t);
    ctx.check('demo applicants registered', bulk.status === 200, bulk);
    const stats = await waitFor('allocation has received every registration', async () => {
      const s = (await http('GET', `${urls.allocation}/admin/allocation/stats`, undefined, t)).body;
      return s.eligible >= before.eligible + bulk.body.inserted && s.eligible >= COUNT ? s : undefined;
    }, 600_000);
    const cs = await http('POST', `${urls.allocation}/admin/centres/seed`, { seed: DATA_SEED, scale: stats.eligible / 900_000 }, t);
    ctx.check('centres seeded with enough seats', cs.body.seatsTotal >= stats.eligible, { centres: cs.body, eligible: stats.eligible });

    const runTo = async (activate: boolean) => {
      const { runId } = (await http('POST', `${urls.allocation}/admin/allocation/runs`, { activate }, t)).body;
      return waitFor(`run ${runId}`, async () => {
        const r = (await http('GET', `${urls.allocation}/admin/allocation/runs/${runId}`, undefined, t)).body;
        return r.status === 'DONE' ? r : undefined;
      }, 900_000);
    };
    const first = await runTo(true);
    const second = await runTo(false);
    ctx.check('both runs saw the same input', first.inputHash === second.inputHash, { first: first.inputHash, second: second.inputHash });
    ctx.check('running again gives exactly the same result', first.resultHash === second.resultHash, { first: first.resultHash, second: second.resultHash });
    ctx.check('every eligible applicant is seated (none unallocated)', first.unallocated === 0, first);

    for (const r of [first, second]) {
      const inv = (await http('GET', `${urls.allocation}/admin/allocation/invariants?runId=${r.id}`, undefined, t)).body;
      ctx.check(`run ${r.id.slice(0, 8)}: no centre over capacity, accessibility met, everyone accounted for`, inv.ok === true, inv);
    }
    ctx.check(`timing: ${first.candidates} candidates allocated and stored in ${first.durationMs} ms`, true);
  },
};
