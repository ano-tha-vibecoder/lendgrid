'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ACTION_OUTCOMES, ACTION_TYPES, type CaseDetailDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { ACTION_LABEL, BucketPill, CASE_STATUS_LABEL, NotificationList, OUTCOME_LABEL } from '@/components/collections/bits';
import { errorText, SmallBtn } from '@/components/payments/payment-bits';
import { Alert, Spinner } from '@/components/ui';
import { formatDate, formatMoney, todayInHarare } from '@/lib/format';

const PTP_LABEL = { open: 'Open', kept: 'Kept', partially_kept: 'Partly kept', broken: 'Broken', cancelled: 'Replaced' } as const;

export default function CasePage() {
  const { id } = useParams<{ id: string }>();
  const { call, can, me } = useSession();
  const [c, setCase] = useState<CaseDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => call<CaseDetailDto>(`/collections/cases/${id}`).then(setCase), [call, id]);
  useEffect(() => void load().catch((e: unknown) => setError(errorText(e))), [load]);
  const run = async (fn: () => Promise<CaseDetailDto>) => {
    setBusy(true);
    setError(null);
    try { setCase(await fn()); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  if (!c) return error ? <Alert tone="danger" title={error} /> : <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>;
  const m = (d: string) => formatMoney(d, c.loan.currency);
  const live = c.status !== 'resolved';
  return (
    <>
      <Link href="/collections" className="text-sm font-semibold text-forest-700 hover:underline">← Collections</Link>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold tracking-tight">{c.borrower.name}</h1>
        <BucketPill bucket={c.bucket} dpd={c.days_past_due} />
        <span className="rounded-full bg-canvas px-2.5 py-0.5 text-xs font-semibold ring-1 ring-line">{CASE_STATUS_LABEL[c.status]}{c.resolution ? ` · ${c.resolution}` : ''}</span>
      </div>
      <p className="mt-1 text-sm text-muted">
        Loan <Link href={`/loans/${c.loan.id}`} className="font-mono font-semibold text-forest-700 hover:underline">{c.loan.loan_number}</Link> · case opened {formatDate(c.opened_on)} ·
        {' '}<Link href={`/borrowers/${c.borrower.id}`} className="hover:underline">borrower profile</Link>
      </p>
      {error ? <div className="mt-4"><Alert tone="danger" title={error} /></div> : null}

      <div className="mt-6 grid gap-6 lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-6">
          <div className="grid grid-cols-3 gap-3">
            <Tile label="Overdue" value={m(c.overdue)} danger />
            <Tile label="Days late" value={String(c.days_past_due)} />
            <Tile label="Priority" value={String(c.priority_score)} />
          </div>

          {live && can('collection.write') ? <LogAction busy={busy} onSave={(body) => run(() => call(`/collections/cases/${id}/actions`, { method: 'POST', body }))} /> : null}

          <Panel title="Contact history">
            {c.actions.length === 0 ? <p className="text-sm text-muted">No calls or visits logged yet.</p> : (
              <ol className="space-y-3 text-sm">
                {c.actions.map((a) => (
                  <li key={a.id} className="border-l-2 border-forest-100 pl-3">
                    <div className="font-semibold">{ACTION_LABEL[a.type]} · {OUTCOME_LABEL[a.outcome]}</div>
                    <div className="text-xs text-muted">{formatDate(a.performed_at)} · {a.user.name}{a.gps ? ` · GPS ${a.gps.lat.toFixed(4)}, ${a.gps.lng.toFixed(4)}` : ''}</div>
                    {a.note ? <p className="mt-1 text-ink-soft">{a.note}</p> : null}
                  </li>
                ))}
              </ol>
            )}
          </Panel>
        </div>

        <div className="space-y-6">
          <Panel title="Promises to pay">
            {live && can('collection.write') ? <PromiseForm currency={c.loan.currency} busy={busy} onSave={(body) => run(() => call(`/collections/cases/${id}/ptp`, { method: 'POST', body }))} /> : null}
            {c.promises.length ? (
              <ul className="mt-3 space-y-2 text-sm">
                {c.promises.map((p) => (
                  <li key={p.id} className="flex flex-wrap justify-between gap-2 rounded-xl bg-canvas px-3 py-2">
                    <span>{m(p.amount)} by {formatDate(p.promised_on)} <span className="text-xs text-muted">· made {formatDate(p.made_on)} with {p.created_by.name}</span></span>
                    <span className={`text-xs font-semibold ${p.status === 'kept' ? 'text-forest-700' : p.status === 'broken' ? 'text-danger' : 'text-muted'}`}>{PTP_LABEL[p.status]}{p.status !== 'open' && p.status !== 'cancelled' ? ` · paid ${m(p.paid)}` : ''}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="mt-3 text-sm text-muted">No promises yet.</p>}
          </Panel>

          {live && can('collection.write') ? (
            <Panel title="Case">
              <div className="flex flex-wrap gap-2">
                {c.assigned_to?.id !== me.id ? <SmallBtn disabled={busy} onClick={() => run(() => call(`/collections/cases/${id}`, { method: 'PATCH', body: { assigned_to: me.id } }))}>Assign to me</SmallBtn> : null}
                {c.status !== 'escalated' ? <SmallBtn disabled={busy} onClick={() => run(() => call(`/collections/cases/${id}`, { method: 'PATCH', body: { status: 'escalated' } }))}>Needs a field visit</SmallBtn> : null}
                {c.status !== 'legal' ? <SmallBtn danger disabled={busy} onClick={() => run(() => call(`/collections/cases/${id}`, { method: 'PATCH', body: { status: 'legal' } }))}>Refer to legal</SmallBtn> : null}
              </div>
              <p className="mt-2 text-xs text-muted">Assigned to {c.assigned_to?.name ?? 'nobody'}. Cases close by themselves when the loan is current again.</p>
            </Panel>
          ) : null}

          <Panel title="Automated reminders"><NotificationList items={c.notifications} /></Panel>
        </div>
      </div>
    </>
  );
}

function LogAction({ busy, onSave }: { busy: boolean; onSave(body: object): Promise<void> }) {
  const [type, setType] = useState<(typeof ACTION_TYPES)[number]>('call');
  const [outcome, setOutcome] = useState<(typeof ACTION_OUTCOMES)[number]>('no_answer');
  const [note, setNote] = useState('');
  return (
    <Panel title="Log a contact">
      <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Type">
        {(['call', 'visit', 'sms', 'whatsapp'] as const).map((t) => (
          <button key={t} type="button" role="radio" aria-checked={type === t} onClick={() => setType(t)}
            className={`h-9 rounded-lg px-3 text-sm font-semibold ${type === t ? 'bg-forest-800 text-white' : 'border border-line-strong'}`}>{ACTION_LABEL[t]}</button>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-1">
        {ACTION_OUTCOMES.map((o) => (
          <button key={o} type="button" aria-pressed={outcome === o} onClick={() => setOutcome(o)}
            className={`rounded-full px-2.5 py-1 text-xs font-semibold ring-1 ${outcome === o ? 'bg-ink text-white ring-ink' : 'ring-line hover:bg-canvas'}`}>{OUTCOME_LABEL[o]}</button>
        ))}
      </div>
      <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="What was said (no third-party details)" aria-label="Note"
        className="mt-3 w-full rounded-xl border border-line-strong bg-surface p-3 text-sm" />
      <div className="mt-2"><SmallBtn primary disabled={busy} onClick={() => void onSave({ type, outcome, ...(note.trim() ? { note: note.trim() } : {}) }).then(() => setNote(''))}>Save</SmallBtn></div>
    </Panel>
  );
}

function PromiseForm({ currency, busy, onSave }: { currency: string; busy: boolean; onSave(body: object): Promise<void> }) {
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayInHarare());
  return (
    <div className="flex flex-wrap items-end gap-2 text-sm">
      <label><span className="mb-1 block text-xs text-muted">Amount ({currency})</span>
        <input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" className="h-9 w-28 rounded-lg border border-line-strong bg-surface px-2 tabular-nums" /></label>
      <label><span className="mb-1 block text-xs text-muted">By</span>
        <input type="date" value={date} min={todayInHarare()} onChange={(e) => setDate(e.target.value)} className="h-9 rounded-lg border border-line-strong bg-surface px-2" /></label>
      <SmallBtn primary disabled={busy || !/^\d+(\.\d{1,2})?$/.test(amount)} onClick={() => void onSave({ amount, promised_on: date }).then(() => setAmount(''))}>Record promise</SmallBtn>
    </div>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <section className="rounded-2xl border border-line bg-surface p-5"><h2 className="mb-3 font-semibold">{title}</h2>{children}</section>;
}

function Tile({ label, value, danger }: { label: string; value: string; danger?: boolean }) {
  return (
    <div className="rounded-2xl border border-line bg-surface p-4">
      <div className="text-xs text-muted">{label}</div>
      <div className={`mt-1 text-xl font-bold tabular-nums ${danger ? 'text-danger' : ''}`}>{value}</div>
    </div>
  );
}
