# 03 — System Architecture

**Decisions in brief:** a **modular monolith** in TypeScript (NestJS) on **PostgreSQL** with row-level-security multi-tenancy, a separate stateless **Python scoring service**, **BullMQ/Redis** for jobs, **Next.js** back office, and an **Expo (React Native)** offline field app. Single region, containerised, portable.

This is sized for **1–2 developers**. Microservices, Kafka, Kubernetes and event sourcing are deliberately left out. The rationale is in the ADRs (§11).

---

## 1. System context

```mermaid
flowchart LR
  subgraph Users
    BO[Back-office staff<br/>web browser]
    FO[Field loan officers<br/>Android app, offline]
    BR[Borrowers<br/>SMS / pay links / WhatsApp M2]
    API_C[Tenant systems<br/>API clients M2]
  end

  subgraph LendGrid["LendGrid platform"]
    WEB[Next.js web app]
    CORE[Core API<br/>NestJS modular monolith]
    WORK[Workers<br/>BullMQ]
    SCORE[Scoring service<br/>Python FastAPI]
    PG[(PostgreSQL 16)]
    RD[(Redis)]
    S3[(Object storage<br/>S3-compatible)]
  end

  subgraph External
    ECO[EcoCash Open API<br/>C2B / B2C]
    PAYNOW[Paynow<br/>multi-rail checkout]
    SMS[SMS aggregator]
    KYC[KYC vendor<br/>doc + liveness]
    BUR[Credit bureaus<br/>XDS / FinCheck / FCB M2]
    EMAIL[Email SMTP]
  end

  BO --> WEB --> CORE
  FO -->|sync API| CORE
  API_C --> CORE
  BR -->|pay link| PAYNOW
  CORE --> PG
  CORE --> RD
  CORE --> S3
  WORK --> PG
  WORK --> RD
  CORE -->|HTTP, internal| SCORE
  WORK --> SCORE
  SCORE --> S3
  WORK --> ECO
  WORK --> PAYNOW
  ECO -->|webhooks| CORE
  PAYNOW -->|result URL| CORE
  WORK --> SMS --> BR
  WORK --> KYC
  WORK --> BUR
  WORK --> EMAIL
```

## 2. Technology stack

| Layer | Choice | Why | Alternative considered |
|---|---|---|---|
| Language (core) | **TypeScript** (Node 22 LTS) | One language across web, mobile and API; strong typing for money logic | Python everywhere (weaker front-to-back types) |
| API framework | **NestJS 11** | Enforces module boundaries (key to a modular monolith); DI makes testing easy; mature | Fastify bare (less structure), Hono |
| DB | **PostgreSQL 16** | ACID for money; RLS for multi-tenancy; JSONB for flexible application data; partitioning later | MySQL (weaker RLS) |
| Data access | **Drizzle ORM** + SQL migrations (drizzle-kit) | SQL-first, typed, works cleanly with `SET LOCAL` for RLS inside transactions | Prisma (RLS and transaction-scoped settings are awkward), Kysely (fine; pick one) |
| Validation / contracts | **Zod** schemas in a shared package → OpenAPI generated via `nestjs-zod` | One source of truth for web, mobile and API | class-validator |
| Jobs / scheduling | **BullMQ** on **Redis 7** | Retries, delays, repeatable jobs, rate-limited queues for SMS and payment APIs | pg-boss (Postgres-only; a good choice if you want to drop Redis) |
| Scoring service | **Python 3.12 + FastAPI**, pandas, scikit-learn, LightGBM (M2), pdfplumber | Data-science ecosystem; statement parsing | Scoring in TS (poor ML ecosystem) |
| Web | **Next.js 15 (App Router)** + TanStack Query + shadcn/ui + Tailwind | Fast to build dashboards and forms | React SPA with Vite (also fine) |
| Field app | **Expo (React Native)** + **expo-sqlite** + custom outbox sync | Offline-first on low-end Android; camera and GPS; OTA updates | PWA (weaker offline camera/storage reliability on cheap Android), WatermelonDB (heavier) |
| Auth | Own implementation: argon2id passwords, JWT access (15 min) + rotating refresh tokens, TOTP 2FA | Full control; no per-MAU cost | Keycloak (ops burden), Auth0/Clerk (cost, data residency) |
| Object storage | S3 (or Cloudflare R2 / MinIO in dev) with SSE + signed URLs | ID images, statements, contracts | DB blobs (no) |
| PDFs | Server-side via `@react-pdf/renderer` or Playwright (HTML → PDF) | Contracts, statements, key-facts | |
| Observability | OpenTelemetry → Grafana Cloud (free tier) or self-hosted; Sentry for errors | Low cost, standard | Datadog (expensive) |
| CI/CD | GitHub Actions → container registry → deploy | Standard | |
| Infra | Docker; **AWS af-south-1 (Cape Town)**: ECS Fargate or a single EC2 + RDS Postgres + ElastiCache/Redis + S3 | Closest major cloud region; managed backups (PITR) | Local Zimbabwean data centre (data residency; ops burden), Fly.io/Render (cheaper, less control) |
| Monorepo | **pnpm workspaces + Turborepo** | Shared packages (money, loan engine, schemas) | Nx |

