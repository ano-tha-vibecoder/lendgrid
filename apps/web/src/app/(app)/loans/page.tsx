'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { DisbursementDto, LoanStateDto, LoanSummaryDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { LoanStatePill } from '@/components/loans/loan-state-pill';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatMoney } from '@/lib/format';

const TABS: { key: string; label: string; state?: LoanStateDto }[] = [
  { key: 'all', label: 'All' },
  { key: 'OFFERED', label: 'Offered', state: 'OFFERED' },
  { key: 'PENDING_DISBURSEMENT', label: 'To pay out', state: 'PENDING_DISBURSEMENT' },
  { key: 'ACTIVE', label: 'Active', state: 'ACTIVE' },
  { key: 'CLOSED', label: 'Repaid', state: 'CLOSED' },
  { key: 'CANCELLED', label: 'Cancelled', state: 'CANCELLED' },
];

export default function LoansPage() {
  const { call, can } = useSession();
  const [tab, setTab] = useState(TABS[0]!);
  const [rows, setRows] = useState<LoanSummaryDto[] | null>(null);
  const [toApprove, setToApprove] = useState<DisbursementDto[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRows(null);
    call<{ data: LoanSummaryDto[] }>(`/loans${tab.state ? `?state=${tab.state}` : ''}`)
      .then((r) => setRows(r.data))
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load loans'));
  }, [call, tab]);

  useEffect(() => {
    if (!can('loan.disburse.approve')) return;
    void call<{ data: DisbursementDto[] }>('/disbursements?status=pending_approval').then((r) => setToApprove(r.data)).catch(() => undefined);
  }, [call, can]);

  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight">Loans</h1>
        {can('loan.migrate') ? <Link href="/loans/import" className="text-sm font-semibold text-forest-700 hover:underline">Migrate a loan book…</Link> : null}
      </div>
      <p className="mt-1 text-sm text-muted">Offers are made from approved applications. Payouts need a second person to approve.</p>
      {toApprove.length ? (
        <div className="mt-4">
          <Alert tone="warn" title={`${toApprove.length} payout${toApprove.length === 1 ? '' : 's'} waiting for your approval`}>
            {toApprove.map((d) => (
              <div key={d.id}>
                <Link href={`/loans/${d.loan_id}`} className="font-semibold underline">{formatMoney(d.amount, d.currency)} by {d.channel}</Link> requested by {d.maker.name}
              </div>
            ))}
          </Alert>
        </div>
      ) : null}
      <div role="tablist" aria-label="Loan state" className="mt-6 flex flex-wrap gap-1">
        {TABS.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab.key === t.key} onClick={() => setTab(t)}
            className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition ${tab.key === t.key ? 'bg-forest-800 text-white' : 'text-ink-soft hover:bg-surface'}`}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="mt-4">
        {error ? <Alert tone="danger" title={error} /> : null}
        {!rows && !error ? (
          <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>
        ) : rows && rows.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-line-strong bg-surface/60 p-10 text-center text-sm text-muted">No loans here yet.</p>
        ) : rows ? (
          <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead className="border-b border-line text-xs uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-4 py-3 font-semibold">Loan</th>
                  <th className="px-4 py-3 font-semibold">Borrower</th>
                  <th className="px-4 py-3 font-semibold">Amount</th>
                  <th className="px-4 py-3 font-semibold">Paid out</th>
                  <th className="px-4 py-3 font-semibold">Matures</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((l) => (
                  <tr key={l.id} className="transition hover:bg-canvas/60">
                    <td className="px-4 py-3">
                      <Link href={`/loans/${l.id}`} className="font-mono font-semibold text-ink hover:text-forest-700 hover:underline">{l.loan_number}</Link>
                      <div className="text-xs text-muted">{l.product_name}{l.product_name && l.legacy_number ? ' · ' : ''}{l.legacy_number ? <>was <span className="font-mono">{l.legacy_number}</span></> : null}</div>
                    </td>
                    <td className="px-4 py-3"><Link href={`/borrowers/${l.borrower.id}`} className="hover:underline">{l.borrower.name}</Link></td>
                    <td className="px-4 py-3 tabular-nums">{formatMoney(l.principal, l.currency)}</td>
                    <td className="px-4 py-3 tabular-nums text-muted">{l.disbursed_on ?? '–'}</td>
                    <td className="px-4 py-3 tabular-nums text-muted">{l.maturity_on ?? '–'}</td>
                    <td className="px-4 py-3"><LoanStatePill state={l.state} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </>
  );
}
