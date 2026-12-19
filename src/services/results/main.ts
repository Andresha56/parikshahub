// Results read model. Serves result lookups and nothing else, from Redis only, so it keeps working at
// peak with the scoring services stopped. Built from scoring's events and rebuildable by replaying them.
//
// Keys:  res:<revision>            hash applicantId -> result JSON
//        rev:meta                  hash revision -> revision summary
//        pub:schedule              list of publication events (JSON), in order
import { consume } from '../../lib/bus';
import { listen, makeApp } from '../../lib/http';
import { requireRole } from '../../lib/auth';
import { now, startClock } from '../../lib/clock';
import { redis } from '../../lib/redis';
import { streamOf } from '../../lib/outbox';
import { env } from '../../lib/env';

const GROUP = 'results-read';

type Pub = { revision: number; at: string; reason: string; candidates: number };

// The revision live right now: the latest scheduled one whose minute has come and whose data is fully
// loaded. Everyone asks the same question of the same clock, so everyone flips at the same minute.
async function livePublications(): Promise<Pub[]> {
  const all = (await redis.lrange('pub:schedule', 0, -1)).map((p) => JSON.parse(p) as Pub);
  const t = now().getTime();
  const live: Pub[] = [];
  for (const p of all) {
    if (new Date(p.at).getTime() > t) continue;
    if ((await redis.hlen(`res:${p.revision}`)) < p.candidates) continue; // not fully loaded: never show a partial revision
    if (!live.some((x) => x.revision === p.revision)) live.push(p);
  }
  return live.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
}

async function main() {
  await startClock();
  await consume(null, GROUP, [streamOf('scoring')], {
    'result.candidate_computed': async (_tx, e) => { await redis.hset(`res:${e.data.revision}`, e.data.applicantId, JSON.stringify(e.data)); },
    'result.revision_computed': async (_tx, e) => { await redis.hset('rev:meta', String(e.data.revision), JSON.stringify(e.data)); },
    'result.publication_scheduled': async (_tx, e) => {
      const p = JSON.stringify({ revision: e.data.revision, at: e.data.at, reason: e.data.reason, candidates: e.data.candidates });
      const list = await redis.lrange('pub:schedule', 0, -1);
      if (!list.includes(p)) await redis.rpush('pub:schedule', p); // idempotent on redelivery
    },
  });

  const app = makeApp();

  // A candidate's result: the live revision, plus every earlier published revision with its reason and
  // what changed, so a correction is never silent.
  app.get('/results/me', requireRole('candidate'), async (_req, res) => {
    const live = await livePublications();
    if (!live.length) {
      const next = (await redis.lrange('pub:schedule', 0, -1)).map((p) => JSON.parse(p).at).sort()[0];
      return void res.status(425).json({ error: 'results are not published yet', publishesAt: next ?? null });
    }
    const id = res.locals.user.sub;
    const history = [];
    for (const p of live) {
      const r = await redis.hget(`res:${p.revision}`, id);
      history.push({ revision: p.revision, publishedAt: p.at, reason: p.reason, result: r ? JSON.parse(r) : null });
    }
    const current = history.at(-1)!;
    if (!current.result) return void res.status(404).json({ error: 'no result for this candidate (absent or not scored)', revision: current.revision });
    res.json({ current, revisions: history });
  });

  // Staff preview of any computed revision before it is published.
  app.get('/admin/results/:revision/:applicantId', requireRole('admin'), async (req, res) => {
    const r = await redis.hget(`res:${req.params.revision}`, String(req.params.applicantId));
    if (!r) return void res.status(404).json({ error: 'not found' });
    res.json(JSON.parse(r));
  });

  app.get('/admin/results/status', requireRole('admin'), async (_req, res) => {
    const meta = Object.values(await redis.hgetall('rev:meta')).map((m) => JSON.parse(m));
    const loaded = Object.fromEntries(await Promise.all(meta.map(async (m) => [m.revision, await redis.hlen(`res:${m.revision}`)])));
    res.json({ revisions: meta, loaded, schedule: (await redis.lrange('pub:schedule', 0, -1)).map((p) => JSON.parse(p)), live: (await livePublications()).map((p) => p.revision) });
  });

  // Rebuild the whole read model from the event history (scoring's stream).
  app.post('/admin/results/rebuild', requireRole('admin'), async (_req, res) => {
    const keys = await redis.keys('res:*');
    if (keys.length) await redis.del(...keys);
    await redis.del('rev:meta', 'pub:schedule');
    await redis.xgroup('SETID', streamOf('scoring'), GROUP, '0');
    res.json({ ok: true, note: 'replaying scoring events from the beginning' });
  });

  listen(app, Number(env('PORT', '4007')));
}
main();
