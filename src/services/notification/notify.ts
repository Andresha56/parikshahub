import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../lib/db';
import { now } from '../../lib/clock';
import { enqueue } from '../../lib/queue';
import { env } from '../../lib/env';
import { contacts, deliveries, notifications } from './schema';

export const CHANNELS = { sms: 'notify.sms', whatsapp: 'notify.whatsapp' } as const;
export type Channel = keyof typeof CHANNELS;

// Priority 1: results at the publication minute (30-minute target). 2: everything else (card reissues).
export const enqueueSend = (notificationId: string, channel: Channel) =>
  enqueue(CHANNELS[channel], { notificationId, channel }, {
    jobId: `${channel}-${notificationId}`, priority: notificationId.startsWith('result-') ? 1 : 2,
    attempts: 20, backoff: { type: 'exponential', delay: 500 },
  });

// Send one notification on one channel, at most once. The delivery row is claimed first (SENDING);
// a retry after a crash re-sends with the same clientRef, which the vendor deduplicates.
export async function send(db: Db, notificationId: string, channel: Channel) {
  await db.insert(deliveries).values({ notificationId, channel, status: 'SENDING', sentAt: now() }).onConflictDoNothing();
  const [d] = await db.select().from(deliveries).where(and(eq(deliveries.notificationId, notificationId), eq(deliveries.channel, channel)));
  if (d.status !== 'SENDING') return;
  const [n] = await db.select({ text: notifications.text, phone: contacts.phone }).from(notifications)
    .leftJoin(contacts, eq(contacts.applicantId, notifications.applicantId)).where(eq(notifications.id, notificationId));
  if (!n?.phone) throw new Error('no phone number yet');
  const r = await fetch(`${env(channel === 'sms' ? 'SMS_URL' : 'WHATSAPP_URL')}/send`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ clientRef: `${notificationId}:${channel}`, to: n.phone, text: n.text, receiptUrl: `${env('NOTIFY_PUBLIC_URL')}/notify/receipts` }),
  });
  if (!r.ok) throw new Error(`${channel} vendor answered ${r.status}`); // 429 => back off and retry
  await db.update(deliveries).set({ status: 'SENT', sentAt: now() })
    .where(and(eq(deliveries.notificationId, notificationId), eq(deliveries.channel, channel), eq(deliveries.status, 'SENDING')));
}

// SMS sent but never confirmed within the window: reach the candidate on WhatsApp instead.
export async function fallbackSweep(db: Db, windowMs: number) {
  const rows = (await db.execute(sql`select d.notification_id from deliveries d where d.channel = 'sms' and d.status = 'SENT'
    and d.sent_at < ${new Date(now().getTime() - windowMs)} and not exists (select 1 from deliveries w where w.notification_id = d.notification_id and w.channel = 'whatsapp')
    limit 5000`)).rows as { notification_id: string }[];
  for (const r of rows) await enqueueSend(r.notification_id, 'whatsapp');
  return rows.length;
}
