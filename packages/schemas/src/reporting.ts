import { z } from 'zod';
import { BusinessDate, ProductCurrency } from './products.js';

/** Stated on every report so a partner's finance team compares like with like. */
export const PAR_DEFINITION =
  'PAR n = principal still owed (ledger) on live loans more than n days past due, divided by principal still owed on all live loans. ' +
  'PAR1 counts loans 1+ days late, PAR30 31+, PAR90 91+. Days past due run from the oldest unpaid instalment; an instalment due today is not late.';

export const ReportPeriodQuery = z.object({
  from: BusinessDate.optional(),
  to: BusinessDate.optional(),
  currency: ProductCurrency.default('USD'),
});
export const PortfolioQuery = z.object({
  as_of: BusinessDate.optional(),
  group_by: z.enum(['branch', 'product', 'officer', 'none']).default('none'),
  currency: ProductCurrency.default('USD'),
});

/** A PAR figure: amount at risk and its share of the live book (basis points, rounded half up). */
export interface ParDto {
  amount: string;
  loans: number;
  ratio_bps: number;
}

export interface BookDto {
  active_loans: number;
  outstanding_principal: string;
  arrears: string;
  par1: ParDto;
  par30: ParDto;
  par90: ParDto;
  female_active_loans: number;
}

export interface FlowsDto {
  disbursed_count: number;
  disbursed: string;
  due: string;
  collected: string;
  /** collected ÷ due over the period (can exceed 100% with prepayments and arrears paid); null when nothing was due. */
  collection_rate_bps: number | null;
  closed_loans: number;
}

export interface ReportSummaryDto {
  currency: 'USD' | 'ZWG';
  /** The snapshot the book figures come from (latest on or before `to`); null when no daily run has happened. */
  as_of: string | null;
  from: string;
  to: string;
  book: BookDto | null;
  flows: FlowsDto;
  par_definition: string;
}

export interface PortfolioGroupDto extends BookDto {
  key: string | null;
  label: string;
}

export interface PortfolioReportDto {
  currency: 'USD' | 'ZWG';
  as_of: string | null;
  group_by: 'branch' | 'product' | 'officer' | 'none';
  groups: PortfolioGroupDto[];
  total: BookDto | null;
  par_definition: string;
}

export interface ParPointDto {
  as_of: string;
  outstanding_principal: string;
  par1_bps: number;
  par30_bps: number;
  par90_bps: number;
  disbursed: string;
  collected: string;
  due: string;
}

export interface ParTrendDto {
  currency: 'USD' | 'ZWG';
  points: ParPointDto[];
  par_definition: string;
}

export interface OfficerRowDto {
  officer: { id: string | null; name: string };
  book: BookDto;
  flows: FlowsDto;
}

export interface OfficerReportDto {
  currency: 'USD' | 'ZWG';
  as_of: string | null;
  from: string;
  to: string;
  rows: OfficerRowDto[];
}

export const EXPORT_TYPES = ['loan_tape', 'arrears', 'par_reconciliation', 'rbz_return'] as const;
export type ExportTypeDto = (typeof EXPORT_TYPES)[number];
export const ExportCreateRequest = z.object({
  type: z.enum(EXPORT_TYPES),
  currency: ProductCurrency.default('USD'),
  /** Business date; defaults to the latest daily run. */
  as_of: BusinessDate.optional(),
});
export type ExportCreateRequest = z.infer<typeof ExportCreateRequest>;

export interface ExportDto {
  id: string;
  type: ExportTypeDto;
  params: Record<string, unknown>;
  status: 'ready' | 'failed';
  row_count: number;
  totals: Record<string, string | number>;
  error: string | null;
  created_by: { id: string; name: string | null };
  created_at: string;
}

export const SnapshotRequest = z.object({ as_of: BusinessDate.optional() });
