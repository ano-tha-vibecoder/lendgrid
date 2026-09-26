'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Chart, Logout, ShieldDone, ShieldFail, TwoUsers, Work } from 'react-iconly';
import type { MeResponse } from '@lendgrid/schemas';
import { Logo } from '@/components/logo';
import { Spinner } from '@/components/ui';
import { useAuth } from '@/lib/auth';

export default function DashboardPage() {
  const router = useRouter();
  const auth = useAuth();
  const [me, setMe] = useState<MeResponse | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    auth
      .me()
      .then(setMe)
      .catch(() => router.replace('/login'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const signOut = async () => {
    setSigningOut(true);
    await auth.logout();
    router.replace('/login');
  };

  if (!me) {
    return (
      <div className="grid min-h-dvh place-items-center text-forest-700">
        <Spinner className="size-7" />
      </div>
    );
  }

  const firstName = me.full_name.split(' ')[0];
  return (
    <div className="min-h-dvh">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between px-4 sm:px-6">
          <Logo />
          <button
            type="button"
            onClick={signOut}
            disabled={signingOut}
            className="iconly inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold text-ink-soft transition hover:bg-canvas hover:text-ink disabled:opacity-60"
          >
            {signingOut ? <Spinner className="size-4" /> : <Logout size="small" />}
            Sign out
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-5xl animate-rise px-4 py-10 sm:px-6">
        <p className="text-sm font-medium text-forest-700">{me.tenant.name}</p>
        <h1 className="mt-1 text-3xl font-bold tracking-tight">Good to see you, {firstName}.</h1>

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

        <section className="mt-6 rounded-2xl border border-dashed border-line-strong bg-surface/60 p-8 text-center">
          <span className="iconly mx-auto grid size-12 place-items-center rounded-2xl bg-forest-50 text-forest-700">
            <Chart set="two-tone" primaryColor="#175a44" secondaryColor="#23906a" />
          </span>
          <h2 className="mt-4 font-semibold">Portfolio dashboard coming soon</h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted">
            PAR, disbursements and collections by branch, officer and currency land here with the reporting module.
          </p>
        </section>
      </main>
    </div>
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
