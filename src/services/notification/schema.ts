import { integer, pgTable, primaryKey, text, timestamp, uuid, boolean } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../lib/outbox-tables';

export const contacts = pgTable('contacts', {
  applicantId: uuid('applicant_id').primaryKey(),
  phone: text('phone'),
  name: text('name'),
  appNo: integer('app_no'),
});

// Who is in each result revision (from result events), and when each publication goes live.
export const revisionMembers = pgTable('revision_members', {
  revision: integer('revision').notNull(),
  applicantId: uuid('applicant_id').notNull(),
}, (t) => [primaryKey({ columns: [t.revision, t.applicantId] })]);

export const publications = pgTable('publications', {
  revision: integer('revision').primaryKey(),
  at: timestamp('at', { withTimezone: true }).notNull(),
  dispatched: boolean('dispatched').notNull().default(false),
});

// One row per message we mean to send (e.g. result-r3-<applicant>, card-v2-<applicant>).
export const notifications = pgTable('notifications', {
  id: text('id').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  text: text('text').notNull(),
  firstChannel: text('first_channel').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

// Invariant 9: the primary key means a notification goes out at most once per channel.
export const deliveries = pgTable('deliveries', {
  notificationId: text('notification_id').notNull(),
  channel: text('channel').notNull(), // sms | whatsapp
  status: text('status').notNull(), // SENT | DELIVERED
  sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
  receiptAt: timestamp('receipt_at', { withTimezone: true }),
}, (t) => [primaryKey({ columns: [t.notificationId, t.channel] })]);
