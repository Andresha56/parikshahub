import { and, eq, lte } from 'drizzle-orm';
import { openDb } from '../../lib/db';
import { now, startClock } from '../../lib/clock';
import { work } from '../../lib/queue';
import { log } from '../../lib/log';
import { contacts, notifications, publications, revisionMembers } from './schema';
import { CHANNELS, Channel, enqueueSend, fallbackSweep, send } from './notify';

const SMS_RATE = Number(process.env.SMS_RATE ?? 90); // under the vendor's 100/s
// How many result SMS fit in the 30-minute window at that rate (with 10% headroom). Everyone beyond
// that goes to WhatsApp first: 9 lakh SMS at 100/s would take 2.5 hours.
const SMS_WINDOW_CAPACITY = Number(process.env.SMS_WINDOW_CAPACITY ?? Math.floor(SMS_RATE * 1800 * 0.9));
const RECEIPT_WINDOW_MS = Number(process.env.RECEIPT_WINDOW_MS ?? 60_000);

async function main() {
  await startClock();
  const { db } = await openDb('notification');

  // Back-pressure: BullMQ's limiter holds jobs in the queue so we never exceed the vendor's rate.
  // 9 per 100 ms: averages 90/s and never more than 99 in any sliding second (a 1 s fixed window
  // could put up to 2x its limit into one sliding second at a window boundary).
  work<{ notificationId: string; channel: Channel }>(CHANNELS.sms, (j) => send(db, j.data.notificationId, 'sms'), 20, { max: Math.floor(SMS_RATE / 10), duration: 100 });
  work<{ notificationId: string; channel: Channel }>(CHANNELS.whatsapp, (j) => send(db, j.data.notificationId, 'whatsapp'), 50, { max: 1000, duration: 1000 });

  // When a publication's minute arrives, create one result notification per candidate and queue it.
  const dispatch = async () => {
    const due = await db.select().from(publications).where(and(eq(publications.dispatched, false), lte(publications.at, now())));
    for (const p of due) {
      const members = await db.select({ id: revisionMembers.applicantId, appNo: contacts.appNo }).from(revisionMembers)
        .leftJoin(contacts, eq(contacts.applicantId, revisionMembers.applicantId)).where(eq(revisionMembers.revision, p.revision));
      for (let i = 0; i < members.length; i += 2000) {
        const rows = members.slice(i, i + 2000).map((m, k) => ({
          id: `result-r${p.revision}-${m.id}`, applicantId: m.id, createdAt: now(),
          firstChannel: i + k < SMS_WINDOW_CAPACITY ? 'sms' : 'whatsapp',
          text: `ParikshaHub: application ${m.appNo ?? ''}, results are published (revision ${p.revision}). Log in to see your marks.`,
        }));
        await db.insert(notifications).values(rows).onConflictDoNothing();
        for (const r of rows) await enqueueSend(r.id, r.firstChannel as Channel);
      }
      await db.update(publications).set({ dispatched: true }).where(eq(publications.revision, p.revision));
      log.info({ revision: p.revision, members: members.length }, 'result notifications queued');
    }
    const fell = await fallbackSweep(db, RECEIPT_WINDOW_MS);
    if (fell) log.info({ count: fell }, 'unconfirmed SMS: falling back to WhatsApp');
  };
  const loop = () => dispatch().catch((err) => log.error({ err }, 'dispatch failed')).finally(() => setTimeout(loop, 1000));
  loop();
  log.info('notification worker started');
}
main();
