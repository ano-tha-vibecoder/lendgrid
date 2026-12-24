# 07 — API Specification (v1)

REST/JSON over HTTPS. Base URL: `https://api.lendgrid.co.zw/v1` (placeholder). OpenAPI 3.1 is generated from Zod schemas in `packages/schemas`. This document fixes the contract shape; the generated spec is the source of truth once code exists.

## 1. Conventions

| Topic | Rule |
|---|---|
| Auth (users) | `Authorization: Bearer <JWT>` (15-min access token). Refresh via `POST /auth/refresh` (rotating, httpOnly cookie for web; secure storage for field app) |
| Auth (machine, M2) | OAuth2 client-credentials → JWT with scopes (`loans:read`, `applications:write` ...) |
| Tenant | Derived from the token. Never from a header or body |
| IDs | UUIDv7 strings |
| Money | `{ "amount": "1250.00", "currency": "USD" }` in API payloads (string decimal to avoid float issues), converted to minor units at the boundary |
| Dates | `YYYY-MM-DD` for business dates; RFC 3339 UTC for timestamps |
| Idempotency | `Idempotency-Key` header **required** on all POSTs that create money movements or applications; stored 24h; same key + different body → `409` |
| Pagination | Cursor-based: `?limit=50&cursor=...` → `{ data:[], next_cursor }` |
| Filtering | `?state=ACTIVE&branch_id=...&arrears_bucket=31-60` |
| Errors | RFC 9457 problem+json: `{ type, title, status, detail, code, errors:[{path, message}] }` |
| Versioning | URL major version; additive changes only within v1 |
| Rate limits | 600 req/min per user; OTP endpoints 5/15min per phone; `429` with `Retry-After` |
| Concurrency | `ETag` / `If-Match` on PATCH of mutable resources (applications, products) |

## 2. Endpoints

### 2.1 Auth and users
```
POST   /auth/login                 {email, password} → {mfa_required, mfa_token} | tokens
POST   /auth/mfa/verify            {mfa_token, code} → tokens
POST   /auth/refresh
POST   /auth/logout
POST   /auth/password/forgot | /auth/password/reset
GET    /me
GET    /users            POST /users (invite)      PATCH /users/{id}      POST /users/{id}/disable
GET    /roles            POST /roles               PATCH /roles/{id}
GET    /branches         POST /branches
POST   /devices/register   (field app)             POST /devices/{id}/wipe
```

### 2.2 Borrowers
```
POST   /borrowers                           create (individual|business|group)
GET    /borrowers?q=&phone=&national_id=    search (national_id/phone matched via blind index)
GET    /borrowers/{id}                      (PII masked unless permission borrower.view_pii → audit logged)
PATCH  /borrowers/{id}
POST   /borrowers/{id}/business | /farm | /group-members
POST   /borrowers/{id}/consents             {purpose, granted, text_version, language, channel, evidence_file_id}
POST   /borrowers/{id}/consents/{cid}/revoke
POST   /borrowers/{id}/phone/verify/start   → sends OTP
POST   /borrowers/{id}/phone/verify/confirm {code}
POST   /borrowers/{id}/kyc                  triggers KYC vendor check (async)
GET    /borrowers/{id}/timeline             applications, loans, payments, contacts
POST   /borrowers/{id}/data-requests        DSAR/erasure request
```
Implemented (S3): create, search, get (`?reveal=pii` needs `borrower.view_pii` and is audit-logged; lists are always masked), PATCH (contact fields; a new phone resets verification), `PUT /borrowers/{id}/business | /farm`, `POST /borrowers/{id}/group-members`, consents + revoke, phone verify start/confirm, `POST /borrowers/{id}/kyc` (manual checks; `borrower.kyc`; the onboarding user cannot pass the ID document). A national-ID match returns 409 `DUPLICATE_BORROWER`; phone or name+DOB matches create the borrower flagged `possible_duplicate` and are listed in `possible_duplicates`. Not yet: timeline, data-requests.

