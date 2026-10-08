'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { LoanSummaryDto, PaymentDto, PaymentImportResultDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { errorText, PaymentItem, SmallBtn } from '@/components/payments/payment-bits';
import { Alert, Spinner } from '@/components/ui';
import { formatMoney } from '@/lib/format';

const TABS = [
  { key: 'all', label: 'All', query: '' },
  { key: 'unmatched', label: 'In suspense', query: '?status=unmatched' },
  { key: 'reversals', label: 'Reversals to approve', query: '?reversal_pending=true' },
] as const;

export default function PaymentsPage() {
  const { call, can } = useSession();
  const [tab, setTab] = useState<(typeof TABS)[number]>(TABS[0]);
  const [rows, setRows] = useState<PaymentDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => call<{ data: PaymentDto[] }>(`/payments${tab.query}`).then((r) => setRows(r.data)), [call, tab]);
  useEffect(() => {
    setRows(null);
    void load().catch((e: unknown) => setError(errorText(e)));
  }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight">Payments</h1>
        {can('payment.write') ? <Link href="/reconciliation" className="text-sm font-semibold text-forest-700 hover:underline">Daily reconciliation →</Link> : null}
      </div>
      <p className="mt-1 text-sm text-muted">Repayments from pay links (Paynow, EcoCash), cash and bank. Money that names no loan waits in suspense until someone matches it.</p>

      {can('payment.write') ? <ImportPanel onDone={load} /> : null}

      <div role="tablist" aria-label="Payments" className="mt-6 flex flex-wrap gap-1">
        {TABS.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab.key === t.key} onClick={() => setTab(t)}
            className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition ${tab.key === t.key ? 'bg-forest-800 text-white' : 'text-ink-soft hover:bg-surface'}`}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="mt-4 space-y-3">
        {error ? <Alert tone="danger" title={error} /> : null}
        {rows === null ? <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>
          : rows.length === 0 ? <p className="rounded-2xl border border-dashed border-line-strong bg-surface/60 p-10 text-center text-sm text-muted">Nothing here.</p>
            : (
              <ul className="space-y-2">
                {rows.map((p) => (
                  <PaymentItem key={p.id} p={p} busy={busy} run={run} showLoan
                    footer={p.status === 'unmatched' && !p.reversal && can('payment.write') ? <MatchForm payment={p} busy={busy} run={run} /> : null} />
                ))}
              </ul>
            )}
      </div>
    </>
  );
}

function MatchForm({ payment, busy, run }: { payment: PaymentDto; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<void> }) {
  const { call } = useSession();
  const [number, setNumber] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const match = () =>
    run(async () => {
      const found = (await call<{ data: LoanSummaryDto[] }>(`/loans?loan_number=${encodeURIComponent(number.trim())}`)).data[0];
      if (!found) {
        setHint(`No loan ${number.trim().toUpperCase()}`);
        return;
      }
      setHint(null);
      await call(`/payments/${payment.id}/allocate`, { method: 'POST', body: { loan_id: found.id } });
    });
  return (
    <div className="-mx-3 -mb-3 mt-3 flex flex-wrap items-center gap-2 border-t border-line px-3 py-2 text-sm">
      <span className="text-muted">Put on loan</span>
      <input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="LN-2026-000123" aria-label="Loan number"
        className="h-9 w-44 rounded-lg border border-line-strong bg-surface px-2 font-mono uppercase" />
      <SmallBtn primary disabled={busy || number.trim().length < 6} onClick={() => void match()}>Match and allocate</SmallBtn>
      {hint ? <span className="text-xs text-danger">{hint}</span> : null}
    </div>
  );
}

const OUTCOME: Record<string, string> = { allocated: 'text-forest-700', unmatched: 'text-warn', duplicate: 'text-muted', rejected: 'text-danger' };

function ImportPanel({ onDone }: { onDone(): Promise<unknown> }) {
  const { call } = useSession();
  const [open, setOpen] = useState(false);
  const [csv, setCsv] = useState('');
  const [filename, setFilename] = useState<string | undefined>();
  const [preview, setPreview] = useState<PaymentImportResultDto | null>(null);
  const [done, setDone] = useState<PaymentImportResultDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState(() => crypto.randomUUID());

  const send = async (dryRun: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const body = { provider: 'bank', currency: 'USD', csv, dry_run: dryRun, ...(filename ? { filename } : {}) };
      const r = await call<PaymentImportResultDto>('/payments/import', { method: 'POST', body, ...(dryRun ? {} : { headers: { 'Idempotency-Key': key } }) });
      if (dryRun) setPreview(r);
      else {
        setDone(r);
        setPreview(null);
        setCsv('');
        setKey(crypto.randomUUID());
        await onDone();
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div className="mt-4">
        <SmallBtn onClick={() => setOpen(true)}>Import a bank statement (CSV)…</SmallBtn>
        {done ? <span className="ml-3 text-sm text-forest-700">Imported: {done.totals.allocated} allocated, {done.totals.unmatched} to suspense, {done.totals.duplicate} already recorded.</span> : null}
      </div>
    );
  }
  return (
    <section className="mt-4 rounded-2xl border border-line bg-surface p-5">
      <div className="mb-2 flex items-center justify-between"><h2 className="font-semibold">Import a bank statement</h2><button type="button" onClick={() => setOpen(false)} className="text-sm text-muted hover:underline">Close</button></div>
      <p className="text-sm text-muted">CSV with a header row: <code className="font-mono">date, amount, reference, transaction_id</code>. Rows whose reference contains a loan number are allocated; the rest go to suspense. A transaction id already recorded is skipped.</p>
      <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
        <input type="file" accept=".csv,text/csv" aria-label="CSV file" onChange={async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          setFilename(f.name);
          setCsv(await f.text());
          setPreview(null);
        }} />
      </div>
      <textarea value={csv} onChange={(e) => { setCsv(e.target.value); setPreview(null); }} rows={5} placeholder={'date,amount,reference,transaction_id\n2026-10-01,55.00,LN-2026-000123,FT26274XK1'}
        className="mt-3 w-full rounded-xl border border-line-strong bg-canvas p-3 font-mono text-xs" />
      {error ? <div className="mt-3"><Alert tone="danger" title={error} /></div> : null}
      {preview ? (
        <div className="mt-3 overflow-x-auto">
          <p className="mb-2 text-sm">
            {preview.totals.rows} rows · <span className="text-forest-700">{preview.totals.allocated} to allocate</span> · <span className="text-warn">{preview.totals.unmatched} to suspense</span> · {preview.totals.duplicate} already recorded · <span className="text-danger">{preview.totals.rejected} rejected</span> · total {formatMoney(preview.totals.amount, 'USD')}
          </p>
          <table className="w-full min-w-[560px] text-left text-xs">
            <thead className="text-muted"><tr><th className="py-1">Line</th><th>Amount</th><th>Reference</th><th>Transaction</th><th>Outcome</th></tr></thead>
            <tbody className="divide-y divide-line">
              {preview.rows.map((r) => (
                <tr key={r.line}><td className="py-1">{r.line}</td><td className="tabular-nums">{r.amount ?? '–'}</td><td>{r.reference ?? '–'}</td><td className="font-mono">{r.transaction_id ?? '–'}</td>
                  <td className={`font-semibold ${OUTCOME[r.outcome]}`}>{r.outcome}{r.loan_number ? ` → ${r.loan_number}` : ''}{r.message ? <span className="font-normal text-muted"> · {r.message}</span> : null}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="mt-3 flex gap-2">
        <SmallBtn disabled={busy || !csv.trim()} onClick={() => void send(true)}>Check the file</SmallBtn>
        <SmallBtn primary disabled={busy || !preview || preview.totals.allocated + preview.totals.unmatched === 0} onClick={() => void send(false)}>Post {preview ? preview.totals.allocated + preview.totals.unmatched : ''} payments</SmallBtn>
      </div>
    </section>
  );
}
