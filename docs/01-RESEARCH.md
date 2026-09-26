# 01 — Research: Credit Access for Zimbabwean SMEs, Informal Traders & Farmers

**Project working title:** LendGrid (a GhostGrid Technologies product) — rename freely
**Date:** 25 September 2026
**Question:** Where is the gap in Zimbabwe's credit-scoring and lending landscape, and can a SaaS platform for microlenders close part of it?

---

## How to read this document

Every material claim is labelled:

| Label | Meaning |
|---|---|
| **[C] Confirmed** | Taken directly from a primary or authoritative source (RBZ, ZIMSTAT, FinScope, statutory instruments). |
| **[S] Strong inference** | Derived arithmetically from confirmed data, or consistent across several sources. |
| **[W] Weak inference** | Plausible, supported by one secondary source or by analogy with other markets. |
| **[?] Speculation / unverified** | Hypothesis to test in customer discovery. Do not build on it until validated. |

Currency note: RBZ reports MFI figures in ZiG. The March 2026 report states COMFI foreign-currency loans of **US$96.54m = ZiG 2.44bn**, which implies **~ZiG 25.3 per US$** at that date. USD conversions below use that implied rate [S].

---

## 1. Executive summary

1. **The problem is real and large.** Informal enterprises are the majority of the economy. 84% of MSMEs are informal [C, FinScope MSME 2022], 58.5% of employed people work in the informal sector [C, ZIMSTAT Q2 2025], yet MSMEs receive only **6.38% of banking-sector loans** while contributing an estimated 60% of GDP [C, RBZ MFI Report Mar 2026].
2. **The microfinance channel is growing but is small and fragile.** 339 MFIs (332 credit-only, 7 deposit-taking) held **ZiG 7.51bn (~US$297m) in loans** to **552,542 active clients** at 31 March 2026 [C/S]. Credit-only MFI PAR>30 is **10.76%** and rising [C]. 40 MFIs posted losses, mainly because they lack scale [C].
3. **The credit information system does not cover informal borrowers well.** RBZ runs a Credit Registry and three private bureaus are registered (XDS, FinCheck, Portcullis/FCB) [C]. These hold data on people who have *already borrowed formally*. Informal traders and smallholders are mostly "thin-file" [S].
4. **Collateral is the second blocker.** The Movable Property Security Interests Act [Ch. 14:35] and the RBZ online Collateral Registry let lenders take security over stock, equipment, receivables and farm products [C]. We found no evidence that MFIs use it widely for small loans [W].
5. **Payroll lending, the easy business, got riskier.** In December 2025 Treasury said it had withheld civil-servant loan remittances for about four months. It cited lenders breaching the Moneylending and Rates of Interest Act and the Microfinance Act, including deductions above the 50%-of-net-salary cap [C]. MFIs that relied on payroll-deduction (SSB) lending now have a reason to diversify into MSME/informal lending. They lack the tools to underwrite it [S].
6. **Tooling gap.** MFIs choose between international core systems (Musoni is live at Qupa in Zimbabwe; Lendsqr markets to Zimbabwe) and spreadsheets or legacy desktop software [C/W]. We found no product built for Zimbabwe that combines origination, **thin-file/informal scoring**, USD+ZiG loan servicing, EcoCash/InnBucks/Paynow rails, offline field work, and RBZ/POTRAZ compliance [W: absence of evidence, not proof].
7. **The hard truth about market size.** Zimbabwe's MFI software market on its own is small, probably under US$1m ARR even at strong market share (see §9). A venture-scale outcome needs **(a)** revenue linked to loan volume, **(b)** adjacent segments (agri value chains, SACCOs, retailers, bank SME desks), and **(c)** expansion into the region (Zambia, Malawi, Mozambique). Plan the architecture for this from day one.

**Bottom line:** Build a *lending operating system for MFIs* with scoring built in, rather than a stand-alone credit score. A score on its own has no labelled Zimbabwean data behind it and no buyer who will pay for it separately. A workflow tool that MFIs use every day produces the repayment data a real score needs. Scoring gets better with every loan serviced.

