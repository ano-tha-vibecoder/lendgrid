/**
 * The app with SMS_PROVIDER=africala against a fake Africala (SMSALA) server: a reminder goes out with the token in
 * the body and the approved sender, keeps Africala's message id, and picks up the delivery report. No real messages.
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
const TOKEN = 'fakeAfricalaE2eToken';
const HARARE = '01926f00-0000-7000-8000-000000000001';

/** A stand-in for Africala: records what it receives and answers like SMSALA's documented API. */
const fake = { sent: [] as Record<string, string>[], dlr: new Map<number, string | null>(), seq: 100 };
let server: Server;
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};

const body = (req: IncomingMessage) => new Promise<string>((resolve) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => resolve(s)); });

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const json = (payload: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
    const input = JSON.parse((await body(req)) || 'null') as unknown;
    if (req.method === 'POST' && req.url === '/SendSmsV2') {
      const msg = (input as Record<string, string>[])[0]!;
      if (msg.apiToken !== TOKEN) return json({ IsSuccess: false, ErrorCode: 1, ErrorDescription: 'Invalid api token' });
      fake.sent.push(msg);
      const id = ++fake.seq;
      fake.dlr.set(id, null);
      return json([{ MessageId: id, OperationCode: 0, Status: 'Success', DlrStatus: null, UserReferenceId: null, DestinationAddress: msg.destinationAddress, Remarks: 'Message Submitted' }]);
    }
    if (req.method === 'POST' && req.url === '/Dlr/GetDetails') {
      const { apiToken, messageId } = input as { apiToken: string; messageId: number };
      if (apiToken !== TOKEN || !fake.dlr.has(messageId)) return json({ IsSuccess: false, ErrorCode: 2, ErrorDescription: 'Not found', ReturnData: [] });
      return json({ IsSuccess: true, ErrorCode: 0, ErrorDescription: 'OK', ReturnData: [{ MessageId: messageId, DlrStatus: fake.dlr.get(messageId) }] });
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-africala-')), WEB_ORIGIN: 'http://localhost:3000',
    SMS_PROVIDER: 'africala', AFRICALA_API_TOKEN: TOKEN, AFRICALA_SENDER_ID: 'LendGrid', AFRICALA_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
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

describe('Africala', () => {
  it('verification code and a reminder go through Africala; the reminder picks up its delivery report', async () => {
    const b = await request(http).post('/v1/borrowers').set(as('officer')).send({
      type: 'individual', first_name: 'Africala', last_name: 'Tester', date_of_birth: '1990-01-01', national_id: '63-900011 A 90', phone: '0771 900 011', district: 'Harare',
    }).expect(201);
    const borrowerId = b.body.borrower.id as string;
    await request(http).post(`/v1/borrowers/${borrowerId}/phone/verify/start`).set(as('officer')).expect(202);
    const otp = fake.sent.at(-1)!;
    expect(otp).toMatchObject({ apiToken: TOKEN, destinationAddress: '263771900011', sourceAddress: 'LendGrid', messageType: '2' });
    await request(http).post(`/v1/borrowers/${borrowerId}/phone/verify/confirm`).set(as('officer')).send({ code: /\b(\d{6})\b/.exec(otp.messageText!)![1] }).expect(200);
    await request(http).post(`/v1/borrowers/${borrowerId}/consents`).set(as('officer')).send({ purpose: 'data_processing', granted: true, text_version: 'v1', language: 'en', channel: 'branch' }).expect(201);

    const notifications = app.get(NotificationsService);
    const settings = (await request(http).get('/v1/collections/settings').set(as('admin')).expect(200)).body;
    await withTenant(database.db, HARARE, (tx) => notifications.queue(tx, {
      tenantId: HARARE, borrowerId, loanId: null, code: 'REMINDER_DUE', dedupeKey: 'africala-e2e:1', vars: { amount: 'US$38.50', due_date: today, loan_number: 'LN-TEST', pay_link: '' }, on: today,
    }, settings));
    const dispatched = await request(http).post('/v1/collections/dispatch').set(as('admin')).send({ now: new Date(`${today}T10:00:00+02:00`).toISOString() }).expect(200);
    expect(dispatched.body).toMatchObject({ sent: 1, failed: 0 });
    const list = async () => (await request(http).get(`/v1/notifications?borrower_id=${borrowerId}`).set(as('admin')).expect(200)).body.data as { status: string; delivery_status: string | null }[];
    expect((await list())[0]).toMatchObject({ status: 'sent', delivery_status: 'submitted' });

    // No report yet: still open. Then the network reports it delivered.
    expect(await notifications.refreshDelivery(HARARE)).toMatchObject({ checked: 1, delivered: 0 });
    fake.dlr.set(fake.seq, 'Delivered');
    expect(await notifications.refreshDelivery(HARARE)).toMatchObject({ checked: 1, delivered: 1 });
    expect((await list())[0]).toMatchObject({ delivery_status: 'delivered' });
  });

  it('admins see Africala with its sender and no balance figure', async () => {
    const status = (await request(http).get('/v1/notifications/sms-provider').set(as('admin')).expect(200)).body;
    expect(status).toMatchObject({ provider: 'africala', sender_id: 'LendGrid', balance: null, balance_error: null });
  });
});

describe('configuration', () => {
  const base = { DATABASE_URL: 'pglite://memory', JWT_SECRET: 'x'.repeat(32), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  it('needs a token and a sender id, and only the real API in production', () => {
    expect(() => loadConfig({ ...base, SMS_PROVIDER: 'africala' })).toThrow(/AFRICALA_API_TOKEN: required[\s\S]*AFRICALA_SENDER_ID: required/);
    expect(() => loadConfig({ ...base, SMS_PROVIDER: 'africala', AFRICALA_API_TOKEN: 'has spaces in it' })).toThrow(/no spaces/);
    const prod = {
      ...base, NODE_ENV: 'production', DATABASE_URL: 'postgres://x', REDIS_URL: 'redis://x', WEB_ORIGIN: 'https://a.example', PUBLIC_API_URL: 'https://a.example',
      FILE_STORAGE: 's3', S3_BUCKET: 'b', CLAMAV_HOST: 'c', PAYOUT_PROVIDER: 'none', SMS_PROVIDER: 'africala', AFRICALA_API_TOKEN: 'abcdefgh12', AFRICALA_SENDER_ID: 'LendGrid',
    };
    expect(() => loadConfig({ ...prod, AFRICALA_BASE_URL: 'http://evil.example' })).toThrow(/only the Africala API/);
    expect(loadConfig(prod).SMS_PROVIDER).toBe('africala');
  });
});
