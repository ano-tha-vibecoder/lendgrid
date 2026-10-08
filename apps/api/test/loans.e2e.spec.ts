/**
 * Sprint 8 "done when": end to end, application → disbursed loan in the sandbox. Offer with key facts by SMS,
 * acceptance by one-time code with a generated contract, maker ≠ checker disbursement through the payout simulator
 * or cash, balanced DISBURSEMENT entry and an active loan with its schedule, all in one transaction.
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
import { SMS_SENDER, type ConsoleSmsSender } from '../src/common/sms.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

const PASSWORD = 'correct horse battery staple';
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};
let trader: string;

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-loans-')),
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
  trader = products.body.data.find((x: { code: string }) => x.code === 'TRADER-WK').id;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });
const sms = () => app.get<ConsoleSmsSender>(SMS_SENDER).sent;
const codeIn = (text: string) => /code (\d{6})/.exec(text)![1]!;
const form = { product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350, history: 'one', support: 'group', mukando: 'yes', checks: [4, 3, 5, 3, 4] };

let seq = 0;
/** The scorecard limit the last application was approved at. */
let limit = '';
/** A borrower with a verified phone, through to an APPROVED application. Returns the application id and phone. */
async function approvedApplication(): Promise<{ appId: string; phone: string; borrowerId: string }> {
  seq += 1;
  const phone = `+26377155${String(seq).padStart(4, '0')}`;
  const b = await request(http).post('/v1/borrowers').set(as('officer')).send({
    type: 'individual', first_name: `Loan${seq}`, last_name: `Borrower${String.fromCharCode(64 + seq)}`, date_of_birth: `1988-03-${String(seq).padStart(2, '0')}`, national_id: `63-50000${String(seq).padStart(2, '0')} C ${10 + seq}`,
    phone: `0${phone.slice(4)}`, district: 'Harare',
  }).expect(201);
  const id = b.body.borrower.id as string;
  await request(http).post(`/v1/borrowers/${id}/phone/verify/start`).set(as('officer')).expect(202);
  await request(http).post(`/v1/borrowers/${id}/phone/verify/confirm`).set(as('officer')).send({ code: /\b(\d{6})\b/.exec(sms().at(-1)!.text)![1] }).expect(200);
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
  const a = await request(http).post('/v1/applications').set(as('officer')).send({ borrower_id: id, product_id: trader, amount: '300.00', term: 8, purpose: 'Stock', form }).expect(201);
  await request(http).post(`/v1/applications/${a.body.id}/submit`).set(as('officer')).expect(200);
  const v = await request(http).post(`/v1/applications/${a.body.id}/verification/start`).set(as('manager')).expect(200);
  for (const d of v.body.documents) await request(http).post(`/v1/applications/${a.body.id}/documents/${d.id}`).set(as('manager')).send({ status: 'verified' }).expect(200);
  const scored = await request(http).post(`/v1/applications/${a.body.id}/verification/complete`).set(as('manager')).expect(200);
  expect(scored.body.score.recommendation, JSON.stringify(scored.body.score.policy?.rules.filter((r: { fired: boolean }) => r.fired))).toBe('approve');
  limit = scored.body.score.limit;
  await request(http).post(`/v1/applications/${a.body.id}/decision`).set(as('manager')).send({ decision: 'approve', amount: limit }).expect(200);
  return { appId: a.body.id, phone, borrowerId: id };
}

/** Offer + accepted: a loan PENDING_DISBURSEMENT. */
async function acceptedLoan(): Promise<{ id: string; phone: string }> {
  const { appId, phone } = await approvedApplication();
  const offer = await request(http).post(`/v1/applications/${appId}/offer`).set(as('officer')).expect(201);
  await request(http).post(`/v1/loans/${offer.body.id}/offer/accept`).set(as('officer')).send({ code: codeIn(sms().at(-1)!.text) }).expect(200);
  return { id: offer.body.id, phone };
}

