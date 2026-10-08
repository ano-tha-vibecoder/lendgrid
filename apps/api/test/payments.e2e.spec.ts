/**
 * Sprint 9 "done when": a payment through the sandbox gateway auto-allocates, and a duplicate webhook does not
 * double-post. Also: manual capture with receipts, payoff and overpayment, maker ≠ checker reversals that reopen a
 * repaid loan, CSV import with suspense and matching, and the reconciliation view.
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
import { signedPaynowNotification, simulatorKey } from '../src/common/payment-gateway.js';
import { SMS_SENDER, type ConsoleSmsSender } from '../src/common/sms.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

const PASSWORD = 'correct horse battery staple';
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};
let trader: string;
let channelId: string;

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-payments-')), WEB_ORIGIN: 'http://localhost:3000',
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
  const channels = await request(http).get('/v1/payment-channels').set(as('officer')).expect(200);
  channelId = channels.body.data.find((c: { currency: string; status: string }) => c.currency === 'USD' && c.status === 'active').id;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });
const sms = () => app.get<ConsoleSmsSender>(SMS_SENDER).sent;
const key = () => `test-${randomBytes(8).toString('hex')}`;
const cents = (d: string) => Math.round(Number(d) * 100);
const dec = (c: number) => (c / 100).toFixed(2);
const form = { product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350, history: 'one', support: 'group', mukando: 'yes', checks: [4, 3, 5, 3, 4] };

interface Loan { id: string; loan_number: string; state: string; principal: string; schedule: { seq: number; total: string; status: string; paid: string }[]; balances: { outstanding: { total: string; principal: string; interest: string }; overpayment: string; next_due: { amount: string } | null } }
const getLoan = async (id: string): Promise<Loan> => (await request(http).get(`/v1/loans/${id}`).set(as('officer')).expect(200)).body;
const entries = async (loanId: string) => (await request(http).get(`/v1/ledger/entries?loan_id=${loanId}`).set(as('admin')).expect(200)).body.data as { entry_type: string; reverses_entry_id: string | null; lines: { account_code: string; debit: string; credit: string }[] }[];
const balanced = async () => (await request(http).get('/v1/ledger/trial-balance?currency=USD&as_of=2099-12-31').set(as('admin')).expect(200)).body.balanced as boolean;

let seq = 0;
/** A borrower with a verified phone and an ACTIVE loan, paid out in cash (maker manager, checker admin). */
async function activeLoan(): Promise<{ loan: Loan; phone: string }> {
  seq += 1;
  const phone = `+26377166${String(seq).padStart(4, '0')}`;
  const b = await request(http).post('/v1/borrowers').set(as('officer')).send({
    type: 'individual', first_name: `Pay${seq}`, last_name: `Borrower${String.fromCharCode(64 + seq)}`, date_of_birth: `1987-04-${String(seq).padStart(2, '0')}`,
    national_id: `63-60000${String(seq).padStart(2, '0')} D ${10 + seq}`, phone: `0${phone.slice(4)}`, district: 'Harare',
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
  await request(http).post(`/v1/applications/${a.body.id}/decision`).set(as('manager')).send({ decision: 'approve', amount: scored.body.score.limit }).expect(200);
  const offer = await request(http).post(`/v1/applications/${a.body.id}/offer`).set(as('officer')).expect(201);
  await request(http).post(`/v1/loans/${offer.body.id}/offer/accept`).set(as('officer')).send({ code: /code (\d{6})/.exec(sms().at(-1)!.text)![1] }).expect(200);
  const d = await request(http).post(`/v1/loans/${offer.body.id}/disbursements`).set(as('manager')).set('Idempotency-Key', key()).send({ channel: 'cash' }).expect(201);
  await request(http).post(`/v1/disbursements/${d.body.id}/approve`).set(as('admin')).expect(200);
  await request(http).post(`/v1/disbursements/${d.body.id}/confirm`).set(as('manager')).send({ reference: `CASH-${seq}` }).expect(200);
  const loan = await getLoan(offer.body.id);
  expect(loan.state).toBe('ACTIVE');
  return { loan, phone };
}

const capture = (body: object, who = 'manager', k: string | null = key()) => {
  const r = request(http).post('/v1/payments').set(as(who));
  return (k ? r.set('Idempotency-Key', k) : r).send(body);
};

describe('manual capture', () => {
  it('allocates to the schedule, posts a balanced REPAYMENT and sends a receipt; a retry is the same payment', async () => {
    const { loan, phone } = await activeLoan();
    const first = loan.schedule[0]!;
    await capture({ loan_id: loan.id, amount: first.total, method: 'cash' }, 'manager', null).expect(428);
    await capture({ loan_id: loan.id, amount: first.total, method: 'cash' }, 'officer').expect(403);
    const k = key();
    const pay = await capture({ loan_id: loan.id, amount: first.total, method: 'cash' }, 'manager', k).expect(201);
    expect(pay.body).toMatchObject({ status: 'allocated', provider: 'cash', source: 'manual', amount: first.total, loan: { id: loan.id, loan_number: loan.loan_number } });
    expect(pay.body.receipt_number).toMatch(/^RCT-\d{4}-\d{6}$/);
    expect(pay.body.allocation.lines.every((l: { seq: number }) => l.seq === 1)).toBe(true);
    expect((await capture({ loan_id: loan.id, amount: first.total, method: 'cash' }, 'manager', k).expect(201)).body.id).toBe(pay.body.id);
    expect((await capture({ loan_id: loan.id, amount: '1.00', method: 'cash' }, 'manager', k).expect(409)).body.code).toBe('IDEMPOTENCY_CONFLICT');

    const after = await getLoan(loan.id);
    expect(after.schedule[0]).toMatchObject({ status: 'paid', paid: first.total });
    expect(cents(after.balances.outstanding.total)).toBe(cents(loan.balances.outstanding.total) - cents(first.total));

    const repayment = (await entries(loan.id)).filter((e) => e.entry_type === 'REPAYMENT');
    expect(repayment).toHaveLength(1);
    const lines = repayment[0]!.lines.map((l) => [l.account_code, l.debit, l.credit]);
    expect(lines).toEqual(expect.arrayContaining([
      ['COLLECTION_CLEARING:CASH', first.total, '0.00'],
      ['LOAN_PRINCIPAL_RECEIVABLE', '0.00', pay.body.allocation.by_component.principal],
      ['INTEREST_RECEIVABLE', '0.00', pay.body.allocation.by_component.interest], // income comes when the instalment falls due
    ]));
    expect(await balanced()).toBe(true);
    const receipt = sms().filter((m) => m.to === phone && m.text.includes(pay.body.receipt_number));
    expect(receipt).toHaveLength(1);
    expect(receipt[0]!.text).toContain(`Payment received: US$${first.total} for loan ${loan.loan_number}`);
  });

  it('a bank reference is recorded once; a closed or unknown loan is refused rather than parked', async () => {
    const { loan } = await activeLoan();
    const ref = `FT${randomBytes(4).toString('hex').toUpperCase()}`;
    await capture({ loan_id: loan.id, amount: '10.00', method: 'bank' }).expect(422);
    await capture({ loan_id: loan.id, amount: '10.00', method: 'bank', reference: ref }).expect(201);
    expect((await capture({ loan_id: loan.id, amount: '10.00', method: 'bank', reference: ref.toLowerCase() }).expect(409)).body.code).toBe('IDEMPOTENCY_CONFLICT');
    await capture({ loan_id: '01926f00-0000-7000-8000-00000000dead', amount: '10.00', method: 'cash' }).expect(404);
  });
});

describe('payoff, overpayment and reversal', () => {
  it('clearing the schedule closes the loan and holds the excess; a reversal (maker ≠ checker) reopens it', async () => {
    const { loan } = await activeLoan();
    const total = cents(loan.balances.outstanding.total);
    const pay = await capture({ loan_id: loan.id, amount: dec(total + 500), method: 'cash' }).expect(201);
    expect(pay.body.allocation.overpayment).toBe('5.00');
    const closed = await getLoan(loan.id);
    expect(closed.state).toBe('CLOSED');
    expect(closed.schedule.every((i) => i.status === 'paid')).toBe(true);
    expect(closed.balances).toMatchObject({ outstanding: { total: '0.00' }, overpayment: '5.00' });
    const lines = (await entries(loan.id)).find((e) => e.entry_type === 'REPAYMENT')!.lines;
    expect(lines).toContainEqual(expect.objectContaining({ account_code: 'LOAN_OVERPAYMENT', credit: '5.00' }));
    await capture({ loan_id: loan.id, amount: '1.00', method: 'cash' }).expect(409); // a closed loan takes no more

    // Admin asks, so admin cannot approve; the manager has no approval right; a second admin-level checker does.
    await request(http).post(`/v1/payments/${pay.body.id}/reverse`).set(as('admin')).send({ reason: 'Counted twice' }).expect(200);
    expect((await request(http).post(`/v1/payments/${pay.body.id}/reverse/approve`).set(as('admin')).expect(403)).body.code).toBe('MAKER_CHECKER');
    await request(http).post(`/v1/payments/${pay.body.id}/reverse/approve`).set(as('manager')).expect(403);
    await request(http).post(`/v1/payments/${pay.body.id}/reverse/reject`).set(as('manager')).expect(200);
    await request(http).post(`/v1/payments/${pay.body.id}/reverse`).set(as('manager')).send({ reason: 'Counted twice' }).expect(200);
    const pending = await request(http).get('/v1/payments?reversal_pending=true').set(as('officer')).expect(200);
    expect(pending.body.data.map((p: { id: string }) => p.id)).toContain(pay.body.id);
    const reversed = await request(http).post(`/v1/payments/${pay.body.id}/reverse/approve`).set(as('admin')).expect(200);
    expect(reversed.body).toMatchObject({ status: 'reversed', reversal: { reason: 'Counted twice', requested_by: { name: 'Demo Branch Manager' }, reversed_by: { name: 'Demo Admin' } } });

    const reopened = await getLoan(loan.id);
    expect(reopened.state).toBe('ACTIVE');
    expect(reopened.balances.outstanding.total).toBe(loan.balances.outstanding.total);
    expect(reopened.balances.overpayment).toBe('0.00');
    expect(reopened.schedule.every((i) => i.paid === '0.00' && i.status === 'pending')).toBe(true);
    expect((await entries(loan.id)).filter((e) => e.entry_type === 'REVERSAL')).toHaveLength(1);
    expect(await balanced()).toBe(true);
    await request(http).post(`/v1/payments/${pay.body.id}/reverse`).set(as('manager')).send({ reason: 'again' }).expect(409);
  });
});

describe('pay link and gateway (sandbox)', () => {
  const notify = (fields: Record<string, string>) => request(http).post(`/v1/webhooks/paynow/harare/${channelId}`).type('form').send(fields);

  it('a borrower pays by EcoCash through the link; the payment auto-allocates; a duplicate webhook does not double-post', async () => {
    const { loan, phone } = await activeLoan();
    await request(http).post('/v1/payment-links').set(as('manager')).send({ loan_id: loan.id }).expect(201); // managers send links too
    const link = await request(http).post('/v1/payment-links').set(as('officer')).send({ loan_id: loan.id }).expect(201);
    expect(link.body.url).toMatch(/^http:\/\/localhost:3000\/p\/harare\/[A-Za-z0-9_-]{22}$/);
    expect(sms().at(-1)).toMatchObject({ to: phone });
    expect(sms().at(-1)!.text).toContain(link.body.url);
    const path = new URL(link.body.url).pathname; // /p/harare/<token>

    const page = await request(http).get(`/v1${path}`).expect(200);
    expect(page.body).toMatchObject({ lender: 'Demo Microfinance Harare', loan_number: loan.loan_number, status: 'open', methods: ['ecocash', 'web'], amount_due: loan.balances.next_due!.amount });
    expect(page.body.borrower).toMatch(/^[A-Z]\. [A-Z]\.$/);
    await request(http).get(`/v1/p/harare/${'x'.repeat(22)}`).expect(404);
    await request(http).get(`/v1/p/byo${path.slice('/p/harare'.length)}`).expect(404); // the token is per organisation

    const checkout = await request(http).post(`/v1${path}/pay`).send({ method: 'ecocash', phone: '0771111111' }).expect(201);
    expect(checkout.body).toMatchObject({ status: 'sent', method: 'ecocash', amount: page.body.amount_due });
    expect(checkout.body.instructions).toBeTruthy();

    // Paynow's result URL: tampered → refused and nothing stored.
    const fields = { reference: checkout.body.id as string, paynowreference: '9001', amount: page.body.amount_due as string, status: 'Paid', pollurl: 'https://evil.example/poll' };
    const n = signedPaynowNotification(simulatorKey(channelId), fields);
    await notify({ ...n, amount: '9999.00' }).expect(401);
    expect((await request(http).get(`/v1/payments?loan_id=${loan.id}`).set(as('officer'))).body.data).toHaveLength(0);

    await notify(n).expect(200);
    await notify(n).expect(200); // the same notification again
    await notify(signedPaynowNotification(simulatorKey(channelId), { ...fields, status: 'Awaiting Delivery' })).expect(200); // a later status for the same money

    const list = (await request(http).get(`/v1/payments?loan_id=${loan.id}`).set(as('officer')).expect(200)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ status: 'allocated', provider: 'paynow', source: 'gateway', amount: page.body.amount_due, payer: '****1111' });
    expect(list[0].provider_ref).toMatch(/^SIMPN/); // confirmed by polling the stored URL, not the one in the notification
    expect((await entries(loan.id)).filter((e) => e.entry_type === 'REPAYMENT')).toHaveLength(1);
    expect(await balanced()).toBe(true);

    const status = await request(http).get(`/v1${path}/checkouts/${checkout.body.id}`).expect(200);
    expect(status.body).toMatchObject({ status: 'paid', receipt_number: list[0].receipt_number });
    expect(sms().filter((m) => m.to === phone && m.text.includes(list[0].receipt_number))).toHaveLength(1);
  });

  it('the pay page settles a checkout by polling; cancelled and failed payments post nothing', async () => {
    const { loan } = await activeLoan();
    const link = await request(http).post('/v1/payment-links').set(as('officer')).send({ loan_id: loan.id, amount: '12.50', send_sms: false }).expect(201);
    const path = new URL(link.body.url).pathname;
    expect((await request(http).get(`/v1${path}`).expect(200)).body).toMatchObject({ amount_due: '12.50', fixed_amount: true });
    await request(http).post(`/v1${path}/pay`).send({ method: 'web', amount: '20.00' }).expect(422);

    const cancelled = await request(http).post(`/v1${path}/pay`).send({ method: 'ecocash', phone: '0773333333' }).expect(201);
    expect((await request(http).get(`/v1${path}/checkouts/${cancelled.body.id}`).expect(200)).body.status).toBe('cancelled');
    const failed = await request(http).post(`/v1${path}/pay`).send({ method: 'ecocash', phone: '0774444444' }).expect(201);
    expect((await request(http).get(`/v1${path}/checkouts/${failed.body.id}`).expect(200)).body.status).toBe('failed');

    const web = await request(http).post(`/v1${path}/pay`).send({ method: 'web' }).expect(201);
    expect(web.body.redirect_url).toContain('simulated=paid');
    const paid = await request(http).get(`/v1${path}/checkouts/${web.body.id}`).expect(200);
    expect(paid.body).toMatchObject({ status: 'paid', amount: '12.50' });
    const list = (await request(http).get(`/v1/payments?loan_id=${loan.id}`).set(as('officer'))).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ amount: '12.50', status: 'allocated' });
  });
});