---

## 2. Macro context

| Indicator | Value | Source / label |
|---|---|---|
| Employed population (Q2 2025) | 3,186,598 | ZIMSTAT QLFS Q2 2025 [C] |
| Employed in informal sector | 58.5% (65.0% informally employed) | ZIMSTAT [C] |
| Agriculture share of employment | 24.8% (largest sector) | ZIMSTAT [C] |
| Unemployment (official, 16+) / youth (15–24) | 20.7% / 39.3% | ZIMSTAT [C] |
| Bank policy rate | 35% (maintained in 2026 MPS, Feb 2026) | Lucent summary of RBZ MPS [C, secondary] |
| ZiG inflation | 4.1% (Jan 2026) | Equity Axis [W, secondary] |
| Dollarisation | >80% of transactions and deposits in USD | Equity Axis [W, secondary] |
| De-dollarisation | RBZ dropped the fixed 2030 target and moved to a conditions-based mono-currency plan | Equity Axis, Feb 2026 [W] |

**Design implications:**
- **Multi-currency is a hard requirement.** USD and ZiG loans run side by side. 51.48% of the COMFI book is foreign currency [C]. The dual-currency regime could last for years, and currency policy has reversed before (bond notes, RTGS$). Money must be stored per currency and never silently converted [S].
- **High, volatile rates.** The loan engine must support flat and declining-balance interest, fees, insurance, and per-product APR disclosure. RBZ requires clear effective-rate disclosure [W, registercompany.co.zw; verify against the RBZ directive text].

---

## 3. Demand side: who needs credit

### 3.1 MSMEs (FinScope MSME Survey 2022, RBZ/FinMark) [C]

- **1.64m business owners** running **1.95m MSMEs**, employing ~1.7m people.
- **84% informal.** Only 6% are registered with the Companies Registry.
- Sector mix: **agriculture 39.2%** (~643k farmers), **wholesale/retail 37.3%** (~612k).
- Size: **81.4% are sole operators with no employees**, 14.8% have 1–5 employees.
- 40% banked, **75% use mobile money**, 3% financially excluded.
- **59% do not borrow.** Barriers: "don't qualify" 17%, fear of borrowing 15%, lack of collateral 11%.
- Only **21% keep up-to-date financial records** and 6% keep them electronically.
- ⚠️ The survey summary also reports "39% access formal bank credit". That conflicts with MSMEs receiving 6.38% of bank lending, so the figure probably uses a broad definition or a different base. **Do not quote it in pitches without reading the full report.** [data-quality flag]

**Implications:**
- The **mobile-money footprint (75%)** is the most widespread digital trace of informal businesses [S]. It is the best alternative-data source available. Access to it is the main constraint (see §6.3).
- **Record-keeping is weak (21%),** so scoring cannot depend on financial statements. The product should also *create* records (sales, stock, repayment behaviour) as a by-product of the lending relationship [S].
- **"Fear of borrowing" (15%) is a trust problem.** Transparent pricing, SMS/WhatsApp schedules, and sensible limits are product features as well as compliance items [S].

### 3.2 Smallholder farmers

- Tobacco: a record **357m kg** in the 2026 season, but prices fell from ~US$3.30 to **US$2.49/kg** [C, Xinhua Aug 2026]. Most smallholder tobacco is grown under **contract farming**, where the buyer supplies inputs on credit and recovers the cost at the auction floor [W, several press sources]. Press reports describe these contracts as "bondage" because of price-setting and debt carry-over [W, Global Press Journal 2025].
- IFAD SACP (May 2025): AFC Land & Development Bank / AFC Commercial Bank on-lend a credit line at **≤7% to end borrowers**. The main problems reported were **weak data systems** (the MIS database needed cleaning), weak record-keeping by producer groups, and appraisal through committees and business plans with **no credit scoring** [C].
- ZFU says **effective USD loan cost of 18–20%** once interest (~15%), arrangement fees (~3%) and insurance are added. It also reports banks disbursing agri loans in delayed instalments [C, ZFU on 2025 MPS].

