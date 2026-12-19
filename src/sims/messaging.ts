// Messaging vendor simulator, run twice: CHANNEL=sms and CHANNEL=whatsapp.
// SMS: 100 msgs/s limit (429 above it), silently drops ~2% (accepts, never delivers, no receipt).
// WhatsApp: reliable, receipts arrive late. Messages are deduplicated on the sender's clientRef,
// and every accepted message is counted so the runner can prove nobody got the same one twice.
import express from 'express';
import { createHash } from 'node:crypto';

const channel = process.env.CHANNEL ?? 'sms';
const defaults = channel === 'sms'
  ? { ratePerSec: 100, dropRate: 0.02, receiptDelayMs: 300, seed: 1 }
  : { ratePerSec: 2000, dropRate: 0, receiptDelayMs: 4000, seed: 1 };
let faults = { ...defaults };
const accepted = new Map<string, { to: string; text: string; delivered: boolean }>();
const perPhoneText = new Map<string, number>();
let rejected429 = 0;
let window: number[] = [];

const dropped = (ref: string) => createHash('sha256').update(`${faults.seed}:${ref}`).digest().readUInt32BE(0) / 2 ** 32 < faults.dropRate;

const app = express();
app.use(express.json());

app.post('/send', (req, res) => {
  const { clientRef, to, text, receiptUrl } = req.body;
  const t = Date.now();
  window = window.filter((x) => t - x < 1000);
  if (window.length >= faults.ratePerSec) { rejected429++; return void res.status(429).json({ error: 'rate limit' }); }
  window.push(t);
  if (accepted.has(clientRef)) return void res.json({ clientRef, duplicate: true });
  const willDeliver = !dropped(clientRef);
  accepted.set(clientRef, { to, text, delivered: willDeliver });
  perPhoneText.set(`${to}|${text}`, (perPhoneText.get(`${to}|${text}`) ?? 0) + 1);
  if (willDeliver) {
    setTimeout(() => fetch(receiptUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientRef, channel, status: 'DELIVERED' }) }).catch(() => {}), faults.receiptDelayMs);
  }
  res.json({ clientRef, accepted: true });
});

app.post('/admin/faults', (req, res) => { faults = { ...defaults, ...req.body }; res.json(faults); });
app.get('/admin/stats', (_req, res) => {
  const all = [...accepted.values()];
  res.json({
    channel, accepted: all.length, delivered: all.filter((m) => m.delivered).length, droppedSilently: all.filter((m) => !m.delivered).length,
    rejected429, sameMessageTwiceToSamePhone: [...perPhoneText.values()].filter((n) => n > 1).length,
  });
});
app.get('/admin/messages', (req, res) => {
  const refs = new Set(String(req.query.refs ?? '').split(','));
  res.json([...accepted].filter(([r]) => refs.has(r)).map(([clientRef, m]) => ({ clientRef, ...m })));
});
app.get('/health', (_req, res) => { res.json({ ok: true }); });
app.listen(Number(process.env.PORT ?? 4102), () => console.log(`${channel} simulator listening`));
