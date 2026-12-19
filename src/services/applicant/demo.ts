import { createHash } from 'node:crypto';

// Deterministic demo applicant number `i` for a seed: same inputs, same person, every time.
export function demoApplicant(seed: number, i: number) {
  const h = createHash('sha256').update(`${seed}:${i}`).digest();
  const n = (k: number) => h.readUInt32BE(k * 4) / 2 ** 32;
  const first = 1 + Math.floor(n(0) * 30);
  const prefs = [first];
  for (let k = 1; prefs.length < 3; k++) {
    const d = 1 + Math.floor(n(k) * 30);
    prefs.push(prefs.includes(d) ? (((prefs.at(-1)! + k) % 30) + 1) : d);
    if (new Set(prefs).size !== prefs.length) prefs.pop();
  }
  const access = n(4);
  const id = [h.subarray(16, 20), h.subarray(20, 22), h.subarray(22, 24), h.subarray(24, 26), h.subarray(26, 32)]
    .map((b) => b.toString('hex')).join('-');
  return {
    id,
    idempotencyKey: `demo-${seed}-${i}`,
    name: `Demo Candidate ${seed}-${i}`,
    dob: `${1985 + Math.floor(n(5) * 20)}-${String(1 + Math.floor(n(6) * 12)).padStart(2, '0')}-${String(1 + Math.floor(n(7) * 28)).padStart(2, '0')}`,
    phone: String(7000000000 + (h.readUInt32BE(8) % 2999999999)),
    districtPrefs: prefs,
    needsGroundFloor: access < 0.02,
    needsScribe: access < 0.003,
    feeWaiver: true,
    // Spread over the 30-day application window; ties are possible and broken by appNo.
    appliedAt: new Date(Date.UTC(2026, 8, 1) + Math.floor(n(1) * 30 * 86400) * 1000),
    feeStatus: 'WAIVED',
  };
}
