import { boolean, date, integer, pgTable, serial, text, timestamp, uuid } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../lib/outbox-tables';

export const applicants = pgTable('applicants', {
  id: uuid('id').primaryKey(),
  appNo: serial('app_no').notNull().unique(),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  name: text('name').notNull(),
  dob: date('dob').notNull(),
  phone: text('phone').notNull(),
  districtPrefs: integer('district_prefs').array().notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
  needsScribe: boolean('needs_scribe').notNull().default(false),
  feeWaiver: boolean('fee_waiver').notNull().default(false),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
  feeStatus: text('fee_status').notNull(), // PENDING | PAID | WAIVED
  photoVersion: integer('photo_version').notNull().default(1),
  photoKey: text('photo_key'),
});
