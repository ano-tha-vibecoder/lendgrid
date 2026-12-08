# Branch manager guide

You verify and decide applications within your approval limit, request payouts, take cash and bank payments,
supervise collections and manage your officers' devices. Read the loan officer guide first.

## Verifying and deciding
1. **Applications** shows the queue with SLA timers. Open one you did not capture (you cannot verify your own).
2. **Start verification**, mark each required document verified or rejected, then **Complete and score**. The score,
   the policy checks and the affordable limit appear with their reasons.
3. Decide: approve (up to your approval limit and the affordable cap), decline with a reason from the list, or refer.
   Approving above the cap or against a decline needs a second person's sign-off; the system routes it.

## Fraud flags
Applications can be flagged at submit (shared phone, a second open application, a location cluster, earlier confirmed fraud). Open the **Fraud review** tab under Applications. Check each flag: call the borrower, look at the linked borrowers and applications. Then **Clear flags** or **Confirm fraud**, with a note saying what you checked. You cannot review an application you captured. Confirmed fraud cannot be approved, so decline it with "suspected fraud". See `docs/09-FRAUD-CHECKS.md`.

## Payouts
On an accepted offer: **Request payout** (cash, bank or EcoCash). A different person approves it. Cash payouts are
confirmed with the receipt reference; wallet payouts confirm themselves. If a wallet payout shows *unknown*, press
**Check with provider**. Never request it again.

## Payments
- **Payments → Capture**: cash or bank money for a named loan. The receipt SMS goes to the borrower.
- Bank statement CSV: **Payments → Import a bank statement**, check the file first, then post. Money with no loan
  number goes to suspense; match it from the suspense list when you find the loan.
- Reversing a payment needs a reason, and Finance approves it.

## Collections and staff
- **Collections**: cases by bucket, officer and promise status.
- **Reports**: your branch's portfolio, PAR and officer performance (from the morning snapshot).
- **Devices**: revoke a lost phone (it is wiped the next time it connects).

## Practice tasks (staging)
1. Verify, score and approve an application an officer captured; try one above your limit and see the referral.
2. Request a cash payout, have a colleague approve it, and confirm it.
3. Import a sample bank CSV and match its suspense line to the right loan.
4. Revoke a test device and watch the field app wipe on reconnect.
