import { and, eq, sql } from 'drizzle-orm';
import { openDb } from '../../lib/db';
import { startRelay, streamOf } from '../../lib/outbox';
import { consume } from '../../lib/bus';
import { listen, makeApp } from '../../lib/http';
import { requireRole } from '../../lib/auth';
import { now, startClock } from '../../lib/clock';
import { env } from '../../lib/env';
import { contacts, deliveries, notifications, publications, revisionMembers } from './schema';
import { enqueueSend } from './notify';

async function main() {
  await startClock();
  const { db, pool } = await openDb('notification');
  await startRelay(pool, 'notification');

  await consume(db, 'notification', [streamOf('applicant'), streamOf('scoring'), streamOf('admitcard')], {
    'applicant.registered': async (tx, e) => {
      await tx.insert(contacts).values({ applicantId: e.data.applicantId, phone: e.data.phone, name: e.data.name, appNo: e.data.appNo }).onConflictDoNothing();
    },
    'result.candidate_computed': async (tx, e) => {
      await tx.insert(revisionMembers).values({ revision: e.data.revision, applicantId: e.data.applicantId }).onConflictDoNothing();
    },
    'result.publication_scheduled': async (tx, e) => {
      await tx.insert(publications).values({ revision: e.data.revision, at: new Date(e.data.at) }).onConflictDoNothing();
    },
    // A reissued admit card (photo change, centre moved): tell the candidate once.
    'admitcard.issued': async (tx, e) => {
      if (!e.data.replacesVersion) return;
      const id = `card-v${e.data.cardVersion}-${e.data.applicantId}`;
      const [c] = await tx.select({ appNo: contacts.appNo }).from(contacts).where(eq(contacts.applicantId, e.data.applicantId));
      const made = await tx.insert(notifications).values({
        id, applicantId: e.data.applicantId, firstChannel: 'sms', createdAt: now(),
        text: `ParikshaHub: application ${c?.appNo ?? ''}, your admit card has been reissued (version ${e.data.cardVersion}). Earlier versions are no longer valid.`,
      }).onConflictDoNothing().returning();
      if (made.length) return () => enqueueSend(id, 'sms');
    },
  });

  const app = makeApp();

  // Delivery receipts from the vendors. (Real vendors sign these; the simulators do not.)
  app.post('/notify/receipts', async (req, res) => {
    const [ref, channel] = String(req.body.clientRef ?? '').split(/:(?=[^:]+$)/);
    await db.update(deliveries).set({ status: 'DELIVERED', receiptAt: now() })
      .where(and(eq(deliveries.notificationId, ref), eq(deliveries.channel, channel)));
    res.json({ ok: true });
  });

  // Invariant 9 for one result revision: everyone reached on at least one channel.
  app.get('/admin/notify/revision/:rev', requireRole('admin'), async (req, res) => {
    const rev = Number(req.params.rev);
    const [r] = (await db.execute(sql`select count(*)::int members,
      count(n.id)::int notified,
      count(*) filter (where exists (select 1 from deliveries d where d.notification_id = n.id and d.status = 'DELIVERED'))::int reached,
      count(*) filter (where exists (select 1 from deliveries d where d.notification_id = n.id and d.channel = 'sms' and d.status <> 'SENDING'))::int sms_sent,
      count(*) filter (where exists (select 1 from deliveries d where d.notification_id = n.id and d.channel = 'sms' and d.status = 'DELIVERED'))::int sms_delivered,
      count(*) filter (where exists (select 1 from deliveries d where d.notification_id = n.id and d.channel = 'whatsapp'))::int via_whatsapp
      from revision_members m left join notifications n on n.id = 'result-r' || m.revision || '-' || m.applicant_id where m.revision = ${rev}`)).rows;
    res.json(r);
  });

  app.get('/admin/notify/applicant/:id', requireRole('admin'), async (req, res) => {
    const id = String(req.params.id);
    res.json(await db.select().from(deliveries).innerJoin(notifications, eq(notifications.id, deliveries.notificationId)).where(eq(notifications.applicantId, id)));
  });

  listen(app, Number(env('PORT', '4008')));
}
main();
