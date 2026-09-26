import type { Metadata } from 'next';
import { BrandPanel } from '@/components/login/brand-panel';
import { LoginFlow } from '@/components/login/login-flow';
import { Logo } from '@/components/logo';

export const metadata: Metadata = { title: 'Sign in' };

export default function LoginPage() {
  return (
    <main className="flex min-h-dvh">
      <BrandPanel />
      <section className="flex flex-1 flex-col px-4 py-8 sm:px-8">
        <div className="lg:hidden">
          <Logo />
        </div>
        <div className="mx-auto flex w-full max-w-[420px] flex-1 flex-col justify-center py-10">
          <LoginFlow />
        </div>
        <footer className="mx-auto flex w-full max-w-[420px] flex-wrap justify-between gap-2 text-xs text-muted">
          <span>© {new Date().getFullYear()} GhostGrid Technologies</span>
          <span>Protected by two-step verification</span>
        </footer>
      </section>
    </main>
  );
}
