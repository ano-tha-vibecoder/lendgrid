# Runbook: incident response

This covers outages and personal-data breaches. Breach deadlines come from the Cyber and Data Protection Act and SI 155 of 2024. **Confirm them with counsel** (docs/08 §A). The MFI is the controller: our job is to tell it fast enough that it can meet its own deadline.

## Severity

| Sev | Examples | Response |
|---|---|---|
| 1 | Suspected personal-data breach; cross-tenant data visible; wrong money postings; prod down | Now, any hour |
| 2 | One feature broken for all tenants; backups failing; readiness flapping | Same business day |
| 3 | Degraded but working | Next sprint |

## First hour (any Sev 1)

1. **Open an incident log** (time-stamped notes: what you saw, what you did). Every later notice is built from it.
2. **Contain:** stop the bleeding without destroying evidence. Options: `docker compose stop api`; suspend a tenant (`tenants.status = 'suspended'`; logins and refreshes then fail with `TENANT_SUSPENDED`); revoke sessions (`UPDATE sessions SET revoked_at = now() WHERE ...`); rotate `JWT_SECRET` to kill all access tokens.
3. **Preserve:** `pg_dump` the current state, and save container logs (`docker compose logs --since 72h > incident-<date>.log`). Logs are redacted JSON, so they are safe to share with counsel. Each API line has a `requestId`. Caddy sets it, and the API logs it and returns it in the `X-Request-Id` header, so a user's screenshot of a response can be matched to its log lines.
4. **Scope it:** which tenants, which data subjects, which data. `audit_log` holds every login, failure, decision and PII read (`actor_id`, `ip`, `at`).

## Personal-data breach clock

| Deadline (from awareness) | Who | What |
|---|---|---|
| **< 24 h**, as soon as practicable | Each affected MFI (controller) | What happened, data categories, approximate numbers, containment, contact person. The DPA promises them this inside 24h |
| **24 h** | POTRAZ (by the controller; we support with facts) | Breach notification |
| **72 h** if high risk | Affected borrowers (by the controller) | Plain-language notice in EN/SN/ND |

Don't wait for certainty before telling the MFI: send what you know and update it.

Each MFI's DPO records the incident under **Privacy → Breaches** in LendGrid as soon as it is known. The register counts these deadlines from detection, warns when they are close or missed, and keeps the record once closed (`docs/10-DATA-PROTECTION.md` §3).

## Afterwards

- A blameless post-mortem within 5 working days: timeline, root cause, what made it worse, and actions with owners.
- A regression test for the cause (e.g. an RLS case in `packages/db/test/rls.spec.ts`).
- Update this runbook if any step was wrong or missing.
