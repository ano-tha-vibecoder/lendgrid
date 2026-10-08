'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { ExportDto, ExportTypeDto, OfficerReportDto, PortfolioReportDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { errorText, SmallBtn } from '@/components/payments/payment-bits';
import { Alert, Spinner } from '@/components/ui';
import { formatDate, formatMoney } from '@/lib/format';

const pct = (b: number | null) => (b === null ? '–' : `${(b / 100).toFixed(1)}%`);
const GROUPS = { branch: 'Branch', product: 'Product', officer: 'Officer' } as const;
const EXPORTS: Record<ExportTypeDto, { title: string; detail: string }> = {
  par_reconciliation: { title: 'PAR reconciliation', detail: 'Every live loan with its days late and principal owed, then the totals and their difference from the dashboard. Give this to finance to reconcile PAR.' },
  loan_tape: { title: 'Loan tape', detail: 'One row per loan paid out: terms, state, balances by component, arrears, next due.' },
  arrears: { title: 'Arrears list', detail: 'Loans in arrears, most days late first, with the last payment date.' },
  rbz_return: { title: 'RBZ return extract (draft)', detail: 'Aggregates by segment, gender, loan size and bucket. Layout is a draft until partners share the RBZ templates.' },
};

export default function ReportsPage() {
  const { can } = useSession();
  const [currency, setCurrency] = useState<'USD' | 'ZWG'>('USD');
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Reports</h1>
          <p className="mt-1 text-sm text-muted">From the daily snapshots written after each morning’s run. Amounts in {currency === 'ZWG' ? 'ZiG' : currency}.</p>
        </div>
        <div className="flex gap-1" role="radiogroup" aria-label="Currency">
          {(['USD', 'ZWG'] as const).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={currency === c} onClick={() => setCurrency(c)}
              className={`h-9 rounded-lg px-3 text-sm font-semibold ${currency === c ? 'bg-forest-800 text-white' : 'border border-line-strong'}`}>{c === 'ZWG' ? 'ZiG' : c}</button>
          ))}
        </div>
      </div>
      <div className="mt-6 space-y-6">
        <Portfolio currency={currency} />
        <Officers currency={currency} />
        {can('report.export') ? <Exports currency={currency} /> : null}
      </div>
    </>
  );
}

