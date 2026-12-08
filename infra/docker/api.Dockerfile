# syntax=docker/dockerfile:1.7
# API image; also runs migrations: `node node_modules/@lendgrid/db/dist/cli/migrate.js`.
# Build from the repo root: docker build -f infra/docker/api.Dockerfile -t lendgrid-api .
FROM node:22.23-alpine AS build
# Same pnpm as `packageManager` in package.json (CI checks they match): pnpm 10 applies the supply-chain
# settings in pnpm-workspace.yaml and .pnpmfile.cjs, and its lockfile checksums only validate with pnpm 10.
RUN npm install -g pnpm@10.34.7
WORKDIR /repo
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter . --filter @lendgrid/api...
RUN pnpm turbo run build --filter=@lendgrid/api...
# Production dependencies plus the built workspace packages (their `files` fields decide what ships).
# --legacy: pnpm 10 otherwise requires inject-workspace-packages for deploy.
RUN pnpm --filter @lendgrid/api deploy --prod --legacy /out

FROM node:22.23-alpine
ENV NODE_ENV=production PORT=4000
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD wget -qO- http://127.0.0.1:4000/v1/health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
