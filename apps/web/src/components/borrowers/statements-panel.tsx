'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BorrowerDto, StatementDto, StatementSource } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatMoney } from '@/lib/format';
import { uploadBorrowerFile } from '@/lib/upload';

const SOURCES: Record<StatementSource, string> = { ecocash: 'EcoCash', innbucks: 'InnBucks', onemoney: 'OneMoney', bank: 'Bank', other: 'Other' };
const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * Statement upload and insights (docs/06-SCORING.md §6). Shows derived figures only: the API never returns
 * transaction descriptions or counterparties.
 */
export function StatementsPanel({ borrower, canWrite }: { borrower: BorrowerDto; canWrite: boolean }) {
  const { call } = useSession();
  const [list, setList] = useState<StatementDto[] | null>(null);
  const [source, setSource] = useState<StatementSource>('ecocash');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const consented = borrower.consents.some((c) => c.purpose === 'statement_analysis' && c.active);

  const load = useCallback(
    () => call<{ data: StatementDto[] }>(`/borrowers/${borrower.id}/statements`).then((r) => setList(r.data)).catch(() => setList([])),
    [call, borrower.id],
  );
  useEffect(() => void load(), [load]);

  const analyse = async (file: File) => {
    setError(null);
    if (file.type !== 'application/pdf') {
      setError('Upload the statement as the PDF downloaded from the provider, not a photo.');
      return;
    }
    try {
      setBusy('Uploading…');
      const f = await uploadBorrowerFile(call, borrower.id, 'statement', file);
      setBusy('Reading the statement…');
      await call<StatementDto>(`/borrowers/${borrower.id}/statements`, { method: 'POST', body: { file_id: f.id, source_hint: source } });
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? (e.problem.detail ? `${e.problem.title}. ${e.problem.detail}` : e.problem.title) : 'Something went wrong');
    } finally {
      setBusy(null);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">Mobile money and bank statements</h2>
        {canWrite && consented ? (
          <div className="flex items-center gap-2">
            <select value={source} onChange={(e) => setSource(e.target.value as StatementSource)} className="h-10 rounded-xl border border-line-strong bg-surface px-2 text-sm" aria-label="Statement type">
              {(Object.keys(SOURCES) as StatementSource[]).map((s) => <option key={s} value={s}>{SOURCES[s]}</option>)}
            </select>
            <input ref={input} type="file" accept="application/pdf" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void analyse(f); }} />
            <button type="button" disabled={!!busy} onClick={() => input.current?.click()} className="h-10 rounded-xl bg-forest-800 px-4 text-sm font-semibold text-white hover:bg-forest-700 disabled:opacity-60">
              {busy ?? 'Upload statement PDF'}
            </button>
          </div>
        ) : null}
      </div>
      {!consented ? <p className="mb-2 text-sm text-warn">The borrower has not consented to statement analysis. Record consent above first.</p> : null}
      {error ? <p className="mb-2 text-sm text-danger">{error}</p> : null}
      {!list ? <Spinner /> : list.length === 0 ? <p className="text-sm text-muted">No statements yet. The latest readable one is used when an application is scored.</p> : (
        <div className="space-y-4">{list.map((s, i) => <Statement key={s.id} s={s} latest={i === 0} />)}</div>
      )}
    </section>
  );
}

function Statement({ s, latest }: { s: StatementDto; latest: boolean }) {
  const [open, setOpen] = useState(latest);
  const money = (d: string) => formatMoney(d, s.currency ?? 'USD');
  const q = s.insights?.quality;
  const tone = s.parse_status !== 'parsed' || q?.level === 'poor' ? 'text-danger' : q?.level === 'fair' ? 'text-warn' : 'text-forest-700';
  const max = Math.max(1, ...(s.insights?.monthly.map((m) => Number(m.money_in)) ?? [1]));
  return (
    <div className="rounded-xl border border-line p-3 text-sm">
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full flex-wrap items-center justify-between gap-2 text-left">
        <span>
          <span className="font-semibold">{s.source === 'ecocash' ? 'EcoCash' : s.source ?? 'Statement'}</span>
          {s.period_start ? <span className="text-muted"> · {s.period_start} to {s.period_end} · {s.row_count} transactions</span> : null}
        </span>
        <span className={`text-xs font-bold uppercase ${tone}`}>{s.parse_status === 'parsed' ? `${q?.level} quality` : s.parse_status}</span>
      </button>
      {s.error ? <p className="mt-2 text-danger">{s.error}</p> : null}
      {s.tamper_flags.length ? (
        <ul className="mt-2 space-y-1">
          {s.tamper_flags.map((f) => (
            <li key={f.code} className={f.severity === 'high' ? 'text-danger' : 'text-warn'}><strong>{f.label}.</strong> {f.detail}</li>
          ))}
        </ul>
      ) : null}
      {open && s.insights ? (
        <div className="mt-3 space-y-3">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
            <Fact label="Business income / month" value={money(s.insights.avg_monthly_income)} />
            <Fact label="All money in / month" value={money(s.insights.avg_monthly_money_in)} />
            <Fact label="Active days / month" value={String(s.insights.active_days_per_month)} />
            <Fact label="Income variation" value={s.insights.full_months >= 2 ? pct(s.insights.income_cv) : '– (needs 2 full months)'} />
            <Fact label="Lowest balance ÷ income" value={s.insights.min_balance_ratio === null ? '–' : pct(s.insights.min_balance_ratio)} />
            <Fact label="Betting share of spending" value={pct(s.insights.betting_share)} />
          </dl>
          <p className="text-xs text-muted">
            Monthly figures use {s.insights.full_months} full month{s.insights.full_months === 1 ? '' : 's'}; the first and last months of a statement are usually partial.
          </p>
          {q?.issues.length ? <ul className="list-disc pl-5 text-ink-soft">{q.issues.map((x) => <li key={x}>{x}</li>)}</ul> : null}
          <div>
            <div className="mb-1 text-xs font-semibold text-muted">Money in by month (dark: counted as business income)</div>
            <div className="space-y-1">
              {s.insights.monthly.map((m) => (
                <div key={m.month} className="grid grid-cols-[64px_1fr_96px] items-center gap-2 text-xs">
                  <span className="text-muted">{m.month}</span>
                  <span className="relative h-3 rounded bg-canvas">
                    <span className="absolute inset-y-0 left-0 rounded bg-forest-100" style={{ width: `${(Number(m.money_in) / max) * 100}%` }} />
                    <span className="absolute inset-y-0 left-0 rounded bg-forest-700" style={{ width: `${(Number(m.income) / max) * 100}%` }} />
                  </span>
                  <span className="text-right">{money(m.money_in)}</span>
                </div>
              ))}
            </div>
          </div>
          <table className="w-full text-xs">
            <thead><tr className="text-left text-muted"><th className="py-1 font-semibold">Category</th><th className="text-right font-semibold">Count</th><th className="text-right font-semibold">Total</th></tr></thead>
            <tbody className="divide-y divide-line">
              {s.insights.by_category.map((c) => (
                <tr key={c.category}><td className="py-1">{c.label}</td><td className="text-right">{c.count}</td><td className="text-right">{money(c.total)}</td></tr>
              ))}
            </tbody>
          </table>
          <p className="text-xs text-muted">Read by {s.parser} {s.parser_version} · {s.pages} pages{s.skipped_rows ? ` · ${s.skipped_rows} rows could not be read` : ''}</p>
        </div>
      ) : null}
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="font-semibold">{value}</dd>
    </div>
  );
}
