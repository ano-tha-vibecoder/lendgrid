# LendGrid Field (Expo)

Android app for loan officers: capture borrowers, consent, GPS and photos with no signal; everything syncs when the phone is back online. Design: `docs/03-ARCHITECTURE.md` §7.

## Run it

The app uses `expo-sqlite` with SQLCipher, which is not in Expo Go. Use a development build:

```sh
pnpm --filter @lendgrid/api dev          # API on :4000, or `pnpm dev` for API + web (:3000)
cd apps/field
EXPO_PUBLIC_API_URL=http://10.0.2.2:3000 npx expo run:android   # emulator; 10.0.2.2 is your computer
# on a real phone: EXPO_PUBLIC_API_URL=http://<your-computer-LAN-IP>:3000
```

Sign in with `officer@harare.demo` / `lendgrid-dev-only`, organisation `harare`. Privileged roles (Admin, Finance, Credit Analyst) need TOTP and use the web back office instead.

## How it works

- **Outbox:** every capture is a mutation in the local SQLite outbox (`src/lib/db.ts`) with a client-generated UUIDv7. `@lendgrid/sync-client` pushes them in order to `POST /v1/sync/push`, uploads photos once their borrower exists on the server, then pulls products and the officer's borrowers from `GET /v1/sync/pull`.
- **Safe to retry:** the server dedupes on `mutation_id` and on each record's client id, so a push whose response was lost is never applied twice.
- **Rejected changes** (e.g. a national ID that already exists) stay on the phone with the server's reason, shown on the borrower screen.
- **Security:** the local database is SQLCipher-encrypted with a random key held in the OS keystore; the refresh token is in the keystore too; photos are deleted after upload. A manager can wipe or revoke a lost phone from the back office (`/devices`).

## Testing

The sync engine is plain TypeScript and is tested without a phone:
- `packages/sync-client/src/engine.spec.ts`: batching, retry, offline, wipe.
- `apps/api/test/field-sync.e2e.spec.ts`: 20 borrowers captured in simulated airplane mode, synced after reconnect against the real API, plus lost responses, duplicates, cursors and remote wipe.

CI also bundles the app with Metro (`expo export --platform android`). The screens themselves still need testing on a low-end Android phone.

## Not built yet

- PIN/biometric app lock and auto-logout after 12 h offline (docs/03 §7).
- Offline loan applications (`application.*` mutations) arrive with the applications module in S5.
- Signature pad (photograph a signed paper form as a `signature` photo for now), Shona/Ndebele UI.
