// Load test of result lookups: npm run loadtest -- [baseUrl] [secondsPerStep]
// Steps up concurrency and reports throughput and latency per step, so you can see where it bends.
// Uses candidate tokens for the first 1,000 candidates with results (read from scoring's admin API).
import { signToken } from '../src/lib/auth';

const results = process.argv[2] ?? process.env.RESULTS_URL ?? 'http://127.0.0.1:4007';
const scoring = process.env.SCORING_URL ?? 'http://127.0.0.1:4006';
const seconds = Number(process.argv[3] ?? 10);
const admin = signToken({ sub: 'loadtest', role: 'admin' });

async function main() {
  const cands = await (await fetch(`${scoring}/admin/scoring/candidates?limit=1000`, { headers: { authorization: `Bearer ${admin}` } })).json() as { applicantId: string }[];
  const tokens = cands.map((c) => signToken({ sub: c.applicantId, role: 'candidate' }));
  console.log(`result lookups against ${results}, ${tokens.length} candidates, ${seconds}s per step\n`);
  console.log('concurrency  req/s    p50 ms  p95 ms  p99 ms  errors');
  for (const conc of [10, 25, 50, 100, 200, 400]) {
    const lat: number[] = [];
    let errors = 0;
    const end = Date.now() + seconds * 1000;
    await Promise.all(Array.from({ length: conc }, async (_, w) => {
      let i = w;
      while (Date.now() < end) {
        const t0 = performance.now();
        try {
          const r = await fetch(`${results}/results/me`, { headers: { authorization: `Bearer ${tokens[i++ % tokens.length]}` } });
          await r.arrayBuffer();
          if (r.status !== 200) errors++;
        } catch { errors++; }
        lat.push(performance.now() - t0);
      }
    }));
    lat.sort((a, b) => a - b);
    const p = (q: number) => lat[Math.min(lat.length - 1, Math.floor(lat.length * q))].toFixed(1);
    console.log(`${String(conc).padStart(11)}  ${String(Math.round(lat.length / seconds)).padStart(6)}  ${p(0.5).padStart(7)} ${p(0.95).padStart(7)} ${p(0.99).padStart(7)}  ${errors}`);
  }
}
main();