> **Data residency:** SI 155 requires you to notify POTRAZ of any transfer of personal data outside Zimbabwe. It does not (as read) forbid it. Hosting in South Africa is therefore likely allowed with notification, but **confirm with your legal adviser and your MFI customers**. Some may insist on in-country hosting. Keep everything containerised and use no proprietary cloud services in the core path, so you can move to a Zimbabwean data centre if needed.

## 3. Repository layout

```
lendgrid/
├── apps/
│   ├── api/                 # NestJS modular monolith (HTTP + workers in same codebase, separate processes)
│   │   ├── src/modules/
│   │   │   ├── identity/        # auth, users, roles, sessions, 2FA
│   │   │   ├── tenancy/         # tenants, branches, settings, feature flags
│   │   │   ├── borrowers/       # borrowers, businesses, farms, groups, KYC, consents
│   │   │   ├── products/        # loan product configuration
│   │   │   ├── origination/     # applications, workflow, documents, e-sign
│   │   │   ├── decisioning/     # orchestrates scoring, policy, limits, overrides
│   │   │   ├── loans/           # loan lifecycle, schedules, restructuring, write-off
│   │   │   ├── ledger/          # double-entry journal, accounts, balances
│   │   │   ├── payments/        # disbursements, repayments, providers (EcoCash, Paynow), reconciliation
│   │   │   ├── collections/     # arrears, worklists, PTP, reminders
│   │   │   ├── notifications/   # SMS, email, templates, i18n
│   │   │   ├── reporting/       # dashboards, exports, RBZ extracts
│   │   │   ├── sync/            # field app push/pull
│   │   │   ├── integrations/    # KYC vendor, bureaus (adapters)
│   │   │   ├── files/           # uploads, virus scan, signed URLs
│   │   │   └── audit/           # audit log
│   │   ├── src/workers/         # BullMQ processors (entrypoint: worker.ts)
│   │   └── test/
│   ├── web/                 # Next.js back office
│   └── field/               # Expo field app
├── services/
│   └── scoring/             # FastAPI: /score, /statements/parse, /features
├── packages/
│   ├── money/               # Money type, currency, rounding (integer minor units)
│   ├── loan-engine/         # PURE functions: schedules, APR, allocation, penalties, early settlement
│   ├── schemas/             # Zod schemas shared by api/web/field
│   ├── ui/                  # shared React components (web)
│   └── config/              # eslint, tsconfig, prettier
├── infra/
│   ├── docker/              # Dockerfiles, docker-compose.dev.yml
│   └── terraform/           # (M2) AWS infra as code
├── docs/                    # these documents + ADRs
└── .github/workflows/
```

**Module rule:** a module talks to another module only through that module's exported **service interface**, never through its tables. Cross-module side effects go through **domain events** on an in-process event bus, backed by an **outbox table** when the event must survive a crash (e.g. `LoanDisbursed` → schedule SMS). That discipline lets you extract a module into a service later without a rewrite.

## 4. Multi-tenancy

- **Model:** shared database, shared schema, `tenant_id` on every tenant-owned row, enforced by **PostgreSQL Row-Level Security**.
- Each request/job runs inside a transaction that first executes `SELECT set_config('app.tenant_id', $1, true)`.
- Policy on every table: `USING (tenant_id = current_setting('app.tenant_id')::uuid)`.
- The application connects as a role **without** `BYPASSRLS`. A separate `platform_admin` role (used only by audited internal tooling) can bypass.
- Tests: an automated suite tries cross-tenant reads/writes on every table and must get zero rows or an error.
- **No cross-tenant data joins in product features** (credit-bureau legal constraint; see 01-RESEARCH §8). Platform-level analytics use only aggregated, anonymised data, and only after legal sign-off.
- Upgrade path: a large tenant that demands isolation can get a dedicated database (the same code with a connection-per-tenant router).

