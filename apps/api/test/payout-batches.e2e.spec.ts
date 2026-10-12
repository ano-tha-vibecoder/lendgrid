/**
 * EcoCash payouts by EcoPay batch file (S15, PAYOUT_PROVIDER=ecopay_batch): approved wallet payouts wait for a batch;
 * creating it marks them sent (never batched, cancelled or sent twice); the upload file carries full wallet numbers and
 * logs the PII access; EcoPay's results confirm (ledger entry, loan ACTIVE), fail (loan can be paid out again) or leave
 * a payout waiting; a dry run changes nothing; wrong amounts, strangers and contradictions are refused.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { and, eq } from 'drizzle-orm';
import { auditLog, withTenant } from '@lendgrid/db';
import type { PayoutBatchDetailDto, PayoutQueueDto, PayoutResultsDto } from '@lendgrid/schemas';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { SMS_SENDER, type ConsoleSmsSender } from '../src/common/sms.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

const PASSWORD = 'correct horse battery staple';
const HARARE = '01926f00-0000-7000-8000-000000000001';
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};
let trader: string;

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-payouts-')), PAYOUT_PROVIDER: 'ecopay_batch',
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
}, 120_000);

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });
const sms = () => app.get<ConsoleSmsSender>(SMS_SENDER).sent;
const form = { product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350, history: 'one', support: 'group', mukando: 'yes', checks: [4, 3, 5, 3, 4] };

let seq = 0;
/** A loan PENDING_DISBURSEMENT with an approved EcoCash payout to `wallet`. */
async function approvedWalletPayout(wallet: string): Promise<{ loanId: string; disbursementId: string; loanNumber: string; net: string }> {
  seq += 1;
  const phone = `07716${String(seq).padStart(5, '0')}`;
  const b = await request(http).post('/v1/borrowers').set(as('officer')).send({
    type: 'individual', first_name: `Payout${seq}`, last_name: `Borrower${String.fromCharCode(64 + seq)}`, date_of_birth: `1987-05-${String(seq).padStart(2, '0')}`,
    national_id: `63-60000${String(seq).padStart(2, '0')} P ${20 + seq}`, phone, district: 'Harare',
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
  const d = await request(http).post(`/v1/loans/${offer.body.id}/disbursements`).set(as('manager')).set('Idempotency-Key', `pay-${randomBytes(6).toString('hex')}`)
    .send({ channel: 'ecocash', wallet }).expect(201);
  const approved = await request(http).post(`/v1/disbursements/${d.body.id}/approve`).set(as('admin')).expect(200);
  expect(approved.body).toMatchObject({ status: 'approved', batch_id: null }); // batch mode: nothing sent on approval
  return { loanId: offer.body.id, disbursementId: d.body.id, loanNumber: offer.body.loan_number, net: d.body.amount };
}

const results = (batchId: string, csv: string, dryRun: boolean) =>
  request(http).post(`/v1/payout-batches/${batchId}/results`).set(as('admin')).send({ csv, dry_run: dryRun });

describe('EcoPay payout batches', () => {
  let a: Awaited<ReturnType<typeof approvedWalletPayout>>;
  let b: Awaited<ReturnType<typeof approvedWalletPayout>>;
  let c: Awaited<ReturnType<typeof approvedWalletPayout>>;
  let batch: PayoutBatchDetailDto;

  it('approved wallet payouts wait; the loan says so; an unbatched one can still be cancelled', async () => {
    a = await approvedWalletPayout('0771400001');
    b = await approvedWalletPayout('0772400002');
    c = await approvedWalletPayout('0773400003');
    const loan = (await request(http).get(`/v1/loans/${a.loanId}`).set(as('officer')).expect(200)).body;
    expect(loan.state).toBe('PENDING_DISBURSEMENT');
    expect(loan.blockers[0]).toMatch(/next EcoPay payout batch/);
    // Nothing reached a provider, so check-with-provider has nothing to do.
    await request(http).post(`/v1/disbursements/${a.disbursementId}/check`).set(as('manager')).expect(409);

    const extra = await approvedWalletPayout('0774400004');
    await request(http).post(`/v1/disbursements/${extra.disbursementId}/cancel`).set(as('manager')).send({ reason: 'Wrong wallet number' }).expect(200);

    await request(http).get('/v1/payout-batches').set(as('manager')).expect(403); // Finance/Admin work
    const queue = (await request(http).get('/v1/payout-batches').set(as('admin')).expect(200)).body as PayoutQueueDto;
    expect(queue).toMatchObject({ mode: 'batch', provider: 'ecopay_batch', waiting: [{ currency: 'USD', count: 3 }] });
    expect(queue.waiting[0]!.total).toBe((Number(a.net) + Number(b.net) + Number(c.net)).toFixed(2));
  });

  it('creating a batch marks every payout sent, once; the file has full wallet numbers and logs the access', async () => {
    const created = await request(http).post('/v1/payout-batches').set(as('admin')).send({ currency: 'USD' }).expect(201);
    batch = created.body;
    expect(batch).toMatchObject({ status: 'open', item_count: 3, currency: 'USD', counts: { sent: 3, confirmed: 0, failed: 0 } });
    expect(batch.items.map((i) => i.reference).sort()).toEqual([a.loanNumber, b.loanNumber, c.loanNumber].sort());
    expect(batch.items.every((i) => i.status === 'sent' && i.wallet?.startsWith('****'))).toBe(true);
    // Nothing left to batch; a sent payout can't be cancelled.
    await request(http).post('/v1/payout-batches').set(as('admin')).send({ currency: 'USD' }).expect(409);
    await request(http).post(`/v1/disbursements/${a.disbursementId}/cancel`).set(as('manager')).send({ reason: 'Too late' }).expect(409);
    const check = await request(http).post(`/v1/disbursements/${a.disbursementId}/check`).set(as('manager')).expect(409);
    expect(check.body.detail).toMatch(/EcoPay's results file/);
    expect((await request(http).get(`/v1/loans/${a.loanId}`).set(as('officer'))).body.blockers[0]).toMatch(/import EcoPay's results file/);

    const file = await request(http).post(`/v1/payout-batches/${batch.id}/file`).set(as('admin')).expect(200);
    expect(file.body.filename).toMatch(/^ecopay-USD-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}\.csv$/);
    const lines = (file.body.csv as string).trim().split('\r\n');
    expect(lines[0]).toBe('Reference,Mobile Number,Amount,Currency,Narration');
    expect(lines).toContain(`${a.loanNumber},263771400001,${a.net},USD,Loan ${a.loanNumber}`);
    expect(lines).toHaveLength(4);
    const access = await withTenant(database.db, HARARE, (tx) =>
      tx.select().from(auditLog).where(and(eq(auditLog.action, 'pii.read'), eq(auditLog.entityId, batch.id))));
    expect(access).toHaveLength(1);
    expect(access[0]!.after).toEqual({ fields: ['wallet_number'] });
  });

  it('a dry run of EcoPay results changes nothing and explains every row', async () => {
    const csv = [
      'Transaction ID,Client Reference,Beneficiary,Amount,Status,Reason',
      `MP251011.1001.A00001,${a.loanNumber},263771400001,${a.net},Successful,`,
      `,${b.loanNumber},263772400002,${b.net},Failed,Subscriber not registered`,
      `MP251011.1001.A00003,${c.loanNumber},263773400003,${c.net},Pending,`,
      `MP251011.1001.A00009,LN-0000-999999,263770000000,10.00,Successful,`,
    ].join('\n');
    const dry = (await results(batch.id, csv, true).expect(200)).body as PayoutResultsDto;
    expect(dry.dry_run).toBe(true);
    expect(dry.summary).toEqual({ confirm: 1, fail: 1, unresolved: 1, rejected: 1, already_done: 0 });
    expect(dry.rows.find((r) => r.reference === b.loanNumber)).toMatchObject({ outcome: 'fail', reason: 'Subscriber not registered' });
    expect(dry.rows.find((r) => r.reference === 'LN-0000-999999')).toMatchObject({ outcome: 'rejected', reason: 'Not a payout in this batch' });
    expect((await request(http).get(`/v1/loans/${a.loanId}`).set(as('officer'))).body.state).toBe('PENDING_DISBURSEMENT');
  });

  it('refuses a wrong amount, a duplicate row and a file without the columns it needs', async () => {
    const wrong = await results(batch.id, `Reference,Status,Amount\n${a.loanNumber},Successful,999.99\n${a.loanNumber},Successful,${a.net}`, true).expect(200);
    expect(wrong.body.rows[0]).toMatchObject({ outcome: 'rejected' });
    expect(wrong.body.rows[0].reason).toMatch(/does not match/);
    expect(wrong.body.rows[1]).toMatchObject({ outcome: 'confirm' }); // the first row was refused, so this is not a duplicate
    const dup = await results(batch.id, `Reference,Status\n${a.loanNumber},Successful\n${a.loanNumber},Successful`, true).expect(200);
    expect(dup.body.rows[1]).toMatchObject({ outcome: 'rejected', reason: 'This payout appears twice in the file' });
    const bad = await results(batch.id, 'Name,Phone\nX,0771', true).expect(422);
    expect(bad.body.detail).toMatch(/Columns found: Name, Phone/);
  });

  it('importing results confirms (ledger + ACTIVE), fails (loan can be paid again) and leaves the rest waiting', async () => {
    const csv = [
      'Transaction ID,Client Reference,Amount,Status,Reason',
      `MP251011.1001.A00001,${a.loanNumber},${a.net},Successful,`,
      `,${b.loanNumber},${b.net},Failed,Subscriber not registered`,
      `MP251011.1001.A00003,${c.loanNumber},${c.net},Pending,`,
    ].join('\n');
    const done = (await results(batch.id, csv, false).expect(200)).body as PayoutResultsDto;
    expect(done.summary).toMatchObject({ confirm: 1, fail: 1, unresolved: 1 });
    expect(done.batch).toMatchObject({ status: 'open', counts: { sent: 1, confirmed: 1, failed: 1 } });

    const live = (await request(http).get(`/v1/loans/${a.loanId}`).set(as('officer')).expect(200)).body;
    expect(live).toMatchObject({ state: 'ACTIVE', blockers: [] });
    expect(live.disbursements[0]).toMatchObject({ status: 'confirmed', provider_ref: 'MP251011.1001.A00001', batch_id: batch.id });
    const entries = (await request(http).get(`/v1/ledger/entries?loan_id=${a.loanId}`).set(as('admin')).expect(200)).body.data;
    expect(entries).toHaveLength(1);
    expect(entries[0].lines.map((l: { account_code: string; credit: string }) => [l.account_code, l.credit]))
      .toEqual(expect.arrayContaining([['DISBURSEMENT_CLEARING:ECOCASH', a.net]]));

    const failed = (await request(http).get(`/v1/loans/${b.loanId}`).set(as('officer')).expect(200)).body;
    expect(failed.state).toBe('PENDING_DISBURSEMENT');
    expect(failed.disbursements[0]).toMatchObject({ status: 'failed', last_error: 'EcoPay: Subscriber not registered' });
    // The failed one can be requested again, to a corrected wallet.
    await request(http).post(`/v1/loans/${b.loanId}/disbursements`).set(as('manager')).set('Idempotency-Key', `retry-${randomBytes(6).toString('hex')}`)
      .send({ channel: 'ecocash', wallet: '0772400022' }).expect(201);

    // Importing the same file again is harmless; a contradiction is refused, not applied.
    const again = (await results(batch.id, csv, false).expect(200)).body as PayoutResultsDto;
    expect(again.summary).toMatchObject({ confirm: 0, fail: 0, already_done: 2, unresolved: 1 });
    const contra = (await results(batch.id, `Reference,Status\n${a.loanNumber},Failed`, false).expect(200)).body as PayoutResultsDto;
    expect(contra.rows[0]).toMatchObject({ outcome: 'rejected' });
    expect((await request(http).get(`/v1/loans/${a.loanId}`).set(as('officer'))).body.state).toBe('ACTIVE');
  });

  it('the batch closes when the last payout is resolved; the trial balance stays balanced', async () => {
    const final = (await results(batch.id, `Reference,Status,Transaction ID\n${c.loanNumber},Completed,MP251012.0900.A00003`, false).expect(200)).body as PayoutResultsDto;
    expect(final.batch).toMatchObject({ status: 'closed', counts: { sent: 0, confirmed: 2, failed: 1 } });
    expect(final.batch.closed_at).toBeTruthy();
    const loan = (await request(http).get(`/v1/loans/${c.loanId}`).set(as('officer'))).body;
    const tb = await request(http).get(`/v1/ledger/trial-balance?currency=USD&as_of=${loan.disbursed_on}`).set(as('admin')).expect(200);
    expect(tb.body.balanced).toBe(true);
  });

  it('another organisation cannot see the batch', async () => {
    const byo = (await request(http).post('/v1/auth/login').send({ organisation: 'byo', email: 'manager@byo.demo', password: PASSWORD }).expect(200)).body.access_token;
    await request(http).get(`/v1/payout-batches/${batch.id}`).set({ Authorization: `Bearer ${byo}` }).expect(403);
  });
});

describe('configuration', () => {
  it('ecopay_batch is accepted in production; a batch needs batch mode', () => {
    const prod = {
      NODE_ENV: 'production', DATABASE_URL: 'postgres://x', JWT_SECRET: 'x'.repeat(32), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'), REDIS_URL: 'redis://x',
      WEB_ORIGIN: 'https://a.example', PUBLIC_API_URL: 'https://a.example', FILE_STORAGE: 's3', S3_BUCKET: 'b', CLAMAV_HOST: 'c', PAYOUT_PROVIDER: 'ecopay_batch',
    };
    expect(loadConfig(prod).PAYOUT_PROVIDER).toBe('ecopay_batch');
  });
});
