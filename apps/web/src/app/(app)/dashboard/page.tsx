'use client';

import Link from 'next/link';
import { Chart, Document, ShieldDone, ShieldFail, TwoUsers, Work } from 'react-iconly';
import { useSession } from '@/components/app-shell';
import { PortfolioOverview } from '@/components/reports/overview';

export default function DashboardPage() {
  const { me, can } = useSession();
  const firstName = me.full_name.split(' ')[0];
  return (
    <>
      <p className="text-sm font-medium text-forest-700">{me.tenant.name}</p>
      <h1 className="mt-1 text-3xl font-bold tracking-tight">Good to see you, {firstName}.</h1>

      {can('report.read') ? <PortfolioOverview /> : null}

      <div className="mt-8 grid gap-4 sm:grid-cols-3">
        <Tile icon={<Work set="bulk" primaryColor="#175a44" secondaryColor="#23906a" />} label="Organisation" value={me.tenant.name} />
        <Tile
          icon={<TwoUsers set="bulk" primaryColor="#175a44" secondaryColor="#23906a" />}
          label={me.roles.length === 1 ? 'Role' : 'Roles'}
          value={me.roles.join(', ') || 'None'}
        />
        <Tile
          icon={
            me.mfa_enabled ? (
              <ShieldDone set="bulk" primaryColor="#175a44" secondaryColor="#23906a" />
            ) : (
              <ShieldFail set="bulk" primaryColor="#8a5a00" secondaryColor="#efc15a" />
            )
          }
          label="Two-step verification"
          value={me.mfa_enabled ? 'On' : 'Off'}
        />
      </div>

      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        {can('product.read') ? (
          <Link href="/products" className="group rounded-2xl border border-line bg-surface p-6 transition hover:border-forest-600/40 hover:shadow-sm">
            <span className="iconly grid size-10 place-items-center rounded-xl bg-forest-50">
              <Document set="bulk" primaryColor="#175a44" secondaryColor="#23906a" />
            </span>
            <h2 className="mt-4 font-semibold group-hover:text-forest-800">Loan products</h2>
            <p className="mt-1 text-sm text-muted">Pricing, fees and limits; simulate a schedule and its APR before you quote it.</p>
          </Link>
        ) : null}
        {can('ledger.read') ? (
          <Link href="/ledger" className="group rounded-2xl border border-line bg-surface p-6 transition hover:border-forest-600/40 hover:shadow-sm">
            <span className="iconly grid size-10 place-items-center rounded-xl bg-forest-50">
              <Chart set="bulk" primaryColor="#175a44" secondaryColor="#23906a" />
            </span>
            <h2 className="mt-4 font-semibold group-hover:text-forest-800">Ledger</h2>
            <p className="mt-1 text-sm text-muted">Trial balance per currency and every journal entry, with reversals linked.</p>
          </Link>
        ) : null}
      </div>
    </>
  );
}

function Tile({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-line bg-surface p-5">
      <span className="iconly grid size-10 place-items-center rounded-xl bg-forest-50">{icon}</span>
      <p className="mt-4 text-xs font-semibold uppercase tracking-wider text-muted">{label}</p>
      <p className="mt-1 truncate font-semibold text-ink">{value}</p>
    </div>
  );
}
