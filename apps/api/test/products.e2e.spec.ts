/**
 * Products and ledger reads end to end: real Nest app, PGlite as lendgrid_app (RLS, immutability trigger).
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { auditLog, DEMO_TENANTS, withTenant } from '@lendgrid/db';
import { and, eq } from 'drizzle-orm';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

const PASSWORD = 'correct horse battery staple';
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};

const login = (organisation: string, email: string) =>
  request(http).post('/v1/auth/login').send({ organisation, email, password: PASSWORD }).expect(200);

/** Admin roles must enrol TOTP before anything else; do that and keep the upgraded token. */
async function adminToken(org: string): Promise<string> {
  const res = await login(org, `admin@${org}.demo`);
  const pending = { Authorization: `Bearer ${res.body.access_token}` };
  const setup = await request(http).post('/v1/auth/mfa/setup').set(pending).expect(200);
  const code = hotp(base32Decode(setup.body.secret), timeStep(Date.now()));
  const enabled = await request(http).post('/v1/auth/mfa/enable').set(pending).send({ code }).expect(200);
  return enabled.body.access_token as string;
}

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'), SEED_PASSWORD: PASSWORD,
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  token.admin = await adminToken('harare');
  token.byoAdmin = await adminToken('byo');
  token.officer = (await login('harare', 'officer@harare.demo')).body.access_token;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });

const newProduct = {
  code: 'agri-bullet',
  name: 'Tobacco season input loan',
  segment: 'agri',
  currency: 'USD',
  borrower_types: ['individual'],
  min_amount: '200',
  max_amount: '3000.00',
  min_term: 4,
  max_term: 8,
  term_unit: 'month',
  repayment_frequency: 'bullet',
  interest_method: 'flat',
  interest_rate_bps: 500,
  interest_rate_period: 'month',
  fees: [{ code: 'ARR', type: 'fixed', amount: '15.00', timing: 'upfront_added' }],
  penalty: { type: 'percent_of_arrears', value_bps: 300, per: 'month', grace_days: 7, cap_bps_of_principal: 10_000 },
};

