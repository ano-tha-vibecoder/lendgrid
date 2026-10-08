/** Drizzle mapping of migrations/0012_reporting.sql (the SQL is the source of truth). */
import { bigint, char, date, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const EXPORT_TYPES = ['loan_tape', 'arrears', 'par_reconciliation', 'rbz_return'] as const;
export type ExportType = (typeof EXPORT_TYPES)[number];

export const portfolioSnapshots = pgTable('portfolio_snapshots', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  asOf: date('as_of', { mode: 'string' }).notNull(),
  branchId: uuid('branch_id'),
  productCode: text('product_code').notNull(),
  officerId: uuid('officer_id'),
  currency: char('currency', { length: 3 }).notNull(),
  activeLoans: integer('active_loans').notNull(),
  outstandingPrincipalMinor: bigint('outstanding_principal_minor', { mode: 'bigint' }).notNull(),
  arrearsMinor: bigint('arrears_minor', { mode: 'bigint' }).notNull(),
  par1Minor: bigint('par1_minor', { mode: 'bigint' }).notNull(),
  par30Minor: bigint('par30_minor', { mode: 'bigint' }).notNull(),
  par90Minor: bigint('par90_minor', { mode: 'bigint' }).notNull(),
  par1Loans: integer('par1_loans').notNull(),
  par30Loans: integer('par30_loans').notNull(),
  par90Loans: integer('par90_loans').notNull(),
  femaleActiveLoans: integer('female_active_loans').notNull(),
  disbursedCount: integer('disbursed_count').notNull(),
  disbursedMinor: bigint('disbursed_minor', { mode: 'bigint' }).notNull(),
  dueMinor: bigint('due_minor', { mode: 'bigint' }).notNull(),
  collectedMinor: bigint('collected_minor', { mode: 'bigint' }).notNull(),
  closedLoans: integer('closed_loans').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const exports = pgTable('exports', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  type: text('type', { enum: EXPORT_TYPES }).notNull(),
  params: jsonb('params').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status', { enum: ['ready', 'failed'] }).notNull(),
  fileId: uuid('file_id'),
  rowCount: integer('row_count').notNull().default(0),
  totals: jsonb('totals').$type<Record<string, string | number>>().notNull().default({}),
  error: text('error'),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});
