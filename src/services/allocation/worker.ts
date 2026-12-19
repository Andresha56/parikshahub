import { eq, and } from 'drizzle-orm';
import { openDb } from '../../lib/db';
import { emitMany, emit } from '../../lib/outbox';
import { now, startClock } from '../../lib/clock';
import { work } from '../../lib/queue';
import { log } from '../../lib/log';
import { candidates, centres, runs, seats, unallocated } from './schema';
import { allocate, Cand, inputHash, resultHash } from './allocate';

const ALLOCATION_QUEUE = 'allocation.run';

// Allocation worker. Each run computes in memory and writes everything (seats, unallocated list,
// run summary and, if activating, one seat_assigned event per candidate) in ONE transaction.
// If the worker dies halfway, the transaction rolls back and BullMQ hands the job to another worker.
async function main() {
  await startClock();
  const { db } = await openDb('allocation');

  work<{ runId: string }>(ALLOCATION_QUEUE, async (job) => {
    const runId = job.data.runId;
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    if (!run || run.status === 'DONE') return;
    const t0 = Date.now();
    await db.update(runs).set({ status: 'RUNNING' }).where(eq(runs.id, runId));

    const cs: Cand[] = (await db.select().from(candidates)
      .where(and(eq(candidates.registered, true), eq(candidates.feeCleared, true))))
      .map((c) => ({ id: c.applicantId, appNo: c.appNo!, appliedAt: c.appliedAt!, prefs: c.prefs!, gf: c.gf, scribe: c.scribe }));
    const ctr = await db.select().from(centres).where(eq(centres.status, 'ACTIVE'));
    const result = allocate(cs, ctr);
    const centreById = new Map(ctr.map((c) => [c.id, c]));
    log.info({ runId, candidates: cs.length, seated: result.seats.length, ms: Date.now() - t0 }, 'allocation computed');

    // Seat versions only ever grow (run time in ms), so consumers can drop older seat events.
    const seatVersion = now().getTime();
    await db.transaction(async (tx) => {
      await tx.delete(seats).where(eq(seats.runId, runId)); // a retried job starts clean
      await tx.delete(unallocated).where(eq(unallocated.runId, runId));
      for (let i = 0; i < result.seats.length; i += 5000) {
        await tx.insert(seats).values(result.seats.slice(i, i + 5000).map((s) => ({ runId, ...s, version: seatVersion })));
      }
      for (let i = 0; i < result.unallocated.length; i += 5000) {
        await tx.insert(unallocated).values(result.unallocated.slice(i, i + 5000).map((applicantId) => ({ runId, applicantId })));
      }
      if (run.activate) {
        await tx.update(runs).set({ active: false }).where(eq(runs.active, true));
        await tx.update(runs).set({ active: true }).where(eq(runs.id, runId));
        await emitMany(tx, 'allocation.seat_assigned', 1, result.seats.map((s) => {
          const c = centreById.get(s.centreId)!;
          return { applicantId: s.applicantId, runId, centreId: s.centreId, centreName: c.name, district: c.district,
            shift: s.shift, seatNo: s.seatNo, scribeSeatNo: s.scribeSeatNo, groundFloor: s.groundFloor, seatVersion };
        }));
        await emitMany(tx, 'allocation.unallocated', 1, result.unallocated.map((applicantId) => ({ applicantId, runId })));
      }
      await tx.update(runs).set({
        status: 'DONE', inputHash: inputHash(cs, ctr), resultHash: resultHash(result.seats, result.unallocated),
        candidates: cs.length, seated: result.seats.length, unallocated: result.unallocated.length,
        durationMs: Date.now() - t0, finishedAt: now(),
      }).where(eq(runs.id, runId));
      await emit(tx, 'allocation.run_completed', 1, { runId, activated: run.activate, seated: result.seats.length, unallocated: result.unallocated.length });
    });
    log.info({ runId, ms: Date.now() - t0 }, 'allocation run stored');
  }, 1);
  log.info('allocation worker started');
}
main();
