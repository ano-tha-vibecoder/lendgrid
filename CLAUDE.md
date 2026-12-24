# CLAUDE.md: Guidance for AI coding agents in the LendGrid repo

## What this is
A multi-tenant lending OS for Zimbabwean microfinance institutions. Read `docs/02-PRODUCT.md` (scope), `docs/03-ARCHITECTURE.md` (design), and `docs/05-DATA-MODEL.md` (schema) before large changes.

## Stack
- pnpm workspaces + Turborepo; Node 22; TypeScript strict
- `apps/api`: NestJS 11 modular monolith + BullMQ workers (`src/worker.ts`)
- `apps/web`: Next.js 15 App Router, Tailwind 4, Iconly icons (`react-iconly`, wrapped in `IconlyProvider` in `components/providers.tsx`); TanStack Query and shadcn/ui to add
- `apps/field`: Expo (React Native), expo-sqlite, outbox sync
- `services/scoring`: Python 3.12, FastAPI, pandas, scikit-learn, pdfplumber; `uv` for deps; pytest
- Postgres 16 (Drizzle ORM + SQL migrations), Redis 7, S3-compatible storage (MinIO locally)
- `packages/db`: SQL migrations (`migrations/*.sql`, source of truth for DDL + RLS), Drizzle schema, `withTenant`, migrator, demo seed

## Commands
```
pnpm i
cp .env.example .env  # fill JWT_SECRET / DATA_ENCRYPTION_KEY (commands in the file)
pnpm dev                                                       # api :4000 + web :3000; default DATABASE_URL=pglite://… needs no Docker
# With Docker instead: docker compose -f infra/docker/docker-compose.dev.yml up -d, set postgres URLs in .env, then
# pnpm db:migrate && pnpm db:seed
# Demo sign-in: organisation "harare" or "byo"; officer@<org>.demo or manager@<org>.demo (no 2FA) or admin@<org>.demo (forced TOTP setup); password lendgrid-dev-only
# The seed only runs for a new database: after pulling seed changes, delete .data/pglite to get new users and permissions.
pnpm test                                                      # all TS tests
pnpm test:rls                                                  # tenant isolation suite (PGlite in-process; no Docker needed)
pnpm --filter @lendgrid/api build && node apps/api/scripts/loadtest.mjs   # decisioning load test → docs/loadtest-results.md
pnpm --filter @lendgrid/api build && node apps/api/dist/worker.js        # BullMQ worker: daily collections job + SMS dispatch (needs REDIS_URL; without it use POST /v1/collections/run)
cd services/scoring && uv run pytest
cd apps/field && EXPO_PUBLIC_API_URL=http://10.0.2.2:3000 npx expo run:android   # field app dev build (see apps/field/README.md)
```

## Non-negotiable rules
1. **Money:** use `packages/money`. Integer minor units (`bigint`) + currency code. Never floats. Never add different currencies. API payloads use string decimals. ZiG uses its ISO 4217 code `ZWG`.
2. **Loan maths lives only in `packages/loan-engine`** as pure functions with unit + property tests (fast-check). Do not compute schedules, interest, penalties or allocations anywhere else.
3. **Ledger:** every money movement posts a balanced journal entry via `LedgerService.post()` inside the same DB transaction as the state change. Journal rows are immutable; corrections are reversals.
4. **Tenancy:** every DB access runs through `withTenant(tenantId, tx => ...)`, which sets `app.tenant_id`. Every new tenant table calls `SELECT lendgrid_enable_tenant_rls('<table>')` in its migration and gets seed rows for both demo tenants; the RLS suite discovers tables from the catalogue and fails otherwise. References between tenant tables use composite FKs `(tenant_id, x_id)`, because FK checks bypass RLS. Never use the bypass role in app code.
5. **Module boundaries:** import another module only via its `index.ts` public service. No cross-module table access. Cross-module side effects go through domain events / the outbox.
6. **Idempotency:** POSTs that move money or create applications require `Idempotency-Key`. Webhook handlers dedupe on the provider reference. Payment "unknown" states are never blind-retried: look up first.
7. **Security:** permissions are checked server-side (`@RequirePermission`). Maker ≠ checker is enforced in the service layer. No PII in logs. PII reads call `audit.logPiiAccess()`. Encrypted fields go through `CryptoService`.
8. **Consent gate:** no scoring, bureau pull or statement analysis without a matching active consent record.
9. **Scoring:** never use gender, religion, ethnicity, marital status or home district as model features. Every decision stores full inputs + scorecard version in `score_runs` so it can be replayed.
10. **Migrations:** backward-compatible (expand → migrate → contract). No destructive changes in one step.

