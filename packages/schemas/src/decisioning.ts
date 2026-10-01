import { z } from 'zod';

const money = z.number().finite().min(0).max(1_000_000);

/** Applicant inputs, as captured by the officer. Never contains gender, religion, ethnicity, marital status or home district. */
export const ApplicantInput = z.object({
  name: z.string().trim().max(120).default(''),
  loc: z.string().trim().max(120).default(''),
  product: z.enum(['trader', 'agri']),
  sector: z.enum(['veg', 'grocery', 'clothing', 'salon', 'food', 'hardware', 'transport']).default('grocery'),
  tenure: z.number().int().min(0).max(1200).default(0),
  premises: z.enum(['mobile', 'stall', 'rented', 'owned']).default('stall'),
  daily: money.default(0),
  days: z.number().int().min(0).max(40).default(0),
  stock: money.default(0),
  claim: money.default(0),
  crop: z.enum(['tobacco', 'maize', 'soya']).default('tobacco'),
  years: z.number().int().min(0).max(100).default(0),
  ha: z.number().finite().min(0).max(1000).default(0),
  yield: z.number().finite().min(0).max(100_000).default(0),
  price: z.number().finite().min(0).max(100).default(0),
  costs: money.default(0),
  contract: z.enum(['yes', 'no']).default('no'),
  oblig: money.default(0),
  informal: money.default(0),
  history: z.enum(['none', 'one', 'two', 'past', 'now']).default('none'),
  bureau: z.enum(['nofile', 'clean', 'adverse', 'writtenoff']).default('nofile'),
  support: z.enum(['none', 'guarantor', 'group']).default('none'),
  mukando: z.enum(['yes', 'no']).default('no'),
  checks: z.array(z.number().int().min(1).max(5)).length(5),
  amount: z.number().finite().positive().max(1_000_000),
  term: z.number().int().min(1).max(24),
  rate: z.number().finite().min(0).max(100),
  fee: z.number().finite().min(0).max(100).default(0),
});
export type ApplicantInput = z.infer<typeof ApplicantInput>;

export const TransactionCategory = z.enum([
  'business_in', 'crop_in', 'loan_in', 'cash_in', 'transfer_in', 'other_in',
  'supplier', 'cash_out', 'airtime', 'utility', 'betting', 'loan_repay', 'fees', 'transfer_out', 'other_out', 'reversal',
]);

export const StatementInput = z.object({
  rows: z
    .array(
      z.object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        desc: z.string().max(300),
        amt: z.number().finite().min(-1_000_000).max(1_000_000),
        bal: z.number().finite().nullable(),
      }),
    )
    .min(1)
    .max(5000),
  skipped: z.number().int().min(0).default(0),
  /** Officer corrections: row index → category. */
  overrides: z.record(z.string().regex(/^\d+$/), TransactionCategory).default({}),
  doc_flags: z.array(z.object({ severity: z.enum(['high', 'medium']), msg: z.string().max(300) })).max(20).default([]),
});
export type StatementInput = z.infer<typeof StatementInput>;

export const ScoreRunRequest = z.object({
  /** The lender's own application reference. */
  applicant_ref: z.string().trim().min(1).max(64),
  applicant: ApplicantInput,
  consent: z.object({ given: z.boolean(), version: z.string().trim().min(1).max(64) }),
  statement: StatementInput.nullable().default(null),
  /** Defaults to the champion version. */
  scorecard_version: z.string().trim().max(64).optional(),
});
export type ScoreRunRequest = z.infer<typeof ScoreRunRequest>;

export const OVERRIDE_REASONS = [
  'Cash sales not visible on the wallet',
  'Strong guarantor or group',
  'Verified documents (receipts, invoices)',
  'Known repeat customer',
  'Data or statement error',
  'Risk not captured by the score',
  'Policy exception',
  'Other',
] as const;

export const DecisionRequest = z
  .object({
    score_run_id: z.uuid(),
    decision: z.enum(['approve', 'refer', 'decline']),
    /** Amount approved in US dollars; 0 unless approving. */
    amount: z.number().finite().min(0).max(1_000_000),
    reason_category: z.enum(OVERRIDE_REASONS).nullable().default(null),
    reason: z.string().trim().max(2000).default(''),
  })
  .refine((d) => d.decision === 'approve' || d.amount === 0, { path: ['amount'], message: 'Only an approval carries an amount' });
export type DecisionRequest = z.infer<typeof DecisionRequest>;

export const SignoffRequest = z.object({
  approved: z.boolean(),
  note: z.string().trim().max(1000).default(''),
});
export type SignoffRequest = z.infer<typeof SignoffRequest>;
