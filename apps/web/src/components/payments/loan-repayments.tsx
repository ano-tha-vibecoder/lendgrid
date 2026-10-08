'use client';

import { useCallback, useEffect, useState } from 'react';
import type { LoanDto, PaymentDto, PaymentLinkDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Alert } from '@/components/ui';
import { formatDate, formatMoney, todayInHarare } from '@/lib/format';
import { errorText, PaymentItem, SmallBtn } from './payment-bits';

/** Balances, payment capture, pay links and payment history for one loan (loan page). */
export function LoanRepayments({ loan, onChange }: { loan: LoanDto; onChange(): Promise<unknown> }) {
  const { call, can } = useSession();
  const [payments, setPayments] = useState<PaymentDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<PaymentLinkDto | null>(null);
  const b = loan.balances;
  const m = (d: string) => formatMoney(d, loan.currency);
  const repayable = loan.state === 'ACTIVE' || loan.state === 'IN_ARREARS';

  const load = useCallback(() => call<{ data: PaymentDto[] }>(`/payments?loan_id=${loan.id}`).then((r) => setPayments(r.data)), [call, loan.id]);
  useEffect(() => void load().catch((e: unknown) => setError(errorText(e))), [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await Promise.all([load(), onChange()]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!b) return null;
  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="font-semibold">Repayments</h2>
        <span className="text-xs text-muted">as of {formatDate(b.as_of)}</span>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Outstanding" value={m(b.outstanding.total)} strong />
        <Stat label="Overdue" value={m(b.overdue)} tone={b.overdue !== '0.00' ? 'danger' : undefined} />
        <Stat label="Next due" value={b.next_due ? m(b.next_due.amount) : '–'} hint={b.next_due ? formatDate(b.next_due.due_on) : undefined} />
        <Stat label="Overpaid (held)" value={m(b.overpayment)} />
      </div>
      <p className="mt-2 text-xs text-muted tabular-nums">
        Principal {m(b.outstanding.principal)} · interest {m(b.outstanding.interest)}{b.outstanding.fee !== '0.00' ? ` · fees ${m(b.outstanding.fee)}` : ''}
        {b.outstanding.penalty !== '0.00' ? ` · penalties ${m(b.outstanding.penalty)}` : ''}
      </p>

      {error ? <div className="mt-3"><Alert tone="danger" title={error} /></div> : null}

      {repayable && can('payment.write') ? <CaptureForm loan={loan} busy={busy} run={run} /> : null}

      {repayable && can('payment.link') ? (
        <div className="mt-4 rounded-xl bg-canvas p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>Send the borrower a link to pay by EcoCash or card.</span>
            <SmallBtn disabled={busy} onClick={() => run(async () => setLink(await call<PaymentLinkDto>('/payment-links', { method: 'POST', body: { loan_id: loan.id } })))}>Send pay link by SMS</SmallBtn>
          </div>
          {link ? <p className="mt-2 break-all text-xs text-muted">Sent to {link.sent_to} · valid until {formatDate(link.expires_at)} · <a href={link.url} target="_blank" rel="noopener" className="font-semibold text-forest-700 hover:underline">{link.url}</a></p> : null}
        </div>
      ) : null}

      <h3 className="mb-2 mt-5 text-sm font-semibold">Payments</h3>
      {payments === null ? <p className="text-sm text-muted">Loading…</p> : payments.length === 0 ? <p className="text-sm text-muted">No payments yet.</p> : (
        <ul className="space-y-2">{payments.map((p) => <PaymentItem key={p.id} p={p} busy={busy} run={run} />)}</ul>
      )}
    </section>
  );
}

function CaptureForm({ loan, busy, run }: { loan: LoanDto; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<void> }) {
  const { call } = useSession();
  const [method, setMethod] = useState<'cash' | 'bank'>('cash');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [receivedOn, setReceivedOn] = useState(todayInHarare());
  // One key per entry: a double click or a retry is the same payment. A new key after each success.
  const [key, setKey] = useState(() => crypto.randomUUID());
  const valid = /^\d{1,12}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0 && (method === 'cash' || reference.trim().length >= 3);
  const submit = () =>
    run(async () => {
      await call('/payments', {
        method: 'POST', headers: { 'Idempotency-Key': key },
        body: { loan_id: loan.id, amount, method, received_on: receivedOn, ...(reference.trim() ? { reference: reference.trim() } : {}) },
      });
      setAmount('');
      setReference('');
      setKey(crypto.randomUUID());
    });
  return (
    <div className="mt-4 rounded-xl border border-line p-3">
      <div className="mb-2 text-sm font-semibold">Record a payment</div>
      <div className="flex flex-wrap items-end gap-2 text-sm">
        <div className="flex gap-1" role="radiogroup" aria-label="Method">
          {(['cash', 'bank'] as const).map((x) => (
            <button key={x} type="button" role="radio" aria-checked={method === x} onClick={() => setMethod(x)}
              className={`h-10 rounded-lg px-3 font-semibold ${method === x ? 'bg-forest-800 text-white' : 'border border-line-strong'}`}>{x === 'cash' ? 'Cash' : 'Bank transfer'}</button>
          ))}
        </div>
        <label className="block">
          <span className="mb-1 block text-xs text-muted">Amount ({loan.currency})</span>
          <input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" placeholder={loan.balances?.next_due?.amount ?? '0.00'}
            className="h-10 w-32 rounded-xl border border-line-strong bg-surface px-3 tabular-nums" />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-muted">{method === 'bank' ? 'Bank reference' : 'Receipt book no. (optional)'}</span>
          <input value={reference} onChange={(e) => setReference(e.target.value)} className="h-10 w-40 rounded-xl border border-line-strong bg-surface px-3" />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs text-muted">Received on</span>
          <input type="date" value={receivedOn} max={todayInHarare()} onChange={(e) => setReceivedOn(e.target.value)} className="h-10 rounded-xl border border-line-strong bg-surface px-3" />
        </label>
        <button type="button" disabled={busy || !valid} onClick={() => void submit()} className="h-10 rounded-xl bg-forest-800 px-4 font-semibold text-white transition hover:bg-forest-700 disabled:opacity-60">Record payment</button>
      </div>
      <p className="mt-2 text-xs text-muted">Allocated oldest instalment first (penalties, fees, interest, then principal). The borrower gets an SMS receipt.</p>
    </div>
  );
}

function Stat({ label, value, hint, strong, tone }: { label: string; value: string; hint?: string | undefined; strong?: boolean; tone?: 'danger' | undefined }) {
  return (
    <div className="rounded-xl bg-canvas p-3">
      <div className="text-xs text-muted">{label}</div>
      <div className={`mt-0.5 tabular-nums ${strong ? 'text-lg font-bold' : 'font-semibold'} ${tone === 'danger' ? 'text-danger' : ''}`}>{value}</div>
      {hint ? <div className="text-xs text-muted">{hint}</div> : null}
    </div>
  );
}
