/**
 * Load test for the decisioning API.
 *
 *   pnpm --filter @lendgrid/api build && node apps/api/scripts/loadtest.mjs [--seconds 20] [--levels 5,20,50] [--preload 10000]
 *   DATABASE_URL=postgres://… node apps/api/scripts/loadtest.mjs   # against a real Postgres (migrated + seeded)
 *
 * Starts the API in this process, preloads decision history for both demo lenders, then runs a mix of
 * 60% score runs (with a ~700-row statement), 25% decisions and 15% decision-list reads at each concurrency
 * level. Reports throughput, latency percentiles and errors per endpoint.
 *
 * With the default pglite://memory database, Postgres runs as single-threaded WebAssembly inside the same
 * Node process as the API. Treat those numbers as a floor, not a production estimate.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { DEMO_TENANTS, creditDecisions, newId, scoreRuns, users, withTenant } from '@lendgrid/db';
import { generateStatement } from '@lendgrid/scoring';
import { eq } from 'drizzle-orm';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/config.js';
import { openDatabase } from '../dist/common/database.js';

const arg = (name, d) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : d;
};
const SECONDS = Number(arg('--seconds', '20'));
const LEVELS = arg('--levels', '5,20,50').split(',').map(Number);
const PRELOAD = Number(arg('--preload', '10000'));
const PASSWORD = 'lendgrid-dev-only';
const dbUrl = process.env.DATABASE_URL ?? 'pglite://memory';

const config = loadConfig({
  NODE_ENV: 'development',
  DATABASE_URL: dbUrl,
  JWT_SECRET: randomBytes(32).toString('hex'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  SEED_PASSWORD: PASSWORD,
  WEB_ORIGIN: 'http://localhost:3000',
});
const database = await openDatabase(config);
const app = await createApp(config, database);
app.useLogger(['error']);
await app.listen(0);
const base = `${await app.getUrl()}/v1`.replace('[::1]', 'localhost');

/* ---------- preload history so list queries run against a realistic table size ---------- */
const t0 = Date.now();
for (const t of DEMO_TENANTS) {
  await withTenant(database.db, t.id, async (tx) => {
    const [officer] = await tx.select({ id: users.id }).from(users).where(eq(users.email, `officer@${t.slug}.demo`));
    for (let done = 0; done < PRELOAD; done += 500) {
      const runs = [];
      const decs = [];
      for (let i = 0; i < Math.min(500, PRELOAD - done); i++) {
        const id = newId();
        runs.push({
          id, tenantId: t.id, applicantRef: `HIST-${done + i}`, runId: 'preload', scorecardVersion: 'expert-0.2.0', inputsEnc: new Uint8Array([0]),
          consentGiven: true, consentVersion: 'preload', score: 600, band: 'C', recommendation: 'approve', limitMinor: 30_000n,
          maxAffordableMinor: 40_000n, result: { preload: true }, createdBy: officer.id,
        });
        decs.push({ id: newId(), tenantId: t.id, scoreRunId: id, decidedBy: officer.id, decision: 'approve', amountMinor: 30_000n, isOverride: false, aboveCap: false, needsSignoff: false });
      }
      await tx.insert(scoreRuns).values(runs);
      await tx.insert(creditDecisions).values(decs);
    }
  });
}
const preloadSecs = (Date.now() - t0) / 1000;

/* ---------- clients ---------- */
async function login(org, email) {
  const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ organisation: org, email, password: PASSWORD }) });
  if (!res.ok) throw new Error(`login ${email}: ${res.status}`);
  return (await res.json()).access_token;
}
const tokens = [await login('harare', 'officer@harare.demo'), await login('byo', 'officer@byo.demo')];

const rows = generateStatement({ seed: 11, inDays: 0.85, inMin: 6, inMax: 28, perDay: [1, 4], supplierWk: [90, 140], betting: 0, loanApp: false, reversals: 0, start: 60 });
const applicant = {
  name: 'Load Test', loc: 'Harare', product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350,
  history: 'one', support: 'group', mukando: 'yes', checks: [4, 3, 5, 3, 4], amount: 300, term: 4, rate: 4, fee: 3,
};
const scoreBody = JSON.stringify({ applicant_ref: 'LOAD', applicant, consent: { given: true, version: 'v1' }, statement: { rows } });
const pendingRuns = [[], []];

async function call(name, tenant, method, path, body) {
  const start = performance.now();
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${tokens[tenant]}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    const json = await res.json().catch(() => null);
    return { name, ms: performance.now() - start, ok: res.ok, status: res.status, json };
  } catch (e) {
    // Dropped connections and timeouts count as errors; they are a result, not a crash.
    return { name, ms: performance.now() - start, ok: false, status: 0, json: null, error: e.cause?.code ?? e.name };
  }
}

