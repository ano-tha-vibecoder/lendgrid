# Reporting, PAR and exports

Where the dashboard numbers come from, how finance reconciles PAR, and what each export contains. Code:
`apps/api/src/modules/reports`, `LoansService.portfolioRows` (loans module).

## Snapshots
The daily job (docs/runbooks/collections.md) ends by writing that business date's `portfolio_snapshots`: one row per
branch × product × officer × currency with the live book (ACTIVE and IN_ARREARS loans) and the day's flows. Dashboards
and reports read snapshots only, never the journal. `POST /v1/reports/snapshots {as_of}` (`collection.run`) rebuilds
a date; it reflects loans as they are at the time it runs, so rebuild only the latest date.

Timing: the run for date D measures the book at the start of D, but D's flows (payments, payouts, loans closed) are
only complete when D ends, so the run for D+1 first rewrites D's flow columns from the finished day, keeping D's book.
Until then, the latest day's flows are provisional (the dashboard says so).

| Figure | Source |
|---|---|
| Principal outstanding | Ledger `LOAN_PRINCIPAL_RECEIVABLE` per loan, entries effective on or before the date |
| Days past due, bucket | The loan as aged by the daily job (oldest unpaid instalment; due today is not late) |
| Arrears | Everything due and unpaid on instalments before the date, penalties included |
| Disbursed | Loans whose disbursement business date is the date (full principal) |
| Due | Instalments falling due on the date (all components) |
| Collected | Repayments received on the date, allocated and not reversed (suspense excluded) |
| Women | Live loans of borrowers recorded as female: monitoring only, never a scoring input |

## PAR definition (printed on every report)
PAR n = principal still owed (ledger) on live loans **more than n days** past due ÷ principal still owed on all live
loans. PAR1 = 1+ days late, PAR30 = 31+, PAR90 = 91+. Ratios are basis points rounded half up.

Partners often differ on: "PAR30" meaning ≥ 30 rather than > 30 days; including interest or penalties in the
numerator; counting written-off or restructured loans; and whether an instalment due today is late. Agree the
definition first; if a partner's differs, note it on the reconciliation, do not change ours per tenant without a
product decision.

## Reconciling PAR with a partner (target: within 0.5%)
1. Make sure the daily job has run for the date (Collections → Reminders and contact rules → Daily job).
2. Reports → Exports → **PAR reconciliation** (as of the latest run). The file lists every live loan with its days
   late and principal owed, then totals and each figure's difference from the dashboard (always `0.00`: both come
   from the same rows).
3. Check the book against the ledger: the total equals the trial balance `LOAN_PRINCIPAL_RECEIVABLE` balance for
   that date and currency (Ledger page).
4. Match the partner's loan list on loan number (migrated loans keep their old numbers). Differences are almost
   always: payments recorded on one side only, a different PAR definition (above), or loans the partner has written
   off that are still live here.
5. Record the result and the partner's figure; anything over 0.5% goes to the product owner.

## Exports (`report.export`: Branch Manager, Finance, Auditor, Admin)
CSV (UTF-8 with BOM for Excel, CRLF). Cells that could be read as spreadsheet formulas are prefixed with `'`.
Loan-level files include borrower names, so each creation and each download is audited (PII access logged). No
national IDs or phone numbers are exported.

- **Loan tape:** every loan paid out, terms, state, balances by component, arrears, next due.
- **Arrears list:** loans 1+ days late, most days first, with the last payment date.
- **PAR reconciliation:** see above.
- **RBZ return extract (DRAFT):** aggregates by segment, gender, loan size and bucket. The layout is a placeholder
  until design partners share the RBZ monthly/quarterly return templates (docs/02-PRODUCT.md open question 4);
  validate with each partner's compliance officer before submission.

Not built yet: vintages/cohort curves, scheduled e-mail reports, ZiG/USD consolidation (reports are per currency;
never add currencies), restructured/written-off flags (S12).
