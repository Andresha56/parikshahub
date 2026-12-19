import { createHmac } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../lib/db';
import { emit } from '../../lib/outbox';
import { now } from '../../lib/clock';
import { enqueue } from '../../lib/queue';
import { putObject } from '../../lib/s3';
import { env } from '../../lib/env';
import { cards } from './schema';
import { renderCardPdf } from './pdf';

export const CARD_QUEUE = 'admitcard.generate';
export const URGENT = 1;
export const BULK = 10;

export const staleSql = sql`${cards.seatVersion} is not null and (${cards.cardVersion} = 0
  or ${cards.genSeatVersion} is distinct from ${cards.seatVersion} or ${cards.genPhotoVersion} is distinct from ${cards.photoVersion})`;

// QR payload: applicant id + card version, signed. Verification compares the version with the current
// one, so a replaced or withdrawn card reads INVALID everywhere its QR is scanned.
const mac = (p: string) => createHmac('sha256', env('AUTH_SECRET', 'dev-only-secret')).update(`qr:${p}`).digest('base64url').slice(0, 22);
export const qrToken = (applicantId: string, v: number) => `${applicantId}.${v}.${mac(`${applicantId}.${v}`)}`;
export function readQr(t: string) {
  const [id, v, m] = t.split('.');
  return id && v && m === mac(`${id}.${v}`) ? { applicantId: id, cardVersion: Number(v) } : null;
}

// Urgent single-card job (photo change, reissue). Priority 1 is served before any bulk chunk.
export const enqueueUrgent = (applicantId: string, tag: string) =>
  enqueue(CARD_QUEUE, { ids: [applicantId] }, { jobId: `one-${applicantId}-${tag}`, priority: URGENT });

// Generate one card if (and only if) it is stale. Object key is deterministic per version, and the
// row is updated only if nobody else got there first, so a crash or a second worker cannot produce a
// gap or a second card for the same version.
export async function generateCard(db: Db, applicantId: string): Promise<boolean> {
  const [c] = await db.select().from(cards).where(and(eq(cards.applicantId, applicantId), staleSql));
  if (!c) return false;
  const v = c.cardVersion + 1;
  const key = `cards/${applicantId}/v${v}.pdf`;
  const pdf = renderCardPdf([
    `Name: ${c.name ?? '-'}`,
    `Application no: ${c.appNo ?? '-'}`,
    `Centre: ${c.centreName} (district ${c.district})`,
    `Shift: ${c.shift}    Seat: ${c.seatNo}`,
    `Photo: version ${c.photoVersion} ${c.photoKey ?? '(on file)'}`,
    `Card version: ${v}`,
    `Verify: ${env('PUBLIC_URL', 'http://localhost:4004')}/verify/${qrToken(applicantId, v)}`,
  ], qrToken(applicantId, v));
  await putObject(key, pdf, 'application/pdf');
  return db.transaction(async (tx) => {
    const done = await tx.update(cards).set({
      cardVersion: v, genSeatVersion: c.seatVersion, genPhotoVersion: c.photoVersion, objectKey: key, generatedAt: now(),
    }).where(and(eq(cards.applicantId, applicantId), eq(cards.cardVersion, c.cardVersion))).returning();
    if (!done.length) return false;
    await emit(tx, 'admitcard.issued', 1, { applicantId, cardVersion: v, replacesVersion: c.cardVersion || null, centreId: c.centreId, shift: c.shift });
    return true;
  });
}
