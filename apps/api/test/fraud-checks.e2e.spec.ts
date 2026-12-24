/**
 * Phase 1 fraud checks (docs/09-FRAUD-CHECKS.md): rules flag at submit, a reviewer other than the officer clears or confirms,
 * confirmed fraud cannot be approved. Real Nest app, PGlite as lendgrid_app, local-disk storage.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { and, asc, eq, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { approvalLimits, auditLog, DEMO_TENANTS, roles, withTenant } from '@lendgrid/db';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

const PASSWORD = 'correct horse battery staple';
const HARARE = DEMO_TENANTS[0].id;
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-fraud-')),
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  const login = async (email: string) => (await request(http).post('/v1/auth/login').send({ organisation: 'harare', email, password: PASSWORD }).expect(200)).body;
  token.officer = (await login('officer@harare.demo')).access_token;
  token.manager = (await login('manager@harare.demo')).access_token;
  // Admin needs TOTP before anything else.
  const pending = { Authorization: `Bearer ${(await login('admin@harare.demo')).access_token}` };
  const setup = await request(http).post('/v1/auth/mfa/setup').set(pending).expect(200);
  token.admin = (await request(http).post('/v1/auth/mfa/enable').set(pending).send({ code: hotp(base32Decode(setup.body.secret), timeStep(Date.now())) }).expect(200)).body.access_token;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });

/** The decisioning suite's "Chiedza" (approved, band A) and "Farai" (declined) answers, as application forms. */
const chiedzaForm = {
  product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350, history: 'one', support: 'group', mukando: 'yes',
  checks: [4, 3, 5, 3, 4],
};
const faraiForm = {
  product: 'trader', sector: 'clothing', tenure: 8, premises: 'mobile', daily: 80, days: 26, stock: 300, claim: 900, oblig: 110, informal: 40, history: 'past',
  bureau: 'adverse', support: 'none', mukando: 'no', checks: [2, 1, 2, 2, 3],
};

let traderProduct: string;
let zigProduct: string;

/** A verified borrower with consent and the two required photos. */
async function readyBorrower(name: string, nationalId: string, extra: Record<string, unknown> = {}, consents = ['data_processing', 'credit_bureau_check']): Promise<string> {
  const b = await request(http).post('/v1/borrowers').set(as('officer'))
    .send({ type: 'individual', first_name: name, last_name: 'Applicant', date_of_birth: '1987-02-02', national_id: nationalId, district: 'Harare', ...extra }).expect(201);
  const id = b.body.borrower.id as string;
  for (const purpose of consents) {
    await request(http).post(`/v1/borrowers/${id}/consents`).set(as('officer'))
      .send({ purpose, granted: true, text_version: 'consent-en-2026-10-v1', language: 'en', channel: 'branch' }).expect(201);
  }
  for (const kind of ['id_front', 'stall_photo']) {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64)]);
    const pre = await request(http).post('/v1/files/presign').set(as('officer'))
      .send({ owner_type: 'borrower', owner_id: id, kind, mime: 'image/jpeg', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }).expect(201);
    await request(http).put(pre.body.upload_url).set(pre.body.headers).send(bytes).expect(204);
    await request(http).post(`/v1/files/${pre.body.file_id}/complete`).set(as('officer')).expect(200);
  }
  await request(http).post(`/v1/borrowers/${id}/kyc`).set(as('manager')).send({ check_type: 'document', result: 'pass' }).expect(201);
  return id;
}

const createApplication = (borrowerId: string, form: object, amount = '300.00', productId = traderProduct, term = 8) =>
  request(http).post('/v1/applications').set(as('officer')).send({ borrower_id: borrowerId, product_id: productId, amount, term, purpose: 'Restock for the month', form });

