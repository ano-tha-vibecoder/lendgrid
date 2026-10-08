import { z } from 'zod';
import { BusinessDate, Decimal } from './products.js';

/**
 * Loan-book import (S12): one CSV of the lender's live loans as at the close of the cutover date. The first row names the
 * columns (any order, case-insensitive). See docs/runbooks/go-live.md §Migration for the template.
 */
export const LOAN_IMPORT_COLUMNS = {
  required: ['legacy_loan_number', 'national_id', 'first_name', 'last_name', 'product_code', 'principal', 'term', 'disbursed_on', 'repaid_to_date'],
  optional: [
    'date_of_birth', 'gender', 'phone', 'phone_verified', 'language', 'branch_code', 'officer_email', 'consent_data_processing',
    'stated_principal_outstanding', 'stated_total_outstanding',
  ],
} as const;

export const LoanImportRequest = z.object({
  csv: z.string().min(1).max(900_000),
  filename: z.string().trim().max(200).optional(),
  /** Balances (repaid_to_date) are as at the close of this business date. Instalments due on or before it are history. */
  cutover_on: BusinessDate,
  /** A row whose stated balance differs from the computed one by more than this (per loan, in its currency) is a mismatch. */
  tolerance: Decimal.default('1.00'),
  /** Import mismatched rows anyway (the computed figures win; the difference is in the report). */
  accept_mismatches: z.boolean().default(false),
  dry_run: z.boolean().default(true),
});
export type LoanImportRequest = z.infer<typeof LoanImportRequest>;

export type LoanImportOutcome = 'ready' | 'imported' | 'mismatch' | 'duplicate' | 'rejected';

export interface LoanImportRowDto {
  line: number;
  legacy_number: string | null;
  /** ready: would be imported (dry run). mismatch: stated and computed balances differ by more than the tolerance. */
  outcome: LoanImportOutcome;
  message: string | null;
  borrower: { name: string; national_id_masked: string; existing: boolean } | null;
  product_code: string | null;
  currency: 'USD' | 'ZWG' | null;
  principal: string | null;
  repaid_to_date: string | null;
  /** Rebuilt by loan-engine from the product, after allocating repaid_to_date. */
  computed: {
    principal_outstanding: string;
    /** Interest and fees due by the cutover and unpaid. */
    interest_fees_due: string;
    /** Everything still to pay over the rest of the schedule. */
    total_outstanding: string;
    days_past_due: number;
    next_due_on: string | null;
    maturity_on: string;
  } | null;
  stated: { principal_outstanding: string | null; total_outstanding: string | null };
  /** computed − stated, when stated. */
  difference: { principal_outstanding: string | null; total_outstanding: string | null };
  loan_id: string | null;
  loan_number: string | null;
}

export interface LoanImportCurrencyTotals {
  loans: number;
  principal: string;
  principal_outstanding: string;
  interest_fees_due: string;
  repaid_to_date: string;
}

export interface LoanImportResultDto {
  id: string | null; // null on a dry run
  dry_run: boolean;
  cutover_on: string;
  totals: { rows: number; ready: number; imported: number; mismatch: number; duplicate: number; rejected: number; borrowers_created: number };
  /** Control totals per currency, to agree with the lender's trial balance before committing. */
  by_currency: Record<string, LoanImportCurrencyTotals>;
  rows: LoanImportRowDto[];
}

export interface LoanImportSummaryDto {
  id: string;
  cutover_on: string;
  filename: string | null;
  rows: { total: number; imported: number; duplicate: number; rejected: number };
  borrowers_created: number;
  by_currency: Record<string, LoanImportCurrencyTotals>;
  created_by: string;
  created_at: string;
}
