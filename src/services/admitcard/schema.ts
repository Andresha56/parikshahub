import { bigint, boolean, index, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../lib/outbox-tables';

// One row per candidate: what the card SHOULD show (from events) and what was last generated.
// A card is stale when they differ; generation only ever works on stale cards, so reruns create no duplicates.
export const cards = pgTable('cards', {
  applicantId: uuid('applicant_id').primaryKey(),
  appNo: integer('app_no'),
  name: text('name'),
  photoVersion: integer('photo_version').notNull().default(1),
  photoKey: text('photo_key'),
  runId: uuid('run_id'),
  centreId: integer('centre_id'),
  centreName: text('centre_name'),
  district: integer('district'),
  shift: integer('shift'),
  seatNo: integer('seat_no'),
  seatVersion: bigint('seat_version', { mode: 'number' }),
  cardVersion: integer('card_version').notNull().default(0), // 0 = never generated
  genSeatVersion: bigint('gen_seat_version', { mode: 'number' }),
  genPhotoVersion: integer('gen_photo_version'),
  objectKey: text('object_key'),
  withdrawn: boolean('withdrawn').notNull().default(false), // seat taken away: the card is invalid everywhere
  generatedAt: timestamp('generated_at', { withTimezone: true }),
}, (t) => [index('cards_app_no').on(t.appNo)]);

export const genRuns = pgTable('gen_runs', {
  id: uuid('id').primaryKey(),
  total: integer('total').notNull(),
  chunks: integer('chunks').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});
