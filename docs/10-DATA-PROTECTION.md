# 10 Data protection operations

*Status: built (S17). Not legal advice: deadlines, lawful bases and retention periods below must be confirmed with a Zimbabwean legal adviser. Items marked **[verify]** come from secondary sources (see docs/08).*

## 1. Who does what
- **The MFI is the data controller.** It decides why borrower data is used. It needs the POTRAZ data controller licence and a named Data Protection Officer (DPO).
- **GhostGrid is the processor.** It runs LendGrid on the MFI's behalf, which needs a data processing agreement. Whether processors also need a licence is an open question in docs/08 §A.
- LendGrid gives the DPO a **Privacy** page (`privacy.manage`) and a **Data Protection Officer** role: requests, access exports, breaches, the record of processing and settings. The role needs two-factor sign-in, like Admin and Finance, because it can export full personal data.

## 2. Data subject requests
A borrower may ask to see, correct, object to, restrict or erase their data. Log every request under **Privacy → Data requests**, even if you will refuse it.

- `due_on` = received date + `dsr_response_days` (setting, default 30: **a placeholder, confirm the legal deadline**). Overdue requests are highlighted.
- **Access:** *Download their data* produces one JSON file. It contains the borrower record with full ID and phone, applications, loans, payments, statement summaries (derived figures only, because raw rows also contain other people's details) and SMS sent. The export needs `borrower.view_pii` as well. It is logged as a PII read and stamped on the request. An access request cannot be completed before an export exists. Check the person's identity before handing the file over, and never email it unencrypted.
- **Rectification:** correct the record on the borrower page (audited), then complete the request with what changed.
- **Objection and restriction:** record what was agreed. Consent withdrawal is done on the borrower page (consents are revoke-only).
- **Erasure:** *not built yet* (see §5). An erasure request can stay open or be refused with the legal reason (e.g. an active loan, or the AML record-keeping period). The service and a database trigger both refuse to complete it.

Closed requests cannot change (DB trigger). A correction is a new request.

## 3. Breach register
Record an incident under **Privacy → Breaches** as soon as it is detected. The clock runs from detection.

- POTRAZ deadline = detection + `breach_regulator_hours` (default 24, docs/08). If high risk to people: tell them within `breach_subject_hours` (default 72). **[verify]** both with counsel.
- The register shows plain warnings: not contained, POTRAZ notification due or overdue, people to tell.
- An incident can be closed only with a containment time and a root cause. Closed incidents cannot change. Detection time and reporter never change.
- Descriptions must not copy ID or phone numbers. Describe the categories and counts instead.

The response steps (detect → contain → assess → notify → post-mortem) are in `docs/runbooks/incident-response.md`.

## 4. Record of processing (ROPA)
**Privacy → Record of processing** generates a draft from how LendGrid works and this deployment's settings and providers:
- five processing activities (KYC, scoring, statement analysis, servicing and collections, fraud prevention), with purpose, lawful basis **[verify]**, data categories, recipients (SMS provider, storage, Paynow, EcoPay) and safeguards
- borrower counts (useful for the licence tier), the DPO, licence reference and days to expiry
- open items: no DPO, no licence recorded, licence expiring within 90 days, dev storage, and items that always need counsel

Print it from the browser to get a PDF. It is a starting point for the DPO and counsel, not a filing.

## 5. Not built yet: erasure and retention
Erasure touches about ten tables of personal data (borrowers, files and photos, statements, KYC checks, phone verifications, notifications, payments, disbursements, score-run inputs, group members). It also has to keep the ledger and audit trail intact. Plan:
1. A per-tenant retention schedule (years after the relationship ends, per data category). There is no default: until a period is set, erasure stays unavailable. The AML record-keeping period (5 or 7 years **[verify]**) decides most of it.
2. An erasure command per borrower, allowed only when there is no live loan or open application and retention has passed. It anonymises in place (keeping ids for the ledger) and deletes stored files. Maker ≠ checker.
3. A scheduled job that lists borrowers past retention for the DPO to approve. Nothing is deleted automatically without a person.

## 6. API
See docs/07 §2.13.
