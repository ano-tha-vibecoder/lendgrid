import type { ProductStatus } from '@lendgrid/schemas';

const STYLES: Record<ProductStatus, string> = {
  active: 'bg-forest-50 text-forest-800 ring-forest-100',
  draft: 'bg-warn-soft text-warn ring-gold-400/40',
  retired: 'bg-canvas text-muted ring-line',
};

const LABEL: Record<ProductStatus, string> = { active: 'Live', draft: 'Draft', retired: 'Retired' };

export function StatusPill({ status }: { status: ProductStatus }) {
  return <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${STYLES[status]}`}>{LABEL[status]}</span>;
}
