import { randomUUID } from 'node:crypto';
import { and, eq, lt, sql } from 'drizzle-orm';
import { openDb } from '../../lib/db';
import { startRelay, streamOf } from '../../lib/outbox';
import { consume } from '../../lib/bus';
import { listen, makeApp } from '../../lib/http';
import { requireRole } from '../../lib/auth';
import { now, startClock } from '../../lib/clock';
import { queue } from '../../lib/queue';
import { ensureBucket, getObject } from '../../lib/s3';
import { env } from '../../lib/env';
import { cards, genRuns } from './schema';
import { BULK, CARD_QUEUE, enqueueUrgent, readQr, staleSql } from './cards';

async function main() {
  await startClock();
  const { db, pool } = await openDb('admitcard');
  await ensureBucket();
  await startRelay(pool, 'admitcard');

  await consume(db, 'admitcard', [streamOf('applicant'), streamOf('allocation')], {
    'applicant.registered': async (tx, e) => {
      const d = e.data;
      await tx.insert(cards).values({ applicantId: d.applicantId, appNo: d.appNo, name: d.name })
        .onConflictDoUpdate({ target: cards.applicantId, set: { appNo: d.appNo, name: d.name } });
    },
    // Ignore an older photo event arriving after a newer one. If a card exists already, regenerate now.
    'applicant.photo_updated': async (tx, e) => {
      const d = e.data;
      await tx.insert(cards).values({ applicantId: d.applicantId, photoVersion: d.photoVersion, photoKey: d.photoKey }).onConflictDoNothing();
      const [c] = await tx.update(cards).set({ photoVersion: d.photoVersion, photoKey: d.photoKey })
        .where(and(eq(cards.applicantId, d.applicantId), lt(cards.photoVersion, d.photoVersion))).returning();
      if (c && c.cardVersion > 0) return () => enqueueUrgent(d.applicantId, `p${d.photoVersion}`);
    },
    'allocation.seat_assigned': async (tx, e) => {
      const d = e.data;
      const seat = { runId: d.runId, centreId: d.centreId, centreName: d.centreName, district: d.district, shift: d.shift, seatNo: d.seatNo, seatVersion: d.seatVersion };
      await tx.insert(cards).values({ applicantId: d.applicantId, ...seat }).onConflictDoNothing();
      const [c] = await tx.update(cards).set({ ...seat, withdrawn: false })
        .where(and(eq(cards.applicantId, d.applicantId), sql`coalesce(${cards.seatVersion}, 0) < ${d.seatVersion}`)).returning();
      if (c && c.cardVersion > 0) return () => enqueueUrgent(d.applicantId, `s${d.seatVersion}`);
    },
    'allocation.unallocated': async (tx, e) => {
      await tx.update(cards).set({ withdrawn: true, seatVersion: null }).where(eq(cards.applicantId, e.data.applicantId));
    },
  });

  const app = makeApp();

  // Bulk release: every stale card, in application-number order, as chunks of 500 at bulk priority.
  // regenerateAll reissues every card (each gets a new version; the old ones read INVALID).
  app.post('/admin/admitcards/runs', requireRole('admin', 'controller'), async (req, res) => {
    if (req.body?.regenerateAll) await db.update(cards).set({ genSeatVersion: null }).where(sql`card_version > 0`);
    const ids = (await db.select({ id: cards.applicantId }).from(cards).where(staleSql).orderBy(cards.appNo)).map((r) => r.id);
    const runId = randomUUID();
    const chunks = Math.ceil(ids.length / 500);
    await db.insert(genRuns).values({ id: runId, total: ids.length, chunks, createdAt: now() });
    for (let i = 0; i < chunks; i += 200) {
      await queue(CARD_QUEUE).addBulk(Array.from({ length: Math.min(200, chunks - i) }, (_, k) => ({
        name: CARD_QUEUE,
        data: { ids: ids.slice((i + k) * 500, (i + k + 1) * 500) },
        opts: { jobId: `chunk-${runId}-${i + k}`, priority: BULK, attempts: 10, backoff: { type: 'exponential', delay: 1000 } },
      })));
    }
    res.status(202).json({ runId, total: ids.length, chunks });
  });

  app.get('/admin/admitcards/progress', requireRole('admin', 'controller'), async (_req, res) => {
    const [r] = (await db.execute(sql`select count(*) filter (where seat_version is not null)::int seated,
      count(*) filter (where ${staleSql})::int pending, count(*) filter (where card_version > 0)::int generated,
      count(*) filter (where card_version > 1)::int reissued, coalesce(sum(card_version), 0)::int versions from cards`)).rows;
    res.json({ ...r, queue: await queue(CARD_QUEUE).getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'failed') });
  });

  // Where is my admit card? Ready, or how many cards are ahead of mine.
  app.get('/admitcards/me', requireRole('candidate'), async (_req, res) => {
    const [c] = await db.select().from(cards).where(eq(cards.applicantId, res.locals.user.sub));
    if (c?.withdrawn) return void res.json({ status: 'WITHDRAWN', reason: 'your seat was withdrawn; contact the helpdesk' });
    if (!c || c.seatVersion == null) return void res.json({ status: 'NOT_ALLOCATED' });
    const [{ stale }] = (await db.execute(sql`select ${staleSql} as stale from cards where applicant_id = ${c.applicantId}`)).rows as any;
    if (!stale) return void res.json({ status: 'READY', cardVersion: c.cardVersion, download: '/admitcards/me/pdf' });
    const [{ ahead }] = (await db.execute(sql`select count(*)::int ahead from cards where ${staleSql} and app_no < ${c.appNo ?? 0}`)).rows as any;
    res.json({ status: c.cardVersion ? 'REGENERATING' : 'QUEUED', ahead, previousVersion: c.cardVersion || null });
  });

  app.get('/admitcards/me/pdf', requireRole('candidate'), async (_req, res) => {
    const [c] = await db.select().from(cards).where(eq(cards.applicantId, res.locals.user.sub));
    if (!c?.objectKey) return void res.status(404).json({ error: 'not generated yet' });
    res.type('application/pdf').send(await getObject(c.objectKey));
  });

  // Public QR check. Shows validity and only what a gate officer needs; no photo, masked name.
  app.get('/verify/:token', async (req, res) => {
    const q = readQr(String(req.params.token));
    if (!q) return void res.status(400).json({ valid: false, reason: 'not a genuine ParikshaHub card' });
    const [c] = await db.select().from(cards).where(eq(cards.applicantId, q.applicantId));
    const current = c && !c.withdrawn && c.cardVersion === q.cardVersion;
    res.json({
      valid: !!current,
      reason: current ? undefined : 'this card has been replaced or withdrawn',
      cardVersion: q.cardVersion, currentVersion: c?.cardVersion ?? null,
      name: c?.name ? c.name.replace(/(\S)\S*/g, '$1.') : null, centre: current ? c.centreName : undefined, shift: current ? c.shift : undefined,
    });
  });

  // Admit-card invariants: no gaps (every seated candidate has a current card) once the run is done.
  app.get('/admin/admitcards/invariants', requireRole('admin', 'controller'), async (_req, res) => {
    const [r] = (await db.execute(sql`select count(*) filter (where ${staleSql})::int stale,
      count(*) filter (where card_version > 0 and object_key is null)::int missing_object from cards`)).rows as any;
    res.json({ ok: r.stale === 0 && r.missing_object === 0, ...r });
  });

  listen(app, Number(env('PORT', '4004')));
}
main();
