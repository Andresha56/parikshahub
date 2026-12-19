// Every scenario is an automated test: the same code the scenario runner executes, against the running stack.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scenarios } from '../src/scenarios/index';
import { runScenario } from '../src/scenarios/run';

const seed = Number(process.env.SEED ?? 42);
for (const s of scenarios) {
  test(`scenario ${s.id}: ${s.title}`, { timeout: 120_000 }, async () => {
    const r = await runScenario(s.id, seed);
    assert.ok(r.ok, JSON.stringify(r.checks.filter((c) => !c.ok), null, 2));
  });
}