/** Officer submits; manager starts verification, verifies every document, completes (which scores). */
async function toReview(appId: string) {
  await request(http).post(`/v1/applications/${appId}/submit`).set(as('officer')).expect(200);
  const started = await request(http).post(`/v1/applications/${appId}/verification/start`).set(as('manager')).expect(200);
  for (const d of started.body.documents) {
    await request(http).post(`/v1/applications/${appId}/documents/${d.id}`).set(as('manager')).send({ status: 'verified' }).expect(200);
  }
  return request(http).post(`/v1/applications/${appId}/verification/complete`).set(as('manager')).expect(200);
}

beforeAll(async () => {
  const products = await request(http).get('/v1/products?status=active').set(as('officer')).expect(200);
  traderProduct = products.body.data.find((p: { code: string }) => p.code === 'TRADER-WK').id;
  zigProduct = products.body.data.find((p: { code: string }) => p.code === 'SME-ZWG').id;
});


/** Officer submits; manager starts verification and verifies every document (does not complete). */
async function toVerification(appId: string) {
  const submitted = await request(http).post(`/v1/applications/${appId}/submit`).set(as('officer')).expect(200);
  const started = await request(http).post(`/v1/applications/${appId}/verification/start`).set(as('manager')).expect(200);
  for (const d of started.body.documents) {
    await request(http).post(`/v1/applications/${appId}/documents/${d.id}`).set(as('manager')).send({ status: 'verified' }).expect(200);
  }
  return submitted;
}

type Rows<T> = { rows: T[] };
const fraudRows = async (appId: string) =>
  (await withTenant(database.db, HARARE, (tx) => tx.execute(sql`SELECT outcome, trigger, flags FROM fraud_checks WHERE application_id = ${appId} ORDER BY created_at`))) as unknown as Rows<{ outcome: string }>;

describe('ordinary application', () => {
  it('is checked at submit, clear, and verification completes as before', async () => {
    const borrower = await readyBorrower('Tariro', '63-3000001 A 11', { phone: '0771 300 001' });
    const appId = (await createApplication(borrower, chiedzaForm).expect(201)).body.id as string;
    expect((await request(http).get(`/v1/applications/${appId}`).set(as('officer')).expect(200)).body.fraud.status).toBe('not_checked');
    const submitted = await toVerification(appId);
    expect(submitted.body.fraud).toMatchObject({ status: 'clear', flags: [], rules_version: 'fraud-1.1' });
    expect(submitted.body.fraud_status).toBe('clear');
    await request(http).post(`/v1/applications/${appId}/verification/complete`).set(as('manager')).expect(200);
    // Same (empty) flags at verification: no second check row.
    expect((await fraudRows(appId)).rows).toHaveLength(1);
  });
});

