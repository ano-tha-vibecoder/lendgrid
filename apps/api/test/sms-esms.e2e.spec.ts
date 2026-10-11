/**
 * The app with SMS_PROVIDER=esms against a fake eSMS Africa server: phone verification goes out through it, reminders
 * keep the provider's message id and pick up its delivery status, a send that may have reached the provider is never
 * retried, and admins can see the provider and send a test text. No real messages are sent.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { withTenant } from '@lendgrid/db';
import { createApp } from '../src/app.js';
import { todayInHarare } from '../src/common/business-date.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { NotificationsService } from '../src/modules/collections/index.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

const PASSWORD = 'correct horse battery staple';
const KEY = 'esms_test_e2eFakeServerKey';
const HARARE = '01926f00-0000-7000-8000-000000000001';

/** A stand-in for eSMS Africa: records what it receives and answers as told. */
const fake = {
  sent: [] as { auth: string; to: string; text: string; sender_id?: string }[],
  next: [] as ('ok' | 'error500' | 'insufficient')[],
  statuses: new Map<string, string>(),
  seq: 0,
};
let server: Server;
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};

const body = (req: IncomingMessage) => new Promise<string>((resolve) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => resolve(s)); });

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const json = (status: number, payload: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
    if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, { detail: 'invalid api key' });
    if (req.method === 'POST' && req.url === '/api/messages/send') {
      const msg = JSON.parse(await body(req)) as { to: string; text: string; sender_id?: string };
      const mode = fake.next.shift() ?? 'ok';
      if (mode === 'error500') return json(500, { detail: 'internal error' });
      if (mode === 'insufficient') return json(422, { detail: { code: 'insufficient_balance', message: 'Balance too low' } });
      fake.sent.push({ auth: req.headers.authorization!, ...msg });
      const id = `msg_${++fake.seq}`;
      fake.statuses.set(id, 'submitted');
      return json(200, { id, status: 'submitted', segments: 1 });
    }
    const m = /^\/api\/messages\/([\w-]+)$/.exec(req.url ?? '');
    if (req.method === 'GET' && m) return fake.statuses.has(m[1]!) ? json(200, { id: m[1], status: fake.statuses.get(m[1]!) }) : json(404, { detail: 'not found' });
    if (req.method === 'GET' && req.url === '/api/balance') return json(200, { balance: 42.5, currency: 'USD', sms_estimate: 1000 });
    return json(404, { detail: 'not found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-esms-')), WEB_ORIGIN: 'http://localhost:3000',
    SMS_PROVIDER: 'esms', ESMS_API_KEY: KEY, ESMS_SENDER_ID: 'LendGrid', ESMS_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  const login = async (email: string) => (await request(http).post('/v1/auth/login').send({ organisation: 'harare', email, password: PASSWORD }).expect(200)).body;
  token.officer = (await login('officer@harare.demo')).access_token;
  const pending = { Authorization: `Bearer ${(await login('admin@harare.demo')).access_token}` };
  const setup = await request(http).post('/v1/auth/mfa/setup').set(pending).expect(200);
  token.admin = (await request(http).post('/v1/auth/mfa/enable').set(pending).send({ code: hotp(base32Decode(setup.body.secret), timeStep(Date.now())) }).expect(200)).body.access_token;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await database?.close();
  await new Promise((resolve) => server?.close(resolve));
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });
const today = todayInHarare();
const dispatch = () => request(http).post('/v1/collections/dispatch').set(as('admin')).send({ now: new Date(`${today}T10:00:00+02:00`).toISOString() }).expect(200);
let borrowerId: string;

/** Queues one reminder for the borrower, as the daily job would. */
async function queueReminder(key: string): Promise<void> {
  const notifications = app.get(NotificationsService);
  const settings = (await request(http).get('/v1/collections/settings').set(as('admin')).expect(200)).body;
  const created = await withTenant(database.db, HARARE, (tx) => notifications.queue(tx, {
    tenantId: HARARE, borrowerId, loanId: null, code: 'REMINDER_DUE', dedupeKey: key, vars: { amount: 'US$38.50', due_date: today, loan_number: 'LN-TEST', pay_link: '' }, on: today,
  }, settings));
  expect(created).toBe(true);
}
const messages = async () => (await request(http).get(`/v1/notifications?borrower_id=${borrowerId}`).set(as('admin')).expect(200)).body.data as { status: string; delivery_status: string | null; last_error: string | null }[];

