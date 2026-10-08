'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import type { DisbursementDto, FileUrlResponse, LoanDto, NotificationDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { LoanStatePill } from '@/components/loans/loan-state-pill';
import { BucketPill, NotificationList } from '@/components/collections/bits';
import { LoanRepayments } from '@/components/payments/loan-repayments';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/format';

const errorText = (e: unknown) =>
  e instanceof ApiError ? (e.problem.errors?.length ? e.problem.errors.map((x) => x.message).join(' ') : e.problem.detail ? `${e.problem.title}. ${e.problem.detail}` : e.problem.title) : 'Something went wrong';

export default function LoanPage() {
  const { id } = useParams<{ id: string }>();
  const { call, can, me } = useSession();
  const [loan, setLoan] = useState<LoanDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => call<LoanDto>(`/loans/${id}`).then(setLoan).catch((e: unknown) => setError(errorText(e))), [call, id]);
  useEffect(() => void load(), [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!loan) return error ? <Alert tone="danger" title={error} /> : <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>;
  const m = (d: string) => formatMoney(d, loan.currency);
  const f = loan.offer;
  // Loans migrated from a lender's old book (S12 import, and the seed) have no offer key facts.
  const hasFacts = typeof f?.principal === 'string' && Array.isArray(f.installments);
  const live = loan.disbursements.find((d) => d.status !== 'failed' && d.status !== 'cancelled');

  return (
    <>
      <Link href="/loans" className="text-sm font-semibold text-forest-700 hover:underline">← Loans</Link>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <h1 className="font-mono text-2xl font-bold tracking-tight">{loan.loan_number}</h1>
        <LoanStatePill state={loan.state} />
        {loan.aged_on && (loan.state === 'ACTIVE' || loan.state === 'IN_ARREARS') ? <BucketPill bucket={loan.arrears_bucket} dpd={loan.days_past_due} /> : null}
      </div>
      <p className="mt-1 text-sm text-muted">
        <Link href={`/borrowers/${loan.borrower.id}`} className="font-semibold text-forest-700 hover:underline">{loan.borrower.name}</Link> · {loan.product.name} (v{loan.product.version}) · {m(loan.principal)} over {loan.term} {loan.term_unit}s
        {loan.application_id ? <> · <Link href={`/applications/${loan.application_id}`} className="hover:underline">application</Link></> : null}
        {loan.legacy_number ? <> · migrated, was <span className="font-mono">{loan.legacy_number}</span></> : null}
      </p>

      <div className="mt-4 space-y-3">
        {error ? <Alert tone="danger" title={error} /> : null}
        {loan.blockers.length ? <Alert tone="info" title="Next step">{loan.blockers.map((b) => <div key={b}>{b}</div>)}</Alert> : null}
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-6">
          <Panel title={loan.state === 'OFFERED' ? 'Offer (key facts sent to the borrower)' : 'Key facts'}>
            {hasFacts ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Stat label="Borrowed" value={m(f.principal)} />
              <Stat label="Paid out" value={m(f.net_disbursed)} />
              <Stat label="Total to repay" value={m(f.totals.repayable)} />
              <Stat label="Interest" value={m(f.totals.interest)} />
              <Stat label="Fees" value={m(f.totals.fees)} />
              <Stat label="APR" value={`${(f.apr_bps / 100).toFixed(1)}%`} />
            </div>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                <Stat label="Borrowed" value={m(loan.principal)} />
                <Stat label="Paid out" value={loan.disbursed_on ? formatDate(loan.disbursed_on) : '–'} />
                <Stat label="Matures" value={loan.maturity_on ? formatDate(loan.maturity_on) : '–'} />
                <p className="col-span-full text-xs text-muted">Migrated from the lender’s previous system: no key-facts statement was issued in LendGrid.</p>
              </div>
            )}
            <p className="mt-3 text-xs text-muted">
              Offered {formatDate(loan.offered_at)}{loan.state === 'OFFERED' ? ` · expires ${formatDate(loan.offer_expires_at)}` : ''}
              {loan.accepted_at ? ` · accepted ${formatDate(loan.accepted_at)}` : ''}
            </p>
            {loan.contract_file_id ? <ContractLink fileId={loan.contract_file_id} /> : null}
          </Panel>

          {loan.schedule.length || hasFacts ? <Panel title={loan.schedule.length ? 'Repayment schedule' : 'Indicative schedule'} aside={loan.schedule.length ? null : <span className="text-xs text-muted">dates fixed when paid out</span>}>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr><th className="py-1 font-semibold">#</th><th className="font-semibold">Due</th><th className="text-right font-semibold">Principal</th><th className="text-right font-semibold">Interest</th><th className="text-right font-semibold">Fees</th><th className="text-right font-semibold">Total</th>{loan.schedule.length ? <th className="text-right font-semibold">Paid</th> : null}</tr>
              </thead>
              <tbody className="divide-y divide-line tabular-nums">
                {(loan.schedule.length ? loan.schedule.map((i) => ({ seq: i.seq, due: i.due_on, p: i.principal, int: i.interest, fee: i.fee, t: i.total, paid: i.paid, status: i.status }))
                  : f.installments.map((i) => ({ seq: i.seq, due: i.due_on, p: i.principal, int: i.interest, fee: i.fee, t: i.total, paid: null, status: null }))).map((i) => (
                  <tr key={i.seq} className={i.status === 'paid' ? 'text-muted' : ''}>
                    <td className="py-1.5">{i.seq}</td><td>{i.due}</td><td className="text-right">{m(i.p)}</td><td className="text-right">{m(i.int)}</td><td className="text-right">{m(i.fee)}</td><td className="text-right font-semibold">{m(i.t)}</td>
                    {i.paid !== null ? <td className={`text-right ${i.status === 'paid' ? 'font-semibold text-forest-700' : i.status === 'partially_paid' ? 'text-warn' : ''}`}>{i.status === 'paid' ? '✓ ' : ''}{m(i.paid)}</td> : null}
                  </tr>
                ))}
              </tbody>
            </table>
            {loan.state === 'ACTIVE' ? <p className="mt-3 text-sm">Principal outstanding (ledger): <strong>{m(loan.principal_outstanding)}</strong></p> : null}
          </Panel> : null}
        </div>

        <div className="space-y-6">
          {loan.balances ? <LoanRepayments loan={loan} onChange={load} /> : null}

          {loan.state === 'OFFERED' && can('loan.offer') ? <AcceptPanel loan={loan} busy={busy} run={run} /> : null}

          {loan.state === 'PENDING_DISBURSEMENT' && !live && can('loan.disburse.create') ? <RequestPanel loan={loan} busy={busy} run={run} /> : null}

          {loan.disbursed_on ? <Reminders loanId={loan.id} /> : null}

          {loan.disbursements.length ? (
            <Panel title="Payouts">
              <ul className="space-y-3">
                {loan.disbursements.map((d) => <Payout key={d.id} d={d} meId={me.id} busy={busy} run={run} />)}
              </ul>
            </Panel>
          ) : null}

          {(loan.state === 'OFFERED' || (loan.state === 'PENDING_DISBURSEMENT' && (!live || live.status === 'pending_approval'))) && can('loan.offer') ? (
            <CancelPanel loanId={loan.id} busy={busy} run={run} />
          ) : null}
        </div>
      </div>
    </>
  );
}

