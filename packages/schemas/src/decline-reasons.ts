import { z } from 'zod';

/** Codes stored on every decline; shown to the borrower and used in fairness monitoring (docs/02 §6.1 D). */
export const DECLINE_REASONS = {
  LOW_AFFORDABILITY: 'Repayments would be too high for the income we could verify',
  INSUFFICIENT_INCOME_EVIDENCE: 'Not enough evidence of income',
  ADVERSE_CREDIT_HISTORY: 'Recent repayment problems on other loans',
  OVER_INDEBTED: 'Too much existing debt',
  KYC_NOT_VERIFIED: 'Identity could not be verified',
  INCOMPLETE_DOCUMENTS: 'Required documents missing or not acceptable',
  POLICY_KNOCKOUT: 'Does not meet the product rules',
  SUSPECTED_FRAUD: 'Information could not be confirmed',
  OTHER: 'Other (explained in the note)',
} as const;
export type DeclineReason = keyof typeof DECLINE_REASONS;
export const DeclineReasonCode = z.enum(Object.keys(DECLINE_REASONS) as [DeclineReason, ...DeclineReason[]]);
