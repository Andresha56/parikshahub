import { and, eq, inArray, sql } from 'drizzle-orm';
import express from 'express';
import { z } from 'zod';
import { openDb } from '../../lib/db';
import { emit, startRelay } from '../../lib/outbox';
import { listen, makeApp } from '../../lib/http';
import { requireRole } from '../../lib/auth';
import { now, startClock } from '../../lib/clock';
import { enqueue } from '../../lib/queue';
import { ensureBucket, putObject } from '../../lib/s3';
import { env } from '../../lib/env';
import { batches, sheets } from './schema';
import { sha256 } from './sheet';

export const READ_QUEUE = 'scan.read';
const Manifest = z.object({ hubId: z.string().min(1), sheets: z.array(z.object({ sheetId: z.string().min(1), sha256: z.string().length(64) })).min(1).max(5000) });

async function main() {
  await startClock();
  const { db, pool } = await openDb('scanning');
  await ensureBucket();
  await startRelay(pool, 'scanning');
  const app = makeApp();

  // 1. A hub announces a batch. Announcing the same batch again is harmless and returns what is missing,
  //    which is also how a hub resumes after a broken upload.
  app.put('/scan/batches/:batchId', requireRole('scanner', 'admin'), async (req, res) => {
    const batchId = String(req.params.batchId);
    const m = Manifest.parse(req.body);
    await db.insert(batches).values({ batchId, hubId: m.hubId, manifest: m.sheets, createdAt: now() }).onConflictDoNothing();
    res.json(await batchStatus(batchId));
  });

  app.get('/scan/batches/:batchId', requireRole('scanner', 'admin'), async (req, res) => {
    res.json(await batchStatus(String(req.params.batchId)));
  });

  // 2. Upload one sheet image. The hash must match the manifest, so a truncated upload is rejected,
  //    not stored. A sheet already received is acknowledged and ignored.
  app.put('/scan/batches/:batchId/sheets/:sheetId', requireRole('scanner', 'admin'),
    express.raw({ type: '*/*', limit: '5mb' }), async (req, res) => {
      const batchId = String(req.params.batchId);
      const sheetId = String(req.params.sheetId);
      const [b] = await db.select().from(batches).where(eq(batches.batchId, batchId));
      const expected = b?.manifest.find((s) => s.sheetId === sheetId);
      if (!expected) return void res.status(404).json({ error: 'sheet not in this batch manifest' });
      const body = req.body as Buffer;
      if (sha256(body) !== expected.sha256) return void res.status(422).json({ error: 'hash mismatch: incomplete or altered upload' });

      const [existing] = await db.select().from(sheets).where(eq(sheets.sheetId, sheetId));
      if (existing) return void res.json({ sheetId, status: 'ALREADY_RECEIVED' });
      const objectKey = `sheets/${sheetId}.img`;
      await putObject(objectKey, body);
      const fresh = await db.transaction(async (tx) => {
        const got = await tx.insert(sheets).values({ sheetId, batchId, sha256: expected.sha256, objectKey, status: 'RECEIVED', receivedAt: now() })
          .onConflictDoNothing().returning();
        if (got.length) await emit(tx, 'scan.sheet_received', 1, { sheetId, batchId, objectKey, sha256: expected.sha256 });
        return got.length > 0;
      });
      if (fresh) await enqueue(READ_QUEUE, { sheetId }, { jobId: sheetId });
      res.status(fresh ? 201 : 200).json({ sheetId, status: fresh ? 'RECEIVED' : 'ALREADY_RECEIVED' });
    });

  // A person has dealt with a corrupt sheet (re-scanned it under its id, or ruled it unusable).
  app.post('/admin/scan/sheets/:sheetId/resolve', requireRole('admin'), async (req, res) => {
    const sheetId = String(req.params.sheetId);
    const decision = String(req.body.decision ?? 'rejected');
    const done = await db.transaction(async (tx) => {
      const got = await tx.update(sheets).set({ status: 'RESOLVED', error: decision })
        .where(and(eq(sheets.sheetId, sheetId), eq(sheets.status, 'CORRUPT'))).returning();
      if (got.length) await emit(tx, 'scan.sheet_resolved', 1, { sheetId, decision });
      return got.length > 0;
    });
    res.status(done ? 200 : 404).json({ resolved: done });
  });

  app.get('/admin/scan/summary', requireRole('admin'), async (_req, res) => {
    const rows = (await db.execute(sql`select status, count(*)::int n from sheets group by status`)).rows;
    const corrupt = await db.select({ sheetId: sheets.sheetId, error: sheets.error }).from(sheets).where(eq(sheets.status, 'CORRUPT')).limit(100);
    res.json({ byStatus: Object.fromEntries(rows.map((r: any) => [r.status, r.n])), corrupt });
  });

  async function batchStatus(batchId: string) {
    const [b] = await db.select().from(batches).where(eq(batches.batchId, batchId));
    if (!b) return { batchId, known: false };
    const ids = b.manifest.map((s) => s.sheetId);
    const have = new Set((await db.select({ id: sheets.sheetId }).from(sheets).where(and(inArray(sheets.sheetId, ids)))).map((r) => r.id));
    return { batchId, known: true, total: ids.length, received: have.size, missing: ids.filter((id) => !have.has(id)) };
  }

  listen(app, Number(env('PORT', '4005')));
}
main();
