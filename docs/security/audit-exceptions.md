# Dependency audit exceptions

`pnpm audit --prod --audit-level high` gates CI. Advisories listed here are ignored via `pnpm.auditConfig.ignoreGhsas` in the root `package.json`. Every entry needs a reason and a review date; remove it as soon as a fixed version is available. Dependabot opens the upgrade PRs.

| Advisory | Package | Path | Why it is accepted | Review |
|---|---|---|---|---|
| GHSA-vcc3-ghjq-m6fr (moderate) | decode-uri-component ≤0.4.2 | `expo-router` → `query-string@7` | See below. | 2027-01-08 |
| GHSA-qr28-fpjm-wq7f (high) | decode-uri-component ≤0.5.0 | `expo-router` → `query-string@7` | See below. | 2027-01-08 |

**decode-uri-component (both advisories).** Both are denial of service: slow decoding of malformed percent-encoded input (GHSA-qr28: about 224 KB of input blocks for about 20 s). In LendGrid this code runs only in the field app, where expo-router parses in-app routes and links using the app's custom scheme `lendgrid-field://` (`apps/field/app.json`). Any web page or app on the officer's phone can open such a link, so the worst case is a frozen field app on one phone until it is closed. There is no data exposure, the server never runs this code, and unsynced work stays in the encrypted outbox. It cannot be fixed by an override: the fixed versions (0.5.1) are ESM-only with a default export, and `query-string@7` loads the package with `require()` and calls it directly, so the router would break. **Remove** when expo-router moves off `query-string@7` (check on each Expo SDK update), or sooner if a CommonJS-compatible fix is published.

## Removed

| Advisory | Package | Removed | Why |
|---|---|---|---|
| GHSA-86w9-cpqp-85rv | node-forge | 2026-12-08 | Fixed version (1.4.4) now resolved via Expo SDK 57 patch updates. |
| GHSA-vfj7-8cjw-p6xm | braces | 2026-12-08 | The advisory (unreviewed) no longer names an affected package or range, so the audit stopped matching it. braces 3.0.3 is still present through Metro at build time only; the original assessment (not in the app bundle, our own glob patterns) still holds. |
| GHSA-w5hq-g745-h8pq | uuid | 2026-12-08 | No longer in the dependency tree (the Expo SDK 57 patch updates dropped uuid@7). |