describe('product lifecycle', () => {
  let draft: { id: string; etag: string };

  it('creates a draft with normalised code, string-decimal amounts and an ETag', async () => {
    const res = await request(http).post('/v1/products').set(as('admin')).send(newProduct).expect(201);
    expect(res.body).toMatchObject({
      code: 'AGRI-BULLET', version: 1, status: 'draft', revision: 1, min_amount: '200.00', max_amount: '3000.00',
      fees: [{ code: 'ARR', type: 'fixed', amount: '15.00', timing: 'upfront_added' }], allocation_order: ['penalty', 'fee', 'interest', 'principal'],
    });
    expect(res.headers.etag).toBe(`W/"${res.body.id}:1"`);
    draft = { id: res.body.id, etag: res.headers.etag as string };
  });

  it('refuses a duplicate code and inconsistent terms', async () => {
    await request(http).post('/v1/products').set(as('admin')).send(newProduct).expect(409).expect((r) => expect(r.body.code).toBe('PRODUCT_CODE_TAKEN'));
    const bad = await request(http)
      .post('/v1/products')
      .set(as('admin'))
      .send({ ...newProduct, code: 'BAD', repayment_frequency: 'weekly', interest_method: 'none', min_amount: '0.00' })
      .expect(422);
    expect(bad.body.errors.map((e: { path: string }) => e.path).sort()).toEqual(['interest_rate_bps', 'min_amount', 'term_unit']);
  });

  it('edits a draft only with a current If-Match', async () => {
    const url = `/v1/products/${draft.id}`;
    await request(http).patch(url).set(as('admin')).send({ name: 'x' }).expect(428);
    await request(http).patch(url).set(as('admin')).set('If-Match', `W/"${draft.id}:0"`).send({ name: 'x' }).expect(412);
    // The merged product is re-validated: a max below the stored min fails.
    await request(http).patch(url).set(as('admin')).set('If-Match', draft.etag).send({ max_amount: '100' }).expect(422);
    const ok = await request(http).patch(url).set(as('admin')).set('If-Match', draft.etag).send({ name: 'Tobacco inputs 2026/27', max_term: 9 }).expect(200);
    expect(ok.body).toMatchObject({ name: 'Tobacco inputs 2026/27', max_term: 9, revision: 2, code: 'AGRI-BULLET' });
    // Fields not in the patch keep their stored values (not their defaults).
    expect(ok.body.fees).toEqual(newProduct.fees);
    expect(ok.body.penalty).toEqual(newProduct.penalty);
    await request(http).patch(url).set(as('admin')).set('If-Match', draft.etag).send({ name: 'stale' }).expect(412);
    draft.etag = ok.headers.etag as string;
    // The code is fixed at creation.
    await request(http).patch(url).set(as('admin')).set('If-Match', draft.etag).send({ code: 'OTHER' }).expect(422);
  });

  it('simulates a bullet loan: one repayment at maturity, fee added, APR disclosed', async () => {
    const res = await request(http)
      .post(`/v1/products/${draft.id}/simulate`)
      .set(as('officer'))
      .send({ amount: '1000', term: 6, disbursement_date: '2026-10-15' })
      .expect(200);
    expect(res.body).toMatchObject({
      currency: 'USD', principal: '1000.00', net_disbursed: '1000.00', maturity_on: '2027-04-15',
      totals: { principal: '1000.00', interest: '300.00', fees: '15.00', repayable: '1315.00' }, total_cost: '315.00',
    });
    expect(res.body.installments).toHaveLength(1);
    expect(res.body.apr_bps).toBeGreaterThan(5_000);
  });

  it('refuses a simulation outside the product limits, naming each field', async () => {
    const res = await request(http)
      .post(`/v1/products/${draft.id}/simulate`)
      .set(as('officer'))
      .send({ amount: '5000', term: 2, disbursement_date: '2026-10-15' })
      .expect(422);
    expect(res.body.code).toBe('OUTSIDE_PRODUCT_LIMITS');
    expect(res.body.errors.map((e: { path: string }) => e.path)).toEqual(['amount', 'term']);
  });

  it('activates the draft; it is then frozen', async () => {
    const res = await request(http).post(`/v1/products/${draft.id}/activate`).set(as('admin')).expect(200);
    expect(res.body).toMatchObject({ status: 'active', version: 1 });
    expect(res.body.activated_at).toBeTruthy();
    await request(http).patch(`/v1/products/${draft.id}`).set(as('admin')).set('If-Match', draft.etag).send({ name: 'x' }).expect(409);
    await request(http).post(`/v1/products/${draft.id}/activate`).set(as('admin')).expect(409);
  });

  it('revising creates version 2 as a draft; activating it retires version 1', async () => {
    const v2 = await request(http).post(`/v1/products/${draft.id}/revise`).set(as('admin')).expect(201);
    expect(v2.body).toMatchObject({ code: 'AGRI-BULLET', version: 2, status: 'draft', name: 'Tobacco inputs 2026/27' });
    await request(http).post(`/v1/products/${draft.id}/revise`).set(as('admin')).expect(409).expect((r) => expect(r.body.code).toBe('PRODUCT_DRAFT_EXISTS'));
    await request(http)
      .patch(`/v1/products/${v2.body.id}`)
      .set(as('admin'))
      .set('If-Match', v2.headers.etag as string)
      .send({ interest_rate_bps: 450 })
      .expect(200);
    await request(http).post(`/v1/products/${v2.body.id}/activate`).set(as('admin')).expect(200);

    const versions = await request(http).get('/v1/products').set(as('officer')).expect(200);
    const agri = versions.body.data.filter((p: { code: string }) => p.code === 'AGRI-BULLET');
    expect(agri.map((p: { version: number; status: string; interest_rate_bps: number }) => [p.version, p.status, p.interest_rate_bps])).toEqual([
      [2, 'active', 450],
      [1, 'retired', 500],
    ]);
  });

  it('writes an audit trail for every change', async () => {
    const actions = await withTenant(database.db, DEMO_TENANTS[0].id, (tx) =>
      tx.select({ action: auditLog.action }).from(auditLog).where(and(eq(auditLog.entityType, 'loan_product'))),
    );
    expect(actions.map((a) => a.action)).toEqual(
      expect.arrayContaining(['product.create', 'product.update', 'product.activate', 'product.revise']),
    );
  });
});

