import { JobsOptions, Processor, Queue, Worker } from 'bullmq';
import { newRedis, redis } from './redis';
import { traceId, withTrace } from './trace';
import { log } from './log';

// BullMQ queues: retries with exponential back-off; jobs that exhaust their attempts stay in the
// queue's failed set (our dead-letter queue) instead of disappearing. Priority 1 = urgent.
const queues = new Map<string, Queue>();
export function queue(name: string) {
  if (!queues.has(name)) {
    queues.set(name, new Queue(name, {
      connection: redis,
      defaultJobOptions: { attempts: 8, backoff: { type: 'exponential', delay: 1000 }, removeOnComplete: 50_000, removeOnFail: false },
    }));
  }
  return queues.get(name)!;
}

// The job id must be deterministic so a retried enqueue collapses into the job already there.
export const enqueue = (q: string, data: object, opts: JobsOptions & { jobId: string }) =>
  queue(q).add(q, { ...data, traceId: traceId() }, opts);

export function work<T>(name: string, fn: Processor<T & { traceId?: string }>, concurrency = 10, limiter?: { max: number; duration: number }) {
  const w = new Worker<T & { traceId?: string }>(name, (job, token) => withTrace(job.data.traceId, () => fn(job, token)),
    // A killed worker's job is detected as stalled within ~10 s and handed to another worker.
    { connection: newRedis(), concurrency, limiter, lockDuration: 10_000, stalledInterval: 5_000, maxStalledCount: 5 });
  w.on('failed', (job, err) => log.warn({ err, jobId: job?.id, attempts: job?.attemptsMade, queue: name },
    job && job.attemptsMade >= (job.opts.attempts ?? 1) ? 'job dead-lettered' : 'job failed; will retry'));
  return w;
}
