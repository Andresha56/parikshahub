import { bigint, boolean, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
export { outbox, inbox } from '../../lib/outbox-tables';

export const centres = pgTable('centres', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  district: integer('district').notNull(),
  capacity: integer('capacity').notNull(), // seats per shift
  groundFloor: integer('ground_floor').notNull(), // seats 1..groundFloor are on the ground floor
  status: text('status').notNull().default('ACTIVE'), // ACTIVE | CANCELLED
});

// This service's own copy of what it needs about applicants, built from events. Fields are nullable
// because a fee-paid event can arrive before the registration it belongs to.
export const candidates = pgTable('candidates', {
  applicantId: uuid('applicant_id').primaryKey(),
  appNo: integer('app_no'),
  appliedAt: text('applied_at'),
  prefs: integer('prefs').array(),
  gf: boolean('gf').notNull().default(false),
  scribe: boolean('scribe').notNull().default(false),
  registered: boolean('registered').notNull().default(false),
  feeCleared: boolean('fee_cleared').notNull().default(false), // paid or waived
});

export const runs = pgTable('runs', {
  id: uuid('id').primaryKey(),
  status: text('status').notNull(), // QUEUED | RUNNING | DONE | FAILED
  activate: boolean('activate').notNull(),
  active: boolean('active').notNull().default(false),
  inputHash: text('input_hash'),
  resultHash: text('result_hash'),
  candidates: integer('candidates'),
  seated: integer('seated'),
  unallocated: integer('unallocated'),
  durationMs: integer('duration_ms'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, (t) => [uniqueIndex('one_active_run').on(t.active).where(sql`active`)]);

// Invariants 2 and 3 are also enforced by the database: one seat per candidate per run,
// and one candidate per physical seat.
export const seats = pgTable('seats', {
  runId: uuid('run_id').notNull(),
  applicantId: uuid('applicant_id').notNull(),
  centreId: integer('centre_id').notNull(),
  shift: integer('shift').notNull(),
  seatNo: integer('seat_no').notNull(),
  scribeSeatNo: integer('scribe_seat_no'),
  groundFloor: boolean('ground_floor').notNull(),
  version: bigint('version', { mode: 'number' }).notNull().default(1),
}, (t) => [
  primaryKey({ columns: [t.runId, t.applicantId] }),
  uniqueIndex('one_per_seat').on(t.runId, t.centreId, t.shift, t.seatNo),
]);

export const unallocated = pgTable('unallocated', {
  runId: uuid('run_id').notNull(),
  applicantId: uuid('applicant_id').notNull(),
}, (t) => [primaryKey({ columns: [t.runId, t.applicantId] })]);

// Who was moved off a cancelled centre, from where to where.
export const relocations = pgTable('relocations', {
  centreId: integer('centre_id').notNull(),
  applicantId: uuid('applicant_id').notNull(),
  from: text('from_seat').notNull(),
  to: text('to_seat'), // null = could not be placed anywhere
  at: timestamp('at', { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.centreId, t.applicantId] })]);