describe('eSMS Africa', () => {
  it('sends the phone verification code through eSMS with the key and sender id', async () => {
    const b = await request(http).post('/v1/borrowers').set(as('officer')).send({
      type: 'individual', first_name: 'Esms', last_name: 'Tester', date_of_birth: '1990-01-01', national_id: '63-900001 E 90', phone: '0771 900 001', district: 'Harare',
    }).expect(201);
    borrowerId = b.body.borrower.id;
    await request(http).post(`/v1/borrowers/${borrowerId}/phone/verify/start`).set(as('officer')).expect(202);
    const otp = fake.sent.at(-1)!;
    expect(otp).toMatchObject({ auth: `Bearer ${KEY}`, to: '+263771900001', sender_id: 'LendGrid' });
    const code = /\b(\d{6})\b/.exec(otp.text)![1];
    await request(http).post(`/v1/borrowers/${borrowerId}/phone/verify/confirm`).set(as('officer')).send({ code }).expect(200);
    await request(http).post(`/v1/borrowers/${borrowerId}/consents`).set(as('officer')).send({ purpose: 'data_processing', granted: true, text_version: 'v1', language: 'en', channel: 'branch' }).expect(201);
  });

  it('a reminder keeps the provider id and picks up delivery from eSMS', async () => {
    // Several reminders to one borrower in a day below: lift the daily cap for this test.
    const { reminders_enabled, send_from, send_until, reminder_offsets } = (await request(http).get('/v1/collections/settings').set(as('admin')).expect(200)).body;
    await request(http).put('/v1/collections/settings').set(as('admin')).send({ reminders_enabled, send_from, send_until, reminder_offsets, max_per_day: 5, max_per_week: 14 }).expect(200);
    await queueReminder('esms-e2e:1');
    const before = fake.sent.length;
    expect((await dispatch()).body).toMatchObject({ sent: 1, failed: 0 });
    expect(fake.sent).toHaveLength(before + 1);
    expect((await messages())[0]).toMatchObject({ status: 'sent', delivery_status: 'submitted' });

    fake.statuses.set(`msg_${fake.seq}`, 'delivered');
    expect(await app.get(NotificationsService).refreshDelivery(HARARE)).toMatchObject({ checked: 1, delivered: 1, failed: 0 });
    expect((await messages())[0]).toMatchObject({ delivery_status: 'delivered' });
  });

  it('a send that may have reached eSMS is not retried; one it certainly refused is', async () => {
    await queueReminder('esms-e2e:2');
    fake.next.push('error500');
    const before = fake.sent.length;
    expect((await dispatch()).body).toMatchObject({ sent: 0, failed: 1 });
    const unknown = (await messages()).find((m) => m.status === 'failed')!;
    expect(unknown.last_error).toMatch(/Not retried, so the borrower is not texted twice/);
    expect((await dispatch()).body).toMatchObject({ sent: 0, failed: 0 });
    expect(fake.sent).toHaveLength(before);

    await queueReminder('esms-e2e:3');
    fake.next.push('insufficient');
    expect((await dispatch()).body).toMatchObject({ sent: 0, waiting: 1 });
    expect((await dispatch()).body).toMatchObject({ sent: 1 });
  });

  it('admins see the provider, its balance and recent delivery, and can send a test text', async () => {
    await request(http).get('/v1/notifications/sms-provider').set(as('officer')).expect(403);
    const status = (await request(http).get('/v1/notifications/sms-provider').set(as('admin')).expect(200)).body;
    expect(status).toEqual({ provider: 'esms', sender_id: 'LendGrid', balance: { amount: '42.50', currency: 'USD' }, balance_error: null, last_48h: { sent: 2, delivered: 1, failed: 0, pending: 1 } });

    await request(http).post('/v1/notifications/sms-test').set(as('admin')).send({ to: 'not a number' }).expect(422);
    const test = await request(http).post('/v1/notifications/sms-test').set(as('admin')).send({ to: '0772 900 002' }).expect(200);
    expect(test.body.provider_ref).toMatch(/^msg_/);
    expect(fake.sent.at(-1)).toMatchObject({ to: '+263772900002' });
    expect(fake.sent.at(-1)!.text).toMatch(/test message/);
  });

  it('a failed send on a staff action is a clear error, not a crash', async () => {
    const b = await request(http).post('/v1/borrowers').set(as('officer')).send({
      type: 'individual', first_name: 'Esms', last_name: 'Second', date_of_birth: '1991-01-01', national_id: '63-900003 E 91', phone: '0771 900 003', district: 'Harare',
    }).expect(201);
    fake.next.push('error500');
    const res = await request(http).post(`/v1/borrowers/${b.body.borrower.id}/phone/verify/start`).set(as('officer')).expect(502);
    expect(res.body).toMatchObject({ code: 'SMS_SEND_FAILED' });
    expect(res.body.detail).toMatch(/may still arrive/);
  });
});

describe('configuration', () => {
  const base = { DATABASE_URL: 'pglite://memory', JWT_SECRET: 'x'.repeat(32), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  it('needs a key for esms, and a live key in production', () => {
    expect(() => loadConfig({ ...base, SMS_PROVIDER: 'esms' })).toThrow(/ESMS_API_KEY: required/);
    // docker compose passes unset variables as empty strings.
    expect(loadConfig({ ...base, SMS_PROVIDER: '', ESMS_API_KEY: '', ESMS_SENDER_ID: '' }).SMS_PROVIDER).toBeUndefined();
    expect(() => loadConfig({ ...base, SMS_PROVIDER: 'esms', ESMS_API_KEY: 'not-a-key' })).toThrow(/must look like esms_live/);
    const prod = {
      ...base, NODE_ENV: 'production', DATABASE_URL: 'postgres://x', REDIS_URL: 'redis://x', WEB_ORIGIN: 'https://a.example', PUBLIC_API_URL: 'https://a.example',
      FILE_STORAGE: 's3', S3_BUCKET: 'b', CLAMAV_HOST: 'c', PAYOUT_PROVIDER: 'none', SMS_PROVIDER: 'esms',
    };
    expect(() => loadConfig({ ...prod, ESMS_API_KEY: 'esms_test_abc' })).toThrow(/test key delivers nothing/);
    expect(() => loadConfig({ ...prod, ESMS_API_KEY: 'esms_live_abc', ESMS_BASE_URL: 'http://evil.example/api' })).toThrow(/only the eSMS Africa API/);
    expect(loadConfig({ ...prod, ESMS_API_KEY: 'esms_live_abc' }).SMS_PROVIDER).toBe('esms');
  });
});
