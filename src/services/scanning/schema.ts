import { integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../lib/outbox-tables';

export const batches = pgTable('batches', {
  batchId: text('batch_id').primaryKey(),
  hubId: text('hub_id').notNull(),
  manifest: jsonb('manifest').$type<{ sheetId: string; sha256: string }[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

// One row per physical sheet (its printed id). Re-uploads hit the primary key and change nothing.
export const sheets = pgTable('sheets', {
  sheetId: text('sheet_id').primaryKey(),
  batchId: text('batch_id').notNull(),
  sha256: text('sha256').notNull(),
  objectKey: text('object_key').notNull(),
  status: text('status').notNull(), // RECEIVED | READ | CORRUPT
  appNo: integer('app_no'),
  shift: integer('shift'),
  error: text('error'),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
});
