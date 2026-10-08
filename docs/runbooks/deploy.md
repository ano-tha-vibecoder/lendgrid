# Runbook: deploy

Covers the single-host Docker stack in `infra/docker/docker-compose.prod.yml` (staging and the first pilot). For AWS (docs/03-ARCHITECTURE.md §10), use the same two images and the same environment variables; replace the `postgres` and `backup` services with RDS and its PITR backups.

## What runs

| Service | Image | Notes |
|---|---|---|
| caddy | `caddy:2.10` | TLS (Let's Encrypt), HSTS, routes `/v1/*` to the API and the rest to web. Access logs drop query strings, cookies and auth headers |
| web | `lendgrid-web` | Next.js standalone server. Per-request nonce CSP (`apps/web/src/middleware.ts`) |
| api | `lendgrid-api` | Refuses to start in production without Redis, an https `WEB_ORIGIN` and a real Postgres |
| migrate | `lendgrid-api` | Runs `migrate.js` as `lendgrid_owner` and exits; the API waits for it to succeed |
| postgres | `postgres:16` | `postgres-init.prod.sh` creates `lendgrid_app` (LOGIN, NOBYPASSRLS) on first start |
| worker | `lendgrid-api` | `node dist/worker.js`: BullMQ jobs, the daily collections job at 05:00 Harare and SMS dispatch every 5 minutes (docs/runbooks/collections.md). Same environment as the API; no HTTP port, so no healthcheck |
| redis | `redis:7` | Password-protected, AOF on. Rate-limit counters and the BullMQ job queue |
| minio, minio-init | `minio/minio`, `minio/mc` | Private bucket `lendgrid-files` for ID photos, signatures, statements. Browsers reach it only via `files.$DOMAIN` with presigned URLs |
| clamav | `clamav/clamav:1.4` | Scans every upload before it can be used. First start downloads signatures (several minutes); the API waits for it |
| backup | `postgres:16` | Daily `pg_dump`, 14-day retention in `BACKUP_DIR` |

CI builds both images on every PR and pushes `ghcr.io/<owner>/lendgrid-{api,web}:sha-<7>` on every merge to `main`.

## First install

1. A Linux VM with Docker (4 GB RAM or more: ClamAV alone uses ~1.5 GB), ports 80/443 open, and DNS A records for `DOMAIN` and `files.DOMAIN`.
2. Copy `infra/docker/` to the host (e.g. `/opt/lendgrid`).
3. `cp .env.production.example .env.production`, fill every value, `chmod 600 .env.production`. Put `DATA_ENCRYPTION_KEY` and `JWT_SECRET` in the secrets manager too: losing `DATA_ENCRYPTION_KEY` makes TOTP seeds and score-run inputs unreadable.
4. `docker login ghcr.io` with a token that can read packages.
5. `docker compose -f docker-compose.prod.yml --env-file .env.production up -d`
6. Check: `curl -s https://$DOMAIN/v1/health/ready` returns `{"status":"ok","checks":{"database":"ok","redis":"ok"}}`.
7. Tenants: the demo seed is for dev and CI only. Production tenants are created by a platform admin (tenant onboarding is not built yet; until it is, insert via a reviewed SQL script run as the owner, and record it).

## Routine deploy

1. Merge to `main`; wait for CI to push the images.
2. On the host, set `API_IMAGE`, `WEB_IMAGE` and `SCORING_IMAGE` in `.env.production` to the new `sha-` tags (first time: also `SCORING_TOKEN`, `openssl rand -hex 32`).
3. `docker compose -f docker-compose.prod.yml --env-file .env.production up -d`. `migrate` runs first; if it fails the old API keeps serving and nothing else changes.
4. Watch `docker compose logs -f api` for a minute and check `/v1/health/ready`.

Migrations are expand → migrate → contract (CLAUDE.md rule 10), so the old API still works against the new schema during the switch.

## Rollback

Set the previous `sha-` tags and `up -d` again. Do not roll back migrations: write a new forward migration if a schema change was wrong.

## Rotating secrets

- `JWT_SECRET`: change and restart the API. Every access token becomes invalid; users refresh or sign in again. Refresh tokens are unaffected (they are hashed, not signed).
- DB and Redis passwords: `ALTER ROLE ... PASSWORD` / `CONFIG SET requirepass`, update `.env.production`, restart `api` (and `backup`).
- `MINIO_PASSWORD`: change the MinIO root password (`mc admin user` or restart with the new env), update `.env.production`, restart `api`.
- `DATA_ENCRYPTION_KEY`: not rotatable yet. It also derives the blind-index keys for national IDs and phones, so rotation must re-index borrowers as well. It needs re-encryption of existing rows (planned with per-tenant KMS keys, docs/03-ARCHITECTURE.md §8).
