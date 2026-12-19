import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { openDb } from '../../lib/db';
import { emit, startRelay, streamOf } from '../../lib/outbox';
import { consume } from '../../lib/bus';
import { listen, makeApp } from '../../lib/http';
import { requireRole } from '../../lib/auth';
import { now, startClock } from '../../lib/clock';
import { enqueue } from '../../lib/queue';
import { env } from '../../lib/env';
import { candidates, decisions, keys, objections, results, reviews, revisions, sheets } from './schema';
import { randomUUID } from 'node:crypto';
import type { Tx } from '../../lib/db';
import { RESULTS_QUEUE, enqueueOne, enqueueRescore, readiness } from './scoring';

const KeyBody = z.object({
  shift: z.number().int().min(1).max(3),
  kind: z.enum(['PROVISIONAL', 'FINAL']),
  reason: z.string().min(1),
  entries: z.array(z.object({ accept: z.array(z.enum(['A', 'B', 'C', 'D'])).min(1), dropped: z.boolean().optional() })).length(150),
});

async function main() {
  await startClock();
  const { db, pool } = await openDb('scoring');
  await startRelay(pool, 'scoring');

  const decide = async (tx: Tx, rows: { id: string; applicantId: string }[], upheld: boolean) => {
    for (const o of rows) await emit(tx, 'objection.decided', 1, { objectionId: o.id, applicantId: o.applicantId, upheld });
  };

  await consume(db, 'scoring', [streamOf('applicant'), streamOf('allocation'), streamOf('scanning'), streamOf('payments')], {
    // An objection is paid. If its question was already decided, decide it the same way now.
    'payment.order_paid': async (tx, e) => {
      if (e.data.purpose !== 'OBJECTION') return;
      const [o] = await tx.update(objections).set({ status: 'PAID' })
        .where(and(eq(objections.id, e.data.refId), eq(objections.status, 'FILED'))).returning();
      if (!o) return;
      const [d] = await tx.select().from(decisions).where(and(eq(decisions.shift, o.shift), eq(decisions.question, o.question)));
      if (!d) return;
      await tx.update(objections).set({ status: d.upheld ? 'UPHELD' : 'REJECTED' }).where(eq(objections.id, o.id));
      await decide(tx, [o], d.upheld);
    },
    'applicant.registered': async (tx, e) => {
      await tx.insert(candidates).values({ applicantId: e.data.applicantId, appNo: e.data.appNo, dob: e.data.dob })
        .onConflictDoUpdate({ target: candidates.applicantId, set: { appNo: e.data.appNo, dob: e.data.dob } });
    },
    'allocation.seat_assigned': async (tx, e) => {
      await tx.insert(candidates).values({ applicantId: e.data.applicantId, shift: e.data.shift })
        .onConflictDoUpdate({ target: candidates.applicantId, set: { shift: e.data.shift } });
    },
    'scan.sheet_read': async (tx, e) => {
      const d = e.data;
      const got = await tx.insert(sheets).values({ sheetId: d.sheetId, appNo: d.appNo, shift: d.shift, answers: d.answers, objectKey: d.objectKey, sha256: d.sha256, status: 'RECEIVED' })
        .onConflictDoNothing().returning();
      if (got.length) return () => enqueueOne(d.sheetId);
    },
    'scan.sheet_corrupt': async (tx, e) => {
      await tx.insert(reviews).values({ sheetId: e.data.sheetId, reason: 'corrupt image', open: true }).onConflictDoNothing();
    },
    'scan.sheet_resolved': async (tx, e) => {
      await tx.update(reviews).set({ open: false }).where(eq(reviews.sheetId, e.data.sheetId));
    },
  });

  const app = makeApp();

  // Publish a key version. Every sheet of that shift is then rescored in the background.
  app.post('/admin/keys', requireRole('admin', 'expert'), async (req, res) => {
    const b = KeyBody.parse(req.body);
    const k = await db.transaction(async (tx) => {
      const [{ v }] = (await tx.execute(sql`select coalesce(max(version), 0) + 1 as v from keys where shift = ${b.shift}`)).rows as any[];
      const [row] = await tx.insert(keys).values({ ...b, version: v, publishedAt: now() }).returning();
      await emit(tx, 'scoring.key_published', 1, { keyId: row.id, shift: row.shift, version: row.version, kind: row.kind, reason: row.reason });
      return row;
    });
    const queued = await enqueueRescore(db, k.shift, k.id);
    res.status(201).json({ keyId: k.id, shift: k.shift, version: k.version, kind: k.kind, rescoring: queued });
  });

  app.get('/admin/scoring/status', requireRole('admin', 'expert'), async (_req, res) => {
    const { latest, ...r } = await readiness(db);
    res.json({ ...r, keys: Object.fromEntries([...latest].map(([s, k]) => [s, { keyId: k.id, version: k.version, kind: k.kind }])) });
  });

  // Seated candidates and their shifts (used by the hub simulator to print the right sheets).
  app.get('/admin/scoring/candidates', requireRole('admin'), async (req, res) => {
    res.json(await db.select({ applicantId: candidates.applicantId, appNo: candidates.appNo, shift: candidates.shift }).from(candidates)
      .where(and(isNotNull(candidates.shift), isNotNull(candidates.appNo))).orderBy(candidates.appNo).limit(Number(req.query.limit ?? 1000)));
  });

  // The review queue: sheets waiting for a person, with what the reader could make out ('?' = unreadable).
  app.get('/admin/scoring/reviews', requireRole('admin', 'expert'), async (req, res) => {
    res.json(await db.select({ sheetId: reviews.sheetId, reason: reviews.reason, answers: sheets.answers }).from(reviews)
      .innerJoin(sheets, eq(sheets.sheetId, reviews.sheetId)).where(eq(reviews.open, true)).orderBy(reviews.sheetId).limit(Number(req.query.limit ?? 5000)));
  });

  // A person enters the answers of a sheet whose mark could not be read; it is then scored normally.
  app.post('/admin/scoring/reviews/:sheetId', requireRole('admin', 'expert'), async (req, res) => {
    const answers = z.string().regex(/^[A-D-]{150}$/).parse(req.body.answers);
    const sheetId = String(req.params.sheetId);
    await db.transaction(async (tx) => {
      await tx.update(sheets).set({ answers, status: 'RECEIVED', flag: null, keyId: null }).where(eq(sheets.sheetId, sheetId));
      await tx.update(reviews).set({ open: false }).where(eq(reviews.sheetId, sheetId));
    });
    await enqueueOne(sheetId);
    res.json({ ok: true });
  });

  // A candidate objects to the key for one question of their own shift (₹100, paid through payments).
  app.post('/objections', requireRole('candidate'), async (req, res) => {
    const b = z.object({ question: z.number().int().min(1).max(150), claim: z.string().min(1).max(500) }).parse(req.body);
    const applicantId = res.locals.user.sub;
    const [c] = await db.select().from(candidates).where(eq(candidates.applicantId, applicantId));
    if (!c?.shift) return void res.status(409).json({ error: 'no exam shift on record' });
    const o = await db.transaction(async (tx) => {
      const [made] = await tx.insert(objections).values({ id: randomUUID(), applicantId, shift: c.shift!, question: b.question, claim: b.claim, status: 'FILED', createdAt: now() })
        .onConflictDoNothing().returning();
      if (made) await emit(tx, 'objection.filed', 1, { objectionId: made.id, applicantId, shift: made.shift, question: made.question, amount: 100 });
      return made ?? (await tx.select().from(objections).where(and(eq(objections.applicantId, applicantId), eq(objections.shift, c.shift!), eq(objections.question, b.question))))[0];
    });
    res.status(201).json({ objectionId: o.id, status: o.status, amount: 100 });
  });

  app.get('/objections/me', requireRole('candidate'), async (_req, res) => {
    res.json(await db.select().from(objections).where(eq(objections.applicantId, res.locals.user.sub)));
  });

  // Experts decide a question. Every paid objection on it is decided once; repeating the call changes nothing.
  app.post('/admin/objections/decide', requireRole('admin', 'expert'), async (req, res) => {
    const b = z.object({ shift: z.number().int(), question: z.number().int(), upheld: z.boolean(), note: z.string().min(1) }).parse(req.body);
    const n = await db.transaction(async (tx) => {
      await tx.insert(decisions).values(b).onConflictDoNothing();
      const [d] = await tx.select().from(decisions).where(and(eq(decisions.shift, b.shift), eq(decisions.question, b.question)));
      const rows = await tx.update(objections).set({ status: d.upheld ? 'UPHELD' : 'REJECTED' })
        .where(and(eq(objections.shift, b.shift), eq(objections.question, b.question), eq(objections.status, 'PAID'))).returning();
      await decide(tx, rows, d.upheld);
      return rows.length;
    });
    res.json({ decided: n });
  });

  app.get('/admin/objections/summary', requireRole('admin', 'expert'), async (_req, res) => {
    res.json((await db.execute(sql`select status, count(*)::int n from objections group by status`)).rows);
  });

  app.post('/admin/results/compute', requireRole('admin'), async (req, res) => {
    const r = await readiness(db);
    if (!r.ready) return void res.status(409).json({ error: 'not ready', reasons: r.reasons });
    const reason = String(req.body.reason ?? 'computed');
    const job = await enqueue(RESULTS_QUEUE, { reason }, { jobId: `rev-${Date.now()}`, attempts: 3 });
    res.status(202).json({ jobId: job.id, final: r.final });
  });

  // Schedule publication of a FINAL revision at an announced minute. Recorded as an event, so the
  // read model can always be rebuilt from history. A correction is simply a later revision, published
  // with its reason; nothing published is ever overwritten.
  app.post('/admin/results/publish', requireRole('admin'), async (req, res) => {
    const b = z.object({ revision: z.number().int(), at: z.iso.datetime(), reason: z.string().min(1) }).parse(req.body);
    const [rev] = await db.select().from(revisions).where(eq(revisions.id, b.revision));
    if (!rev) return void res.status(404).json({ error: 'no such revision' });
    if (!rev.final) return void res.status(409).json({ error: 'revision was computed with a provisional key; only final results can be published' });
    await db.transaction((tx) => emit(tx, 'result.publication_scheduled', 1, { ...b, candidates: rev.candidates }));
    res.status(202).json({ scheduled: b });
  });

  app.get('/admin/results/revisions', requireRole('admin'), async (_req, res) => {
    res.json(await db.select().from(revisions).orderBy(desc(revisions.id)).limit(20));
  });

  // Invariant 5: a mark traces to its sheet image, the key version and the normalisation (revision) used.
  app.get('/admin/results/trace/:applicantId', requireRole('admin'), async (req, res) => {
    const [r] = await db.select().from(results).where(eq(results.applicantId, String(req.params.applicantId))).orderBy(desc(results.revision)).limit(1);
    if (!r) return void res.status(404).json({ error: 'no result' });
    const [s] = await db.select({ objectKey: sheets.objectKey, sha256: sheets.sha256 }).from(sheets).where(eq(sheets.sheetId, r.sheetId));
    const [k] = await db.select({ id: keys.id, shift: keys.shift, version: keys.version, kind: keys.kind }).from(keys).where(eq(keys.id, r.keyId));
    const [rev] = await db.select().from(revisions).where(eq(revisions.id, r.revision));
    res.json({ result: r, sheet: { sheetId: r.sheetId, ...s }, key: k, normalisation: { revision: rev.id, stats: rev.stats } });
  });

  listen(app, Number(env('PORT', '4006')));
}
main();
