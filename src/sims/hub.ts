// Scanning-hub simulator: builds answer-sheet images for candidates and uploads them in batches.
// Fault switches per upload: breakAfter (connection drops after N sheets), corrupt (N unreadable images),
// unreadable (N sheets with a '?' mark). The same batch can be uploaded twice on purpose.
import express from 'express';
import { signToken } from '../lib/auth';
import { encodeSheet, sha256 } from '../services/scanning/sheet';
import { markedAnswers } from './exam';

const scanning = process.env.SCANNING_URL ?? 'http://127.0.0.1:4005';
const auth = { authorization: `Bearer ${signToken({ sub: 'hub-sim', role: 'scanner' })}` };
type Sheet = { sheetId: string; img: Buffer };
const batches = new Map<string, Sheet[]>();

function buildBatch(b: { batchId: string; seed: number; shift: number; appNos: number[]; corrupt?: number; unreadable?: number }) {
  return b.appNos.map((appNo, i): Sheet => {
    const sheetId = `S${b.shift}-${appNo}`;
    if (i < (b.corrupt ?? 0)) return { sheetId, img: Buffer.from(`\x89garbage-${sheetId}-${'\0'.repeat(32)}`) };
    let answers = markedAnswers(b.seed, appNo, b.shift);
    if (i < (b.corrupt ?? 0) + (b.unreadable ?? 0)) answers = '?' + answers.slice(1);
    return { sheetId, img: encodeSheet({ sheetId, appNo, shift: b.shift, answers }) };
  });
}

async function send(batchId: string, hubId: string, breakAfter = Infinity) {
  const sheets = batches.get(batchId)!;
  const status = await (await fetch(`${scanning}/scan/batches/${batchId}`, {
    method: 'PUT', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ hubId, sheets: sheets.map((s) => ({ sheetId: s.sheetId, sha256: sha256(s.img) })) }),
  })).json();
  const missing = new Set<string>(status.missing);
  const todo = sheets.filter((s) => missing.has(s.sheetId));
  const cut = Math.min(todo.length, breakAfter);
  const put = async (s: Sheet) => {
    const r = await fetch(`${scanning}/scan/batches/${batchId}/sheets/${s.sheetId}`, {
      method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream' }, body: new Uint8Array(s.img),
    });
    if (!r.ok) throw new Error(`upload ${s.sheetId} failed: ${r.status}`);
  };
  for (let i = 0; i < cut; i += 16) await Promise.all(todo.slice(i, Math.min(i + 16, cut)).map(put)); // 16 uploads in flight
  return { sent: cut, stoppedEarly: cut < todo.length };
}

const app = express();
app.use(express.json({ limit: '10mb' }));

app.post('/admin/upload', async (req, res) => {
  const b = req.body;
  if (!batches.has(b.batchId)) batches.set(b.batchId, buildBatch(b));
  res.json({ batchId: b.batchId, total: batches.get(b.batchId)!.length, ...(await send(b.batchId, b.hubId ?? 'hub-1', b.breakAfter)) });
});
// Resume a broken upload: asks the platform what is missing and sends only that.
app.post('/admin/resume', async (req, res) => {
  if (!batches.has(req.body.batchId)) return void res.status(404).json({ error: 'unknown batch' });
  res.json(await send(req.body.batchId, req.body.hubId ?? 'hub-1'));
});
app.get('/health', (_req, res) => { res.json({ ok: true }); });
app.listen(Number(process.env.PORT ?? 4101), () => console.log('hub simulator listening'));
