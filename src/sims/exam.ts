import { createHash } from 'node:crypto';

// Deterministic demo exam: the "true" answers of each shift's paper, and how a candidate marked it.
const h = (s: string) => createHash('sha256').update(s).digest().readUInt32BE(0) / 2 ** 32;

export const trueAnswer = (shift: number, q: number) => 'ABCD'[Math.floor(h(`key:${shift}:${q}`) * 4)];
export const trueKey = (shift: number) => Array.from({ length: 150 }, (_, q) => trueAnswer(shift, q)).join('');

// Each candidate has an ability; each question is right, wrong or blank accordingly.
export function markedAnswers(seed: number, appNo: number, shift: number) {
  const ability = 0.35 + 0.55 * h(`ability:${seed}:${appNo}`);
  return Array.from({ length: 150 }, (_, q) => {
    const r = h(`ans:${seed}:${appNo}:${q}`);
    if (r < 0.08) return '-';
    if (r < 0.08 + ability * 0.92) return trueAnswer(shift, q);
    const wrong = 'ABCD'.replace(trueAnswer(shift, q), '');
    return wrong[Math.floor(h(`w:${seed}:${appNo}:${q}`) * 3)];
  }).join('');
}
