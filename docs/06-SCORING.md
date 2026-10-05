# 06 — Credit Scoring & Decisioning Methodology

**Principle:** Be honest about the cold start. At launch there is **no labelled Zimbabwean informal-sector default data**, so any "AI score" would be either fiction or a model trained elsewhere that does not transfer. The system is therefore built in layers. The early layers work without data. Each later layer switches on only when enough outcome data exists to validate it.

---

## 1. Decision pipeline

```
Application
  │
  ├─ 0. Consent gate ─────────────── no consent for a purpose → skip that data source (or stop)
  ├─ 1. Identity & fraud checks ──── KYC doc/liveness, duplicate borrower, statement tamper flags, velocity rules
  ├─ 2. Policy knock-outs ────────── hard rules (age, active loan in arrears, bureau adverse, product eligibility)
  ├─ 3. Affordability ────────────── net income estimate → max instalment at DSR cap → max amount
  ├─ 4. Risk score ───────────────── scorecard (expert → statistical → ML) → score 300–850 → band A–E
  ├─ 5. Limit & pricing ──────────── min(requested, affordability max, band limit, product max)
  └─ 6. Recommendation ───────────── approve / refer / decline + reason codes → human decision (override logged)
```

Every step writes structured output into `score_runs`, so any decision can be reproduced exactly (same inputs + same scorecard version = same output).

## 2. Layer 1: Identity and fraud

| Check | Rule (default, configurable) | Action |
|---|---|---|
| Duplicate national ID in tenant | Active loan exists | Knock-out unless product allows concurrent loans |
| Phone number reused across ≥3 borrowers | — | Refer + flag |
| KYC document check | fail | Knock-out; review for "review" |
| Liveness / face match | fail | Knock-out |
| Statement tamper flags | any "high" flag (balance discontinuity, PDF producer mismatch, edited metadata) | Ignore statement features + refer |
| Application velocity | >2 applications in 30 days after decline | Refer |
| GPS of business photo vs declared location | >2 km apart | Refer + flag |

## 3. Layer 2: Policy rules (examples)

- Age 18–70 at maturity
- Business operating ≥ 6 months (informal trader product)
- No loan with this lender currently > 30 DPD
- Bureau: no written-off accounts in 24 months (if a bureau report exists)
- Max 1 active loan per product unless graduated (repeat borrower with ≥2 clean cycles)
- Group product: group has ≥5 members, meets regularly, all members KYC-verified

Rules are data (JSON DSL evaluated in the core API, not in code):
```json
{ "id": "CURRENT_ARREARS", "when": "internal.current_arrears == true", "outcome": "decline", "reason": "ADVERSE_CREDIT_HISTORY" }
```

**Implemented (S6)** in `packages/scoring/src/policy.ts`:
- `when` is parsed by a small recursive-descent parser (never `eval`): `== != < <= > >=`, `in [..]`, `and`, `or`, `not`, parentheses, numbers, strings, `true/false/null`. Max 300 characters. Every identifier must be a known fact (`FACT_TYPES`); a typo is refused when the product is saved (422, path `policy.rules.N.when`).
- Ordering comparisons on a missing (`null`) fact are false, so a rule never fires on missing data by accident.
- Outcome: any fired `decline` → decline; else any fired `refer` → refer; else pass. Policy only makes the scorecard's recommendation stricter; a decline sets the limit to 0.
- Platform defaults (`DEFAULT_POLICY_RULES`) run before the product's own rules (`policy.rules`, max 20): age 18–70 at maturity, ≥6 months trading for informal traders, current arrears, bureau write-off (only with bureau consent), failed KYC, phone shared by ≥3 borrowers (refer), possible duplicate (refer), >2 declines in 30 days (refer). Thresholds are starting points to calibrate with partners.
- Until loans exist (S8), `internal.current_arrears` comes from the officer's "history with us" answer, and `bureau.status` from the officer's bureau answer. Max-active-loans and group rules come with loans and groups.
- Each score run stores the rules and facts with its encrypted inputs, plus each rule's result and the facts it read. `GET /applications/{id}/replay` re-runs scorecard + policy from the stored copy, so a later product rule change does not alter a replay.

