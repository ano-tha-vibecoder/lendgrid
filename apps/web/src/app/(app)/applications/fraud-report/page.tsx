'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { FraudReportDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';

/** Below this many reviews a rule's confirm rate says very little; the page says so instead of implying precision. */
const MIN_REVIEWS = 20;
const WINDOWS = [30, 90, 365] as const;
const pct = (bp: number | null) => (bp === null ? '–' : `${(bp / 100).toFixed(0)}%`);
const label = (code: string) => code.toLowerCase().replaceAll('_', ' ');

function daysAgo(n: number): string {
  // Business dates are Harare dates; en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare' }).format(new Date(Date.now() - n * 86_400_000));
}

export default function FraudReportPage() {
  const { call, can } = useSession();
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(90);
  const [data, setData] = useState<FraudReportDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  const allowed = can('fraud.review');
  useEffect(() => {
    if (!allowed) return;
    setData(null);
    setError(null);
    call<FraudReportDto>(`/applications/fraud-report?from=${daysAgo(days - 1)}&to=${daysAgo(0)}`)
      .then(setData)
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load the report'));
  }, [call, days, allowed]);

  if (!allowed) return <Alert tone="warn" title="Only fraud reviewers can see this report." />;

  return (
    <>
      <Link href="/applications" className="text-sm font-semibold text-forest-700 hover:underline">← Applications</Link>
      <div className="mt-2 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Fraud rules</h1>
          <p className="mt-1 max-w-2xl text-sm text-muted">
            How often each rule flagged an application and what reviewers decided. A rule that is almost always cleared wastes reviewers’ time;
            one that is often confirmed is earning its place. Use this to tune thresholds with GhostGrid.
          </p>
        </div>
        <div className="flex gap-1" role="radiogroup" aria-label="Period">
          {WINDOWS.map((d) => (
            <button key={d} type="button" role="radio" aria-checked={days === d} onClick={() => setDays(d)}
              className={`h-9 rounded-lg px-3 text-sm font-semibold ${days === d ? 'bg-forest-800 text-white' : 'border border-line-strong'}`}>{d} days</button>
          ))}
        </div>
      </div>

      <div className="mt-6 space-y-6">
        {error ? <Alert tone="danger" title={error} /> : null}
        {!data && !error ? <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div> : null}
        {data ? (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {[
                ['Checked', data.totals.applications_checked], ['Flagged', data.totals.applications_flagged], ['Cleared', data.totals.cleared],
                ['Confirmed', data.totals.confirmed], ['Waiting', data.totals.pending], ['Never reviewed', data.totals.abandoned],
              ].map(([k, v]) => (
                <div key={k} className="rounded-2xl border border-line bg-surface p-4">
                  <div className="text-xs uppercase tracking-wider text-muted">{k}</div>
                  <div className="mt-1 text-2xl font-bold tabular-nums">{v}</div>
                </div>
              ))}
            </div>
            {data.totals.cleared + data.totals.confirmed < MIN_REVIEWS ? (
              <Alert tone="info" title={`Only ${data.totals.cleared + data.totals.confirmed} reviews in this period`}>
                Rates from fewer than {MIN_REVIEWS} reviews can swing a lot from one case. Treat them as early signals, not evidence.
              </Alert>
            ) : null}
            {data.rules.length === 0 ? (
              <p className="rounded-2xl border border-dashed border-line-strong bg-surface/60 p-10 text-center text-sm text-muted">No rule fired in this period.</p>
            ) : (
              <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
                <table className="w-full min-w-[760px] text-left text-sm">
                  <thead className="border-b border-line text-xs uppercase tracking-wider text-muted">
                    <tr>
                      <th className="px-4 py-3 font-semibold">Rule</th>
                      <th className="px-4 py-3 text-right font-semibold">Fired</th>
                      <th className="px-4 py-3 text-right font-semibold">Cleared</th>
                      <th className="px-4 py-3 text-right font-semibold">Confirmed</th>
                      <th className="px-4 py-3 text-right font-semibold">Confirm rate</th>
                      <th className="px-4 py-3 text-right font-semibold">Waiting</th>
                      <th className="px-4 py-3 text-right font-semibold">Never reviewed</th>
                      <th className="px-4 py-3 text-right font-semibold">Median time to review</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.rules.map((r) => (
                      <tr key={`${r.rules_version}:${r.code}`}>
                        <td className="px-4 py-3 capitalize">{label(r.code)}<div className="font-mono text-xs normal-case text-muted">{r.rules_version}</div></td>
                        <td className="px-4 py-3 text-right tabular-nums">{r.fired}</td>
                        <td className="px-4 py-3 text-right tabular-nums">{r.cleared}</td>
                        <td className="px-4 py-3 text-right tabular-nums">{r.confirmed}</td>
                        <td className={`px-4 py-3 text-right tabular-nums ${r.cleared + r.confirmed < MIN_REVIEWS ? 'text-muted' : 'font-semibold'}`}>
                          {pct(r.confirm_rate_bp)}{r.cleared + r.confirmed > 0 && r.cleared + r.confirmed < MIN_REVIEWS ? <span className="text-xs"> (n={r.cleared + r.confirmed})</span> : null}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">{r.pending}</td>
                        <td className="px-4 py-3 text-right tabular-nums">{r.abandoned}</td>
                        <td className="px-4 py-3 text-right tabular-nums">{r.median_hours_to_review === null ? '–' : r.median_hours_to_review < 48 ? `${r.median_hours_to_review} h` : `${(r.median_hours_to_review / 24).toFixed(1)} days`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="text-xs text-muted">
              One review counts for every rule its check fired, so rows add up to more than the totals. “Never reviewed” means the application was withdrawn,
              decided, or re-checked with different flags before anyone reviewed it.
            </p>
          </>
        ) : null}
      </div>
    </>
  );
}
