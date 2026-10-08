'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import type { PaymentDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { ApiError } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/format';

export const errorText = (e: unknown) =>
  e instanceof ApiError ? (e.problem.errors?.length ? e.problem.errors.map((x) => x.message).join(' ') : e.problem.detail ? `${e.problem.title}. ${e.problem.detail}` : e.problem.title) : 'Something went wrong';

export const PROVIDER_LABEL: Record<PaymentDto['provider'], string> = { cash: 'Cash', bank: 'Bank', paynow: 'Paynow', ecocash: 'EcoCash' };

export function PaymentStatusPill({ payment }: { payment: PaymentDto }) {
  const pending = payment.reversal && !payment.reversal.reversed_at;
  const [label, style] = pending
    ? ['Reversal requested', 'bg-warn-soft text-warn ring-gold-400/40']
    : payment.status === 'allocated'
      ? ['Allocated', 'bg-forest-50 text-forest-800 ring-forest-100']
      : payment.status === 'unmatched'
        ? ['In suspense', 'bg-warn-soft text-warn ring-gold-400/40']
        : ['Reversed', 'bg-canvas text-muted ring-line'];
  return <span className={`inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ${style}`}>{label}</span>;
}

export type Run = (fn: () => Promise<unknown>) => Promise<void>;

/** One payment with what this user may do next: request, approve or reject a reversal (maker ≠ checker). */
export function PaymentItem({ p, busy, run, showLoan, footer }: { p: PaymentDto; busy: boolean; run: Run; showLoan?: boolean; footer?: ReactNode }) {
  const { call, can, me } = useSession();
  const [reason, setReason] = useState('');
  const [asking, setAsking] = useState(false);
  const pending = p.reversal && !p.reversal.reversed_at;
  const a = p.allocation?.by_component;
  return (
    <li className="rounded-xl border border-line bg-surface p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold tabular-nums">
          {formatMoney(p.amount, p.currency)} · {PROVIDER_LABEL[p.provider]}
          {showLoan && p.loan ? <> · <Link href={`/loans/${p.loan.id}`} className="font-mono text-forest-700 hover:underline">{p.loan.loan_number}</Link></> : null}
        </span>
        <PaymentStatusPill payment={p} />
      </div>
      <div className="mt-1 text-xs text-muted">
        {formatDate(p.received_on)}{p.receipt_number ? ` · receipt ${p.receipt_number}` : ''}{p.provider_ref ? ` · ref ${p.provider_ref}` : ''}{p.payer ? ` · from ${p.payer}` : ''}
        {p.captured_by ? ` · entered by ${p.captured_by.name}` : p.source === 'gateway' ? ' · confirmed by the gateway' : ''}
      </div>
      {a && p.status !== 'unmatched' ? (
        <div className="mt-1 text-xs text-ink-soft tabular-nums">
          Principal {formatMoney(a.principal, p.currency)} · interest {formatMoney(a.interest, p.currency)}
          {a.fee !== '0.00' ? ` · fees ${formatMoney(a.fee, p.currency)}` : ''}{a.penalty !== '0.00' ? ` · penalties ${formatMoney(a.penalty, p.currency)}` : ''}
          {p.allocation!.overpayment !== '0.00' ? ` · overpaid ${formatMoney(p.allocation!.overpayment, p.currency)}` : ''}
        </div>
      ) : null}
      {p.status === 'unmatched' && p.unmatched_reason ? <div className="mt-1 text-xs text-warn">{p.unmatched_reason}{p.reference_text ? ` (“${p.reference_text}”)` : ''}</div> : null}
      {p.reversal ? (
        <div className="mt-1 text-xs text-muted">
          Reversal asked by {p.reversal.requested_by.name}: “{p.reversal.reason}”{p.reversal.reversed_by ? ` · approved by ${p.reversal.reversed_by.name}` : ''}
        </div>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {pending && can('payment.reverse.approve') ? (
          p.reversal!.requested_by.id === me.id ? <span className="text-xs text-muted">You asked for this reversal, so someone else must approve it.</span>
            : <SmallBtn danger disabled={busy} onClick={() => run(() => call(`/payments/${p.id}/reverse/approve`, { method: 'POST' }))}>Approve reversal</SmallBtn>
        ) : null}
        {pending && can('payment.write') ? <SmallBtn disabled={busy} onClick={() => run(() => call(`/payments/${p.id}/reverse/reject`, { method: 'POST' }))}>Withdraw request</SmallBtn> : null}
        {!pending && p.status !== 'reversed' && can('payment.write') ? (
          asking ? (
            <>
              <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why (e.g. bounced, wrong loan)" aria-label="Reversal reason"
                className="h-9 min-w-48 flex-1 rounded-lg border border-line-strong bg-surface px-2" />
              <SmallBtn danger disabled={busy || reason.trim().length < 3} onClick={() => run(() => call(`/payments/${p.id}/reverse`, { method: 'POST', body: { reason } }))}>Ask to reverse</SmallBtn>
            </>
          ) : <button type="button" onClick={() => setAsking(true)} className="text-xs font-semibold text-muted hover:text-danger">Reverse…</button>
        ) : null}
      </div>
      {footer}
    </li>
  );
}

export function SmallBtn({ children, onClick, primary, danger, disabled }: { children: ReactNode; onClick(): void; primary?: boolean; danger?: boolean; disabled?: boolean }) {
  const tone = primary ? 'bg-forest-800 text-white hover:bg-forest-700' : danger ? 'border border-danger/30 text-danger hover:bg-danger-soft' : 'border border-line-strong hover:bg-canvas';
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={`h-9 rounded-xl px-3 text-sm font-semibold transition disabled:opacity-60 ${tone}`}>
      {children}
    </button>
  );
}
