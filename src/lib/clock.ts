import { redis } from './redis';

// Time the system can be told: every service reads a shared offset from Redis.
// Tests move it with setClock/advanceClock instead of waiting.
let offset = 0;
export const now = () => new Date(Date.now() + offset);

export async function startClock() {
  const tick = async () => { offset = Number((await redis.get('clock:offset_ms')) ?? 0); };
  await tick();
  setInterval(() => tick().catch(() => {}), 200).unref();
}
export async function setClock(iso: string) {
  await redis.set('clock:offset_ms', String(new Date(iso).getTime() - Date.now()));
}
export async function advanceClock(ms: number) {
  await redis.incrby('clock:offset_ms', ms);
}
