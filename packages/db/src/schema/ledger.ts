/**
 * Drizzle mapping of the ledger half of migrations/0004_products_ledger.sql. The deferred balance trigger,
 * append-only grants and currency-pinning FK live in the SQL; write journal rows only via LedgerService.post().
 */
import { bigint, bigserial, char, date, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const LEDGER_ACCOUNT_TYPES = ['asset', 'liability', 'income', 'expense', 'equity'] as const;
export type LedgerAccountType = (typeof LEDGER_ACCOUNT_TYPES)[number];

export const JOURNAL_ENTRY_TYPES = [
  'DISBURSEMENT', 'REPAYMENT', 'FEE_CHARGE', 'PENALTY_CHARGE', 'INTEREST_DUE', 'WRITE_OFF', 'RECOVERY', 'REVERSAL', 'WAIVER', 'ADJUSTMENT', 'OPENING_BALANCE',
] as const;
export type JournalEntryType = (typeof JOURNAL_ENTRY_TYPES)[number];

export const ledgerAccounts = pgTable('ledger_accounts', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: text('code').notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  type: text('type', { enum: LEDGER_ACCOUNT_TYPES }).notNull(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const journalEntries = pgTable('journal_entries', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  entryType: text('entry_type', { enum: JOURNAL_ENTRY_TYPES }).notNull(),
  effectiveOn: date('effective_on', { mode: 'string' }).notNull(),
  postedAt: timestamp('posted_at', { withTimezone: true }).notNull().defaultNow(),
  loanId: uuid('loan_id'),
  sourceType: text('source_type'),
  sourceId: uuid('source_id'),
  reversesEntryId: uuid('reverses_entry_id'),
  memo: text('memo').notNull().default(''),
  postedBy: uuid('posted_by'),
  idempotencyKey: text('idempotency_key').notNull(),
  fingerprint: text('fingerprint').notNull(),
});

export const journalLines = pgTable('journal_lines', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  entryId: uuid('entry_id').notNull(),
  accountId: uuid('account_id').notNull(),
  loanId: uuid('loan_id'),
  currency: char('currency', { length: 3 }).notNull(),
  debitMinor: bigint('debit_minor', { mode: 'bigint' }).notNull().default(0n),
  creditMinor: bigint('credit_minor', { mode: 'bigint' }).notNull().default(0n),
});
