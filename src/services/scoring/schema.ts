import { boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, serial, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import type { Key } from './marks';
export { outbox, inbox } from '../../lib/outbox-tables';

export const candidates = pgTable('candidates', {
  applicantId: uuid('applicant_id').primaryKey(),
  appNo: integer('app_no').unique(),
  dob: text('dob'),
  shift: integer('shift'),
});

// Answer keys are versioned data. A new version for a shift makes every sheet of that shift stale.
export const keys = pgTable('keys', {
  id: serial('id').primaryKey(),
  shift: integer('shift').notNull(),
  version: integer('version').notNull(),
  kind: text('kind').notNull(), // PROVISIONAL | FINAL
  entries: jsonb('entries').$type<Key>().notNull(),
  reason: text('reason').notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull(),
}, (t) => [unique('key_version').on(t.shift, t.version)]);

export const sheets = pgTable('sheets', {
  sheetId: text('sheet_id').primaryKey(),
  appNo: integer('app_no').notNull(),
  shift: integer('shift').notNull(),
  answers: text('answers').notNull(),
  objectKey: text('object_key').notNull(),
  sha256: text('sha256').notNull(),
  status: text('status').notNull(), // RECEIVED | SCORED | FLAGGED
  flag: text('flag'),
  keyId: integer('key_id'), // the key version this score was computed with
  raw: doublePrecision('raw'),
  correct: integer('correct'),
  wrong: integer('wrong'),
  blank: integer('blank'),
}, (t) => [index('sheets_shift').on(t.shift, t.keyId)]);

// Sheets waiting for a person (corrupt image, unreadable mark). Results wait until none are open.
export const reviews = pgTable('reviews', {
  sheetId: text('sheet_id').primaryKey(),
  reason: text('reason').notNull(),
  open: boolean('open').notNull(),
});

// A result revision: the key versions and normalisation stats it was computed with.
export const revisions = pgTable('revisions', {
  id: serial('id').primaryKey(),
  reason: text('reason').notNull(),
  final: boolean('final').notNull(),
  keyIds: jsonb('key_ids').$type<Record<string, number>>().notNull(),
  stats: jsonb('stats').notNull(),
  candidates: integer('candidates').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

export const results = pgTable('results', {
  revision: integer('revision').notNull(),
  applicantId: uuid('applicant_id').notNull(),
  appNo: integer('app_no').notNull(),
  shift: integer('shift').notNull(),
  sheetId: text('sheet_id').notNull(),
  keyId: integer('key_id').notNull(),
  raw: doublePrecision('raw').notNull(),
  correct: integer('correct').notNull(),
  wrong: integer('wrong').notNull(),
  normalised: doublePrecision('normalised').notNull(),
  rank: integer('rank').notNull(),
}, (t) => [primaryKey({ columns: [t.revision, t.applicantId] })]);

// One objection per candidate per question (₹100 each). Only paid objections are decided.
export const objections = pgTable('objections', {
  id: uuid('id').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  shift: integer('shift').notNull(),
  question: integer('question').notNull(), // 1-based
  claim: text('claim').notNull(),
  status: text('status').notNull(), // FILED | PAID | UPHELD | REJECTED
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (t) => [unique('one_objection_per_question').on(t.applicantId, t.shift, t.question)]);

// The experts' decision per question, kept so an objection paid after the decision is decided the same way.
export const decisions = pgTable('decisions', {
  shift: integer('shift').notNull(),
  question: integer('question').notNull(),
  upheld: boolean('upheld').notNull(),
  note: text('note').notNull(),
}, (t) => [primaryKey({ columns: [t.shift, t.question] })]);
