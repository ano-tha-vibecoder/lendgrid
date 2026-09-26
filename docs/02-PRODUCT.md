# 02 — Product Requirements (PRD)

**Product:** LendGrid, a lending operating system with built-in thin-file credit scoring for Zimbabwean microlenders
**Wedge customer:** Credit-only MFIs (332 licensed; RBZ, Mar 2026)
**Build constraints:** Solo / 1–2 developers; TypeScript core + Python scoring service
**Status:** Draft v0.1. Every hypothesis marked **[H]** must be validated in discovery (see 04-PLAN §1)

---

## 1. Problem statement

Zimbabwean credit-only MFIs want to lend to informal traders, SMEs and farmers. They have no reliable way to **assess** thin-file borrowers, **service** USD and ZiG loans efficiently, or **collect** before arrears age. The results are high PAR (10.76% PAR>30), high cost per loan (40 MFIs loss-making), and continued reliance on payroll lending, which became riskier after the December 2025 Treasury intervention. Borrowers are turned away ("I don't qualify": 17%), or they borrow on opaque terms they fear (15%).

## 2. Product vision

> Any Zimbabwean microlender can responsibly say "yes" to a market trader or smallholder in under 48 hours. Each loan they service makes the next decision smarter.

## 3. Positioning

| For | Credit-only MFIs with 500–20,000 active loans |
|---|---|
| Who | want to grow MSME/informal/agri lending without PAR blowing up |
| LendGrid is | a cloud lending OS (origination → scoring → disbursement → collections → reporting) |
| That | underwrites thin-file borrowers using cash-flow, field and behavioural data, and runs on EcoCash/Paynow in USD and ZiG |
| Unlike | generic global LMSs (Musoni, Lendsqr, Mambu) or Excel |
| We | are built for Zimbabwe: local rails, RBZ/POTRAZ compliance, offline field operations, informal-sector scorecards |

## 4. Personas

| Persona | Context | Goals | Pain today |
|---|---|---|---|
| **Tendai, MFI Operations Manager / Owner** | Runs a credit-only MFI with 3 branches, 12 loan officers, ~4,000 loans, half in USD | Grow the book, keep PAR <5%, pass RBZ inspection, stay profitable | Spreadsheets, no single view of risk, month-end reporting takes days |
| **Rudo, Loan Officer (field)** | Visits traders at Mbare, Glen View, Gokwe; patchy data signal | Get applications approved fast, hit disbursement and collection targets | Paper forms, re-typing, no guidance on who to lend to, chasing arrears by phone |
| **Farai, Credit Analyst / Credit Committee** | Approves loans above officer limit | Consistent, defensible decisions | Gut feel; no data; inconsistent across officers |
| **Collections Officer** | Chases arrears | Know who to call today and what they promised | No prioritised list; promises forgotten |
| **Chiedza, Borrower (informal trader)** | Sells vegetables and household goods; uses EcoCash daily; no payslip | US$300 for stock before the festive season | Rejected by banks; unclear MFI fees; afraid of hidden charges |
| **Baba Moyo, Borrower (smallholder)** | 2 ha maize + tobacco contract; seasonal income | Inputs before planting; repay at harvest | Monthly schedules don't fit a harvest cash flow |
| **Compliance Officer / DPO** | Answers to RBZ and POTRAZ | Audit trail, consent records, breach response | No logs; consent on paper |
| **Funder / DFI analyst** (secondary) | Lends wholesale to MFIs | Portfolio transparency | Monthly Excel packs of doubtful accuracy |

## 5. Jobs to be done

1. *When a trader applies,* I want to capture everything once (in the field, offline) *so that* the application reaches a decision without re-typing.
2. *When I assess a thin-file applicant,* I want a score, a recommended limit and the reasons behind them *so that* I decide consistently and can defend the decision.
3. *When a loan is approved,* I want to disburse to EcoCash or bank in the right currency *so that* the client gets the money the same day.
4. *When repayments fall due,* I want reminders and pay links sent automatically *so that* fewer loans fall into arrears.
5. *When a loan goes into arrears,* I want a prioritised action list *so that* my team works the cases most likely to be recovered.
6. *At month-end,* I want PAR, portfolio and RBZ-return data in one click *so that* reporting stops eating days.
7. *As a borrower,* I want to see exactly what I owe, when, and at what cost *so that* I trust the lender.

