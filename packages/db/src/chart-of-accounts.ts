import type { LedgerAccountType } from './schema/ledger.js';

/** Payment channels that get their own clearing accounts. */
export const LEDGER_CHANNELS = ['CASH', 'BANK', 'ECOCASH', 'PAYNOW'] as const;
export type LedgerChannel = (typeof LEDGER_CHANNELS)[number];

export interface AccountTemplate {
  code: string;
  type: LedgerAccountType;
  name: string;
}

/**
 * The chart every tenant gets, once per currency it lends in (docs/03-ARCHITECTURE.md §5.3).
 * Clearing accounts are assets: money in transit between the lender's float and the borrower.
 * Per-loan detail is a sub-ledger (`loan_id` on journal lines), not one account per loan.
 */
export const CHART_OF_ACCOUNTS: readonly AccountTemplate[] = [
  { code: 'LOAN_PRINCIPAL_RECEIVABLE', type: 'asset', name: 'Loan principal receivable' },
  { code: 'INTEREST_RECEIVABLE', type: 'asset', name: 'Interest receivable' },
  { code: 'FEE_RECEIVABLE', type: 'asset', name: 'Fee receivable' },
  { code: 'PENALTY_RECEIVABLE', type: 'asset', name: 'Penalty receivable' },
  { code: 'INTEREST_INCOME', type: 'income', name: 'Interest income' },
  { code: 'FEE_INCOME', type: 'income', name: 'Fee income' },
  { code: 'PENALTY_INCOME', type: 'income', name: 'Penalty income' },
  { code: 'RECOVERY_INCOME', type: 'income', name: 'Recoveries on written-off loans' },
  { code: 'WRITE_OFF_EXPENSE', type: 'expense', name: 'Loan write-off expense' },
  { code: 'SUSPENSE', type: 'liability', name: 'Unallocated receipts (suspense)' },
  { code: 'LOAN_OVERPAYMENT', type: 'liability', name: 'Overpayments held for borrowers' },
  { code: 'INSURANCE_PAYABLE', type: 'liability', name: 'Credit insurance payable' },
  { code: 'OWNER_EQUITY', type: 'equity', name: 'Lending capital' },
  // Contra to the receivables brought over from the lender's previous system at cutover (loan-book import).
  { code: 'MIGRATION_OPENING', type: 'equity', name: 'Opening balances migrated' },
  ...LEDGER_CHANNELS.flatMap((ch): AccountTemplate[] => [
    { code: `DISBURSEMENT_CLEARING:${ch}`, type: 'asset', name: `Disbursement clearing (${ch.toLowerCase()})` },
    { code: `COLLECTION_CLEARING:${ch}`, type: 'asset', name: `Collection clearing (${ch.toLowerCase()})` },
  ]),
];

export type AccountCode = (typeof CHART_OF_ACCOUNTS)[number]['code'];
