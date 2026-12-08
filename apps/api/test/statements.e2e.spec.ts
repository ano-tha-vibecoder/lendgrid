/**
 * Sprint 7: statement analysis. The Python extraction service is replaced by an in-process HTTP stub, so the real
 * client (auth header, content type, response validation) is exercised. The service itself is tested in
 * services/scoring with pytest.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';

const PASSWORD = 'correct horse battery staple';
const TOKEN = randomBytes(24).toString('hex');
let app: INestApplication;
let http: App;
let database: Database;
let stub: Server;
const token: Record<string, string> = {};
const seen: { auth: string | undefined; type: string | undefined; hint: string | undefined; bytes: number }[] = [];
let mode: 'ok' | 'down' | 'edited' | 'unsupported' = 'ok';

/** Four months of a market trader's wallet: daily customer payments, weekly stock purchases, balances that add up. */
function rows(edit = false) {
  const out: { date: string; time: string; description: string; amount: string; balance: string; page: number; reference: string }[] = [];
  let bal = 2000; // cents
  for (let d = 0; d < 120; d++) {
    const date = new Date(Date.UTC(2026, 5, 1 + d)).toISOString().slice(0, 10);
    const add = (desc: string, cents: number) => {
      bal += cents;
      out.push({ date, time: '10:00:00', description: desc, amount: (cents / 100).toFixed(2), balance: (bal / 100).toFixed(2), page: 1 + Math.floor(out.length / 25), reference: `PP${d}.${out.length}` });
    };
    add(`Received from 0772${String(100000 + (d % 9)).padStart(6, '0')} (Send Money)`, 1500 + (d % 5) * 300);
    if (d % 7 === 0) add('Merchant payment Mbare wholesaler', -4000);
  }
  if (edit) {
    out[40]!.balance = (Number(out[40]!.balance) + 50).toFixed(2);
    out[80]!.balance = (Number(out[80]!.balance) + 50).toFixed(2);
  }
  return out;
}

function parseResult() {
  const base = { parser: 'ecocash', parser_version: '1.0.0', source: 'ecocash', currency: 'USD', pages: 6, skipped_rows: 0, error: null, service_version: '0.1.0' };
  if (mode === 'unsupported') {
    return { ...base, parse_status: 'unsupported', parser: null, parser_version: null, source: null, currency: null, period_start: null, period_end: null, pages: 1, transactions: [], tamper_flags: [], error: 'The PDF has no text layer (a scan or photo). Ask for the original statement download.' };
  }
  const tx = rows(mode === 'edited');
  return {
    ...base, parse_status: 'parsed', period_start: tx[0]!.date, period_end: tx.at(-1)!.date, transactions: tx,
    tamper_flags: mode === 'edited' ? [{ code: 'incremental_update', severity: 'high', detail: 'The file was saved 1 more time(s) after it was first written.' }] : [],
  };
}

beforeAll(async () => {
  stub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, type: req.headers['content-type'], hint: req.headers['x-source-hint'] as string | undefined, bytes: Buffer.concat(chunks).length });
      if (mode === 'down') {
        res.writeHead(502).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(parseResult()));
    });
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-stmt-')),
    SCORING_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, SCORING_TOKEN: TOKEN,
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  const login = async (email: string) => (await request(http).post('/v1/auth/login').send({ organisation: 'harare', email, password: PASSWORD }).expect(200)).body;
  token.officer = (await login('officer@harare.demo')).access_token;
  token.manager = (await login('manager@harare.demo')).access_token;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
  stub?.close();
});

beforeEach(() => {
  mode = 'ok';
  seen.length = 0;
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });

let seq = 0;
async function borrower(purposes = ['data_processing', 'credit_bureau_check', 'statement_analysis']): Promise<string> {
  seq += 1;
  const b = await request(http).post('/v1/borrowers').set(as('officer')).send({
    type: 'individual', first_name: `Wallet${seq}`, last_name: 'Holder', date_of_birth: '1990-01-01',
    national_id: `63-40000${String(seq).padStart(2, '0')} B ${String(10 + seq)}`, phone: null, district: 'Harare',
  }).expect(201);
  const id = b.body.borrower.id as string;
  for (const purpose of purposes) {
    await request(http).post(`/v1/borrowers/${id}/consents`).set(as('officer')).send({ purpose, granted: true, text_version: 'v1', language: 'en', channel: 'branch' }).expect(201);
  }
  return id;
}

