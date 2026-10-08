'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { ParTrendDto, ReportSummaryDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { CollectionsChart, ParChart } from '@/components/reports/charts';
import { Spinner } from '@/components/ui';
import { formatDate, formatMoney } from '@/lib/format';

const pct = (b: number | null | undefined) => (b === null || b === undefined ? '–' : `${(b / 100).toFixed(1)}%`);

/** Dashboard block for people with report access: the book, this month's flows, PAR and collections. */
export function PortfolioOverview() {
  const { call } = useSession();
  const [currency, setCurrency] = useState<'USD' | 'ZWG'>('USD');
  const [summary, setSummary] = useState<ReportSummaryDto | null>(null);
  const [trend, setTrend] = useState<ParTrendDto | null>(null);

  useEffect(() => {
    setSummary(null);
    // The book is as of the latest daily run; flows cover that run's month.
    void call<ReportSummaryDto>(`/reports/summary?currency=${currency}&to=9999-12-31`).then(async (s) => {
      const to = s.as_of ?? s.to;
      const month = await call<ReportSummaryDto>(`/reports/summary?currency=${currency}&from=${to.slice(0, 8)}01&to=${to}`);
      setSummary(month);
      const from = new Date(`${to}T00:00:00Z`);
      from.setUTCDate(from.getUTCDate() - 89);
      setTrend(await call<ParTrendDto>(`/reports/par?currency=${currency}&from=${from.toISOString().slice(0, 10)}&to=${to}`));
    });
  }, [call, currency]);

  if (!summary) return <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>;
  const b = summary.book;
  const m = (d: string) => formatMoney(d, currency);
  return (
    <section className="mt-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Portfolio</h2>
          <p className="text-xs text-muted">{summary.as_of ? `Book as of the daily run on ${formatDate(summary.as_of)} · month to date from ${formatDate(summary.from)}; the latest day's payments count once the next morning's run has finalised it` : 'No daily run yet'}</p>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex gap-1" role="radiogroup" aria-label="Currency">
            {(['USD', 'ZWG'] as const).map((c) => (
              <button key={c} type="button" role="radio" aria-checked={currency === c} onClick={() => setCurrency(c)}
                className={`h-8 rounded-lg px-2.5 text-xs font-semibold ${currency === c ? 'bg-forest-800 text-white' : 'border border-line-strong'}`}>{c === 'ZWG' ? 'ZiG' : c}</button>
            ))}
          </div>
          <Link href="/reports" className="text-sm font-semibold text-forest-700 hover:underline">Reports and exports →</Link>
        </div>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Principal outstanding" value={b ? m(b.outstanding_principal) : '–'} hint={b ? `${b.active_loans} live loans` : undefined} />
        <Stat label="PAR30" value={pct(b?.par30.ratio_bps)} hint={b ? `${m(b.par30.amount)} · ${b.par30.loans} loans` : undefined} emphasis={!!b && b.par30.ratio_bps >= 500} />
        <Stat label="PAR1" value={pct(b?.par1.ratio_bps)} hint={b ? `PAR90 ${pct(b.par90.ratio_bps)} · arrears ${m(b.arrears)}` : undefined} />
        <Stat label="Collection rate (month)" value={pct(summary.flows.collection_rate_bps)} hint={`${m(summary.flows.collected)} of ${m(summary.flows.due)} due`} />
        <Stat label="Disbursed (month)" value={m(summary.flows.disbursed)} hint={`${summary.flows.disbursed_count} loans · ${summary.flows.closed_loans} repaid`} />
      </div>
      {trend ? (
        <div className="mt-4 grid gap-4 lg:grid-cols-[1.4fr_1fr]">
          <ParChart points={trend.points} />
          <CollectionsChart points={trend.points} currency={currency} />
        </div>
      ) : null}
      <p className="mt-2 text-xs text-muted">{summary.par_definition}</p>
    </section>
  );
}

function Stat({ label, value, hint, emphasis }: { label: string; value: string; hint?: string | undefined; emphasis?: boolean }) {
  return (
    <div className="rounded-2xl border border-line bg-surface p-4">
      <div className="text-xs text-muted">{label}</div>
      <div className={`mt-1 text-2xl font-bold tabular-nums ${emphasis ? 'text-danger' : 'text-ink'}`}>{value}</div>
      {hint ? <div className="mt-0.5 text-xs text-muted tabular-nums">{hint}</div> : null}
    </div>
  );
}
