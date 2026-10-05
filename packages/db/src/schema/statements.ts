/** Drizzle mapping of migrations/0008_statements.sql (the SQL is the source of truth). */
import { char, date, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { bytea } from './identity.js';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const STATEMENT_PARSE_STATUSES = ['parsed', 'failed', 'unsupported'] as const;

export interface StoredTamperFlag {
  code: string;
  severity: 'high' | 'medium';
  detail: string;
}

export const statements = pgTable('statements', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  fileId: uuid('file_id').notNull(),
  sourceHint: text('source_hint'),
  source: text('source'),
  parser: text('parser'),
  parserVersion: text('parser_version'),
  serviceVersion: text('service_version'),
  parseStatus: text('parse_status', { enum: STATEMENT_PARSE_STATUSES }).notNull(),
  currency: char('currency', { length: 3 }),
  periodStart: date('period_start'),
  periodEnd: date('period_end'),
  pages: integer('pages').notNull().default(0),
  rowCount: integer('row_count').notNull().default(0),
  skippedRows: integer('skipped_rows').notNull().default(0),
  tamperFlags: text('tamper_flags').array().notNull().default([]),
  tamperDetails: jsonb('tamper_details').$type<StoredTamperFlag[]>().notNull().default([]),
  rowsEnc: bytea('rows_enc'),
  features: jsonb('features').$type<Record<string, unknown>>(),
  error: text('error'),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});
