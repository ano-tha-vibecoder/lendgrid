'use client';

import { useEffect, useState } from 'react';
import type { JournalEntryDto, TrialBalanceDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatDate, formatMoney, todayInHarare } from '@/lib/format';

export default function LedgerPage() {
  const { call, can } = useSession();
  const [currency, setCurrency] = useState<'USD' | 'ZWG'>('USD');
  const [asOf, setAsOf] = useState(todayInHarare());
  const [tb, setTb] = useState<TrialBalanceDto | null>(null);
  const [entries, setEntries] = useState<JournalEntryDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!can('ledger.read')) return;
    setTb(null);
    call<TrialBalanceDto>(`/ledger/trial-balance?currency=${currency}&as_of=${asOf}`)
      .then(setTb)
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load the trial balance'));
  }, [call, can, currency, asOf]);

  useEffect(() => {
    if (!can('ledger.read')) return;
    call<{ data: JournalEntryDto[] }>('/ledger/entries?limit=25')
      .then((r) => setEntries(r.data))
      .catch(() => setEntries([]));
  }, [call, can]);

  if (!can('ledger.read')) return <Alert tone="warn" title="You don't have permission to view the ledger." />;

  // Hide accounts that have never moved, so the trial balance reads like one.
  const rows = tb?.rows.filter((r) => r.debits !== '0.00' || r.credits !== '0.00') ?? [];
  const money = (d: string) => formatMoney(d, currency);
  return (
    <>
      <h1 className="text-2xl font-bold tracking-tight">Ledger</h1>
      <p className="mt-1 text-sm text-muted">Double-entry, per currency. Entries are never edited; corrections are reversals.</p>

      <div className="mt-6 flex flex-wrap items-end gap-3">
        <div role="group" aria-label="Currency" className="inline-flex rounded-xl border border-line-strong bg-surface p-1">
          {(['USD', 'ZWG'] as const).map((c) => (
            <button
              key={c}
              type="button"
              aria-pressed={currency === c}
              onClick={() => setCurrency(c)}
              className={`rounded-lg px-4 py-1.5 text-sm font-semibold transition ${currency === c ? 'bg-forest-800 text-white' : 'text-ink-soft hover:bg-canvas'}`}
            >
              {c}
            </button>
          ))}
        </div>
        <label className="text-sm font-semibold">
          <span className="mr-2">As of</span>
          <input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} className="h-10 rounded-xl border border-line-strong bg-surface px-3 font-normal" />
        </label>
      </div>

      {error ? <div className="mt-4"><Alert tone="danger" title={error} /></div> : null}

      <section className="mt-4 overflow-x-auto rounded-2xl border border-line bg-surface">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="font-semibold">Trial balance</h2>
          {tb ? (
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${tb.balanced ? 'bg-forest-50 text-forest-800' : 'bg-danger-soft text-danger'}`}>
              {tb.balanced ? 'Balanced' : 'Out of balance'}
            </span>
          ) : null}
        </div>
        {!tb ? (
          <div className="grid place-items-center py-10 text-forest-700">
            <Spinner />
          </div>
        ) : rows.length === 0 ? (
          <p className="p-6 text-sm text-muted">No postings in {currency} up to {formatDate(asOf)}.</p>
        ) : (
          <table className="w-full min-w-[640px] text-sm tabular-nums">
            <thead className="text-xs uppercase tracking-wider text-muted">
              <tr>
                <th className="px-4 py-2 text-left font-semibold">Account</th>
                <th className="px-4 py-2 text-left font-semibold">Type</th>
                <th className="px-4 py-2 text-right font-semibold">Debits</th>
                <th className="px-4 py-2 text-right font-semibold">Credits</th>
                <th className="px-4 py-2 text-right font-semibold">Balance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="px-4 py-2">
                    {r.name}
                    <div className="font-mono text-xs text-muted">{r.code}</div>
                  </td>
                  <td className="px-4 py-2 capitalize text-muted">{r.type}</td>
                  <td className="px-4 py-2 text-right">{money(r.debits)}</td>
                  <td className="px-4 py-2 text-right">{money(r.credits)}</td>
                  <td className="px-4 py-2 text-right font-semibold">
                    {r.balance.startsWith('-') ? `${money(r.balance.slice(1))} Cr` : `${money(r.balance)} Dr`}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="border-t border-line-strong font-semibold">
              <tr>
                <td className="px-4 py-2" colSpan={2}>Total</td>
                <td className="px-4 py-2 text-right">{money(tb.totals.debits)}</td>
                <td className="px-4 py-2 text-right">{money(tb.totals.credits)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        )}
      </section>

      <section className="mt-6 rounded-2xl border border-line bg-surface">
        <h2 className="border-b border-line px-4 py-3 font-semibold">Recent journal entries</h2>
        {!entries ? (
          <div className="grid place-items-center py-10 text-forest-700"><Spinner /></div>
        ) : entries.length === 0 ? (
          <p className="p-6 text-sm text-muted">No entries yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {entries.map((e) => (
              <li key={e.id} className="px-4 py-3 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-semibold">
                    {e.entry_type.replace('_', ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase())}
                    {e.memo ? <span className="font-normal text-muted"> · {e.memo}</span> : null}
                  </span>
                  <span className="text-xs text-muted">
                    {formatDate(e.effective_on)}
                    {e.posted_by ? ` · ${e.posted_by}` : ' · system'}
                    {e.reversed_by_entry_id ? ' · reversed' : ''}
                  </span>
                </div>
                <table className="mt-2 w-full text-xs tabular-nums">
                  <tbody>
                    {e.lines.map((l, i) => (
                      <tr key={i}>
                        <td className={`py-0.5 font-mono ${l.credit !== '0.00' ? 'pl-6' : ''}`}>{l.account_code}</td>
                        <td className="py-0.5 text-right">{l.debit !== '0.00' ? formatMoney(l.debit, l.currency) : ''}</td>
                        <td className="py-0.5 text-right">{l.credit !== '0.00' ? formatMoney(l.credit, l.currency) : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