**Implications:**
- Agricultural credit is **seasonal and linked to value chains.** Repayment comes in a lump at harvest, often deducted at the point of sale. The scoring and scheduling engines must support **bullet/balloon and harvest-linked schedules** and **third-party (off-taker) deductions** [S].
- Value-chain lead firms (contractors, agro-dealers, aggregators) already hold the most predictive data: past deliveries, yields, and input-repayment history. They are a strong **phase-2 customer segment** [S].

### 3.3 Informal traders

- 612k wholesale/retail MSMEs [C]. They deal in cash and mobile money, and their stock is their only collateral [S].
- The best predictors for this segment in other markets are cash-flow regularity, the lender's own repayment history, group or guarantor structures, and field-officer business verification [W, J-PAL review and industry practice].

---

## 4. Supply side: who lends

### 4.1 Microfinance sector, RBZ Quarterly Report, 31 March 2026 [C]

| Metric | Value | USD (implied) [S] |
|---|---|---|
| Credit-only MFIs (COMFIs) | **332** | |
| Deposit-taking MFIs (DTMFIs) | **7** | |
| Total loans | ZiG 7.51bn | ~US$297m |
| Total assets | ZiG 15.03bn | ~US$595m |
| Active loan clients | **552,542** (+30.82% q/q) | |
| Outstanding loans (count) | 594,059 | avg ~ZiG 12.6k ≈ **US$500** |
| Female clients | 246,683 (44.6%) | ZiG 2.23bn lent (~US$88m) |
| COMFI PAR>30 | **10.76%** (up from 10.52%) | |
| DTMFI NPL>90 | 7.63% (down from 8.50%) | |
| Productive vs consumptive | 65.96% / 34.04% | consumptive ~US$101m |
| COMFI foreign-currency loans | US$96.54m = 51.48% of COMFI book | |
| DTMFI sector mix | Trade & services 59.79%, individuals 16.39%, **agriculture 11.42%** | |
| ROA / ROE | 1.67% / 5.40% | |
| MFIs posting losses | **40** (insufficient scale) | |
| Undercapitalised | 15 COMFIs, 2 DTMFIs | |
| DTMFI deposit concentration | two institutions hold 86.3% of deposits | |

**What this tells us:**
- **Fragmentation.** 332 credit-only lenders share roughly US$300m, an average book of about US$0.5–0.9m each, with a long tail of very small players [S]. Most cannot afford an in-house data team, so they are natural SaaS buyers. They are also **price-sensitive** and some are near failure. Pricing and churn risk follow from that (see §9).
- **PAR>30 of 10.76% is the pain point to sell against.** A credible promise of cutting PAR by 2–3 points on a US$1m book is worth US$20–30k a year to one MFI [S, arithmetic]. That is the ROI story. Any claimed reduction must be proven with design partners and must not be asserted beforehand.
- **Agriculture is under-served.** It is 11.42% of the DTMFI book while agriculture is 24.8% of employment and 39.2% of MSMEs [S].
- **Scale economics hurt small MFIs** (40 loss-makers). Automation of origination, collections and reporting cuts cost per loan, which is a second ROI story besides credit quality [S].

### 4.2 Regulation of lenders

- **Microfinance Act [Ch. 24:29]**: RBZ (Registrar of Microfinance Institutions) licenses credit-only and deposit-taking MFIs [C].
- **Moneylending and Rates of Interest Act [Ch. 14:14]**: interest and in-duplum-type limits. Treasury cited it in the payroll-lending crackdown [C].
- Reporting: monthly and quarterly returns to RBZ [W, secondary source; get the exact return templates from design partners].
- Capital thresholds: a commercial site quotes US$25k (credit-only) and US$5m (deposit-taking). **Not verified against RBZ; treat as [?].**

### 4.3 Payroll (SSB) lending shock, Dec 2025 [C]

