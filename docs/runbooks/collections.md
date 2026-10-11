# Collections, the daily job and reminders

What runs every morning, how arrears and reminders work, and what to do when something looks wrong. Code:
`apps/api/src/modules/collections`, `LoansService.runDaily` (loans module), `packages/loan-engine/src/arrears.ts`,
`apps/api/src/worker.ts`.

## The daily job
Runs at 05:00 Africa/Harare in the worker (`node dist/worker.js`, BullMQ on Redis), or on demand with
`POST /v1/collections/run` (`collection.run`, Admin). For each tenant and each business date since the last completed
run (at most 62 days back), in order, and for each ACTIVE or IN_ARREARS loan in its own transaction:

1. **Income when due:** the full scheduled interest and fees of every instalment falling due, once
   (INTEREST_DUE: Dr INTEREST_/FEE_RECEIVABLE, Cr INTEREST_/FEE_INCOME, effective on the due date, keyed
   `interest-due:<instalment>`). Repayments only ever credit receivables, so early payments show as a credit until then.
2. **Overdue:** instalments not paid by their due date are `overdue` from the next day.
3. **Penalty:** the product's rule (loan-engine `penaltyDue`): first charge the day after the grace period, then every
   day/week/calendar month; percent of the overdue principal, interest and fees (never of penalties), rounded half up;
   never past the in-duplum-style cap. PENALTY_CHARGE keyed `penalty:<loan>:<date>`, added to the oldest overdue
   instalment.
4. **Aging:** loan-engine `ageArrears`: days past due from the oldest unpaid instalment (due today is not late),
   buckets 1–7, 8–30, 31–60, 61–90, 90+; ACTIVE ⇄ IN_ARREARS. A payment re-ages its loan at once.