## 6. Scope

### 6.1 MVP ("M1"): must-have for the first paying design partner

**A. Tenant and access**
- Multi-tenant org setup: branches, users, roles (Admin, Branch Manager, Loan Officer, Credit Analyst, Collections, Finance, Auditor-read-only)
- Role-based permissions; approval limits per role/user (e.g. officer ≤ US$500)
- 2FA (TOTP) for back-office users; full audit log

**B. Borrower and KYC**
- Borrower types: **individual**, **business (sole trader/company)**, **group** (solidarity group with members)
- KYC capture: national ID / passport photo, selfie, proof of residence (optional for informal), phone number verification via OTP
- Business profile: type of business, location (GPS), years operating, estimated daily sales, stock value, photos
- Farm profile (basic): crops, hectares, contract/off-taker, season
- **Consent capture** (data processing, bureau check, statement analysis) with timestamp, version and channel. This is a hard gate before any scoring
- Duplicate detection (same ID number, phone, or near-identical name + DOB)

**C. Loan products (configurable, no code changes)**
- Currency: USD or ZiG (one per product)
- Interest: **flat** or **declining balance**; rate per month or per annum; interest-free grace
- Fees: arrangement %, fixed admin fee, insurance %. Each can be deducted upfront or amortised
- Penalties: % of arrears or fixed, with grace days; configurable cap (in-duplum style)
- Frequencies: weekly, fortnightly, monthly, **bullet/balloon** (for agri)
- Tenure, amount min/max, eligibility rules, required documents
- **APR/effective cost calculation** and printable/SMS key-facts statement
- Repayment allocation order (default: penalties → fees → interest → principal; configurable)

**D. Origination workflow**
- Application: web (branch) and **offline field app** (Android)
- Stage pipeline: Draft → Submitted → Verification → Scoring → Review → Approved/Declined → Contract signed → Disbursed
- Document checklist per product
- E-signature (typed name + OTP + timestamp + IP/device) and printable contract PDF
- Declines carry reason codes (needed for fairness and for borrower communication)

**E. Scoring and decisioning (v1 = rules + expert scorecard; see 06-SCORING)**
- Policy knock-outs (age, KYC fail, duplicate with active loan in arrears, bureau adverse, DSR > cap)
- Expert scorecard (configurable points per attribute) → score 300–850 → risk band A–E
- **Affordability engine:** estimated net monthly income (from declared income, field verification, statement analysis) → max instalment at the DSR cap (default 50%) → max amount for the product
- **Mobile-money / bank statement analyser:** upload PDF or CSV (EcoCash, InnBucks, major banks, starting with the 2–3 most common formats among design partners) → parsed transactions → features (average monthly inflow, inflow stability, active days, lowest balance, reversals, gambling/betting flags, loan-app repayments) → tamper checks
- Recommendation: approve / refer / decline + recommended limit + top reason codes
- Human override with mandatory reason (logged; feeds the override-rate metric)
- Bureau hook (manual upload of an XDS/FinCheck report PDF in MVP; API in M2)

**F. Disbursement**
- Methods: EcoCash B2C (API), bank transfer (manual export + confirmation), cash (manual with receipt)
- Maker-checker (two-person) approval for disbursement
- Automatic schedule generation at disbursement

**G. Servicing and ledger**
- Double-entry ledger per currency (see 03-ARCHITECTURE)
- Repayment capture: Paynow/EcoCash C2B (auto-matched by reference), manual cash/bank entry, bulk CSV upload
- Early settlement quote; partial prepayments; reversals (maker-checker)
- Rescheduling/restructuring with audit (flagged as restructured for PAR)
- Write-off and recovery after write-off
- Loan statement (PDF, SMS summary)