## 4. Layer 3: Affordability

The component most defensible under current regulatory attention (Treasury's 50% deduction-cap enforcement).

```
estimated_net_monthly_income = weighted_estimate(
    statement_avg_monthly_net_inflow   (weight 0.5 if statement available & clean),
    field_verified_income              (daily_sales × trading_days × margin_by_sector, weight 0.3),
    declared_income × haircut          (0.5 haircut, weight 0.2)
)  -- weights renormalised over available sources

existing_obligations = internal loans + bureau-reported instalments + declared informal debts
max_installment      = estimated_net_monthly_income × DSR_CAP (default 0.50; tenant-configurable, never above 0.50 for salary-backed)
                       − existing_obligations
max_amount           = PV(max_installment, product rate, term)   -- via loan-engine
```

- **Sector gross margins** (default table, to be calibrated with design partners): vegetables/fruit 20%, groceries 15%, clothing 30%, salon 50%, transport 35%. These are **[?] placeholders**.
- **Seasonal/agri:** income for the season = expected yield × hectares × conservative price (e.g. tobacco at a low percentile of recent seasons, since the 2026 average fell to ~US$2.49/kg), minus input costs and off-taker deductions. Repayment capacity is assessed against the harvest date, not monthly income.

## 5. Layer 4: Risk scorecard

### 5.1 Phase A: expert scorecard (launch)

A points-based scorecard designed with design-partner credit managers. Points add up to a raw score, which is linearly mapped to 300–850.

| Factor | Attribute bins → points (illustrative, calibrate in workshops) | Data source |
|---|---|---|
| Business tenure | <6m: 0 · 6–12m: 10 · 1–3y: 25 · >3y: 35 | Field |
| Premises | mobile: 5 · market stall: 15 · rented shop: 25 · owned shop: 30 | Field (photo) |
| Inflow stability (CV of monthly inflows) | >0.8: 0 · 0.5–0.8: 15 · 0.3–0.5: 30 · <0.3: 40 | Statement |
| Active transaction days / month | <5: 0 · 5–12: 15 · 13–20: 25 · >20: 35 | Statement |
| Lowest balance / average inflow | <2%: 0 · 2–10%: 10 · >10%: 20 | Statement |
| Betting/gambling outflow share | >10%: −30 · 3–10%: −10 · <3%: 0 | Statement |
| Existing loan-app repayments detected | pays regularly: +10 · reversals/failed: −20 | Statement |
| Internal history (repeat) | none: 0 · 1 clean cycle: 30 · 2+ clean: 50 · any 30+ DPD: −40 | Internal |
| Bureau | no file: 0 (neutral, **not negative**) · clean: 20 · adverse (not knocked out): −30 | Bureau |
| Group/guarantor | none: 0 · guarantor verified: 10 · group joint liability: 15 | Application |
| Loan size / monthly income | >1.5: −20 · 0.75–1.5: 0 · <0.75: 10 | Derived |
| Field officer assessment (structured, 5 questions) | 0–25 | Field |

**Rules for the expert scorecard:**
- **Protected or proxy attributes are never used:** gender, religion, ethnicity, tribe, political affiliation, marital status. Age only as a policy boundary. Home district is not a feature (proxy risk). Gender is stored **only** for fairness monitoring.
- **Thin file ≠ bad.** "No bureau file" and "no statement" are neutral. The applicant can still qualify on field data and affordability (at lower limits).
- **Bands:** A ≥ 700, B 640–699, C 580–639, D 520–579, E < 520. Default policy: A/B approve, C approve with lower limit or refer, D refer, E decline. Initial limits per band come from product policy.
- **Reason codes:** the 3 factors with the largest shortfall from their maximum points, mapped to human-readable text (e.g. `LOW_INFLOW_STABILITY` → "Your income varies a lot month to month").

### 5.2 Phase B: statistical scorecard (logistic regression with WoE)

**Switch-on criteria (per segment):** ≥ 300 "bad" outcomes **and** ≥ 1,500 total matured/observed loans, with at least 6 months of performance window. Do not switch before this. With less data, re-weight the expert scorecard using simple bad-rate-by-bin analysis instead.

- **Target definition:** bad = ever 60+ DPD within 6 months of disbursement (for short loans: 30+ DPD or not repaid 30 days after maturity). Agree the definition with partners and keep it stable.
- **Bootstrap option:** a design partner's anonymised 2–3-year historical loan book. Useful for application features that exist in their records (amount, term, sector, repeat status, branch type). It will **not** contain statement features, so treat such a model as partial.
- Method: binning → Weight of Evidence → IV screening (drop IV < 0.02, investigate IV > 0.5 for leakage) → logistic regression → points scaling (PDO = 20, base 600 at odds 50:1) → reason codes from per-feature point deficits.
- **Reject inference:** declined applicants have no outcome. Use (a) a small **randomised "exploration" approval band** (e.g. 2–5% of D-band applications approved at minimum amount, with the partner's written consent), and/or (b) parcelling. Without this, the model learns only from people you already approved (selection bias).
- **Validation:** out-of-time holdout. Metrics: Gini/AUC, KS, calibration (predicted vs actual PD by decile), stability (PSI < 0.1 good, 0.1–0.25 watch, > 0.25 rebuild). Target: Gini ≥ 0.35 (typical usable range for thin-file retail; **not a guarantee**).

### 5.3 Phase C: ML (gradient boosting), only when it beats Phase B
- LightGBM with **monotonic constraints** on features where direction is known (e.g. more tenure → less risk), which keeps it explainable and defensible.
- SHAP values → reason codes.
- Must beat the logistic champion on out-of-time Gini by a meaningful margin (≥ 3 points) **and** pass fairness checks. Otherwise keep the simpler model.
- Run as a **challenger** (shadow-scored, not used for decisions) for ≥ 2 months before promotion.

### 5.4 Behavioural score (repeat borrowers), the highest-value model
Features from the lender's own data: days-late distribution per instalment, early payment ratio, PTP kept ratio, payment channel consistency, cycle count, growth in loan size. Used for automatic top-up offers and limit increases. Expected to be the strongest predictor [W, industry norm].

## 6. Statement analyser (Python service)

**Pipeline:** PDF/CSV → format detection (per-source parser plugins: `ecocash_v1`, `innbucks_v1`, `cbz_v1` ...) → transaction extraction (pdfplumber tables, fallback text regex) → **tamper checks** → categorisation → feature computation.

**Tamper checks:**
- Running-balance continuity: `balance[i] = balance[i-1] ± amount[i]` within tolerance
- PDF metadata: producer/creator matches the known issuer template; modification date vs creation date
- Font/layout fingerprint vs known template
- Duplicate transaction IDs; round-number anomalies
- Period coverage gaps

**Categorisation (rule-based first):** keyword and counterparty-pattern rules → `p2p_in`, `p2p_out`, `merchant_pay`, `cash_in`, `cash_out`, `airtime_data`, `utility`, `betting`, `loan_disbursement`, `loan_repayment`, `salary`, `fees`, `unknown`. Keep the rule list per source in versioned config.

**Features (monthly aggregates over up to 6 months):**
`avg_monthly_inflow`, `median_monthly_inflow`, `inflow_cv`, `inflow_trend_slope`, `active_days_per_month`, `unique_payers_count` (hashed), `top_payer_share` (concentration), `avg_eod_balance`, `min_balance_ratio`, `cash_out_ratio`, `betting_outflow_share`, `airtime_spend`, `loan_inflows_count`, `loan_repayment_regularity`, `failed_or_reversed_count`, `months_covered`.

**Implemented (S7):**
- `services/scoring` (Python) only extracts: PDF → rows `{date, time, description, amount, balance, reference}` plus document checks (`editing_software`, `pdf_producer_mismatch`, `edited_metadata`, `incremental_update`, `font_anomaly`, `duplicate_reference`). Parsers: `ecocash` 1.0.0 and `generic_table` 1.0.0. See `services/scoring/README.md`.
- Categorisation, balance continuity (`balance_discontinuity` at ≥2 breaks), quality and features run in the core API with `packages/scoring/src/statement.ts`, the same code the scorecard uses, instead of a second implementation in Python. Categories are the scorecard's (`business_in`, `supplier`, ...), not the list above.
- Issuers sometimes print a transaction's fee and tax lines out of posting order (seen on a real EcoCash statement). Rows with the same timestamp are reordered to the order their balances chain; amounts are never changed. Without this, a genuine statement showed 3 balance breaks and would have been flagged as edited.
- Accuracy on real statements (kept outside the repo): one EcoCash statement, 10 pages, 207 rows: every dated line read, 0 skipped, 100% running-balance continuity, closing balance equals the printed current balance, no tamper flags. Re-saved and editor-saved copies were flagged; a copy with an amount edited in place kept its metadata but broke the running balance twice. Ground-truth CSVs are still needed to state field-level accuracy (the ≥95% target), and a second format.
- EcoCash "Merchant to Subscriber" credits are not classified yet (46% of money in on the sample), so the statement is rated "fair" and they are not counted as income. Confirm what they are before adding a rule (in both packages/scoring and LendGrid-demo).

**Known limitations (tell customers plainly):**
- Many informal traders are cash-heavy, so mobile-money inflow understates income. That is why field verification carries weight.
- A shared phone or wallet (spouse or family) mixes household and business flows.
- Statement formats change without notice. Monitor parse-failure rate per source and alert.

## 7. Agri segment specifics (M2)
- Features: hectares, crop, irrigation, years farming, historical yields and deliveries (from off-taker records where shared), input-loan repayment history, group membership, extension-officer rating, distance to market.
- External (later): rainfall and NDVI satellite indices per ward (e.g. CHIRPS rainfall, Sentinel-2 NDVI; both open data) as **portfolio-level** risk signals, not individual decline reasons.
- Repayment: harvest-linked bullet; the off-taker deduction reconciles against the auction/delivery statement.

## 8. Governance, fairness and model risk

| Control | Detail |
|---|---|
| Model inventory | Each scorecard version: owner, segment, data window, metrics, approval date, approver (tenant credit committee) |
| Change control | New version = new row; draft → challenger → champion requires tenant approval in the UI (logged) |
| Monitoring (monthly job) | PSI on score and top features; approval rate; bad rate by band (early read at 30 DPD); override rate (> 20% signals the model is not trusted or not fit) |
| Fairness | Approval rate and average limit by gender at equal band; four-fifths rule as an alert threshold; review any feature correlating strongly with gender or region |
| Explainability | Every decline has ≥1 reason code in plain language, available to the borrower on request |
| Human in the loop | Model recommends; people decide. Auto-approval only for repeat A-band top-ups under a tenant-set amount (M2) |
| Data minimisation | Store features and hashed counterparties. Raw statement text encrypted with a retention limit (e.g. 24 months after loan closure, subject to AML rules, **verify**) |
| Tenant isolation | Models train on **one tenant's data only** unless there is a legal basis for pooling (see 01-RESEARCH §8). A platform "starter" expert scorecard is fine: it contains no borrower data |

## 9. Scoring service API (internal)

```
POST /v1/statements/parse
  { tenant_id, statement_id, file_url (pre-signed), source_hint }
→ { parse_status, parser_version, period, currency, transactions:[...], tamper_flags:[...], features:{...} }

POST /v1/score
  { tenant_id, application_id, scorecard: {id, version, type, definition|artefact_uri}, features:{...} }
→ { score, band, pd_estimate|null, points_breakdown:{feature: points}, reason_codes:[...], service_version, latency_ms }

GET  /v1/health
```
The service is **stateless**. It never reads the main database. The core API sends everything it needs, which keeps it simple to test and secure.
