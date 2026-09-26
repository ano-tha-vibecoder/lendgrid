# 04 — Execution Plan (Solo / 1–2 developers)

**Horizon:** ~12 months to 3 paying MFIs on a production MVP, with a scoring dataset growing underneath.
**Assumption:** you are finishing your degree until ~December 2026, so **Oct–Dec 2026 is part-time (~15–20 h/week)** and full-time starts January 2027. Adjust the dates if that is wrong.

The biggest risk to this project is **building the wrong thing well**, more than it is technical. Phase 0 exists to prevent that. Do not skip it to "just start coding".

---

## Phase 0: Discovery and foundations (Oct–Dec 2026, part-time)

### 0.1 Customer discovery (the real work)
- **Target list:** 40 credit-only MFIs from the RBZ register. Prioritise Harare/Bulawayo, 1,000–10,000 loans, some MSME lending already.
- **Interviews:** 15–20 (owner/MD, head of credit, an operations person, 2–3 loan officers). Script:
  1. Walk me through the last loan you approved for a trader. What did you check? How long did it take?
  2. What system do you use for loans, reporting, collections? What does it cost? What do you hate about it?
  3. What's your PAR30 by product? Where does it come from?
  4. After the civil-servant remittance issue, are you changing your product mix?
  5. What would make you trust a score you didn't build?
  6. What do RBZ returns take you each month?
  7. If this cut your PAR by 2 points and your processing time in half, what would it be worth per month?
- **Also interview:** 10 borrowers (traders at Mbare/Glen View, 2–3 farmers), 1 credit bureau (XDS or FinCheck, as a partnership conversation), Paynow and EcoCash merchant teams, 1 DFI/wholesale funder (e.g. those behind AFC/IFAD, SMEDCO).
- **Exit criteria (all required before full build):**
  - ≥ 3 MFIs sign a **design-partner agreement** (LOI with price, data-sharing terms, pilot scope)
  - ≥ 1 partner commits to share **anonymised historical loan data** (2–3 years) under a DPA
  - Pricing tested with ≥ 5 MFIs; at least 2 say yes to a number
  - Top 3 statement formats identified with 20+ real (redacted) samples
  - RBZ return templates obtained
- **Kill or pivot signal:** if after 20 interviews fewer than 3 will pilot, or all want only payroll lending tooling, re-evaluate. Possible pivots: agri value-chain lenders, or a statement-analysis API sold to existing LMSs.

### 0.2 Legal and company
- [ ] Confirm GhostGrid company registration status (COBE Act re-registration: verify whether it applies)
- [ ] **Legal opinion** (budget ~US$500–1,500 [?]): processor vs controller; s.31B credit-reference risk; cloud hosting outside ZW; SaaS contract and DPA templates
- [ ] POTRAZ data controller/processor licence (probably Tier 2, US$300 + US$30) and DPO appointment and certification (~US$1,250)
- [ ] Draft: Master Subscription Agreement, Data Processing Agreement, Privacy Notice template for MFIs, borrower consent texts (EN/SN/ND)

### 0.3 Technical foundations (small, reversible)
- [ ] Monorepo scaffold (see 03-ARCHITECTURE §3), CI, docker-compose dev env
- [ ] `packages/money` + `packages/loan-engine` with tests. **Reproduce 5 real partner loan schedules to the cent**. This proves domain understanding and costs nothing if you pivot
- [ ] Statement parser prototype for the #1 format using redacted samples; measure extraction accuracy
- [ ] Clickable prototype (Figma or Next.js with fake data) of field application + decision screen + dashboard; show it in interviews

**Deliverables:** discovery synthesis (1 page), signed LOIs, legal memo, loan-engine package passing tests, parser prototype, prototype demo.

---

## Phase 1: MVP build (Jan–Jun 2027, ~12 two-week sprints)

Scope = PRD §6.1. Sprint goals (each ends with something demoable to a design partner):

