import { z } from 'zod';
import { ZimMobile } from './borrowers.js';
import { BusinessDate, Decimal, ProductCurrency } from './products.js';

export const PAYMENT_STATUSES = ['allocated', 'unmatched', 'reversed'] as const;
export type PaymentStatusDto = (typeof PAYMENT_STATUSES)[number];
export type PaymentProviderDto = 'paynow' | 'ecocash' | 'bank' | 'cash';

/** Cash or bank money taken in by staff. A bank transfer needs its transaction reference (it is the dedupe key). */
export const PaymentCaptureRequest = z
  .object({
    loan_id: z.uuid(),
    amount: Decimal,
    method: z.enum(['cash', 'bank']),
    reference: z.string().trim().min(3).max(60).optional(),
    received_on: BusinessDate.optional(),
  })
  .refine((v) => v.method === 'cash' || v.reference, { path: ['reference'], message: 'The bank transaction reference is required' });
export type PaymentCaptureRequest = z.infer<typeof PaymentCaptureRequest>;

/** A bank statement export: `date,amount,reference,transaction_id` (header row required, extra columns ignored). */
export const PaymentImportRequest = z.object({
  provider: z.enum(['bank', 'cash']),
  currency: ProductCurrency,
  csv: z.string().min(1).max(500_000),
  filename: z.string().trim().max(200).optional(),
  dry_run: z.boolean().default(false),
});
export type PaymentImportRequest = z.infer<typeof PaymentImportRequest>;

export const PaymentAllocateRequest = z.object({ loan_id: z.uuid() });
export const PaymentReverseRequest = z.object({ reason: z.string().trim().min(3).max(300) });

export const PaymentListQuery = z.object({
  status: z.enum(PAYMENT_STATUSES).optional(),
  loan_id: z.uuid().optional(),
  reversal_pending: z.enum(['true']).optional(),
});

export interface AllocationDto {
  lines: { seq: number; component: 'penalty' | 'fee' | 'interest' | 'principal'; amount: string }[];
  by_component: { penalty: string; fee: string; interest: string; principal: string };
  overpayment: string;
}

export interface PaymentDto {
  id: string;
  loan: { id: string; loan_number: string } | null;
  provider: PaymentProviderDto;
  provider_ref: string | null;
  source: 'gateway' | 'manual' | 'import';
  amount: string;
  currency: 'USD' | 'ZWG';
  received_at: string;
  received_on: string;
  reference_text: string | null;
  payer: string | null; // masked
  status: PaymentStatusDto;
  unmatched_reason: string | null;
  allocation: AllocationDto | null;
  receipt_number: string | null;
  captured_by: { id: string; name: string | null } | null;
  matched_by: { id: string; name: string | null } | null;
  reversal: {
    requested_by: { id: string; name: string | null };
    requested_at: string;
    reason: string;
    reversed_by: { id: string; name: string | null } | null;
    reversed_at: string | null;
  } | null;
  created_at: string;
}

export interface PaymentImportRowDto {
  line: number;
  outcome: 'allocated' | 'unmatched' | 'duplicate' | 'rejected';
  amount: string | null;
  reference: string | null;
  transaction_id: string | null;
  loan_number: string | null;
  message: string | null;
  payment_id: string | null;
}

export interface PaymentImportResultDto {
  id: string | null; // null on a dry run
  dry_run: boolean;
  totals: { rows: number; allocated: number; unmatched: number; duplicate: number; rejected: number; amount: string };
  rows: PaymentImportRowDto[];
}

