import { resolve } from 'node:path';
import type { NextConfig } from 'next';

const apiOrigin = process.env.API_ORIGIN ?? 'http://localhost:4000';

// The Content-Security-Policy is per request (it carries a nonce), so it is set in src/middleware.ts.
const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
];

const config: NextConfig = {
  // Self-contained server bundle for the container image (infra/docker/web.Dockerfile sets NEXT_OUTPUT).
  // Off by default: on Windows, standalone tracing needs symlink rights most dev machines lack.
  ...(process.env.NEXT_OUTPUT === 'standalone'
    ? { output: 'standalone' as const, outputFileTracingRoot: resolve(process.cwd(), '../..') }
    : {}),
  // The browser only ever talks to this origin; /v1/* is proxied to the API so the httpOnly,
  // SameSite=Strict refresh cookie stays first-party. In production the reverse proxy routes /v1
  // straight to the API instead (infra/docker/Caddyfile), and this rewrite is unused.
  async rewrites() {
    return [{ source: '/v1/:path*', destination: `${apiOrigin}/v1/:path*` }];
  },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
  poweredByHeader: false,
};

export default config;