## 5. Core domain design

### 5.1 Money
- `Money = { amountMinor: bigint, currency: 'USD' | 'ZIG' | ... }`. Stored as `BIGINT` + `CHAR(3)`.
- Arithmetic is only allowed between the same currency; mixing throws.
- Rounding: banker's rounding is **not** the default. Use **round half up at instalment level**, with the final instalment absorbing residuals. This must be configurable per tenant; confirm with design partners what their contracts state.
- FX: no automatic conversion in the ledger. FX rates are stored only for **reporting** (e.g. consolidated portfolio in USD-equivalent), with the rate source and date.

### 5.2 Loan engine (`packages/loan-engine`, pure, 100% unit-tested)
Functions (no I/O):
- `generateSchedule(product, principal, disbursementDate, options) → Installment[]` for flat, declining-balance (equal instalment / equal principal), bullet, balloon, grace periods, fees upfront or amortised
- `computeAPR(cashflows) → rate` (IRR-based effective annual rate for disclosure)
- `allocatePayment(loanState, payment, allocationOrder) → Allocation`
- `computePenalty(loanState, asOfDate, penaltyRule) → Money`
- `earlySettlementQuote(loanState, asOfDate, rule) → Quote`
- `restructure(loanState, newTerms) → { closingEntries, newSchedule }`
- `ageArrears(loanState, asOfDate) → { daysPastDue, bucket }`

Testing: example-based tests from real MFI contracts (get 5–10 real schedules from design partners and reproduce them to the cent), plus **property-based tests** (fast-check): sum of principal allocations = principal; balances never negative; schedule totals match APR cash flows.

### 5.3 Ledger (double-entry)
- `ledger_accounts`: chart of accounts per tenant per currency (templates seeded): `LOAN_PRINCIPAL_RECEIVABLE`, `INTEREST_RECEIVABLE`, `FEE_RECEIVABLE`, `PENALTY_RECEIVABLE`, `INTEREST_INCOME`, `FEE_INCOME`, `PENALTY_INCOME`, `DISBURSEMENT_CLEARING:<channel>`, `COLLECTION_CLEARING:<channel>`, `SUSPENSE`, `WRITE_OFF_EXPENSE`, `RECOVERY_INCOME`, `INSURANCE_PAYABLE`.
- Sub-ledger per loan via `loan_id` on journal lines (not one account per loan).
- `journal_entries` (header) + `journal_lines` (debit/credit), **immutable**. Corrections are reversing entries. A DB constraint/trigger enforces sum(debits) = sum(credits) per entry per currency.
- Loan balances are **derived** from journal lines, cached in `loan_balances` (updated in the same transaction) for fast reads. A nightly job recomputes from the journal and alerts on any mismatch.
- Income recognition: **MVP recognises interest when due** (schedule-based). Daily accrual is M2 if customers need IFRS 9-style accounting. Flag this to finance users.

### 5.4 State machines

**Application:** `DRAFT → SUBMITTED → IN_VERIFICATION → SCORED → IN_REVIEW → APPROVED | DECLINED | REFERRED → OFFER_ACCEPTED → CONTRACT_SIGNED → DISBURSEMENT_PENDING → DISBURSED` (+ `WITHDRAWN`, `EXPIRED`)

**Loan:** `PENDING_DISBURSEMENT → ACTIVE → (IN_ARREARS ⇄ ACTIVE) → CLOSED | WRITTEN_OFF | RESTRUCTURED(→ new loan)`; `CLOSED` sub-reasons: `REPAID`, `EARLY_SETTLED`, `REFINANCED`.

Transitions are implemented as explicit command handlers with guard checks. Each writes an audit record and emits a domain event.

### 5.5 Domain events (in-process + outbox)
`ApplicationSubmitted`, `ApplicationScored`, `ApplicationDecided`, `LoanDisbursed`, `RepaymentReceived`, `InstallmentMissed`, `LoanEnteredArrears`, `PromiseToPayBroken`, `LoanClosed`, `LoanWrittenOff`, `ConsentRevoked`.

## 6. Key flows (sequence)

