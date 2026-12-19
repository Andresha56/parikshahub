// Shared helpers for scenarios: talks to the running platform only through its HTTP interfaces.
import { randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';
import { signToken } from '../lib/auth';

export const urls = {
  applicant: process.env.APPLICANT_URL ?? 'http://127.0.0.1:4001',
  payments: process.env.PAYMENTS_URL ?? 'http://127.0.0.1:4002',
  allocation: process.env.ALLOCATION_URL ?? 'http://127.0.0.1:4003',
  admitcard: process.env.ADMITCARD_URL ?? 'http://127.0.0.1:4004',
  scanning: process.env.SCANNING_URL ?? 'http://127.0.0.1:4005',
  hub: process.env.HUB_URL ?? 'http://127.0.0.1:4101',
  scoring: process.env.SCORING_URL ?? 'http://127.0.0.1:4006',
  results: process.env.RESULTS_URL ?? 'http://127.0.0.1:4007',
  notify: process.env.NOTIFY_URL ?? 'http://127.0.0.1:4008',
  sms: process.env.SMS_URL ?? 'http://127.0.0.1:4102',
  whatsapp: process.env.WHATSAPP_URL ?? 'http://127.0.0.1:4103',
  gateway: process.env.GATEWAY_URL ?? 'http://127.0.0.1:4100',
};
export const adminToken = () => signToken({ sub: 'scenario-runner', role: 'admin' });

export type Res = { status: number; body: any };
export async function http(method: string, url: string, body?: unknown, token?: string, headers: Record<string, string> = {}): Promise<Res> {
  const r = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

// Deterministic random numbers from a seed (mulberry32), so a scenario run can be repeated exactly.
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Ctx {
  checks: { name: string; ok: boolean; detail?: unknown }[] = [];
  rand: () => number;
  constructor(public seed: number) { this.rand = rng(seed); }

  check(name: string, ok: boolean, detail?: unknown) { this.checks.push({ name, ok, detail: ok ? undefined : detail }); }

  async advanceClock(ms: number) {
    await http('POST', `${urls.applicant}/admin/clock`, { advanceMs: ms }, adminToken());
    await new Promise((r) => setTimeout(r, 400)); // services refresh the clock every 200 ms
  }

  async registerApplicant(over: Record<string, unknown> = {}) {
    const d = [1, 2, 3].map(() => 1 + Math.floor(this.rand() * 30));
    const prefs = [...new Set(d)];
    while (prefs.length < 3) prefs.push(((prefs.at(-1)! % 30) + 1));
    const body = {
      name: `Candidate ${Math.floor(this.rand() * 1e6)}`,
      dob: `199${Math.floor(this.rand() * 10)}-0${1 + Math.floor(this.rand() * 9)}-1${Math.floor(this.rand() * 9)}`,
      phone: String(9000000000 + (parseInt(randomUUID().slice(0, 8), 16) % 999999999)), // unique per registration
      districtPrefs: prefs, ...over,
    };
    const r = await http('POST', `${urls.applicant}/applicants`, body, undefined, { 'idempotency-key': randomUUID() });
    if (r.status !== 201) throw new Error(`register failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as { applicantId: string; token: string };
  }
}

export type Scenario = { id: number; title: string; run: (ctx: Ctx) => Promise<void> };

// Chaos: stop or start every container of a compose service (needs the Docker socket).
export function dockerService(action: 'stop' | 'start', service: string) {
  const ids = execSync(`docker ps -aq --filter label=com.docker.compose.project=parikshahub --filter label=com.docker.compose.service=${service}`)
    .toString().split('\n').filter(Boolean);
  if (ids.length) execSync(`docker ${action} ${ids.join(' ')}`);
  return ids.length;
}
