/**
 * Drizzle mapping of migrations/0003_decisioning.sql. The SQL migration is the source of truth for DDL
 * (RLS, append-only grants, the maker-checker trigger); keep this file in step with it.
 */
import { bigint, boolean, char, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { bytea } from './identity.js';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const scoreRuns = pgTable('score_runs', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  applicantRef: text('applicant_ref').notNull(),
  runId: text('run_id').notNull(),
  scorecardVersion: text('scorecard_version').notNull(),
  inputsEnc: bytea('inputs_enc').notNull(),
  consentGiven: boolean('consent_given').notNull(),
  consentVersion: text('consent_version').notNull(),
  score: integer('score').notNull(),
  band: char('band', { length: 1 }).notNull(),
  recommendation: text('recommendation', { enum: ['approve', 'refer', 'decline'] }).notNull(),
  limitMinor: bigint('limit_minor', { mode: 'bigint' }).notNull(),
  maxAffordableMinor: bigint('max_affordable_minor', { mode: 'bigint' }).notNull(),
  inputErrors: integer('input_errors').notNull().default(0),
  result: jsonb('result').notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: createdAt(),
  applicationId: uuid('application_id'),
  statementId: uuid('statement_id'),
});

export const creditDecisions = pgTable('credit_decisions', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  scoreRunId: uuid('score_run_id').notNull(),
  decidedBy: uuid('decided_by').notNull(),
  decision: text('decision', { enum: ['approve', 'refer', 'decline'] }).notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
  currency: char('currency', { length: 3 }).notNull().default('USD'),
  isOverride: boolean('is_override').notNull(),
  reasonCategory: text('reason_category'),
  reason: text('reason').notNull().default(''),
  aboveCap: boolean('above_cap').notNull(),
  needsSignoff: boolean('needs_signoff').notNull(),
  createdAt: createdAt(),
});

export const decisionSignoffs = pgTable('decision_signoffs', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  decisionId: uuid('decision_id').notNull(),
  signedBy: uuid('signed_by').notNull(),
  approved: boolean('approved').notNull(),
  note: text('note').notNull().default(''),
  createdAt: createdAt(),
});