**H. Collections**
- Automatic SMS reminders (T-3 days, due day, T+1, T+7), configurable templates in **English, Shona, Ndebele**
- **Pay link** in every SMS (Paynow/EcoCash checkout with the loan reference)
- Arrears buckets (1–7, 8–30, 31–60, 61–90, 90+)
- Daily prioritised worklist per collections officer (priority = amount at risk × recovery likelihood; rule-based in v1)
- Promise-to-pay capture and tracking; call/visit outcome logging
- Collections conduct guardrails: no contact outside configured hours, contact-frequency cap, no third-party disclosure (policy text + enforcement where possible)

**I. Reporting and dashboards**
- Portfolio dashboard: outstanding by currency, PAR1/PAR30/PAR90, disbursements, collections rate, by branch/officer/product
- Officer performance
- Vintage/cohort curves (in M1 if time allows; otherwise M2)
- Exports: loan tape CSV, arrears list, **RBZ return data extract** (templates from design partners)
- Scheduled email of daily/weekly reports

**J. Borrower communication**
- SMS via a local aggregator
- Key-facts statement at offer; schedule after disbursement; receipts after payment

### 6.2 M2 (months 7–12)
- Statistical/ML scorecard (per segment) once outcome data is sufficient; champion-challenger
- Behavioural score for repeat borrowers; automatic top-up offers
- Bureau API integration (XDS/FinCheck/FCB, subject to commercial agreements) + Credit Registry reporting file
- WhatsApp channel (applications, statements, pay links) via a WhatsApp Business API provider
- **Agri module:** season calendar, input-in-kind loans, off-taker deduction reconciliation, harvest-linked schedules, group liability
- Collateral module with RBZ Collateral Registry reference tracking
- Borrower self-service web app (PWA): balance, statements, pay
- USSD (if MNO/aggregator costs allow)
- Funder portal: read-only portfolio views for DFIs/wholesale lenders

### 6.3 M3+ (year 2)
- Embedded-finance API for retailers, distributors and agro-dealers (the "lender" is an MFI partner)
- Cross-tenant data products **only** via a registered bureau partnership or GhostGrid's own RBZ registration
- Regional configuration packs (Zambia, Malawi)
- Accounting integrations (Sage/QuickBooks/Xero exports)
- Loan marketplace / MFI wholesale funding matching (speculative)

### 6.4 Explicit non-goals (v1)
- Direct lending to borrowers from GhostGrid's balance sheet (needs a licence and capital, and creates channel conflict with customers)
- Deposit-taking / savings accounts (DTMFI features)
- Full general ledger / accounting system (export to their accounting package instead)
- Crypto, BNPL checkout, cards
- Cross-tenant blacklists or shared scores (legal risk; see 01-RESEARCH §8)
- Scraping SMS or call logs from borrowers' phones (privacy- and legally risky under the CDPA; also the reputational trap seen in Kenya's digital lending)

## 7. Key user flows

### 7.1 Field application (offline)
1. Officer opens the field app → "New application" → select product.
2. Capture borrower (ID photo, selfie, phone). OTP is sent when a connection is available and queued otherwise.
3. Capture business profile + GPS + 3 photos (stall, stock, officer with client).
4. Read out and capture consent (checkbox + borrower signature on screen + recording of consent text version).
5. Upload statement (the borrower forwards it via WhatsApp or email to the officer, or the officer photographs a printed one; photo parsing is M2).
6. Save → queued in the outbox → syncs when online → server runs KYC and duplicate checks and scoring → officer is notified of the recommendation.

### 7.2 Decision
1. Analyst sees the queue sorted by SLA.
2. Opens the application: score, band, limit, reason codes, statement insights, photos, map pin, bureau report.
3. Approve (amount ≤ recommended limit and within their approval authority) / refer up / decline (reason required).
4. System sends the offer + key-facts SMS; borrower accepts via OTP.

### 7.3 Disbursement → Servicing → Collection
1. Finance sees approved loans; maker initiates EcoCash B2C; checker approves → API call → webhook confirms → loan becomes **Active**, schedule is created, SMS goes out.
2. Reminders run on schedule; borrower pays via pay link → webhook → allocation → receipt SMS.
3. A missed instalment moves the loan to arrears and adds it to the collections worklist; PTP is captured; escalation to a field visit happens at bucket 8–30.

