// The marking rules, as pure functions over versioned data (keys and stats are data, never code).

export type KeyEntry = { accept: string[]; dropped?: boolean };
export type Key = KeyEntry[]; // one entry per question
export type Score = { raw: number; correct: number; wrong: number; blank: number };

// +1 correct, -0.25 wrong, 0 blank. A dropped question gives everyone +1. Any accepted answer counts.
export function markFor(answer: string, e: KeyEntry): number {
  if (e.dropped) return 1;
  if (answer === '-') return 0;
  return e.accept.includes(answer) ? 1 : -0.25;
}

export function score(answers: string, key: Key): Score {
  const s: Score = { raw: 0, correct: 0, wrong: 0, blank: 0 };
  key.forEach((e, q) => {
    const m = markFor(answers[q], e);
    s.raw += m;
    if (m === 1) s.correct++;
    else if (m < 0) s.wrong++;
    else s.blank++;
  });
  return s; // raw is a multiple of 0.25, exact in floating point
}

export type Stats = { mean: number; sd: number; n: number };
export function stats(xs: number[]): Stats {
  const n = xs.length;
  const mean = n ? xs.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n ? Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / n) : 0; // population SD
  return { mean, sd, n };
}

export const round2 = (x: number) => Math.sign(x) * Math.round(Math.abs(x) * 100 + 1e-9) / 100;

// normalised = (raw - shift mean) / shift SD x overall SD + overall mean, rounded to 2 places.
// A shift with SD 0 (everyone equal) maps to the overall mean.
export const normalise = (raw: number, shift: Stats, overall: Stats) =>
  round2(shift.sd === 0 ? overall.mean : ((raw - shift.mean) / shift.sd) * overall.sd + overall.mean);

// Merit order: normalised desc, then fewer wrong answers, then earlier date of birth, then
// application number (so the order is total and never depends on database row order).
export type Ranked = { normalised: number; wrong: number; dob: string; appNo: number };
export const meritOrder = (a: Ranked, b: Ranked) =>
  b.normalised - a.normalised || a.wrong - b.wrong || (a.dob < b.dob ? -1 : a.dob > b.dob ? 1 : 0) || a.appNo - b.appNo;

// Why a candidate's marks changed between two key versions: only the questions whose key changed.
export function explain(answers: string, oldKey: Key, newKey: Key) {
  const changes = [];
  for (let q = 0; q < newKey.length; q++) {
    if (JSON.stringify(oldKey[q]) === JSON.stringify(newKey[q])) continue;
    const before = markFor(answers[q], oldKey[q]);
    const after = markFor(answers[q], newKey[q]);
    changes.push({
      question: q + 1, yourAnswer: answers[q] === '-' ? 'blank' : answers[q],
      before: { accepted: oldKey[q].accept, dropped: !!oldKey[q].dropped, mark: before },
      after: { accepted: newKey[q].accept, dropped: !!newKey[q].dropped, mark: after },
      delta: after - before,
    });
  }
  return changes;
}
