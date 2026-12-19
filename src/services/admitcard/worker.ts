import { openDb } from '../../lib/db';
import { startClock } from '../../lib/clock';
import { work } from '../../lib/queue';
import { redis } from '../../lib/redis';
import { log } from '../../lib/log';
import { CARD_QUEUE, generateCard } from './cards';

// Admit-card worker: processes urgent single cards before bulk chunks (BullMQ priority).
// Fault switch for scenario 4: SET fault:admitcard:crash-after N makes one worker SIGKILL itself
// after N more cards, mid-chunk, the way an OOM kill would.
async function main() {
  await startClock();
  const { db } = await openDb('admitcard');
  work<{ ids: string[] }>(CARD_QUEUE, async (job) => {
    for (const id of job.data.ids) {
      // Loop: if the seat or photo changed while we rendered, the card we just saved is already stale.
      while (await generateCard(db, id));
      const left = await redis.decr('fault:admitcard:crash-after');
      if (left === 0) {
        log.error({ jobId: job.id }, 'fault injection: worker killing itself mid-chunk');
        process.kill(process.pid, 'SIGKILL');
      }
    }
  }, Number(process.env.CONCURRENCY ?? 4));
  log.info('admit card worker started');
}
main();
