import { bigserial, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Kept free of side effects so drizzle-kit can import service schemas without connecting anywhere.
// Transactional outbox: a service writes its state change and the event in one DB transaction.
// A relay later copies unpublished rows to the broker, so state and announced events never disagree.
// The outbox is never trimmed: it is the service's own history, used for replay and rebuilds.
export const outbox = pgTable('outbox', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  id: uuid('id').notNull().unique(),
  type: text('type').notNull(),
  version: integer('version').notNull(),
  data: jsonb('data').notNull(),
  traceId: text('trace_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
}, (t) => [index('outbox_unpublished').on(t.seq).where(sql`published_at is null`)]);

// Inbox: ids of events this service has consumed. Makes every consumer idempotent.
export const inbox = pgTable('inbox', {
  eventId: uuid('event_id').primaryKey(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }).notNull().defaultNow(),
});