describe('CSV import, suspense and reconciliation', () => {
  it('allocates rows naming a loan, parks the rest in suspense, skips duplicates; matching clears suspense', async () => {
    const { loan } = await activeLoan();
    const t = randomBytes(3).toString('hex').toUpperCase();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare' }).format(new Date());
    const csv = [
      'Date,Amount,Reference,Transaction ID',
      `${today},20.00,"Repayment ${loan.loan_number.toLowerCase()}",A${t}`,
      `${today},"1,000.00",J MOYO STALL 14,B${t}`,
      `${today},20.00,${loan.loan_number},A${t}`,
      `${today},abc,${loan.loan_number},C${t}`,
    ].join('\r\n');
    const dry = await request(http).post('/v1/payments/import').set(as('manager')).send({ provider: 'bank', currency: 'USD', csv, dry_run: true }).expect(200);
    expect(dry.body.rows.map((r: { outcome: string }) => r.outcome)).toEqual(['allocated', 'unmatched', 'duplicate', 'rejected']);
    expect(dry.body).toMatchObject({ id: null, dry_run: true, totals: { rows: 4, amount: '1020.00' } });
    expect((await request(http).get(`/v1/payments?loan_id=${loan.id}`).set(as('officer'))).body.data).toHaveLength(0);

    await request(http).post('/v1/payments/import').set(as('manager')).send({ provider: 'bank', currency: 'USD', csv }).expect(428);
    const k = key();
    const real = await request(http).post('/v1/payments/import').set(as('manager')).set('Idempotency-Key', k).send({ provider: 'bank', currency: 'USD', csv, filename: 'fbc.csv' }).expect(200);
    expect(real.body.totals).toEqual({ rows: 4, allocated: 1, unmatched: 1, duplicate: 1, rejected: 1, amount: '1020.00' });
    const again = await request(http).post('/v1/payments/import').set(as('manager')).set('Idempotency-Key', k).send({ provider: 'bank', currency: 'USD', csv }).expect(200);
    expect(again.body.id).toBe(real.body.id);
    const reimport = await request(http).post('/v1/payments/import').set(as('manager')).set('Idempotency-Key', key()).send({ provider: 'bank', currency: 'USD', csv }).expect(200);
    expect(reimport.body.totals).toMatchObject({ allocated: 0, unmatched: 0, duplicate: 3 });

    const unmatchedId = real.body.rows[1].payment_id as string;
    const held = await request(http).get(`/v1/payments/${unmatchedId}`).set(as('officer')).expect(200);
    expect(held.body).toMatchObject({ status: 'unmatched', loan: null, amount: '1000.00', reference_text: 'J MOYO STALL 14' });
    const recon = await request(http).get(`/v1/reconciliation?date=${today}&currency=USD`).set(as('manager')).expect(200);
    const bank = recon.body.channels.find((c: { channel: string }) => c.channel === 'BANK');
    expect(bank.received_count).toBeGreaterThanOrEqual(2);
    expect(cents(recon.body.suspense.total)).toBe(cents(recon.body.suspense.ledger_balance));

    await request(http).post(`/v1/payments/${unmatchedId}/allocate`).set(as('officer')).send({ loan_id: loan.id }).expect(403);
    const matched = await request(http).post(`/v1/payments/${unmatchedId}/allocate`).set(as('manager')).send({ loan_id: loan.id }).expect(200);
    expect(matched.body).toMatchObject({ status: 'allocated', loan: { id: loan.id }, matched_by: { name: 'Demo Branch Manager' } });
    expect(matched.body.receipt_number).toMatch(/^RCT-/);
    expect((await request(http).post(`/v1/payments/${unmatchedId}/allocate`).set(as('manager')).send({ loan_id: loan.id }).expect(409)).body.code).toBe('PAYMENT_ALREADY_ALLOCATED');
    const after = await request(http).get(`/v1/reconciliation?date=${today}&currency=USD`).set(as('manager')).expect(200);
    expect(cents(after.body.suspense.ledger_balance)).toBe(cents(recon.body.suspense.ledger_balance) - 100_000);
    expect(cents(after.body.suspense.total)).toBe(cents(after.body.suspense.ledger_balance));
    expect(await balanced()).toBe(true);
  });
});
