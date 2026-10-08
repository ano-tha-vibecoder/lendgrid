# Screenshots

Captured on 8 Oct 2026 from a local build (PGlite seed data plus some Sprint 9 activity entered through the API),
signed in as `manager@harare.demo`. Back office at 1440 px wide; the borrower pay page at phone width (390 px).

| File | Screen |
|---|---|
| `s9-loan-repayments.png` | Loan page: balances, payment capture, pay link, payment history with a pending reversal, schedule with paid amounts |
| `s9-payments.png` | Payments: every receipt with its allocation, reversal requests |
| `s9-suspense.png` | Payments → In suspense: money that named no loan, with the match form |
| `s9-reconciliation.png` | Reconciliation: suspense, overpayments, per-channel receipts vs ledger clearing, open payouts and checkouts, gateways |
| `s9-pay-page.png` | Borrower pay page from the SMS link (public): amount due, EcoCash or card |
| `s9-pay-page-paid.png` | The same page after paying through the Paynow sandbox, with the receipt number |
| `dashboard.png`, `borrowers.png`, `applications.png`, `loans.png`, `products.png` | The main screens from earlier sprints, current state |

To refresh them: run the API on a fresh PGlite database and `next dev`, add activity through the API, then capture
with a headless browser. The pay page needs a live pay link (`POST /v1/payment-links`).
