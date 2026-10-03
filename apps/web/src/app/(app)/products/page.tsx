'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Plus } from 'react-iconly';
import type { ProductDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { StatusPill } from '@/components/products/status-pill';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { formatMoney, formatRate, LABELS } from '@/lib/format';

export default function ProductsPage() {
  const { call, can } = useSession();
  const [products, setProducts] = useState<ProductDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    call<{ data: ProductDto[] }>('/products')
      .then((r) => setProducts(r.data))
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load products'));
  }, [call]);

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Loan products</h1>
          <p className="mt-1 text-sm text-muted">Live versions are frozen. To change one, start a new version, edit it, then activate it.</p>
        </div>
        {can('product.write') ? (
          <Link
            href="/products/new"
            className="iconly inline-flex h-11 items-center gap-2 rounded-xl bg-forest-800 px-4 text-sm font-semibold text-white transition hover:bg-forest-700"
          >
            <Plus size="small" /> New product
          </Link>
        ) : null}
      </div>

      <div className="mt-6">
        {error ? <Alert tone="danger" title={error} /> : null}
        {!products && !error ? (
          <div className="grid place-items-center py-16 text-forest-700">
            <Spinner className="size-6" />
          </div>
        ) : null}
        {products && products.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-line-strong bg-surface/60 p-10 text-center text-sm text-muted">No products yet.</p>
        ) : null}
        {products && products.length > 0 ? (
          <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead className="border-b border-line text-xs uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-4 py-3 font-semibold">Product</th>
                  <th className="px-4 py-3 font-semibold">Status</th>
                  <th className="px-4 py-3 font-semibold">Amount</th>
                  <th className="px-4 py-3 font-semibold">Term</th>
                  <th className="px-4 py-3 font-semibold">Interest</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {products.map((p) => (
                  <tr key={p.id} className={`transition hover:bg-canvas/60 ${p.status === 'retired' ? 'text-muted' : ''}`}>
                    <td className="px-4 py-3">
                      <Link href={`/products/${p.id}`} className="font-semibold text-ink hover:text-forest-700 hover:underline">
                        {p.name}
                      </Link>
                      <div className="font-mono text-xs text-muted">
                        {p.code} · v{p.version} · {LABELS.segment[p.segment]}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <StatusPill status={p.status} />
                    </td>
                    <td className="px-4 py-3 tabular-nums">
                      {formatMoney(p.min_amount, p.currency)} – {formatMoney(p.max_amount, p.currency)}
                    </td>
                    <td className="px-4 py-3">
                      {p.min_term}–{p.max_term} {LABELS.unit[p.term_unit]}
                      <div className="text-xs text-muted">{LABELS.frequency[p.repayment_frequency]}</div>
                    </td>
                    <td className="px-4 py-3">
                      {p.interest_method === 'none' ? 'Interest-free' : formatRate(p.interest_rate_bps, p.interest_rate_period)}
                      <div className="text-xs text-muted">{LABELS.method[p.interest_method]}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </>
  );
}
