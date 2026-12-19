import { createHash } from 'node:crypto';

export type Cand = { id: string; appNo: number; appliedAt: string; prefs: number[]; gf: boolean; scribe: boolean };
export type Centre = { id: number; district: number; capacity: number; groundFloor: number };
export type Seat = { applicantId: string; centreId: number; shift: number; seatNo: number; scribeSeatNo: number | null; groundFloor: boolean };
export const SHIFTS = [1, 2, 3] as const;

type Slot = { centre: Centre; shift: number; gfNext: number; otherNext: number };
const gfLeft = (s: Slot) => s.centre.groundFloor - s.gfNext + 1;
const otherLeft = (s: Slot) => s.centre.capacity - s.otherNext + 1;

// Accessibility first, then by application time, then by application number (a total order).
const byPriority = (a: Cand, b: Cand) =>
  Number(b.gf || b.scribe) - Number(a.gf || a.scribe) || (a.appliedAt < b.appliedAt ? -1 : a.appliedAt > b.appliedAt ? 1 : 0) || a.appNo - b.appNo;

/**
 * Allocation is a pure function of (candidates, centres): no clock, no randomness, no iteration over
 * unordered collections, so running it again on the same data gives exactly the same seats.
 *
 * - Seats 1..groundFloor of every centre-shift are ground-floor seats. Candidates needing ground floor
 *   (or a scribe) are placed first, so they cannot be crowded out. A scribe takes the next seat too.
 * - Everyone then goes in order of application time, to their 1st, 2nd, 3rd preferred district, and if
 *   all three are full, to the nearest district with room (district number distance, a stand-in for
 *   geography we were not given). Within a district: the centre-shift with the most free seats
 *   (ties: lower centre id, then earlier shift), which spreads candidates rather than packing one centre.
 * - Nobody fits anywhere => unallocated, reported explicitly. A seat count can never exceed capacity:
 *   seat numbers only ever come from the two counters below, each bounded by its block.
 */
export function allocate(cands: Cand[], centres: Centre[]) {
  const byDistrict = new Map<number, Slot[]>();
  for (const c of [...centres].sort((a, b) => a.id - b.id)) {
    for (const shift of SHIFTS) {
      const list = byDistrict.get(c.district) ?? [];
      list.push({ centre: c, shift, gfNext: 1, otherNext: c.groundFloor + 1 });
      byDistrict.set(c.district, list);
    }
  }
  const districts = [...byDistrict.keys()].sort((a, b) => a - b);
  const routeCache = new Map<string, number[]>();
  const route = (prefs: number[]) => {
    const k = prefs.join(',');
    let r = routeCache.get(k);
    if (!r) {
      const dist = (d: number) => Math.min(...prefs.map((p) => Math.abs(p - d)));
      r = [...prefs, ...districts.filter((d) => !prefs.includes(d)).sort((a, b) => dist(a) - dist(b) || a - b)];
      routeCache.set(k, r);
    }
    return r;
  };

  const seats: Seat[] = [];
  const unallocated: string[] = [];
  for (const c of [...cands].sort(byPriority)) {
    const needGf = c.scribe ? 2 : c.gf ? 1 : 0;
    let placed = false;
    for (const d of route(c.prefs)) {
      let best: Slot | undefined;
      let bestFree = 0;
      for (const s of byDistrict.get(d) ?? []) {
        const free = needGf ? gfLeft(s) : gfLeft(s) + otherLeft(s);
        if (free >= Math.max(needGf, 1) && free > bestFree) { best = s; bestFree = free; }
      }
      if (!best) continue;
      let seatNo: number;
      let scribeSeatNo: number | null = null;
      let groundFloor = true;
      if (needGf) {
        seatNo = best.gfNext;
        if (c.scribe) scribeSeatNo = seatNo + 1;
        best.gfNext += needGf;
      } else if (otherLeft(best) > 0) {
        seatNo = best.otherNext++;
        groundFloor = false;
      } else {
        seatNo = best.gfNext++; // leftover ground-floor seat: all who needed one were placed already
      }
      seats.push({ applicantId: c.id, centreId: best.centre.id, shift: best.shift, seatNo, scribeSeatNo, groundFloor });
      placed = true;
      break;
    }
    if (!placed) unallocated.push(c.id);
  }
  return { seats, unallocated };
}

/**
 * Move the candidates of a cancelled centre into free seats elsewhere, touching nobody else.
 * Same priority order and district route as allocate(); within a district, the candidate's own shift
 * first (same paper and time), then the centre-shift with most free seats. Seat numbers are the lowest
 * free ones of the right kind, so the result is deterministic.
 */
