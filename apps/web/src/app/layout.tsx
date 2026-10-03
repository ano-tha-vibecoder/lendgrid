import type { Metadata, Viewport } from 'next';
import { Plus_Jakarta_Sans } from 'next/font/google';
import { headers } from 'next/headers';
import { Providers } from '@/components/providers';
import './globals.css';

const jakarta = Plus_Jakarta_Sans({ subsets: ['latin'], variable: '--font-jakarta', display: 'swap' });

export const metadata: Metadata = {
  title: { default: 'LendGrid', template: '%s · LendGrid' },
  description: 'Lending operating system for Zimbabwean microlenders.',
};

export const viewport: Viewport = { themeColor: '#0b3327' };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Reading request headers renders every page per request, which lets Next stamp the CSP nonce
  // from src/middleware.ts onto its scripts. Statically prerendered pages would be blocked by the policy.
  await headers();
  return (
    <html lang="en" className={jakarta.variable}>
      <body className="min-h-dvh font-sans">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