function Portfolio({ currency }: { currency: 'USD' | 'ZWG' }) {
  const { call } = useSession();
  const [by, setBy] = useState<keyof typeof GROUPS>('branch');
  const [data, setData] = useState<PortfolioReportDto | null>(null);
  useEffect(() => { setData(null); void call<PortfolioReportDto>(`/reports/portfolio?group_by=${by}&currency=${currency}&as_of=9999-12-31`).then(setData); }, [call, by, currency]);
  const m = (d: string) => formatMoney(d, currency);
  return (
    <Panel title="Portfolio" aside={
      <div className="flex gap-1" role="tablist" aria-label="Group by">
        {(Object.keys(GROUPS) as (keyof typeof GROUPS)[]).map((g) => (
          <button key={g} type="button" role="tab" aria-selected={by === g} onClick={() => setBy(g)}
            className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${by === g ? 'bg-forest-800 text-white' : 'text-ink-soft hover:bg-canvas'}`}>By {GROUPS[g].toLowerCase()}</button>
        ))}
      </div>
    }>
      {!data ? <Spinner className="size-5 text-forest-700" /> : !data.total ? <p className="text-sm text-muted">No daily run yet.</p> : (
        <>
          <p className="mb-2 text-xs text-muted">As of {formatDate(data.as_of!)}</p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-sm tabular-nums">
              <thead className="text-xs text-muted"><tr>
                <th className="py-1.5 font-semibold">{GROUPS[by]}</th><th className="text-right font-semibold">Live loans</th><th className="text-right font-semibold">Principal owed</th>
                <th className="text-right font-semibold">Arrears</th><th className="text-right font-semibold">PAR1</th><th className="text-right font-semibold">PAR30</th><th className="text-right font-semibold">PAR90</th><th className="text-right font-semibold">Women</th>
              </tr></thead>
              <tbody className="divide-y divide-line">
                {data.groups.map((g) => (
                  <tr key={g.key ?? 'none'}>
                    <td className="py-2 font-semibold">{g.label}</td><td className="text-right">{g.active_loans}</td><td className="text-right">{m(g.outstanding_principal)}</td><td className="text-right">{m(g.arrears)}</td>
                    <td className="text-right">{pct(g.par1.ratio_bps)}</td><td className={`text-right ${g.par30.ratio_bps >= 500 ? 'font-semibold text-danger' : ''}`}>{pct(g.par30.ratio_bps)}</td><td className="text-right">{pct(g.par90.ratio_bps)}</td>
                    <td className="text-right">{g.active_loans ? `${Math.round((g.female_active_loans / g.active_loans) * 100)}%` : '–'}</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td className="py-2">Total</td><td className="text-right">{data.total.active_loans}</td><td className="text-right">{m(data.total.outstanding_principal)}</td><td className="text-right">{m(data.total.arrears)}</td>
                  <td className="text-right">{pct(data.total.par1.ratio_bps)}</td><td className="text-right">{pct(data.total.par30.ratio_bps)}</td><td className="text-right">{pct(data.total.par90.ratio_bps)}</td>
                  <td className="text-right">{data.total.active_loans ? `${Math.round((data.total.female_active_loans / data.total.active_loans) * 100)}%` : '–'}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-muted">{data.par_definition} Gender is recorded for monitoring only and never used in scoring.</p>
        </>
      )}
    </Panel>
  );
}

function Officers({ currency }: { currency: 'USD' | 'ZWG' }) {
  const { call } = useSession();
  const [data, setData] = useState<OfficerReportDto | null>(null);
  useEffect(() => {
    setData(null);
    void call<{ as_of: string | null; to: string }>(`/reports/summary?currency=${currency}&to=9999-12-31`).then(async (s) => {
      const to = s.as_of ?? s.to;
      setData(await call<OfficerReportDto>(`/reports/officers?currency=${currency}&from=${to.slice(0, 8)}01&to=${to}`));
    });
  }, [call, currency]);
  const m = (d: string) => formatMoney(d, currency);
  return (
    <Panel title="Officer performance" aside={data ? <span className="text-xs text-muted">{formatDate(data.from)} – {formatDate(data.to)}</span> : null}>
      {!data ? <Spinner className="size-5 text-forest-700" /> : data.rows.length === 0 ? <p className="text-sm text-muted">Nothing yet.</p> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-left text-sm tabular-nums">
            <thead className="text-xs text-muted"><tr>
              <th className="py-1.5 font-semibold">Officer</th><th className="text-right font-semibold">Live loans</th><th className="text-right font-semibold">Principal owed</th><th className="text-right font-semibold">PAR30</th>
              <th className="text-right font-semibold">Disbursed</th><th className="text-right font-semibold">Due</th><th className="text-right font-semibold">Collected</th><th className="text-right font-semibold">Collection rate</th>
            </tr></thead>
            <tbody className="divide-y divide-line">
              {data.rows.map((r) => (
                <tr key={r.officer.id ?? 'none'}>
                  <td className="py-2 font-semibold">{r.officer.name}</td><td className="text-right">{r.book.active_loans}</td><td className="text-right">{m(r.book.outstanding_principal)}</td>
                  <td className="text-right">{pct(r.book.par30.ratio_bps)}</td><td className="text-right">{m(r.flows.disbursed)} <span className="text-xs text-muted">({r.flows.disbursed_count})</span></td>
                  <td className="text-right">{m(r.flows.due)}</td><td className="text-right">{m(r.flows.collected)}</td><td className="text-right">{pct(r.flows.collection_rate_bps)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function Exports({ currency }: { currency: 'USD' | 'ZWG' }) {
  const { call } = useSession();
  const [rows, setRows] = useState<ExportDto[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => call<{ data: ExportDto[] }>('/exports').then((r) => setRows(r.data)), [call]);
  useEffect(() => void load(), [load]);
  const create = async (type: ExportTypeDto) => {
    setBusy(type);
    setError(null);
    try { await call('/exports', { method: 'POST', body: { type, currency } }); await load(); } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };
  const open = async (id: string) => window.open((await call<{ url: string }>(`/exports/${id}/url`)).url, '_blank', 'noopener');
  return (
    <Panel title="Exports">
      {error ? <div className="mb-3"><Alert tone="danger" title={error} /></div> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        {(Object.keys(EXPORTS) as ExportTypeDto[]).map((t) => (
          <div key={t} className="flex flex-col rounded-xl border border-line p-3">
            <div className="text-sm font-semibold">{EXPORTS[t].title}</div>
            <p className="mt-1 flex-1 text-xs text-muted">{EXPORTS[t].detail}</p>
            <div className="mt-2"><SmallBtn disabled={!!busy} onClick={() => void create(t)}>{busy === t ? 'Building…' : 'Create CSV'}</SmallBtn></div>
          </div>
        ))}
      </div>
      <h3 className="mb-2 mt-5 text-sm font-semibold">Recent exports</h3>
      {rows.length === 0 ? <p className="text-sm text-muted">None yet.</p> : (
        <ul className="divide-y divide-line text-sm">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span><span className="font-semibold">{EXPORTS[r.type].title}</span> <span className="text-xs text-muted">· as of {String(r.params.as_of ?? '')} · {String(r.params.currency ?? '')} · {r.row_count} rows · {r.created_by.name} · {formatDate(r.created_at)}</span>
                {r.type === 'par_reconciliation' && r.totals.par30_bps !== undefined ? <span className="ml-1 text-xs text-ink-soft">· PAR30 {pct(Number(r.totals.par30_bps))}</span> : null}</span>
              {r.status === 'ready' ? <SmallBtn onClick={() => void open(r.id)}>Download</SmallBtn> : <span className="text-xs text-danger">{r.error}</span>}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-muted">Loan-level files include borrower names: every export and download is recorded in the audit log.</p>
    </Panel>
  );
}

function Panel({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return <section className="rounded-2xl border border-line bg-surface p-5"><div className="mb-3 flex flex-wrap items-center justify-between gap-3"><h2 className="font-semibold">{title}</h2>{aside}</div>{children}</section>;
}
