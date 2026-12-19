// Runs the whole platform as local processes (no Docker), for fast iteration and tests.
// The Docker Compose file runs the very same entry points.
import { spawn } from 'node:child_process';

const pg = process.env.PG_BASE ?? 'postgres://or@localhost:5432';
const common = {
  REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6390',
  AUTH_SECRET: 'dev-only-secret',
  GATEWAY_SECRET: 'gw-dev-secret',
  GATEWAY_URL: 'http://127.0.0.1:4100',
  GATEWAY_PUBLIC_URL: 'http://127.0.0.1:4100',
  PAYMENTS_PUBLIC_URL: 'http://127.0.0.1:4002',
  SMS_URL: 'http://127.0.0.1:4102',
  WHATSAPP_URL: 'http://127.0.0.1:4103',
  NOTIFY_PUBLIC_URL: 'http://127.0.0.1:4008',
};
const procs: [string, string, Record<string, string>][] = [
  ['sim-gateway', 'src/sims/gateway.ts', { PORT: '4100' }],
  ['applicant', 'src/services/applicant/main.ts', { PORT: '4001', DATABASE_URL: `${pg}/pk_applicant` }],
  ['payments', 'src/services/payments/main.ts', { PORT: '4002', DATABASE_URL: `${pg}/pk_payments` }],
  ['payments-worker', 'src/services/payments/worker.ts', { DATABASE_URL: `${pg}/pk_payments` }],
  ['allocation', 'src/services/allocation/main.ts', { PORT: '4003', DATABASE_URL: `${pg}/pk_allocation` }],
  ['admitcard', 'src/services/admitcard/main.ts', { PORT: '4004', DATABASE_URL: `${pg}/pk_admitcard` }],
  ['admitcard-worker', 'src/services/admitcard/worker.ts', { DATABASE_URL: `${pg}/pk_admitcard` }],
  ['scanning', 'src/services/scanning/main.ts', { PORT: '4005', DATABASE_URL: `${pg}/pk_scanning` }],
  ['scanning-worker', 'src/services/scanning/worker.ts', { DATABASE_URL: `${pg}/pk_scanning` }],
  ['sim-hub', 'src/sims/hub.ts', { PORT: '4101' }],
  ['scoring', 'src/services/scoring/main.ts', { PORT: '4006', DATABASE_URL: `${pg}/pk_scoring` }],
  ['scoring-worker', 'src/services/scoring/worker.ts', { DATABASE_URL: `${pg}/pk_scoring` }],
  ['results-read', 'src/services/results/main.ts', { PORT: '4007' }],
  ['notification', 'src/services/notification/main.ts', { PORT: '4008', DATABASE_URL: `${pg}/pk_notification` }],
  ['notification-worker', 'src/services/notification/worker.ts', { DATABASE_URL: `${pg}/pk_notification` }],
  ['sim-sms', 'src/sims/messaging.ts', { PORT: '4102', CHANNEL: 'sms' }],
  ['sim-whatsapp', 'src/sims/messaging.ts', { PORT: '4103', CHANNEL: 'whatsapp' }],
  ['allocation-worker', 'src/services/allocation/worker.ts', { DATABASE_URL: `${pg}/pk_allocation` }],
];
for (const [name, file, extra] of procs) {
  const p = spawn('npx', ['tsx', file], { env: { ...process.env, ...common, ...extra, SERVICE: name }, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = (b: Buffer) => b.toString().trimEnd().split('\n').forEach((l) => console.log(`[${name}] ${l}`));
  p.stdout.on('data', tag);
  p.stderr.on('data', tag);
  p.on('exit', (c) => console.log(`[${name}] exited ${c}`));
}