| Sprint | Weeks | Goal | Key deliverables | Done when |
|---|---|---|---|---|
| S1 | 1–2 | **Platform skeleton** | NestJS modules scaffold, Drizzle schema v1, RLS + isolation tests, auth (login, refresh, TOTP), tenants/branches/users/roles, audit log | Two seeded tenants cannot see each other's data (automated test) |
| S2 | 3–4 | **Products + ledger** | Product config UI/API, simulate endpoint, ledger accounts + journal posting service with balance constraint | Simulated schedules match partner contracts; journal invariant tests pass |
| S3 | 5–6 | **Borrowers + KYC + consent** | Borrower/business/farm/group CRUD, blind-index dedupe, consent capture, file upload (presign, scan), phone OTP (SMS provider) | Officer creates borrower with consent + photos in web UI |
| S4 | 7–8 | **Field app v1** | Expo app: login + device binding, offline borrower + application capture, camera, GPS, signature, outbox sync, pull | 20 applications captured in airplane mode sync correctly after reconnect |
| S5 | 9–10 | **Origination workflow** | Application state machine, document checklist, review queue, decision with reason codes, approval limits | Application moves draft → approved/declined with full audit |
| S6 | 11–12 | **Scoring v1** | FastAPI service; expert scorecard engine; policy rule DSL; affordability; score_runs; decision screen showing reasons | Deterministic replay: re-running gives identical results |
| S7 | 13–14 | **Statement analyser** | Parsers for top 2 formats, tamper checks, features, UI insights panel | ≥ 95% transaction extraction accuracy on the sample set; tampered samples flagged |
| S8 | 15–16 | **Disbursement + loans** | Offer + OTP acceptance, contract PDF, maker-checker disbursement, EcoCash B2C integration (sandbox), cash/bank manual, loan activation + schedule | End-to-end: application → disbursed loan in sandbox |
| S9 | 17–18 | **Repayments** | Paynow + EcoCash C2B, payment links, allocation, receipts, manual/CSV import, suspense + reconciliation screen | Payment via sandbox auto-allocates; duplicate webhook does not double-post |
| S10 | 19–20 | **Collections + notifications** | Daily jobs (aging, penalties, reminders), SMS templates EN/SN/ND, quiet hours and frequency caps, worklist, PTP, field app collections | Loans age correctly across month-ends; reminders respect caps |
| S11 | 21–22 | **Reporting** | Portfolio snapshots, dashboard (PAR, disbursements, collections), officer report, loan tape + arrears export, RBZ extract (partner templates) | Partner's finance team reconciles our PAR to theirs within 0.5% |
| S12 | 23–24 | **Hardening + migration + go-live** | Data migration tool (Excel/CSV import of existing loans with opening balances), security review, ZAP scan, backup restore test, runbooks, training materials | First design partner live on a pilot branch |

**Buffer:** plan for 20–30% slippage. Integrations (EcoCash onboarding especially) are the usual cause. Start merchant onboarding paperwork in **Phase 0**, not S8.

**Cut list (drop in this order if late):** vintages report → group lending → farm profile → second statement format → CSV payment import → web offer page (fall back to SMS-only acceptance).

### Phase 1 milestones
- **M-A (end S6):** partner credit team uses the scoring screen on real applications (shadow mode; decisions still manual)
- **M-B (end S10):** full loan lifecycle in staging with partner UAT
- **M-C (end S12):** pilot branch live; first invoice issued

---

## Phase 2: Pilot → paid (Jul–Dec 2027)

- Roll out to all branches of partner 1, then partners 2 and 3
- Weekly metrics review with each partner: time-to-decision, PAR of platform-originated loans vs historical, override rate, SMS cost, collections rate
- **Scoring:** re-weight the expert scorecard with early outcomes (30-DPD reads); prepare the logistic scorecard once thresholds are met (06-SCORING §5.2)
- Build M2 features in order of partner pull (likely: bureau integration, WhatsApp, behavioural top-ups, agri module)
- **Case study** with real numbers → sales material
- Sales: 10 more MFIs in the pipeline; target 6–8 paying tenants by month 12
- Hire (if revenue allows): 1 implementation/customer-success person (non-dev) before a 2nd developer. MFIs need hand-holding more than features

## Phase 3: Expand (2028)
- Agri value-chain lenders (contractors, agro-dealers)
- Bureau partnership (reporting to and pulling from XDS/FinCheck/FCB) and Credit Registry reporting
- Regional pack: Zambia or Malawi (regulatory and rails research first)
- Funder portal / portfolio data product for DFIs