- Treasury withheld civil-servant loan remittances for about four months while it investigated. It found breaches of the 50%-of-net-salary deduction cap, with some deductions at 100% or more of pay. Remittances resumed for compliant institutions.
- **Implications [S]:** (1) MFIs have a live incentive to diversify away from payroll lending. (2) Affordability checks and deduction caps have become an enforcement priority, so the platform should enforce a **configurable debt-service-to-income cap (default 50%)** and log it for audit. (3) Buyers will respond to a pitch framed around compliance.

---

## 5. Credit infrastructure (the "rails")

| Rail | Status | Relevance | Label |
|---|---|---|---|
| **RBZ Credit Registry** | Operational; banks and MFIs participate; pricing policy (2017) for bank and non-bank users | Pull and report data for formal borrowers | [C] |
| **Private credit bureaus** | XDS Zimbabwe, FinCheck (ex-D&B/TransUnion), Portcullis/FCB are RBZ-registered | Bureau reports and scores; XDS reports supporting agri lending | [C]/[W] |
| **Bureau coverage** | ~50% of adults (World Bank Doing Business, 2019; stale) | Coverage skews to formally employed borrowers | [C, dated] |
| **Legal basis for bureaus** | Banking Act s.31B. Nobody may provide credit reference services unless registered with RBZ | **Critical constraint on pooling data across lenders** (see §8) | [C, IR Global] |
| **Collateral Registry** | RBZ online system under the Movable Property Security Interests Act [Ch. 14:35]. Registers security over equipment, inventory, receivables, farm products, vehicles; debtor consent required; searches free for registered users; available 24/7 | Lets MFIs secure stock and equipment loans. **No public API found**, so v1 integration means storing references by hand | [C] |
| **Mobile money** | EcoCash dominant (company claims >86% share, 2025). Competitors: InnBucks, OneMoney, O'mari, Mukuru, TeleCash | Main disbursement and collection rail and the main alternative-data trace | [W, company self-report] |
| **EcoCash Open API** | Developer portal lists C2B, **B2C disbursement**, refunds, transaction lookup, sandbox | Direct disbursement and collection. **Gives no access to a borrower's statement history** | [C] |
| **Paynow** | Aggregator for EcoCash, OneMoney, ZimSwitch, Visa/MC; Node/.NET SDKs; express checkout | Fastest way to add multi-rail collections | [C] |
| **Digital KYC** | Smile ID and others support Zimbabwe ID, passport and driver's licence document checks with selfie liveness. **No public government-registry lookup confirmed** | Document plus liveness KYC is feasible; registry-grade ID verification is not | [C/W] |
| **Fintech sandbox** | RBZ Fintech Regulatory Sandbox (guidelines 2021; portal frs.rbz.co.zw) | Route for any novel data-sharing or scoring model that needs a regulatory view | [C] |

---

## 6. Alternative data and scoring evidence

### 6.1 What the evidence supports
- Alternative data (mobile phone and digital footprints, transaction data) **improves prediction over bureau-only models** and **can extend credit to people with no history**. Sources: Berg et al. 2019, Björkegren & Grissen 2019, Agarwal et al. 2023, as summarised in the J-PAL review [C].
- J-PAL's own caveat: evidence is **mostly for consumption loans**, and **no randomised evaluations** have tested alternative-data lending decisions [C].
- **Failure mode worth noting:** in rural Indonesia (Amartha), phone-bill and e-commerce data did *not* reveal repayment ability, because people changed SIMs often and shared phones [C]. Zimbabwe's rural areas probably have the same problem [W].
- The IFC 2026 report on alternative data and AI notes that **women perform as well as or better than men** under alternative-data models [C, IFC landing page].
- Psychometric screening (EFL, Arráiz/Bruhn/Stucchi, Peru) extended credit to thin-file entrepreneurs. From memory, it did so without raising default among the unbanked. I could not re-verify the paper text in this session [W].
- Vendors claim results (e.g. Indicina "15% decline in default rates" over 25k profiles) that are **not independently validated** [W].

