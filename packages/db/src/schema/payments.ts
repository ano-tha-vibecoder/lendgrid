/** Drizzle mapping of migrations/0010_payments.sql (the SQL is the source of truth: guards, CHECKs, uniqueness). */
import { bigint, char, date, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { bytea } from './identity.js';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const PAYMENT_PROVIDERS = ['paynow', 'ecocash', 'bank', 'cash'] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];
export const PAYMENT_STATUSES = ['allocated', 'unmatched', 'reversed'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export const CHECKOUT_STATUSES = ['created', 'sent', 'paid', 'failed', 'cancelled', 'unknown'] as const;
export type CheckoutStatus = (typeof CHECKOUT_STATUSES)[number];

/** Stored allocation of one payment, as string decimals (what the API shows and a reversal undoes). */
export interface StoredAllocation {
  lines: { seq: number; component: 'penalty' | 'fee' | 'interest' | 'principal'; amount: string }[];
  by_component: { penalty: string; fee: string; interest: string; principal: string };
  overpayment: string;
}

export const paymentChannels = pgTable('payment_channels', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  provider: text('provider', { enum: ['paynow'] }).notNull(),
  name: text('name').notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  mode: text('mode', { enum: ['live', 'simulator'] }).notNull(),
  credentialsEnc: bytea('credentials_enc'),
  config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status', { enum: ['active', 'disabled'] }).notNull().default('active'),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const paymentImports = pgTable('payment_imports', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  provider: text('provider', { enum: ['bank', 'cash'] }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  filename: text('filename'),
  idempotencyKey: text('idempotency_key').notNull(),
  rowsTotal: integer('rows_total').notNull(),
  rowsAllocated: integer('rows_allocated').notNull(),
  rowsUnmatched: integer('rows_unmatched').notNull(),
  rowsDuplicate: integer('rows_duplicate').notNull(),
  rowsRejected: integer('rows_rejected').notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const payments = pgTable('payments', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  loanId: uuid('loan_id'),
  provider: text('provider', { enum: PAYMENT_PROVIDERS }).notNull(),
  providerRef: text('provider_ref'),
  channelId: uuid('channel_id'),
  checkoutId: uuid('checkout_id'),
  importId: uuid('import_id'),
  source: text('source', { enum: ['gateway', 'manual', 'import'] }).notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  receivedAt: ts('received_at').notNull(),
  receivedOn: date('received_on', { mode: 'string' }).notNull(),
  referenceText: text('reference_text'),
  payerMasked: text('payer_masked'),
  idempotencyKey: text('idempotency_key'),
  status: text('status', { enum: PAYMENT_STATUSES }).notNull(),
  unmatchedReason: text('unmatched_reason'),
  allocation: jsonb('allocation').$type<StoredAllocation>(),
  receiptNumber: text('receipt_number'),
  journalEntryId: uuid('journal_entry_id').notNull(),
  allocationEntryId: uuid('allocation_entry_id'),
  capturedBy: uuid('captured_by'),
  matchedBy: uuid('matched_by'),
  matchedAt: ts('matched_at'),
  reversalRequestedBy: uuid('reversal_requested_by'),
  reversalRequestedAt: ts('reversal_requested_at'),
  reversalReason: text('reversal_reason'),
  reversedBy: uuid('reversed_by'),
  reversedAt: ts('reversed_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const paymentLinks = pgTable('payment_links', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  loanId: uuid('loan_id').notNull(),
  tokenHash: bytea('token_hash').notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }),
  expiresAt: ts('expires_at').notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  sentToMasked: text('sent_to_masked'),
});

export const paymentCheckouts = pgTable('payment_checkouts', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  loanId: uuid('loan_id').notNull(),
  linkId: uuid('link_id'),
  channelId: uuid('channel_id').notNull(),
  method: text('method', { enum: ['ecocash', 'web'] }).notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  payerMasked: text('payer_masked'),
  pollUrl: text('poll_url'),
  providerRef: text('provider_ref'),
  status: text('status', { enum: CHECKOUT_STATUSES }).notNull().default('created'),
  lastError: text('last_error'),
  paymentId: uuid('payment_id'),
  lastPolledAt: ts('last_polled_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const webhookEvents = pgTable('webhook_events', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  provider: text('provider', { enum: ['paynow'] }).notNull(),
  externalRef: text('external_ref').notNull(),
  providerStatus: text('provider_status').notNull(),
  payload: jsonb('payload').$type<Record<string, string>>().notNull(),
  receivedAt: ts('received_at').notNull().defaultNow(),
  processedAt: ts('processed_at'),
  outcome: text('outcome', { enum: ['paid', 'pending', 'failed', 'ignored', 'error'] }),
  error: text('error'),
});