describe('permissions and tenancy', () => {
  it('officers read and simulate but cannot change products', async () => {
    const list = await request(http).get('/v1/products?status=active').set(as('officer')).expect(200);
    expect(list.body.data.every((p: { status: string }) => p.status === 'active')).toBe(true);
    await request(http).post('/v1/products').set(as('officer')).send({ ...newProduct, code: 'NOPE' }).expect(403);
    await request(http).post(`/v1/products/${list.body.data[0].id}/retire`).set(as('officer')).expect(403);
  });

  it("another tenant's product is invisible", async () => {
    const harare = await request(http).get('/v1/products').set(as('officer')).expect(200);
    const id = harare.body.data[0].id;
    await request(http).get(`/v1/products/${id}`).set(as('byoAdmin')).expect(404);
    await request(http).post(`/v1/products/${id}/activate`).set(as('byoAdmin')).expect(404);
    const byo = await request(http).get('/v1/products').set(as('byoAdmin')).expect(200);
    expect(byo.body.data.some((p: { id: string }) => p.id === id)).toBe(false);
  });

  it('only the live version can be retired', async () => {
    const list = await request(http).get('/v1/products').set(as('admin')).expect(200);
    const draft = list.body.data.find((p: { status: string }) => p.status === 'draft');
    await request(http).post(`/v1/products/${draft.id}/retire`).set(as('admin')).expect(409);
    const sme = list.body.data.find((p: { code: string; status: string }) => p.code === 'SME-ZWG' && p.status === 'active');
    await request(http).post(`/v1/products/${sme.id}/retire`).set(as('admin')).expect(200).expect((r) => expect(r.body.status).toBe('retired'));
  });
});

describe('ledger reads', () => {
  it('serves the chart and a balanced trial balance to ledger readers only', async () => {
    await request(http).get('/v1/ledger/trial-balance?currency=USD').set(as('officer')).expect(403);
    const accounts = await request(http).get('/v1/ledger/accounts?currency=ZWG').set(as('admin')).expect(200);
    expect(accounts.body.data.map((a: { code: string }) => a.code)).toContain('DISBURSEMENT_CLEARING:ECOCASH');
    const tb = await request(http).get('/v1/ledger/trial-balance?currency=USD&as_of=2026-01-01').set(as('admin')).expect(200);
    expect(tb.body).toMatchObject({ currency: 'USD', as_of: '2026-01-01', balanced: true, totals: { debits: '10000.00', credits: '10000.00' } });
    expect(tb.body.rows.find((r: { code: string }) => r.code === 'OWNER_EQUITY').balance).toBe('-10000.00');
    await request(http).get('/v1/ledger/trial-balance?currency=EUR').set(as('admin')).expect(422);
  });

  it('lists entries with their lines and reversal links', async () => {
    const res = await request(http).get('/v1/ledger/entries?limit=10').set(as('admin')).expect(200);
    const reversal = res.body.data.find((e: { entry_type: string }) => e.entry_type === 'REVERSAL');
    const original = res.body.data.find((e: { id: string }) => e.id === reversal.reverses_entry_id);
    expect(original.reversed_by_entry_id).toBe(reversal.id);
    expect(original.lines).toEqual([
      expect.objectContaining({ account_code: 'DISBURSEMENT_CLEARING:BANK', debit: '10000.00', credit: '0.00' }),
      expect.objectContaining({ account_code: 'OWNER_EQUITY', debit: '0.00', credit: '10000.00' }),
    ]);
  });
});
