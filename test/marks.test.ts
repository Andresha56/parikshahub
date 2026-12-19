import { test } from 'node:test';
import assert from 'node:assert/strict';
import { explain, meritOrder, normalise, score, stats } from '../src/services/scoring/marks';

const key = [{ accept: ['A'] }, { accept: ['B', 'C'] }, { accept: ['D'], dropped: true }, { accept: ['A'] }];

test('marking: +1 / -0.25 / 0, dropped gives +1, multiple correct answers accepted', () => {
  assert.deepEqual(score('AC-B', key), { raw: 1 + 1 + 1 - 0.25, correct: 3, wrong: 1, blank: 0 });
  assert.deepEqual(score('----', key), { raw: 1, correct: 1, wrong: 0, blank: 3 });
});

test('normalisation formula and rounding', () => {
  const shift = stats([10, 20, 30]);
  const overall = stats([10, 20, 30, 40, 50]);
  assert.equal(normalise(30, shift, overall), Math.round((((30 - 20) / shift.sd) * overall.sd + 30) * 100) / 100);
  assert.equal(normalise(5, { mean: 5, sd: 0, n: 3 }, overall), 30);
});

test('ties: fewer wrong answers, then earlier date of birth, then application number', () => {
  const rows = [
    { normalised: 50, wrong: 3, dob: '1990-01-01', appNo: 1 },
    { normalised: 50, wrong: 2, dob: '1995-01-01', appNo: 2 },
    { normalised: 50, wrong: 2, dob: '1991-01-01', appNo: 3 },
    { normalised: 60, wrong: 9, dob: '2000-01-01', appNo: 4 },
  ].sort(meritOrder);
  assert.deepEqual(rows.map((r) => r.appNo), [4, 3, 2, 1]);
});

test('explain lists only changed questions, and the deltas add up to the change in marks', () => {
  const revised = [{ accept: ['B'] }, { accept: ['B', 'C'] }, { accept: ['D'], dropped: true }, { accept: ['A'], dropped: true }];
  const ch = explain('AC-B', key, revised);
  assert.deepEqual(ch.map((c) => c.question), [1, 4]);
  assert.equal(ch.reduce((s, c) => s + c.delta, 0), score('AC-B', revised).raw - score('AC-B', key).raw);
});
