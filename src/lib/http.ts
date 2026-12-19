import express, { ErrorRequestHandler } from 'express';
import { randomUUID } from 'node:crypto';
import { withTrace } from './trace';
import { log } from './log';
import { requireRole } from './auth';
import { advanceClock, now, setClock } from './clock';

export function makeApp() {
  const app = express();
  // Keep the raw body: webhook signatures are computed over the exact bytes received.
  app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
  app.use((req, res, next) => {
    const id = req.header('x-trace-id') || randomUUID();
    res.setHeader('x-trace-id', id);
    withTrace(id, next);
  });
  app.get('/health', (_req, res) => { res.json({ ok: true, now: now() }); });
  app.get('/admin/clock', (_req, res) => { res.json({ now: now() }); });
  app.post('/admin/clock', requireRole('admin'), async (req, res) => {
    if (req.body.at) await setClock(req.body.at);
    if (req.body.advanceMs) await advanceClock(Number(req.body.advanceMs));
    res.json({ ok: true });
  });
  return app;
}

export function listen(app: express.Express, port: number) {
  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err?.name === 'ZodError') return void res.status(400).json({ error: 'invalid', issues: err.issues });
    log.error({ err }, 'request failed');
    res.status(500).json({ error: 'internal' });
  };
  app.use(onError);
  app.listen(port, () => log.info({ port }, 'listening'));
}
