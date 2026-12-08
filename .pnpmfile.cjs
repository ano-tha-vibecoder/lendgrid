// pnpm install hooks (docs/security/review-2026-10.md, F10).
//
// drizzle-orm lists every SQL driver it supports as an optional peer. Because the field app depends on expo-sqlite,
// pnpm linked that peer into the server's drizzle-orm as well, which pulled Expo and React Native (81 packages,
// including Expo's CLI and its advisories) into apps/api's production bundle. The server only uses
// postgres and PGlite, and the field app uses expo-sqlite directly, never through drizzle.
const DROP_DRIZZLE_PEERS = ['expo-sqlite', '@op-engineering/op-sqlite'];

function readPackage(pkg) {
  if (pkg.name === 'drizzle-orm') {
    for (const peer of DROP_DRIZZLE_PEERS) {
      if (pkg.peerDependencies) delete pkg.peerDependencies[peer];
      if (pkg.peerDependenciesMeta) delete pkg.peerDependenciesMeta[peer];
    }
  }
  return pkg;
}

module.exports = { hooks: { readPackage } };