async function upload(ownerId: string, kind: string, bytes: Buffer, mime: string): Promise<string> {
  const pre = await request(http).post('/v1/files/presign').set(as('officer'))
    .send({ owner_type: 'borrower', owner_id: ownerId, kind, mime, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }).expect(201);
  await request(http).put(pre.body.upload_url).set(pre.body.headers).send(bytes).expect(204);
  await request(http).post(`/v1/files/${pre.body.file_id}/complete`).set(as('officer')).expect(200);
  return pre.body.file_id as string;
}

const pdf = () => Buffer.concat([Buffer.from('%PDF-1.4\n'), randomBytes(64)]);
const analyse = (b: string, fileId: string, hint?: string) =>
  request(http).post(`/v1/borrowers/${b}/statements`).set(as('officer')).send({ file_id: fileId, ...(hint ? { source_hint: hint } : {}) });

describe('statement analysis', () => {
  it('sends the PDF to the service and stores derived insights; a retry returns the same analysis', async () => {
    const b = await borrower();
    const file = await upload(b, 'statement', pdf(), 'application/pdf');
    const res = await analyse(b, file, 'ecocash').expect(201);
    expect(seen).toEqual([{ auth: `Bearer ${TOKEN}`, type: 'application/pdf', hint: 'ecocash', bytes: 73 }]);
    expect(res.body).toMatchObject({ parse_status: 'parsed', parser: 'ecocash', currency: 'USD', row_count: 138, tamper_flags: [], error: null });
    expect(res.body.insights.months).toBe(4);
    expect(res.body.insights.quality).toMatchObject({ level: 'good', issues: [] });
    expect(res.body.insights.by_category.map((c: { category: string }) => c.category)).toEqual(['business_in', 'supplier']);
    expect(Number(res.body.insights.avg_monthly_income)).toBeGreaterThan(500);
    // Derived figures only: no descriptions or phone numbers in what the API returns.
    expect(JSON.stringify(res.body)).not.toMatch(/(?<![0-9a-f])0772\d{6}(?![0-9a-f])|Mbare|Received from/);

    const again = await analyse(b, file).expect(201);
    expect(again.body.id).toBe(res.body.id);
    expect(seen).toHaveLength(1);
    const list = await request(http).get(`/v1/borrowers/${b}/statements`).set(as('manager')).expect(200);
    expect(list.body.data.map((s: { id: string }) => s.id)).toEqual([res.body.id]);
  });

  it('refuses without statement-analysis consent, before reading the file', async () => {
    const b = await borrower(['data_processing']);
    const file = await upload(b, 'statement', pdf(), 'application/pdf');
    const res = await analyse(b, file).expect(409);
    expect(res.body.code).toBe('CONSENT_REQUIRED');
    expect(seen).toHaveLength(0);
  });

  it('only accepts a statement PDF of this borrower', async () => {
    const b = await borrower();
    const other = await borrower();
    const photo = await upload(b, 'stall_photo', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(16)]), 'image/jpeg');
    await analyse(b, photo).expect(422);
    const theirs = await upload(other, 'statement', pdf(), 'application/pdf');
    await analyse(b, theirs).expect(422);
    expect(seen).toHaveLength(0);
  });

  it('flags a statement whose balances do not add up, alongside the service’s file checks', async () => {
    mode = 'edited';
    const b = await borrower();
    const res = await analyse(b, await upload(b, 'statement', pdf(), 'application/pdf')).expect(201);
    expect(res.body.tamper_flags.map((f: { code: string }) => f.code)).toEqual(['incremental_update', 'balance_discontinuity']);
    expect(res.body.tamper_flags[1]).toMatchObject({ severity: 'high', label: 'Balances do not add up' });
    expect(res.body.insights.quality.level).toBe('poor');
  });

  it('keeps an unreadable statement with the reason; a service outage stores nothing and can be retried', async () => {
    mode = 'unsupported';
    const b = await borrower();
    const scan = await analyse(b, await upload(b, 'statement', pdf(), 'application/pdf')).expect(201);
    expect(scan.body).toMatchObject({ parse_status: 'unsupported', insights: null, row_count: 0 });
    expect(scan.body.error).toMatch(/no text layer/);

    mode = 'down';
    const file = await upload(b, 'statement', pdf(), 'application/pdf');
    const down = await analyse(b, file).expect(503);
    expect(down.body.code).toBe('STATEMENT_SERVICE_UNAVAILABLE');
    expect((await request(http).get(`/v1/borrowers/${b}/statements`).set(as('officer')).expect(200)).body.data).toHaveLength(1);
    mode = 'ok';
    expect((await analyse(b, file).expect(201)).body.parse_status).toBe('parsed');
  });
});

