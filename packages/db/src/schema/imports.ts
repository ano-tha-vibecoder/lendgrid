/** Drizzle mapping of migrations/0013_loan_imports.sql (the SQL is the source of truth). */
import { date, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true });

/** Per currency: what one import brought over (decimal strings), printed with the import as control totals. */
export type LoanImportTotals = Record<string, { loans: number; principal: string; principal_outstanding: string; interest_fees_due: string; repaid_to_date: string }>;

export const loanImports = pgTable('loan_imports', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  cutoverOn: date('cutover_on').notNull(),
  filename: text('filename'),
  idempotencyKey: text('idempotency_key').notNull(),
  rowsTotal: integer('rows_total').notNull(),
  rowsImported: integer('rows_imported').notNull(),
  rowsDuplicate: integer('rows_duplicate').notNull(),
  rowsRejected: integer('rows_rejected').notNull(),
  borrowersCreated: integer('borrowers_created').notNull(),
  totals: jsonb('totals').$type<LoanImportTotals>().notNull().default({}),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});