type Run = (fn: () => Promise<unknown>) => Promise<void>;

function AcceptPanel({ loan, busy, run }: { loan: LoanDto; busy: boolean; run: Run }) {
  const { call } = useSession();
  const [code, setCode] = useState('');
  return (
    <Panel title="Record the borrower’s acceptance">
      <p className="text-sm text-muted">The borrower received the key facts and a 6-digit code by SMS. If they agree, they read the code to you.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" placeholder="6-digit code" aria-label="Acceptance code"
          className="h-10 w-36 rounded-xl border border-line-strong bg-surface px-3 font-mono tracking-widest" />
        <Btn primary disabled={busy || code.length !== 6} onClick={() => run(() => call(`/loans/${loan.id}/offer/accept`, { method: 'POST', body: { code } }))}>Accept offer</Btn>
        <Btn disabled={busy} onClick={() => run(() => call(`/loans/${loan.id}/offer/code`, { method: 'POST' }))}>Send a new code</Btn>
      </div>
    </Panel>
  );
}

function RequestPanel({ loan, busy, run }: { loan: LoanDto; busy: boolean; run: Run }) {
  const { call } = useSession();
  const [channel, setChannel] = useState<'cash' | 'ecocash' | 'bank'>('cash');
  const [wallet, setWallet] = useState('');
  const [bank, setBank] = useState({ bank: '', account_number: '', account_name: '' });
  // One key per form: a double click or a retry after a timeout is the same request, never a second payout.
  const [key] = useState(() => crypto.randomUUID());
  const body = channel === 'cash' ? { channel } : channel === 'ecocash' ? { channel, wallet } : { channel, ...bank };
  return (
    <Panel title="Request the payout">
      <p className="text-sm text-muted">Pays out <strong>{formatMoney(loan.offer.net_disbursed, loan.currency)}</strong> (the amount borrowed less fees deducted). Someone else approves it.</p>
      <div className="mt-3 flex flex-wrap gap-2" role="radiogroup" aria-label="Channel">
        {(['cash', 'ecocash', 'bank'] as const).map((c) => (
          <button key={c} type="button" role="radio" aria-checked={channel === c} onClick={() => setChannel(c)}
            className={`h-9 rounded-lg px-3 text-sm font-semibold ${channel === c ? 'bg-forest-800 text-white' : 'border border-line-strong'}`}>
            {c === 'cash' ? 'Cash' : c === 'ecocash' ? 'EcoCash' : 'Bank transfer'}
          </button>
        ))}
      </div>
      {channel === 'ecocash' ? <Field label="Wallet number" value={wallet} onChange={setWallet} placeholder="077…" /> : null}
      {channel === 'bank' ? (
        <div className="grid gap-2 sm:grid-cols-3">
          <Field label="Bank" value={bank.bank} onChange={(v) => setBank({ ...bank, bank: v })} />
          <Field label="Account number" value={bank.account_number} onChange={(v) => setBank({ ...bank, account_number: v.replace(/\D/g, '') })} />
          <Field label="Account name" value={bank.account_name} onChange={(v) => setBank({ ...bank, account_name: v })} />
        </div>
      ) : null}
      <div className="mt-3">
        <Btn primary disabled={busy} onClick={() => run(() => call(`/loans/${loan.id}/disbursements`, { method: 'POST', body, headers: { 'Idempotency-Key': key } }))}>Request payout</Btn>
      </div>
    </Panel>
  );
}

