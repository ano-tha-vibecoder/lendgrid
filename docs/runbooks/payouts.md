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

## EcoCash wallet payouts

EcoCash publishes no business-to-customer payout API: its developer portal (developers.ecocash.co.zw) covers only
customer-to-business payments (charge, refund, status), which repayments use. Wallet payouts go through **EcoPay**,
EcoCash's bulk-payments portal (upload a file, approve, track), under a business agreement (registered company
documents, director KYC, a funded float). Start that paperwork early.

### Modes (`PAYOUT_PROVIDER`)
- `none` (production default): cash and bank only; an EcoCash request can be made but goes `unknown` ("not configured").
- `ecopay_batch`: EcoCash payouts by EcoPay file (below). Allowed in production.
- `simulator` (development default, refused in production): wallet numbers ending `0001` fail, `0002` time out
  (unknown, then confirmed on lookup), `0003` stay pending until looked up; any other number confirms.

### EcoPay batch flow (Payouts page, `loan.disburse.approve`)
1. **Approve** as usual (checker ≠ maker). In batch mode an approved wallet payout stays `approved` and waits; it
   can still be cancelled until it is in a batch.
2. **Create batch** for a currency (`POST /payout-batches`): every approved, unbatched EcoCash payout in that
   currency joins the batch and is marked `sent` in the same transaction. From then on money may move: the payout
   can't be cancelled, batched again or sent again (DB guard: a payout never leaves its batch).
3. **Download file** (`POST /payout-batches/:id/file`): CSV `Reference,Mobile Number,Amount,Currency,Narration`;
   reference = loan number, wallet as `2637…`. Full wallet numbers: every download is logged as PII access.
   If EcoPay's upload template differs, adjust the file in `PayoutBatchesService.file` (one place) and its test.
4. Upload it in EcoPay and approve the payment there (EcoPay has its own approvals).
5. **Import results** (`POST /payout-batches/:id/results`, dry run by default): EcoPay's results report, matched by
   reference. Columns are found by name: a reference column and a status column are required; transaction id,
   amount and reason are used when present.
   - success (Successful, Completed, Paid…) → confirmed: DISBURSEMENT entry, schedule and loan ACTIVE, in one
     transaction keyed `disbursement:<id>`; the EcoPay transaction id is the provider reference.
   - failure (Failed, Rejected, Invalid…) → failed with EcoPay's reason; the loan can be paid out again.
   - anything else (Pending, blank) → stays `sent`; import a later results file.
   - refused rows: not in this batch, amount differs, the same payout twice, or contradicting an earlier result.
     Nothing is applied for them.
   The batch closes when none of its payouts is still `sent`. Importing the same file twice is harmless.

### Stuck batch payouts
- A batched payout is resolved only by EcoPay's results: **Check with provider** refuses it.
- EcoPay says paid but the import refuses the row (e.g. loan terms changed): do not pay again; escalate to
  engineering. The money left, so the DISBURSEMENT entry must be posted once the cause is fixed.
- A batch file that was never uploaded to EcoPay: its payouts stay `sent` until a results file says otherwise. Do
  not create a second payment for them. A results file marking them failed (or support) is the only way out.

### When EcoCash offers a B2C API
Implement `PayoutProvider` with `mode: 'instant'` (`send` with our disbursement id as the reference, `lookup` by
reference), store the credentials encrypted, and test failure, timeout and lookup in their sandbox before switching
`PAYOUT_PROVIDER`. Batches already sent keep being resolved by results import.

## Reconciliation
Each channel's `DISBURSEMENT_CLEARING:*` account should be cleared against the float statement (bank, EcoCash) daily.
The Reconciliation page (S9) shows each clearing balance and every payout still `sent`/`unknown`; see
`docs/runbooks/repayments.md`. An automatic daily statement-matching job waits for the BullMQ worker.
