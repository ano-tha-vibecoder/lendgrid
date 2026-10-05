import { z } from 'zod';

/** What the officer says the statement is; the service still detects the format itself. */
export const StatementSource = z.enum(['ecocash', 'innbucks', 'onemoney', 'bank', 'other']);
export type StatementSource = z.infer<typeof StatementSource>;

export const StatementCreateRequest = z.object({
  file_id: z.uuid(),
  source_hint: StatementSource.optional(),
});
export type StatementCreateRequest = z.infer<typeof StatementCreateRequest>;

const Decimal = z.string().regex(/^-?\d{1,12}\.\d{2}$/);

/**
 * Response of the statement service (services/scoring, POST /v1/statements/parse). Validated on receipt: the
 * service is trusted for extraction, not for shape.
 */
export const StatementParseResult = z.object({
  parse_status: z.enum(['parsed', 'failed', 'unsupported']),
  parser: z.string().max(40).nullable(),
  parser_version: z.string().max(20).nullable(),
  source: z.string().max(40).nullable(),
  currency: z.enum(['USD', 'ZWG']).nullable().catch(null),
  period_start: z.iso.date().nullable(),
  period_end: z.iso.date().nullable(),
  pages: z.number().int().min(0),
  transactions: z
    .array(
      z.object({
        date: z.iso.date(),
        time: z.string().regex(/^\d{2}:\d{2}:\d{2}$/).nullable().optional(),
        description: z.string().max(500),
        amount: Decimal,
        balance: Decimal.nullable(),
        page: z.number().int().min(1),
        reference: z.string().max(80).nullable().optional(),
      }),
    )
    .max(20_000),
  skipped_rows: z.number().int().min(0),
  tamper_flags: z.array(z.object({ code: z.string().max(40), severity: z.enum(['high', 'medium']), detail: z.string().max(300) })).max(20),
  error: z.string().max(300).nullable().optional(),
  service_version: z.string().max(20),
});
export type StatementParseResult = z.infer<typeof StatementParseResult>;

export const STATEMENT_FLAG_LABELS: Record<string, string> = {
  editing_software: 'Saved by editing software',
  incremental_update: 'Re-saved after it was created',
  edited_metadata: 'Modified after it was created',
  pdf_producer_mismatch: 'Not made by the issuer’s system',
  font_anomaly: 'Amounts in a different font',
  duplicate_reference: 'Transaction IDs repeated',
  balance_discontinuity: 'Balances do not add up',
};

export interface StatementDto {
  id: string;
  borrower_id: string;
  file_id: string;
  source_hint: StatementSource | null;
  source: string | null;
  parser: string | null;
  parser_version: string | null;
  parse_status: 'parsed' | 'failed' | 'unsupported';
  currency: 'USD' | 'ZWG' | null;
  period_start: string | null;
  period_end: string | null;
  pages: number;
  row_count: number;
  skipped_rows: number;
  tamper_flags: { code: string; label: string; severity: 'high' | 'medium'; detail: string }[];
  error: string | null;
  /** Derived figures only (no descriptions or counterparties). Null unless parsed. */
  insights: StatementInsights | null;
  created_by: string;
  created_at: string;
}

export interface StatementInsights {
  months: number;
  /** Months between the first and last (which are usually partial); the averages and variation use these only. */
  full_months: number;
  /** Average monthly business income (customer payments, crop sales); full months only. String decimals. */
  avg_monthly_income: string;
  avg_monthly_money_in: string;
  income_cv: number;
  active_days_per_month: number;
  min_balance_ratio: number | null;
  betting_share: number;
  loan_payouts: number;
  loan_repayments: number;
  reversals: number;
  quality: { level: 'good' | 'fair' | 'poor'; issues: string[]; unclassified_in_share: number; top_payer_share: number };
  monthly: { month: string; money_in: string; income: string; money_out: string }[];
  by_category: { category: string; label: string; count: number; total: string }[];
}