const STATUS: Record<DisbursementDto['status'], string> = {
  pending_approval: 'Waiting for approval', approved: 'Approved: pay and record the reference', sent: 'Sent to the provider', confirmed: 'Paid out',
  failed: 'Failed', unknown: 'Outcome unknown: check with the provider', cancelled: 'Cancelled',
};

function Payout({ d, meId, busy, run }: { d: DisbursementDto; meId: string; busy: boolean; run: Run }) {
  const { call, can } = useSession();
  const [ref, setRef] = useState('');
  const tone = d.status === 'confirmed' ? 'text-forest-700' : d.status === 'failed' || d.status === 'unknown' ? 'text-danger' : 'text-warn';
  return (
    <li className="rounded-xl border border-line p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">{formatMoney(d.amount, d.currency)} · {d.channel === 'ecocash' ? 'EcoCash' : d.channel === 'bank' ? 'Bank' : 'Cash'}{d.destination ? ` ${d.destination}` : ''}</span>
        <span className={`text-xs font-semibold ${tone}`}>{STATUS[d.status]}</span>
      </div>
      <div className="mt-1 text-xs text-muted">
        Requested by {d.maker.name}{d.checker ? ` · approved by ${d.checker.name}` : ''}{d.provider_ref ? ` · ref ${d.provider_ref}` : ''}{d.last_error ? ` · ${d.last_error}` : ''}
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        {d.status === 'pending_approval' && can('loan.disburse.approve') ? (
          d.maker.id === meId ? <span className="text-xs text-muted">You requested this, so someone else must approve it.</span>
            : <Btn primary small disabled={busy} onClick={() => run(() => call(`/disbursements/${d.id}/approve`, { method: 'POST' }))}>Approve{d.channel === 'ecocash' ? ' and send' : ''}</Btn>
        ) : null}
        {d.status === 'approved' && d.channel !== 'ecocash' && can('loan.disburse.create') ? (
          <>
            <input value={ref} onChange={(e) => setRef(e.target.value)} placeholder={d.channel === 'cash' ? 'Receipt number' : 'Bank reference'} aria-label="Reference"
              className="h-9 rounded-lg border border-line-strong bg-surface px-2" />
            <Btn primary small disabled={busy || ref.trim().length < 3} onClick={() => run(() => call(`/disbursements/${d.id}/confirm`, { method: 'POST', body: { reference: ref } }))}>Record as paid</Btn>
          </>
        ) : null}
        {(d.status === 'sent' || d.status === 'unknown') && can('loan.disburse.create') ? (
          <Btn small disabled={busy} onClick={() => run(() => call(`/disbursements/${d.id}/check`, { method: 'POST' }))}>Check with provider</Btn>
        ) : null}
        {(d.status === 'pending_approval' || (d.status === 'approved' && d.channel !== 'ecocash')) && can('loan.disburse.create') ? (
          <Btn small danger disabled={busy} onClick={() => run(() => call(`/disbursements/${d.id}/cancel`, { method: 'POST', body: { reason: 'Cancelled from the loan page' } }))}>Cancel</Btn>
        ) : null}
      </div>
    </li>
  );
}