/** Outstanding money on a loan, from its schedule (paid amounts) and the ledger (overpayment held). */
export interface LoanBalancesDto {
  as_of: string;
  outstanding: { principal: string; interest: string; fee: string; penalty: string; total: string };
  /** Due on or before as_of and unpaid. */
  overdue: string;
  next_due: { due_on: string; amount: string } | null;
  overpayment: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Pay links and checkouts

export const PaymentLinkCreateRequest = z.object({
  loan_id: z.uuid(),
  amount: Decimal.optional(),
  send_sms: z.boolean().default(true),
});
export type PaymentLinkCreateRequest = z.infer<typeof PaymentLinkCreateRequest>;

export interface PaymentLinkDto {
  id: string;
  loan_id: string;
  url: string;
  amount: string | null;
  expires_at: string;
  sent_to: string | null; // masked
}

/** What the public pay page shows: no names beyond an initial, no balances beyond what is due. */
export interface PayLinkPageDto {
  lender: string;
  loan_number: string;
  borrower: string; // e.g. "T. M."
  currency: 'USD' | 'ZWG';
  amount_due: string;
  fixed_amount: boolean;
  next_due_on: string | null;
  expires_at: string;
  methods: ('ecocash' | 'web')[];
  status: 'open' | 'expired' | 'nothing_due';
}

export const PayCheckoutRequest = z.discriminatedUnion('method', [
  z.object({ method: z.literal('ecocash'), phone: ZimMobile, amount: Decimal.optional() }),
  z.object({ method: z.literal('web'), amount: Decimal.optional() }),
]);
export type PayCheckoutRequest = z.infer<typeof PayCheckoutRequest>;

export interface CheckoutDto {
  id: string;
  status: 'created' | 'sent' | 'paid' | 'failed' | 'cancelled' | 'unknown';
  amount: string;
  currency: 'USD' | 'ZWG';
  method: 'ecocash' | 'web';
  /** Web checkout: open this page to pay. */
  redirect_url: string | null;
  /** Mobile checkout: what the payer must do on their phone. */
  instructions: string | null;
  receipt_number: string | null;
  error: string | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Gateways and reconciliation

export const PaymentChannelCreateRequest = z
  .object({
    name: z.string().trim().min(2).max(60),
    currency: ProductCurrency,
    mode: z.enum(['live', 'simulator']),
    integration_id: z.string().trim().regex(/^\d{1,10}$/, 'The numeric Paynow integration ID').optional(),
    integration_key: z.string().trim().min(8).max(100).optional(),
    auth_email: z.email().optional(),
  })
  .refine((v) => v.mode === 'simulator' || (v.integration_id && v.integration_key), { path: ['integration_key'], message: 'A live gateway needs the integration ID and key' });
export type PaymentChannelCreateRequest = z.infer<typeof PaymentChannelCreateRequest>;

export const PaymentChannelUpdateRequest = z.object({ status: z.enum(['active', 'disabled']) });

export interface PaymentChannelDto {
  id: string;
  provider: 'paynow';
  name: string;
  currency: 'USD' | 'ZWG';
  mode: 'live' | 'simulator';
  status: 'active' | 'disabled';
  /** The result URL to register with the gateway. */
  result_url: string;
  integration_id: string | null; // shown masked
  auth_email: string | null;
  created_at: string;
}

export const ReconciliationQuery = z.object({ date: BusinessDate.optional(), currency: ProductCurrency.default('USD') });

export interface ReconciliationDto {
  date: string;
  currency: 'USD' | 'ZWG';
  /** Per collection channel: money received that day, and the ledger clearing balance to match to the provider statement. */
  channels: { channel: 'CASH' | 'BANK' | 'ECOCASH' | 'PAYNOW'; received_count: number; received: string; clearing_balance: string; disbursement_clearing_balance: string }[];
  suspense: { count: number; total: string; ledger_balance: string };
  overpayments: string;
  reversals_pending: number;
  /** Wallet payouts whose outcome is not known yet: look up, never re-send. */
  payouts_unresolved: { id: string; loan_id: string; amount: string; status: string; created_at: string }[];
  /** Gateway checkouts still waiting after 30 minutes. */
  checkouts_stale: { id: string; loan_id: string; amount: string; status: string; created_at: string }[];
  webhook_errors: { id: string; received_at: string; provider_status: string; error: string | null }[];
}
