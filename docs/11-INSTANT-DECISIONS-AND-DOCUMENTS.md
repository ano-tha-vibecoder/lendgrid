# 11 Instant decisions and document reading

*Status: built (pre-pilot). Instant decisions `instant-1.0`, document reading `reading-1.0`, fraud rules `fraud-1.1`. The
settings below are per product and off by default. None of this is a model: scoring is the data-driven scorecard
(docs/06), and these features are fixed rules on top of it.*

## 1. Instant decisions

**What it does.** When a verifier completes verification, the application is scored as before. Then the product's
instant-decision rule runs once (`apps/api/src/modules/applications/instant-decision.ts`, pure):

| Outcome | When | Effect |
|---|---|---|
| approve | the product has `approve` set, **and** every condition below holds | approved at the requested amount and term, recorded as the verifier's decision, with the note "Instant decision (instant-1.0): …" |
| decline | the product has `decline_on_policy: true`, the final recommendation is decline, and every fired decline rule is a credit policy rule (never `SUSPECTED_FRAUD`) | declined with the rules' reason codes |
| manual | anything else | stays in review for a person, with the reasons listed |

Approve conditions: USD; final recommendation approve; score at or above `min_score`; requested amount at or below
`max_amount`; the scorecard limit equals the requested amount; no plausibility errors; fraud status `clear` (a
cleared review still goes to a person); no document reading mismatch; the verifier holds `application.decide` and the
amount is within their approval limit. A decision that would be an override, or needs sign-off, is never instant.

The score alone never declines: a low score refers to a person. Instant decline is off unless the lender turns it on.

**Settings (per product, `policy.instant_decision`).** Set on the product form under "Instant decisions":

```json
{ "approve": { "max_amount": "150.00", "min_score": 650 }, "decline_on_policy": false }
```

`max_amount` is in the product's currency and must sit inside the product's amount range. `approve: null` turns
instant approval off. Like every product term, a change needs a new product version.

**Who is recorded.** The verifier who completed verification is the decider, so the existing maker-checker rule holds
(the capturing officer can never trigger an instant approval of their own application). The stored result
(`applications.instant_decision`) and the audit event `application.instant_decision` keep the version and reasons.

## 2. Fraud checks

The rule-based checks are in docs/09. This work adds two rules, both flags for a reviewer, never a decline:
`DOCUMENT_ID_OTHER_BORROWER` (the ID number read from an upload belongs to another borrower, by blind index) and
`DOCUMENT_MISMATCH` (a reading did not match the application). Reading a document re-runs the fraud check.

## 3. Document reading

**What it does.** During verification, the verifier presses **Read** on the front of the ID or a payslip in the
checklist. The API sends the file to the reader and compares what comes back with the application:

| Document | Compared |
|---|---|
| ID front | name, ID number (blind index, never decrypted), date of birth |
| Payslip | name, ID number if printed, employer (company words such as "(Pvt) Ltd" ignored), take-home pay (mismatch only if the stated income is more than 10% above the payslip's net pay; different currencies are not compared) |

Each check is match, mismatch, not found or not compared, with a plain message. The officer still verifies or rejects
the document by eye: a reading never declines and never verifies anything. If a different file is then put on the checklist, the reading is marked stale and no longer counts.

**Data protection.** The file is read in memory: no copy of the image is written by the API or the reader (Tesseract
reads from stdin). The ID number, name and date of birth read are stored only encrypted
(`application_documents.reading_fields_enc`, AES-GCM with tenant and document bound as AAD); the plain reading keeps
only the check results and payslip figures. Neither service logs any value read. Each reading is a PII access in the
audit log.

**Provider.** Behind `DocumentReader` (`apps/api/src/common/document-reader.ts`). The default is the LendGrid scoring
service (`services/scoring`, `POST /v1/documents/read`): pdfplumber for PDFs with text, Tesseract for photos and scans,
then simple field parsers. Set in the API's environment:

| Variable | Meaning |
|---|---|
| `SCORING_URL`, `SCORING_TOKEN` | the reader, same as statements |
| `DOCUMENT_READER` | `scoring_service` (default when `SCORING_URL` is set) or `none` (Read returns 503) |
| `DOCUMENT_READER_API_KEY` | reserved for a hosted provider; placeholder only in `.env.example`, never commit a real key |

To add a hosted provider, implement `DocumentReader.read(bytes, mime, kind)` returning `DocumentReadResult`
(`packages/schemas/src/documents.ts`) and select it in `core.module.ts`. A hosted provider sends ID images to a third
party, which needs the borrower's consent text and a data processing agreement first (docs/10).

**Limits.** The parsers follow the public description of the Zimbabwe national ID and common payslip wording; they
have only been tested on made-up text. Measure them on real samples (kept out of the repository) before a pilot relies
on them. Tesseract on phone photos of IDs is often poor, which is why every result is a prompt for the officer, not
an answer.