### 6.2 What this means for the design
1. **Cold start is the central technical risk.** No Zimbabwean labelled dataset for informal-sector defaults exists in the public domain [S]. **Do not promise ML scoring at launch.** Start with an **expert scorecard + policy rules + affordability**, collect outcomes, and move to statistical models once each segment has enough "bad" outcomes (rule of thumb: several hundred) [S].
2. **The lender's own repayment history is the most predictive data you will get** for repeat borrowers (behavioural scoring). The LMS is the scoring moat [S].
3. **Mobile-money cash flow** is the best new-borrower signal, but access runs through the borrower (see below).
4. **Rural segments need a different approach.** For farmers, use value-chain data (contract, deliveries, input repayment), group liability, and field verification in place of phone-based signals [S].

### 6.3 The data-access problem (weakest link in the whole thesis)
- **No open-banking or open-mobile-money data API** for statement history was found [W: absence of evidence]. The EcoCash Open API is for payments.
- Realistic ways in:
  1. **Borrower-supplied statements**: the borrower downloads or requests an EcoCash/InnBucks/bank statement (PDF or CSV) and uploads it with explicit consent. You parse it. *Risks:* forged PDFs (you need tamper checks), format changes, friction.
  2. **Data partnership with an MNO or wallet**: a consented statement or score-as-a-service. *Risk:* EcoCash's group has its own lending (Steward Bank/EcoCash KaShagi loans), so it may see you as a competitor. This is a slow business-development track.
  3. **Data you generate**: field-officer business verification, stock photos with GPS, sales diaries, group meeting attendance, repayment behaviour. Fully under your control.
  4. **Bureau pulls** (XDS/FinCheck/FCB) for borrowers who have a file.
- **Recommendation:** build (1), (3) and (4) in the MVP. Pursue (2) as a partnership only after you have traction.

---

## 7. Competitive landscape

| Player | Type | Zimbabwe presence | Strength | Gap vs our thesis | Label |
|---|---|---|---|---|---|
| **Musoni System** | Cloud core banking/LMS for MFIs, field app, open APIs | Live at **Qupa Microfinance** (2023) | Mature, microfinance-native | Generic scoring; not built around informal-sector scoring or local rails | [C] |
| **Lendsqr** | Nigerian LMS SaaS, low price | Markets a Zimbabwe landing page and provider directory | Cheap, fast to set up | Built for Nigerian data (BVN etc.); local rails and compliance uncertain | [C/W] |
| **Mambu, Turnkey Lender, timveroOS, CoBIS, OpenCBS/Mifos** | Global LMS/core | Unknown locally | Features | Expensive or generic; no local data layer | [W] |
| **XDS / FinCheck / FCB** | Bureaus | Local, registered | Legal right to pool data | Mostly cover formal borrowers; not workflow tools. **Potential partners, not enemies** | [C] |
| **EcoCash/Steward (KaShagi), InnBucks, bank apps** | Direct digital lenders | Local | Own the data | Lend on their own books; won't sell tools to MFIs | [C/W] |
| **Indicina, YADEM, CredoLab, Twolenders** | Scoring/decisioning APIs | Nigeria-focused; no Zimbabwe support found | Tech | Not localised; shows the model is being built elsewhere and could arrive | [C] |
| **Excel + WhatsApp + legacy desktop LMS** | Status quo | Widespread (assumed) | Free, familiar | Manual, error-prone, no scoring | [?] validate |

**Positioning:** *"The lending OS built for Zimbabwe's USD/ZiG, EcoCash-first, informal economy. It gets small MFIs lending safely to traders and farmers, and gets them paid back."*
Your moat is localisation (rails, currency, compliance, offline field work) plus accumulated repayment data. The algorithm is not the moat. **This moat is shallow in year 1.** Musoni or Lendsqr could add EcoCash integration. You win on focus, service, price, and speed of local iteration.

---

## 8. Legal and regulatory constraints on the platform

