import { z } from 'zod';
import { BusinessDate, ProductCurrency } from './products.js';

export const TrialBalanceQuery = z.object({
  currency: ProductCurrency,
  /** Inclusive business date; defaults to today in Africa/Harare. */
  as_of: BusinessDate.optional(),
});
export type TrialBalanceQuery = z.infer<typeof TrialBalanceQuery>;

export const JournalQuery = z.object({
  loan_id: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type JournalQuery = z.infer<typeof JournalQuery>;

export interface LedgerAccountDto {
  id: string;
  code: string;
  currency: 'USD' | 'ZWG';
  type: 'asset' | 'liability' | 'income' | 'expense' | 'equity';
  name: string;
}

export interface TrialBalanceRowDto extends LedgerAccountDto {
  debits: string;
  credits: string;
  /** Debit-positive (assets/expenses grow with debits); a negative string means a credit balance. */
  balance: string;
}

export interface TrialBalanceDto {
  currency: 'USD' | 'ZWG';
  as_of: string;
  rows: TrialBalanceRowDto[];
  totals: { debits: string; credits: string };
  balanced: boolean;
}

export interface JournalLineDto {
  account_code: string;
  loan_id: string | null;
  currency: string;
  debit: string;
  credit: string;
}

export interface JournalEntryDto {
  id: string;
  entry_type: string;
  effective_on: string;
  posted_at: string;
  loan_id: string | null;
  source: { type: string; id: string | null } | null;
  reverses_entry_id: string | null;
  reversed_by_entry_id: string | null;
  memo: string;
  posted_by: string | null;
  lines: JournalLineDto[];
}
