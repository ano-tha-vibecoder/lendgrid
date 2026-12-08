/**
 * Sprint 6 "done when": deterministic replay. Every application score run stores its inputs, scorecard version, policy
 * rules and facts; re-running them gives the identical result, even after the product's rules change.
 * Also: policy knock-outs and referrals from docs/06 §2–3, and per-product rules validated on save.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';
import { ageOn } from '../src/modules/applications/applications.service.js';

const PASSWORD = 'correct horse battery staple';
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};
let trader: { id: string };

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-policy-')),
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  const login = async (email: string) => (await request(http).post('/v1/auth/login').send({ organisation: 'harare', email, password: PASSWORD }).expect(200)).body;
  token.officer = (await login('officer@harare.demo')).access_token;
  token.manager = (await login('manager@harare.demo')).access_token;
  const pending = { Authorization: `Bearer ${(await login('admin@harare.demo')).access_token}` };
  const setup = await request(http).post('/v1/auth/mfa/setup').set(pending).expect(200);
  token.admin = (await request(http).post('/v1/auth/mfa/enable').set(pending).send({ code: hotp(base32Decode(setup.body.secret), timeStep(Date.now())) }).expect(200)).body.access_token;
  const products = await request(http).get('/v1/products?status=active').set(as('officer')).expect(200);
  const p = products.body.data.find((x: { code: string }) => x.code === 'TRADER-WK');
  trader = { id: p.id };
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });
const chiedza = {
  product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350, history: 'one', support: 'group', mukando: 'yes',
  checks: [4, 3, 5, 3, 4],
};

let idSeq = 0;
async function borrower(opts: { dob?: string; phone?: string | null } = {}): Promise<string> {
  idSeq += 1;
  const b = await request(http).post('/v1/borrowers').set(as('officer')).send({
    type: 'individual', first_name: `Policy${idSeq}`, last_name: 'Case', date_of_birth: opts.dob ?? '1990-01-01',
    national_id: `63-30000${String(idSeq).padStart(2, '0')} A ${String(10 + idSeq)}`, phone: opts.phone ?? null, district: 'Harare',
  }).expect(201);
  const id = b.body.borrower.id as string;
  for (const purpose of ['data_processing', 'credit_bureau_check']) {
    await request(http).post(`/v1/borrowers/${id}/consents`).set(as('officer')).send({ purpose, granted: true, text_version: 'v1', language: 'en', channel: 'branch' }).expect(201);
  }
  for (const kind of ['id_front', 'stall_photo']) {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(32)]);
    const pre = await request(http).post('/v1/files/presign').set(as('officer'))
      .send({ owner_type: 'borrower', owner_id: id, kind, mime: 'image/jpeg', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }).expect(201);
    await request(http).put(pre.body.upload_url).set(pre.body.headers).send(bytes).expect(204);
    await request(http).post(`/v1/files/${pre.body.file_id}/complete`).set(as('officer')).expect(200);
  }
  await request(http).post(`/v1/borrowers/${id}/kyc`).set(as('manager')).send({ check_type: 'document', result: 'pass' }).expect(201);
  return id;
}

/** Creates, submits, verifies and scores; returns the scored application. */
async function scored(borrowerId: string, form: object = chiedza, amount = '300.00') {
  const a = await request(http).post('/v1/applications').set(as('officer')).send({ borrower_id: borrowerId, product_id: trader.id, amount, term: 8, purpose: 'Stock', form }).expect(201);
  await request(http).post(`/v1/applications/${a.body.id}/submit`).set(as('officer')).expect(200);
  const v = await request(http).post(`/v1/applications/${a.body.id}/verification/start`).set(as('manager')).expect(200);
  for (const d of v.body.documents) await request(http).post(`/v1/applications/${a.body.id}/documents/${d.id}`).set(as('manager')).send({ status: 'verified' }).expect(200);
  // Test borrowers share a name pattern, date of birth or phone, so fraud checks flag them; a reviewer clears them first.
  if (v.body.fraud.status === 'pending_review') {
    await request(http).post(`/v1/applications/${a.body.id}/fraud-review`).set(as('manager')).send({ outcome: 'cleared', note: 'Test borrowers: checked' }).expect(200);
  }
  return (await request(http).post(`/v1/applications/${a.body.id}/verification/complete`).set(as('manager')).expect(200)).body;
}

/** The open draft of TRADER-WK (the seed may already have one), with its ETag. */
async function traderDraft(): Promise<{ id: string; etag: string; policy: Record<string, unknown> }> {
  const drafts = await request(http).get('/v1/products?status=draft').set(as('admin')).expect(200);
  const id = drafts.body.data.find((p: { code: string }) => p.code === 'TRADER-WK')?.id
    ?? (await request(http).post(`/v1/products/${trader.id}/revise`).set(as('admin')).expect(201)).body.id;
  const got = await request(http).get(`/v1/products/${id}`).set(as('admin')).expect(200);
  return { id, etag: got.headers.etag as string, policy: got.body.policy };
}