---

## Go-to-market

| Element | Plan |
|---|---|
| ICP | Credit-only MFI, 1k–10k loans, MSME product exists, owner-managed, PAR30 > 8% |
| Channel | Founder-led direct sales; Zimbabwe Association of Microfinance Institutions (ZAMFI) events; referrals from design partners; DFI/wholesale funders who want better reporting from their MFI borrowers (they can mandate or subsidise tools) |
| Offer | 90-day pilot on one branch; onboarding fee waived for first 5; success metric agreed upfront |
| Proof | Case study with measured PAR and time-to-decision impact; never publish unmeasured claims |
| Pricing | See PRD §9 (to be validated) |
| Retention | Monthly business review per tenant; quarterly scorecard review; the data moat (scorecard trained on their own history) raises switching cost honestly |

## Budget (rough, to validate)

| Item | Year-1 estimate |
|---|---|
| Cloud infra (staging + prod) | US$2,000–3,500 |
| SMS (pass-through to tenants with margin) | ~net zero |
| KYC vendor (pass-through per check) | ~net zero |
| Legal (opinion + contracts) | US$1,000–3,000 |
| POTRAZ licence + DPO certification | ~US$1,600 |
| Domain, email, tools (GitHub, Sentry, Figma) | US$500–1,000 |
| Pentest (before tenant #2) | US$1,500–5,000 (regional firm) |
| Android test devices (2 low-end) | US$200 |
| **Total cash (excl. founder time)** | **~US$8k–15k** |

Funding options: design-partner pre-payments, grants and competitions (e.g. fintech challenges run by development partners; verify current calls), angel funding once a pilot is live. Revenue from your dissertation work can bridge Phase 0.

## Risk register

| # | Risk | L | I | Mitigation | Owner/trigger |
|---|---|---|---|---|---|
| R1 | Not enough MFIs will pay | M | H | Phase 0 exit criteria; pivot options | Kill check end of Dec 2026 |
| R2 | Classified as unlicensed credit bureau | L–M | H | Tenant isolation; legal opinion; bureau partnership | Before any cross-tenant feature |
| R3 | EcoCash merchant/API onboarding slow | H | M | Start in Phase 0; Paynow as fallback rail; manual disbursement path | S8 |
| R4 | Money bugs (wrong balances) | M | H | Pure loan-engine + property tests; double-entry invariants; nightly reconciliation; reproduce partner schedules | Continuous |
| R5 | Data breach | L–M | H | Security controls (03 §8); pentest; incident runbook with 24h POTRAZ notice | Continuous |
| R6 | Scorecard performs poorly | M | M | Human-in-the-loop; monitoring; conservative limits; fast re-weighting | Monthly |
| R7 | Solo-founder burnout / bandwidth | H | H | Strict scope and cut list; no custom work without payment; customer-success hire before 2nd dev | Monthly self-check |
| R8 | Tenant MFI fails (sector has loss-makers) | M | M | Diversify tenants; monthly billing; data export on exit | Credit check prospects |
| R9 | Currency/regulatory shock | M | M | Currency-agnostic ledger; config-driven products | — |
| R10 | Competitor (Musoni/Lendsqr) localises | M | M | Speed, local service, scoring + statement analysis depth, partner relationships | Quarterly review |
| R11 | Borrower harm / reputational | L–M | H | DSR caps, conduct rules, clear disclosures, complaint handling | Continuous |

## Definition of Done (every feature)
- [ ] Unit tests (loan/ledger code: property tests); integration test for the API path
- [ ] RLS isolation test covers any new table
- [ ] Audit log entries for state changes and PII access
- [ ] Permissions enforced server-side
- [ ] No PII in logs (checked by the redaction test)
- [ ] OpenAPI updated (generated); migrations backward-compatible
- [ ] Works on a low-end Android (field features) and at 3G latency
- [ ] Demoed to at least one design partner, or explicitly marked as internal

## Weekly operating rhythm (solo)
- Mon: plan the sprint slice, 1 partner call
- Tue–Thu: build (protect deep-work blocks)
- Fri: demo recording to partners, metrics check, backlog grooming, 1 sales conversation