| Area | Requirement | Impact | Label |
|---|---|---|---|
| **Cyber and Data Protection Act [Ch. 12:07] + SI 155 of 2024** | Data controllers need a **POTRAZ licence**. Tiers by data subjects: T1 50–1,000 (US$50), **T2 1,001–100,000 (US$300)**, T3 100,001–500,000 (US$500), T4 >500,000 (US$2,500); US$30 application fee for T2–T4; valid 12 months. **DPO** must be appointed and certified (US$1,250 course for citizens). **Breach notice to POTRAZ within 24h**, to data subjects within 72h if high risk. Notify POTRAZ of any cross-border transfer | GhostGrid is at least a **data processor** for MFIs (the MFIs are controllers). It probably needs its own licence and a DPO. Cloud hosting outside Zimbabwe must be declared | [C, SI 155 text] |
| **Banking Act s.31B** | Credit reference services require RBZ registration | **Pooling borrower data across MFI tenants to produce shared scores or blacklists could make you an unregistered credit bureau.** v1 must keep each tenant's data isolated. Use shared data only through a registered bureau partnership or your own registration | [C] + legal opinion needed |
| **Microfinance Act / Moneylending Act** | Rate disclosure, deduction caps, fair collection | Enforce in product: APR disclosure, 50% DSR cap, audit logs of consent and communications | [C/W] |
| **AML/CFT (Money Laundering and Proceeds of Crime Act)** | KYC and record retention by lenders | KYC capture, document retention policy (secondary source cites 7 years, **verify**), sanctions/PEP screening hook | [W] |
| **Tax** | IMTT on transfers (2% USD / 1.5% ZiG per one secondary source); withholding on offshore digital services | Affects cost of cloud vendors and of disbursements. **Verify with a tax adviser** | [W/?] |
| **Company re-registration (COBE Act)** | One secondary source cites a deadline of 20 April 2026 | Check GhostGrid's company status | [?] |

**Must do before launch:** a written **legal opinion** on (a) whether the platform (tenant-isolated, or with any cross-tenant features) falls under s.31B, (b) processor versus controller status and POTRAZ licensing, (c) whether RBZ expects notification when MFIs use cloud or outsourced systems.

---

## 9. Market sizing (honest version)

Assumptions are marked [?] until validated in discovery.

| Approach | Calculation | Annual revenue ceiling |
|---|---|---|
| Per-institution subscription | 339 MFIs × ~45% addressable (active, tech-willing) ≈ 150 × US$250/month [?] | **≈ US$450k** at 100% share of the addressable market |
| Per active loan | 594k outstanding loans × US$0.40/loan/month [?] | ≈ US$2.85m at 100% share. At a realistic 10–20% share: **US$285–570k** |
| Volume-linked (bps of disbursement) | US$297m book, ~2 turns/yr ≈ US$600m disbursed × 0.5% [?] | ≈ US$3m at 100% share; 10–20% share: **US$300–600k** |

**Conclusion [S]:** A Zimbabwe MFI SaaS is a viable **small business**, probably US$0.3–0.6m ARR at maturity. It is not a venture-scale outcome by itself. Routes to scale:
1. **More segments in Zimbabwe:** agri value chains and contractors, SACCOs and ISALs, retailers and distributors offering stock credit (embedded finance), SME desks at banks and DFIs (AFC, SMEDCO, Empower Bank).
2. **Regional expansion:** Zambia, Malawi, Mozambique, Botswana. Similar MFI structures and mobile-money-driven. The architecture must keep country-specific rules in configuration, not in code.
3. **Data and credit-infrastructure revenue:** a licensed bureau partnership, portfolio analytics for DFIs and investors funding MFIs (they want PAR transparency).

---

## 10. Gap analysis: the problem the product actually solves

