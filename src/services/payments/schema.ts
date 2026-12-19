import { sql } from 'drizzle-orm';
import { boolean, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
export { outbox, inbox } from '../../lib/outbox-tables';

export const feeAccounts = pgTable('fee_accounts', {
  applicantId: uuid('applicant_id').primaryKey(),
  amountDue: integer('amount_due').notNull(),
  waived: boolean('waived').notNull(),
  // Set once, guarded by "where paid_order_id is null": the single source of "this applicant has paid".
  paidOrderId: uuid('paid_order_id'),
  paidAt: timestamp('paid_at', { withTimezone: true }),
});

export const orders = pgTable('orders', {
  id: uuid('id').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  purpose: text('purpose').notNull(), // FEE | OBJECTION
  refId: text('ref_id'),
  amount: integer('amount').notNull(),
  status: text('status').notNull(), // CREATED | PAID | FAILED | CANCELLED
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (t) => [
  // At most one payable fee order per applicant at any moment.
  uniqueIndex('one_open_fee_order').on(t.applicantId).where(sql`purpose = 'FEE' and status = 'CREATED'`),
  // An objection has at most one order that is payable or paid, so it can be charged only once.
  uniqueIndex('one_live_objection_order').on(t.refId).where(sql`purpose = 'OBJECTION' and status in ('CREATED', 'PAID')`),
]);

// One row per money movement the gateway confirmed. The primary key dedupes repeated callbacks.
export const captures = pgTable('captures', {
  gatewayPaymentId: text('gateway_payment_id').primaryKey(),
  orderId: uuid('order_id').notNull(),
  applicantId: uuid('applicant_id').notNull(),
  amount: integer('amount').notNull(),
  capturedAt: timestamp('captured_at', { withTimezone: true }).notNull(),
});

// At most one refund per capture (unique), so a refund can never be issued twice.
export const refunds = pgTable('refunds', {
  id: uuid('id').primaryKey(),
  gatewayPaymentId: text('gateway_payment_id').notNull().unique(),
  applicantId: uuid('applicant_id').notNull(),
  amount: integer('amount').notNull(),
  reason: text('reason').notNull(),
  status: text('status').notNull(), // PENDING | DONE
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  doneAt: timestamp('done_at', { withTimezone: true }),
});

// Things other services asked us to collect money for (objections), from their events.
export const payables = pgTable('payables', {
  refId: text('ref_id').primaryKey(),
  applicantId: uuid('applicant_id').notNull(),
  purpose: text('purpose').notNull(),
  amount: integer('amount').notNull(),
});
