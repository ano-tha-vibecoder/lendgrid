/** Drizzle mapping of migrations/0009_loans.sql (the SQL is the source of truth: state guards, CHECKs). */
import { bigint, char, date, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { bytea } from './identity.js';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const LOAN_STATES = ['OFFERED', 'PENDING_DISBURSEMENT', 'ACTIVE', 'IN_ARREARS', 'CLOSED', 'WRITTEN_OFF', 'CANCELLED'] as const;
export type LoanState = (typeof LOAN_STATES)[number];
export const ARREARS_BUCKETS = ['0', '1-7', '8-30', '31-60', '61-90', '90+'] as const;
export const DISBURSEMENT_CHANNELS = ['cash', 'bank', 'ecocash'] as const;
export type DisbursementChannel = (typeof DISBURSEMENT_CHANNELS)[number];
export const DISBURSEMENT_STATUSES = ['pending_approval', 'approved', 'sent', 'confirmed', 'failed', 'unknown', 'cancelled'] as const;
export type DisbursementStatus = (typeof DISBURSEMENT_STATUSES)[number];

export const loans = pgTable('loans', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  branchId: uuid('branch_id'),
  loanNumber: text('loan_number').notNull(),
  applicationId: uuid('application_id'),
  borrowerId: uuid('borrower_id').notNull(),
  productId: uuid('product_id').notNull(),
  officerId: uuid('officer_id').notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  principalMinor: bigint('principal_minor', { mode: 'bigint' }).notNull(),
  term: integer('term').notNull(),
  termUnit: text('term_unit', { enum: ['day', 'week', 'month'] }).notNull(),
  termsSnapshot: jsonb('terms_snapshot').$type<Record<string, unknown>>().notNull(),
  offer: jsonb('offer').$type<Record<string, unknown>>().notNull(),
  aprBps: integer('apr_bps').notNull(),
  state: text('state', { enum: LOAN_STATES }).notNull().default('OFFERED'),
  stateChangedAt: ts('state_changed_at').notNull().defaultNow(),
  offeredBy: uuid('offered_by').notNull(),
  offeredAt: ts('offered_at').notNull().defaultNow(),
  offerExpiresAt: ts('offer_expires_at').notNull(),
  offerCodeHash: bytea('offer_code_hash'),
  offerCodeExpiresAt: ts('offer_code_expires_at'),
  offerCodeAttempts: integer('offer_code_attempts').notNull().default(0),
  acceptedAt: ts('accepted_at'),
  acceptedRecordedBy: uuid('accepted_recorded_by'),
  contractFileId: uuid('contract_file_id'),
  disbursedOn: date('disbursed_on'),
  maturityOn: date('maturity_on'),
  closeReason: text('close_reason'),
  daysPastDue: integer('days_past_due').notNull().default(0),
  arrearsBucket: text('arrears_bucket', { enum: ARREARS_BUCKETS }).notNull().default('0'),
  agedOn: date('aged_on'),
  /** Migrated loans only (S12): the lender's old number and the import that brought the loan over. */
  legacyNumber: text('legacy_number'),
  importId: uuid('import_id'),
  revision: integer('revision').notNull().default(1),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const installments = pgTable('installments', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  loanId: uuid('loan_id').notNull(),
  seq: integer('seq').notNull(),
  dueOn: date('due_on').notNull(),
  principalDueMinor: bigint('principal_due_minor', { mode: 'bigint' }).notNull(),
  interestDueMinor: bigint('interest_due_minor', { mode: 'bigint' }).notNull(),
  feeDueMinor: bigint('fee_due_minor', { mode: 'bigint' }).notNull().default(0n),
  penaltyDueMinor: bigint('penalty_due_minor', { mode: 'bigint' }).notNull().default(0n),
  principalPaidMinor: bigint('principal_paid_minor', { mode: 'bigint' }).notNull().default(0n),
  interestPaidMinor: bigint('interest_paid_minor', { mode: 'bigint' }).notNull().default(0n),
  feePaidMinor: bigint('fee_paid_minor', { mode: 'bigint' }).notNull().default(0n),
  penaltyPaidMinor: bigint('penalty_paid_minor', { mode: 'bigint' }).notNull().default(0n),
  status: text('status', { enum: ['pending', 'partially_paid', 'paid', 'overdue', 'waived'] }).notNull().default('pending'),
  paidOn: date('paid_on'),
  recognisedOn: date('recognised_on'),
});

export const disbursements = pgTable('disbursements', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  loanId: uuid('loan_id').notNull(),
  channel: text('channel', { enum: DISBURSEMENT_CHANNELS }).notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  destinationEnc: bytea('destination_enc'),
  destinationMasked: text('destination_masked'),
  status: text('status', { enum: DISBURSEMENT_STATUSES }).notNull().default('pending_approval'),
  idempotencyKey: text('idempotency_key').notNull(),
  makerId: uuid('maker_id').notNull(),
  checkerId: uuid('checker_id'),
  approvedAt: ts('approved_at'),
  providerRef: text('provider_ref'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  sentAt: ts('sent_at'),
  confirmedAt: ts('confirmed_at'),
  confirmedBy: uuid('confirmed_by'),
  journalEntryId: uuid('journal_entry_id'),
  cancelReason: text('cancel_reason'),
  /** Migration 0017: the EcoPay payout batch it went out in (wallet payouts in batch mode). */
  batchId: uuid('batch_id'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Migration 0017: EcoCash wallet payouts sent as one EcoPay upload file; results imported back. */
export const payoutBatches = pgTable('payout_batches', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  channel: text('channel', { enum: ['ecocash'] }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  itemCount: integer('item_count').notNull(),
  totalMinor: bigint('total_minor', { mode: 'bigint' }).notNull(),
  status: text('status', { enum: ['open', 'closed'] }).notNull().default('open'),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  downloadedAt: ts('downloaded_at'),
  resultsImportedAt: ts('results_imported_at'),
  closedAt: ts('closed_at'),
});
