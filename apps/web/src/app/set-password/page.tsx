import type { Metadata } from 'next';
import { BrandPanel } from '@/components/login/brand-panel';
import { SetPasswordFlow } from '@/components/login/set-password-flow';
import { Logo } from '@/components/logo';

export const metadata: Metadata = { title: 'Set your password', referrer: 'no-referrer' };

/** Opened from an invite or password-reset link; the token is in the URL fragment, which never reaches a server. */
export default function SetPasswordPage() {
  return (
    <main className="flex min-h-dvh">
      <BrandPanel />
      <section className="flex flex-1 flex-col px-4 py-8 sm:px-8">
        <div className="lg:hidden">
          <Logo />
        </div>
        <div className="mx-auto flex w-full max-w-[420px] flex-1 flex-col justify-center py-10">
          <SetPasswordFlow />
        </div>
      </section>
    </main>
  );
}
