# LendGrid: Documentation Pack

*A lending operating system with thin-file credit scoring for Zimbabwean microlenders. A GhostGrid Technologies product (working title).*

## Read in this order

| # | Doc | What it answers |
|---|---|---|
| 01 | [RESEARCH](01-RESEARCH.md) | What the landscape looks like, where the gap is, how big the market is (honestly), and what could kill this |
| 02 | [PRODUCT](02-PRODUCT.md) | Who it's for, what the MVP does, what it doesn't, pricing hypotheses, success metrics |
| 03 | [ARCHITECTURE](03-ARCHITECTURE.md) | Stack, modules, multi-tenancy, ledger, offline sync, security, ADRs |
| 04 | [PLAN](04-PLAN.md) | Discovery → MVP sprints → pilot → expansion; GTM; budget; risks |
| 05 | [DATA MODEL](05-DATA-MODEL.md) | PostgreSQL schema with RLS |
| 06 | [SCORING](06-SCORING.md) | Decision pipeline, expert → statistical → ML scorecards, statement analyser, fairness |
| 07 | [API SPEC](07-API-SPEC.md) | REST contract, sync protocol, webhooks |
| 08 | [COMPLIANCE & SECURITY](08-COMPLIANCE-SECURITY-CHECKLIST.md) | POTRAZ/SI 155, RBZ, AML, OWASP checklist |
| 09 | [FRAUD CHECKS](09-FRAUD-CHECKS.md) | Phase 1 rule-based fraud flags, review workflow, what is deliberately not built |
| 10 | [DATA PROTECTION](10-DATA-PROTECTION.md) | Data subject requests, access export, breach register, record of processing, what erasure still needs |
| 11 | [INSTANT DECISIONS AND DOCUMENTS](11-INSTANT-DECISIONS-AND-DOCUMENTS.md) | Per-product instant approve/decline rule, ID and payslip reading, the reader interface and its settings |
| — | [Runbooks](runbooks/) | [Deploy](runbooks/deploy.md), [backup and restore](runbooks/backup-restore.md), [incident response](runbooks/incident-response.md), [go-live](runbooks/go-live.md), payouts, repayments, collections, reporting |
| — | [Training](training/) | One guide per role, with practice tasks |
| — | [Security review](security/review-2026-10.md) | Pre-pilot review, findings and automated checks |
| — | [CLAUDE.md](CLAUDE.md) | Instructions for an AI coding agent working in the repo |

## The five decisions that matter most
1. **Sell a workflow (LMS + origination + collections), with scoring inside.** A stand-alone score has no data behind it and no buyer.
2. **Expert scorecard + affordability at launch; ML only after ~300 bads per segment.** No fake AI.
3. **Strict tenant isolation.** Cross-lender data pooling may require RBZ credit-bureau registration.
4. **Double-entry, multi-currency (USD/ZiG) ledger from day one.** Money bugs kill trust instantly.
5. **Discovery before code.** 3 signed design partners and one historical dataset are the gate to full build.

## Moving these into the repo
Copy this folder to `lendgrid/docs/`, put `CLAUDE.md` at the repo root, and create `docs/adr/` for full ADRs.
