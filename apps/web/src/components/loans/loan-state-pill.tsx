import type { LoanStateDto } from '@lendgrid/schemas';

export const LOAN_STATE_LABEL: Record<LoanStateDto, string> = {
  OFFERED: 'Offered',
  PENDING_DISBURSEMENT: 'To pay out',
  ACTIVE: 'Active',
  IN_ARREARS: 'In arrears',
  CLOSED: 'Closed',
  WRITTEN_OFF: 'Written off',
  CANCELLED: 'Cancelled',
};

const STYLE: Record<LoanStateDto, string> = {
  OFFERED: 'bg-warn-soft text-warn ring-gold-400/40',
  PENDING_DISBURSEMENT: 'bg-forest-50 text-forest-800 ring-forest-100',
  ACTIVE: 'bg-forest-800 text-white ring-forest-800',
  IN_ARREARS: 'bg-danger-soft text-danger ring-danger/20',
  CLOSED: 'bg-canvas text-ink-soft ring-line',
  WRITTEN_OFF: 'bg-danger-soft text-danger ring-danger/20',
  CANCELLED: 'bg-canvas text-muted ring-line',
};

export function LoanStatePill({ state }: { state: LoanStateDto }) {
  return <span className={`inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${STYLE[state]}`}>{LOAN_STATE_LABEL[state]}</span>;
}
