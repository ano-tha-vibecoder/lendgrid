'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import type { PaymentChannelDto, ReconciliationDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { errorText, SmallBtn } from '@/components/payments/payment-bits';
import { Alert, Spinner } from '@/components/ui';
import { formatDate, formatMoney, todayInHarare } from '@/lib/format';

const CHANNEL: Record<string, string> = { CASH: 'Cash', BANK: 'Bank', ECOCASH: 'EcoCash (direct)', PAYNOW: 'Paynow (EcoCash, cards)' };

export default function ReconciliationPage() {
  const { call, can } = useSession();
  const [date, setDate] = useState(todayInHarare());
  const [currency, setCurrency] = useState<'USD' | 'ZWG'>('USD');
  const [data, setData] = useState<ReconciliationDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    call<ReconciliationDto>(`/reconciliation?date=${date}&currency=${currency}`).then(setData).catch((e: unknown) => setError(errorText(e)));
  }, [call, date, currency]);

  const m = (d: string) => formatMoney(d, currency);
  return (
    <>
      <Link href="/payments" className="text-sm font-semibold text-forest-700 hover:underline">← Payments</Link>
      <h1 className="mt-2 text-2xl font-bold tracking-tight">Reconciliation</h1>
      <p className="mt-1 text-sm text-muted">Compare what came in on each channel with the provider’s statement, clear suspense, and resolve anything still waiting.</p>
      <div className="mt-4 flex flex-wrap items-end gap-3 text-sm">
        <label><span className="mb-1 block text-xs text-muted">Business date</span>
          <input type="date" value={date} max={todayInHarare()} onChange={(e) => setDate(e.target.value)} className="h-10 rounded-xl border border-line-strong bg-surface px-3" /></label>
        <div className="flex gap-1" role="radiogroup" aria-label="Currency">
          {(['USD', 'ZWG'] as const).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={currency === c} onClick={() => setCurrency(c)}
              className={`h-10 rounded-lg px-3 font-semibold ${currency === c ? 'bg-forest-800 text-white' : 'border border-line-strong'}`}>{c === 'ZWG' ? 'ZiG' : c}</button>
          ))}
        </div>
      </div>

      {error ? <div className="mt-4"><Alert tone="danger" title={error} /></div> : null}
      {!data ? <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div> : (
        <div className="mt-6 space-y-6">
          <div className="grid gap-3 sm:grid-cols-3">
            <Tile label="In suspense" value={m(data.suspense.total)} hint={`${data.suspense.count} payment${data.suspense.count === 1 ? '' : 's'} · ledger ${m(data.suspense.ledger_balance)}`}
              tone={data.suspense.count ? 'warn' : undefined} href={data.suspense.count ? '/payments' : undefined} />
            <Tile label="Overpayments held" value={m(data.overpayments)} hint="owed back to borrowers or kept for their next loan" />
            <Tile label="Reversals to approve" value={String(data.reversals_pending)} tone={data.reversals_pending ? 'warn' : undefined} href={data.reversals_pending ? '/payments' : undefined} />
          </div>
          {data.suspense.total !== data.suspense.ledger_balance ? (
            <Alert tone="danger" title="Suspense does not match the ledger">Unmatched payments total {m(data.suspense.total)} but the SUSPENSE account holds {m(data.suspense.ledger_balance)} as of this date. Payments matched after this date explain a difference; otherwise tell finance.</Alert>
          ) : null}

          <Panel title={`Channels on ${formatDate(data.date)}`}>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px] text-left text-sm">
                <thead className="text-xs text-muted"><tr><th className="py-1 font-semibold">Channel</th><th className="text-right font-semibold">Received that day</th><th className="text-right font-semibold">Collection clearing (ledger)</th><th className="text-right font-semibold">Payout clearing (ledger)</th></tr></thead>
                <tbody className="divide-y divide-line tabular-nums">
                  {data.channels.map((c) => (
                    <tr key={c.channel}>
                      <td className="py-2 font-semibold">{CHANNEL[c.channel]}</td>
                      <td className="text-right">{m(c.received)} <span className="text-xs text-muted">({c.received_count})</span></td>
                      <td className="text-right">{m(c.clearing_balance)}</td>
                      <td className="text-right">{m(c.disbursement_clearing_balance)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-3 text-xs text-muted">Clearing balances are cumulative to the end of the day. Collection clearing should equal money received but not yet swept into the operating account; payout clearing is money sent out (negative) not yet funded from float.</p>
          </Panel>

          <div className="grid gap-6 lg:grid-cols-2">
            <Panel title="Payouts waiting for the provider">
              {data.payouts_unresolved.length === 0 ? <p className="text-sm text-muted">None. Every wallet payout has a known outcome.</p> : (
                <ul className="space-y-2 text-sm">{data.payouts_unresolved.map((d) => (
                  <li key={d.id} className="flex justify-between gap-2"><Link href={`/loans/${d.loan_id}`} className="font-semibold text-forest-700 hover:underline">{m(d.amount)}</Link><span className="text-muted">{d.status} since {formatDate(d.created_at)} · look up, never re-send</span></li>
                ))}</ul>
              )}
            </Panel>
            <Panel title="Gateway checkouts still open after 30 minutes">
              {data.checkouts_stale.length === 0 ? <p className="text-sm text-muted">None.</p> : (
                <ul className="space-y-2 text-sm">{data.checkouts_stale.map((c) => (
                  <li key={c.id} className="flex justify-between gap-2"><Link href={`/loans/${c.loan_id}`} className="font-semibold text-forest-700 hover:underline">{m(c.amount)}</Link><span className="text-muted">{c.status} · {formatDate(c.created_at)}</span></li>
                ))}</ul>
              )}
            </Panel>
          </div>

          {data.webhook_errors.length ? (
            <Panel title="Gateway notifications that could not be processed">
              <ul className="space-y-1 text-sm">{data.webhook_errors.map((w) => <li key={w.id}>{formatDate(w.received_at)} · {w.provider_status} · <span className="text-danger">{w.error}</span></li>)}</ul>
              <p className="mt-2 text-xs text-muted">The pay page and the next notification retry by polling the gateway; nothing is posted twice.</p>
            </Panel>
          ) : null}
        </div>
      )}

      <Gateways canManage={can('payment_channel.manage')} />
    </>
  );
}

function Gateways({ canManage }: { canManage: boolean }) {
  const { call } = useSession();
  const [rows, setRows] = useState<PaymentChannelDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ name: 'Paynow', currency: 'USD' as 'USD' | 'ZWG', integration_id: '', integration_key: '', auth_email: '' });
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => call<{ data: PaymentChannelDto[] }>('/payment-channels').then((r) => setRows(r.data)), [call]);
  useEffect(() => void load().catch((e: unknown) => setError(errorText(e))), [load]);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await fn(); await load(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <section className="mt-8 rounded-2xl border border-line bg-surface p-5">
      <h2 className="font-semibold">Payment gateways</h2>
      <p className="mt-1 text-sm text-muted">Pay links use the active gateway for the loan’s currency. Register the result URL with Paynow so payments are confirmed straight away.</p>
      {error ? <div className="mt-3"><Alert tone="danger" title={error} /></div> : null}
      <ul className="mt-3 space-y-2 text-sm">
        {(rows ?? []).map((c) => (
          <li key={c.id} className="rounded-xl border border-line p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">{c.name} · {c.currency === 'ZWG' ? 'ZiG' : c.currency} {c.mode === 'simulator' ? <span className="ml-1 rounded-full bg-warn-soft px-2 py-0.5 text-xs text-warn">sandbox: moves no money</span> : null}</span>
              <span className={`text-xs font-semibold ${c.status === 'active' ? 'text-forest-700' : 'text-muted'}`}>{c.status}</span>
            </div>
            <div className="mt-1 break-all text-xs text-muted">Result URL: <span className="font-mono">{c.result_url}</span>{c.integration_id ? ` · integration ${c.integration_id}` : ''}</div>
            {canManage ? (
              <div className="mt-2"><SmallBtn disabled={busy} onClick={() => run(() => call(`/payment-channels/${c.id}`, { method: 'PATCH', body: { status: c.status === 'active' ? 'disabled' : 'active' } }))}>{c.status === 'active' ? 'Disable' : 'Make active'}</SmallBtn></div>
            ) : null}
          </li>
        ))}
      </ul>
      {canManage ? (
        <div className="mt-4 grid gap-2 rounded-xl bg-canvas p-3 text-sm sm:grid-cols-5">
          <In label="Name" value={form.name} onChange={(v) => setForm({ ...form, name: v })} />
          <label className="block"><span className="mb-1 block text-xs text-muted">Currency</span>
            <select value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value as 'USD' | 'ZWG' })} className="h-10 w-full rounded-xl border border-line-strong bg-surface px-2"><option value="USD">USD</option><option value="ZWG">ZiG</option></select></label>
          <In label="Integration ID" value={form.integration_id} onChange={(v) => setForm({ ...form, integration_id: v.replace(/\D/g, '') })} />
          <In label="Integration key" value={form.integration_key} onChange={(v) => setForm({ ...form, integration_key: v })} type="password" />
          <In label="Merchant email" value={form.auth_email} onChange={(v) => setForm({ ...form, auth_email: v })} />
          <div className="sm:col-span-5">
            <SmallBtn primary disabled={busy || !form.integration_id || form.integration_key.length < 8}
              onClick={() => run(() => call('/payment-channels', { method: 'POST', body: { name: form.name, currency: form.currency, mode: 'live', integration_id: form.integration_id, integration_key: form.integration_key, ...(form.auth_email ? { auth_email: form.auth_email } : {}) } }))}>
              Add Paynow integration (replaces the active one)
            </SmallBtn>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function In({ label, value, onChange, type }: { label: string; value: string; onChange(v: string): void; type?: string }) {
  return (
    <label className="block"><span className="mb-1 block text-xs text-muted">{label}</span>
      <input type={type ?? 'text'} value={value} onChange={(e) => onChange(e.target.value)} autoComplete="off" className="h-10 w-full rounded-xl border border-line-strong bg-surface px-3" /></label>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <section className="rounded-2xl border border-line bg-surface p-5"><h2 className="mb-3 font-semibold">{title}</h2>{children}</section>;
}

function Tile({ label, value, hint, tone, href }: { label: string; value: string; hint?: string; tone?: 'warn' | undefined; href?: string | undefined }) {
  const body = (
    <div className={`h-full rounded-2xl border p-4 ${tone === 'warn' ? 'border-gold-400/50 bg-warn-soft' : 'border-line bg-surface'}`}>
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-xl font-bold tabular-nums">{value}</div>
      {hint ? <div className="mt-0.5 text-xs text-muted">{hint}</div> : null}
    </div>
  );
  return href ? <Link href={href} className="block transition hover:opacity-90">{body}</Link> : body;
}
