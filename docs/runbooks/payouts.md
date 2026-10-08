# Payouts (disbursements)

How money leaves for a borrower, and what to do when a payout is stuck. Code: `apps/api/src/modules/loans`,
`apps/api/src/common/payout-provider.ts`.

## Flow
1. **Offer** (`POST /applications/:id/offer`, `loan.offer`): key facts + a 6-digit code go to the borrower's verified
   mobile by SMS. The officer enters the code the borrower reads out (`/loans/:id/offer/accept`); the contract PDF is
   generated and stored with the loan.
2. **Request** (`POST /loans/:id/disbursements`, `loan.disburse.create`, `Idempotency-Key` required): channel `cash`,
   `bank` or `ecocash`. The amount is the offer's net amount (principal less fees deducted at disbursement).
3. **Approve** (`POST /disbursements/:id/approve`, `loan.disburse.approve`): someone other than the requester
   (service check and DB CHECK). EcoCash payouts are sent on approval; cash and bank wait for step 4.
4. **Cash/bank paid** (`POST /disbursements/:id/confirm` with the receipt or bank reference).
5. On confirmation, in one transaction: the DISBURSEMENT journal entry
   (Dr `LOAN_PRINCIPAL_RECEIVABLE` principal; Cr `DISBURSEMENT_CLEARING:<CHANNEL>` net; Cr `FEE_INCOME` deducted fees),
   the schedule fixed from today's business date, and the loan set ACTIVE.

## Stuck payouts
- **`unknown`** (timeout or provider error) or **`sent`** (provider still processing): money may have moved. Never
  re-send and never cancel. Use **Check with provider** (`POST /disbursements/:id/check`), which looks the payout up
  by our disbursement id. Repeat until it is `confirmed` or `failed`.
- **`failed`**: nothing was paid. The loan stays "to pay out"; request a new disbursement (another channel if needed).
- A cash/bank disbursement that was approved but not paid can be cancelled; one that was paid must be confirmed.
- If the provider confirms but our confirmation fails (e.g. the loan terms changed), the API answers 409 and the
  disbursement stays `sent`: escalate to engineering; the journal entry is posted idempotently once fixed
  (`disbursement:<id>` key).

## EcoCash B2C (wallet payouts)
- Not connected yet. Development and demos use `PAYOUT_PROVIDER=simulator` (default outside production): wallet
  numbers ending `0001` fail, `0002` time out (unknown, then confirmed on lookup), `0003` stay pending until looked up;
  any other number confirms. Production refuses the simulator; with `PAYOUT_PROVIDER=none` only cash and bank work.
- EcoCash's self-service developer portal (developers.ecocash.co.zw) covers customer-to-business payments (C2B), which
  repayments need (S9). Business-to-customer payouts usually need a merchant/corporate agreement with EcoCash:
  registered business documents, KYC on the directors, a float account. Start that paperwork early; it is the usual
  cause of delay (docs/04-PLAN.md).
- When credentials arrive: implement `PayoutProvider` for EcoCash (`send` with our disbursement id as the reference,
  `lookup` by reference), store credentials encrypted (payment_channels, S9), and test failure, timeout and lookup in
  their sandbox before enabling it in production.

## Reconciliation
Each channel's `DISBURSEMENT_CLEARING:*` account should be cleared against the float statement (bank, EcoCash) daily.
The Reconciliation page (S9) shows each clearing balance and every payout still `sent`/`unknown`; see
`docs/runbooks/repayments.md`. An automatic daily statement-matching job waits for the BullMQ worker.
