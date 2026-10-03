'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Plus, Search } from 'react-iconly';
import type { BorrowerSummaryDto } from '@lendgrid/schemas';
import { useSession } from '@/components/app-shell';
import { Flag, KycPill } from '@/components/borrowers/kyc-pill';
import { Alert, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';

/** A query that looks like a phone or ID number is searched by blind index; anything else by name. */
function toQuery(term: string): string {
  const t = term.trim();
  if (!t) return '';
  if (/^\+?[\d\s()-]{9,}$/.test(t)) return `phone=${encodeURIComponent(t)}`;
  if (/^\d{2}[\s-]?\d{6,7}[\s-]?[a-z][\s-]?\d{2}$/i.test(t)) return `national_id=${encodeURIComponent(t)}`;
  return t.length >= 2 ? `q=${encodeURIComponent(t)}` : '';
}

export default function BorrowersPage() {
  const { call, can } = useSession();
  const [term, setTerm] = useState('');
  const [rows, setRows] = useState<BorrowerSummaryDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const q = toQuery(term);
    const handle = setTimeout(() => {
      call<{ data: BorrowerSummaryDto[] }>(`/borrowers${q ? `?${q}` : ''}`)
        .then((r) => {
          setRows(r.data);
          setError(null);
        })
        .catch((e: unknown) => setError(e instanceof ApiError ? (e.problem.errors?.[0]?.message ?? e.message) : 'Search failed'));
    }, 250);
    return () => clearTimeout(handle);
  }, [call, term]);

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Borrowers</h1>
          <p className="mt-1 text-sm text-muted">Search by name, phone or national ID number.</p>
        </div>
        {can('borrower.write') ? (
          <Link href="/borrowers/new" className="iconly inline-flex h-11 items-center gap-2 rounded-xl bg-forest-800 px-4 text-sm font-semibold text-white transition hover:bg-forest-700">
            <Plus size="small" /> New borrower
          </Link>
        ) : null}
      </div>

      <label className="iconly mt-6 flex h-12 items-center gap-3 rounded-xl border border-line-strong bg-surface px-4 focus-within:border-forest-600 focus-within:shadow-[0_0_0_4px_rgba(29,115,85,0.14)]">
        <span className="text-muted"><Search size="small" /></span>
        <span className="sr-only">Search borrowers</span>
        <input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="e.g. Chikore, 0771 234 567 or 63-123456 A 78" className="h-full flex-1 bg-transparent text-[15px] outline-none" />
      </label>

      <div className="mt-4">
        {error ? <Alert tone="warn" title={error} /> : null}
        {!rows && !error ? (
          <div className="grid place-items-center py-16 text-forest-700"><Spinner className="size-6" /></div>
        ) : rows && rows.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-line-strong bg-surface/60 p-10 text-center text-sm text-muted">No borrowers found.</p>
        ) : rows ? (
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
            {rows.map((b) => (
              <li key={b.id}>
                <Link href={`/borrowers/${b.id}`} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition hover:bg-canvas/60">
                  <div>
                    <p className="font-semibold">{b.display_name}</p>
                    <p className="text-xs text-muted">
                      {b.type === 'individual' ? 'Individual' : b.type === 'business' ? 'Business' : 'Group'}
                      {b.district ? ` · ${b.district}` : ''}
                      {b.phone ? ` · ${b.phone}${b.phone_verified ? ' ✓' : ''}` : ''}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {b.risk_flags.includes('possible_duplicate') ? <Flag>Possible duplicate</Flag> : null}
                    <KycPill status={b.kyc_status} />
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </>
  );
}
