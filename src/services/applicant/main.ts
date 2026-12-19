import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { openDb } from '../../lib/db';
import { emit, emitMany, startRelay, streamOf } from '../../lib/outbox';
import { demoApplicant } from './demo';
import { ensureBucket, putObject } from '../../lib/s3';
import { sql } from 'drizzle-orm';
import { consume } from '../../lib/bus';
import { listen, makeApp } from '../../lib/http';
import { requireRole, signToken } from '../../lib/auth';
import { now, startClock } from '../../lib/clock';
import { env } from '../../lib/env';
import { applicants } from './schema';

const Register = z.object({
  name: z.string().min(1).max(100),
  dob: z.iso.date(),
  phone: z.string().regex(/^\d{10}$/),
  districtPrefs: z.array(z.number().int().min(1).max(30)).length(3)
    .refine((d) => new Set(d).size === 3, 'district preferences must differ'),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
  feeWaiver: z.boolean().default(false),
});

async function main() {
  await startClock();
  const { db, pool } = await openDb('applicant');
  await ensureBucket();
  await startRelay(pool, 'applicant');

  await consume(db, 'applicant', [streamOf('payments')], {
    'payment.fee_paid': async (tx, e) => {
      await tx.update(applicants).set({ feeStatus: 'PAID' }).where(eq(applicants.id, e.data.applicantId));
    },
  });

  const app = makeApp();

  // Registration is idempotent on the client's Idempotency-Key: a retried submit returns the same applicant.
  app.post('/applicants', async (req, res) => {
    const key = req.header('idempotency-key');
    if (!key) return void res.status(400).json({ error: 'Idempotency-Key header required' });
    const b = Register.parse(req.body);
    const row = await db.transaction(async (tx) => {
      const [existing] = await tx.select().from(applicants).where(eq(applicants.idempotencyKey, key));
      if (existing) return existing;
      const [a] = await tx.insert(applicants).values({
        id: randomUUID(), idempotencyKey: key, ...b, appliedAt: now(),
        feeStatus: b.feeWaiver ? 'WAIVED' : 'PENDING',
      }).returning();
      await emit(tx, 'applicant.registered', 1, {
        applicantId: a.id, appNo: a.appNo, name: a.name, dob: a.dob, phone: a.phone,
        districtPrefs: a.districtPrefs, needsGroundFloor: a.needsGroundFloor, needsScribe: a.needsScribe,
        feeWaiver: a.feeWaiver, appliedAt: a.appliedAt.toISOString(),
      });
      return a;
    });
    res.status(201).json({ applicantId: row.id, appNo: row.appNo, token: signToken({ sub: row.id, role: 'candidate' }) });
  });

  // Sign-in for the demo UI. Candidates: application number + date of birth (a real deployment would
  // add an OTP to the registered phone). Staff: role + the shared STAFF_PASSWORD.
  app.post('/auth/login', async (req, res) => {
    const b = z.union([
      z.object({ appNo: z.coerce.number().int(), dob: z.string() }),
      z.object({ role: z.enum(['admin', 'finance', 'controller', 'expert', 'scanner']), password: z.string() }),
    ]).parse(req.body);
    if ('role' in b) {
      if (b.password !== env('STAFF_PASSWORD', 'demo')) return void res.status(401).json({ error: 'wrong password' });
      return void res.json({ role: b.role, token: signToken({ sub: `staff-${b.role}`, role: b.role }) });
    }
    const [a] = await db.select().from(applicants).where(and(eq(applicants.appNo, b.appNo), eq(applicants.dob, b.dob)));
    if (!a) return void res.status(401).json({ error: 'application number and date of birth do not match' });
    res.json({ role: 'candidate', applicantId: a.id, token: signToken({ sub: a.id, role: 'candidate' }) });
  });

  // A candidate sees only their own record (the id comes from the token, never from the URL).
  app.get('/applicants/me', requireRole('candidate'), async (_req, res) => {
    const [a] = await db.select().from(applicants).where(eq(applicants.id, res.locals.user.sub));
    if (!a) return void res.status(404).json({ error: 'not found' });
    const { idempotencyKey, ...pub } = a;
    res.json(pub);
  });

  // Photo update: stored in object storage, then announced so the admit card is regenerated.
  app.put('/applicants/me/photo', requireRole('candidate'), async (req, res) => {
    const img = Buffer.from(String(req.body.imageBase64 ?? ''), 'base64');
    if (img.length < 4 || img.length > 1_000_000) return void res.status(400).json({ error: 'photo must be 4 bytes to 1 MB' });
    const id = res.locals.user.sub;
    const out = await db.transaction(async (tx) => {
      const [a] = await tx.update(applicants).set({ photoVersion: sql`${applicants.photoVersion} + 1` })
        .where(eq(applicants.id, id)).returning();
      if (!a) return null;
      const key = `photos/${id}/v${a.photoVersion}.jpg`;
      await putObject(key, img, 'image/jpeg'); // inside the tx: if the upload fails, the version bump rolls back
      await tx.update(applicants).set({ photoKey: key }).where(eq(applicants.id, id));
      await emit(tx, 'applicant.photo_updated', 1, { applicantId: id, photoVersion: a.photoVersion, photoKey: key });
      return { photoVersion: a.photoVersion };
    });
    if (!out) return void res.status(404).json({ error: 'not found' });
    res.json(out);
  });

  // Demo data: N deterministic applicants from a seed, inserted with their events in batches.
  // Idempotent per (seed, index), so re-running adds nothing. Demo applicants are fee-waived so they
  // are eligible for allocation without simulating 9 lakh payments (payments has its own scenario).
  app.post('/admin/applicants/bulk', requireRole('admin'), async (req, res) => {
    const count = Math.min(Number(req.body.count ?? 1000), 1_000_000);
    const seed = Number(req.body.seed ?? 1);
    let inserted = 0;
    for (let from = 0; from < count; from += 5000) {
      const rows = Array.from({ length: Math.min(5000, count - from) }, (_, k) => demoApplicant(seed, from + k));
      await db.transaction(async (tx) => {
        const got = await tx.insert(applicants).values(rows).onConflictDoNothing().returning();
        inserted += got.length;
        await emitMany(tx, 'applicant.registered', 1, got.map((a) => ({
          applicantId: a.id, appNo: a.appNo, name: a.name, dob: a.dob, phone: a.phone,
          districtPrefs: a.districtPrefs, needsGroundFloor: a.needsGroundFloor, needsScribe: a.needsScribe,
          feeWaiver: a.feeWaiver, appliedAt: a.appliedAt.toISOString(),
        })));
      });
    }
    res.json({ inserted });
  });

  listen(app, Number(env('PORT', '4001')));
}
main();
