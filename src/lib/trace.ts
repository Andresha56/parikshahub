import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

// One trace id follows a request through HTTP calls, outbox events and queue jobs.
const als = new AsyncLocalStorage<{ traceId: string }>();
export const traceId = () => als.getStore()?.traceId;
export const withTrace = <T>(id: string | undefined | null, fn: () => T): T =>
  als.run({ traceId: id || randomUUID() }, fn);
