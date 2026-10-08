'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import type { LoanImportResultDto, LoanImportRowDto, LoanImportSummaryDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { errorText, SmallBtn } from '@/components/payments/payment-bits';
import { Alert, Spinner } from '@/components/ui';
import { formatDate, formatMoney, todayInHarare } from '@/lib/format';

const yesterday = () => new Date(Date.parse(`${todayInHarare()}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** Synthetic example rows: never put real borrower data in a template. */
const TEMPLATE = [
  'legacy_loan_number,national_id,first_name,last_name,date_of_birth,gender,phone,phone_verified,language,branch_code,officer_email,consent_data_processing,product_code,principal,term,disbursed_on,repaid_to_date,stated_principal_outstanding,stated_total_outstanding',
  'OLD/0001,63-123456 A 78,Example,Borrower,1985-02-11,F,0771 234 567,yes,sn,HRE,officer@example.co.zw,yes,TRADER-WK,260.00,8,2026-09-01,154.00,130.00,154.00',
  'OLD/0002,63-765432 B 21,Sample,Person,,,,no,en,,,no,TRADER-WK,100.00,4,2026-09-20,0,100.00,',
].join('\r\n');

const OUTCOME: Record<LoanImportRowDto['outcome'], { label: string; tone: string }> = {
  ready: { label: 'Ready', tone: 'text-forest-700' },
  imported: { label: 'Imported', tone: 'text-forest-700' },
  mismatch: { label: 'Mismatch', tone: 'text-warn' },
  duplicate: { label: 'Already migrated', tone: 'text-muted' },
  rejected: { label: 'Rejected', tone: 'text-danger' },
};

export default function LoanImportPage() {
  const { call, can } = useSession();
  const [history, setHistory] = useState<LoanImportSummaryDto[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const load = useCallback(() => call<{ data: LoanImportSummaryDto[] }>('/loan-imports').then((r) => setHistory(r.data)).catch((e: unknown) => setHistoryError(errorText(e))), [call]);
  useEffect(() => { if (can('loan.migrate')) void load(); }, [can, load]);

  if (!can('loan.migrate')) return <Alert tone="danger" title="Only administrators can migrate a loan book" />;
  return (
    <>
      <p className="text-sm"><Link href="/loans" className="text-muted hover:underline">← Loans</Link></p>
      <h1 className="mt-2 text-2xl font-bold tracking-tight">Migrate a loan book</h1>
      <p className="mt-1 max-w-3xl text-sm text-muted">
        Bring the lender’s live loans over from their previous system, as at the close of the cutover date. Each loan’s schedule is rebuilt from its LendGrid product and
        the amount repaid so far is allocated over it; compare the computed balances with the old system before importing. One file goes in whole or not at all, and
        loans already migrated are skipped, so a file can be checked and re-run safely.
      </p>
      <div className="mt-6 space-y-6">
        <Importer onDone={load} />
        <section className="rounded-2xl border border-line bg-surface p-5">
          <h2 className="font-semibold">Previous imports</h2>
          {historyError ? <div className="mt-3"><Alert tone="danger" title={historyError} /></div> : null}
          {!history ? <Spinner className="mt-3" /> : !history.length ? <p className="mt-2 text-sm text-muted">None yet.</p> : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[640px] text-left text-sm">
                <thead className="text-xs text-muted"><tr><th className="py-1 font-semibold">Cutover</th><th className="font-semibold">File</th><th className="font-semibold">Loans</th><th className="font-semibold">Principal outstanding</th><th className="font-semibold">By</th></tr></thead>
                <tbody className="divide-y divide-line">
                  {history.map((h) => (
                    <tr key={h.id}>
                      <td className="py-2">{formatDate(h.cutover_on)}</td>
                      <td className="max-w-[16rem] truncate">{h.filename ?? '–'}</td>
                      <td>{h.rows.imported} imported<span className="text-muted"> · {h.rows.duplicate} skipped · {h.rows.rejected} not imported · {h.borrowers_created} new borrowers</span></td>
                      <td className="tabular-nums">{Object.entries(h.by_currency).map(([cur, t]) => <div key={cur}>{formatMoney(t.principal_outstanding, cur)}</div>)}</td>
                      <td className="text-muted">{h.created_by}<div className="text-xs">{formatDate(h.created_at)}</div></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </>
  );
}

function Importer({ onDone }: { onDone(): Promise<unknown> }) {
  const { call } = useSession();
  const [csv, setCsv] = useState('');
  const [filename, setFilename] = useState<string | undefined>();
  const [cutover, setCutover] = useState(yesterday);
  const [tolerance, setTolerance] = useState('1.00');
  const [acceptMismatches, setAcceptMismatches] = useState(false);
  const [preview, setPreview] = useState<LoanImportResultDto | null>(null);
  const [done, setDone] = useState<LoanImportResultDto | null>(null);
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const stale = () => { setPreview(null); setDone(null); };

  const send = async (dryRun: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const body = { csv, cutover_on: cutover, tolerance, accept_mismatches: acceptMismatches, dry_run: dryRun, ...(filename ? { filename } : {}) };
      const r = await call<LoanImportResultDto>('/loan-imports', { method: 'POST', body, ...(dryRun ? {} : { headers: { 'Idempotency-Key': key } }) });
      if (dryRun) setPreview(r);
      else {
        setDone(r);
        setPreview(null);
        setKey(crypto.randomUUID());
        await onDone();
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const result = done ?? preview;
  const toImport = preview ? preview.totals.ready + (acceptMismatches ? preview.totals.mismatch : 0) : 0;
  const template = useMemo(() => `data:text/csv;charset=utf-8,${encodeURIComponent(TEMPLATE)}`, []);

  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-semibold">1. Check the file</h2>
        <a href={template} download="loan-book-template.csv" className="text-sm font-semibold text-forest-700 hover:underline">Download the template (CSV)</a>
      </div>
      <p className="mt-1 text-sm text-muted">
        One row per live loan. <code className="font-mono">repaid_to_date</code> is everything the borrower paid up to the cutover (principal, interest and fees);
        the <code className="font-mono">stated_…</code> columns are the old system’s balances, used only for comparison. Dates as YYYY-MM-DD or DD/MM/YYYY.
      </p>
      <div className="mt-4 grid gap-4 sm:grid-cols-[auto_auto_1fr]">
        <label className="text-sm font-semibold">Cutover date
          <input type="date" value={cutover} max={todayInHarare()} onChange={(e) => { setCutover(e.target.value); stale(); }} className="mt-1 block h-10 rounded-lg border border-line-strong bg-canvas px-3 font-normal" />
        </label>
        <label className="text-sm font-semibold">Rounding tolerance per loan
          <input inputMode="decimal" value={tolerance} onChange={(e) => { setTolerance(e.target.value); stale(); }} className="mt-1 block h-10 w-28 rounded-lg border border-line-strong bg-canvas px-3 font-normal tabular-nums" />
        </label>
        <label className="text-sm font-semibold">Loan book (CSV, up to 2,000 loans)
          <input type="file" accept=".csv,text/csv" className="mt-2 block max-w-full text-sm font-normal" onChange={async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            setFilename(f.name);
            setCsv(await f.text());
            stale();
          }} />
        </label>
      </div>
      {error ? <div className="mt-4"><Alert tone="danger" title={error} /></div> : null}
      <div className="mt-4"><SmallBtn disabled={busy || !csv.trim() || !cutover} onClick={() => void send(true)}>{busy && !preview ? 'Checking…' : 'Check the file'}</SmallBtn></div>

      {result ? (
        <div className="mt-6 border-t border-line pt-5">
          <h2 className="font-semibold">{done ? 'Imported' : '2. Review'}</h2>
          <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <Tile label="Rows" value={result.totals.rows} />
            <Tile label={done ? 'Imported' : 'Ready'} value={done ? result.totals.imported : result.totals.ready} tone="text-forest-700" />
            <Tile label="Mismatches" value={result.totals.mismatch} tone={result.totals.mismatch ? 'text-warn' : undefined} />
            <Tile label="Already migrated" value={result.totals.duplicate} />
            <Tile label="Rejected" value={result.totals.rejected} tone={result.totals.rejected ? 'text-danger' : undefined} />
            <Tile label="New borrowers" value={result.totals.borrowers_created} />
          </dl>
          {Object.keys(result.by_currency).length ? (
            <div className="mt-4 overflow-x-auto">
              <p className="text-sm font-semibold">Control totals {done ? 'posted' : 'to post'} as at the close of {formatDate(result.cutover_on)}</p>
              <p className="text-xs text-muted">Agree these with the old system’s trial balance before importing.</p>
              <table className="mt-2 w-full min-w-[520px] text-left text-sm">
                <thead className="text-xs text-muted"><tr><th className="py-1 font-semibold">Currency</th><th className="text-right font-semibold">Loans</th><th className="text-right font-semibold">Principal lent</th><th className="text-right font-semibold">Repaid to date</th><th className="text-right font-semibold">Principal outstanding</th><th className="text-right font-semibold">Interest &amp; fees due</th></tr></thead>
                <tbody className="divide-y divide-line tabular-nums">
                  {Object.entries(result.by_currency).map(([cur, t]) => (
                    <tr key={cur}><td className="py-1.5">{cur === 'ZWG' ? 'ZiG' : cur}</td><td className="text-right">{t.loans}</td><td className="text-right">{formatMoney(t.principal, cur)}</td><td className="text-right">{formatMoney(t.repaid_to_date, cur)}</td><td className="text-right font-semibold">{formatMoney(t.principal_outstanding, cur)}</td><td className="text-right">{formatMoney(t.interest_fees_due, cur)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {result.rows.length ? (
            <>
              <label className="mt-5 flex items-center gap-2 text-sm"><input type="checkbox" checked={problemsOnly} onChange={(e) => setProblemsOnly(e.target.checked)} /> Show only rows that need attention</label>
              <RowsTable rows={problemsOnly ? result.rows.filter((r) => r.outcome === 'mismatch' || r.outcome === 'rejected') : result.rows} />
            </>
          ) : null}

          {preview ? (
            <div className="mt-5 rounded-xl border border-line-strong bg-canvas p-4">
              <h2 className="font-semibold">3. Import</h2>
              {preview.totals.mismatch ? (
                <label className="mt-2 flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-1" checked={acceptMismatches} onChange={(e) => setAcceptMismatches(e.target.checked)} />
                  <span>Import the {preview.totals.mismatch} mismatched loan{preview.totals.mismatch === 1 ? '' : 's'} too, with LendGrid’s computed balances (the difference is recorded in the audit log)</span>
                </label>
              ) : null}
              <p className="mt-2 text-sm text-muted">Creates the loans and posts their opening balances to the ledger as at the close of {formatDate(cutover)}. Rejected rows are not imported; fix them and run the same file again.</p>
              <div className="mt-3"><SmallBtn primary disabled={busy || toImport === 0} onClick={() => void send(false)}>{busy ? 'Importing…' : `Import ${toImport} loan${toImport === 1 ? '' : 's'}`}</SmallBtn></div>
            </div>
          ) : null}
          {done ? <div className="mt-4"><Alert tone="info" title={`${done.totals.imported} loans migrated`}>They are in <Link href="/loans" className="font-semibold underline">Loans</Link>, under their new numbers; search by the old number also works.</Alert></div> : null}
        </div>
      ) : null}
    </section>
  );
}

function Tile({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="rounded-xl border border-line bg-canvas px-3 py-2">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className={`text-xl font-bold tabular-nums ${tone ?? ''}`}>{value}</dd>
    </div>
  );
}

function RowsTable({ rows }: { rows: LoanImportRowDto[] }) {
  if (!rows.length) return <p className="mt-3 text-sm text-muted">Nothing to show.</p>;
  const m = (v: string | null, cur: string | null) => (v === null || !cur ? '–' : formatMoney(v, cur));
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full min-w-[1100px] text-left text-xs [&_td]:px-1.5 [&_th]:px-1.5 [&_td:first-child]:pl-0 [&_th:first-child]:pl-0">
        <thead className="text-muted">
          <tr>
            <th className="py-1 font-semibold">Line</th><th className="font-semibold">Old number</th><th className="font-semibold">Borrower</th><th className="font-semibold">Product</th>
            <th className="text-right font-semibold">Principal</th><th className="text-right font-semibold">Repaid</th><th className="text-right font-semibold">Principal o/s</th>
            <th className="text-right font-semibold">Stated</th><th className="text-right font-semibold">Difference</th><th className="text-right font-semibold">Int. &amp; fees due</th>
            <th className="text-right font-semibold">Days late</th><th className="pl-3 font-semibold">Outcome</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line tabular-nums [&_td]:whitespace-nowrap [&_td:nth-child(3)]:whitespace-normal [&_td:last-child]:whitespace-normal">
          {rows.map((r) => {
            const diff = r.difference.principal_outstanding ?? r.difference.total_outstanding;
            return (
              <tr key={r.line} className="align-top">
                <td className="py-1.5">{r.line}</td>
                <td className="font-mono">{r.legacy_number ?? '–'}</td>
                <td>{r.borrower ? <>{r.borrower.name}<div className="font-mono text-muted">{r.borrower.national_id_masked}{r.borrower.existing ? ' · existing' : ''}</div></> : '–'}</td>
                <td>{r.product_code ?? '–'}</td>
                <td className="text-right">{m(r.principal, r.currency)}</td>
                <td className="text-right">{m(r.repaid_to_date, r.currency)}</td>
                <td className="text-right font-semibold">{m(r.computed?.principal_outstanding ?? null, r.currency)}</td>
                <td className="text-right">{m(r.stated.principal_outstanding ?? r.stated.total_outstanding, r.currency)}</td>
                <td className={`text-right ${r.outcome === 'mismatch' ? 'font-semibold text-warn' : ''}`}>{m(diff, r.currency)}</td>
                <td className="text-right">{m(r.computed?.interest_fees_due ?? null, r.currency)}</td>
                <td className="text-right">{r.computed ? r.computed.days_past_due : '–'}</td>
                <td className="max-w-[22rem] pl-3">
                  <span className={`font-semibold ${OUTCOME[r.outcome].tone}`}>{OUTCOME[r.outcome].label}</span>
                  {r.loan_id ? <> · <Link href={`/loans/${r.loan_id}`} className="underline">{r.loan_number}</Link></> : null}
                  {r.message ? <div className="text-muted">{r.message}</div> : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