## Style
- Zod schemas in `packages/schemas` are the contract source; generate OpenAPI from them.
- Errors: RFC 9457 problem+json with a stable `code`.
- Business dates are `date` in `Africa/Harare`; timestamps are UTC `timestamptz`.
- Tests: co-locate `*.spec.ts`; integration tests hit a real Postgres (testcontainers), not mocks.
- Keep PRs small; update docs when behaviour changes.

## First tasks (Sprint 0/1)
1. [done] Scaffold the monorepo per `docs/03-ARCHITECTURE.md` §3: `apps/api`, `apps/web`, `apps/field`, `services/scoring`, the packages, and the BullMQ worker (`apps/api/src/worker.ts`, S10).
2. [done] `packages/money` (Money type, parse/format, allocate-by-ratio with remainder handling).
3. [done] `packages/loan-engine`: `generateSchedule`, `computeAPR`, `allocatePayment`. Partner fixtures go in `docs/fixtures/partner-schedules/` (format in its README); none exist yet.
4. [done] Schema for §1 (tenancy/identity) + RLS helper + `pnpm test:rls`.
5. [done] Auth in `apps/api/src/modules/identity`: login (org slug + email + password), lockout, refresh rotation with reuse detection, mandatory TOTP for Admin/Finance/Credit Analyst, global `AuthGuard` + `@RequirePermission`. Web login flow in `apps/web`.
6. [done] Decisioning: `packages/scoring` (Phase A expert scorecard, ported from LendGrid-demo; `test/parity.spec.ts` pins identical results), migration `0003_decisioning.sql` (score_runs with AES-GCM-encrypted inputs, append-only credit_decisions and decision_signoffs, maker-checker trigger), `apps/api/src/modules/decisioning` (`POST /score-runs`, `GET /score-runs/:id/replay`, `POST /decisions`, `GET /decisions`, `POST /decisions/:id/signoff`). Scoring still runs in TypeScript; the Python service is for statement PDFs and later models.
7. [done] Products + ledger (S2): migration `0004_products_ledger.sql` (versioned `loan_products` frozen once active by trigger; `ledger_accounts`, `journal_entries`, `journal_lines` append-only with a deferred balance trigger), `apps/api/src/modules/products` (`/products` CRUD on drafts with If-Match, `activate`, `revise`, `retire`, `simulate`), `apps/api/src/modules/ledger` (`LedgerService.post/reverse/ensureChart`, read-only `/ledger/*`), web pages `/products`, `/products/[id]`, `/ledger`. Partner-schedule fixtures still missing, so "matches partner contracts" is unverified.
8. [done] Borrowers, KYC, consent and files (S3): migration `0005_borrowers_kyc.sql` (borrowers with AES-GCM national ID + HMAC blind indexes, businesses, farms, groups, append-only consents with revoke-only grant, files, phone OTP challenges, KYC checks), `apps/api/src/modules/borrowers` (create with duplicate detection, search, masked reads + audited `?reveal=pii`, consent capture/revoke, phone OTP, manual KYC with maker ≠ checker), `apps/api/src/modules/files` (presign → PUT → complete with size/SHA-256/magic-byte checks and ClamAV scan; S3 or local disk), web `/borrowers`, `/borrowers/new`, `/borrowers/[id]`. No real SMS provider or KYC vendor yet.
9. [done] Field app + offline sync (S4): migration `0006_field_sync.sql` (device revoke/wipe columns, `sync_mutations` idempotency ledger), `/devices` (register, list, wipe, revoke, wipe-confirm) in identity, `apps/api/src/modules/sync` (`POST /sync/push`, `GET /sync/pull`), `packages/sync-client` (outbox engine, memory store, fetch transport), `apps/field` (Expo SDK 57: login, encrypted SQLite outbox, offline borrower + consent + GPS + photo capture, auto-sync), web `/devices`. Offline applications come with S5. Not yet run on a physical phone.
10. [done] Origination (S5): migration `0007_applications.sql` (applications with a DB transition guard, frozen terms after submit, decline-reason and maker≠checker CHECKs; application_documents checklist; score_runs.application_id), `apps/api/src/modules/applications` (create/patch with If-Match, submit, verification start/documents/complete-and-score, decide with approval limits, refer, sign-off, withdraw, SLA queue), sync mutations `application.create`/`application.submit`, web `/applications`, `/applications/new`, `/applications/[id]`, field app offline application form. ZiG applications stop before scoring (USD-only scorecard).
11. [partial] Scoring v1 (S6): policy rule DSL in `packages/scoring/src/policy.ts` (parsed, never eval'd; `DEFAULT_POLICY_RULES` + per-product `policy.rules` validated on save), applied after the scorecard at `completeVerification` (stricter only; decline → limit 0); rules + facts stored in the encrypted score-run inputs; `GET /applications/:id/replay`; web policy panel, replay button and product rules editor. The FastAPI statement service moves to S7.
12. [partial] Statement analyser (S7): `services/scoring` (FastAPI; `ecocash` + `generic_table` parsers, document tamper checks, `scripts/accuracy.py` for real samples kept in `.data/statement-samples`), migration `0008_statements.sql` (append-only statements, rows AES-GCM encrypted, score_runs.statement_id), `apps/api/src/modules/statements` (`POST/GET /borrowers/:id/statements`, `GET /statements/:id`; consent-gated; categorisation and features via packages/scoring), the latest parsed statement used at scoring, web statement panel on the borrower page. Verified on one real EcoCash statement; no ground-truth CSV or second format yet.
13. [done] Disbursement and loans (S8): migration `0009_loans.sql` (loans with frozen offer terms and a state guard, installments, disbursements with maker≠checker CHECK, one live payout per loan, status guard; journal FKs to loans), `apps/api/src/modules/loans` (offer with key-facts SMS + 6-digit acceptance code, contract PDF via pdf-lib, `POST /loans/:id/disbursements` with Idempotency-Key, approve/confirm/check/cancel, DISBURSEMENT posting + schedule + ACTIVE in one transaction), payout provider interface with a sandbox simulator (no EcoCash B2C credentials yet), web `/loans`, `/loans/[id]`, offer panel on approved applications. Runbook `docs/runbooks/payouts.md`.
14. [done] Repayments (S9): migration `0010_payments.sql` (payment_channels, payments unique on provider reference with a freeze/transition guard and maker≠checker reversal CHECK, payment_links (HMAC'd tokens), payment_checkouts, payment_imports, webhook_events; repaid loans can reopen), `apps/api/src/common/payment-gateway.ts` (Paynow: SHA-512 hash, mobile + web checkout, poll; deterministic simulator with Paynow test numbers), `apps/api/src/modules/payments` (manual capture, CSV import with dry run, suspense matching, maker-checker reversals, pay links, public `/p/:org/:token` checkout, `/webhooks/paynow/:org/:channel`, reconciliation), `LoansService.applyRepayment/undoRepayment/balances` (loan-engine allocation), receipt SMS, web `/payments`, `/reconciliation`, loan repayments panel, public pay page `/p/[org]/[token]`. Runbook `docs/runbooks/repayments.md`. No real Paynow credentials or worker yet.
15. [done] Collections and notifications (S10): loan-engine `ageArrears`/`penaltyDue` (property-tested), migration `0011_collections.sql` (loan arrears columns, instalment `recognised_on`, daily_runs, notification_settings/templates/notifications, collection_cases/actions, promises_to_pay), `LoansService.runDaily` (INTEREST_DUE when due, overdue, penalty, aging), `apps/api/src/modules/collections` (daily job with catch-up, cases, promises, reminders T−3/0/+1/+7 with pay links, dispatcher with contact hours, daily/weekly caps, consent and paid checks; EN/SN/ND templates with tenant overrides), BullMQ worker (`dist/worker.js`, prod compose `worker`), sync `collection_action.create`/`ptp.create` + pulled worklist, field app worklist and case screens, web `/collections`, `/collections/[id]`, `/collections/settings`, arrears on the loan page. Runbook `docs/runbooks/collections.md`. Shona/Ndebele wording is a draft pending native review; no real SMS provider.
16. [done] Reporting (S11): migration `0012_reporting.sql` (portfolio_snapshots per branch × product × officer × currency, exports; files accept CSV exports), `LoansService.portfolioRows` (one loan-level source: ledger principal, schedule arrears, aging), `apps/api/src/modules/reports` (snapshot at the end of each daily run, summary, portfolio by branch/product/officer, PAR trend, officer report, CSV exports: loan tape, arrears, PAR reconciliation, draft RBZ extract; CSV-injection-safe, audited), web dashboard portfolio block (KPI tiles, PAR line chart, collected-vs-due bars, table views) and `/reports`. Runbook `docs/runbooks/reporting.md`. RBZ layout is a draft until partner templates arrive; vintages not built.
17. [partial] Hardening, migration, go-live (S12): migration `0013_loan_imports.sql` (loan_imports, loans.legacy_number/import_id, OPENING_BALANCE entries against MIGRATION_OPENING, consent channel `legacy_import`), `apps/api/src/modules/migration` (`POST /loan-imports` dry run by default, `GET /loan-imports`; Admin `loan.migrate`), `LoansService.planMigration/createMigrated`, web `/loans/import`; route access test (`apps/api/test/route-permissions.spec.ts`), API `Cache-Control: no-store` by default, CI restore test + pip-audit, ZAP baseline workflow (`.zap/rules.tsv`), Semgrep workflow (`.github/workflows/semgrep.yml`, ERROR fails; first scan triaged as F8/F9); `docs/security/review-2026-10.md`, `docs/runbooks/go-live.md`, `docs/training/`. Actions pinned to SHAs, Dependabot cooldown, pnpm 10 `minimumReleaseAge` (F9, 2026-10-20). Not done: external pentest (EcoCash wallet payouts: S15, by EcoPay batch file); nothing has run against a partner's real loan book yet.
18. [done] SMS via eSMS Africa (S13): migration `0014_sms_delivery.sql` (notifications provider, provider_ref, delivery_status), `EsmsSmsSender`, delivery polling after each dispatch, `GET /notifications/sms-provider` and `POST /notifications/sms-test` (collection.manage), SMS panel on `/collections/settings`. Needs the live key and an approved sender name to go live. Africala as a second provider (`AfricalaSmsSender`, migration `0015_sms_africala.sql`; sender name required, no balance or test mode).
19. [done] User management (S14): migration `0016_user_tokens.sql` (single-use hashed invite/reset links, users.password_changed_at), `UsersService`/`UsersController` in identity (`GET/POST /users`, `PUT /users/:id/roles`, `POST /users/:id/{disable,enable,unlock,link,mfa-reset}`, public `POST /auth/link/{inspect,set-password}`, `POST /auth/password`), web `/users`, `/account`, public `/set-password`.
20. [done] EcoCash payouts by EcoPay batch file (S15): EcoCash has no public B2C API, so `PAYOUT_PROVIDER=ecopay_batch` (`EcoPayBatchProvider`, `mode: 'batch'`) leaves approved wallet payouts `approved`; migration `0017_payout_batches.sql` (payout_batches, disbursements.batch_id with a never-leaves-its-batch guard), `PayoutBatchesService` in loans (`GET/POST /payout-batches`, `GET /payout-batches/:id`, `POST /payout-batches/:id/file` (PII-logged), `POST /payout-batches/:id/results` dry run by default), `LoansService.confirmBatchedPayout`, web `/payouts`. The EcoPay upload template is assumed (`Reference,Mobile Number,Amount,Currency,Narration`) until a partner's real one is seen.
21. [done] Fraud checks, Phase 1 (S16): `apps/api/src/modules/applications/fraud-rules.ts` (pure rules, `FRAUD_RULES_VERSION`, unit + property tests), migration `0018_fraud_checks.sql` (append-only `fraud_checks`, `fraud_reviews` with a maker≠checker trigger), checks at submit and verification complete plus `POST /applications/:id/fraud-checks`, review `POST /applications/:id/fraud-review` (`fraud.review` for Branch Manager and Credit Analyst), queue `GET /applications?fraud=pending`, confirmed fraud refuses approval (`FRAUD_CONFIRMED`), web fraud panel and "Fraud review" tab, rule report `GET /applications/fraud-report` + web `/applications/fraud-report`. See `docs/09-FRAUD-CHECKS.md`. Thresholds are uncalibrated; no cross-lender sharing (needs legal advice).
22. [done] Data protection operations (S17): migration `0019_privacy.sql` (privacy_settings, data_subject_requests, breach_incidents; closed records immutable and erasure never completable by trigger), `apps/api/src/modules/privacy` (`/privacy/settings`, `/privacy/requests` with due dates and an audited full-PII access export, `/privacy/breaches` with POTRAZ/people deadline warnings, `/privacy/ropa` generated record of processing), role **Data Protection Officer** (`privacy.manage`, MFA required), web `/privacy`. See `docs/10-DATA-PROTECTION.md`. Erasure and retention not built: they need a retention schedule from counsel.

## Fraud check conventions
- Rules are pure (`evaluateFraud`) and read only `FraudFacts`. Facts are computed in `ApplicationsService.runFraudCheckIn` inside the caller's transaction (borrower signals via `BorrowersService.fraudSignalsIn(tx, …)`, never the borrowers table). Change a rule or threshold → bump `FRAUD_RULES_VERSION`.
- Facts and flags hold counts and record ids only; never names, phone numbers or national IDs. Everything stays within the tenant.
- Rules flag for review; they never decline. Only a reviewer's `confirmed` blocks approval, and it is sticky per application.
- A re-run that fires the same rules (same version) stores nothing, so an existing review stays valid.
- Role permissions changed in S16 (`fraud.review` for Branch Manager and Credit Analyst): delete `.data/pglite` to pick them up.

## Instant decision and document reading conventions (docs/11)
- `instantDecision` is pure and reads only `InstantDecisionFacts`; change a condition → bump `INSTANT_DECISION_VERSION`. It never declines on the score alone or on fraud or document results, and it decides through `decide()` as the verifier, so maker-checker, approval limits and overrides apply unchanged.
- It is rules on the scorecard result. Do not call it, or the scorecard, AI or ML in code, UI or docs.
- Document readers implement `DocumentReader` (`common/document-reader.ts`) and return `DocumentReadResult`. Bytes stay in memory: never write an ID image to disk or a temp file, never log a value read.
- Identifying values read (name, ID number, date of birth) are stored only in `reading_fields_enc`; the plain `reading` holds check results and payslip figures. Compare ID numbers by blind index (`BorrowersService.documentMatchIn`). Change a comparison → bump `READING_VERSION`.
- A reading is a prompt for the officer: it never verifies or rejects a document and never declines an application.

## Privacy conventions
- The privacy module reads borrower data only through other modules' public services (`BorrowersService.get(…, reveal=true)` logs the PII read). It owns only its three tables.
- Deadlines (request response days, breach hours) are tenant settings, never constants: they are unconfirmed legal values.
- Free-text fields in requests and incidents must not hold ID or phone numbers; the UI says so.
- Do not build erasure without a retention schedule per tenant; erasure must anonymise in place (keep ids for the ledger), delete stored files, and be maker ≠ checker.
- Role permissions changed in S17 (new role Data Protection Officer): delete `.data/pglite` to pick it up.

## Scoring conventions
- `packages/scoring` and `LendGrid-demo/src/lib/{scorecard,scoring,statement,counterfactual}.ts` must stay identical in behaviour. Change both, and keep both parity tests green.
- Scorecard settings are versioned JSON in `packages/scoring/src/scorecards`. A new version is a new file; never edit a version that has decisions against it, or replays will differ.
- The server recomputes override, above-cap and needs-sign-off from the stored score run; never trust those from a client.

## Operations conventions
- Deploy, backup/restore and incident runbooks are in `docs/runbooks/`; images and the single-host stack are in `infra/docker/`. Update them when behaviour changes.
- Logging: use Nest `Logger`. In production every line is JSON and goes through `redact()` (`apps/api/src/common/logging.ts`); still never log request bodies, query strings or PII on purpose. Add a case to `logging.spec.ts` for any new PII format (e.g. account numbers per provider).
- `/v1/health` is liveness (no dependencies); `/v1/health/ready` checks Postgres and Redis.
- Web CSP is per-request with a nonce (`apps/web/src/middleware.ts`), so pages render dynamically. Never add inline `<script>` without the nonce; third-party script origins must be added to the policy deliberately.
- Workspace packages the API imports need `"files": ["dist"]` (or more) in package.json, or `pnpm deploy` leaves them out of the image.
- `.pnpmfile.cjs` drops drizzle-orm's optional mobile SQLite peers so the field app's Expo never leaks into server bundles (security review F10). After dependency changes, check `pnpm --filter @lendgrid/api deploy --prod` contains no `expo`/`react-native` packages.
- Audit exceptions live in `docs/security/audit-exceptions.md` with a reason and review date; remove an entry as soon as it no longer matches.

## Products and ledger conventions
- Post journal entries only through `LedgerService.post(tx, …)` from the module that owns the state change, in the same transaction. Account codes come from `CHART_OF_ACCOUNTS` (`packages/db/src/chart-of-accounts.ts`); add codes there, never ad hoc.
- Idempotency keys for postings must be derived from the source (e.g. `disbursement:<id>`, `payment:<provider-ref>`), so a retried job re-finds its entry instead of double-posting.
- The app role cannot UPDATE/DELETE (or `SELECT … FOR UPDATE`) journal rows. Concurrency on reversals is handled by the unique `(tenant_id, reverses_entry_id)`.
- `journal_entries.loan_id` and `journal_lines.loan_id` reference `loans` (composite FK, migration 0009).
- Products: change a live product by `revise` → edit draft → `activate`. Loans must store the product version id and a terms snapshot.

## Borrower and PII conventions
- National ID numbers are stored only encrypted (`CryptoService.encrypt`, AAD `<tenant>|borrowers.national_id|<id>`) plus a blind index (`CryptoService.blindIndex`, per-tenant HKDF key). Search and dedupe by blind index; never decrypt to compare.
- Normalise before indexing: `ZimMobile` → E.164, `NationalId` → canonical (`packages/schemas/src/borrowers.ts`). Changing a normaliser breaks existing indexes: that needs a migration that re-indexes.
- Lists and default reads are masked for everyone. Unmasked data only via an explicit read that calls `audit.logPiiAccess()` in the same transaction (borrower `?reveal=pii`, file `/url`).
- Consent: check `ConsentsService.hasActiveConsent(tx, borrowerId, purpose)` (exported from the borrowers module) before scoring, bureau pulls or statement analysis. The latest record per purpose decides; rows are never edited except to add a revocation.
- Files: modules that own files register an existence check with `FilesService.registerOwner`; a file is usable only when `fileUsable()` (uploaded and clean, or `not_scanned` in dev). Production requires S3 + ClamAV.
- Consent wording in `apps/web/src/app/(app)/borrowers/[id]/page.tsx` is a DRAFT pending legal review; bump `CONSENT_VERSION` whenever the text changes.

## Field sync conventions
- Offline mutation types and payloads are defined once in `MutationPayloads` (`packages/schemas/src/sync.ts`); `SyncService.apply` maps each to the owning module's public service. Never accept money operations offline.
- Every create carries a client UUIDv7 and the service treats a replay of the same id by the same user as success, so a mutation is safe to apply twice (the `sync_mutations` ledger is the fast path, not the only guard).
- Transient failures (`RETRYABLE` in sync.service.ts) return `retry` and are not recorded; anything else is final and recorded without the payload (it may hold PII).
- Pull returns only masked data, scoped to the officer's assigned borrowers. Revoking a device revokes its sessions; a wipe request blocks pushes and tells the next pull to erase the phone.
- Keep `packages/sync-client` free of React Native imports so it stays testable in Node; device specifics live in `apps/field/src/lib`.

## Policy rule conventions
- Facts a rule may read are listed once in `FACT_TYPES` (`packages/scoring/src/policy.ts`); add a fact there and compute it in `ApplicationsService.scoreApplication`. Never let a rule reach anything else.
- Policy only makes a recommendation stricter (`applyPolicy`, property-tested). `finalOutcome` in decisioning is shared by score and replay; change them together or replays will differ.
- Score runs store the exact rules and facts used. Changing `DEFAULT_POLICY_RULES` affects new runs only; old runs still replay against their stored rules.

## Statement conventions
- Real statements never enter the repo, tests or logs. Tests use synthetic PDFs (`services/scoring/tests/fake_statements.py`); real samples live in the git-ignored `.data/statement-samples` and are measured with `scripts/accuracy.py`, which prints counts only.
- The Python service only extracts rows and checks the file; categorisation and features stay in `packages/scoring` (one implementation, the scorecard's). Parsers write descriptions from the wallet holder's point of view so the shared categoriser reads them.
- Bump a parser's `version` whenever its output for the same file could change; the version is stored with each analysis.
- The API returns derived figures only. Rows (PII) are decrypted only to score, inside the scoring transaction.

## Loan and payout conventions
- A loan's terms are frozen at the offer (`terms_snapshot`, `offer` key facts; DB guard). Schedules come only from `ProductsService.simulate` (loan-engine): indicative at the offer, fixed from the disbursement's business date at activation.
- Acceptance is by a 6-digit code sent to the borrower's verified phone and entered by the officer; codes are HMAC'd (`blindIndex(..., 'otp', ...)`), single-use, 30 min, 5 tries. The contract reads the full national ID, so it logs the PII access in the same transaction.
- Payout requests need `Idempotency-Key` (namespaced per user). The checker is never the maker. Wallet payouts are marked `sent` before calling the provider; `unknown`/`sent` are resolved by lookup, never re-sent or cancelled.
- The DISBURSEMENT entry, the installments and ACTIVE are written in one transaction, keyed `disbursement:<id>`. Fees deducted at payout are income at payout; interest and other fees are recognised when due (S10).
- `PAYOUT_PROVIDER=simulator` is for development only (config refuses it in production).
- Payout providers declare `mode`: `instant` (approval calls `send`) or `batch` (EcoPay: approved wallet payouts wait; `PayoutBatchesService.create` marks them `sent` with the batch in one transaction; only an imported results file confirms or fails them, never `check`, `cancel` or a second batch). Results rows match by loan number; a refused row never blocks a valid one.

## Origination conventions
- Transitions are explicit service commands (`ApplicationsService.submit / startVerification / completeVerification / decide / signoff / withdraw`); the DB trigger `lendgrid_guard_application_update` refuses anything else, so add a state there and in `APPLICATION_STATES` together.
- The capturing officer never verifies, decides or signs off their own application (service check plus a DB CHECK on approvals).
- Scoring happens on the server at completeVerification; bureau consent comes from `ConsentsService.activeConsent`, never from the request. `scorecardLoan` (packages/scoring) maps product terms to scorecard inputs; non-USD throws until a ZiG scorecard exists.
- A referral is an escalation, not a credit decision: the next decider decides on the same score run. An approval that needs sign-off (override against a decline, or above the affordable cap) is REFERRED with a credit decision until `/signoff`.
- Approvals check `approvalLimit()` (identity) for the decider and the signer; Admin (`*`) is unlimited. Decline reasons come from `DECLINE_REASONS` (schemas), which are shown to borrowers.

## Auth conventions
- Routes are authenticated by default; mark exceptions `@Public()`. `@AllowMfaPending()` only for endpoints a not-yet-enrolled privileged user needs.
- Login resolves the tenant through `tenant_directory` (the one table readable without tenant context; see `PLATFORM_TABLES` in the RLS test).
- Access JWT 15 min (memory only in the web app). Refresh token `<tenant>.<session>.<secret>`: httpOnly SameSite=Strict cookie on `/v1/auth` for web, response body for `X-Client: field`.
- Rate limits use Redis when `REDIS_URL` is set (required in production) and fall back to in-memory for dev/tests. Call `await limiter.hit(...)`.
- Staff accounts (S14): `UsersService` (identity) with `user.manage` (Admin only by default). Invite and reset links are `<tenant>.<token id>.<secret>` in the URL fragment of `/set-password` (never sent to a server), SHA-256 of the secret in `user_tokens`, single-use, expiring (invite 7 days, reset 24 h); a new link revokes older ones. Admins never change their own account, the last active Admin can't be removed (`assertAnotherAdmin` locks the rows), and only roles whose permissions the actor holds can be granted. Disable, reset and MFA reset revoke sessions in the same transaction. Passwords: 12+ characters (`NewPassword`).
- Not built yet: tenant onboarding (a new organisation's first admin is created by GhostGrid), self-service "forgot password" (no email provider; admins issue reset links), OpenAPI generation, shadcn/ui (web uses plain Tailwind for now), React Query.
- Role permissions changed in S8 (`loan.offer` for officers and managers, `loan.disburse.create` for managers): existing local databases need `.data/pglite` deleted to pick them up.

## Collections conventions
- Arrears and penalties come only from loan-engine (`ageArrears`, `penaltyDue`), called from `LoansService.runDaily`. The daily job runs dates in order per tenant (`daily_runs` checkpoint) and keys every posting (`interest-due:<instalment>`, `penalty:<loan>:<date>`), so a rerun is a no-op.
- Inside a transaction never call a service that opens its own `withTenant` or queries `this.db` directly: on PGlite (one connection) it deadlocks. Pass data in (e.g. the org slug for `issueSystemLink`) or use the `…In(tx)` variants.
- Automated SMS go through `NotificationsService.queue` (dedupe key per purpose) and `dispatch` (contact hours, caps, consent, paid check); suppressed messages are kept with a reason. Receipts and OTPs are transactional and bypass the caps.
- SMS goes through the `SMS_SENDER` interface (`common/sms.ts`): `console` (dev), `none` (refuses), `esms` (eSMS Africa, `common/sms-esms.ts`), `africala` (Africala/SMSALA, `common/sms-africala.ts`). Senders throw `SmsSendError` with `kind`: only `retryable` is retried; `unknown` (may have reached the provider) is never retried. Keys live only in the environment (`ESMS_API_KEY`, `AFRICALA_API_TOKEN`) and are redacted from logs (Africala's token travels in the body, never a URL); production refuses eSMS test keys and non-default base URLs. A new provider widens `notifications.provider` in a migration.
- Wording lives in `DEFAULT_TEMPLATES` (packages/schemas) with tenant overrides; Shona and Ndebele are drafts until reviewed by native speakers. No threats, no third-party details, only what is due.
- Role permissions changed in S10 (`collection.write` for officers and managers, `payment.link` for Collections; `collection.manage`/`collection.run` are Admin only): delete `.data/pglite` to pick them up.

## Reporting conventions
- Dashboards and reports read `portfolio_snapshots` only. Snapshots and loan-level exports both come from `LoansService.portfolioRows`, so the PAR reconciliation export always adds up to the dashboard; never compute PAR anywhere else.
- PAR uses `PAR_DEFINITION` (packages/schemas): ledger principal on loans more than n days past due ÷ live principal. Change it only as a product decision, and update the runbook.
- Reports are per currency; never add USD and ZiG.
- Exports go through `csvCell` (quoting, formula-injection guard). Loan-level exports log PII access; never export national IDs or phone numbers.
- Role permissions changed in S11 (`report.export` for Branch Manager, Finance and Auditor): delete `.data/pglite` to pick them up.

## Repayment conventions
- Every incoming payment goes through `PaymentsService.receive(tx, …)`: dedupe on `(provider, provider_ref)` (or the manual Idempotency-Key), allocate via `LoansService.applyRepayment` (loan-engine), post one REPAYMENT entry keyed `payment:<provider>:<ref>`, all in one transaction. Never write instalment paid amounts anywhere else.
- Money nobody can place goes to SUSPENSE (Dr clearing / Cr SUSPENSE); matching posts Dr SUSPENSE / Cr components. Manual capture refuses instead of parking.
- Gateway notifications: verify the hash, then poll the poll URL stored at checkout (never a URL from the request). Only Paid / Awaiting Delivery / Delivered count. A checkout is never re-sent; `unknown` resolves by polling.
- Every component of a repayment credits its receivable (principal, interest, fee, penalty); any excess is LOAN_OVERPAYMENT. Income is recognised only by the daily job: INTEREST_DUE (full scheduled interest and fees, on the due date, keyed `interest-due:<instalment>`) and PENALTY_CHARGE (`penalty:<loan>:<date>`). Never credit income from a payment.
- Reversals are maker ≠ checker (`payment.reverse.approve`), reverse every entry of the payment and undo its allocation; a loan closed as `repaid` reopens.
- Public URLs carry the org slug (`/p/:org/:token`, `/webhooks/paynow/:org/:channel`); resolve it with `TenancyService.resolveSlug` and work inside `withTenant`.
- Role permissions changed in S9 (`payment.write`/`payment.link` for managers, `payment.link` for officers, `payment.reverse.approve` for Finance; `payment_channel.manage` is Admin only): delete `.data/pglite` to pick them up and get the Paynow sandbox channel.

## Migration conventions
- Migrated loans come only through `MigrationService.import` (one transaction per file): schedule from `ProductsService.simulateIn` (loan-engine), repaid-to-date allocated by `LoansService.planMigration` (loan-engine `allocatePayment`), written by `LoansService.createMigrated`. Never insert loans or opening entries anywhere else.
- One OPENING_BALANCE entry per loan, keyed `migration:<legacy number>`, dated the cutover: receivables still owed (principal; interest and fees due by the cutover, less paid) against MIGRATION_OPENING. Instalments due on or before the cutover get `recognised_on`, so the daily job never books that income again; `runDaily` skips a migrated loan's dates up to its cutover (`offer.cutover_on`).
- Legacy numbers are unique per tenant and frozen; re-running a file reports them as duplicates. Payment references and `GET /loans?loan_number=` match the old number too.
- Borrowers are matched by national-ID blind index and never modified by an import. Consent from a file is recorded only for new borrowers, channel `legacy_import` (never accepted from an API client).
- Every route is classified in `route-permissions.spec.ts` (public with a reason, permissioned, or any-signed-in). Adding a route means adding it there if it is not permissioned.

## Loan-engine conventions to confirm with design partners
- A monthly quoted rate on a weekly/fortnightly schedule is converted by year fraction (month = 1/12, week = 1/52, day = 1/365).
- Fixed annuity payment with the last instalment absorbing rounding; falls back to per-period re-amortisation only when a fixed payment would clear the loan early.
- Grace periods are interest-free and delay the first instalment. `upfront_added` fees are charged with instalment 1.
