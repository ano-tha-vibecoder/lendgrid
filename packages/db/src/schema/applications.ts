/** Drizzle mapping of migrations/0007_applications.sql (the SQL is the source of truth: state guard, CHECKs). */
import { bigint, char, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { bytea } from './identity.js';

export const APPLICATION_STATES = ['DRAFT', 'SUBMITTED', 'IN_VERIFICATION', 'IN_REVIEW', 'APPROVED', 'DECLINED', 'REFERRED', 'WITHDRAWN'] as const;
export type ApplicationState = (typeof APPLICATION_STATES)[number];

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const applications = pgTable('applications', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  branchId: uuid('branch_id'),
  borrowerId: uuid('borrower_id').notNull(),
  productId: uuid('product_id').notNull(),
  officerId: uuid('officer_id').notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  requestedAmountMinor: bigint('requested_amount_minor', { mode: 'bigint' }).notNull(),
  requestedTerm: integer('requested_term').notNull(),
  purpose: text('purpose').notNull(),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  formVersion: text('form_version').notNull(),
  state: text('state', { enum: APPLICATION_STATES }).notNull().default('DRAFT'),
  stateChangedAt: ts('state_changed_at').notNull().defaultNow(),
  submittedAt: ts('submitted_at'),
  verifiedAt: ts('verified_at'),
  scoreRunId: uuid('score_run_id'),
  decisionId: uuid('decision_id'),
  decision: text('decision', { enum: ['approved', 'declined', 'referred'] }),
  approvedAmountMinor: bigint('approved_amount_minor', { mode: 'bigint' }),
  approvedTerm: integer('approved_term'),
  decidedBy: uuid('decided_by'),
  decidedAt: ts('decided_at'),
  declineReasons: text('decline_reasons').array().notNull().default([]),
  source: text('source', { enum: ['field', 'branch', 'api'] }).notNull().default('branch'),
  revision: integer('revision').notNull().default(1),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  changeSeq: bigint('change_seq', { mode: 'bigint' }),
  /** migrations/0020: the instant-decision rule's outcome and reasons at verification complete (no PII). */
  instantDecision: jsonb('instant_decision').$type<Record<string, unknown>>(),
});

export const applicationDocuments = pgTable('application_documents', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  applicationId: uuid('application_id').notNull(),
  kind: text('kind').notNull(),
  fileId: uuid('file_id'),
  status: text('status', { enum: ['pending', 'verified', 'rejected'] }).notNull().default('pending'),
  note: text('note').notNull().default(''),
  verifiedBy: uuid('verified_by'),
  verifiedAt: ts('verified_at'),
  /** migrations/0020: latest document reading. `reading` holds comparisons only; the fields read are encrypted. */
  readingStatus: text('reading_status', { enum: ['read', 'unreadable', 'unsupported'] }),
  reading: jsonb('reading').$type<Record<string, unknown>>(),
  readingFieldsEnc: bytea('reading_fields_enc'),
  readingFileId: uuid('reading_file_id'),
  readBy: uuid('read_by'),
  readAt: ts('read_at'),
});

/** migrations/0018_fraud_checks.sql: append-only fraud checks and their reviews (docs/09-FRAUD-CHECKS.md). */
export const fraudChecks = pgTable('fraud_checks', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  applicationId: uuid('application_id').notNull(),
  rulesVersion: text('rules_version').notNull(),
  trigger: text('trigger', { enum: ['submit', 'verification', 'manual', 'document'] }).notNull(),
  facts: jsonb('facts').$type<Record<string, unknown>>().notNull(),
  flags: jsonb('flags').$type<unknown[]>().notNull(),
  outcome: text('outcome', { enum: ['clear', 'flagged'] }).notNull(),
  runBy: uuid('run_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const fraudReviews = pgTable('fraud_reviews', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  applicationId: uuid('application_id').notNull(),
  fraudCheckId: uuid('fraud_check_id').notNull(),
  outcome: text('outcome', { enum: ['cleared', 'confirmed'] }).notNull(),
  note: text('note').notNull(),
  reviewedBy: uuid('reviewed_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});
