# Repayments and reconciliation

How money comes back from borrowers, how it is allocated, and what to do when it cannot be placed. Code:
`apps/api/src/modules/payments`, `apps/api/src/common/payment-gateway.ts`, allocation in `packages/loan-engine`.

## Ways in
1. **Pay link** (`POST /payment-links`, `payment.link`): an SMS with `https://<app>/p/<org>/<token>` (valid 7 days; only
   an HMAC of the token is stored). The borrower pays by EcoCash (Paynow mobile checkout: a USSD prompt on their phone)
   or card/other wallet (Paynow web checkout). The checkout id is our Paynow merchant reference.
2. **Manual** (`POST /payments`, `payment.write`, `Idempotency-Key` required): cash, or a bank transfer with its bank
   reference. Refused (not parked) when the loan cannot take it.
3. **CSV import** (`POST /payments/import`, `payment.write`): a bank export with `date, amount, reference, transaction_id`.
   Check the file first (`dry_run`), then post. Rows whose reference contains exactly one live loan number are
   allocated; others go to suspense; a transaction id already recorded is skipped. One transaction per file.

Every payment is unique on `(provider, provider_ref)`, so a duplicate webhook, a re-imported file or a re-entered bank
reference never posts twice.

## Allocation and postings
- loan-engine `allocatePayment`: the product's allocation order (default penalties → fees → interest → principal),
  oldest instalment first; money beyond what is due prepays future instalments; anything beyond the whole schedule is
  an **overpayment** held on `LOAN_OVERPAYMENT`. A loan with nothing left to pay becomes `CLOSED` (`repaid`).
- REPAYMENT entry, same transaction: Dr `COLLECTION_CLEARING:<CASH|BANK|PAYNOW>`; Cr `LOAN_PRINCIPAL_RECEIVABLE`;
  Cr `INTEREST_`/`FEE_`/`PENALTY_RECEIVABLE`. Income is recognised once, in full, when an instalment falls due (daily
  job, INTEREST_DUE); interest paid before then shows as a credit on the receivable until that day.
  Idempotency key `payment:<provider>:<provider_ref>`.
- Unmatched: Dr clearing / Cr `SUSPENSE`. Matching later (`POST /payments/:id/allocate`) posts Dr `SUSPENSE` / Cr the
  loan's components (`payment-allocate:<id>`), allocated as of the day the money arrived.
- Receipt SMS to the borrower's verified number after commit (`RCT-<year>-<n>`). A failed SMS never undoes a payment.

## Paynow
- One integration (ID + key) per currency, stored encrypted in `payment_channels`; add it on the Reconciliation page
  (Admin, `payment_channel.manage`). Register the **result URL** shown there with Paynow:
  `<PUBLIC_API_URL>/v1/webhooks/paynow/<org>/<channel id>`. `PUBLIC_API_URL` must be https in production.
- A notification is accepted only with a valid hash; we then **poll the poll URL we stored when the checkout started**
  (never one from the notification) and only `Paid`, `Awaiting Delivery` or `Delivered` count as money.
- Repeats of the same notification are stored once (`webhook_events`) and find the same payment.
- `unknown` checkout (Paynow did not answer when we started it): never re-send. The pay page tells the borrower not to
  pay again; the checkout resolves when Paynow notifies us or the page polls.
- **Simulator** (`mode = simulator`, seeded for the demo tenants, refused in production): Paynow's test numbers —
  …1111 pays, …2222 pays after 3 s, …3333 cancelled, …4444 insufficient balance; web checkouts pay at once.
  Notifications are hashed with `simulatorKey(channelId)` (see `payment-gateway.ts`) so the result URL can be tested.
- Paynow's test mode needs a real integration ID/key and the merchant's own email as `auth_email`.

## Reversals (maker ≠ checker)
`POST /payments/:id/reverse {reason}` (`payment.write`), then `/reverse/approve` by someone else with
`payment.reverse.approve` (Finance, Admin). Every journal entry of the payment is reversed, its allocation is taken off
the schedule, and a loan it had closed becomes `ACTIVE` again. `/reverse/reject` withdraws the request. A reversed
payment never changes again (DB guard).

## Daily reconciliation (Reconciliation page, `GET /reconciliation?date=&currency=`)
1. For each channel, compare **received that day** with the provider statement (bank, Paynow settlement report).
2. **Collection clearing** should equal money received but not yet swept to the operating account. When the sweep
   lands, post the transfer (ledger adjustment, finance) so clearing returns to the float in transit.
3. **Suspense**: open each unmatched payment on Payments → In suspense, find the loan (payer reference, phone, amount)
   and match it. If the money is not ours, request a reversal and refund outside the system.
4. **Payouts waiting** (`sent`/`unknown`): look up, never re-send (see payouts.md).
5. **Checkouts open > 30 min** and **notifications not processed**: usually Paynow outages. They settle when the
   borrower's page or a later notification polls; if Paynow shows the money as paid and we do not, escalate.

Not built yet: automatic daily statement matching job (needs the BullMQ worker), EcoCash direct C2B (`ecocash`
provider; payments go through Paynow for now), refunds of overpayments.