const replay = async (appId: string) => (await request(http).get(`/v1/applications/${appId}/replay`).set(as('manager')).expect(200)).body;

describe('policy rules in the decision pipeline', () => {
  it('a clean application passes every default rule; the run lists each rule and the facts it read', async () => {
    const a = await scored(await borrower());
    expect(a.score).toMatchObject({ recommendation: 'approve', scorecard_recommendation: 'approve', policy: { outcome: 'pass' } });
    const age = a.score.policy.rules.find((r: { id: string }) => r.id === 'AGE_AT_MATURITY');
    expect(age).toMatchObject({ fired: false, outcome: 'decline', reason: 'POLICY_KNOCKOUT', reason_text: 'Does not meet the product rules' });
    expect(age.values['applicant.age_at_maturity']).toBeGreaterThan(30);
    expect(await replay(a.id)).toMatchObject({ status: 'match', diffs: [] });
  });

  it('an age knock-out overrides an approving scorecard: decline, no limit, and the reason is the rule', async () => {
    const a = await scored(await borrower({ dob: '1950-06-01' }));
    expect(a.score).toMatchObject({ recommendation: 'decline', scorecard_recommendation: 'approve', limit: '0.00', policy: { outcome: 'decline' } });
    const fired = a.score.policy.rules.filter((r: { fired: boolean }) => r.fired).map((r: { id: string }) => r.id);
    expect(fired).toEqual(['AGE_AT_MATURITY']);
    // Deciding against a decline recommendation is an override; declining agrees with it.
    const res = await request(http).post(`/v1/applications/${a.id}/decision`).set(as('manager')).send({ decision: 'decline', decline_reasons: ['POLICY_KNOCKOUT'] }).expect(200);
    expect(res.body.decision).toMatchObject({ decision: 'declined', is_override: false });
    expect(await replay(a.id)).toMatchObject({ status: 'match' });
  });

  it('a phone shared by three borrowers turns an approval into a referral', async () => {
    await borrower({ phone: '0779 111 222' });
    await borrower({ phone: '0779 111 222' });
    const a = await scored(await borrower({ phone: '0779 111 222' }));
    expect(a.score).toMatchObject({ recommendation: 'refer', scorecard_recommendation: 'approve', policy: { outcome: 'refer' } });
    const fired = a.score.policy.rules.filter((r: { fired: boolean }) => r.fired);
    expect(fired.map((r: { id: string }) => r.id).sort()).toEqual(['PHONE_SHARED', 'POSSIBLE_DUPLICATE']);
    expect(fired.find((r: { id: string }) => r.id === 'PHONE_SHARED').values).toEqual({ 'borrower.phone_shared_count': 3 });
  });
});

describe('per-product rules', () => {
  it('refuses a rule with a typo when the product is saved, naming the rule and position', async () => {
    const draft = await traderDraft();
    const res = await request(http).patch(`/v1/products/${draft.id}`).set(as('admin')).set('If-Match', draft.etag)
      .send({ policy: { rules: [{ id: 'BIG_LOAN', when: 'loan.amout > 250', outcome: 'refer', reason: 'POLICY_KNOCKOUT' }] } }).expect(422);
    expect(res.body.errors).toEqual([{ path: 'policy.rules.0.when', message: 'Unknown fact "loan.amout" (at character 1)' }]);
  });

  it('applies a live product’s own rule, and old runs still replay identically after the rules change', async () => {
    // Score once under the current version (no product rules).
    const before = await scored(await borrower());
    // New version with a product rule: refer anything over US$250, then activate it.
    const draft = await traderDraft();
    await request(http).patch(`/v1/products/${draft.id}`).set(as('admin')).set('If-Match', draft.etag)
      .send({ policy: { ...draft.policy, rules: [{ id: 'BIG_LOAN', when: 'loan.amount > 250', outcome: 'refer', reason: 'POLICY_KNOCKOUT' }] } }).expect(200);
    await request(http).post(`/v1/products/${draft.id}/activate`).set(as('admin')).expect(200);
    trader.id = draft.id;

    const after = await scored(await borrower());
    expect(after.score).toMatchObject({ recommendation: 'refer', scorecard_recommendation: 'approve' });
    expect(after.score.policy.rules.find((r: { id: string }) => r.id === 'BIG_LOAN')).toMatchObject({ fired: true, values: { 'loan.amount': 300 } });

    // The earlier run replays against the rules it was scored with, not today's.
    expect(await replay(before.id)).toMatchObject({ status: 'match' });
    expect(await replay(after.id)).toMatchObject({ status: 'match' });
  });
});

describe('ageOn', () => {
  it('counts whole years, before and after the birthday', () => {
    expect(ageOn('1990-06-15', '2026-06-14')).toBe(35);
    expect(ageOn('1990-06-15', '2026-06-15')).toBe(36);
    expect(ageOn('2000-02-29', '2026-02-28')).toBe(25);
  });
});