5. **Case:** opened when a loan goes into arrears (assigned to the loan's officer), escalated to a field visit after 7
   days, resolved (`cured`) when current again, or `closed`/`written_off` when the loan ends. Priority = overdue amount ×
   weight by bucket (early arrears weigh more), +20% after a broken promise.
6. **Promises:** an open promise whose date has passed is `kept`, `partially_kept` or `broken` by what was paid from the
   day it was made to the promised date.
7. **Reminders:** T−3, due day, T+1 and T+7 (tenant setting), each with a fresh pay link, in the borrower's language.
   No overdue reminders while a promise is open, and none at all once a case is referred to legal. The due-date
   wordings quote that instalment; the week-late wording quotes the total overdue.

`daily_runs` keeps one row per date. `done` dates are skipped; `failed` (some loans errored) are retried on the next
run; every step is keyed, so rerunning a date changes nothing. Watch the run history on Collections → Reminders and
contact rules.

## Sending SMS (dispatcher, every 5 minutes)
A queued message goes out only if, at that moment: it is within the tenant's contact hours (default 08:00–18:00), the
borrower has had fewer than the daily (1) and 7-day (3) caps, the borrower still has an active `data_processing` consent,
the number is verified, and (for reminders) that instalment is still unpaid. Otherwise it is kept as `suppressed` with
the reason (`frequency_cap`, `consent_revoked`, `no_verified_phone`, `paid`, `outside_hours` when its day passed,
`reminders_off`). Receipts and OTPs are transactional and go out directly, outside these caps.

`POST /v1/collections/dispatch` runs it on demand. In development (`SMS_PROVIDER=console`) messages are only logged.

A failed send is retried on the next rounds (up to 5 attempts) **only** when the provider certainly did not take it
(could not connect, rate limited, out of credit). A send that may have reached the provider (timeout, connection reset,
provider 5xx) is marked `failed` at once and never retried, so a borrower is not texted twice. A message the provider
refused (bad number, sender name not approved, bad key) fails at once too. The reason is on the message.

After each dispatch the worker asks the provider what became of messages sent in the last 48 hours that are not yet
delivered or failed; the loan page shows "delivered" or "not delivered" next to each sent reminder.

## SMS provider (eSMS Africa or Africala)

Pick one provider. Messages go through eSMS Africa when `SMS_PROVIDER=esms`, or Africala when `SMS_PROVIDER=africala`
(below). Until then production runs with `none`: phone verification,
offers (their acceptance code), pay links by SMS, receipts and reminders are all unavailable.

1. **Account and sender name.** Open the eSMS Africa account, top it up, and apply for a sender name (up to 11
   characters, e.g. the lender's short name) for Zimbabwe. Approval takes time: start early. Until approved, leave
   `ESMS_SENDER_ID` unset and messages use the route's default sender.
2. **Key.** In the eSMS dashboard, Developers → API Keys, create a **live** key (`esms_live_…`). It is a secret:
   put it only in `.env.production` on the server (`chmod 600`) and in the secrets manager. Never in the repo, a
   ticket or a chat. Production refuses a test key (`esms_test_…`), which delivers nothing.
3. **Configure** in `.env.production`: `SMS_PROVIDER=esms`, `ESMS_API_KEY=esms_live_…`, `ESMS_SENDER_ID=…` (when
   approved). Restart the API and the worker: `docker compose up -d api worker`.
4. **Check** on `/collections/settings` → *Text messages (SMS)*: provider eSMS Africa, the balance, then **Send test**
   to a staff phone. Then verify a staff member's phone on a test borrower (the code must arrive).
5. **Watch** the balance: when it runs out, sends fail as "out of credit" and are retried for a few rounds, then fail.
   Top up before that; the panel's *Last 48 hours* shows anything not delivered.

**Rotating the key:** create the new key, update `.env.production`, restart `api worker`, send a test, then delete the
old key in the eSMS dashboard. If a key may have leaked, delete it in the dashboard first (sending stops until the new
one is in), then rotate.

**Local testing:** `SMS_PROVIDER=esms` with an `esms_test_…` key in your own `.env` exercises the real API without
delivering or billing. The automated tests use a fake eSMS server (`apps/api/test/sms-esms.e2e.spec.ts`) and never
call eSMS.

### Africala instead of eSMS

Africala (africala.net, Zimbabwe; pay-as-you-go, EcoCash and OneMoney accepted) runs SMSALA's API. Differences:

- **A sender name is required** (`AFRICALA_SENDER_ID`): Africala has no default sender. Ask them which sender you can
  use while your own name is being approved.
- **The token** comes from the Africala dashboard (API section). It has no recognisable prefix; it is sent in the
  request body, never in a URL, and logs mask any `apiToken` value. Same rules: `.env.production` and the secrets
  manager only. There is no test mode, so every test text is billed.
- **No balance figure**: Africala's API does not report one, so the panel says to check their dashboard. Watch the
  credit there; out-of-credit sends are retried for a few rounds, like eSMS.
- **Configure** `SMS_PROVIDER=africala`, `AFRICALA_API_TOKEN=…`, `AFRICALA_SENDER_ID=…`, restart `api worker`, then
  **Send test** as in step 4.
- The API shape comes from Africala's published document (`africala.net/api1.pdf`); confirm with the first test text.
  Delivery reports are polled (`/Dlr/GetDetails`) like eSMS. The automated tests use a fake server
  (`apps/api/test/sms-africala.e2e.spec.ts`).

## Wording
Platform defaults in `packages/schemas/src/collections.ts` (`DEFAULT_TEMPLATES`, English, Shona, Ndebele). **The
Shona and Ndebele texts are drafts pending review by native speakers**; bump `TEMPLATES_VERSION` when wording changes.
Tenants can save their own wording per language (Admin, `collection.manage`); only `{{first_name}} {{amount}}
{{due_on}} {{loan_number}} {{pay_link}} {{lender}}` are allowed. Conduct: no threats, nothing about third parties, only
what is due.

## Field app
The worklist comes down with every sync (`changes.worklist`, the officer's open cases). Visits (with GPS) and calls
(`collection_action.create`) and promises (`ptp.create`) are captured offline with a client id and applied once.
Payments are never taken on the phone.

## When something looks wrong
- **A loan's days late look wrong:** check `aged_on` on the loan (the date it was last aged) and the daily run history.
  A missed run is caught up on the next morning; run it now with `POST /collections/run`.
- **Too many/too few reminders:** check the tenant's contact rules and the loan's notifications (loan page →
  Automated reminders) for suppression reasons.
- **A run is `failed`:** the API log names the loan (no PII). Fix the cause; the next run retries that date.
- **Worker down:** nothing is lost. The next run catches up up to 62 days; reminders for missed days expire rather than
  going out late.

Not built yet: daily accrual (IFRS 9 style; MVP recognises interest when due), write-off, restructuring. SMS delivery is checked by polling (eSMS webhooks are not wired up).
