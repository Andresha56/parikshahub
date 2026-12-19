import { Scenario, adminToken, http, rng, urls, waitFor } from './ctx';
import { signToken } from '../lib/auth';

// Invariant 4 under random action sequences: for each seed, a random mix of uploads, broken uploads,
// resumes, duplicate batch uploads and truncated single-sheet uploads, across several hubs. Afterwards
// every sheet in every manifest must be stored exactly once: nothing lost, nothing twice.
const SEQUENCES = Number(process.env.P4_SEQUENCES ?? 8);

export const p04: Scenario = {
  id: 104,
  title: `Invariant 4 under ${SEQUENCES} random sequences of uploads, breaks, resumes and duplicates`,
  async run(ctx) {
    const summary = async () => (await http('GET', `${urls.scanning}/admin/scan/summary`, undefined, adminToken())).body;
    const total = (s: any) => Object.values(s.byStatus as Record<string, number>).reduce((a, b) => a + b, 0);
    const scanner = signToken({ sub: 'runner', role: 'scanner' });
    const before = await summary();
    let expected = 0;
    const base = 20_000_000 + (Date.now() % 1_000_000) * 100;

    for (let seq = 0; seq < SEQUENCES; seq++) {
      const r = rng(ctx.seed * 1000 + seq);
      const batches = Array.from({ length: 2 + Math.floor(r() * 3) }, (_, b) => {
        const size = 5 + Math.floor(r() * 40);
        const start = base + seq * 10_000 + b * 100;
        return { batchId: `P${ctx.seed}-${seq}-${b}-${start}`, shift: 1 + Math.floor(r() * 3), appNos: Array.from({ length: size }, (_, i) => start + i) };
      });
      expected += batches.reduce((n, b) => n + b.appNos.length, 0);
      const pending = new Set(batches.map((b) => b.batchId));
      for (let step = 0; step < 30 && pending.size; step++) {
        const b = batches[Math.floor(r() * batches.length)];
        const action = r();
        if (action < 0.4) await http('POST', `${urls.hub}/admin/upload`, { ...b, seed: ctx.seed, breakAfter: Math.floor(r() * b.appNos.length) });
        else if (action < 0.7) await http('POST', `${urls.hub}/admin/resume`, { batchId: b.batchId });
        else if (action < 0.85) await http('POST', `${urls.hub}/admin/upload`, { ...b, seed: ctx.seed }); // whole batch again
        else {
          const sheetId = `S${b.shift}-${b.appNos[Math.floor(r() * b.appNos.length)]}`;
          await fetch(`${urls.scanning}/scan/batches/${b.batchId}/sheets/${sheetId}`, {
            method: 'PUT', headers: { authorization: `Bearer ${scanner}`, 'content-type': 'application/octet-stream' }, body: 'PKSHEET1\n{"trunc',
          });
        }
        const st = (await http('GET', `${urls.scanning}/scan/batches/${b.batchId}`, undefined, adminToken())).body;
        if (st.known && st.missing.length === 0) pending.delete(b.batchId);
      }
      for (const b of batches) { // finish the sequence: the hub eventually gets everything through
        await http('POST', `${urls.hub}/admin/upload`, { ...b, seed: ctx.seed });
        const st = (await http('GET', `${urls.scanning}/scan/batches/${b.batchId}`, undefined, adminToken())).body;
        ctx.check(`seq ${seq} batch ${b.batchId.split('-')[2]}: all ${b.appNos.length} received, none missing`, st.received === b.appNos.length && st.missing.length === 0, st);
      }
    }
    const after = await waitFor('all random-sequence sheets read', async () => {
      const s = await summary();
      return (s.byStatus.READ ?? 0) - (before.byStatus.READ ?? 0) >= expected ? s : undefined;
    }, 120_000);
    ctx.check(`invariant 4: exactly ${expected} sheets stored and read once each`, total(after) - total(before) === expected && (after.byStatus.READ ?? 0) - (before.byStatus.READ ?? 0) === expected, { expected, before: before.byStatus, after: after.byStatus });
  },
};
