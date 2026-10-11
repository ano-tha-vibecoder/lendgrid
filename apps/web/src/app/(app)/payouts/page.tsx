'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { PayoutBatchDetailDto, PayoutBatchDto, PayoutQueueDto, PayoutResultsDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatDate } from '@/lib/format';

const errorText = (e: unknown) => (e instanceof ApiError ? `${e.problem.title}${e.problem.detail ? `. ${e.problem.detail}` : ''}` : 'Something went wrong');
const money = (currency: string, amount: string) => `${currency === 'USD' ? 'US$' : 'ZWG '}${amount}`;
const OUTCOME: Record<string, { label: string; tone: string }> = {
  confirm: { label: 'Paid: will confirm', tone: 'text-forest-800' },
  fail: { label: 'Failed', tone: 'text-danger' },
  unresolved: { label: 'Still waiting', tone: 'text-warn' },
  rejected: { label: 'Refused', tone: 'text-danger' },
  already_done: { label: 'Already done', tone: 'text-muted' },
};

/** EcoCash wallet payouts through EcoPay: batch the approved payouts, upload the file in EcoPay, import its results. */
export default function PayoutsPage() {
  const { call, can } = useSession();
  const [queue, setQueue] = useState<PayoutQueueDto | null>(null);
  const [open, setOpen] = useState<PayoutBatchDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => call<PayoutQueueDto>('/payout-batches').then(setQueue).catch((e: unknown) => setError(errorText(e))), [call]);
  useEffect(() => {
    if (can('loan.disburse.approve')) void load();
  }, [can, load]);

  if (!can('loan.disburse.approve')) return <Alert tone="warn" title="You don't have permission to manage payouts." />;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const openBatch = (id: string) => run(async () => setOpen(await call<PayoutBatchDetailDto>(`/payout-batches/${id}`)));
  const createBatch = (currency: 'USD' | 'ZWG') =>
    run(async () => {
      setOpen(await call<PayoutBatchDetailDto>('/payout-batches', { method: 'POST', body: { currency } }));
      await load();
    });

  return (
    <>
      <h1 className="text-2xl font-bold tracking-tight">Payouts</h1>
      <p className="mt-1 text-sm text-muted">
        EcoCash wallet payouts go out through EcoPay bulk payments. Approved payouts wait here; put them in a batch, upload the file in EcoPay, then
        import EcoPay&apos;s results so each loan is activated or freed to be paid again.
      </p>
      <div className="mt-4 space-y-3">
        {error ? <Alert tone="danger" title={error} /> : null}
        {queue && queue.mode !== 'batch' ? (
          <Alert tone="info" title={`Wallet payouts are sent directly (${queue.provider}), not by batch file.`}>
            Batches are only used when the server runs with PAYOUT_PROVIDER=ecopay_batch.
          </Alert>
        ) : null}
      </div>

      {!queue ? (
        <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>
      ) : (
        <>
          <section className="mt-6 rounded-2xl border border-line bg-surface p-5">
            <h2 className="font-semibold">Waiting for a batch</h2>
            {queue.waiting.length === 0 ? (
              <p className="mt-2 text-sm text-muted">No approved EcoCash payouts are waiting.</p>
            ) : (
              <div className="mt-3 flex flex-wrap gap-3">
                {queue.waiting.map((w) => (
                  <div key={w.currency} className="flex items-center gap-4 rounded-xl border border-line px-4 py-3">
                    <div>
                      <div className="text-lg font-bold tabular-nums">{money(w.currency, w.total)}</div>
                      <div className="text-xs text-muted">{w.count} payout{w.count === 1 ? '' : 's'} in {w.currency}</div>
                    </div>
                    <button type="button" disabled={busy || queue.mode !== 'batch'} onClick={() => createBatch(w.currency)} className="h-10 rounded-lg bg-forest-800 px-4 text-sm font-semibold text-white disabled:opacity-60">
                      Create batch
                    </button>
                  </div>
                ))}
              </div>
            )}
            <p className="mt-3 text-xs text-muted">Creating a batch marks its payouts as sent: from then on they can only be resolved by EcoPay&apos;s results, never sent again.</p>
          </section>

          {open ? <BatchPanel batch={open} busy={busy} run={run} onChange={async (b) => { setOpen(b); await load(); }} onClose={() => setOpen(null)} /> : null}

          <section className="mt-6">
            <h2 className="font-semibold">Batches</h2>
            {queue.batches.length === 0 ? (
              <p className="mt-2 text-sm text-muted">No batches yet.</p>
            ) : (
              <div className="mt-3 overflow-x-auto rounded-2xl border border-line bg-surface">
                <table className="w-full min-w-[680px] text-left text-sm">
                  <thead className="border-b border-line text-xs uppercase tracking-wider text-muted">
                    <tr>
                      <th className="px-4 py-3 font-semibold">Created</th>
                      <th className="px-4 py-3 font-semibold">Total</th>
                      <th className="px-4 py-3 font-semibold">Payouts</th>
                      <th className="px-4 py-3 font-semibold">Status</th>
                      <th className="px-4 py-3" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {queue.batches.map((b) => (
                      <tr key={b.id}>
                        <td className="px-4 py-3">{formatDate(b.created_at)}<div className="text-xs text-muted">by {b.created_by.name ?? 'someone'}</div></td>
                        <td className="px-4 py-3 font-semibold tabular-nums">{money(b.currency, b.total)}</td>
                        <td className="px-4 py-3"><Counts b={b} /></td>
                        <td className="px-4 py-3">{b.status === 'closed' ? 'Closed' : b.downloaded_at ? 'Waiting for results' : 'File not downloaded'}</td>
                        <td className="px-4 py-3 text-right">
                          <button type="button" onClick={() => openBatch(b.id)} className="rounded-lg px-2 py-1 text-xs font-semibold text-forest-700 hover:bg-forest-50">Open</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </>
  );
}

function Counts({ b }: { b: PayoutBatchDto }) {
  return (
    <span className="text-xs">
      <span className="font-semibold text-forest-800">{b.counts.confirmed} paid</span> · <span className={b.counts.failed ? 'font-semibold text-danger' : ''}>{b.counts.failed} failed</span> ·{' '}
      <span className={b.counts.sent ? 'font-semibold text-warn' : ''}>{b.counts.sent} waiting</span>
    </span>
  );
}

function BatchPanel(props: { batch: PayoutBatchDetailDto; busy: boolean; run(fn: () => Promise<void>): Promise<void>; onChange(b: PayoutBatchDetailDto): Promise<void>; onClose(): void }) {
  const { call } = useSession();
  const { batch } = props;
  const [csv, setCsv] = useState('');
  const [filename, setFilename] = useState('');
  const [preview, setPreview] = useState<PayoutResultsDto | null>(null);

  const download = () =>
    props.run(async () => {
      const f = await call<{ filename: string; csv: string }>(`/payout-batches/${batch.id}/file`, { method: 'POST' });
      const url = URL.createObjectURL(new Blob([f.csv], { type: 'text/csv' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = f.filename;
      a.click();
      URL.revokeObjectURL(url);
      await props.onChange(await call<PayoutBatchDetailDto>(`/payout-batches/${batch.id}`));
    });
  const check = (dryRun: boolean) =>
    props.run(async () => {
      const res = await call<PayoutResultsDto>(`/payout-batches/${batch.id}/results`, { method: 'POST', body: { csv, filename, dry_run: dryRun } });
      setPreview(res);
      if (!dryRun) {
        setCsv('');
        setFilename('');
        await props.onChange(await call<PayoutBatchDetailDto>(`/payout-batches/${batch.id}`));
      }
    });

  return (
    <section className="mt-6 rounded-2xl border border-forest-100 bg-surface p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">Batch of {formatDate(batch.created_at)} · {money(batch.currency, batch.total)}</h2>
          <p className="text-sm text-muted"><Counts b={batch} /></p>
        </div>
        <button type="button" onClick={props.onClose} className="rounded-lg px-2 py-1 text-xs font-semibold hover:bg-canvas">Close</button>
      </div>

      <ol className="mt-4 space-y-4 text-sm">
        <li>
          <p className="font-semibold">1. Download the EcoPay file</p>
          <p className="text-xs text-muted">It contains full wallet numbers: keep it off shared drives and delete it after uploading. Every download is recorded.</p>
          <button type="button" disabled={props.busy} onClick={download} className="mt-2 h-10 rounded-lg border border-line-strong px-4 font-semibold hover:bg-canvas disabled:opacity-60">
            {batch.downloaded_at ? 'Download again' : 'Download file'}
          </button>
        </li>
        <li>
          <p className="font-semibold">2. Upload it in the EcoPay portal and approve the payment there</p>
        </li>
        <li>
          <p className="font-semibold">3. Import EcoPay&apos;s results report</p>
          <p className="text-xs text-muted">Choose the results CSV from EcoPay. Check it first: nothing changes until you apply it. You can import again later for payouts still waiting.</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              type="file"
              accept=".csv,text/csv"
              aria-label="EcoPay results file"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                setPreview(null);
                if (f) { setFilename(f.name); setCsv(await f.text()); }
              }}
              className="text-xs"
            />
            <button type="button" disabled={props.busy || !csv || batch.status === 'closed'} onClick={() => check(true)} className="h-10 rounded-lg border border-line-strong px-4 font-semibold hover:bg-canvas disabled:opacity-60">Check file</button>
            {preview?.dry_run && (preview.summary.confirm > 0 || preview.summary.fail > 0) ? (
              <button type="button" disabled={props.busy} onClick={() => check(false)} className="h-10 rounded-lg bg-forest-800 px-4 font-semibold text-white disabled:opacity-60">
                Apply: {preview.summary.confirm} paid, {preview.summary.fail} failed
              </button>
            ) : null}
          </div>
        </li>
      </ol>

      {preview ? (
        <div className="mt-4">
          <Alert tone={preview.summary.rejected ? 'warn' : 'info'} title={preview.dry_run ? 'Check only: nothing has changed yet.' : 'Results applied.'}>
            {preview.summary.confirm} paid · {preview.summary.fail} failed · {preview.summary.unresolved} still waiting · {preview.summary.rejected} refused · {preview.summary.already_done} already done
            {preview.missing.length ? <div className="mt-1">Not in this file, still waiting: {preview.missing.join(', ')}</div> : null}
          </Alert>
          <div className="mt-3 overflow-x-auto rounded-xl border border-line">
            <table className="w-full min-w-[600px] text-left text-xs">
              <thead className="border-b border-line uppercase tracking-wider text-muted">
                <tr><th className="px-3 py-2">Line</th><th className="px-3 py-2">Reference</th><th className="px-3 py-2">Amount</th><th className="px-3 py-2">Outcome</th><th className="px-3 py-2">Why</th></tr>
              </thead>
              <tbody className="divide-y divide-line">
                {preview.rows.map((r) => (
                  <tr key={r.line}>
                    <td className="px-3 py-2 tabular-nums">{r.line}</td>
                    <td className="px-3 py-2 font-semibold">{r.reference || '(blank)'}</td>
                    <td className="px-3 py-2 tabular-nums">{r.amount ?? ''}</td>
                    <td className={`px-3 py-2 font-semibold ${OUTCOME[r.outcome]!.tone}`}>{OUTCOME[r.outcome]!.label}</td>
                    <td className="px-3 py-2">{r.reason ?? r.provider_ref ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      <div className="mt-5 overflow-x-auto rounded-xl border border-line">
        <table className="w-full min-w-[600px] text-left text-xs">
          <thead className="border-b border-line uppercase tracking-wider text-muted">
            <tr><th className="px-3 py-2">Loan</th><th className="px-3 py-2">Wallet</th><th className="px-3 py-2">Amount</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">EcoPay reference or reason</th></tr>
          </thead>
          <tbody className="divide-y divide-line">
            {batch.items.map((i) => (
              <tr key={i.disbursement_id}>
                <td className="px-3 py-2"><Link href={`/loans/${i.loan_id}`} className="font-semibold text-forest-700">{i.loan_number}</Link></td>
                <td className="px-3 py-2">{i.wallet}</td>
                <td className="px-3 py-2 tabular-nums">{i.amount}</td>
                <td className="px-3 py-2">{i.status === 'sent' ? 'Waiting for results' : i.status === 'confirmed' ? 'Paid' : i.status === 'failed' ? 'Failed' : i.status}</td>
                <td className="px-3 py-2">{i.provider_ref ?? i.last_error ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
