/**
 * Scoring and decisions end to end: real Nest app, real Postgres (PGlite) connected as lendgrid_app, so RLS,
 * the append-only grants and the maker-checker trigger all apply exactly as in production.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { sql } from 'drizzle-orm';
import { DEMO_TENANTS, withTenant } from '@lendgrid/db';
import { generateStatement } from '@lendgrid/scoring';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';

const PASSWORD = 'correct horse battery staple';
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'pglite://memory',
    JWT_SECRET: randomBytes(32).toString('hex'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD,
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  for (const [key, org, email] of [
    ['officer', 'harare', 'officer@harare.demo'],
    ['manager', 'harare', 'manager@harare.demo'],
    ['byoOfficer', 'byo', 'officer@byo.demo'],
  ] as const) {
    const res = await request(http).post('/v1/auth/login').send({ organisation: org, email, password: PASSWORD }).expect(200);
    token[key] = res.body.access_token;
  }
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });

/** The prototype's "Farai" sample: declined by the scorecard. */
const farai = {
  name: 'Farai Ncube', loc: 'Harare CBD', product: 'trader', sector: 'clothing', tenure: 8, premises: 'mobile', daily: 80, days: 26, stock: 300, claim: 900,
  oblig: 110, informal: 40, history: 'past', bureau: 'adverse', support: 'none', mukando: 'no', checks: [2, 1, 2, 2, 3], amount: 1000, term: 6, rate: 4, fee: 3,
};
const faraiRows = generateStatement({ seed: 51, inDays: 0.55, inMin: 4, inMax: 20, perDay: [1, 3], supplierWk: [30, 60], betting: 0.28, loanApp: true, reversals: 3, start: 20 });
/** The prototype's "Chiedza" sample: approved in full. */
const chiedza = {
  name: 'Chiedza Mutasa', loc: 'Mbare Musika', product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350,
  history: 'one', support: 'group', mukando: 'yes', checks: [4, 3, 5, 3, 4], amount: 300, term: 4, rate: 4, fee: 3,
};
const chiedzaRows = generateStatement({ seed: 11, inDays: 0.85, inMin: 6, inMax: 28, perDay: [1, 4], supplierWk: [90, 140], betting: 0, loanApp: false, reversals: 0, start: 60 });

const score = (who: string, ref: string, applicant: object, rows: unknown[] | null, consent = true) =>
  request(http)
    .post('/v1/score-runs')
    .set(as(who))
    .send({ applicant_ref: ref, applicant, consent: { given: consent, version: 'consent-en-2026-10-v1' }, statement: rows ? { rows } : null });

describe('score runs', () => {
  it('scores on the server with the same result as the prototype, and ignores any score the client sends', async () => {
    const res = await score('officer', 'AP-2289', { ...farai, score: 850 }, faraiRows).expect(201);
    expect(res.body).toMatchObject({ score: 440, band: 'E', recommendation: 'decline', limit: 0, scorecard_version: 'expert-0.2.0' });
    expect(res.body.result.reasons_against.length).toBeGreaterThan(0);
    expect(res.body.result.statement_quality.level).toBe('good');
    const ok = await score('officer', 'AP-2291', chiedza, chiedzaRows).expect(201);
    expect(ok.body).toMatchObject({ score: 734, band: 'A', recommendation: 'approve', limit: 300 });
  });

  it('refuses statement analysis without consent', async () => {
    const res = await score('officer', 'AP-X', farai, faraiRows, false).expect(422);
    expect(res.body.code).toBe('CONSENT_REQUIRED');
  });

  it('stores the applicant inputs encrypted, not in plain text', async () => {
    const res = await score('officer', 'AP-ENC', chiedza, chiedzaRows).expect(201);
    const rows = await withTenant(database.db, DEMO_TENANTS[0].id, (tx) =>
      tx.execute(sql`SELECT encode(inputs_enc, 'escape') AS raw FROM score_runs WHERE id = ${res.body.id}`),
    );
    expect(JSON.stringify(rows)).not.toContain('Chiedza');
  });

  it('replays a run on its original scorecard version and gets the same result', async () => {
    const run = await score('officer', 'AP-REPLAY', farai, faraiRows).expect(201);
    const replay = await request(http).get(`/v1/score-runs/${run.body.id}/replay`).set(as('officer')).expect(200);
    expect(replay.body).toMatchObject({ status: 'match', diffs: [] });
  });

  it('validates inputs field by field', async () => {
    const res = await score('officer', 'AP-BAD', { ...farai, checks: [9], term: 99 }, null).expect(422);
    expect(res.body.errors.map((e: { path: string }) => e.path)).toEqual(expect.arrayContaining(['applicant.checks', 'applicant.term']));
  });
});

