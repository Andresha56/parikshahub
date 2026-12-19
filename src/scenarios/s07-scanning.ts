import { Scenario, adminToken, http, urls, waitFor } from './ctx';
import { signToken } from '../lib/auth';
import { queue } from '../lib/queue';

const summary = async () => (await http('GET', `${urls.scanning}/admin/scan/summary`, undefined, adminToken())).body;
const total = (s: any) => Object.values(s.byStatus as Record<string, number>).reduce((a, b) => a + b, 0);
// Fresh sheet numbers on every run, so a repeated run tests new sheets rather than old ones.
const freshAppNos = (n: number) => { const base = 10_000_000 + (Date.now() % 1_000_000) * 1000; return Array.from({ length: n }, (_, i) => base + i); };

export const s07: Scenario = {
  id: 7,
  title: "A hub's upload breaks halfway and resumes; another hub uploads the same batch twice",
  async run(ctx) {
    const before = await summary();
    const tag = `${ctx.seed}-${Date.now()}`;

    const a = (await http('POST', `${urls.hub}/admin/upload`, { batchId: `A-${tag}`, hubId: 'hub-07', seed: ctx.seed, shift: 1, appNos: freshAppNos(500), breakAfter: 200 })).body;
    ctx.check('hub A: upload breaks after 200 of 500 sheets', a.stoppedEarly === true && a.sent === 200, a);
    const st = (await http('GET', `${urls.scanning}/scan/batches/A-${tag}`, undefined, adminToken())).body;
    ctx.check('platform reports exactly the 300 missing sheets', st.received === 200 && st.missing.length === 300, { received: st.received, missing: st.missing?.length });
    const r = (await http('POST', `${urls.hub}/admin/resume`, { batchId: `A-${tag}` })).body;
    ctx.check('hub A resumes and sends only the 300 missing', r.sent === 300 && !r.stoppedEarly, r);

    const bNos = freshAppNos(300).map((n) => n + 500);
    const b1 = (await http('POST', `${urls.hub}/admin/upload`, { batchId: `B-${tag}`, hubId: 'hub-12', seed: ctx.seed, shift: 2, appNos: bNos })).body;
    const b2 = (await http('POST', `${urls.hub}/admin/upload`, { batchId: `B-${tag}`, hubId: 'hub-12', seed: ctx.seed, shift: 2, appNos: bNos })).body;
    ctx.check('hub B: first upload sends 300 sheets, the duplicate upload sends none', b1.sent === 300 && b2.sent === 0, { b1, b2 });

    // Re-sending one sheet directly, and sending a truncated one, are both handled.
    const scanner = signToken({ sub: 'runner', role: 'scanner' });
    const trunc = await fetch(`${urls.scanning}/scan/batches/B-${tag}/sheets/S2-${bNos[0]}`, {
      method: 'PUT', headers: { authorization: `Bearer ${scanner}`, 'content-type': 'application/octet-stream' }, body: 'PKSHEET1\n{"sheetId":',
    });
    ctx.check('a truncated sheet upload is rejected (hash mismatch), not stored', trunc.status === 422, trunc.status);

    const after = await waitFor('all 800 sheets read', async () => {
      const s = await summary();
      return (s.byStatus.READ ?? 0) - (before.byStatus.READ ?? 0) >= 800 ? s : undefined;
    }, 120_000);
    ctx.check('invariant 4: exactly 800 sheets stored — none lost, none twice', total(after) - total(before) === 800, { before: before.byStatus, after: after.byStatus });
  },
};

export const s16: Scenario = {
  id: 16,
  title: 'A corrupt sheet image enters the queue: it blocks nothing and someone is told',
  async run(ctx) {
    const before = await summary();
    const failedBefore = (await queue('scan.read').getJobCounts('failed')).failed;
    const tag = `${ctx.seed}-${Date.now()}`;
    const nos = freshAppNos(200).map((n) => n + 900);
    await http('POST', `${urls.hub}/admin/upload`, { batchId: `C-${tag}`, hubId: 'hub-16', seed: ctx.seed, shift: 3, appNos: nos, corrupt: 1 });

    const after = await waitFor('the 199 good sheets behind the corrupt one are read', async () => {
      const s = await summary();
      return (s.byStatus.READ ?? 0) - (before.byStatus.READ ?? 0) >= 199 && (s.byStatus.CORRUPT ?? 0) > (before.byStatus.CORRUPT ?? 0) ? s : undefined;
    }, 120_000);
    ctx.check('the corrupt sheet is marked CORRUPT and listed for a person', after.corrupt.some((c: any) => c.sheetId === `S3-${nos[0]}`), after.corrupt.slice(0, 3));
    ctx.check('all 199 good sheets were read anyway', (after.byStatus.READ ?? 0) - (before.byStatus.READ ?? 0) === 199, after.byStatus);
    const failed = (await queue('scan.read').getJobCounts('failed')).failed;
    ctx.check('the corrupt job went straight to the dead-letter set (no retries)', failed === failedBefore + 1, { failedBefore, failed });
  },
};
