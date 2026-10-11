# Finance guide

You approve payouts and payment reversals, reconcile the day's money, read the ledger and run exports. Two-factor
authentication is required.

## Every day
1. **Reconciliation** for yesterday, per currency: money received per channel against the collection clearing
   balances, payouts against the disbursement clearing balances. Agree each with the bank, EcoCash/Paynow and the cash
   book. A difference you cannot explain is an incident.
2. **Payments → Suspense**: unmatched receipts. Match what you can and chase the rest with the branch.
3. **Payouts waiting for approval** (on Loans): approve only what you did not request.
   **EcoCash payouts** (Payouts page, when the lender pays wallets through EcoPay): approved wallet payouts wait there.
   - **Create batch** (per currency), then **Download file**. The file has full wallet numbers: don't put it on a
     shared drive, and delete it once uploaded. Every download is recorded.
   - Upload it in the EcoPay portal and approve the payment there.
   - When EcoPay has processed it, export its results report and **Import** it on the batch: **Check file** first,
     read every refused row, then **Apply**. Paid loans become active (ledger entry posted); failed ones can be paid
     out again, to a corrected wallet if needed. Rows still pending stay waiting: import a later results file.
   - Never pay a waiting or refused payout again by hand. If EcoPay says paid but LendGrid refuses the row, escalate.
4. **Payment reversals** waiting: approve only with a reason you can evidence. The system reverses every entry of the
   payment and reopens a repaid loan if needed.

## The ledger
- **Ledger → Trial balance** must always balance. Journal entries are never edited, only reversed.
- Income is recognised by the morning job: instalment interest and fees on their due dates, penalties on penalty
  dates. Payments only clear receivables.
- Migrated loans start with one *opening balance* entry each, against *Opening balances migrated* (equity).

## Reports and exports
**Reports** shows portfolio and PAR per currency (PAR = principal owed on loans more than n days late ÷ live
principal) and officer performance. Exports: loan tape (with each migrated loan's old number), arrears list, PAR
reconciliation and the draft RBZ extract. Exports are logged and never contain national IDs or phone numbers.

## Go-live: the loan-book migration
You sign off the control totals before the admin imports (docs/runbooks/go-live.md §3–4): loans, principal lent,
repaid to date, principal outstanding, and interest and fees due, per currency, against the old system's trial balance
at the cutover date. After the import, check the trial balance and spot-check ten loans.

## Practice tasks (staging)
1. Reconcile yesterday's USD position and explain any differences.
2. Approve a payout requested by a branch manager; then try to approve one you requested.
3. Approve a reversal and find the reversing entries in the ledger.
4. Run the PAR reconciliation export and agree its total with the dashboard.
