import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { openDb } from '../../lib/db';
import { startRelay, streamOf } from '../../lib/outbox';
import { consume } from '../../lib/bus';
import { listen, makeApp } from '../../lib/http';
import { requireRole } from '../../lib/auth';
import { now, startClock } from '../../lib/clock';
import { enqueue } from '../../lib/queue';
import { env } from '../../lib/env';
import { candidates, centres, runs, seats } from './schema';
import { demoCentres } from './allocate';

export const ALLOCATION_QUEUE = 'allocation.run';

async function main() {
  await startClock();
  const { db, pool } = await openDb('allocation');
  await startRelay(pool, 'allocation');

  await consume(db, 'allocation', [streamOf('applicant'), streamOf('payments')], {
    'applicant.registered': async (tx, e) => {
      const d = e.data;
      const row = { appNo: d.appNo, appliedAt: d.appliedAt, prefs: d.districtPrefs, gf: d.needsGroundFloor, scribe: d.needsScribe, registered: true };
      await tx.insert(candidates).values({ applicantId: d.applicantId, ...row, feeCleared: d.feeWaiver })
        .onConflictDoUpdate({ target: candidates.applicantId, set: { ...row, feeCleared: sql`${candidates.feeCleared} or ${d.feeWaiver}` } });
    },
    'payment.fee_paid': async (tx, e) => {
      await tx.insert(candidates).values({ applicantId: e.data.applicantId, feeCleared: true })
        .onConflictDoUpdate({ target: candidates.applicantId, set: { feeCleared: true } });
    },
  });

  const app = makeApp();

  app.post('/admin/centres/seed', requireRole('admin', 'controller'), async (req, res) => {
    const rows = demoCentres(Number(req.body.seed ?? 1), Number(req.body.scale ?? 1));
    for (let i = 0; i < rows.length; i += 500) {
      await db.insert(centres).values(rows.slice(i, i + 500)).onConflictDoUpdate({
        target: centres.id,
        set: { capacity: sql`excluded.capacity`, groundFloor: sql`excluded.ground_floor`, district: sql`excluded.district`, name: sql`excluded.name` },
      });
    }
    const [t] = (await db.execute(sql`select count(*)::int n, sum(capacity)::int seats from centres where status='ACTIVE'`)).rows;
    res.json({ centres: t.n, seatsPerShift: t.seats, seatsTotal: Number(t.seats) * 3 });
  });

  // Start an allocation run. It runs in the allocation worker; activate=false is a dry run
  // (used to prove that running again on the same data gives the same result).
  app.post('/admin/allocation/runs', requireRole('admin', 'controller'), async (req, res) => {
    const id = randomUUID();
    await db.insert(runs).values({ id, status: 'QUEUED', activate: req.body.activate !== false, createdAt: now() });
    await enqueue(ALLOCATION_QUEUE, { runId: id }, { jobId: id, attempts: 3 });
    res.status(202).json({ runId: id });
  });

  app.get('/admin/allocation/runs/:id', requireRole('admin', 'controller'), async (req, res) => {
    const [r] = await db.select().from(runs).where(eq(runs.id, String(req.params.id)));
    if (!r) return void res.status(404).json({ error: 'no such run' });
    res.json(r);
  });

  app.get('/admin/allocation/stats', requireRole('admin', 'controller'), async (_req, res) => {
    const [r] = (await db.execute(sql`select count(*)::int total,
      count(*) filter (where registered and fee_cleared)::int eligible,
      count(*) filter (where registered and fee_cleared and (gf or scribe))::int accessibility from candidates`)).rows;
    res.json(r);
  });

  // Invariants 2 and 3 (and accessibility) for a run, checked in SQL against stored seats.
  app.get('/admin/allocation/invariants', requireRole('admin', 'controller'), async (req, res) => {
    const runId = String(req.query.runId ?? '');
    const q = async (s: ReturnType<typeof sql>) => (await db.execute(s)).rows;
    const overCapacity = await q(sql`
      select s.centre_id, s.shift, count(*) + count(s.scribe_seat_no) as used, c.capacity
      from seats s join centres c on c.id = s.centre_id where s.run_id = ${runId}
      group by s.centre_id, s.shift, c.capacity having count(*) + count(s.scribe_seat_no) > c.capacity`);
    const seatOutOfRange = await q(sql`
      select s.applicant_id from seats s join centres c on c.id = s.centre_id
      where s.run_id = ${runId} and (s.seat_no < 1 or s.seat_no > c.capacity or s.scribe_seat_no > c.capacity) limit 10`);
    const accessibilityUnmet = await q(sql`
      select s.applicant_id from seats s join candidates k on k.applicant_id = s.applicant_id
      where s.run_id = ${runId} and (k.gf or k.scribe) and not s.ground_floor
         or s.run_id = ${runId} and k.scribe and s.scribe_seat_no is null limit 10`);
    const [counts] = await q(sql`select r.candidates,
      (select count(*)::int from seats where run_id = ${runId}) seated,
      (select count(*)::int from unallocated where run_id = ${runId}) unallocated from runs r where r.id = ${runId}`);
    const accounted = counts && counts.candidates === Number(counts.seated) + Number(counts.unallocated);
    res.json({
      ok: !overCapacity.length && !seatOutOfRange.length && !accessibilityUnmet.length && !!accounted,
      overCapacity, seatOutOfRange, accessibilityUnmet, everyCandidateAccountedFor: accounted, counts,
    });
  });

  // A candidate sees only their own seat in the active allocation.
  app.get('/allocation/me', requireRole('candidate'), async (_req, res) => {
    const [r] = await db.select({ centreId: seats.centreId, shift: seats.shift, seatNo: seats.seatNo, version: seats.version, centre: centres.name, district: centres.district })
      .from(seats).innerJoin(runs, and(eq(runs.id, seats.runId), eq(runs.active, true))).innerJoin(centres, eq(centres.id, seats.centreId))
      .where(eq(seats.applicantId, res.locals.user.sub));
    if (!r) return void res.status(404).json({ error: 'no seat allocated yet' });
    res.json(r);
  });

  listen(app, Number(env('PORT', '4003')));
}
main();
