import type { ApplicationState } from '@lendgrid/schemas';

export const STATE_LABEL: Record<ApplicationState, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  IN_VERIFICATION: 'Verifying',
  IN_REVIEW: 'In review',
  REFERRED: 'Referred',
  APPROVED: 'Approved',
  DECLINED: 'Declined',
  WITHDRAWN: 'Withdrawn',
};

const STYLE: Record<ApplicationState, string> = {
  DRAFT: 'bg-canvas text-ink-soft ring-line',
  SUBMITTED: 'bg-warn-soft text-warn ring-gold-400/40',
  IN_VERIFICATION: 'bg-warn-soft text-warn ring-gold-400/40',
  IN_REVIEW: 'bg-forest-50 text-forest-800 ring-forest-100',
  REFERRED: 'bg-warn-soft text-warn ring-gold-400/40',
  APPROVED: 'bg-forest-800 text-white ring-forest-800',
  DECLINED: 'bg-danger-soft text-danger ring-danger/20',
  WITHDRAWN: 'bg-canvas text-muted ring-line',
};

export function StatePill({ state }: { state: ApplicationState }) {
  return <span className={`inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${STYLE[state]}`}>{STATE_LABEL[state]}</span>;
}
