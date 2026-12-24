# 09 Fraud checks (Phase 1: rules)

*Status: built (S16), rules version `fraud-1.1` (adds the two document rules, see docs/11). Thresholds are starting guesses, not calibrated values.*

## 1. Why rules, not a model
LendGrid has no record of confirmed fraud yet. A model trained without confirmed cases would only be guessing. Phase 1 uses fixed rules that **flag** an application for a person to look at. They never decline anything on their own. Each review (cleared or confirmed) becomes the labelled data a Phase 2 model would need. As a rough estimate, not a measured figure, that means several hundred confirmed outcomes per lender before a model is likely to beat these rules.

## 2. What is checked
All facts come from **this tenant's own data**. Nothing is shared between lenders (see §6). Facts are counts and record ids, never PII. Phone matches use the existing blind index, so no number is decrypted to compare.

| Code | Fires when | Severity | Typical innocent explanation |
|---|---|---|---|
| `PRIOR_CONFIRMED_FRAUD` | an earlier application from this borrower, or from anyone sharing their phone, was confirmed as fraud | high | a family phone; the earlier fraud was someone else using it |
| `OPEN_APPLICATION` | the borrower has another application that is submitted and not yet final | medium | the officer re-captured after a mistake (withdraw the old one) |
| `SHARED_PHONE` | another borrower has the same phone number | medium | spouses or siblings sharing a phone |
| `POSSIBLE_DUPLICATE` | at capture, the phone or name + date of birth matched another borrower | medium | common names |
| `PHONE_VELOCITY` | 3 or more applications in 30 days from borrowers using this phone | medium | a group loan captured on one day |
| `LOCATION_CLUSTER` | 5 or more other borrowers captured within about 30 m in 30 days | medium | a market or vending site. **Expect false alarms here.** The rule targets ghost borrowers created in one place (e.g. the branch office) |
| `DOCUMENT_ID_OTHER_BORROWER` | the ID number read from the uploaded ID is already registered to another borrower (blind index match) | high | the reader misread a digit; compare the ID card with both records |
| `DOCUMENT_MISMATCH` | a document reading did not match the application: name, ID number, date of birth, employer or income (docs/11 §3) | medium | a misread photo, a married name, a payslip that prints only initials, or a new job |

The same national ID on two borrowers cannot be captured: the ID number is unique per lender at capture (blind index). `DOCUMENT_ID_OTHER_BORROWER` covers the case capture cannot see, an applicant who uploads someone else's ID.

Rules live in `apps/api/src/modules/applications/fraud-rules.ts` (pure functions, unit- and property-tested). Changing a rule or threshold means bumping `FRAUD_RULES_VERSION`.

## 3. When checks run
- **At submit**, in the same transaction as DRAFT → SUBMITTED.
- **At verification complete**, before scoring, so anything learned during verification is included.
- **On demand**: `POST /applications/{id}/fraud-checks` (`application.verify`).

A check that fires the **same rules** as the latest one is not stored again, so an existing review stays valid. When the set of fired rules changes, a new check is stored and needs its own review.

Reading a document (docs/11 §3) also runs the check again, so a mismatch found while verifying shows up straight away. Because `fraud-1.1` is a new rules version, the first check on an application after the upgrade is stored again even when it fires the same rules; if it is flagged, it needs a fresh review.

## 4. Review
- A flagged check blocks *verification complete* until it is reviewed.
- Reviews need `fraud.review` (Branch Manager and Credit Analyst by default; Admin through `*`). The capturing officer can never review their own application. The service enforces this, and so does a database trigger.
- `cleared`: the flags have an innocent explanation, and the note says what was checked (at least 10 characters).
- `confirmed`: approval and approving sign-off are refused (`FRAUD_CONFIRMED`). The application can then only be declined (use `SUSPECTED_FRAUD`) or withdrawn. Confirmation is sticky: a later check on the same application does not undo it. Later applications from the same borrower, or from anyone sharing their phone, are flagged `PRIOR_CONFIRMED_FRAUD`.
- Queue: `GET /applications?fraud=pending` (the "Fraud review" tab in the web app).

`fraud_checks` and `fraud_reviews` are append-only (the app role has SELECT and INSERT only). Every check and review is also written to the audit log.

## 5. Relation to credit policy rules
The credit policy (`packages/scoring/src/policy.ts`) already refers applications on `PHONE_SHARED` (three or more borrowers) and `POSSIBLE_DUPLICATE`. They overlap, but they do different jobs. The fraud check asks a person to investigate *before* scoring. The policy rule makes the credit recommendation stricter. Neither replaces the other.

## 6. Not built, on purpose
- **Shared blacklist across lenders.** This is the most valuable feature and the riskiest legally. Sharing borrower data between MFIs needs a lawful basis under the Cyber and Data Protection Act. It may also overlap with RBZ credit-registry rules. **Get legal advice before building it.**
- **Name on the EcoCash wallet vs the borrower's name.** EcoCash offers no public lookup API (see S15), and the statement parser does not yet read the account holder from the header. Possible later step: extract the holder from statements, measured against real samples with `scripts/accuracy.py`.
- **National ID check letter.** The format is already validated at capture. The check-letter algorithm has not been confirmed from an official source, so it is not enforced.
- **Device signals.** In LendGrid, officers capture applications on their own devices. "Many applications from one device" is therefore normal, not suspicious. This would only become useful with borrower self-service.
- **Odd-hours capture.** Field applications reach the server when the phone syncs, not when they were captured, so server times would mislead.

## 7. Measuring the rules
`GET /applications/fraud-report?from=&to=` (`fraud.review`; business dates, default the last 90 days). The web page is **Applications → Fraud review → How each fraud rule is performing**. For each rule version and code it shows how many flagged checks fired the rule, how many were cleared and confirmed, the confirm rate (confirmed ÷ reviewed), how many are waiting, how many were never reviewed, and the median hours to review. A review counts for every rule its check fired. Below 20 reviews the page marks rates as early signals.

How to read it: a rule cleared nearly every time (e.g. `LOCATION_CLUSTER` at market sites) is costing reviewer time. Raise its threshold or drop it, and bump `FRAUD_RULES_VERSION`. A rule with a high confirm rate earns its place. Rows are split by rules version, so before/after a change can be compared.

## 8. Next steps
1. Run a pilot with design partners and watch the fraud report. Tune thresholds and bump the version.
2. Ask partners for their known historical fraud cases to backtest the rules.
3. Phase 2 (scoring): only once confirmed outcomes exist in volume.