export function relocate(displaced: (Cand & { shift: number })[], centres: Centre[], occupied: Seat[]) {
  const used = new Map<string, Set<number>>();
  for (const s of occupied) {
    const k = `${s.centreId}/${s.shift}`;
    const set = used.get(k) ?? new Set<number>();
    set.add(s.seatNo);
    if (s.scribeSeatNo) set.add(s.scribeSeatNo);
    used.set(k, set);
  }
  const byDistrict = new Map<number, Centre[]>();
  for (const c of [...centres].sort((a, b) => a.id - b.id)) byDistrict.set(c.district, [...(byDistrict.get(c.district) ?? []), c]);
  const districts = [...byDistrict.keys()].sort((a, b) => a - b);
  const freeSeats = (c: Centre, shift: number, from: number, to: number) => {
    const set = used.get(`${c.id}/${shift}`) ?? new Set<number>();
    const out: number[] = [];
    for (let n = from; n <= to; n++) if (!set.has(n)) out.push(n);
    return out;
  };

  const moves: Seat[] = [];
  const unplaced: string[] = [];
  for (const c of [...displaced].sort(byPriority)) {
    const need = c.scribe ? 2 : c.gf ? 1 : 0;
    const dist = (d: number) => Math.min(...c.prefs.map((p) => Math.abs(p - d)));
    const route = [...c.prefs, ...districts.filter((d) => !c.prefs.includes(d)).sort((a, b) => dist(a) - dist(b) || a - b)];
    let seat: Seat | undefined;
    for (const d of route) {
      const options = (byDistrict.get(d) ?? []).flatMap((ctr) => SHIFTS.map((shift) => {
        const gf = freeSeats(ctr, shift, 1, ctr.groundFloor);
        const other = freeSeats(ctr, shift, ctr.groundFloor + 1, ctr.capacity);
        return { ctr, shift, gf, other, free: gf.length + other.length };
      })).filter((o) => (need ? o.gf.length >= need : o.free > 0))
        .sort((a, b) => Number(a.shift !== c.shift) - Number(b.shift !== c.shift) || b.free - a.free || a.ctr.id - b.ctr.id || a.shift - b.shift);
      const o = options[0];
      if (!o) continue;
      if (need) seat = { applicantId: c.id, centreId: o.ctr.id, shift: o.shift, seatNo: o.gf[0], scribeSeatNo: c.scribe ? o.gf[1] : null, groundFloor: true };
      else if (o.other.length) seat = { applicantId: c.id, centreId: o.ctr.id, shift: o.shift, seatNo: o.other[0], scribeSeatNo: null, groundFloor: false };
      else seat = { applicantId: c.id, centreId: o.ctr.id, shift: o.shift, seatNo: o.gf[0], scribeSeatNo: null, groundFloor: true };
      break;
    }
    if (!seat) { unplaced.push(c.id); continue; }
    const k = `${seat.centreId}/${seat.shift}`;
    const set = used.get(k) ?? new Set<number>();
    set.add(seat.seatNo);
    if (seat.scribeSeatNo) set.add(seat.scribeSeatNo);
    used.set(k, set);
    moves.push(seat);
  }
  return { moves, unplaced };
}

export const hashOf = (rows: unknown[]) => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
export const inputHash = (cands: Cand[], centres: Centre[]) =>
  hashOf([[...cands].sort((a, b) => (a.id < b.id ? -1 : 1)), [...centres].sort((a, b) => a.id - b.id)]);
export const resultHash = (seats: Seat[], unallocated: string[]) =>
  hashOf([[...seats].sort((a, b) => (a.applicantId < b.applicantId ? -1 : 1)), [...unallocated].sort()]);

// Demo centres: 450 centres over 30 districts, 200..1200 seats, ~10% ground floor. `scale` shrinks
// capacities for scaled-down runs while keeping the shape (scale 1 = the real board).
export function demoCentres(seed: number, scale = 1): (Centre & { name: string })[] {
  return Array.from({ length: 450 }, (_, i) => {
    const h = createHash('sha256').update(`centre:${seed}:${i}`).digest();
    const capacity = Math.max(4, Math.round((200 + (h.readUInt32BE(0) % 1001)) * scale));
    return { id: i + 1, name: `Centre ${i + 1}`, district: (i % 30) + 1, capacity, groundFloor: Math.max(2, Math.ceil(capacity * 0.1)) };
  });
}