| # | Gap | Who feels it | Evidence | Product response |
|---|---|---|---|---|
| G1 | No way to underwrite thin-file informal/farm borrowers | MFIs, borrowers | 84% informal; 21% keep records; bureaus cover formal borrowers | Scorecard using cash flow, field verification, behaviour and group data, with reason codes |
| G2 | High PAR (10.76%) and manual collections | MFIs | RBZ Q1 2026 | Collections engine: early-warning, automated reminders, EcoCash/Paynow pay links, promise-to-pay tracking, field visit queues |
| G3 | High cost per loan and sub-scale MFIs (40 loss-making) | MFIs | RBZ Q1 2026 | Digital origination, offline field app, automated reporting |
| G4 | Payroll-lending compliance shock (DSR cap, rates) | Payroll MFIs | Treasury Dec 2025 | Affordability engine, rate disclosure, audit trail |
| G5 | USD/ZiG complexity | All | 51% FX book | Multi-currency ledger, never mixed |
| G6 | Seasonal agri repayment | Agri lenders, farmers | IFAD, ZFU | Harvest-linked schedules, off-taker deductions (phase 2) |
| G7 | Weak MIS and data quality at DFI credit lines | AFC, IFAD-type programmes | IFAD SACP | Portfolio reporting and audit exports for funders |
| G8 | Borrower fear and opacity | Borrowers | 15% "fear of borrowing" | Clear SMS/WhatsApp statements, APR disclosure, fair collections |
| G9 | Collateral registry underused | MFIs | No integration found | Track collateral and store registry references; API if RBZ offers one |

---

## 11. Key risks and assumptions to test first

