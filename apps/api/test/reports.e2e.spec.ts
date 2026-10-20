/**
 * Sprint 11 "done when": a partner's finance team can reconcile our PAR to theirs within 0.5%. We cannot hold their
 * figures here, so this pins what makes that possible: the PAR reconciliation export adds up, loan by loan, to exactly
 * the dashboard's figures for the same date, the dashboard's book equals the ledger's principal receivable, and
 * every loan is in or out of PAR by the stated definition. Also: breakdowns, trend, officer report, exports, access.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { addDays } from '@lendgrid/loan-engine';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { SMS_SENDER, type ConsoleSmsSender } from '../src/common/sms.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

vi.setConfig({ testTimeout: 480_000, hookTimeout: 240_000 });
const PASSWORD = 'correct horse battery staple';
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};
let trader: string;
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare' }).format(new Date());

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-reports-')),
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
  trader = (await request(http).get('/v1/products?status=active').set(as('officer')).expect(200)).body.data.find((x: { code: string }) => x.code === 'TRADER-WK').id;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });
const sms = () => app.get<ConsoleSmsSender>(SMS_SENDER).sent;
const key = () => `test-${randomBytes(8).toString('hex')}`;
const cents = (d: string) => Math.round(Number(d) * 100);
const form = { product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350, history: 'one', support: 'group', mukando: 'yes', checks: [4, 3, 5, 3, 4] };

let seq = 0;
async function activeLoan(gender: 'female' | 'male', paidAhead: number): Promise<{ id: string; number: string }> {
  seq += 1;
  const phone = `+26377188${String(seq).padStart(4, '0')}`;
  const b = await request(http).post('/v1/borrowers').set(as('officer')).send({
    type: 'individual', first_name: `Rep${seq}`, last_name: `Orter${String.fromCharCode(64 + seq)}`, date_of_birth: `1985-06-${String(seq).padStart(2, '0')}`, gender,
    national_id: `63-90000${String(seq).padStart(2, '0')} G ${10 + seq}`, phone: `0${phone.slice(4)}`, district: 'Harare',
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
  const a = await request(http).post('/v1/applications').set(as('officer')).send({ borrower_id: id, product_id: trader, amount: '300.00', term: 16, purpose: 'Stock', form }).expect(201);
  await request(http).post(`/v1/applications/${a.body.id}/submit`).set(as('officer')).expect(200);
  const v = await request(http).post(`/v1/applications/${a.body.id}/verification/start`).set(as('manager')).expect(200);
  for (const d of v.body.documents) await request(http).post(`/v1/applications/${a.body.id}/documents/${d.id}`).set(as('manager')).send({ status: 'verified' }).expect(200);
  const scored = await request(http).post(`/v1/applications/${a.body.id}/verification/complete`).set(as('manager')).expect(200);
  await request(http).post(`/v1/applications/${a.body.id}/decision`).set(as('manager')).send({ decision: 'approve', amount: scored.body.score.limit }).expect(200);
  const offer = await request(http).post(`/v1/applications/${a.body.id}/offer`).set(as('officer')).expect(201);
  await request(http).post(`/v1/loans/${offer.body.id}/offer/accept`).set(as('officer')).send({ code: /code (\d{6})/.exec(sms().at(-1)!.text)![1] }).expect(200);
  const d = await request(http).post(`/v1/loans/${offer.body.id}/disbursements`).set(as('manager')).set('Idempotency-Key', key()).send({ channel: 'cash' }).expect(201);
  await request(http).post(`/v1/disbursements/${d.body.id}/approve`).set(as('admin')).expect(200);
  await request(http).post(`/v1/disbursements/${d.body.id}/confirm`).set(as('manager')).send({ reference: `CASH-R${seq}` }).expect(200);
  const loan = (await request(http).get(`/v1/loans/${offer.body.id}`).set(as('officer')).expect(200)).body;
  const ahead = loan.schedule.slice(0, paidAhead).reduce((t: number, i: { total: string }) => t + cents(i.total), 0);
  if (ahead) await request(http).post('/v1/payments').set(as('manager')).set('Idempotency-Key', key()).send({ loan_id: loan.id, amount: (ahead / 100).toFixed(2), method: 'cash' }).expect(201);
  return { id: loan.id, number: loan.loan_number };
}

/** Parses our CSV (BOM, CRLF, quoted cells). */
function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (q) { if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); out.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) out.push([...row, cell]);
  return out;
}