### 2.3 Files and statements
```
POST   /files/presign        {owner_type, owner_id, kind, mime, size, sha256} → {file_id, upload_url, headers}
POST   /files/{id}/complete
GET    /files/{id}/url       → short-lived signed download URL (audit logged)
GET    /files/{id}           → status, scan_status, reject_reason
POST   /borrowers/{id}/statements  {file_id, source_hint?} → 201 StatementDto   (S7)
GET    /borrowers/{id}/statements  → {data: StatementDto[]} newest first
GET    /statements/{id}            → StatementDto
```
Implemented (S7): the file must be the borrower's own `kind: statement`, `application/pdf`, scanned. Needs an active `statement_analysis` consent (409 `CONSENT_REQUIRED`). Analysis is synchronous (a 10-page statement takes about 2 s); one analysis per file, so a retry returns the same one. `parse_status`: `parsed` | `failed` | `unsupported` (kept, with `error`, so the officer sees why). Service down: 503 `STATEMENT_SERVICE_UNAVAILABLE`, nothing stored. `tamper_flags[{code, label, severity, detail}]`; `insights` are derived figures only (monthly totals, categories, quality issues), never descriptions or counterparties. The latest parsed statement is used automatically when an application is scored; the application's `score.statement` shows its quality.

### 2.4 Products
```
GET    /products             POST /products (draft)     GET /products/{id}
PATCH  /products/{id}        (draft only)
POST   /products/{id}/activate                          (creates immutable version)
POST   /products/{id}/simulate  {amount, term, disbursement_date} → schedule, total cost, APR
POST   /products/{id}/revise    new draft version from this one (one draft per code)
POST   /products/{id}/retire    live version only
```
`policy.rules` (optional, max 20): `[{id: "BIG_LOAN", when: "loan.amount > 500", outcome: "refer"|"decline", reason: <DECLINE_REASONS code>}]`; expressions are checked on save (422 `policy.rules.N.when` with the position of the problem). See docs/06 §3.
GET/POST/PATCH on a product return `ETag: W/"<id>:<revision>"`; PATCH requires a matching `If-Match` (428 without, 412 if stale). Amounts are string decimals in the product currency.

### 2.4a Ledger (read-only; postings come from domain services)
```
GET    /ledger/accounts?currency=
GET    /ledger/trial-balance?currency=USD|ZWG&as_of=YYYY-MM-DD
GET    /ledger/entries?loan_id=&limit=
GET    /ledger/entries/{id}
```

### 2.5 Applications and decisioning
```
POST   /applications                         create draft
PATCH  /applications/{id}                    update draft (If-Match)
POST   /applications/{id}/submit
POST   /applications/{id}/guarantors
POST   /applications/{id}/collateral
POST   /applications/{id}/bureau-reports     {bureau, file_id | pull:true (M2)}
POST   /applications/{id}/score              (re)run scoring → 202
GET    /applications/{id}/score-runs
POST   /applications/{id}/decision           {decision: approve|decline|refer, amount?, term?, reasons[], override_reason?}
POST   /applications/{id}/offer/send         → key-facts SMS with OTP acceptance
POST   /applications/{id}/offer/accept       {otp}    (borrower-facing, via pay/offer link)
POST   /applications/{id}/contract/sign      {otp, signature_file_id?}
GET    /applications?state=IN_REVIEW&branch_id=&sort=sla
```
Implemented (S5): create (`application.write`), `PATCH` (If-Match, DRAFT only), `/submit`, `/verification/start`, `/documents/{docId}` `{status, file_id?, note}`, `/verification/complete` (scores on the server), `/decision` `{decision, amount?, term?, decline_reasons[], override_reason_category?, note}`, `/signoff` `{approved, note, decline_reasons[]}`, `/withdraw`, `GET /applications?state=&borrower_id=&sort=sla|recent`. Every response lists `blockers` (what must happen before the next step). The `score` block carries `recommendation` (after policy), `scorecard_recommendation` (before), and `policy {outcome, rules[{id, fired, outcome, reason, reason_text, values}]}`. `GET /applications/{id}/replay` (`application.read`) re-runs the stored score run and returns `{score_run_id, scorecard_version, status: match|differs, diffs[]}`. Not yet: guarantors, collateral, bureau reports, offer/contract (S8).

