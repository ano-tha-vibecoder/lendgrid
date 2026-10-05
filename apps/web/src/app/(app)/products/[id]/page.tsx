'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import type { ProductDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { ProductForm } from '@/components/products/product-form';
import { Simulator } from '@/components/products/simulator';
import { StatusPill } from '@/components/products/status-pill';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatBps, formatDate, formatMoney, formatRate, LABELS } from '@/lib/format';

type Pending = 'activate' | 'retire' | null;

export default function ProductPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { call, callWithEtag, can } = useSession();
  const [product, setProduct] = useState<ProductDto | null>(null);
  const [etag, setEtag] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await callWithEtag<ProductDto>(`/products/${id}`);
      setProduct(r.data);
      setEtag(r.etag);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load this product');
    }
  }, [callWithEtag, id]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof ApiError ? (e.problem.detail ? `${e.problem.title}. ${e.problem.detail}` : e.problem.title) : 'Something went wrong');
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  if (!product) {
    return error ? (
      <Alert tone="danger" title={error} />
    ) : (
      <div className="grid place-items-center py-16 text-forest-700">
        <Spinner className="size-6" />
      </div>
    );
  }

  const isDraft = product.status === 'draft';
  const money = (d: string) => formatMoney(d, product.currency);
  return (
    <>
      <Link href="/products" className="text-sm font-semibold text-forest-700 hover:underline">
        ← Products
      </Link>
      <div className="mt-2 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight">{product.name}</h1>
            <StatusPill status={product.status} />
          </div>
          <p className="mt-1 font-mono text-sm text-muted">
            {product.code} · version {product.version}
            {product.activated_at ? ` · live since ${formatDate(product.activated_at)}` : ''}
            {product.retired_at ? ` · retired ${formatDate(product.retired_at)}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {isDraft && can('product.activate') ? <ActionButton onClick={() => setConfirm('activate')} primary>Activate</ActionButton> : null}
          {!isDraft && can('product.write') ? (
            <ActionButton
              disabled={busy}
              onClick={() =>
                act(async () => {
                  const draft = await call<ProductDto>(`/products/${product.id}/revise`, { method: 'POST' });
                  router.push(`/products/${draft.id}`);
                })
              }
            >
              Start new version
            </ActionButton>
          ) : null}
          {product.status === 'active' && can('product.activate') ? <ActionButton onClick={() => setConfirm('retire')} danger>Retire</ActionButton> : null}
        </div>
      </div>

      <div className="mt-4 space-y-3">
        {error ? <Alert tone="danger" title={error} /> : null}
        {notice ? <Alert tone="info" title={notice} /> : null}
        {confirm ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gold-400/50 bg-warn-soft px-4 py-3 text-sm text-warn" role="alert">
            <span>
              {confirm === 'activate'
                ? `Activating freezes version ${product.version}. Any live version of ${product.code} is retired; existing loans keep their terms.`
                : `Retiring ${product.code} v${product.version} stops new loans on it. Existing loans are unaffected.`}
            </span>
            <span className="flex gap-2">
              <ActionButton onClick={() => setConfirm(null)}>Cancel</ActionButton>
              <ActionButton
                primary={confirm === 'activate'}
                danger={confirm === 'retire'}
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    const updated = await call<ProductDto>(`/products/${product.id}/${confirm}`, { method: 'POST' });
                    setProduct(updated);
                    setNotice(confirm === 'activate' ? 'Product is live.' : 'Product retired.');
                  })
                }
              >
                {busy ? <Spinner className="size-4" /> : null}
                {confirm === 'activate' ? 'Yes, activate' : 'Yes, retire'}
              </ActionButton>
            </span>
          </div>
        ) : null}
      </div>

      <div className="mt-6 space-y-6">
        <Simulator product={product} />
        {isDraft && can('product.write') ? (
          <ProductForm
            key={`${product.id}:${product.revision}`}
            initial={product}
            submitLabel="Save changes"
            onSubmit={async ({ code: _code, ...terms }) => {
              const r = await callWithEtag<ProductDto>(`/products/${product.id}`, { method: 'PATCH', body: terms, headers: etag ? { 'If-Match': etag } : {} });
              setProduct(r.data);
              setEtag(r.etag);
              setNotice('Draft saved.');
            }}
          />
        ) : (
          <Summary product={product} money={money} />
        )}
      </div>
    </>
  );
}

function Summary({ product: p, money }: { product: ProductDto; money: (d: string) => string }) {
  const rows: [string, ReactNode][] = [
    ['Segment', LABELS.segment[p.segment]],
    ['Borrowers', p.borrower_types.map((b) => LABELS.borrower[b]).join(', ')],
    ['Amount', `${money(p.min_amount)} – ${money(p.max_amount)}`],
    ['Term', `${p.min_term}–${p.max_term} ${LABELS.unit[p.term_unit]}, ${LABELS.frequency[p.repayment_frequency].toLowerCase()}`],
    ['Interest', p.interest_method === 'none' ? 'Interest-free' : `${formatRate(p.interest_rate_bps, p.interest_rate_period)}, ${LABELS.method[p.interest_method].toLowerCase()}`],
    ['Grace', p.grace_periods ? `${p.grace_periods} interest-free period(s)` : 'None'],
    ['Fees', p.fees.length ? p.fees.map((f) => `${f.code} ${f.type === 'percent' ? formatBps(f.value_bps) : money(f.amount)} (${LABELS.timing[f.timing].toLowerCase()})`).join('; ') : 'None'],
    [
      'Penalty',
      p.penalty
        ? `${p.penalty.type === 'fixed' ? money(p.penalty.amount) : `${formatBps(p.penalty.value_bps)} of arrears`} per ${p.penalty.per} after ${p.penalty.grace_days} day(s)${p.penalty.cap_bps_of_principal != null ? `, capped at ${formatBps(p.penalty.cap_bps_of_principal)} of principal` : ''}`
        : 'None',
    ],
    ['Payment order', p.allocation_order.join(' → ')],
    ['Policy', [p.policy.dsr_cap_bps != null ? `DSR cap ${formatBps(p.policy.dsr_cap_bps)}` : null, p.policy.max_concurrent_loans ? `max ${p.policy.max_concurrent_loans} loan(s) at once` : null].filter(Boolean).join(', ') || 'None'],
    [
      'Policy rules',
      p.policy.rules?.length ? (
        <ul className="space-y-1">
          {p.policy.rules.map((r) => (
            <li key={r.id}>
              <span className="font-mono text-xs font-semibold">{r.id}</span>: {r.outcome} when <code className="font-mono text-xs">{r.when}</code>
            </li>
          ))}
        </ul>
      ) : 'Platform defaults only',
    ],
  ];
  return (
    <section className="rounded-2xl border border-line bg-surface p-5">
      <h2 className="font-semibold">Terms</h2>
      <dl className="mt-3 divide-y divide-line text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="grid gap-1 py-2.5 sm:grid-cols-[180px_1fr]">
            <dt className="text-muted">{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function ActionButton({ children, onClick, primary, danger, disabled }: { children: ReactNode; onClick(): void; primary?: boolean; danger?: boolean; disabled?: boolean }) {
  const tone = primary
    ? 'bg-forest-800 text-white hover:bg-forest-700'
    : danger
      ? 'border border-danger/30 text-danger hover:bg-danger-soft'
      : 'border border-line-strong text-ink hover:bg-canvas';
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={`inline-flex h-10 items-center gap-2 rounded-xl px-4 text-sm font-semibold transition disabled:opacity-60 ${tone}`}>
      {children}
    </button>
  );
}