### 6.1 Scoring
```mermaid
sequenceDiagram
  participant FA as Field app
  participant API as Core API
  participant Q as BullMQ
  participant SC as Scoring svc
  participant DB as Postgres
  FA->>API: POST /sync/push (application + docs refs)
  API->>DB: insert application (SUBMITTED), outbox event
  API-->>FA: 200 (ids acknowledged)
  Q->>API: worker picks ApplicationSubmitted
  API->>API: consent check (hard gate)
  API->>SC: POST /statements/parse (signed S3 URL)
  SC-->>API: transactions + tamper flags + features
  API->>SC: POST /score {features, scorecard_version}
  SC-->>API: score, band, reasons, pd_estimate
  API->>API: policy rules + affordability + limit
  API->>DB: score_run + decision_recommendation, state SCORED
  API->>FA: push notification (M2) / visible on next pull
```

### 6.2 Disbursement via EcoCash B2C
1. Maker creates a disbursement → `PENDING_APPROVAL`.
2. Checker (a different user) approves → job enqueued with an **idempotency key = disbursement id**.
3. Worker calls the EcoCash B2C API using the **tenant's merchant credentials** (encrypted at rest). Status becomes `SENT`.
4. Webhook or polling → `CONFIRMED`: ledger entry (Dr Loan Principal Receivable / Cr Disbursement Clearing), loan `ACTIVE`, schedule persisted, SMS enqueued.
5. `FAILED` or `UNKNOWN` → retry policy. `UNKNOWN` status is **never auto-retried**; the worker runs a transaction lookup first, which prevents double disbursement.

### 6.3 Repayment via Paynow / EcoCash C2B
1. SMS contains a pay link: `/{tenant}/pay/{loanRef}` → the page creates a Paynow transaction with the reference.
2. Paynow result URL → verify hash → poll status URL to confirm → `payments` row (unique on provider reference, which makes it idempotent) → allocation via loan-engine → ledger entries → receipt SMS.
3. Unmatched payments → `SUSPENSE` + reconciliation queue in the UI.
4. Daily reconciliation job: provider statements vs payments table; mismatches go to an exceptions report.

## 7. Field app offline sync

- **Scope offline:** create borrowers, applications, visits, collections notes, PTPs; capture photos, signatures and GPS; view assigned borrowers/loans (read-only snapshot).
- **Not offline:** approvals, disbursements, repayments (money operations are online only).
- **IDs:** client-generated **UUIDv7**, so there is no ID remapping.
- **Outbox:** each local mutation is appended to the `outbox` table in SQLite. The sync worker pushes batches to `POST /v1/sync/push` with `{deviceId, batchId, mutations[]}`. The server applies each mutation idempotently (`mutation_id` unique) and returns per-mutation results.
- **Files:** uploaded separately via pre-signed URLs. A mutation refers to `file_id`; the server rejects submission until the files arrive (application stays `DRAFT_SYNCED_PENDING_FILES`).
- **Pull:** `GET /v1/sync/pull?cursor=` returns changed reference data and assigned records since the cursor (server-side `updated_at` + monotonic `change_seq`).
- **Conflicts:** field-created records are owned by the device until submission; after submission the server is authoritative and edits come back through pull. Last-write-wins is not used for money or state.
- **Device security:** SQLite encrypted (SQLCipher via `expo-sqlite` with encryption, or an encrypted payload column plus keystore-held key); PIN/biometric app lock; remote wipe flag on pull; auto-logout after 12 h offline-unlocked.

## 8. Security architecture