describe('shared phone: flagged, reviewed, cleared', () => {
  let appId: string;

  it('flags the second borrower on a phone and blocks verification until review', async () => {
    await readyBorrower('Nyasha', '63-3000002 A 11', { phone: '0772 300 002' });
    const borrower = await readyBorrower('Kuda', '63-3000003 A 11', { phone: '0772 300 002' });
    appId = (await createApplication(borrower, chiedzaForm).expect(201)).body.id as string;
    const submitted = await toVerification(appId);
    expect(submitted.body.fraud.status).toBe('pending_review');
    const codes = submitted.body.fraud.flags.map((f: { code: string }) => f.code);
    expect(codes).toEqual(expect.arrayContaining(['SHARED_PHONE', 'POSSIBLE_DUPLICATE']));
    const shared = submitted.body.fraud.flags.find((f: { code: string }) => f.code === 'SHARED_PHONE');
    expect(shared.related.borrower_ids).toHaveLength(1);
    expect(JSON.stringify(submitted.body.fraud)).not.toMatch(/772|300 ?002/); // no phone digits anywhere

    const blocked = await request(http).post(`/v1/applications/${appId}/verification/complete`).set(as('manager')).expect(422);
    expect(blocked.body.code).toBe('NOT_READY');
    expect(blocked.body.detail).toMatch(/fraud reviewer/);
  });

  it('shows in the fraud queue; the officer cannot review it', async () => {
    const queue = await request(http).get('/v1/applications?fraud=pending').set(as('manager')).expect(200);
    expect(queue.body.data.map((a: { id: string }) => a.id)).toContain(appId);
    await request(http).post(`/v1/applications/${appId}/fraud-review`).set(as('officer')).send({ outcome: 'cleared', note: 'Looks fine to me' }).expect(403);
    await request(http).post(`/v1/applications/${appId}/fraud-review`).set(as('manager')).send({ outcome: 'cleared', note: 'short' }).expect(422);
  });

  it('a re-run with the same flags keeps the check; clearing lets verification complete', async () => {
    const before = (await request(http).get(`/v1/applications/${appId}`).set(as('manager')).expect(200)).body.fraud.check_id;
    const rerun = await request(http).post(`/v1/applications/${appId}/fraud-checks`).set(as('manager')).expect(200);
    expect(rerun.body.fraud.check_id).toBe(before);

    const cleared = await request(http).post(`/v1/applications/${appId}/fraud-review`).set(as('manager'))
      .send({ outcome: 'cleared', note: 'Called both: siblings who share one phone' }).expect(200);
    expect(cleared.body.fraud).toMatchObject({ status: 'cleared', review: { outcome: 'cleared', reviewed_by: 'Demo Branch Manager' } });
    await request(http).post(`/v1/applications/${appId}/fraud-review`).set(as('manager')).send({ outcome: 'confirmed', note: 'Changed my mind here' }).expect(409);

    const queue = await request(http).get('/v1/applications?fraud=pending').set(as('manager')).expect(200);
    expect(queue.body.data.map((a: { id: string }) => a.id)).not.toContain(appId);
    const done = await request(http).post(`/v1/applications/${appId}/verification/complete`).set(as('manager')).expect(200);
    expect(done.body.state).toBe('IN_REVIEW');
    expect((await fraudRows(appId)).rows).toHaveLength(1);

    const audit = await withTenant(database.db, HARARE, (tx) =>
      tx.select({ action: auditLog.action }).from(auditLog).where(and(eq(auditLog.entityId, appId))).orderBy(asc(auditLog.at)));
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['application.fraud.check', 'application.fraud.cleared']));
  });
});

describe('confirmed fraud', () => {
  let borrower: string;
  let second: string;

  it('a second open application is flagged; confirmed fraud cannot be approved, only declined', async () => {
    borrower = await readyBorrower('Simba', '63-3000004 A 11', { phone: '0773 300 004' });
    const first = (await createApplication(borrower, chiedzaForm).expect(201)).body.id as string;
    await request(http).post(`/v1/applications/${first}/submit`).set(as('officer')).expect(200);
    second = (await createApplication(borrower, chiedzaForm).expect(201)).body.id as string;
    const submitted = await toVerification(second);
    const open = submitted.body.fraud.flags.find((f: { code: string }) => f.code === 'OPEN_APPLICATION');
    expect(open.related.application_ids).toEqual([first]);

    await request(http).post(`/v1/applications/${second}/fraud-review`).set(as('manager'))
      .send({ outcome: 'confirmed', note: 'Borrower denied applying twice; officer cannot explain' }).expect(200);
    const reviewed = await request(http).post(`/v1/applications/${second}/verification/complete`).set(as('manager')).expect(200);
    expect(reviewed.body.fraud.status).toBe('confirmed');
    const approve = await request(http).post(`/v1/applications/${second}/decision`).set(as('manager')).send({ decision: 'approve', note: 'ok' }).expect(422);
    expect(approve.body.code).toBe('FRAUD_CONFIRMED');
    await request(http).post(`/v1/applications/${second}/decision`).set(as('manager'))
      .send({ decision: 'decline', decline_reasons: ['SUSPECTED_FRAUD'], override_reason_category: 'Risk not captured by the score', note: 'Confirmed by fraud review' })
      .expect(200);
  });

  it('later applications from the same borrower carry the confirmed history', async () => {
    const next = (await createApplication(borrower, chiedzaForm).expect(201)).body.id as string;
    const submitted = await request(http).post(`/v1/applications/${next}/submit`).set(as('officer')).expect(200);
    const prior = submitted.body.fraud.flags.find((f: { code: string }) => f.code === 'PRIOR_CONFIRMED_FRAUD');
    expect(prior).toMatchObject({ severity: 'high', related: { application_ids: [second] } });
    expect(submitted.body.fraud.flags[0].code).toBe('PRIOR_CONFIRMED_FRAUD');
  });

  it('the database refuses a review by the capturing officer even if the service were bypassed', async () => {
    const { rows: [row] } = (await withTenant(database.db, HARARE, (tx) =>
      tx.execute(sql`SELECT c.id, c.application_id, a.officer_id FROM fraud_checks c JOIN applications a ON a.id = c.application_id WHERE c.outcome = 'flagged' LIMIT 1`))) as unknown as Rows<{ id: string; application_id: string; officer_id: string }>;
    const err = await withTenant(database.db, HARARE, (tx) => tx.execute(sql`
      INSERT INTO fraud_reviews (id, tenant_id, application_id, fraud_check_id, outcome, note, reviewed_by)
      VALUES (${uuidv7()}, ${HARARE}, ${row!.application_id}, ${row!.id}, 'cleared', 'self review attempt', ${row!.officer_id})`)).catch((e: unknown) => e);
    expect(String((err as { cause?: { message?: string } }).cause?.message ?? err)).toMatch(/fraud_review_maker_checker/);
  });
});

