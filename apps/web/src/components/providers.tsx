'use client';

import type { FC, ReactNode } from 'react';
import { IconlyProvider as BaseIconlyProvider, type IconProps } from 'react-iconly';
import { AuthProvider } from '@/lib/auth';

// react-iconly's typings predate React 18 and omit `children` on the provider.
const IconlyProvider = BaseIconlyProvider as FC<IconProps & { children: ReactNode }>;

/** Client-side providers. Iconly icons read their defaults (set, stroke, colour) from this context. */
export function Providers({ children }: { children: ReactNode }) {
  return (
    <IconlyProvider set="light" stroke="regular" primaryColor="currentColor" size="medium">
      <AuthProvider>{children}</AuthProvider>
    </IconlyProvider>
  );
}
