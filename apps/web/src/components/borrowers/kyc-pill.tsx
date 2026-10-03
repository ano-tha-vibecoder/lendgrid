import type { BorrowerSummaryDto } from '@lendgrid/schemas';

const STYLES: Record<BorrowerSummaryDto['kyc_status'], [string, string]> = {
  verified: ['bg-forest-50 text-forest-800 ring-forest-100', 'KYC verified'],
  pending: ['bg-canvas text-ink-soft ring-line', 'KYC pending'],
  manual_review: ['bg-warn-soft text-warn ring-gold-400/40', 'KYC review'],
  failed: ['bg-danger-soft text-danger ring-danger/20', 'KYC failed'],
};

export function KycPill({ status }: { status: BorrowerSummaryDto['kyc_status'] }) {
  const [style, label] = STYLES[status];
  return <span className={`inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${style}`}>{label}</span>;
}

export function Flag({ children }: { children: React.ReactNode }) {
  return <span className="inline-flex whitespace-nowrap rounded-full bg-warn-soft px-2.5 py-0.5 text-xs font-semibold text-warn ring-1 ring-gold-400/40">{children}</span>;
}