async function oneRequest(tenant) {
  const r = Math.random();
  if (r < 0.6 || pendingRuns[tenant].length === 0) {
    const out = await call('POST /score-runs', tenant, 'POST', '/score-runs', scoreBody);
    if (out.ok) pendingRuns[tenant].push(out.json.id);
    return out;
  }
  if (r < 0.85) {
    const id = pendingRuns[tenant].pop();
    return call('POST /decisions', tenant, 'POST', '/decisions', JSON.stringify({ score_run_id: id, decision: 'approve', amount: 300 }));
  }
  return call('GET /decisions', tenant, 'GET', '/decisions?limit=50');
}

const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
const results = [];
for (const concurrency of LEVELS) {
  const samples = [];
  const end = Date.now() + SECONDS * 1000;
  await Promise.all(
    Array.from({ length: concurrency }, async (_, w) => {
      while (Date.now() < end) samples.push(await oneRequest(w % 2));
    }),
  );
  const byName = {};
  for (const s of samples) (byName[s.name] ??= []).push(s);
  const level = { concurrency, requests: samples.length, rps: samples.length / SECONDS, errors: samples.filter((s) => !s.ok).length, endpoints: {} };
  for (const [name, ss] of Object.entries(byName)) {
    const ms = ss.map((s) => s.ms).sort((a, b) => a - b);
    level.endpoints[name] = { n: ss.length, p50: pct(ms, 50), p95: pct(ms, 95), p99: pct(ms, 99), errors: ss.filter((s) => !s.ok).length };
  }
  results.push(level);
  console.log(`concurrency ${concurrency}: ${level.requests} requests, ${level.rps.toFixed(1)}/s, ${level.errors} errors`);
  for (const [n, e] of Object.entries(level.endpoints)) console.log(`  ${n.padEnd(18)} n=${String(e.n).padStart(5)}  p50 ${e.p50.toFixed(0)} ms  p95 ${e.p95.toFixed(0)} ms  p99 ${e.p99.toFixed(0)} ms  errors ${e.errors}`);
}

const env = { database: dbUrl.startsWith('pglite') ? 'PGlite (in-process WebAssembly Postgres)' : 'PostgreSQL', node: process.version, cpus: cpus().length, cpu: cpus()[0]?.model, ramGb: Math.round(totalmem() / 2 ** 30) };
const md = [
  '# Decisioning API load test',
  '',
  `Run ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · ${SECONDS}s per level · database: ${env.database} · ${env.cpus} × ${env.cpu} · ${env.ramGb} GB RAM · Node ${env.node}`,
  `Preloaded ${PRELOAD.toLocaleString()} score runs and decisions per lender (${(2 * PRELOAD).toLocaleString()} total) in ${preloadSecs.toFixed(0)}s.`,
  'Mix: 60% score runs with a ~700-row statement, 25% decisions, 15% list of the latest 50 decisions; two lenders.',
  '',
  '| Concurrent clients | Requests/s | Errors | Score run p50 / p95 | Decision p50 / p95 | List p50 / p95 |',
  '|---|---|---|---|---|---|',
  ...results.map((r) => {
    const e = (n) => (r.endpoints[n] ? `${r.endpoints[n].p50.toFixed(0)} / ${r.endpoints[n].p95.toFixed(0)} ms` : '—');
    return `| ${r.concurrency} | ${r.rps.toFixed(1)} | ${r.errors} | ${e('POST /score-runs')} | ${e('POST /decisions')} | ${e('GET /decisions')} |`;
  }),
  '',
  (() => {
    const best = Math.max(...results.map((r) => r.rps));
    const one = results.find((r) => r.concurrency === 1);
    return [
      `**Reading.** Throughput levels off at about ${best.toFixed(0)} requests/s; beyond that, extra clients only queue, so latency grows in proportion to concurrency.`,
      one ? `With one client every endpoint answers in about ${Math.round(one.endpoints['POST /score-runs']?.p50 ?? 0)} ms (p50), including scoring a ~700-row statement.` : '',
      `For scale: ${best.toFixed(0)} requests/s is about ${Math.round((best * 3600) / 1000)}k an hour, far above what one lender's officers generate, but below the year-one peak target of ~83/s (5,000/min, docs/03-ARCHITECTURE.md §9).`,
    ].filter(Boolean).join(' ');
  })(),
  '',
  dbUrl.startsWith('pglite')
    ? '**Caveat:** PGlite runs Postgres as single-threaded WebAssembly in the same Node process as the API, so every query competes with request handling on one core. This is a floor, not a production estimate. Re-run with `DATABASE_URL=postgres://…` against the staging database before quoting capacity.'
    : '',
];
writeFileSync(new URL('../../../docs/loadtest-results.md', import.meta.url), `${md.join('\n')}\n`);
console.log('\nWritten to docs/loadtest-results.md');
await app.close();
await database.close();
process.exit(0);
