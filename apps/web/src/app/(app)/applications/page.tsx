'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { ApplicationState, ApplicationSummaryDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { STATE_LABEL, StatePill } from '@/components/applications/state-pill';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/format';

/** Queue tabs: what each role works on, oldest first (SLA order) for the work queues. */
const TABS: { key: string; label: string; state?: ApplicationState; sla: boolean; fraud?: boolean }[] = [
  { key: 'all', label: 'All', sla: false },
  { key: 'SUBMITTED', label: 'To verify', state: 'SUBMITTED', sla: true },
  { key: 'IN_VERIFICATION', label: 'Verifying', state: 'IN_VERIFICATION', sla: true },
  { key: 'IN_REVIEW', label: 'To decide', state: 'IN_REVIEW', sla: true },
  { key: 'REFERRED', label: 'Referred', state: 'REFERRED', sla: true },
  { key: 'FRAUD', label: 'Fraud review', sla: true, fraud: true },
  { key: 'DRAFT', label: 'Drafts', state: 'DRAFT', sla: false },
  { key: 'APPROVED', label: 'Approved', state: 'APPROVED', sla: false },
  { key: 'DECLINED', label: 'Declined', state: 'DECLINED', sla: false },
];

/** Whole days since the application entered its current state. */
const age = (iso: string) => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000));

export default function ApplicationsPage() {
  const { call, can } = useSession();
  const [tab, setTab] = useState(TABS[0]!);
  const [rows, setRows] = useState<ApplicationSummaryDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRows(null);
    const q = new URLSearchParams({ sort: tab.sla ? 'sla' : 'recent', ...(tab.state ? { state: tab.state } : {}), ...(tab.fraud ? { fraud: 'pending' } : {}) });
    call<{ data: ApplicationSummaryDto[] }>(`/applications?${q}`)
      .then((r) => setRows(r.data))
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load applications'));
  }, [call, tab]);

  return (
    <>
      <h1 className="text-2xl font-bold tracking-tight">Applications</h1>
      <p className="mt-1 text-sm text-muted">Start a new application from the borrower’s page. Work queues are oldest first.</p>
      <div role="tablist" aria-label="Queue" className="mt-6 flex flex-wrap gap-1">
        {TABS.filter((t) => !t.fraud || can('fraud.review')).map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab.key === t.key} onClick={() => setTab(t)}
            className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition ${tab.key === t.key ? 'bg-forest-800 text-white' : 'text-ink-soft hover:bg-surface'}`}>
            {t.label}
          </button>
        ))}
      </div>
      {tab.fraud ? (
        <p className="mt-3 text-sm"><Link href="/applications/fraud-report" className="font-semibold text-forest-700 hover:underline">How each fraud rule is performing →</Link></p>
      ) : null}
      <div className="mt-4">
        {error ? <Alert tone="danger" title={error} /> : null}
        {!rows && !error ? (
          <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>
        ) : rows && rows.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-line-strong bg-surface/60 p-10 text-center text-sm text-muted">Nothing in {tab.label.toLowerCase()}.</p>
        ) : rows ? (
          <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead className="border-b border-line text-xs uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-4 py-3 font-semibold">Borrower</th>
                  <th className="px-4 py-3 font-semibold">Product</th>
                  <th className="px-4 py-3 font-semibold">Amount</th>
                  <th className="px-4 py-3 font-semibold">Officer</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 font-semibold">Waiting</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((a) => (
                  <tr key={a.id} className="transition hover:bg-canvas/60">
                    <td className="px-4 py-3">
                      <Link href={`/applications/${a.id}`} className="font-semibold text-ink hover:text-forest-700 hover:underline">{a.borrower.display_name}</Link>
                      <div className="text-xs text-muted">Created {formatDate(a.created_at)}</div>
                    </td>
                    <td className="px-4 py-3">{a.product.name}<div className="font-mono text-xs text-muted">{a.product.code} v{a.product.version}</div></td>
                    <td className="px-4 py-3 tabular-nums">{formatMoney(a.requested_amount, a.currency)}<div className="text-xs text-muted">{a.requested_term} {a.term_unit}s</div></td>
                    <td className="px-4 py-3">{a.officer.name}</td>
                    <td className="px-4 py-3">
                      <StatePill state={a.state} />
                      {a.fraud_status === 'pending_review' ? <div className="mt-1 text-xs font-semibold text-warn">Fraud flags to review</div> : null}
                      {a.fraud_status === 'confirmed' ? <div className="mt-1 text-xs font-semibold text-danger">Fraud confirmed</div> : null}
                    </td>
                    <td className={`px-4 py-3 tabular-nums ${tab.sla && age(a.state_changed_at) >= 2 ? 'font-semibold text-danger' : 'text-muted'}`}>
                      {age(a.state_changed_at) === 0 ? 'Today' : `${age(a.state_changed_at)} day${age(a.state_changed_at) === 1 ? '' : 's'}`}
                      <span className="sr-only"> in {STATE_LABEL[a.state]}</span>
                    </td>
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
