'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import type { CheckoutDto, PayLinkPageDto } from '@lendgrid/schemas';
import { Logo } from '@/components/logo';
import { Alert, Spinner } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/format';

const POLL_MS = 3_000;
const GIVE_UP_MS = 3 * 60_000;
const message = (e: unknown) => (e instanceof ApiError ? (e.problem.detail ? `${e.problem.title}. ${e.problem.detail}` : e.problem.title) : 'Something went wrong. Try again.');

/** The borrower's pay page (public; the link in the SMS). Shows only what is due and the lender's name. */
export default function PayPage() {
  const { org, token } = useParams<{ org: string; token: string }>();
  const search = useSearchParams();
  const base = `/p/${org}/${token}`;
  const [page, setPage] = useState<PayLinkPageDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [method, setMethod] = useState<'ecocash' | 'web'>('ecocash');
  const [phone, setPhone] = useState('');
  const [amount, setAmount] = useState('');
  const [checkout, setCheckout] = useState<CheckoutDto | null>(null);
  const [busy, setBusy] = useState(false);
  const started = useRef(0);

  useEffect(() => {
    api<PayLinkPageDto>(base).then((p) => { setPage(p); setAmount(p.amount_due); }).catch((e: unknown) => setError(message(e)));
  }, [base]);

  const poll = useCallback(async (id: string) => {
    started.current = Date.now();
    for (;;) {
      const c = await api<CheckoutDto>(`${base}/checkouts/${id}`).catch(() => null);
      if (c) setCheckout((prev) => ({ ...c, instructions: prev?.instructions ?? null }));
      if (c && c.status !== 'sent' && c.status !== 'created' && c.status !== 'unknown') return;
      if (Date.now() - started.current > GIVE_UP_MS) return;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }, [base]);

  // Back from the card page: carry on where we left off.
  useEffect(() => {
    const id = search.get('checkout');
    if (id) void poll(id);
  }, [search, poll]);

  const pay = async () => {
    setBusy(true);
    setError(null);
    try {
      const body = method === 'ecocash' ? { method, phone, ...(page?.fixed_amount ? {} : { amount }) } : { method, ...(page?.fixed_amount ? {} : { amount }) };
      const c = await api<CheckoutDto>(`${base}/pay`, { method: 'POST', body });
      setCheckout(c);
      if (c.status === 'failed' || c.status === 'unknown') return;
      if (c.redirect_url) {
        window.location.assign(c.redirect_url);
        return;
      }
      await poll(c.id);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const m = (d: string) => (page ? formatMoney(d, page.currency) : d);
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col px-4 py-8">
      <div className="flex items-center gap-2"><Logo className="h-7" /><span className="text-sm text-muted">Secure payment</span></div>
      {!page && !error ? <div className="grid flex-1 place-items-center text-forest-700"><Spinner className="size-6" /></div> : null}
      {error && !page ? <div className="mt-8"><Alert tone="danger" title={error} /></div> : null}
      {page ? (
        <section className="mt-6 rounded-3xl border border-line bg-surface p-6 shadow-sm">
          <p className="text-sm text-muted">{page.lender}</p>
          <h1 className="mt-1 text-lg font-bold">Loan <span className="font-mono">{page.loan_number}</span> · {page.borrower}</h1>

          {checkout?.status === 'paid' ? (
            <div className="mt-6 text-center">
              <div className="mx-auto grid size-14 place-items-center rounded-full bg-forest-800 text-2xl text-white">✓</div>
              <p className="mt-3 text-xl font-bold">{m(checkout.amount)} paid</p>
              <p className="mt-1 text-sm text-muted">Receipt {checkout.receipt_number}. We have sent it to you by SMS. Thank you.</p>
            </div>
          ) : page.status !== 'open' ? (
            <div className="mt-6"><Alert tone="info" title={page.status === 'expired' ? 'This link has expired' : 'Nothing is due on this loan right now'}>Ask your loan officer if you need a new link.</Alert></div>
          ) : !page.methods.length ? (
            <div className="mt-6"><Alert tone="warn" title="Online payment is not available right now">Pay at the branch, or try again later.</Alert></div>
          ) : (
            <>
              <div className="mt-5 rounded-2xl bg-canvas p-4">
                <div className="text-xs text-muted">{page.fixed_amount ? 'Amount to pay' : 'Due now'}</div>
                <div className="text-3xl font-bold tabular-nums">{m(page.amount_due)}</div>
                {page.next_due_on ? <div className="text-xs text-muted">Next instalment due {formatDate(page.next_due_on)}</div> : null}
              </div>

              {checkout && (checkout.status === 'sent' || checkout.status === 'created') ? (
                <div className="mt-6 text-center">
                  <Spinner className="mx-auto size-6 text-forest-700" />
                  <p className="mt-3 font-semibold">Check your phone</p>
                  <p className="mt-1 text-sm text-muted">{checkout.instructions ?? 'Approve the payment on your phone with your EcoCash PIN. Never share your PIN with anyone.'}</p>
                </div>
              ) : (
                <div className="mt-5 space-y-4">
                  {checkout ? (
                    <Alert tone="danger" title={checkout.status === 'cancelled' ? 'The payment was cancelled' : checkout.status === 'unknown' ? 'We could not confirm the payment yet' : 'The payment did not go through'}>
                      {checkout.status === 'unknown' ? 'Do not pay again for now. If money left your wallet, it will show here and you will get an SMS.' : checkout.error ?? 'You can try again.'}
                    </Alert>
                  ) : null}
                  <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="How to pay">
                    {(['ecocash', 'web'] as const).filter((x) => page.methods.includes(x)).map((x) => (
                      <button key={x} type="button" role="radio" aria-checked={method === x} onClick={() => setMethod(x)}
                        className={`h-12 rounded-xl text-sm font-semibold ${method === x ? 'bg-forest-800 text-white' : 'border border-line-strong'}`}>{x === 'ecocash' ? 'EcoCash' : 'Card or other wallet'}</button>
                    ))}
                  </div>
                  {method === 'ecocash' ? (
                    <label className="block text-sm"><span className="mb-1 block font-semibold">EcoCash number</span>
                      <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" autoComplete="tel" placeholder="077 123 4567" className="h-12 w-full rounded-xl border border-line-strong bg-surface px-3 text-lg" /></label>
                  ) : null}
                  {!page.fixed_amount ? (
                    <label className="block text-sm"><span className="mb-1 block font-semibold">Amount ({page.currency === 'ZWG' ? 'ZiG' : page.currency})</span>
                      <input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" className="h-12 w-full rounded-xl border border-line-strong bg-surface px-3 text-lg tabular-nums" /></label>
                  ) : null}
                  {error ? <Alert tone="danger" title={error} /> : null}
                  <button type="button" onClick={() => void pay()} disabled={busy || (method === 'ecocash' && phone.replace(/\D/g, '').length < 9) || !/^\d+(\.\d{1,2})?$/.test(amount)}
                    className="h-12 w-full rounded-xl bg-forest-800 font-semibold text-white transition hover:bg-forest-700 disabled:opacity-60">
                    {busy ? 'Starting…' : `Pay ${m(page.fixed_amount ? page.amount_due : amount || '0')}`}
                  </button>
                  <p className="text-center text-xs text-muted">Payments are processed by Paynow. We never ask for your PIN or password. Link valid until {formatDate(page.expires_at)}.</p>
                </div>
              )}
            </>
          )}
        </section>
      ) : null}
    </main>
  );
}