const cents = (d: string) => Math.round(Number(d) * 100);
const key = () => `test-${randomBytes(8).toString('hex')}`;
const disburse = (loanId: string, body: object, who = 'manager', k = key()) =>
  request(http).post(`/v1/loans/${loanId}/disbursements`).set(as(who)).set('Idempotency-Key', k).send(body);

describe('offer and acceptance', () => {
  it('sends the key facts and a code; the officer enters the code; a contract is stored', async () => {
    const { appId, phone } = await approvedApplication();
    await request(http).post(`/v1/applications/${appId}/offer`).set(as('manager')).expect(201).then(async (first) => {
      // Making the offer again returns the live one instead of a second loan.
      const again = await request(http).post(`/v1/applications/${appId}/offer`).set(as('officer')).expect(201);
      expect(again.body.id).toBe(first.body.id);
    });
    const loans = await request(http).get(`/v1/loans?application_id=${appId}`).set(as('officer')).expect(200);
    expect(loans.body.data).toHaveLength(1);
    const loan = (await request(http).get(`/v1/loans/${loans.body.data[0].id}`).set(as('officer')).expect(200)).body;
    expect(loan).toMatchObject({ state: 'OFFERED', principal: limit, term: 8, term_unit: 'week', schedule: [], principal_outstanding: '0.00' });
    expect(loan.loan_number).toMatch(/^LN-\d{4}-\d{6}$/);
    // The product's 3% arrangement fee is deducted from what is paid out.
    const fee = cents(loan.offer.fees.find((f: { code: string }) => f.code === 'ARR').amount);
    expect(fee).toBe(Math.round(cents(limit) * 0.03));
    expect(cents(loan.offer.net_disbursed)).toBe(cents(limit) - fee);
    expect(loan.offer.installments).toHaveLength(8);
    expect(loan.blockers[0]).toMatch(/enter the 6-digit code/);

    const msgs = sms().filter((m) => m.to === phone && m.text.includes(loan.loan_number));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.text).toContain(`you receive US$${loan.offer.net_disbursed}`);
    expect(msgs[0]!.text).toContain(`APR ${(loan.apr_bps / 100).toFixed(1)}%`);
    const code = codeIn(msgs[0]!.text);

    const wrong = code === '000000' ? '111111' : '000000';
    expect((await request(http).post(`/v1/loans/${loan.id}/offer/accept`).set(as('officer')).send({ code: wrong }).expect(422)).body.code).toBe('OFFER_CODE_INVALID');
    const accepted = await request(http).post(`/v1/loans/${loan.id}/offer/accept`).set(as('officer')).send({ code }).expect(200);
    expect(accepted.body).toMatchObject({ state: 'PENDING_DISBURSEMENT' });
    expect(accepted.body.accepted_at).toBeTruthy();
    // The code is single-use.
    await request(http).post(`/v1/loans/${loan.id}/offer/accept`).set(as('officer')).send({ code }).expect(409);

    const file = await request(http).get(`/v1/files/${accepted.body.contract_file_id}`).set(as('officer')).expect(200);
    expect(file.body).toMatchObject({ owner_type: 'loan', owner_id: loan.id, kind: 'contract', mime: 'application/pdf', status: 'uploaded' });
    const url = (await request(http).get(`/v1/files/${file.body.id}/url`).set(as('manager')).expect(200)).body.url as string;
    const pdf = await request(http).get(url).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('locks the code after five wrong tries; a new code works', async () => {
    const { appId } = await approvedApplication();
    const offer = await request(http).post(`/v1/applications/${appId}/offer`).set(as('officer')).expect(201);
    const code = codeIn(sms().at(-1)!.text);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await request(http).post(`/v1/loans/${offer.body.id}/offer/accept`).set(as('officer')).send({ code: wrong }).expect(422);
    await request(http).post(`/v1/loans/${offer.body.id}/offer/accept`).set(as('officer')).send({ code }).expect(409);
    await request(http).post(`/v1/loans/${offer.body.id}/offer/code`).set(as('officer')).expect(200);
    await request(http).post(`/v1/loans/${offer.body.id}/offer/accept`).set(as('officer')).send({ code: codeIn(sms().at(-1)!.text) }).expect(200);
  });

  it('only approved applications get offers; an unverified phone blocks the offer', async () => {
    const { appId, borrowerId } = await approvedApplication();
    await request(http).patch(`/v1/borrowers/${borrowerId}`).set(as('officer')).send({ phone: '0771999888' }).expect(200);
    expect((await request(http).post(`/v1/applications/${appId}/offer`).set(as('officer')).expect(409)).body.code).toBe('PHONE_NOT_VERIFIED');
    const draft = await request(http).post('/v1/applications').set(as('officer')).send({ borrower_id: borrowerId, product_id: trader, amount: '100.00', term: 4, purpose: 'Stock', form }).expect(201);
    await request(http).post(`/v1/applications/${draft.body.id}/offer`).set(as('officer')).expect(409);
  });
});

describe('disbursement', () => {
  it('EcoCash through the simulator: maker requests, checker approves, the loan goes live with a balanced entry', async () => {
    const loan = await acceptedLoan();
    await request(http).post(`/v1/loans/${loan.id}/disbursements`).set(as('manager')).send({ channel: 'ecocash', wallet: '0771230000' }).expect(428);
    await disburse(loan.id, { channel: 'ecocash', wallet: '0771230000' }, 'officer').expect(403);
    const k = key();
    const d = await disburse(loan.id, { channel: 'ecocash', wallet: '0771230000' }, 'manager', k).expect(201);
    const offerFacts = (await request(http).get(`/v1/loans/${loan.id}`).set(as('officer'))).body.offer;
    expect(d.body).toMatchObject({ status: 'pending_approval', amount: offerFacts.net_disbursed, destination: '****0000', channel: 'ecocash' });
    // A retry with the same key is the same request, not a second payout.
    expect((await disburse(loan.id, { channel: 'ecocash', wallet: '0771230000' }, 'manager', k).expect(201)).body.id).toBe(d.body.id);
    await disburse(loan.id, { channel: 'cash' }, 'manager').expect(409); // one live disbursement per loan

    await request(http).post(`/v1/disbursements/${d.body.id}/approve`).set(as('manager')).expect(403); // no approval right
    const approved = await request(http).post(`/v1/disbursements/${d.body.id}/approve`).set(as('admin')).expect(200);
    expect(approved.body).toMatchObject({ status: 'confirmed', attempts: 1, checker: { name: 'Demo Admin' } });
    expect(approved.body.provider_ref).toMatch(/^SIM/);
    await request(http).post(`/v1/disbursements/${d.body.id}/approve`).set(as('admin')).expect(409);

    const live = (await request(http).get(`/v1/loans/${loan.id}`).set(as('officer')).expect(200)).body;
    expect(live).toMatchObject({ state: 'ACTIVE', principal_outstanding: live.principal, blockers: [] });
    expect(live.schedule).toHaveLength(8);
    expect(live.schedule[0].due_on > live.disbursed_on).toBe(true);
    expect(live.maturity_on).toBe(live.schedule[7].due_on);

    const entries = (await request(http).get(`/v1/ledger/entries?loan_id=${loan.id}`).set(as('admin')).expect(200)).body.data;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ entry_type: 'DISBURSEMENT' });
    const lines = entries[0].lines.map((l: { account_code: string; debit: string; credit: string }) => [l.account_code, l.debit, l.credit]);
    expect(lines).toEqual(expect.arrayContaining([
      ['LOAN_PRINCIPAL_RECEIVABLE', live.principal, '0.00'], ['DISBURSEMENT_CLEARING:ECOCASH', '0.00', offerFacts.net_disbursed],
      ['FEE_INCOME', '0.00', offerFacts.fees[0].amount],
    ]));
    const tb = await request(http).get(`/v1/ledger/trial-balance?currency=USD&as_of=${live.disbursed_on}`).set(as('admin')).expect(200);
    expect(tb.body.balanced).toBe(true);
  });

  it('the maker can never be the checker, even with both rights', async () => {
    const loan = await acceptedLoan();
    const d = await disburse(loan.id, { channel: 'cash' }, 'admin').expect(201);
    expect((await request(http).post(`/v1/disbursements/${d.body.id}/approve`).set(as('admin')).expect(403)).body.code).toBe('MAKER_CHECKER');
  });

  it('a failed payout leaves the loan waiting; cash then works, confirmed by the receipt reference', async () => {
    const loan = await acceptedLoan();
    const failed = await disburse(loan.id, { channel: 'ecocash', wallet: '0771230001' }).expect(201);
    const res = await request(http).post(`/v1/disbursements/${failed.body.id}/approve`).set(as('admin')).expect(200);
    expect(res.body).toMatchObject({ status: 'failed', last_error: 'Insufficient float on the disbursement account' });
    expect((await request(http).get(`/v1/loans/${loan.id}`).set(as('officer'))).body.state).toBe('PENDING_DISBURSEMENT');

    const cash = await disburse(loan.id, { channel: 'cash' }).expect(201);
    await request(http).post(`/v1/disbursements/${cash.body.id}/confirm`).set(as('manager')).send({ reference: 'RCPT-0042' }).expect(409); // not approved yet
    await request(http).post(`/v1/disbursements/${cash.body.id}/approve`).set(as('admin')).expect(200).then((r) => expect(r.body.status).toBe('approved'));
    const done = await request(http).post(`/v1/disbursements/${cash.body.id}/confirm`).set(as('manager')).send({ reference: 'RCPT-0042' }).expect(200);
    expect(done.body).toMatchObject({ status: 'confirmed', provider_ref: 'RCPT-0042' });
    const live = (await request(http).get(`/v1/loans/${loan.id}`).set(as('officer'))).body;
    expect(live.state).toBe('ACTIVE');
    expect(live.disbursements.map((x: { status: string }) => x.status)).toEqual(['confirmed', 'failed']);
  });

  it('an unknown outcome is looked up, never re-sent', async () => {
    const loan = await acceptedLoan();
    const d = await disburse(loan.id, { channel: 'ecocash', wallet: '0771230002' }).expect(201);
    const sent = await request(http).post(`/v1/disbursements/${d.body.id}/approve`).set(as('admin')).expect(200);
    expect(sent.body).toMatchObject({ status: 'unknown', attempts: 1 });
    expect((await request(http).get(`/v1/loans/${loan.id}`).set(as('officer'))).body.blockers[0]).toMatch(/do not send it again/);
    await request(http).post(`/v1/disbursements/${d.body.id}/cancel`).set(as('manager')).send({ reason: 'Try cash' }).expect(409); // money may have moved
    const checked = await request(http).post(`/v1/disbursements/${d.body.id}/check`).set(as('manager')).expect(200);
    expect(checked.body).toMatchObject({ status: 'confirmed', attempts: 1 });
    expect((await request(http).get(`/v1/loans/${loan.id}`).set(as('officer'))).body.state).toBe('ACTIVE');
  });

  it('a loan cannot be disbursed before acceptance, and a cancelled offer frees the application', async () => {
    const { appId } = await approvedApplication();
    const offer = await request(http).post(`/v1/applications/${appId}/offer`).set(as('officer')).expect(201);
    await disburse(offer.body.id, { channel: 'cash' }).expect(409);
    await request(http).post(`/v1/loans/${offer.body.id}/cancel`).set(as('officer')).send({ reason: 'Borrower changed their mind' }).expect(200);
    const again = await request(http).post(`/v1/applications/${appId}/offer`).set(as('officer')).expect(201);
    expect(again.body.id).not.toBe(offer.body.id);
  });
});
