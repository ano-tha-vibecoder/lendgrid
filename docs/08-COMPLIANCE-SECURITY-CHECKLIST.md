# 08 — Compliance & Security Checklist

I am not a lawyer. Treat this as a working checklist to take to a Zimbabwean legal adviser, not as legal advice. Items marked **[verify]** come from secondary sources.

## A. Data protection (Cyber and Data Protection Act [Ch. 12:07] + SI 155 of 2024)
- [ ] Decide and document roles: MFI = controller; GhostGrid = processor (and controller for its own staff/customer data). Confirm with counsel whether processors must hold a POTRAZ licence
- [ ] POTRAZ licence at the right tier (by data subjects), renewed every 12 months; apply ≥ 3 months before expiry
- [ ] DPO appointed, POTRAZ notified (Form DP2), certification course completed
- [ ] Data Processing Agreement template: purpose limitation, sub-processors list (cloud, SMS, KYC vendor), security measures, breach notice to the controller within **< 24h** (so the controller can meet the 24h POTRAZ deadline), return/deletion on termination, audit rights
- [ ] Cross-border transfer notification (if hosted outside ZW; also for KYC vendor processing abroad)
- [ ] Consent texts per purpose (processing, bureau check, statement analysis, bureau reporting, marketing) in EN/SN/ND; versioned; evidence stored
- [ ] Privacy notice template for MFIs to give borrowers
- [ ] Data subject rights workflow: access, rectification, objection, erasure (balanced against AML retention). *Tooling built (docs/10): request register with deadlines and an audited access export; erasure not built; response deadline still to confirm.*
- [ ] Retention schedule: KYC and transaction records (AML period **[verify]**: 5 vs 7 years), statements raw text, photos, audit logs
- [ ] Breach runbook: detect → contain → assess → notify POTRAZ within 24h → data subjects within 72h if high risk → post-mortem. *Breach register with deadline warnings built (docs/10 §3); deadlines still to confirm.*
- [ ] Records of processing activities (ROPA). *Generated draft built (Privacy → Record of processing); needs DPO and counsel review.*
- [ ] DPIA (data protection impact assessment) for scoring and statement analysis (high-risk profiling)

## B. Credit and lending regulation
- [ ] Legal opinion on Banking Act s.31B: platform does **not** provide credit reference services across lenders in v1
- [ ] Product configuration enforces APR/total-cost disclosure (key-facts statement)
- [ ] DSR cap (default 50%) enforced and logged; overrides require permission + reason
- [ ] Penalty caps configurable per Moneylending and Rates of Interest Act (in-duplum-type limit: **[verify] exact rule**)
- [ ] Collections conduct: contact hours, frequency caps, no third-party disclosure, no threats; complaint log
- [ ] RBZ return extracts validated with partner compliance officers
- [ ] Ask RBZ/partners whether the use of a cloud LMS requires RBZ notification or approval (outsourcing guidance) **[verify]**
- [ ] If introducing novel data-sharing: consider the RBZ Fintech Regulatory Sandbox

## C. AML/CFT
- [ ] KYC data captured per the MFI's AML programme (the MFI remains the accountable institution)
- [ ] Sanctions/PEP screening hook (vendor) for M2
- [ ] Suspicious-activity flags exported to the MFI's compliance officer (the platform does not file STRs itself)

## D. Security (target: OWASP ASVS Level 2)
- [x] TLS everywhere; HSTS; secure cookies; CSP on web (Caddy TLS + HSTS, nonce CSP in `apps/web/src/middleware.ts`)
- [ ] argon2id; TOTP 2FA for privileged roles; lockout and rate limits; session revocation
- [x] RBAC + approval limits + maker-checker enforced server-side
- [x] Postgres RLS on all tenant tables + CI isolation test
- [ ] Field-level encryption (ID, account numbers, statement text); blind indexes for search
- [x] Secrets in a manager; no secrets in repo (gitleaks in CI)
- [ ] Dependency and SAST scanning (Renovate, npm audit, pip-audit, Semgrep): pnpm audit, pip-audit and a ZAP baseline run in CI; Semgrep still open (docs/security/review-2026-10.md)
- [ ] File upload hardening: size/MIME limits, AV scan, private bucket, short signed URLs
- [x] Webhook signature verification + replay protection
- [x] Audit log append-only; PII access logged
- [ ] Backups with PITR; restore tested monthly; RPO ≤ 15 min, RTO ≤ 4 h (M1 target)
- [ ] Field app: encrypted local DB, app lock, remote wipe, jailbreak/root detection (M2)
- [ ] External pentest before tenant #2; annually after
- [ ] Vendor due diligence for SMS, KYC and cloud providers

## E. Fairness and responsible lending
- [ ] No protected or proxy attributes in scorecards (gender stored only for monitoring)
- [ ] Monthly fairness report (approval rate/limit parity at equal band)
- [ ] Reason codes for every decline, available to the borrower
- [ ] Human decision on all first-time loans; auto-approval only for repeat top-ups under a cap
- [ ] Over-indebtedness guard: max concurrent loans, DSR cap, bureau obligations included where available
