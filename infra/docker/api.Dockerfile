# syntax=docker/dockerfile:1.7
# API image; also runs migrations: `node node_modules/@lendgrid/db/dist/cli/migrate.js`.
# Build from the repo root: docker build -f infra/docker/api.Dockerfile -t lendgrid-api .
FROM node:26.11-alpine AS build
RUN npm install -g pnpm@9.15.9
WORKDIR /repo
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter . --filter @lendgrid/api...
RUN pnpm turbo run build --filter=@lendgrid/api...
# Production dependencies plus the built workspace packages (their `files` fields decide what ships).
RUN pnpm --filter @lendgrid/api deploy --prod /out

FROM node:26.11-alpine
ENV NODE_ENV=production PORT=4000
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD wget -qO- http://127.0.0.1:4000/v1/health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
