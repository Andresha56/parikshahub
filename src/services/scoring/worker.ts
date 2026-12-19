import { openDb } from '../../lib/db';
import { startClock } from '../../lib/clock';
import { work } from '../../lib/queue';
import { redis } from '../../lib/redis';
import { log } from '../../lib/log';
import { RESULTS_QUEUE, SCORE_QUEUE, computeRevision, enqueueRescore, latestKeys, readiness, scoreSheet } from './scoring';

// Scoring worker: (re)scores chunks of sheets and computes result revisions.
// Fault switch for scenario 11: SET fault:scoring:crash-after N kills one worker after N sheets.
async function main() {
  await startClock();
  const { db } = await openDb('scoring');

  work<{ ids: string[] }>(SCORE_QUEUE, async (job) => {
    const latest = await latestKeys(db);
    for (const id of job.data.ids) {
      await scoreSheet(db, id, latest);
      if ((await redis.decr('fault:scoring:crash-after')) === 0) {
        log.error({ jobId: job.id }, 'fault injection: scoring worker killing itself mid-chunk');
        process.kill(process.pid, 'SIGKILL');
      }
    }
  }, Number(process.env.CONCURRENCY ?? 4));

  work<{ reason: string }>(RESULTS_QUEUE, (job) => computeRevision(db, job.data.reason), 1);
  // Safety net: every 30 s, re-queue any sheet not scored against its shift's latest key.
  setInterval(async () => {
    const r = await readiness(db);
    if (!r.stale && !r.unscored) return;
    for (const [shift, k] of r.latest) await enqueueRescore(db, shift, k.id, `sweep-${k.id}-${Date.now()}`);
  }, 30_000).unref();
  log.info('scoring worker started');
}
main();