| Risk | Severity | Test (in discovery, before building much) |
|---|---|---|
| MFIs won't pay enough, or churn when they fail | High | 15–20 MFI interviews; ask what they currently spend; get 3 signed paid pilots or LOIs with a price attached |
| No historical data to calibrate the scorecard | High | Ask design partners for 2–3 years of anonymised loan-level history under a data processing agreement |
| Borrower statement upload is too much friction or fraud-prone | High | Pilot with 50 borrowers; measure completion rate and tampering |
| Legal classification as a credit bureau | High | Legal opinion before any cross-tenant data feature |
| Incumbent LMS adds EcoCash and a scorecard | Medium | Speed plus service; lock in with integrations and reports MFIs rely on |
| Currency policy shock | Medium | Currency-agnostic ledger; configurable products |
| Solo-developer bandwidth | High | Strict MVP scope (see 04-PLAN); modular monolith; no microservices |
| Harm to borrowers (over-indebtedness, abusive collections; Kenya's digital-credit experience) | Medium–High | DSR caps, collection-conduct rules, complaint logging in product |

---

## 12. Sources

Primary and authoritative:
- RBZ, *Quarterly Microfinance Report, 31 March 2026*: https://www.rbz.co.zw/documents/bank_sup/MFIs_Quarterly_Reports/2026/FINAL_Cover_-_Microfinance_Quarterly_Industry_Report_31_March_2026.pdf
- RBZ MFI quarterly reports index: https://www.rbz.co.zw/index.php/publications-notices/publications/quarterly-reports-mfis
- RBZ Credit Registry: https://www.rbz.co.zw/index.php/financial-stability/credit-registry
- RBZ Collateral Registry FAQ: https://collateralregistry.rbz.co.zw/Home/Faq
- RBZ Fintech Regulatory Sandbox: https://frs.rbz.co.zw/
- ZIMSTAT, *Q2 2025 QLFS presentation*: https://www.zimstat.co.zw/wp-content/uploads/Macro/Labor-force/2025/Q2_2025_QLFS_PRESENTATION_19072025.pdf
- FinScope MSME Survey Zimbabwe 2022: https://finmark.org.za/Publications/FinScope_MSME_Survey_Zimbabwe2022_findings.pdf
- SI 155 of 2024 (Cyber and Data Protection Licensing Regulations): https://www.veritaszim.net/sites/veritas_d/files/SI%202024-155%20Cyber%20and%20Data%20Protection%20(Licensing%20of%20Data%20Controllers%20and%20Appointment%20of%20Data%20Protection%20Officers)%20Regulations,%202024.pdf
- Movable Property Security Interests Act [Ch. 14:35]: https://zimlii.org/akn/zw/act/2017/9/eng@2016-12-31/source.pdf
- IFAD SACP Supervision Report, May 2025: https://www.ifad.org/documents/48415603/50528542/ZWE_2000002341_SUPERVISION_REPORT_MAY_2025_0014-152142496-1272.pdf
- EcoCash Developer Portal: https://developers.ecocash.co.zw/services
- Paynow Developer Hub: https://developers.paynow.co.zw/docs/express_checkout_transactions.html
- J-PAL, *Innovative Credit Scoring for MSMEs*: https://www.povertyactionlab.org/sites/default/files/review-paper/Innovative%20credit%20scoring_Unlocking%20financial%20opportunities%20for%20micro,%20small,%20and%20medium%20enterprises%20.pdf
- IFC 2026, *Cracking the Credit Code*: https://www.ifc.org/en/insights-reports/2026/cracking-the-credit-code-alternative-data-and-ai-for-financial-inclusion

Secondary (lower confidence):
- IR Global, *Credit Bureau Legal Framework in Zimbabwe*: https://irglobal.com/article/credit-bureau-legal-framework-in-zimbabwe/
- DLA Piper Africa, *Quick-Start Guide to Zimbabwe's Data Protection Regulations*: https://www.dlapiperafrica.com/en/zimbabwe/insights/2024/A-Quick-Start-Guide-to-Zimbabwes-Data-Protection-Regulations
- ZimLive, *Treasury admits withholding civil servants' loan repayments* (Dec 2025): https://www.zimlive.com/treasury-admits-withholding-civil-servants-loan-repayments/
- NewsDay (Dec 2025): https://www.newsday.co.zw/local-news/article/200050032/government-withholds-civil-servants-loan-remittances-probes-illegal-interest-rates
- ZFU analysis of 2025 MPS: https://zfu.org.zw/news/zimbabwe-farmers-union-2025-monitory-policy-statement-analysis
- Lucent, *Guide to 2026 RBZ MPS*: https://lucent.co.zw/business/steadying-the-ship-guide-to-the-2026-rbz-monetary-policy-statement/
- Equity Axis, *RBZ drops 2030 de-dollarisation target*: https://www.equityaxis.net/post/18783/2026/2/rbz-drops-2030-de-dollarisation-target-adopts-conditions-based-mono-currency-plan
- Xinhua, *2026 tobacco season*: https://english.news.cn/20260807/7629a0d1fbda4e0fbc2d1be20d1b8900/c.html
- Global Press Journal, *Contract tobacco farming*: https://globalpressjournal.com/africa/zimbabwe/inside-bondage-zimbabwes-contract-tobacco-farming/
- EcoCash, *market leadership* (self-reported): https://ecocash.co.zw/2025/04/09/ecocash-maintains-market-leadership-amid-rising-competition/
- Musoni, *Qupa Microfinance go-live*: https://musonisystem.com/qupa-microfinance-zimbabwe-next-level-banking-with-musoni-system/
- Lendsqr Zimbabwe providers: https://blog.lendsqr.com/key-providers-for-lenders-in-zimbabwe-credit-bureaus-credit-scoring-and-payments-providers/
- Smile ID Zimbabwe: https://smile.id/countries/zimbabwe
- Indicina: https://www.future.africa/news-insights/indicina-is-building-africas-credit-infrastructure ; YADEM: https://yadem.co/
- IndexMundi (World Bank data), bureau coverage: https://www.indexmundi.com/facts/zimbabwe/indicator/IC.CRD.PRVT.ZS
- registercompany.co.zw MFI guide (**unverified capital figures**): https://registercompany.co.zw/start-business/microfinance-guide
- Tech In Africa 2026 regulations (**low confidence; verify each claim**): https://www.techinafrica.com/zimbabwe-new-tech-regulations-changes-crypto-mobile-money-startups-2026/
