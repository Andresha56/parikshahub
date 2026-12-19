import { and, eq, lt } from 'drizzle-orm';
import { UnrecoverableError } from 'bullmq';
import { openDb } from '../../lib/db';
import { emit } from '../../lib/outbox';
import { now, startClock } from '../../lib/clock';
import { enqueue, work } from '../../lib/queue';
import { getObject } from '../../lib/s3';
import { log } from '../../lib/log';
import { sheets } from './schema';
import { readSheet } from './sheet';

const READ_QUEUE = 'scan.read';

// Reads each received sheet image. A corrupt image is marked, announced (scan.sheet_corrupt, which
// is the "someone is told") and failed without retries, so it never holds up the sheets behind it.
async function main() {
  await startClock();
  const { db } = await openDb('scanning');

  work<{ sheetId: string }>(READ_QUEUE, async (job) => {
    const [s] = await db.select().from(sheets).where(eq(sheets.sheetId, job.data.sheetId));
    if (!s || s.status !== 'RECEIVED') return;
    const img = await getObject(s.objectKey); // storage errors throw and are retried
    let data;
    try {
      data = readSheet(img);
    } catch (err) {
      await db.transaction(async (tx) => {
        await tx.update(sheets).set({ status: 'CORRUPT', error: String(err) }).where(eq(sheets.sheetId, s.sheetId));
        await emit(tx, 'scan.sheet_corrupt', 1, { sheetId: s.sheetId, batchId: s.batchId, objectKey: s.objectKey, error: String(err) });
      });
      log.error({ sheetId: s.sheetId, alert: true }, 'corrupt sheet image: needs a person');
      throw new UnrecoverableError(`corrupt sheet ${s.sheetId}`);
    }
    await db.transaction(async (tx) => {
      await tx.update(sheets).set({ status: 'READ', appNo: data.appNo, shift: data.shift }).where(eq(sheets.sheetId, s.sheetId));
      await emit(tx, 'scan.sheet_read', 1, { sheetId: s.sheetId, appNo: data.appNo, shift: data.shift, answers: data.answers, objectKey: s.objectKey, sha256: s.sha256 });
    });
  }, 20);

  // A crash between storing a sheet and queueing it would leave it unread: sweep and re-queue.
  setInterval(async () => {
    const stuck = await db.select({ id: sheets.sheetId }).from(sheets)
      .where(and(eq(sheets.status, 'RECEIVED'), lt(sheets.receivedAt, new Date(now().getTime() - 60_000)))).limit(1000);
    for (const r of stuck) await enqueue(READ_QUEUE, { sheetId: r.id }, { jobId: r.id });
  }, 15_000).unref();
  log.info('scan read worker started');
}
main();
