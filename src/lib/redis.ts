import { Redis } from 'ioredis';
import { env } from './env';

export const redisUrl = env('REDIS_URL', 'redis://127.0.0.1:6390');
// maxRetriesPerRequest:null is required by BullMQ workers and blocking stream reads.
export const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
export const newRedis = () => new Redis(redisUrl, { maxRetriesPerRequest: null });
