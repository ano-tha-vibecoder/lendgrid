# Screenshots

Captured on 8 Oct 2026 from a local build, signed in as `manager@harare.demo`; back office at 1440 px, phone views at
390 px. Sprint 9 shots: PGlite seed data plus some activity entered through the API. Sprint 10 shots: seven demo loans
paid ahead by different amounts, then the daily job walked 100 days forward with daily dispatch, so their dates run to
January 2027. Sprint 11 shots: 14 loans over 100 days generated through the API on a simulated clock (staggered
disbursements, borrowers who pay on time, late, slip or stop), so the history ends today.

| File | Screen |
|---|---|
| `s9-loan-repayments.png` | Loan page: balances, payment capture, pay link, payment history with a pending reversal, schedule with paid amounts |
| `s9-payments.png` | Payments: every receipt with its allocation, reversal requests |
| `s9-suspense.png` | Payments → In suspense: money that named no loan, with the match form |
| `s9-reconciliation.png` | Reconciliation: suspense, overpayments, per-channel receipts vs ledger clearing, open payouts and checkouts, gateways |
| `s9-pay-page.png` | Borrower pay page from the SMS link (public): amount due, EcoCash or card |
| `s9-pay-page-paid.png` | The same page after paying through the Paynow sandbox, with the receipt number |
| `s10-worklist.png` | Collections worklist: seven cases across every arrears bucket, priority order, promises, last contact |
| `s10-worklist-31-60.png` | The same, filtered to 31–60 days late |
| `s10-case-legal.png` | A case 94 days late, referred to legal: broken promise, refused visit with GPS, Shona reminders (none after the referral) |
| `s10-case-promise-kept.png` | A 61–90 case with a kept promise and Ndebele reminders, some held back by the contact limit |
| `s10-loan-arrears.png` | Loan page in arrears: schedule with paid instalments and a penalty, balances, reminder history |
| `s10-settings.png` | Contact rules, SMS wording in English/Shona/Ndebele (one tenant override), daily job history |
| `s10-worklist-mobile.png`, `s10-case-mobile.png` | Worklist and a case with an open promise at phone width |
| `s11-dashboard.png` | Dashboard portfolio block: book, PAR30/PAR1, month's collection rate and disbursements, 100-day PAR trend, weekly collected vs due |
| `s11-par-hover.png`, `s11-par-table.png` | The PAR chart's crosshair tooltip, and its table view |
| `s11-reports.png` | Reports: portfolio by branch, officer performance, exports with control totals |
| `s11-portfolio-by-officer.png` | Portfolio grouped by officer |
| `s11-dashboard-mobile.png` | The dashboard at phone width |
| `s12-migration-check.png` | Migrate a loan book: dry run of a synthetic 13-loan book (USD and ZiG): control totals per currency, each loan's computed vs stated balance, one mismatch, three rejections |
| `s12-migration-problems.png` | The same review filtered to the rows that need attention |
| `s12-migration-imported.png` | After importing: new loan numbers next to the old ones, and the import in the history |
| `s12-loans-migrated.png` | Loans list with each migrated loan's old number; the "Migrate a loan book" link for admins |
| `s12-migrated-loan.png` | A migrated loan in arrears (28 days late at the cutover): rebuilt schedule with the repaid instalment |
| `s12-migration-mobile.png` | The migration page at phone width |
| `dashboard.png`, `borrowers.png`, `applications.png`, `loans.png`, `products.png` | The main screens from earlier sprints, current state |

To refresh them: run the API on a fresh PGlite database and `next dev`, add activity through the API, then capture
with a headless browser. The pay page needs a live pay link (`POST /v1/payment-links`).