describe('decisions and overrides', () => {
  it('records an accepted recommendation as final, once', async () => {
    const run = await score('officer', 'AP-ACCEPT', chiedza, chiedzaRows).expect(201);
    const d = await request(http).post('/v1/decisions').set(as('officer')).send({ score_run_id: run.body.id, decision: 'approve', amount: 300 }).expect(201);
    expect(d.body).toMatchObject({ is_override: false, needs_signoff: false, status: 'final', decided_by: 'Demo Officer' });
    const again = await request(http).post('/v1/decisions').set(as('officer')).send({ score_run_id: run.body.id, decision: 'approve', amount: 300 }).expect(409);
    expect(again.body.code).toBe('ALREADY_DECIDED');
  });

  it('requires a reason category and explanation for an override', async () => {
    const run = await score('officer', 'AP-NOREASON', farai, faraiRows).expect(201);
    const res = await request(http).post('/v1/decisions').set(as('officer')).send({ score_run_id: run.body.id, decision: 'refer', amount: 0 }).expect(422);
    expect(res.body.code).toBe('OVERRIDE_REASON_REQUIRED');
  });

  it('blocks approval when inputs failed plausibility checks', async () => {
    const run = await score('officer', 'AP-TYPO', { ...chiedza, days: 40 }, chiedzaRows).expect(201);
    const res = await request(http)
      .post('/v1/decisions')
      .set(as('officer'))
      .send({ score_run_id: run.body.id, decision: 'approve', amount: 300, reason_category: 'Other', reason: 'Trying to approve despite an input error' })
      .expect(422);
    expect(res.body.code).toBe('INPUT_CHECK_FAILED');
  });

  it('approving a decline needs a sign-off by someone else with the permission', async () => {
    const run = await score('officer', 'AP-OVR', farai, faraiRows).expect(201);
    const d = await request(http)
      .post('/v1/decisions')
      .set(as('officer'))
      .send({ score_run_id: run.body.id, decision: 'approve', amount: 200, reason_category: 'Strong guarantor or group', reason: 'Verified guarantor with a salaried job and a clean record' })
      .expect(201);
    expect(d.body).toMatchObject({ is_override: true, needs_signoff: true, status: 'awaiting sign-off' });

    // The officer's role has no sign-off permission.
    const denied = await request(http).post(`/v1/decisions/${d.body.id}/signoff`).set(as('officer')).send({ approved: true }).expect(403);
    expect(denied.body.code).toBe('PERMISSION_DENIED');

    const signed = await request(http).post(`/v1/decisions/${d.body.id}/signoff`).set(as('manager')).send({ approved: true, note: 'Guarantor confirmed by phone' }).expect(200);
    expect(signed.body).toMatchObject({ status: 'final', signoff: { by: 'Demo Branch Manager', approved: true } });

    const twice = await request(http).post(`/v1/decisions/${d.body.id}/signoff`).set(as('manager')).send({ approved: true }).expect(409);
    expect(twice.body.code).toBe('ALREADY_SIGNED_OFF');
  });

  it('a manager cannot sign off their own override (maker ≠ checker)', async () => {
    const run = await score('manager', 'AP-SELF', farai, faraiRows).expect(201);
    const d = await request(http)
      .post('/v1/decisions')
      .set(as('manager'))
      .send({ score_run_id: run.body.id, decision: 'approve', amount: 200, reason_category: 'Policy exception', reason: 'Long-standing client, committee exception' })
      .expect(201);
    const res = await request(http).post(`/v1/decisions/${d.body.id}/signoff`).set(as('manager')).send({ approved: true }).expect(403);
    expect(res.body.code).toBe('MAKER_CHECKER');
  });

  it('flags an approval above the debt-service cap', async () => {
    const run = await score('officer', 'AP-CAP', chiedza, chiedzaRows).expect(201);
    const d = await request(http)
      .post('/v1/decisions')
      .set(as('officer'))
      .send({ score_run_id: run.body.id, decision: 'approve', amount: run.body.max_affordable + 500, reason_category: 'Cash sales not visible on the wallet', reason: 'Supplier invoices show far higher cash sales than the wallet' })
      .expect(201);
    expect(d.body).toMatchObject({ above_cap: true, needs_signoff: true });
  });

  it('writes an audit entry for every score run and decision', async () => {
    const rows = await withTenant(database.db, DEMO_TENANTS[0].id, (tx) =>
      tx.execute(sql`SELECT action, count(*)::int AS n FROM audit_log WHERE action IN ('score_run.create','decision.create','decision.signoff.approve') GROUP BY action ORDER BY action`),
    );
    const byAction = Object.fromEntries((rows as unknown as { rows: { action: string; n: number }[] }).rows.map((r) => [r.action, r.n]));
    expect(byAction['score_run.create']).toBeGreaterThanOrEqual(8);
    expect(byAction['decision.create']).toBeGreaterThanOrEqual(4);
    expect(byAction['decision.signoff.approve']).toBe(1);
  });
});

describe('tenant isolation', () => {
  it("another lender sees none of these decisions and cannot replay their runs", async () => {
    const harare = await request(http).get('/v1/decisions').set(as('officer')).expect(200);
    const byo = await request(http).get('/v1/decisions').set(as('byoOfficer')).expect(200);
    const harareIds = new Set(harare.body.data.map((d: { id: string }) => d.id));
    expect(byo.body.data.some((d: { id: string }) => harareIds.has(d.id))).toBe(false);
    await request(http).get(`/v1/score-runs/${harare.body.data[0].score_run_id}/replay`).set(as('byoOfficer')).expect(404);
  });
});