function CancelPanel({ loanId, busy, run }: { loanId: string; busy: boolean; run: Run }) {
  const { call } = useSession();
  const [reason, setReason] = useState('');
  return (
    <Panel title="Cancel this offer">
      <div className="flex flex-wrap gap-2">
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (e.g. borrower declined)" aria-label="Reason"
          className="h-10 flex-1 rounded-xl border border-line-strong bg-surface px-3 text-sm" />
        <Btn danger disabled={busy || reason.trim().length < 3} onClick={() => run(() => call(`/loans/${loanId}/cancel`, { method: 'POST', body: { reason } }))}>Cancel offer</Btn>
      </div>
    </Panel>
  );
}

function Reminders({ loanId }: { loanId: string }) {
  const { call } = useSession();
  const [items, setItems] = useState<NotificationDto[] | null>(null);
  useEffect(() => void call<{ data: NotificationDto[] }>(`/notifications?loan_id=${loanId}`).then((r) => setItems(r.data)).catch(() => setItems([])), [call, loanId]);
  if (!items?.length) return null;
  return <Panel title="Automated reminders"><NotificationList items={items} /></Panel>;
}

function ContractLink({ fileId }: { fileId: string }) {
  const { call } = useSession();
  const open = async () => window.open((await call<FileUrlResponse>(`/files/${fileId}/url`)).url, '_blank', 'noopener');
  return <button type="button" onClick={() => void open()} className="mt-3 text-sm font-semibold text-forest-700 hover:underline">Open the signed loan agreement (PDF)</button>;
}

function Field({ label, value, onChange, placeholder }: { label: string; value: string; onChange(v: string): void; placeholder?: string }) {
  return (
    <label className="mt-3 block text-sm">
      <span className="mb-1 block font-semibold">{label}</span>
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} className="h-10 w-full rounded-xl border border-line-strong bg-surface px-3" />
    </label>
  );
}

function Panel({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <div className="mb-3 flex items-center justify-between gap-3"><h2 className="font-semibold">{title}</h2>{aside}</div>
      {children}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-canvas p-3">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-0.5 font-semibold tabular-nums">{value}</div>
    </div>
  );
}

function Btn({ children, onClick, primary, danger, small, disabled }: { children: ReactNode; onClick(): void; primary?: boolean; danger?: boolean; small?: boolean; disabled?: boolean }) {
  const tone = primary ? 'bg-forest-800 text-white hover:bg-forest-700' : danger ? 'border border-danger/30 text-danger hover:bg-danger-soft' : 'border border-line-strong hover:bg-canvas';
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={`${small ? 'h-9 px-3' : 'h-10 px-4'} rounded-xl text-sm font-semibold transition disabled:opacity-60 ${tone}`}>
      {children}
    </button>
  );
}