async function download(exportId: string): Promise<string[][]> {
  const link = await request(http).get(`/v1/exports/${exportId}/url`).set(as('manager')).expect(200);
  const res = await request(http).get(new URL(link.body.url, 'http://x').pathname + new URL(link.body.url, 'http://x').search).buffer(true)
    .parse((r, cb) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
  return parseCsv((res.body as Buffer).toString('utf8'));
}

describe('reporting (harare)', () => {
  const loans: { id: string; number: string }[] = [];
  let end = '';

  it('the daily job writes snapshots; PAR reconciles loan by loan to the dashboard and to the ledger', async () => {
    loans.push(await activeLoan('female', 0), await activeLoan('male', 3), await activeLoan('female', 6), await activeLoan('male', 9), await activeLoan('female', 16));
    end = addDays(today, 75);
    for (let d = today; d <= end; d = addDays(d, 1)) await request(http).post('/v1/collections/run').set(as('admin')).send({ as_of: d }).expect(200);

    await request(http).get('/v1/reports/summary').set(as('officer')).expect(403);
    const summary = (await request(http).get(`/v1/reports/summary?from=${today}&to=${end}&currency=USD`).set(as('manager')).expect(200)).body;
    expect(summary.as_of).toBe(end);
    expect(summary.par_definition).toMatch(/PAR30 31\+/);
    // Four new live loans (the fifth was paid in full) plus the seed's migrated loan.
    expect(summary.book.active_loans).toBe(5);
    expect(summary.book.female_active_loans).toBe(3); // two new borrowers and the seed's Tendai Moyo
    expect(summary.flows.disbursed_count).toBe(5);
    expect(summary.flows.closed_loans).toBe(1);

    // Every loan is in or out of PAR by its days past due.
    const dpd = new Map<string, number>();
    for (const l of loans) dpd.set(l.number, (await request(http).get(`/v1/loans/${l.id}`).set(as('manager')).expect(200)).body.days_past_due);
    const exp = await request(http).post('/v1/exports').set(as('manager')).send({ type: 'par_reconciliation', currency: 'USD' }).expect(201);
    expect(exp.body).toMatchObject({ status: 'ready', params: { as_of: end, currency: 'USD' }, row_count: 5 });
    const rows = await download(exp.body.id);
    const [header, ...rest] = rows;
    expect(header).toEqual(['loan_number', 'borrower', 'currency', 'days_past_due', 'principal_outstanding', 'in_par1', 'in_par30', 'in_par90']);
    const loanRows = rest.filter((r) => r[0] && !r[0].startsWith('#') && !['outstanding_principal', 'par1', 'par30', 'par90'].includes(r[0]));
    expect(loanRows).toHaveLength(5);
    for (const r of loanRows) {
      const days = Number(r[3]);
      if (dpd.has(r[0]!)) expect(days).toBe(dpd.get(r[0]!));
      expect([r[5], r[6], r[7]]).toEqual([days > 0 ? '1' : '0', days > 30 ? '1' : '0', days > 90 ? '1' : '0']);
    }
    const sum = (col: number) => loanRows.filter((r) => r[col] === '1').reduce((t, r) => t + cents(r[4]!), 0);
    const total = loanRows.reduce((t, r) => t + cents(r[4]!), 0);
    expect(cents(summary.book.par1.amount)).toBe(sum(5));
    expect(cents(summary.book.par30.amount)).toBe(sum(6));
    expect(cents(summary.book.par90.amount)).toBe(sum(7));
    expect(cents(summary.book.outstanding_principal)).toBe(total);
    expect(summary.book.par30.ratio_bps).toBe(Math.round((sum(6) * 10_000) / total));
    // The file states its own difference against the dashboard: zero.
    for (const label of ['outstanding_principal', 'par1', 'par30', 'par90']) expect(rest.find((r) => r[0] === label)?.[7]).toBe('difference 0.00');

    // And the book equals the ledger: principal receivable on the trial balance for the same date.
    const tb = (await request(http).get(`/v1/ledger/trial-balance?currency=USD&as_of=${end}`).set(as('admin')).expect(200)).body;
    const receivable = tb.rows.find((r: { code: string }) => r.code === 'LOAN_PRINCIPAL_RECEIVABLE');
    expect(cents(receivable.balance)).toBe(total); // a 0% difference, against the 0.5% the partner allows
  });

  it('breakdowns add up to the total; the trend has a point a day; the officer report carries the flows', async () => {
    for (const group of ['branch', 'product', 'officer']) {
      const r = (await request(http).get(`/v1/reports/portfolio?group_by=${group}&currency=USD&as_of=${end}`).set(as('manager')).expect(200)).body;
      expect(r.groups.reduce((t: number, g: { outstanding_principal: string }) => t + cents(g.outstanding_principal), 0)).toBe(cents(r.total.outstanding_principal));
      expect(r.groups.reduce((t: number, g: { par30: { amount: string } }) => t + cents(g.par30.amount), 0)).toBe(cents(r.total.par30.amount));
      expect(r.groups.every((g: { label: string }) => g.label.length > 0)).toBe(true);
    }
    const trend = (await request(http).get(`/v1/reports/par?from=${today}&to=${end}`).set(as('manager')).expect(200)).body;
    expect(trend.points).toHaveLength(76);
    // Day one: the five new loans are all current, so the only loan that can be in PAR30 is the seed's migrated loan,
    // which nobody pays during the test. Its unpaid 15 Sept 2026 instalment makes it 31+ days late from 16 Oct 2026, so
    // pin day one to that loan's own aging, not to the calendar (asserting 0 here broke on 16 Oct 2026).
    const seedId = (await request(http).get('/v1/loans?loan_number=HRE-2026-SEED01').set(as('manager')).expect(200)).body.data[0].id;
    const seed = (await request(http).get(`/v1/loans/${seedId}`).set(as('manager')).expect(200)).body;
    const seedDaysLateOnDayOne = seed.days_past_due - (trend.points.length - 1);
    const dayOne = (await request(http).get(`/v1/reports/portfolio?group_by=none&currency=USD&as_of=${today}`).set(as('manager')).expect(200)).body;
    expect(dayOne.as_of).toBe(today);
    expect(cents(dayOne.total.par30.amount)).toBe(seedDaysLateOnDayOne > 30 ? cents(seed.principal_outstanding) : 0);
    expect(trend.points[0].par30_bps).toBe(dayOne.total.par30.ratio_bps);
    expect(trend.points.at(-1).par30_bps).toBeGreaterThan(trend.points[0].par30_bps);
    const officers = (await request(http).get(`/v1/reports/officers?from=${today}&to=${end}`).set(as('manager')).expect(200)).body;
    const demo = officers.rows.find((r: { officer: { name: string } }) => r.officer.name === 'Demo Officer');
    expect(demo.flows.disbursed_count).toBe(5);
    expect(cents(demo.flows.collected)).toBeGreaterThan(0);
    expect(demo.flows.collection_rate_bps).toBeGreaterThan(0);
  });

  it('a payment made after the morning run counts in that day once the next day runs', async () => {
    const before = (await request(http).get(`/v1/reports/summary?from=${end}&to=${end}`).set(as('manager')).expect(200)).body.flows.collected;
    await request(http).post('/v1/payments').set(as('manager')).set('Idempotency-Key', key()).send({ loan_id: loans[0]!.id, amount: '7.00', method: 'cash', received_on: today }).expect(201);
    // Received today (real date): the snapshot for today is finalised by the run for tomorrow.
    await request(http).post('/v1/reports/snapshots').set(as('admin')).send({ as_of: addDays(today, 1) }).expect(200);
    const day = (await request(http).get(`/v1/reports/summary?from=${today}&to=${today}`).set(as('manager')).expect(200)).body.flows;
    expect(cents(day.collected)).toBeGreaterThanOrEqual(700);
    expect((await request(http).get(`/v1/reports/summary?from=${end}&to=${end}`).set(as('manager')).expect(200)).body.flows.collected).toBe(before);
  });

    it('loan tape, arrears list and the draft RBZ extract; access is controlled and every export is audited', async () => {
    const tape = await request(http).post('/v1/exports').set(as('manager')).send({ type: 'loan_tape' }).expect(201);
    const rows = await download(tape.body.id);
    expect(rows[0]!.slice(0, 5)).toEqual(['loan_number', 'legacy_loan_number', 'borrower', 'branch', 'product_code']);
    expect(rows.slice(1).filter((r) => r[0]).length).toBe(tape.body.row_count);
    expect(rows.find((r) => r[0] === loans[4]!.number)?.[8]).toBe('CLOSED');
    // The seed's migrated loan carries its old number.
    expect(rows.find((r) => r[0] === 'HRE-2026-SEED01')?.[1]).toBe('OLD/HRE/0001');

    const arrears = await request(http).post('/v1/exports').set(as('manager')).send({ type: 'arrears' }).expect(201);
    const late = (await download(arrears.body.id)).slice(1).filter((r) => r[0]);
    expect(late.every((r) => Number(r[5]) > 0)).toBe(true);
    expect(late.map((r) => Number(r[5]))).toEqual([...late.map((r) => Number(r[5]))].sort((a, b) => b - a));

    const rbz = await request(http).post('/v1/exports').set(as('manager')).send({ type: 'rbz_return' }).expect(201);
    const text = (await download(rbz.body.id)).map((r) => r.join(',')).join('\n');
    expect(text).toContain('DRAFT RBZ return');
    expect(text).toMatch(/gender,female,3,/);
    expect(text).not.toMatch(/Rep\d/); // aggregates only, no names

    await request(http).post('/v1/exports').set(as('officer')).send({ type: 'loan_tape' }).expect(403);
    const list = (await request(http).get('/v1/exports').set(as('manager')).expect(200)).body.data;
    expect(list.slice(0, 3).map((e: { type: string }) => e.type)).toEqual(['rbz_return', 'arrears', 'loan_tape']);
  });
});
