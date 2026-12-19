// Property test: many random inputs (random centres, random applicants, random accessibility needs),
// each checked for invariants 2 and 3 plus accessibility. Not hand-picked cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate, Cand, Centre, relocate, resultHash } from '../src/services/allocation/allocate';
import { rng } from '../src/scenarios/ctx';

function randomCase(seed: number) {
  const r = rng(seed);
  const nd = 1 + Math.floor(r() * 6);
  const centres: Centre[] = Array.from({ length: 1 + Math.floor(r() * 12) }, (_, i) => {
    const capacity = 1 + Math.floor(r() * 15);
    return { id: i + 1, district: 1 + Math.floor(r() * nd), capacity, groundFloor: Math.floor(r() * (capacity + 1)) };
  });
  const cands: Cand[] = Array.from({ length: Math.floor(r() * 250) }, (_, i) => {
    const prefs = [...new Set([1, 2, 3].map(() => 1 + Math.floor(r() * nd)))];
    const a = r();
    return { id: `c${i}`, appNo: i, appliedAt: `2026-09-0${1 + Math.floor(r() * 3)}`, prefs, gf: a < 0.15, scribe: a < 0.05 };
  });
  return { centres, cands };
}

test('allocation invariants hold for 500 random inputs', () => {
  for (let seed = 1; seed <= 500; seed++) {
    const { centres, cands } = randomCase(seed);
    const { seats, unallocated } = allocate(cands, centres);
    const cap = new Map(centres.map((c) => [c.id, c]));

    // Invariant 3: each candidate holds exactly one seat, or is explicitly unallocated.
    const holders = seats.map((s) => s.applicantId);
    assert.equal(new Set(holders).size, holders.length, `seed ${seed}: someone holds two seats`);
    assert.equal(holders.length + unallocated.length, cands.length, `seed ${seed}: a candidate was lost`);

    // Invariant 2: no centre-shift over capacity, and no physical seat given out twice.
    const used = new Map<string, Set<number>>();
    for (const s of seats) {
      const k = `${s.centreId}/${s.shift}`;
      const set = used.get(k) ?? new Set<number>();
      for (const n of [s.seatNo, ...(s.scribeSeatNo ? [s.scribeSeatNo] : [])]) {
        assert.ok(n >= 1 && n <= cap.get(s.centreId)!.capacity, `seed ${seed}: seat ${n} beyond capacity at ${k}`);
        assert.ok(!set.has(n), `seed ${seed}: seat ${n} at ${k} given twice`);
        set.add(n);
      }
      used.set(k, set);
    }

    // Accessibility: anyone seated who needs ground floor (or a scribe) is on a ground-floor seat,
    // and a scribe's extra seat is ground floor too.
    const byId = new Map(cands.map((c) => [c.id, c]));
    for (const s of seats) {
      const c = byId.get(s.applicantId)!;
      const gf = cap.get(s.centreId)!.groundFloor;
      if (c.gf || c.scribe) assert.ok(s.seatNo <= gf, `seed ${seed}: ${c.id} needs ground floor`);
      if (c.scribe) assert.ok(s.scribeSeatNo !== null && s.scribeSeatNo <= gf, `seed ${seed}: ${c.id} needs a scribe seat`);
    }

    // Nobody is left out while a seat they could take is still free.
    if (unallocated.length) {
      const free = centres.reduce((n, c) => n + 3 * c.capacity, 0) - [...used.values()].reduce((n, s) => n + s.size, 0);
      const needsOnlyAnySeat = unallocated.some((id) => !byId.get(id)!.gf && !byId.get(id)!.scribe);
      if (needsOnlyAnySeat) assert.equal(free, 0, `seed ${seed}: unallocated while ${free} seats are free`);
    }

    // Accessibility needs are met first: anyone needing ground floor who is left without a seat could not
    // have fitted anywhere, even counting ground-floor seats that went to people who did not need them.
    const unmet = unallocated.map((id) => byId.get(id)!).filter((c) => c.gf || c.scribe);
    if (unmet.length) {
      const minNeed = Math.min(...unmet.map((c) => (c.scribe ? 2 : 1)));
      for (const c of centres) for (const shift of [1, 2, 3]) {
        const mine = seats.filter((x) => x.centreId === c.id && x.shift === shift);
        const taken = new Set(mine.flatMap((x) => [x.seatNo, ...(x.scribeSeatNo ? [x.scribeSeatNo] : [])]));
        const freeGf = Array.from({ length: c.groundFloor }, (_, i) => i + 1).filter((n) => !taken.has(n)).length;
        const misused = mine.filter((x) => x.seatNo <= c.groundFloor && !byId.get(x.applicantId)!.gf && !byId.get(x.applicantId)!.scribe).length;
        assert.ok(freeGf + misused < minNeed,
          `seed ${seed}: ${unmet[0].id} unseated though ${c.id}/${shift} has ${freeGf} free + ${misused} misused ground-floor seats`);
      }
    }

    // Determinism: same data in a different order gives the identical result.
    const again = allocate([...cands].reverse(), [...centres].reverse());
    assert.equal(resultHash(again.seats, again.unallocated), resultHash(seats, unallocated), `seed ${seed}: not deterministic`);
  }
});

test('relocation after a centre cancels: only its candidates move, capacity and accessibility hold', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const { centres, cands } = randomCase(seed);
    if (centres.length < 2) continue;
    const { seats } = allocate(cands, centres);
    const gone = centres[0].id;
    const keep = seats.filter((s) => s.centreId !== gone);
    const byId = new Map(cands.map((c) => [c.id, c]));
    const displaced = seats.filter((s) => s.centreId === gone).map((s) => ({ ...byId.get(s.applicantId)!, shift: s.shift }));
    const { moves, unplaced } = relocate(displaced, centres.slice(1), keep);
    assert.equal(moves.length + unplaced.length, displaced.length, `seed ${seed}: someone lost`);
    const all = [...keep, ...moves];
    const taken = new Set<string>();
    for (const s of all) {
      const c = centres.find((x) => x.id === s.centreId)!;
      assert.notEqual(s.centreId, gone, `seed ${seed}: seat at the cancelled centre`);
      for (const n of [s.seatNo, ...(s.scribeSeatNo ? [s.scribeSeatNo] : [])]) {
        assert.ok(n >= 1 && n <= c.capacity, `seed ${seed}: beyond capacity`);
        assert.ok(!taken.has(`${s.centreId}/${s.shift}/${n}`), `seed ${seed}: seat given twice`);
        taken.add(`${s.centreId}/${s.shift}/${n}`);
      }
      const cand = byId.get(s.applicantId)!;
      if (cand.gf || cand.scribe) assert.ok(s.seatNo <= c.groundFloor, `seed ${seed}: ground floor not met after move`);
    }
  }
});