describe('scoring with a statement', () => {
  it('uses the latest parsed statement at verification, and the run replays identically', async () => {
    const b = await borrower();
    await analyse(b, await upload(b, 'statement', pdf(), 'application/pdf')).expect(201);
    for (const kind of ['id_front', 'stall_photo']) await upload(b, kind, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(32)]), 'image/jpeg');
    await request(http).post(`/v1/borrowers/${b}/kyc`).set(as('manager')).send({ check_type: 'document', result: 'pass' }).expect(201);
    const products = await request(http).get('/v1/products?status=active').set(as('officer')).expect(200);
    const trader = products.body.data.find((x: { code: string }) => x.code === 'TRADER-WK');
    const form = { product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350, history: 'one', support: 'group', mukando: 'yes', checks: [4, 3, 5, 3, 4] };
    const a = await request(http).post('/v1/applications').set(as('officer')).send({ borrower_id: b, product_id: trader.id, amount: '300.00', term: 8, purpose: 'Stock', form }).expect(201);
    await request(http).post(`/v1/applications/${a.body.id}/submit`).set(as('officer')).expect(200);
    const v = await request(http).post(`/v1/applications/${a.body.id}/verification/start`).set(as('manager')).expect(200);
    for (const d of v.body.documents) await request(http).post(`/v1/applications/${a.body.id}/documents/${d.id}`).set(as('manager')).send({ status: 'verified' }).expect(200);
    // Test borrowers share a name pattern, date of birth or phone, so fraud checks flag them; a reviewer clears them first.
    if (v.body.fraud.status === 'pending_review') {
      await request(http).post(`/v1/applications/${a.body.id}/fraud-review`).set(as('manager')).send({ outcome: 'cleared', note: 'Test borrowers: checked' }).expect(200);
    }
    const scored = await request(http).post(`/v1/applications/${a.body.id}/verification/complete`).set(as('manager')).expect(200);
    expect(scored.body.score.statement).toMatchObject({ level: 'good', issues: [] });
    const replay = await request(http).get(`/v1/applications/${a.body.id}/replay`).set(as('manager')).expect(200);
    expect(replay.body).toMatchObject({ status: 'match' });
  });

  it('stops using a statement once its consent is revoked', async () => {
    const b = await borrower();
    await analyse(b, await upload(b, 'statement', pdf(), 'application/pdf')).expect(201);
    const consents = await request(http).get(`/v1/borrowers/${b}`).set(as('officer')).expect(200);
    const sa = consents.body.consents.find((c: { purpose: string }) => c.purpose === 'statement_analysis');
    await request(http).post(`/v1/borrowers/${b}/consents/${sa.id}/revoke`).set(as('officer')).send({ reason: 'Borrower asked' }).expect(200);
    const file = await upload(b, 'statement', pdf(), 'application/pdf');
    expect((await analyse(b, file).expect(409)).body.code).toBe('CONSENT_REQUIRED');
  });
});
