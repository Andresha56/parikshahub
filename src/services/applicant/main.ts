import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { openDb } from '../../lib/db';
import { emit, startRelay, streamOf } from '../../lib/outbox';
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

  // A candidate sees only their own record (the id comes from the token, never from the URL).
  app.get('/applicants/me', requireRole('candidate'), async (_req, res) => {
    const [a] = await db.select().from(applicants).where(eq(applicants.id, res.locals.user.sub));
    if (!a) return void res.status(404).json({ error: 'not found' });
    const { idempotencyKey, ...pub } = a;
    res.json(pub);
  });

  listen(app, Number(env('PORT', '4001')));
}
main();
