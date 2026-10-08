'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { CaseSummaryDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { BucketPill, CASE_STATUS_LABEL } from '@/components/collections/bits';
import { errorText } from '@/components/payments/payment-bits';
import { Alert, Spinner } from '@/components/ui';
import { formatDate, formatMoney } from '@/lib/format';

const WHO = [
  { key: 'me', label: 'My cases' },
  { key: 'all', label: 'Everyone' },
  { key: 'unassigned', label: 'Unassigned' },
] as const;
const BUCKETS = ['1-7', '8-30', '31-60', '61-90', '90+'] as const;

export default function CollectionsPage() {
  const { call, can } = useSession();
  const [who, setWho] = useState<(typeof WHO)[number]['key']>('me');
  const [bucket, setBucket] = useState<string | null>(null);
  const [rows, setRows] = useState<CaseSummaryDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRows(null);
    call<{ data: CaseSummaryDto[] }>(`/collections/worklist?assigned_to=${who}${bucket ? `&bucket=${bucket}` : ''}`).then((r) => setRows(r.data)).catch((e: unknown) => setError(errorText(e)));
  }, [call, who, bucket]);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight">Collections</h1>
        {can('loan.read') ? <Link href="/collections/settings" className="text-sm font-semibold text-forest-700 hover:underline">Reminders and contact rules →</Link> : null}
      </div>
      <p className="mt-1 text-sm text-muted">Loans in arrears, highest priority first (amount at risk, weighted towards early arrears). Updated every morning.</p>

      <div className="mt-6 flex flex-wrap items-center gap-1" role="tablist" aria-label="Whose cases">
        {WHO.map((w) => (
          <button key={w.key} type="button" role="tab" aria-selected={who === w.key} onClick={() => setWho(w.key)}
            className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition ${who === w.key ? 'bg-forest-800 text-white' : 'text-ink-soft hover:bg-surface'}`}>{w.label}</button>
        ))}
        <span className="mx-2 h-5 w-px bg-line" />
        {BUCKETS.map((b) => (
          <button key={b} type="button" aria-pressed={bucket === b} onClick={() => setBucket(bucket === b ? null : b)}
            className={`rounded-full px-2.5 py-1 text-xs font-semibold ring-1 ${bucket === b ? 'bg-ink text-white ring-ink' : 'ring-line hover:bg-surface'}`}>{b} days</button>
        ))}
      </div>

      <div className="mt-4">
        {error ? <Alert tone="danger" title={error} /> : null}
        {!rows && !error ? <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>
          : rows && rows.length === 0 ? <p className="rounded-2xl border border-dashed border-line-strong bg-surface/60 p-10 text-center text-sm text-muted">No cases here. Loans that miss a payment appear the next morning.</p>
            : rows ? (
              <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
                <table className="w-full min-w-[820px] text-left text-sm">
                  <thead className="border-b border-line text-xs uppercase tracking-wider text-muted">
                    <tr>
                      <th className="px-4 py-3 font-semibold">Borrower</th><th className="px-4 py-3 font-semibold">Arrears</th><th className="px-4 py-3 text-right font-semibold">Overdue</th>
                      <th className="px-4 py-3 font-semibold">Status</th><th className="px-4 py-3 font-semibold">Promise</th><th className="px-4 py-3 font-semibold">Last contact</th><th className="px-4 py-3 font-semibold">Officer</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {rows.map((c) => (
                      <tr key={c.id} className="transition hover:bg-canvas/60">
                        <td className="px-4 py-3">
                          <Link href={`/collections/${c.id}`} className="font-semibold text-ink hover:text-forest-700 hover:underline">{c.borrower.name}</Link>
                          <div className="font-mono text-xs text-muted">{c.loan.loan_number}</div>
                        </td>
                        <td className="px-4 py-3"><BucketPill bucket={c.bucket} dpd={c.days_past_due} /></td>
                        <td className="px-4 py-3 text-right font-semibold tabular-nums">{formatMoney(c.overdue, c.loan.currency)}</td>
                        <td className="px-4 py-3">{CASE_STATUS_LABEL[c.status]}</td>
                        <td className="px-4 py-3 text-xs">{c.open_promise ? `${formatMoney(c.open_promise.amount, c.loan.currency)} by ${formatDate(c.open_promise.promised_on)}` : '–'}</td>
                        <td className="px-4 py-3 text-xs text-muted">{c.last_action_at ? formatDate(c.last_action_at) : 'Not yet'}</td>
                        <td className="px-4 py-3 text-xs">{c.assigned_to?.name ?? 'Unassigned'}</td>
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
