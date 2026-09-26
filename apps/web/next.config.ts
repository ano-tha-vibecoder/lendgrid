import type { NextConfig } from 'next';

const apiOrigin = process.env.API_ORIGIN ?? 'http://localhost:4000';

const config: NextConfig = {
  // The browser only ever talks to this origin; /v1/* is proxied to the API so the httpOnly,
  // SameSite=Strict refresh cookie stays first-party.
  async rewrites() {
    return [{ source: '/v1/:path*', destination: `${apiOrigin}/v1/:path*` }];
  },
  poweredByHeader: false,
};

export default config;
