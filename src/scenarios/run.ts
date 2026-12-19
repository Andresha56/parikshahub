// Scenario runner: npm run scenario -- <ids|all> [--seed N]
// Runs each scenario end to end against the running platform, injecting its faults, then prints every check.
import { Ctx } from './ctx';
import { scenarios } from './index';

export async function runScenario(id: number, seed: number) {
  const s = scenarios.find((x) => x.id === id);
  if (!s) throw new Error(`no scenario ${id}`);
  const ctx = new Ctx(seed);
  try {
    await s.run(ctx);
  } catch (err) {
    ctx.check('scenario completed without error', false, String(err));
  }
  return { scenario: s, checks: ctx.checks, ok: ctx.checks.every((c) => c.ok) };
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const seedAt = args.indexOf('--seed');
    const seed = seedAt >= 0 ? Number(args[seedAt + 1]) : 42;
    const which = args.filter((a, i) => !a.startsWith('--') && (seedAt < 0 || i !== seedAt + 1));
    const ids = !which.length || which[0] === 'all' ? scenarios.map((s) => s.id) : which.map(Number);
    let allOk = true;
    for (const id of ids) {
      const r = await runScenario(id, seed);
      allOk &&= r.ok;
      console.log(`\n${r.ok ? 'PASS' : 'FAIL'}  scenario ${id}: ${r.scenario.title}  (seed ${seed})`);
      for (const c of r.checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.ok ? '' : `\n      ${JSON.stringify(c.detail)}`}`);
    }
    process.exit(allOk ? 0 : 1);
  })();
}
