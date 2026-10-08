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

Not built yet: daily accrual (IFRS 9 style; MVP recognises interest when due), write-off, restructuring, a real SMS
provider, SMS delivery reports.
