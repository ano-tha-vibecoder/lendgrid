import { z } from 'zod';
import { ZimMobile } from './borrowers.js';
import type { LoanBalancesDto } from './payments.js';
import type { SimulationDto } from './products.js';

export const LOAN_STATES = ['OFFERED', 'PENDING_DISBURSEMENT', 'ACTIVE', 'IN_ARREARS', 'CLOSED', 'WRITTEN_OFF', 'CANCELLED'] as const;
export type LoanStateDto = (typeof LOAN_STATES)[number];

export const OfferAcceptRequest = z.object({ code: z.string().regex(/^\d{6}$/, 'The 6-digit code from the borrower’s SMS') });
export type OfferAcceptRequest = z.infer<typeof OfferAcceptRequest>;

export const OfferCancelRequest = z.object({ reason: z.string().trim().min(3).max(300) });

/** Where the money goes. Cash needs nothing; a wallet needs a Zimbabwe mobile number; a bank transfer needs an account. */
export const DisbursementCreateRequest = z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('cash') }),
  z.object({ channel: z.literal('ecocash'), wallet: ZimMobile }),
  z.object({
    channel: z.literal('bank'),
    bank: z.string().trim().min(2).max(40),
    account_number: z.string().trim().regex(/^\d{6,20}$/, '6 to 20 digits'),
    account_name: z.string().trim().min(2).max(80),
  }),
]);
export type DisbursementCreateRequest = z.infer<typeof DisbursementCreateRequest>;

/** Cash handed over or bank transfer made: who recorded it and the reference (receipt or bank transaction number). */
export const DisbursementConfirmRequest = z.object({ reference: z.string().trim().min(3).max(60) });
export const DisbursementCancelRequest = z.object({ reason: z.string().trim().min(3).max(300) });

export type DisbursementStatusDto = 'pending_approval' | 'approved' | 'sent' | 'confirmed' | 'failed' | 'unknown' | 'cancelled';

export interface DisbursementDto {
  id: string;
  loan_id: string;
  channel: 'cash' | 'bank' | 'ecocash';
  amount: string;
  currency: 'USD' | 'ZWG';
  destination: string | null; // masked
  status: DisbursementStatusDto;
  maker: { id: string; name: string | null };
  checker: { id: string; name: string | null } | null;
  approved_at: string | null;
  provider_ref: string | null;
  last_error: string | null;
  attempts: number;
  confirmed_at: string | null;
  created_at: string;
  /** The EcoPay payout batch it went out in (batch mode). */
  batch_id: string | null;
}

/** What the borrower is shown and sent before accepting (key facts). */
export type OfferKeyFacts = SimulationDto & { expected_disbursement_date: string };

export interface InstallmentDto {
  seq: number;
  due_on: string;
  principal: string;
  interest: string;
  fee: string;
  penalty: string;
  total: string;
  paid: string;
  status: 'pending' | 'partially_paid' | 'paid' | 'overdue' | 'waived';
}

export interface LoanDto {
  id: string;
  loan_number: string;
  /** Migrated loans: the lender's old number (borrowers may still quote it) and the import that brought it over. */
  legacy_number: string | null;
  import_id: string | null;
  state: LoanStateDto;
  application_id: string | null;
  borrower: { id: string; name: string };
  product: { id: string; name: string; version: number };
  officer: { id: string; name: string | null };
  currency: 'USD' | 'ZWG';
  principal: string;
  term: number;
  term_unit: 'day' | 'week' | 'month';
  apr_bps: number;
  offer: OfferKeyFacts;
  offered_at: string;
  offer_expires_at: string;
  accepted_at: string | null;
  contract_file_id: string | null;
  disbursed_on: string | null;
  maturity_on: string | null;
  /** The fixed schedule once ACTIVE; empty before. */
  schedule: InstallmentDto[];
  /** From the ledger: principal still owed. */
  principal_outstanding: string;
  /** Once paid out: what is owed, overdue and next due. */
  balances: LoanBalancesDto | null;
  /** From the daily job (as of `aged_on`). */
  days_past_due: number;
  arrears_bucket: '0' | '1-7' | '8-30' | '31-60' | '61-90' | '90+';
  aged_on: string | null;
  disbursements: DisbursementDto[];
  /** What must happen before the next step, in plain language. */
  blockers: string[];
  created_at: string;
}

export interface LoanSummaryDto {
  id: string;
  loan_number: string;
  legacy_number: string | null;
  state: LoanStateDto;
  borrower: { id: string; name: string };
  product_name: string;
  currency: 'USD' | 'ZWG';
  principal: string;
  disbursed_on: string | null;
  maturity_on: string | null;
}

export const LoanListQuery = z.object({
  state: z.enum(LOAN_STATES).optional(),
  borrower_id: z.uuid().optional(),
  application_id: z.uuid().optional(),
  loan_number: z.string().trim().toUpperCase().max(40).optional(),
});

// ---------------------------------------------------------------------------------------------------------------
// EcoCash payouts by EcoPay batch file (S15)

export const PayoutBatchCreateRequest = z.object({ currency: z.enum(['USD', 'ZWG']) });
export type PayoutBatchCreateRequest = z.infer<typeof PayoutBatchCreateRequest>;

/** EcoPay's results report (CSV) for one batch. A dry run (the default) changes nothing. */
export const PayoutResultsRequest = z.object({
  csv: z.string().min(1).max(2_000_000),
  filename: z.string().trim().max(200).optional(),
  dry_run: z.boolean().default(true),
});
export type PayoutResultsRequest = z.infer<typeof PayoutResultsRequest>;

export interface PayoutBatchDto {
  id: string;
  channel: 'ecocash';
  currency: 'USD' | 'ZWG';
  item_count: number;
  total: string;
  status: 'open' | 'closed';
  created_by: { id: string; name: string | null };
  created_at: string;
  downloaded_at: string | null;
  results_imported_at: string | null;
  closed_at: string | null;
  /** Payouts still waiting for a result, and how many confirmed or failed. */
  counts: { sent: number; confirmed: number; failed: number };
}

export interface PayoutBatchItemDto {
  disbursement_id: string;
  loan_id: string;
  loan_number: string;
  /** The reference in the EcoPay file and results (the loan number). */
  reference: string;
  amount: string;
  wallet: string | null; // masked
  status: DisbursementStatusDto;
  provider_ref: string | null;
  last_error: string | null;
}

export interface PayoutBatchDetailDto extends PayoutBatchDto {
  items: PayoutBatchItemDto[];
}

/** Approved wallet payouts not yet in a batch, per currency (what "Create batch" would take). */
export interface PayoutQueueDto {
  mode: 'instant' | 'batch';
  provider: string;
  waiting: { currency: 'USD' | 'ZWG'; count: number; total: string }[];
  batches: PayoutBatchDto[];
}

export type PayoutResultOutcome = 'confirm' | 'fail' | 'unresolved' | 'rejected' | 'already_done';

export interface PayoutResultRowDto {
  line: number;
  reference: string;
  outcome: PayoutResultOutcome;
  loan_number: string | null;
  amount: string | null;
  provider_ref: string | null;
  /** Why a row was rejected or left unresolved, or the provider's failure reason. */
  reason: string | null;
}

export interface PayoutResultsDto {
  dry_run: boolean;
  batch: PayoutBatchDto;
  rows: PayoutResultRowDto[];
  summary: Record<PayoutResultOutcome, number>;
  /** Batch payouts that the file does not mention: they stay `sent` until a later file resolves them. */
  missing: string[];
}
