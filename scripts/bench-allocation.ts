// Benchmark the allocation algorithm at the board's real scale: npm run bench:allocation
import { allocate, demoCentres, resultHash } from '../src/services/allocation/allocate';
import { demoApplicant } from '../src/services/applicant/demo';

const N = Number(process.argv[2] ?? 900_000);
let t = Date.now();
const cands = Array.from({ length: N }, (_, i) => {
  const a = demoApplicant(2026, i);
  return { id: a.id, appNo: i + 1, appliedAt: a.appliedAt.toISOString(), prefs: a.districtPrefs, gf: a.needsGroundFloor, scribe: a.needsScribe };
});
const centres = demoCentres(2026, 1);
console.log(`generated ${N} applicants, ${centres.length} centres, ${centres.reduce((s, c) => s + c.capacity, 0) * 3} seats in ${Date.now() - t} ms`);
t = Date.now();
const a = allocate(cands, centres);
const ms1 = Date.now() - t;
t = Date.now();
const b = allocate([...cands].reverse(), centres);
console.log(`allocate: ${a.seats.length} seated, ${a.unallocated.length} unallocated in ${ms1} ms; rerun ${Date.now() - t} ms; identical: ${resultHash(a.seats, a.unallocated) === resultHash(b.seats, b.unallocated)}`);
console.log(`heap used: ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB`);