describe('fraud rule report', () => {
  type Rule = { rules_version: string; code: string; fired: number; cleared: number; confirmed: number; pending: number; confirm_rate_bp: number | null; median_hours_to_review: number | null };

  it('counts fires, clears, confirms and pending per rule (the scenarios above plus the seed)', async () => {
    const r = await request(http).get('/v1/applications/fraud-report').set(as('manager')).expect(200);
    const rule = (code: string, version = 'fraud-1.1') => (r.body.rules as Rule[]).find((x) => x.code === code && x.rules_version === version);
    // Counted per rules version: the seed check was made under fraud-1.0, Kuda's under the current rules. Both cleared.
    expect(rule('SHARED_PHONE', 'fraud-1.0')).toMatchObject({ fired: 1, cleared: 1, confirmed: 0, pending: 0, confirm_rate_bp: 0 });
    expect(rule('SHARED_PHONE')).toMatchObject({ fired: 1, cleared: 1, confirmed: 0, pending: 0, confirm_rate_bp: 0 });
    // Simba's second application (confirmed) and third (still waiting).
    expect(rule('OPEN_APPLICATION')).toMatchObject({ fired: 2, confirmed: 1, pending: 1, confirm_rate_bp: 10_000 });
    expect(rule('PRIOR_CONFIRMED_FRAUD')).toMatchObject({ fired: 1, pending: 1, confirm_rate_bp: null, median_hours_to_review: null });
    expect(rule('SHARED_PHONE')!.median_hours_to_review).toBeGreaterThanOrEqual(0);
    expect(r.body.totals).toMatchObject({ confirmed: 1, pending: 1 });
    expect(r.body.totals.applications_checked).toBeGreaterThanOrEqual(r.body.totals.applications_flagged);
    expect(r.body.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('a window before any check is empty; bad ranges and officers are refused', async () => {
    const empty = await request(http).get('/v1/applications/fraud-report?from=2020-01-01&to=2020-01-31').set(as('manager')).expect(200);
    expect(empty.body).toMatchObject({ rules: [], totals: { applications_checked: 0, applications_flagged: 0 } });
    await request(http).get('/v1/applications/fraud-report?from=2026-02-01&to=2026-01-01').set(as('manager')).expect(422);
    await request(http).get('/v1/applications/fraud-report').set(as('officer')).expect(403);
  });
});