## 8. Non-functional requirements

| Area | Requirement |
|---|---|
| Availability | 99.5% monthly for the back office (M1); scheduled jobs are idempotent and resumable |
| Performance | p95 API < 400 ms for reads; scoring < 5 s excluding statement parsing; statement parse < 60 s for 6 months |
| Offline | Field app works fully offline for capture; sync conflict-safe; tolerates 7 days offline |
| Low-end devices | Android 8+, 2 GB RAM; app < 30 MB; images compressed client-side (<300 KB each) |
| Data | Money stored as integer minor units + ISO currency; never floating point |
| Security | See 03-ARCHITECTURE §8. OWASP ASVS L2 target; encryption in transit and at rest; field-level encryption for ID numbers |
| Privacy | Consent-gated processing; data subject access/export/deletion workflows (deletion subject to AML retention) |
| Auditability | Every state change and every money movement is attributable (who, when, what, before/after) |
| Localisation | English UI (v1); SMS in English/Shona/Ndebele; phone numbers in E.164 (+263) |
| Multi-country readiness | Country-specific rules (ID formats, currencies, regulators, rails) in config packs |

## 9. Pricing hypotheses [H]

Validate in discovery. Do not publish before at least 5 pricing conversations.

| Plan | Price [H] | Includes |
|---|---|---|
| **Starter** | US$149/month up to 500 active loans, then US$0.35/active loan | LMS, origination, rule scoring, SMS reminders (SMS billed at cost + margin) |
| **Growth** | US$399/month up to 2,000 active loans, then US$0.30 | + statement analyser, collections worklist, custom scorecard setup, API |
| **Scale** | Custom | + ML scorecards, bureau integration, funder portal, SLA |
| Onboarding | US$500–1,500 one-off | Data migration from Excel/legacy, product setup, training |

Alternative worth testing: **no fixed fee + 0.5–1.0% of disbursed amount**. This lowers the barrier for small MFIs and aligns revenue with volume, but income becomes volatile and harder to collect. Offer it to 1–2 design partners as an experiment.

Design partners get 6 months free or at 50% in exchange for data sharing (anonymised historical book), weekly feedback, and a case study.

## 10. Success metrics

**North-star metric:** *Monthly value of loans disbursed through LendGrid that are repaid on time.*

| Level | Metric | M1 target (6 months after first go-live) |
|---|---|---|
| Adoption | Paying tenants | 3 (design partners converted) |
| Adoption | Active loans on platform | 5,000 |
| Efficiency | Median time application → decision | < 24 h (vs baseline measured in discovery) |
| Efficiency | Officer applications/day | +30% vs baseline |
| Risk | PAR30 of loans originated on platform vs tenant's historical PAR30 for the same product | ≥ 2 points lower (claim only once measured) |
| Collections | % instalments paid on or before due date | Track baseline → improve |
| Scoring | Gini of scorecard on out-of-time sample | ≥ 0.35 by the M2 model (expert scorecard baseline measured) |
| Fairness | Approval-rate ratio female/male at equal band | 0.9–1.1 |
| Trust | Borrower complaints per 1,000 loans | Tracked; downward trend |
| Business | Gross revenue retention | ≥ 90% |

## 11. Open questions (resolve in discovery)
1. What LMS or tool does each target MFI use today, and what does it cost?
2. Will MFIs share 2–3 years of anonymised loan history? Under what agreement?
3. Which statement formats are most common among their borrowers (EcoCash, InnBucks, CBZ, Steward, FBC, others)?
4. What exactly do RBZ monthly and quarterly returns require? Get the templates.
5. Who is the buyer: owner/MD, or head of credit? Who holds the budget?
6. EcoCash B2C merchant onboarding: requirements, fees, timelines for a SaaS acting on behalf of an MFI (the MFI likely needs its own merchant account; the platform holds its credentials).
7. SMS aggregator costs per message in Zimbabwe; WhatsApp BSP pricing.
8. Do MFIs want the platform hosted in Zimbabwe, or is South Africa acceptable?