Fraud checks (S16, [09-FRAUD-CHECKS](09-FRAUD-CHECKS.md)): every application response carries `fraud {status: not_checked|clear|pending_review|cleared|confirmed, check_id, rules_version, checked_at, flags[{code, severity, message, related{borrower_ids[], application_ids[]}}], review{outcome, note, reviewed_by, reviewed_at}|null}`, and summaries carry `fraud_status`. `POST /applications/{id}/fraud-checks` (`application.verify`) re-runs the rules. `POST /applications/{id}/fraud-review` `{outcome: cleared|confirmed, note (10–1000)}` (`fraud.review`, never the capturing officer). `GET /applications?fraud=pending` is the review queue. `GET /applications/fraud-report?from=&to=` (`fraud.review`) returns `{from, to, totals{applications_checked, applications_flagged, cleared, confirmed, pending, abandoned}, rules[{rules_version, code, fired, cleared, confirmed, pending, abandoned, confirm_rate_bp, median_hours_to_review}]}`. A confirmed application cannot be approved (`FRAUD_CONFIRMED`).

Instant decisions and document reading ([11-INSTANT-DECISIONS-AND-DOCUMENTS](11-INSTANT-DECISIONS-AND-DOCUMENTS.md)): `POST /applications/{id}/documents/{docId}/read` (`application.verify`, not the capturing officer, `IN_VERIFICATION` only, `id_front` or `payslip` only, else `422 NOT_READABLE`) reads the checklist file and returns the application; `503 DOCUMENT_READER_UNAVAILABLE` when the reader is down (nothing stored). Each checklist document carries `reading {status: read|unreadable|unsupported, provider, stale, checks[{field: name|national_id|date_of_birth|employer|income, result: match|mismatch|not_found|not_compared, message}], payslip{employer, net_pay, gross_pay, pay_date, currency}|null, read_by, read_at}|null`; ID numbers and dates of birth read are never returned. Applications carry `instant_decision {version, outcome: approve|decline|manual, applied, reasons[], at}|null`, set once when verification completes. Product `policy.instant_decision {approve: {max_amount, min_score}|null, decline_on_policy}` (optional; `max_amount` within the product's amount range). The application `form` takes optional, unscored `employer` and `net_monthly_income`.

### 2.6 Loans
```
GET    /loans                                filters: state, bucket, branch, officer, product, currency
GET    /loans/{id}                           includes balances, next due, dpd
GET    /loans/{id}/schedule
GET    /loans/{id}/transactions              journal-derived history
GET    /loans/{id}/statement.pdf
POST   /loans/{id}/settlement-quote          {as_of}
POST   /loans/{id}/restructure               {new_terms, reason} → requires approval
POST   /loans/{id}/waivers                   {component, amount, reason} → maker-checker
POST   /loans/{id}/write-off                 {reason} → maker-checker
```

Implemented (S8): `POST /applications/{id}/offer` (`loan.offer`; borrower phone must be verified; returns the live offer if one exists), `GET /loans?state=&borrower_id=&application_id=`, `GET /loans/{id}` (key facts, schedule once active, ledger principal outstanding, disbursements, `blockers`), `POST /loans/{id}/offer/code` (new code, 3 per 15 min), `POST /loans/{id}/offer/accept {code}` (stores the contract PDF as a `loan`/`contract` file), `POST /loans/{id}/cancel {reason}`. Not yet: schedule/transactions/statement endpoints, settlement quote, restructure, waivers, write-off.

### 2.7 Disbursements and payments
```
POST   /loans/{id}/disbursements             {channel: cash} | {channel: ecocash, wallet} | {channel: bank, bank, account_number, account_name}
                                      → pending_approval  (Idempotency-Key required: 428 without)
POST   /disbursements/{id}/approve           (loan.disburse.approve; checker ≠ maker → 403 MAKER_CHECKER; ecocash is sent now)
POST   /disbursements/{id}/confirm           {reference}  cash/bank paid → loan ACTIVE + DISBURSEMENT entry
POST   /disbursements/{id}/check             ecocash sent/unknown → provider lookup (never re-sent)
POST   /disbursements/{id}/cancel            {reason}  only before money can have moved
GET    /disbursements?status=

POST   /payments                             manual capture {loan_id, amount, method, received_at, reference}  (Idempotency-Key)
POST   /payments/import                      CSV bulk (async, returns job id)
POST   /payments/{id}/allocate               {loan_id}  (resolve unmatched/suspense)
POST   /payments/{id}/reverse                {reason} → maker-checker
GET    /payments?status=unmatched

POST   /payment-links                        {loan_id, amount?} → {url, expires_at}
```

Implemented (S9): `POST /payments {loan_id, amount, method: cash|bank, reference?, received_on?}` (`payment.write`,
Idempotency-Key; bank needs its reference, unique per provider; 409 `LOAN_NOT_REPAYABLE` / `CURRENCY_MISMATCH` instead of
suspense), `POST /payments/import {provider, currency, csv, filename?, dry_run}` (synchronous, ≤ 2,000 rows, one
transaction; Idempotency-Key unless `dry_run`), `POST /payments/{id}/allocate {loan_id}` (409 `PAYMENT_ALREADY_ALLOCATED`),
`POST /payments/{id}/reverse {reason}` then `/reverse/approve` (`payment.reverse.approve`, checker ≠ maker → 403
`MAKER_CHECKER`) or `/reverse/reject`, `GET /payments?status=&loan_id=&reversal_pending=true`, `GET /payments/{id}`,
`POST /payment-links {loan_id, amount?, send_sms}` (`payment.link`), `GET /reconciliation?date=&currency=`,
`GET|POST /payment-channels`, `PATCH /payment-channels/{id} {status}` (`payment_channel.manage`). `GET /loans/{id}` now
includes `balances` (outstanding by component, overdue, next due, overpayment held); `GET /loans?loan_number=`.

### 2.8 Collections
```
GET    /collections/worklist?assigned_to=me&date=
POST   /collections/cases/{id}/actions       {type, outcome, note, gps}
POST   /collections/cases/{id}/ptp           {amount, promised_on}
PATCH  /collections/cases/{id}               {assigned_to, status}
```

Implemented (S10): `GET /collections/worklist?assigned_to=me|all|unassigned|<user>&bucket=&status=` (`loan.read`),
`GET /collections/cases/{id}` (actions, promises, reminders), `POST /collections/cases/{id}/actions`,
`POST /collections/cases/{id}/ptp` (within 30 days; replaces an open promise), `PATCH /collections/cases/{id}
{assigned_to?, status?: open|escalated|legal}` (`collection.write`), `GET|PUT /collections/settings` (contact hours,
daily/weekly caps, reminder offsets; PUT needs `collection.manage`), `GET /notification-templates`,
`PUT|DELETE /notification-templates/{code}/{language}` (`collection.manage`), `GET /notifications?loan_id=&borrower_id=`,
`GET /collections/runs`, `POST /collections/run {as_of?}` and `POST /collections/dispatch {now?}` (`collection.run`;
future `as_of` and `now` are refused in production). `GET /loans/{id}` adds `days_past_due`, `arrears_bucket`,
`aged_on`. Sync: mutations `collection_action.create` and `ptp.create`; pull adds `changes.worklist`.

### 2.9 Reporting
```
GET    /reports/portfolio?as_of=&group_by=branch|product|officer&currency=
GET    /reports/par?as_of=
GET    /reports/vintages?product_id=&cohort=month
GET    /reports/officers?from=&to=
POST   /exports                              {type: loan_tape|arrears|rbz_return|audit_log, params} → 202 {export_id}
GET    /exports/{id}                         → status, download url
```

Implemented (S11): `GET /reports/summary?from=&to=&currency=` (book as of the latest snapshot on or before `to`, flows
summed over the period), `GET /reports/portfolio?as_of=&group_by=branch|product|officer|none&currency=`,
`GET /reports/par?from=&to=&currency=` (daily points), `GET /reports/officers?from=&to=&currency=` (`report.read`);
`POST /reports/snapshots {as_of?}` (`collection.run`); `POST /exports {type: loan_tape|arrears|par_reconciliation|
rbz_return, currency, as_of?}` (synchronous, 201 with the export; default as of the latest daily run), `GET /exports`,
`GET /exports/{id}/url` (short-lived link, audited) (`report.export`). Every report carries `par_definition`.
Not yet: vintages, audit-log export.

### 2.8a SMS provider
`GET /notifications/sms-provider` → `{provider: console|none|esms, sender_id, balance, balance_error, last_48h}`;
`POST /notifications/sms-test {to}` sends a fixed test text to a staff phone (5 an hour per tenant, audited with the
number masked). Both `collection.manage`. Notifications carry `delivery_status` once sent. A send that fails on a staff
action (phone verification, offer code, pay link) returns 502 `SMS_SEND_FAILED`; its `detail` says whether it may still
arrive. Runbook: collections.md "SMS provider".

### 2.9a Loan-book migration (go-live)
```
POST   /loan-imports    {csv, cutover_on, filename?, tolerance = "1.00", accept_mismatches = false, dry_run = true}
                        dry run → 200 {id: null, rows[], totals, by_currency}; real run needs Idempotency-Key → 200 {id, ...}
GET    /loan-imports    → previous imports with control totals
```
Implemented (S12), `loan.migrate` (Admin only). One CSV of live loans as at the close of `cutover_on` (columns in
`LOAN_IMPORT_COLUMNS`, packages/schemas; template on `/loans/import`). Each row: outcome `ready|imported|mismatch|
duplicate|rejected`, masked borrower, computed balances (principal outstanding, interest and fees due, total
outstanding, days past due), stated balances and the difference. One file is one transaction. Loans keep the old
number (`legacy_number`, searchable via `GET /loans?loan_number=`, matched in payment references). Runbook:
docs/runbooks/go-live.md §3.

### 2.10 Field sync
```
POST   /sync/push   { device_id, batch_id, mutations: [ {mutation_id, type, entity, payload, client_ts} ] }
             → { results: [ {mutation_id, status: applied|duplicate|rejected, error?, server_ids?} ] }
GET    /sync/pull?cursor=&scopes=products,assigned_borrowers,assigned_loans,worklist
             → { changes: {...}, next_cursor, wipe: false }
```
Mutation types (v1): `borrower.create`, `borrower.update_draft`, `business.upsert`, `farm.upsert`, `consent.capture`, `application.create`, `application.update_draft`, `application.submit`, `collection_action.create`, `ptp.create`, `visit.create`.

Implemented (S4): `borrower.create`, `business.upsert`, `farm.upsert`, `consent.capture`; others return `rejected` / `UNSUPPORTED_MUTATION`. Result status is `applied | duplicate | rejected | retry` (retry = transient, push again). Pull takes `device_id` and an opaque `cursor`; `changes.products` is null when unchanged; `has_more` pages borrower changes. Devices: `POST /devices/register`, `GET /devices`, `POST /devices/{id}/wipe | /revoke` (`device.manage`), `POST /devices/{id}/wipe-confirm` (the device itself).

### 2.11 Inbound provider webhooks (public, signature-verified)
```
POST   /webhooks/paynow/{org}/{channel_id}       Paynow result URL (verify hash; then poll the stored status URL)
POST   /webhooks/ecocash/{tenant_channel_id}     EcoCash callback (verify per provider spec)
POST   /webhooks/sms/{provider}/dlr              delivery reports
```
Always respond `200` quickly after persisting the raw payload. Process asynchronously.

Implemented (S9): the Paynow result URL carries the organisation slug (tenant lookup without a session). A bad hash is
`401 SIGNATURE_INVALID` and nothing is stored; a verified notification is stored once per status in `webhook_events`,
then confirmed by polling the poll URL saved at checkout and processed in the request (no worker yet), answering 200
even if processing fails (the reconciliation page lists failures).

### 2.12 Borrower-facing (public, token-based, rate-limited)
```
GET    /p/{org}/{token}           payment link page data (lender, loan ref, amount due, initials only)
POST   /p/{org}/{token}/pay       {method: ecocash, phone, amount?} | {method: web, amount?} → checkout (instructions or redirect)
GET    /p/{org}/{token}/checkouts/{id}   status; polls the gateway (at most every 4 s) until paid/failed/cancelled
GET    /o/{token}                 offer key-facts (amount, fees, APR, schedule)
POST   /o/{token}/accept          {otp}
```

### 2.13 Data protection (S17, `privacy.manage`; [10-DATA-PROTECTION](10-DATA-PROTECTION.md))
```
GET    /privacy/settings              {dsr_response_days, breach_regulator_hours, breach_subject_hours, dpo_user_id, dpo_name, licence_reference, licence_expires_on}
PUT    /privacy/settings
GET    /privacy/requests?status=&borrower_id=
POST   /privacy/requests              {borrower_id, kind: access|rectification|objection|restriction|erasure, channel, received_on, details} → due_on from settings
GET    /privacy/requests/{id}
POST   /privacy/requests/{id}/export  access requests only, open only; also needs borrower.view_pii; full PII JSON, audited
POST   /privacy/requests/{id}/close   {status: completed|refused, outcome}; erasure cannot be completed (ERASURE_NOT_AVAILABLE); access needs an export first
GET    /privacy/breaches
POST   /privacy/breaches              {title, description, detected_at, occurred_at?, data_categories[], affected_estimate?, severity, high_risk_to_people}
GET    /privacy/breaches/{id}         includes regulator_due_at, people_due_at, warnings[]
PATCH  /privacy/breaches/{id}         timestamps, root_cause, actions, close: true (needs contained_at + root_cause)
GET    /privacy/ropa                  generated record of processing (draft for the DPO)
```

## 3. Outbound webhooks (M2)
Events: `application.decided`, `loan.disbursed`, `payment.received`, `loan.arrears_changed`, `loan.closed`.
Headers: `X-LendGrid-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + body)>`. Retry with exponential backoff for 24h. Consumers must dedupe on `event.id`.

## 4. Example: create and submit an application

```http
POST /v1/applications
Idempotency-Key: 0192a7e4-...-app
Content-Type: application/json

{
  "borrower_id": "0192a7e1-....",
  "product_id": "0192a000-....",
  "requested": { "amount": "300.00", "currency": "USD" },
  "requested_term": 4,
  "purpose": "stock_purchase",
  "form_version": "trader_v1",
  "data": {
    "business": { "daily_sales": "45.00", "stock_value": "250.00", "trading_days_per_month": 26 },
    "officer_assessment": { "q1": 4, "q2": 3, "q3": 5, "q4": 4, "q5": 3 }
  }
}
```
```http
201 Created
{ "id": "0192a7e5-....", "state": "DRAFT", "etag": "W/\"1\"" }
```
```http
POST /v1/applications/0192a7e5-..../submit
202 Accepted
{ "id": "0192a7e5-....", "state": "SUBMITTED" }
```
Scoring result (via `GET /applications/{id}/score-runs`):
```json
{
  "data": [{
    "id": "0192a7e9-....",
    "scorecard": { "name": "trader_expert", "version": "1.0.0", "role": "champion" },
    "score": 662, "band": "B",
    "recommendation": "approve",
    "recommended_limit": { "amount": "280.00", "currency": "USD" },
    "affordability": {
      "net_monthly_income": { "amount": "310.00", "currency": "USD" },
      "max_installment": { "amount": "155.00", "currency": "USD" },
      "dsr_cap": 0.5
    },
    "reason_codes": ["SHORT_BUSINESS_TENURE", "LOW_MIN_BALANCE"],
    "policy_results": [{ "rule": "MAX_DPD_CURRENT", "passed": true }]
  }]
}
```

## 5. Error codes (non-exhaustive)
`TENANT_SUSPENDED`, `PERMISSION_DENIED`, `APPROVAL_LIMIT_EXCEEDED`, `MAKER_CHECKER_VIOLATION`, `CONSENT_MISSING`, `INVALID_STATE_TRANSITION`, `CURRENCY_MISMATCH`, `IDEMPOTENCY_CONFLICT`, `DUPLICATE_BORROWER`, `PRODUCT_NOT_ACTIVE`, `AMOUNT_OUT_OF_RANGE`, `DSR_CAP_EXCEEDED`, `PROVIDER_UNAVAILABLE`, `PAYMENT_ALREADY_ALLOCATED`, `LOAN_REPAID` (migration row repaid in full), `IMPORT_CONFLICT` (two imports raced), `FRAUD_CONFIRMED` (approval refused after a reviewer confirmed fraud), `ERASURE_NOT_AVAILABLE` (erasure requests cannot be completed until erasure is built).
