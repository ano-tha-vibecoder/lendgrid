/**
 * Drizzle mapping of the products half of migrations/0004_products_ledger.sql. The SQL migration is the
 * source of truth for DDL (RLS, the immutability trigger, one-active/one-draft indexes).
 */
import { bigint, char, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export type ProductStatus = 'draft' | 'active' | 'retired';

/** Stored fee rule; amounts in minor units as decimal strings (jsonb cannot hold bigint). */
export type StoredFeeRule =
  | { code: string; type: 'percent'; value_bps: number; timing: 'upfront_deducted' | 'upfront_added' | 'amortised' }
  | { code: string; type: 'fixed'; amount_minor: string; timing: 'upfront_deducted' | 'upfront_added' | 'amortised' };

export type StoredPenalty =
  | { type: 'percent_of_arrears'; value_bps: number; per: 'day' | 'week' | 'month'; grace_days: number; cap_bps_of_principal: number | null }
  | { type: 'fixed'; amount_minor: string; per: 'day' | 'week' | 'month'; grace_days: number; cap_bps_of_principal: number | null };

export interface StoredPolicy {
  dsr_cap_bps?: number;
  max_concurrent_loans?: number;
  min_age?: number;
  required_documents?: string[];
  rules?: { id: string; when: string; outcome: 'refer' | 'decline'; reason: string }[];
}

export const loanProducts = pgTable('loan_products', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: text('code').notNull(),
  version: integer('version').notNull(),
  name: text('name').notNull(),
  segment: text('segment', { enum: ['informal_trader', 'sme', 'agri', 'salary', 'group', 'other'] }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  borrowerTypes: text('borrower_types').array().notNull(),
  minAmountMinor: bigint('min_amount_minor', { mode: 'bigint' }).notNull(),
  maxAmountMinor: bigint('max_amount_minor', { mode: 'bigint' }).notNull(),
  minTerm: integer('min_term').notNull(),
  maxTerm: integer('max_term').notNull(),
  termUnit: text('term_unit', { enum: ['day', 'week', 'month'] }).notNull(),
  repaymentFrequency: text('repayment_frequency', { enum: ['weekly', 'fortnightly', 'monthly', 'bullet'] }).notNull(),
  interestMethod: text('interest_method', { enum: ['flat', 'declining_equal_installment', 'declining_equal_principal', 'none'] }).notNull(),
  interestRateBps: integer('interest_rate_bps').notNull(),
  interestRatePeriod: text('interest_rate_period', { enum: ['month', 'year'] }).notNull(),
  gracePeriods: integer('grace_periods').notNull().default(0),
  fees: jsonb('fees').$type<StoredFeeRule[]>().notNull().default([]),
  penalty: jsonb('penalty').$type<StoredPenalty | null>(),
  allocationOrder: text('allocation_order').array().notNull(),
  scorecardVersion: text('scorecard_version'),
  policy: jsonb('policy').$type<StoredPolicy>().notNull().default({}),
  status: text('status', { enum: ['draft', 'active', 'retired'] }).notNull().default('draft'),
  revision: integer('revision').notNull().default(1),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  activatedBy: uuid('activated_by'),
  activatedAt: timestamp('activated_at', { withTimezone: true }),
  retiredBy: uuid('retired_by'),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
});
