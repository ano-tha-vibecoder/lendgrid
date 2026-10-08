/**
 * Sprint 12 loan-book migration: a lender's live loans come over from a CSV as at a cutover date. The dry run shows the
 * computed balances against the lender's stated ones; the real run creates borrowers, loans and one balanced opening
 * entry per loan; re-running a file skips what is already migrated; the daily job and payment matching carry on from
 * the cutover without booking pre-cutover income twice.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import type { LoanImportResultDto, LoanImportRowDto } from '@lendgrid/schemas';
import { createApp } from '../src/app.js';
import { todayInHarare } from '../src/common/business-date.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';
import { parseLoanBook } from '../src/modules/migration/migration.service.js';

const PASSWORD = 'correct horse battery staple';
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-migration-')), WEB_ORIGIN: 'http://localhost:3000',
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  const login = async (email: string) => (await request(http).post('/v1/auth/login').send({ organisation: 'harare', email, password: PASSWORD }).expect(200)).body;
  token.manager = (await login('manager@harare.demo')).access_token;
  const pending = { Authorization: `Bearer ${(await login('admin@harare.demo')).access_token}` };
  const setup = await request(http).post('/v1/auth/mfa/setup').set(pending).expect(200);
  token.admin = (await request(http).post('/v1/auth/mfa/enable').set(pending).send({ code: hotp(base32Decode(setup.body.secret), timeStep(Date.now())) }).expect(200)).body.access_token;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });
const key = () => `test-${randomBytes(8).toString('hex')}`;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const cutover = addDays(todayInHarare(), -1);

// TRADER-WK: flat 10% a month, weekly. $260 over 8 weeks → $32.50 principal + $6.00 interest = $38.50 a week.
const HEADER = 'Legacy Loan Number,National ID,First Name,Last Name,Date of Birth,Gender,Phone,Phone Verified,Language,Branch Code,Officer Email,Consent Data Processing,Product Code,Principal,Term,Disbursed On,Repaid to Date,Stated Principal Outstanding,Stated Total Outstanding';
const ROWS = [
  // 4 instalments due by the cutover, all paid: up to date.
  `OLD/HRE/1001,63-700001 M 11,Rudo,Mlambo,1985-02-11,F,0771 700 001,yes,sn,HRE,officer@harare.demo,yes,TRADER-WK,260.00,8,${addDays(cutover, -28)},154.00,130.00,154.00`,
  // 6 due by the cutover, 1 paid: in arrears since instalment 2.
  `OLD/HRE/1002,63-700002 M 12,Tendai,Ncube,1979-07-30,M,0772 700 002,no,en,HRE,,no,TRADER-WK,"$260.00",8,${addDays(cutover, -42)},38.50,227.50,269.50`,
  // The lender's figure is $10 off: a mismatch.
  `OLD/HRE/1003,63-700003 M 13,Chipo,Banda,,,,,,,,,TRADER-WK,260.00,8,${addDays(cutover, -14)},77.00,205.00,`,
  // Same borrower as line 2, second loan.
  `OLD/HRE/1004,63-700001 M 11,Rudo,Mlambo,1985-02-11,F,,no,,,,,TRADER-WK,100.00,4,${addDays(cutover, -3)},0,100.00,`,
  `OLD/HRE/1005,63-700005 M 15,Farai,Moyo,,,,,,,,,NO-SUCH,260.00,8,${addDays(cutover, -7)},0,,`,
  `OLD/HRE/1006,63-700006 M 16,Nyasha,Dube,,,,,,,,,TRADER-WK,260.00,8,${addDays(cutover, -56)},308.00,,`,
  `OLD/HRE/1007,not-an-id,Tapiwa,Sibanda,,,,,,,,,TRADER-WK,260.00,8,${addDays(cutover, -7)},0,,`,
  `OLD/HRE/1001,63-700008 M 18,Kuda,Phiri,,,,,,,,,TRADER-WK,260.00,8,${addDays(cutover, -7)},0,,`,
  `OLD/HRE/1009,63-700009 M 19,Vimbai,Zulu,,,,,,,,,TRADER-WK,260.00,8,${addDays(cutover, 1)},0,,`,
];
const CSV = [HEADER, ...ROWS].join('\r\n');

const post = (body: object, who = 'admin', k: string | null = key()) => {
  const r = request(http).post('/v1/loan-imports').set(as(who));
  return (k ? r.set('Idempotency-Key', k) : r).send(body);
};
const row = (res: LoanImportResultDto, legacy: string, line?: number): LoanImportRowDto =>
  res.rows.find((r) => r.legacy_number === legacy && (line === undefined || r.line === line))!;
const entries = async (loanId: string) =>
  (await request(http).get(`/v1/ledger/entries?loan_id=${loanId}`).set(as('admin')).expect(200)).body.data as { entry_type: string; effective_on: string; lines: { account_code: string; debit: string; credit: string }[] }[];

describe('parseLoanBook', () => {
  it('needs the required columns and refuses unknown ones', () => {
    const title = (csv: string) => { try { parseLoanBook(csv, cutover); return null; } catch (e) { return (e as { title?: string }).title; } };
    expect(title('legacy_loan_number,national_id\nA,B')).toMatch(/^The file is missing columns: first_name, last_name, product_code/);
    expect(title(`${HEADER},Notes\n`)).toBe('Unknown column: notes');
  });
  it('cleans amounts, dates and flags, and keeps real line numbers', () => {
    const [r] = parseLoanBook(`﻿${HEADER}\r\n\r\nold/hre/77,63-700001 M 11,A,B,11/02/1985,f,0771700001,Y,Shona,,,1,trader-wk,"1,260.00",8,01/02/2026,0,,`, cutover);
    expect(r).toMatchObject({
      line: 3, error: null, legacyNumber: 'OLD/HRE/77', nationalId: '63700001M11', dateOfBirth: '1985-02-11', gender: 'female', phone: '+263771700001', phoneVerified: true,
      language: 'sn', consent: true, productCode: 'TRADER-WK', principal: '1260.00', disbursedOn: '2026-02-01',
    });
  });
});

describe('loan-book import', () => {
  let dry: LoanImportResultDto;
  let done: LoanImportResultDto;

  it('dry run: computes each loan from the product and compares it with the stated balances, writing nothing', async () => {
    await post({ csv: CSV, cutover_on: cutover }, 'manager').expect(403);
    await post({ csv: CSV, cutover_on: addDays(todayInHarare(), 1) }).expect(422);
    dry = (await post({ csv: CSV, cutover_on: cutover, filename: 'book.csv' }, 'admin', null).expect(200)).body;
    expect(dry).toMatchObject({ id: null, dry_run: true, totals: { rows: 9, ready: 3, mismatch: 1, duplicate: 0, rejected: 5, borrowers_created: 2 } });

    expect(row(dry, 'OLD/HRE/1001', 2)).toMatchObject({
      outcome: 'ready', currency: 'USD', principal: '260.00', repaid_to_date: '154.00', message: null, borrower: { name: 'Rudo Mlambo', national_id_masked: '63-******-M11', existing: false },
      computed: { principal_outstanding: '130.00', interest_fees_due: '0.00', total_outstanding: '154.00', days_past_due: 0, next_due_on: addDays(cutover, 7) },
      difference: { principal_outstanding: '0.00', total_outstanding: '0.00' }, loan_id: null,
    });
    expect(row(dry, 'OLD/HRE/1002')).toMatchObject({ outcome: 'ready', computed: { principal_outstanding: '227.50', interest_fees_due: '30.00', total_outstanding: '269.50', days_past_due: 28 } });
    expect(row(dry, 'OLD/HRE/1003')).toMatchObject({ outcome: 'mismatch', stated: { principal_outstanding: '205.00', total_outstanding: null }, difference: { principal_outstanding: '-10.00' } });
    expect(row(dry, 'OLD/HRE/1003').message).toMatch(/Principal outstanding differs by -10.00/);
    expect(row(dry, 'OLD/HRE/1004')).toMatchObject({ outcome: 'ready', borrower: { name: 'Rudo Mlambo', existing: true } });
    expect(row(dry, 'OLD/HRE/1004').message).toMatch(/Same borrower as line 2/);
    expect(row(dry, 'OLD/HRE/1005').message).toMatch(/No live product with code NO-SUCH/);
    expect(row(dry, 'OLD/HRE/1006')).toMatchObject({ outcome: 'rejected' });
    expect(row(dry, 'OLD/HRE/1006').message).toMatch(/Repaid in full/);
    expect(row(dry, 'OLD/HRE/1007').message).toMatch(/National ID/);
    expect(row(dry, 'OLD/HRE/1001', 9).message).toMatch(/Same legacy loan number as line 2/);
    expect(row(dry, 'OLD/HRE/1009').message).toMatch(/after the cutover/);
    expect(dry.by_currency.USD).toEqual({ loans: 3, principal: '620.00', principal_outstanding: '457.50', interest_fees_due: '30.00', repaid_to_date: '192.50' });
    // Nothing written: no imports, no loans with these numbers.
    expect((await request(http).get('/v1/loan-imports').set(as('admin')).expect(200)).body.data.map((i: { filename: string }) => i.filename)).not.toContain('book.csv');
    expect((await request(http).get('/v1/loans?loan_number=OLD/HRE/1001').set(as('manager')).expect(200)).body.data).toHaveLength(0);
  }, 60_000);

  it('import: needs an Idempotency-Key; creates borrowers, loans and one balanced opening entry per loan', async () => {
    await post({ csv: CSV, cutover_on: cutover, dry_run: false }, 'admin', null).expect(428);
    const k = key();
    done = (await post({ csv: CSV, cutover_on: cutover, filename: 'book.csv', dry_run: false }, 'admin', k).expect(200)).body;
    expect(done.id).toEqual(expect.any(String));
    expect(done.totals).toMatchObject({ rows: 9, imported: 3, mismatch: 1, duplicate: 0, rejected: 5, borrowers_created: 2 });
    expect(row(done, 'OLD/HRE/1003')).toMatchObject({ outcome: 'mismatch', loan_id: null });
    const a = row(done, 'OLD/HRE/1001', 2);
    expect(a).toMatchObject({ outcome: 'imported', loan_number: expect.stringMatching(/^LN-\d{4}-\d{6}$/) });
    // The same key again is the same import.
    expect((await post({ csv: CSV, cutover_on: cutover, dry_run: false }, 'admin', k).expect(200)).body).toMatchObject({ id: done.id, rows: [] });

    const loan = (await request(http).get(`/v1/loans/${a.loan_id}`).set(as('manager')).expect(200)).body;
    expect(loan).toMatchObject({
      legacy_number: 'OLD/HRE/1001', import_id: done.id, state: 'ACTIVE', application_id: null, principal: '260.00', principal_outstanding: '130.00',
      disbursed_on: addDays(cutover, -28), days_past_due: 0, aged_on: cutover, officer: { name: expect.any(String) },
    });
    expect(loan.schedule.map((i: { status: string }) => i.status)).toEqual(['paid', 'paid', 'paid', 'paid', 'pending', 'pending', 'pending', 'pending']);
    // Search by the old number finds it.
    expect((await request(http).get('/v1/loans?loan_number=old/hre/1001').set(as('manager')).expect(200)).body.data[0].id).toBe(a.loan_id);
    expect(await entries(a.loan_id!)).toEqual([expect.objectContaining({
      entry_type: 'OPENING_BALANCE', effective_on: cutover,
      lines: expect.arrayContaining([
        expect.objectContaining({ account_code: 'LOAN_PRINCIPAL_RECEIVABLE', debit: '130.00' }), expect.objectContaining({ account_code: 'MIGRATION_OPENING', credit: '130.00' }),
      ]),
    })]);

    const b = (await request(http).get(`/v1/loans/${row(done, 'OLD/HRE/1002').loan_id}`).set(as('manager')).expect(200)).body;
    expect(b).toMatchObject({ state: 'IN_ARREARS', days_past_due: 28, arrears_bucket: '8-30', balances: { overdue: expect.any(String) } });
    const [opening] = await entries(b.id);
    expect(opening!.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ account_code: 'LOAN_PRINCIPAL_RECEIVABLE', debit: '227.50' }), expect.objectContaining({ account_code: 'INTEREST_RECEIVABLE', debit: '30.00' }),
      expect.objectContaining({ account_code: 'MIGRATION_OPENING', credit: '257.50' }),
    ]));
    expect((await request(http).get('/v1/ledger/trial-balance?currency=USD&as_of=2099-12-31').set(as('admin')).expect(200)).body.balanced).toBe(true);

    // Borrowers: one for both of Rudo's loans, with the legacy consent and phone verification the file declared.
    const rudo = (await request(http).get(`/v1/borrowers/${loan.borrower.id}`).set(as('manager')).expect(200)).body;
    expect(rudo).toMatchObject({ source: 'import', phone_verified: true, preferred_language: 'sn' });
    expect(rudo.consents).toEqual([expect.objectContaining({ purpose: 'data_processing', channel: 'legacy_import', active: true })]);
    expect((await request(http).get(`/v1/loans/${row(done, 'OLD/HRE/1004').loan_id}`).set(as('manager')).expect(200)).body.borrower.id).toBe(loan.borrower.id);
    const tendai = (await request(http).get(`/v1/borrowers/${b.borrower.id}`).set(as('manager')).expect(200)).body;
    expect(tendai).toMatchObject({ phone_verified: false, consents: [] });

    const list = (await request(http).get('/v1/loan-imports').set(as('admin')).expect(200)).body.data;
    expect(list[0]).toMatchObject({ id: done.id, cutover_on: cutover, filename: 'book.csv', rows: { total: 9, imported: 3, duplicate: 0, rejected: 6 }, borrowers_created: 2 });
  }, 60_000);

  it('re-running the file skips what was migrated; the mismatch goes in once accepted', async () => {
    const again = (await post({ csv: CSV, cutover_on: cutover, dry_run: false, accept_mismatches: true }).expect(200)).body as LoanImportResultDto;
    expect(again.totals).toMatchObject({ imported: 1, duplicate: 4, rejected: 4, borrowers_created: 1 });
    expect(row(again, 'OLD/HRE/1001', 2)).toMatchObject({ outcome: 'duplicate', loan_id: row(done, 'OLD/HRE/1001', 2).loan_id });
    const c = row(again, 'OLD/HRE/1003');
    expect(c).toMatchObject({ outcome: 'imported', difference: { principal_outstanding: '-10.00' } });
    // The computed figure wins.
    expect((await request(http).get(`/v1/loans/${c.loan_id}`).set(as('manager')).expect(200)).body.principal_outstanding).toBe('195.00');
  }, 60_000);

  it('payments quoting the old number find the loan; the daily job does not recognise pre-cutover interest again', async () => {
    const preview = await request(http).post('/v1/payments/import').set(as('manager')).send({
      provider: 'bank', currency: 'USD', dry_run: true, csv: `date,amount,reference,transaction_id\n${todayInHarare()},38.50,PAYMENT OLD/HRE/1002 T NCUBE,BANK-MIG-1\n`,
    }).expect(200);
    expect(preview.body.rows[0]).toMatchObject({ outcome: 'allocated', loan_number: row(done, 'OLD/HRE/1002').loan_number });

    const id = row(done, 'OLD/HRE/1002').loan_id!;
    await request(http).post('/v1/collections/run').set(as('admin')).send({ as_of: addDays(cutover, 7) }).expect(200);
    const due = (await entries(id)).filter((e) => e.entry_type === 'INTEREST_DUE');
    // Instalment 7 falls due a week after the cutover; 1–6 were booked in the old system.
    expect(due.map((e) => e.effective_on)).toEqual([addDays(cutover, 7)]);
    // Nor are penalties charged for days the old system handled (the catch-up reaches back past the cutover).
    expect((await entries(id)).filter((e) => e.entry_type === 'PENALTY_CHARGE' && e.effective_on <= cutover)).toEqual([]);
    const loan = (await request(http).get(`/v1/loans/${id}`).set(as('manager')).expect(200)).body;
    expect(loan).toMatchObject({ state: 'IN_ARREARS', days_past_due: 35 });
    expect((await request(http).get('/v1/ledger/trial-balance?currency=USD&as_of=2099-12-31').set(as('admin')).expect(200)).body.balanced).toBe(true);
  }, 240_000);
});
