/**
 * Sprint 10 "done when": loans age correctly across month-ends, and reminders respect the caps. Also: interest and
 * fees become income on their due date, penalties on their dates and within the cap, reruns change nothing, cases
 * open, escalate and resolve, promises are settled, and contact hours and wording rules hold.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { addDays, bucketFor, daysBetween } from '@lendgrid/loan-engine';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { SMS_SENDER, type ConsoleSmsSender } from '../src/common/sms.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

// These tests walk the calendar day by day (months of daily runs), so they get more time than the default.
vi.setConfig({ testTimeout: 480_000, hookTimeout: 240_000 });
const PASSWORD = 'correct horse battery staple';
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};
const trader: Record<string, string> = {};
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare' }).format(new Date());

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-collections-')),
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  for (const org of ['harare', 'byo']) {
    const login = async (email: string) => (await request(http).post('/v1/auth/login').send({ organisation: org, email, password: PASSWORD }).expect(200)).body;
    token[`${org}:officer`] = (await login(`officer@${org}.demo`)).access_token;
    token[`${org}:manager`] = (await login(`manager@${org}.demo`)).access_token;
    const pending = { Authorization: `Bearer ${(await login(`admin@${org}.demo`)).access_token}` };
    const setup = await request(http).post('/v1/auth/mfa/setup').set(pending).expect(200);
    token[`${org}:admin`] = (await request(http).post('/v1/auth/mfa/enable').set(pending).send({ code: hotp(base32Decode(setup.body.secret), timeStep(Date.now())) }).expect(200)).body.access_token;
    const products = await request(http).get('/v1/products?status=active').set(as(org, 'officer')).expect(200);
    trader[org] = products.body.data.find((x: { code: string }) => x.code === 'TRADER-WK').id;
  }
}, 180_000);

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (org: string, who: string) => ({ Authorization: `Bearer ${token[`${org}:${who}`]}` });
const sms = () => app.get<ConsoleSmsSender>(SMS_SENDER).sent;
const key = () => `test-${randomBytes(8).toString('hex')}`;
const cents = (d: string) => Math.round(Number(d) * 100);
const form = { product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350, history: 'one', support: 'group', mukando: 'yes', checks: [4, 3, 5, 3, 4] };

let seq = 0;
async function activeLoan(org: string, language: 'en' | 'sn' | 'nd' = 'en'): Promise<{ id: string; borrowerId: string; phone: string; loan: { loan_number: string; schedule: { seq: number; due_on: string; total: string }[] } }> {
  seq += 1;
  const phone = `+26377177${String(seq).padStart(4, '0')}`;
  const b = await request(http).post('/v1/borrowers').set(as(org, 'officer')).send({
    type: 'individual', first_name: `Tari${seq}`, last_name: `Moyo${String.fromCharCode(64 + seq)}`, date_of_birth: `1986-05-${String(seq).padStart(2, '0')}`,
    national_id: `63-70000${String(seq).padStart(2, '0')} E ${10 + seq}`, phone: `0${phone.slice(4)}`, district: 'Harare', preferred_language: language,
  }).expect(201);
  const id = b.body.borrower.id as string;
  await request(http).post(`/v1/borrowers/${id}/phone/verify/start`).set(as(org, 'officer')).expect(202);
  await request(http).post(`/v1/borrowers/${id}/phone/verify/confirm`).set(as(org, 'officer')).send({ code: /\b(\d{6})\b/.exec(sms().at(-1)!.text)![1] }).expect(200);
  for (const purpose of ['data_processing', 'credit_bureau_check']) {
    await request(http).post(`/v1/borrowers/${id}/consents`).set(as(org, 'officer')).send({ purpose, granted: true, text_version: 'v1', language: 'en', channel: 'branch' }).expect(201);
  }
  for (const kind of ['id_front', 'stall_photo']) {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(32)]);
    const pre = await request(http).post('/v1/files/presign').set(as(org, 'officer'))
      .send({ owner_type: 'borrower', owner_id: id, kind, mime: 'image/jpeg', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }).expect(201);
    await request(http).put(pre.body.upload_url).set(pre.body.headers).send(bytes).expect(204);
    await request(http).post(`/v1/files/${pre.body.file_id}/complete`).set(as(org, 'officer')).expect(200);
  }
  await request(http).post(`/v1/borrowers/${id}/kyc`).set(as(org, 'manager')).send({ check_type: 'document', result: 'pass' }).expect(201);
  const a = await request(http).post('/v1/applications').set(as(org, 'officer')).send({ borrower_id: id, product_id: trader[org], amount: '300.00', term: 8, purpose: 'Stock', form }).expect(201);
  await request(http).post(`/v1/applications/${a.body.id}/submit`).set(as(org, 'officer')).expect(200);
  const v = await request(http).post(`/v1/applications/${a.body.id}/verification/start`).set(as(org, 'manager')).expect(200);
  for (const d of v.body.documents) await request(http).post(`/v1/applications/${a.body.id}/documents/${d.id}`).set(as(org, 'manager')).send({ status: 'verified' }).expect(200);
  const scored = await request(http).post(`/v1/applications/${a.body.id}/verification/complete`).set(as(org, 'manager')).expect(200);
  await request(http).post(`/v1/applications/${a.body.id}/decision`).set(as(org, 'manager')).send({ decision: 'approve', amount: scored.body.score.limit }).expect(200);
  const offer = await request(http).post(`/v1/applications/${a.body.id}/offer`).set(as(org, 'officer')).expect(201);
  await request(http).post(`/v1/loans/${offer.body.id}/offer/accept`).set(as(org, 'officer')).send({ code: /code (\d{6})/.exec(sms().at(-1)!.text)![1] }).expect(200);
  const d = await request(http).post(`/v1/loans/${offer.body.id}/disbursements`).set(as(org, 'manager')).set('Idempotency-Key', key()).send({ channel: 'cash' }).expect(201);
  await request(http).post(`/v1/disbursements/${d.body.id}/approve`).set(as(org, 'admin')).expect(200);
  await request(http).post(`/v1/disbursements/${d.body.id}/confirm`).set(as(org, 'manager')).send({ reference: `CASH-${seq}` }).expect(200);
  const loan = (await request(http).get(`/v1/loans/${offer.body.id}`).set(as(org, 'officer')).expect(200)).body;
  return { id: offer.body.id, borrowerId: id, phone, loan };
}

const run = (org: string, asOf: string) => request(http).post('/v1/collections/run').set(as(org, 'admin')).send({ as_of: asOf }).expect(200);
const dispatch = (org: string, date: string, time: string) => request(http).post('/v1/collections/dispatch').set(as(org, 'admin')).send({ now: new Date(`${date}T${time}:00+02:00`).toISOString() }).expect(200);
const getLoan = async (org: string, id: string) => (await request(http).get(`/v1/loans/${id}`).set(as(org, 'officer')).expect(200)).body;
const entries = async (org: string, loanId: string) => (await request(http).get(`/v1/ledger/entries?loan_id=${loanId}&limit=200`).set(as(org, 'admin')).expect(200)).body.data as { entry_type: string; effective_on: string; lines: { account_code: string; debit: string; credit: string }[] }[];

describe('daily job (harare)', () => {
  it('ages a loan by calendar days across month-ends, recognises interest when due, charges penalties on their dates', async () => {
    const { id, loan } = await activeLoan('harare');
    const first = loan.schedule[0]!.due_on;
    const last = addDays(first, 70);
    const monthEnds: string[] = [];

    for (let d = today; d <= last; d = addDays(d, 1)) {
      await run('harare', d);
      const l = await getLoan('harare', id);
      const expected = d > first ? daysBetween(first, d) : 0;
      expect({ d, dpd: l.days_past_due, bucket: l.arrears_bucket, state: l.state, aged: l.aged_on })
        .toEqual({ d, dpd: expected, bucket: bucketFor(expected), state: expected > 0 ? 'IN_ARREARS' : 'ACTIVE', aged: d });
      if (addDays(d, 1).slice(8) === '01') monthEnds.push(d);
    }
    expect(monthEnds.length).toBeGreaterThanOrEqual(2); // the range really crossed month ends

    const all = await entries('harare', id);
    const due = all.filter((e) => e.entry_type === 'INTEREST_DUE');
    expect(due).toHaveLength(8); // every instalment fell due in the window, each recognised once
    expect(due.map((e) => e.effective_on).sort()).toEqual(loan.schedule.map((i) => i.due_on).sort());
    // TRADER-WK: 5% of arrears per month after 3 days' grace → first charge on day 4, then monthly.
    const penalties = all.filter((e) => e.entry_type === 'PENALTY_CHARGE').map((e) => e.effective_on).sort();
    expect(penalties[0]).toBe(addDays(first, 4));
    expect(penalties.length).toBe(3);
    const tb = await request(http).get('/v1/ledger/trial-balance?currency=USD&as_of=2099-12-31').set(as('harare', 'admin')).expect(200);
    expect(tb.body.balanced).toBe(true);

    // A rerun of a finished day changes nothing.
    const before = (await entries('harare', id)).length;
    const again = await run('harare', last);
    expect(again.body.data).toHaveLength(1);
    expect(again.body.data[0].status).toBe('done');
    expect((await entries('harare', id)).length).toBe(before);

    // The case opened on day 1 and escalated after a week; paying everything cures the loan; the next run resolves the case.
    const cases = (await request(http).get('/v1/collections/worklist?assigned_to=all').set(as('harare', 'manager')).expect(200)).body.data;
    const c = cases.find((x: { loan: { id: string } }) => x.loan.id === id);
    expect(c).toMatchObject({ status: 'escalated', days_past_due: 70, bucket: '61-90' });
    expect(c.priority_score).toBeGreaterThan(0);
    const owed = (await getLoan('harare', id)).balances.outstanding.total;
    await request(http).post('/v1/payments').set(as('harare', 'manager')).set('Idempotency-Key', key()).send({ loan_id: id, amount: owed, method: 'cash' }).expect(201);
    expect((await getLoan('harare', id)).state).toBe('CLOSED');
    await run('harare', addDays(last, 1));
    const after = (await request(http).get(`/v1/collections/cases/${c.id}`).set(as('harare', 'manager')).expect(200)).body;
    expect(after).toMatchObject({ status: 'resolved', resolution: 'closed' });
  });

  it('records calls and promises; a promise is settled by what was paid', async () => {
    const start = (await request(http).get('/v1/collections/runs').set(as('harare', 'admin')).expect(200)).body.data[0].as_of as string;
    const { id, loan } = await activeLoan('harare');
    // The job's calendar is already past this loan's first due date (the first test walked it forward): one run ages it.
    const d = addDays(start, 1);
    expect(d > loan.schedule[0]!.due_on).toBe(true);
    await run('harare', d);
    const cases = (await request(http).get('/v1/collections/worklist?assigned_to=me').set(as('harare', 'officer')).expect(200)).body.data;
    const c = cases.find((x: { loan: { id: string } }) => x.loan.id === id);
    expect(c).toBeTruthy(); // assigned to the loan's officer
    await request(http).post(`/v1/collections/cases/${c.id}/actions`).set(as('harare', 'officer')).send({ type: 'visit', outcome: 'ptp', note: 'At the stall', gps: { lat: -17.8292, lng: 31.0522 } }).expect(201);
    const ptp = await request(http).post(`/v1/collections/cases/${c.id}/ptp`).set(as('harare', 'officer')).send({ amount: '10.00', promised_on: today }).expect(201);
    expect(ptp.body).toMatchObject({ status: 'ptp', open_promise: { amount: '10.00', promised_on: today } });
    expect(ptp.body.actions[0]).toMatchObject({ type: 'visit', outcome: 'ptp', gps: { lat: -17.8292, lng: 31.0522 }, user: { name: 'Demo Officer' } });
    await request(http).post('/v1/payments').set(as('harare', 'manager')).set('Idempotency-Key', key()).send({ loan_id: id, amount: '10.00', method: 'cash' }).expect(201);
    // Settled the day after the promised date (the job's calendar may be ahead of today; it uses the received date).
    await run('harare', addDays(d, 1));
    const detail = (await request(http).get(`/v1/collections/cases/${c.id}`).set(as('harare', 'officer')).expect(200)).body;
    expect(detail.promises[0]).toMatchObject({ status: 'kept', paid: '10.00' });
    await request(http).post(`/v1/collections/cases/${c.id}/ptp`).set(as('harare', 'officer')).send({ amount: '10.00', promised_on: addDays(today, 40) }).expect(422);
    await request(http).post(`/v1/collections/cases/${c.id}/actions`).set(as('harare', 'manager')).send({ type: 'call', outcome: 'no_answer' }).expect(201);

    // Referred to legal: people only from now on, no automated reminders.
    await request(http).patch(`/v1/collections/cases/${c.id}`).set(as('harare', 'manager')).send({ status: 'legal' }).expect(200);
    const before = (await request(http).get(`/v1/notifications?loan_id=${id}`).set(as('harare', 'manager')).expect(200)).body.data.length;
    for (let x = addDays(d, 2); x <= addDays(d, 15); x = addDays(x, 1)) await run('harare', x);
    expect((await request(http).get(`/v1/notifications?loan_id=${id}`).set(as('harare', 'manager')).expect(200)).body.data.length).toBe(before);
  });

  it('the field app logs a visit and a promise offline; replays apply once; the pull carries the worklist', async () => {
    const deviceId = '01926f00-0000-7000-8000-0000000000f1';
    await request(http).post('/v1/devices/register').set(as('harare', 'officer')).send({ device_id: deviceId, platform: 'android', app_version: '0.1.0' }).expect(200);
    const pull = await request(http).get(`/v1/sync/pull?device_id=${deviceId}&limit=50`).set(as('harare', 'officer')).expect(200);
    const worklist = pull.body.changes.worklist as { id: string; priority_score: number }[];
    expect(worklist.length).toBeGreaterThan(0);
    const caseId = worklist[0]!.id;
    const ids = { action: '01926f00-0000-7000-8000-0000000000a1', ptp: '01926f00-0000-7000-8000-0000000000a2' };
    const batch = {
      device_id: deviceId, batch_id: '01926f00-0000-7000-8000-0000000000b1',
      mutations: [
        { mutation_id: '01926f00-0000-7000-8000-0000000000c1', type: 'collection_action.create', client_ts: new Date().toISOString(),
          payload: { id: ids.action, case_id: caseId, action: { type: 'visit', outcome: 'not_home', gps: { lat: -17.83, lng: 31.05 }, performed_at: new Date(Date.now() - 3_600_000).toISOString() } } },
        { mutation_id: '01926f00-0000-7000-8000-0000000000c2', type: 'ptp.create', client_ts: new Date().toISOString(),
          payload: { id: ids.ptp, case_id: caseId, promise: { amount: '5.00', promised_on: addDays(today, 3) } } },
      ],
    };
    const first = await request(http).post('/v1/sync/push').set(as('harare', 'officer')).send(batch).expect(200);
    expect(first.body.results.map((r: { status: string }) => r.status)).toEqual(['applied', 'applied']);
    const again = await request(http).post('/v1/sync/push').set(as('harare', 'officer')).send(batch).expect(200);
    expect(again.body.results.map((r: { status: string }) => r.status)).toEqual(['duplicate', 'duplicate']);
    const detail = (await request(http).get(`/v1/collections/cases/${caseId}`).set(as('harare', 'officer')).expect(200)).body;
    expect(detail.actions.filter((a: { id: string }) => a.id === ids.action)).toHaveLength(1);
    expect(detail.promises.filter((x: { id: string }) => x.id === ids.ptp)).toHaveLength(1);
    expect(detail.status).toBe('ptp');
  });
});

describe('reminders (byo)', () => {
  it('respect the daily and weekly caps, contact hours and expiry, in the borrower’s language', async () => {
    await request(http).put('/v1/collections/settings').set(as('byo', 'admin'))
      .send({ reminders_enabled: true, send_from: '08:00', send_until: '18:00', max_per_day: 1, max_per_week: 2, reminder_offsets: [-3, 0, 1, 7] }).expect(200);
    await request(http).put('/v1/collections/settings').set(as('byo', 'manager')).send({}).expect(403);
    const { id, loan, phone } = await activeLoan('byo', 'sn');
    const end = addDays(loan.schedule[0]!.due_on, 21);

    // Day 1: a message queued for today is held outside contact hours, then sent inside them.
    const firstReminderDay = addDays(loan.schedule[0]!.due_on, -3);
    for (let d = today; d < firstReminderDay; d = addDays(d, 1)) await run('byo', d);
    await run('byo', firstReminderDay);
    // Queued for the start of contact hours: nothing goes out before 08:00.
    expect((await dispatch('byo', firstReminderDay, '06:30')).body.sent).toBe(0);
    expect((await dispatch('byo', firstReminderDay, '09:00')).body.sent).toBeGreaterThan(0);

    for (let d = addDays(firstReminderDay, 1); d < loan.schedule[0]!.due_on; d = addDays(d, 1)) {
      await run('byo', d);
      await dispatch('byo', d, '09:00');
    }
    // The due-day reminder is never dispatched on its day: it expires instead of going out late.
    const skipped = loan.schedule[0]!.due_on;
    await run('byo', skipped);
    for (let d = addDays(skipped, 1); d <= end; d = addDays(d, 1)) {
      await run('byo', d);
      await dispatch('byo', d, '09:00');
    }

    const all = (await request(http).get(`/v1/notifications?loan_id=${id}`).set(as('byo', 'manager')).expect(200)).body.data as { status: string; suppression_reason: string | null; sent_at: string | null; body: string; template_code: string }[];
    const sent = all.filter((n) => n.status === 'sent').map((n) => n.sent_at!).sort();
    const days = sent.map((s) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare' }).format(new Date(s)));
    expect(new Set(days).size).toBe(days.length); // at most one a day
    for (let i = 0; i < sent.length; i++) {
      const window = sent.filter((s) => new Date(s).getTime() > new Date(sent[i]!).getTime() - 7 * 86_400_000 && s <= sent[i]!);
      expect(window.length).toBeLessThanOrEqual(2); // at most two in any 7 days
    }
    expect(all.some((n) => n.suppression_reason === 'frequency_cap')).toBe(true);
    expect(all.some((n) => n.suppression_reason === 'outside_hours')).toBe(true);
    // Shona: the seed's override for the due-day reminder, and the platform draft for the others.
    const due = all.find((n) => n.template_code === 'REMINDER_DUE');
    expect(due?.body).toMatch(/^Mhoro Tari\d+, nhasi/);
    expect(all.find((n) => n.template_code === 'REMINDER_BEFORE')?.body).toContain('unofanira kubhadharwa');
    const texts = sms().filter((m) => m.to === phone).map((m) => m.text);
    expect(texts.length).toBe(sent.length + 2); // + the phone verification code and the offer
    expect(texts.every((t) => !t.includes('{{'))).toBe(true);
  });

  it('a revoked consent stops reminders; a reminder for an instalment paid meanwhile is dropped', async () => {
    const last = (await request(http).get('/v1/collections/runs').set(as('byo', 'admin')).expect(200)).body.data[0].as_of as string;
    const { id, borrowerId, loan } = await activeLoan('byo');
    // The job's calendar is ahead of today: use the first instalments whose T-3 is still in its future.
    const k = loan.schedule.findIndex((i) => addDays(i.due_on, -3) > last);
    expect(k).toBeGreaterThan(0);
    const next = loan.schedule[k]!;
    let d = addDays(last, 1);
    for (; d < addDays(next.due_on, -3); d = addDays(d, 1)) await run('byo', d);

    // T-3 for instalment k is queued; then everything up to and including it is paid before the dispatch.
    await run('byo', d);
    const owed = loan.schedule.slice(0, k + 1).reduce((t, i) => t + cents(i.total), 0);
    const loanNow = (await request(http).get(`/v1/loans/${id}`).set(as('byo', 'officer')).expect(200)).body;
    const penalties = cents(loanNow.balances.outstanding.penalty);
    await request(http).post('/v1/payments').set(as('byo', 'manager')).set('Idempotency-Key', key()).send({ loan_id: id, amount: ((owed + penalties) / 100).toFixed(2), method: 'cash' }).expect(201);
    await dispatch('byo', d, '10:00');
    let all = (await request(http).get(`/v1/notifications?loan_id=${id}`).set(as('byo', 'manager')).expect(200)).body.data as { status: string; suppression_reason: string | null; template_code: string }[];
    expect(all.find((n) => n.template_code === 'REMINDER_BEFORE')).toMatchObject({ status: 'suppressed', suppression_reason: 'paid' });

    // Consent withdrawn: the next instalment's reminders are held back.
    const b = (await request(http).get(`/v1/borrowers/${borrowerId}`).set(as('byo', 'manager')).expect(200)).body;
    const consent = b.consents.find((c: { purpose: string; active: boolean }) => c.purpose === 'data_processing' && c.active);
    await request(http).post(`/v1/borrowers/${borrowerId}/consents/${consent.id}/revoke`).set(as('byo', 'manager')).expect(200);
    for (d = addDays(d, 1); d <= loan.schedule[k + 1]!.due_on; d = addDays(d, 1)) { await run('byo', d); await dispatch('byo', d, '10:00'); }
    all = (await request(http).get(`/v1/notifications?loan_id=${id}`).set(as('byo', 'manager')).expect(200)).body.data;
    expect(all.filter((n) => n.status === 'sent')).toHaveLength(0);
    expect(all.map((n) => n.suppression_reason)).toContain('consent_revoked');
  });
});
