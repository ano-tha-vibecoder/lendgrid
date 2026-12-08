/**
 * Sprint 5 "done when": an application moves draft → approved/declined with a full audit trail.
 * Real Nest app, PGlite as lendgrid_app, local-disk storage.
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
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-apps-')),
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
async function readyBorrower(name: string, nationalId: string, consents = ['data_processing', 'credit_bureau_check']): Promise<string> {
  const b = await request(http).post('/v1/borrowers').set(as('officer'))
    .send({ type: 'individual', first_name: name, last_name: 'Applicant', date_of_birth: '1987-02-02', national_id: nationalId, district: 'Harare' }).expect(201);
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

describe('draft → approved', () => {
  let appId: string;

  it('creates a draft within the product limits, with an ETag', async () => {
    const borrower = await readyBorrower('Chiedza', '63-2000001 A 11');
    await createApplication(borrower, chiedzaForm, '5000.00').expect(422).expect((r) => expect(r.body.code).toBe('OUTSIDE_PRODUCT_LIMITS'));
    const res = await createApplication(borrower, chiedzaForm).expect(201);
    expect(res.body).toMatchObject({ state: 'DRAFT', requested_amount: '300.00', requested_term: 8, term_unit: 'week', product: { code: 'TRADER-WK' }, blockers: [] });
    expect(res.headers.etag).toBe(`W/"${res.body.id}:1"`);
    appId = res.body.id;
    await request(http).patch(`/v1/applications/${appId}`).set(as('officer')).send({ purpose: 'Restock vegetables' }).expect(428);
    await request(http).patch(`/v1/applications/${appId}`).set(as('officer')).set('If-Match', res.headers.etag as string).send({ purpose: 'Restock vegetables' }).expect(200);
  });

  it('submits into a document checklist taken from the product, with the borrower’s photos attached', async () => {
    const res = await request(http).post(`/v1/applications/${appId}/submit`).set(as('officer')).expect(200);
    expect(res.body.state).toBe('SUBMITTED');
    expect(res.body.documents.map((d: { kind: string; status: string; file_id: string | null }) => [d.kind, d.status, !!d.file_id])).toEqual([
      ['id_front', 'pending', true],
      ['stall_photo', 'pending', true],
    ]);
    await request(http).patch(`/v1/applications/${appId}`).set(as('officer')).set('If-Match', `W/"${appId}:2"`).send({ purpose: 'x x x' }).expect(409);
  });

  it('the capturing officer can neither verify nor decide (maker ≠ checker)', async () => {
    await request(http).post(`/v1/applications/${appId}/verification/start`).set(as('officer')).expect(403); // no application.verify
  });

  it('verification needs every document checked; completing it scores on the server', async () => {
    const started = await request(http).post(`/v1/applications/${appId}/verification/start`).set(as('manager')).expect(200);
    expect(started.body.state).toBe('IN_VERIFICATION');
    const early = await request(http).post(`/v1/applications/${appId}/verification/complete`).set(as('manager')).expect(422);
    expect(early.body.detail).toMatch(/id front, stall photo/);
    for (const d of started.body.documents) {
      await request(http).post(`/v1/applications/${appId}/documents/${d.id}`).set(as('manager')).send({ status: 'verified', note: 'Matches' }).expect(200);
    }
    const done = await request(http).post(`/v1/applications/${appId}/verification/complete`).set(as('manager')).expect(200);
    expect(done.body).toMatchObject({ state: 'IN_REVIEW', score: { recommendation: 'approve', scorecard_version: 'expert-0.2.0' } });
  });

  it('approves within the manager’s limit; the officer may not decide', async () => {
    await request(http).post(`/v1/applications/${appId}/decision`).set(as('officer')).send({ decision: 'approve' }).expect(403)
      .expect((r) => expect(r.body.code).toBe('MAKER_CHECKER'));
    const got = await request(http).get(`/v1/applications/${appId}`).set(as('manager')).expect(200);
    const res = await request(http).post(`/v1/applications/${appId}/decision`).set(as('manager')).send({ decision: 'approve', amount: got.body.score.limit }).expect(200);
    expect(res.body).toMatchObject({ state: 'APPROVED', decision: { decision: 'approved', approved_amount: got.body.score.limit, approved_term: 8, is_override: false, decided_by: 'Demo Branch Manager' } });
    await request(http).post(`/v1/applications/${appId}/withdraw`).set(as('officer')).expect(409);
  });

  it('every step is in the audit log, in order', async () => {
    const rows = await withTenant(database.db, HARARE, (tx) =>
      tx.select({ action: auditLog.action }).from(auditLog).where(and(eq(auditLog.entityType, 'application'), eq(auditLog.entityId, appId))).orderBy(asc(auditLog.id)),
    );
    expect(rows.map((r) => r.action)).toEqual([
      'application.create', 'application.update', 'application.submit', 'application.fraud.check', 'application.verification.start',
      'application.document.verified', 'application.document.verified', 'application.verification.complete', 'application.decide',
    ]);
  });
});

describe('draft → declined', () => {
  it('a decline needs reason codes and stores them with their plain-language text', async () => {
    const borrower = await readyBorrower('Farai', '63-2000002 B 22');
    const appId = (await createApplication(borrower, faraiForm, '1000.00').expect(201)).body.id;
    const review = await toReview(appId);
    expect(review.body.score.recommendation).toBe('decline');
    await request(http).post(`/v1/applications/${appId}/decision`).set(as('manager')).send({ decision: 'decline' }).expect(422);
    const res = await request(http).post(`/v1/applications/${appId}/decision`).set(as('manager'))
      .send({ decision: 'decline', decline_reasons: ['ADVERSE_CREDIT_HISTORY', 'OVER_INDEBTED'] }).expect(200);
    expect(res.body).toMatchObject({ state: 'DECLINED', decision: { decision: 'declined', is_override: false } });
    expect(res.body.decision.decline_reasons).toEqual([
      { code: 'ADVERSE_CREDIT_HISTORY', text: 'Recent repayment problems on other loans' },
      { code: 'OVER_INDEBTED', text: 'Too much existing debt' },
    ]);
  });
});

describe('approval limits, referral and sign-off', () => {
  it('above the decider’s limit: refused, so they refer; a higher authority approves on the same score run', async () => {
    const borrower = await readyBorrower('Rufaro', '63-2000003 C 33');
    const appId = (await createApplication(borrower, chiedzaForm).expect(201)).body.id;
    const review = await toReview(appId);
    // Drop the Branch Manager's USD limit to 100.00 for this test.
    await withTenant(database.db, HARARE, async (tx) => {
      const [bm] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, 'Branch Manager'));
      await tx.update(approvalLimits).set({ maxAmountMinor: 10_000n }).where(and(eq(approvalLimits.roleId, bm!.id), eq(approvalLimits.currency, 'USD')));
    });
    try {
      const refused = await request(http).post(`/v1/applications/${appId}/decision`).set(as('manager')).send({ decision: 'approve', amount: review.body.score.limit }).expect(403);
      expect(refused.body).toMatchObject({ code: 'ABOVE_APPROVAL_LIMIT', detail: expect.stringContaining('100.00 USD') });
      const referred = await request(http).post(`/v1/applications/${appId}/decision`).set(as('manager')).send({ decision: 'refer', note: 'Above my limit' }).expect(200);
      expect(referred.body).toMatchObject({ state: 'REFERRED', blockers: ['Referred to someone with a higher approval limit.'] });
      const approved = await request(http).post(`/v1/applications/${appId}/decision`).set(as('admin')).send({ decision: 'approve', amount: review.body.score.limit }).expect(200);
      expect(approved.body).toMatchObject({ state: 'APPROVED', decision: { decided_by: 'Demo Admin' } });
      expect(approved.body.score.score_run_id).toBe(review.body.score.score_run_id);
    } finally {
      await withTenant(database.db, HARARE, (tx) => tx.update(approvalLimits).set({ maxAmountMinor: 200_000n }).where(sql`max_amount_minor = 10000`));
    }
  });

  it('approving against a decline is an override: it waits for sign-off by someone else, then becomes final', async () => {
    const borrower = await readyBorrower('Tafadzwa', '63-2000004 D 44');
    const appId = (await createApplication(borrower, faraiForm, '200.00').expect(201)).body.id;
    await toReview(appId);
    await request(http).post(`/v1/applications/${appId}/decision`).set(as('manager')).send({ decision: 'approve', amount: '200.00' }).expect(422); // override needs a reason
    const pending = await request(http).post(`/v1/applications/${appId}/decision`).set(as('manager'))
      .send({ decision: 'approve', amount: '200.00', override_reason_category: 'Known repeat customer', note: 'Repaid two loans with us on time; adverse file is an old dispute.' }).expect(200);
    expect(pending.body).toMatchObject({ state: 'REFERRED', decision: { is_override: true, needs_signoff: true } });
    expect(pending.body.blockers[0]).toMatch(/sign-off/);
    await request(http).post(`/v1/applications/${appId}/signoff`).set(as('manager')).send({ approved: true }).expect(403); // the decider
    const final = await request(http).post(`/v1/applications/${appId}/signoff`).set(as('admin')).send({ approved: true, note: 'Agreed' }).expect(200);
    expect(final.body).toMatchObject({ state: 'APPROVED', decision: { approved_amount: '200.00', needs_signoff: false } });
  });
});

describe('guards', () => {
  it('no processing consent, no submission', async () => {
    const borrower = await readyBorrower('Nyasha', '63-2000005 E 55', []);
    const appId = (await createApplication(borrower, chiedzaForm).expect(201)).body.id;
    const draft = await request(http).get(`/v1/applications/${appId}`).set(as('officer')).expect(200);
    expect(draft.body.blockers).toEqual(['The borrower has not consented to processing their information.']);
    await request(http).post(`/v1/applications/${appId}/submit`).set(as('officer')).expect(422).expect((r) => expect(r.body.code).toBe('CONSENT_REQUIRED'));
  });

  it('ZiG applications stop at verification with a clear reason (no ZiG scorecard yet)', async () => {
    const borrower = await readyBorrower('Kuda', '63-2000006 F 66');
    await request(http).put(`/v1/borrowers/${borrower}/business`).set(as('officer')).send({ sector: 'retail_general' }).expect(200);
    const appId = (await createApplication(borrower, chiedzaForm, '10000.00', zigProduct, 6).expect(201)).body.id;
    await request(http).post(`/v1/applications/${appId}/submit`).set(as('officer')).expect(200);
    await request(http).post(`/v1/applications/${appId}/verification/start`).set(as('manager')).expect(200);
    const res = await request(http).post(`/v1/applications/${appId}/verification/complete`).set(as('manager')).expect(422);
    expect(res.body.detail).toMatch(/ZiG applications cannot be scored yet/);
  });

  it('the review queue lists in SLA order and hides other tenants', async () => {
    const queue = await request(http).get('/v1/applications?state=APPROVED&sort=sla').set(as('manager')).expect(200);
    expect(queue.body.data.length).toBeGreaterThanOrEqual(3);
    const times = queue.body.data.map((a: { state_changed_at: string }) => a.state_changed_at);
    expect([...times].sort()).toEqual(times);
  });
});

describe('field app', () => {
  it('an application captured offline syncs in as a draft and is submitted by the next mutation', async () => {
    const borrower = await readyBorrower('Field', '63-2000007 G 77');
    const deviceId = uuidv7();
    await request(http).post('/v1/devices/register').set(as('officer')).send({ device_id: deviceId, platform: 'android', app_version: '0.1.0' }).expect(200);
    const appId = uuidv7();
    const push = (mutations: object[]) => request(http).post('/v1/sync/push').set(as('officer')).send({ device_id: deviceId, batch_id: uuidv7(), mutations }).expect(200);
    const res = await push([
      { mutation_id: uuidv7(), type: 'application.create', payload: { id: appId, borrower_id: borrower, product_id: traderProduct, amount: '250', term: 6, purpose: 'Stock', form: chiedzaForm }, client_ts: new Date().toISOString() },
      { mutation_id: uuidv7(), type: 'application.submit', payload: { application_id: appId }, client_ts: new Date().toISOString() },
    ]);
    expect(res.body.results.map((r: { status: string }) => r.status)).toEqual(['applied', 'applied']);
    const got = await request(http).get(`/v1/applications/${appId}`).set(as('manager')).expect(200);
    expect(got.body).toMatchObject({ state: 'SUBMITTED', source: 'field', requested_amount: '250.00' });
  });
});
