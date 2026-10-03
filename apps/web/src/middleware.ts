import { NextResponse, type NextRequest } from 'next/server';

/**
 * Per-request nonce Content-Security-Policy. Next reads the policy from the request headers and puts
 * the nonce on its own inline scripts, so only scripts this server rendered can run. That only works
 * for dynamically rendered pages, which is why the root layout reads headers().
 * Styles allow 'unsafe-inline' because React `style` attributes cannot carry a nonce.
 */
export function middleware(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV === 'development';
  // Object storage origin (presigned uploads and photo downloads), e.g. https://files.example.co.zw. Unset with local-disk storage.
  const storage = process.env.STORAGE_ORIGIN ? ` ${process.env.STORAGE_ORIGIN}` : '';
  const csp = [
    `default-src 'self'`,
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? ` 'unsafe-eval'` : ''}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob:${storage}`,
    `font-src 'self'`,
    `connect-src 'self'${storage}${dev ? ' ws:' : ''}`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `frame-ancestors 'none'`,
    ...(dev ? [] : ['upgrade-insecure-requests']),
  ].join('; ');

  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  // Skip the API proxy, static assets and prefetches (which reuse the page's policy).
  matcher: [
    {
      source: '/((?!v1/|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
