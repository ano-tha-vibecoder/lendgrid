# syntax=docker/dockerfile:1.7
# Back-office web app (Next.js standalone server).
# Build from the repo root: docker build -f infra/docker/web.Dockerfile -t lendgrid-web .
FROM node:22.23-alpine AS build
# Same pnpm as `packageManager` in package.json (CI checks they match): pnpm 10 applies the supply-chain
# settings in pnpm-workspace.yaml and .pnpmfile.cjs, and its lockfile checksums only validate with pnpm 10.
RUN npm install -g pnpm@10.34.7
WORKDIR /repo
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter . --filter @lendgrid/web...
# Rewrites are fixed at build time. In production Caddy sends /v1 to the API directly, so this only
# matters when the web container is used without the proxy.
ARG API_ORIGIN=http://api:4000
ENV NEXT_OUTPUT=standalone NEXT_TELEMETRY_DISABLED=1 API_ORIGIN=${API_ORIGIN}
RUN pnpm turbo run build --filter=@lendgrid/web...

FROM node:22.23-alpine
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD wget -qO- http://127.0.0.1:3000/login >/dev/null || exit 1
CMD ["node", "apps/web/server.js"]
