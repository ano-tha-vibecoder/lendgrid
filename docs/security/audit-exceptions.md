# Dependency audit exceptions

`pnpm audit --prod --audit-level high` gates CI. Advisories listed here are ignored via `pnpm.auditConfig.ignoreGhsas` in the root `package.json`. Every entry needs a reason and a review date; remove it as soon as a fixed version is available. Dependabot opens the upgrade PRs.

| Advisory | Package | Path | Why it is accepted | Review |
|---|---|---|---|---|
| GHSA-86w9-cpqp-85rv (high) | node-forge ≤1.4.0 | `expo` → `@expo/cli` → `@expo/code-signing-certificates` | Build-time CLI only (code-signing for Expo Updates, which LendGrid does not use). Not in the app bundle or any server. No patched version published. | 2026-11-01 |
| GHSA-vfj7-8cjw-p6xm (high) | braces ≤3.0.3 | `react-native` → Metro → micromatch | Metro bundler at build time, on developer machines and CI, with our own glob patterns. Not in the app bundle. No patched version published. | 2026-11-01 |
| GHSA-w5hq-g745-h8pq (moderate) | uuid <11.1.1 | `@expo/config-plugins` → `xcode` | Build-time iOS project tooling; the vulnerable v3/v5/v6 buffer API is not called with untrusted input. | 2026-11-01 |
| GHSA-vcc3-ghjq-m6fr (moderate) | decode-uri-component ≤0.4.2 | `expo-router` → `query-string@7` | In the field app bundle (deep-link parsing). Worst case is a slow parse of a malformed link on the officer's own phone; the app registers no public deep links. The fix (0.5) is ESM-only and breaks query-string 7. | 2026-11-01 |