| Control | Implementation |
|---|---|
| Transport | TLS 1.2+ everywhere; HSTS; certificate pinning in the field app (M2) |
| AuthN | argon2id; TOTP 2FA mandatory for Admin/Finance/Credit roles; device binding for field app; session revocation |
| AuthZ | RBAC with permission strings (`loan.disburse.approve`); approval limits per role/user; maker-checker enforced server-side (maker ≠ checker) |
| Tenant isolation | Postgres RLS + automated isolation tests (§4) |
| Encryption at rest | Disk/DB encryption (RDS/KMS); **field-level encryption** (AES-256-GCM, envelope keys in KMS) for national ID number, bank account numbers, statement contents; **HMAC-SHA256 blind index** (per-tenant key) on ID number and phone for duplicate search |
| Secrets | AWS Secrets Manager / SSM; tenant integration credentials encrypted with a tenant data key |
| Files | Private bucket; pre-signed URLs (5 min); MIME sniffing + size limits; ClamAV scan worker; images stripped of EXIF except GPS retained as structured data |
| Webhooks in | Signature/hash verification (Paynow hash; EcoCash per spec); IP allow-list where the provider publishes IPs; replay protection (timestamp + nonce store) |
| Webhooks out (M2) | HMAC-SHA256 signed, timestamped, retries with backoff |
| Rate limiting | Per-IP and per-user (Redis token bucket); OTP endpoints strict |
| Audit | Append-only `audit_log` (DB role has no UPDATE/DELETE); optional hash chain per tenant per day for tamper evidence |
| Logging | Structured JSON; **PII redaction** middleware; no ID numbers or statement contents in logs |
| Backups | RDS automated backups + PITR (7–35 days); weekly restore test; encrypted cross-region copy (declare in POTRAZ notification) |
| AppSec | Dependabot/Renovate; `npm audit` + `pip-audit` + Semgrep in CI; OWASP ZAP baseline on staging; external pentest before the 2nd paying tenant |
| Incident response | Runbook with **24h POTRAZ breach notification** and 72h data-subject notification (SI 155); contact tree; tenant notification SLA |

## 9. Scalability and performance (realistic)

Expected M1–M2 load is tiny: under 20 tenants, under 50k active loans, under 5k API requests/min at peak. One Postgres instance (2 vCPU / 8 GB) and two API containers handle this comfortably. Watch these:
- **Batch jobs** (daily arrears aging, penalties, reminders) over all loans must be **chunked and idempotent** (process per tenant, keyset pagination, resumable checkpoints).
- **Statement parsing** is CPU-heavy. Run it in the scoring service with its own concurrency limits; scale horizontally.
- **Reporting queries**: pre-aggregate daily portfolio snapshots (`portfolio_snapshots` table) instead of scanning journals on every dashboard load.
- Partition `journal_lines`, `audit_log` and `notifications` by month once they pass ~50M rows (not before).

## 10. Environments and deployment

| Env | Purpose | Infra |
|---|---|---|
| local | dev | docker-compose: postgres, redis, minio, mailpit, scoring svc; provider **mocks** (EcoCash/Paynow simulators you write) |
| staging | QA, demos, design-partner UAT | small instance; seeded demo tenant; provider sandboxes |
| production | live | af-south-1; RDS Multi-AZ once revenue justifies it (single-AZ + PITR at first is an accepted risk) |

Pipeline: PR → lint, typecheck, unit tests, loan-engine property tests, RLS isolation tests, migration dry-run → merge → build images → deploy staging → smoke tests → manual promote to prod. Migrations are backward-compatible (expand → migrate → contract).

**Rough monthly infra cost at M1** (estimate, verify current AWS pricing): US$120–250. Cost drivers are RDS, Fargate/EC2, NAT gateway (avoid it: use public subnets with security groups or VPC endpoints), and S3.

## 11. Architecture Decision Records (summary)

| ADR | Decision | Trade-off accepted |
|---|---|---|
| 001 | **Modular monolith**, not microservices | Less independent scaling; far lower ops burden for a solo dev. Module boundaries keep extraction possible |
| 002 | **Separate Python scoring service** | One extra deployable and a network hop; in return you get the Python ML ecosystem and can iterate on models independently |
| 003 | **Postgres RLS multi-tenancy** (shared schema) | Every query must run in a tenant context; a bug in context setting is dangerous, hence the mandatory isolation tests |
| 004 | **Double-entry ledger** from day one | More upfront work than "balance columns"; required for auditability and to avoid money bugs |
| 005 | **Integer minor units, no floats, no implicit FX** | Slightly more verbose code |
| 006 | **Expo RN field app with outbox sync** over PWA | App-store distribution and more native complexity; far better offline reliability, camera and storage on low-end Android |
| 007 | **Rules + expert scorecard first; ML later** | Lower initial predictive power; honest given no labelled data; ML becomes possible from accumulated outcomes |
| 008 | **No cross-tenant data sharing** in v1 | Gives up the network-effect data moat for now; avoids operating as an unregistered credit bureau |
| 009 | **Build own auth** | Security responsibility sits with you; mitigated with standard libs (argon2, jose, otplib), tests and a pentest |
| 010 | **Hosting AWS af-south-1**, containerised and portable | Cross-border transfer notification; mitigated by portability to in-country hosting |

Write full ADRs (context / decision / consequences) in `docs/adr/` as each decision becomes final.
