'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { Logout } from 'react-iconly';
import type { MeResponse } from '@lendgrid/schemas';
import { Logo } from '@/components/logo';
import { Spinner } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface Session {
  me: MeResponse;
  can(permission: string): boolean;
  /** Authenticated API call; refreshes the access token once on a 401 and sends the user to sign-in if that fails. */
  call<T>(path: string, options?: { method?: Method; body?: unknown; headers?: Record<string, string> }): Promise<T>;
  /** Like `call`, but also returns the response ETag (for If-Match edits). */
  callWithEtag<T>(path: string, options?: { method?: Method; body?: unknown; headers?: Record<string, string> }): Promise<{ data: T; etag: string | null }>;
}

const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error('useSession must be used inside AppShell');
  return s;
}

const NAV = [
  { href: '/dashboard', label: 'Overview', permission: null },
  { href: '/borrowers', label: 'Borrowers', permission: 'borrower.read' },
  { href: '/applications', label: 'Applications', permission: 'application.read' },
  { href: '/loans', label: 'Loans', permission: 'loan.read' },
  { href: '/payments', label: 'Payments', permission: 'loan.read' },
  { href: '/payouts', label: 'Payouts', permission: 'loan.disburse.approve' },
  { href: '/collections', label: 'Collections', permission: 'loan.read' },
  { href: '/reports', label: 'Reports', permission: 'report.read' },
  { href: '/products', label: 'Products', permission: 'product.read' },
  { href: '/ledger', label: 'Ledger', permission: 'ledger.read' },
  { href: '/devices', label: 'Devices', permission: 'device.manage' },
  { href: '/users', label: 'Users', permission: 'user.manage' },
  { href: '/privacy', label: 'Privacy', permission: 'privacy.manage' },
] as const;

/** Signed-in layout: loads the current user, renders navigation filtered by permission, and provides `useSession`. */
export function AppShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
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

  const callWithEtag = useCallback(
    async <T,>(path: string, options: { method?: Method; body?: unknown; headers?: Record<string, string> } = {}) => {
      const attempt = async (token: string | null) => {
        let etag: string | null = null;
        const data = await api<T>(path, { ...options, token, onResponse: (res) => (etag = res.headers.get('etag')) });
        return { data, etag };
      };
      try {
        return await attempt(auth.token ?? (await auth.refresh()));
      } catch (err) {
        if (!(err instanceof ApiError) || err.problem.status !== 401) throw err;
        const fresh = await auth.refresh();
        if (!fresh) {
          router.replace('/login');
          throw err;
        }
        return attempt(fresh);
      }
    },
    [auth, router],
  );
  const call = useCallback(async <T,>(path: string, options?: Parameters<typeof callWithEtag>[1]) => (await callWithEtag<T>(path, options)).data, [callWithEtag]);

  if (!me) {
    return (
      <div className="grid min-h-dvh place-items-center text-forest-700">
        <Spinner className="size-7" />
      </div>
    );
  }

  const can = (permission: string) => me.permissions.includes('*') || me.permissions.includes(permission);
  const signOut = async () => {
    setSigningOut(true);
    await auth.logout();
    router.replace('/login');
  };

  return (
    <SessionContext.Provider value={{ me, can, call, callWithEtag }}>
      <div className="min-h-dvh">
        <header className="border-b border-line bg-surface">
          <div className="mx-auto flex h-16 max-w-6xl items-center gap-4 px-4 sm:px-6">
            <Link href="/dashboard" aria-label="LendGrid home">
              <Logo />
            </Link>
            <nav aria-label="Main" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
              {NAV.filter((n) => !n.permission || can(n.permission)).map((n) => {
                const active = pathname === n.href || pathname.startsWith(`${n.href}/`);
                return (
                  <Link
                    key={n.href}
                    href={n.href}
                    aria-current={active ? 'page' : undefined}
                    className={`whitespace-nowrap rounded-lg px-2.5 py-2 text-sm font-semibold transition ${active ? 'bg-forest-50 text-forest-800' : 'text-ink-soft hover:bg-canvas hover:text-ink'}`}
                  >
                    {n.label}
                  </Link>
                );
              })}
            </nav>
            <Link
              href="/account"
              title={`${me.full_name}: your account`}
              className="shrink-0 rounded-lg px-3 py-2 text-sm font-semibold text-ink-soft transition hover:bg-canvas hover:text-ink"
            >
              <span className="hidden md:inline">{me.full_name.split(' ')[0]}</span>
              <span className="md:hidden">Account</span>
            </Link>
            <button
              type="button"
              onClick={signOut}
              disabled={signingOut}
              title={`Signed in to ${me.tenant.name}`}
              className="iconly shrink-0 inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold text-ink-soft transition hover:bg-canvas hover:text-ink disabled:opacity-60"
            >
              {signingOut ? <Spinner className="size-4" /> : <Logout size="small" />}
              <span className="hidden sm:inline">Sign out</span>
            </button>
          </div>
        </header>
        <main className="mx-auto max-w-6xl animate-rise px-4 py-8 sm:px-6">{children}</main>
      </div>
    </SessionContext.Provider>
  );
}
