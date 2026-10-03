'use client';

import { useState } from 'react';
import type { ProductDto, SimulationDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Alert, PrimaryButton } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatBps, formatDate, formatMoney, LABELS, todayInHarare } from '@/lib/format';

/** Runs POST /products/{id}/simulate and shows the schedule, total cost and APR (the key-facts numbers). */
export function Simulator({ product }: { product: ProductDto }) {
  const { call } = useSession();
  const [amount, setAmount] = useState(product.min_amount.replace(/\.00$/, ''));
  const [term, setTerm] = useState(String(product.min_term));
  const [date, setDate] = useState(todayInHarare());
  const [result, setResult] = useState<SimulationDto | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setResult(await call<SimulationDto>(`/products/${product.id}/simulate`, { method: 'POST', body: { amount, term: Number(term), disbursement_date: date } }));
    } catch (err) {
      setResult(null);
      if (err instanceof ApiError) setError(err);
      else throw err;
    } finally {
      setBusy(false);
    }
  };

  const money = (d: string) => formatMoney(d, product.currency);
  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <h2 className="font-semibold">Simulate a loan</h2>
      <p className="mt-1 text-sm text-muted">
        {money(product.min_amount)}–{money(product.max_amount)}, {product.min_term}–{product.max_term} {LABELS.unit[product.term_unit]}.
      </p>
      <form onSubmit={run} className="mt-4 grid gap-3 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
        <Input label={`Amount (${product.currency})`} value={amount} onChange={setAmount} inputMode="decimal" />
        <Input label={`Term (${LABELS.unit[product.term_unit]})`} value={term} onChange={setTerm} inputMode="numeric" />
        <Input label="Disbursement date" value={date} onChange={setDate} type="date" />
        <PrimaryButton type="submit" loading={busy} className="h-11 sm:w-auto">
          Simulate
        </PrimaryButton>
      </form>

      {error ? (
        <div className="mt-4">
          <Alert tone="danger" title={error.problem.title}>
            {error.problem.errors?.length ? error.problem.errors.map((e) => <div key={e.path}>{e.message}</div>) : error.problem.detail}
          </Alert>
        </div>
      ) : null}

      {result ? (
        <div className="mt-5 animate-rise">
          <dl className="grid gap-3 sm:grid-cols-4">
            <Stat label="Borrower receives" value={money(result.net_disbursed)} />
            <Stat label="Total repayable" value={money(result.totals.repayable)} />
            <Stat label="Cost of credit" value={money(result.total_cost)} hint={`Interest ${money(result.totals.interest)} + fees ${money(result.totals.fees)}`} />
            <Stat label="APR (effective annual)" value={formatBps(result.apr_bps)} hint={`Final payment ${formatDate(result.maturity_on)}`} />
          </dl>
          <div className="mt-4 overflow-x-auto rounded-xl border border-line">
            <table className="w-full min-w-[560px] text-right text-sm tabular-nums">
              <thead className="bg-canvas text-xs uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-3 py-2 text-left font-semibold">#</th>
                  <th className="px-3 py-2 text-left font-semibold">Due</th>
                  <th className="px-3 py-2 font-semibold">Principal</th>
                  <th className="px-3 py-2 font-semibold">Interest</th>
                  <th className="px-3 py-2 font-semibold">Fees</th>
                  <th className="px-3 py-2 font-semibold">Instalment</th>
                  <th className="px-3 py-2 font-semibold">Balance after</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {result.installments.map((i) => (
                  <tr key={i.seq}>
                    <td className="px-3 py-2 text-left">{i.seq}</td>
                    <td className="px-3 py-2 text-left">{formatDate(i.due_on)}</td>
                    <td className="px-3 py-2">{money(i.principal)}</td>
                    <td className="px-3 py-2">{money(i.interest)}</td>
                    <td className="px-3 py-2">{money(i.fee)}</td>
                    <td className="px-3 py-2 font-semibold">{money(i.total)}</td>
                    <td className="px-3 py-2 text-muted">{money(i.closing_principal)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t border-line-strong font-semibold">
                <tr>
                  <td className="px-3 py-2 text-left" colSpan={2}>
                    Total
                  </td>
                  <td className="px-3 py-2">{money(result.totals.principal)}</td>
                  <td className="px-3 py-2">{money(result.totals.interest)}</td>
                  <td className="px-3 py-2">{money(sumDecimals(result.installments.map((i) => i.fee)))}</td>
                  <td className="px-3 py-2">{money(result.totals.repayable)}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
          {result.fees.some((f) => f.timing === 'upfront_deducted') ? (
            <p className="mt-2 text-xs text-muted">
              Deducted at disbursement: {result.fees.filter((f) => f.timing === 'upfront_deducted').map((f) => `${f.code} ${money(f.amount)}`).join(', ')}.
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Adds 2-dp decimal strings exactly (minor units in BigInt). */
function sumDecimals(values: string[]): string {
  const total = values.reduce((acc, v) => acc + BigInt(v.replace('.', '')), 0n);
  const s = total.toString().padStart(3, '0');
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}

function Input(props: { label: string; value: string; onChange(v: string): void; type?: string; inputMode?: 'decimal' | 'numeric' }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-semibold">{props.label}</span>
      <input
        type={props.type ?? 'text'}
        inputMode={props.inputMode}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        className="h-11 w-full rounded-xl border border-line-strong bg-surface px-3 text-[15px] outline-none focus:border-forest-600 focus:shadow-[0_0_0_4px_rgba(29,115,85,0.14)]"
      />
    </label>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl bg-canvas p-3">
      <dt className="text-xs font-semibold uppercase tracking-wider text-muted">{label}</dt>
      <dd className="mt-1 text-lg font-bold tabular-nums">{value}</dd>
      {hint ? <dd className="mt-0.5 text-xs text-muted">{hint}</dd> : null}
    </div>
  );
}
