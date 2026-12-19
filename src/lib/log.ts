import pino from 'pino';
import { traceId } from './trace';

export const log = pino({ base: { svc: process.env.SERVICE }, mixin: () => ({ traceId: traceId() }) });
