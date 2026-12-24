/**
 * Instant decisions and document reading (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md). The Python reader is replaced
 * by an in-process HTTP stub, so the real client (auth header, content type, document kind, response validation) is
 * exercised. The reader itself is tested in services/scoring with pytest.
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
import { eq } from 'drizzle-orm';
import { applicationDocuments, DEMO_TENANTS, withTenant } from '@lendgrid/db';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

const PASSWORD = 'correct horse battery staple';
const TOKEN = randomBytes(24).toString('hex');
let app: INestApplication;
let http: App;
let database: Database;
let stub: Server;
const token: Record<string, string> = {};
const seen: { auth: string | undefined; type: string | undefined; kind: string | undefined }[] = [];
/** What the stub reads from the next document, by kind. */
const reads: Record<string, Record<string, string | null>> = {};
let down = false;
let product: string;

const form = {
  product: 'trader', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350, history: 'one', support: 'group', mukando: 'yes',
  checks: [4, 3, 5, 3, 4], employer: 'Acme Mining (Pvt) Ltd', net_monthly_income: '900.00',
};

beforeAll(async () => {
  stub = createServer((req, res) => {
    req.on('data', () => undefined);
    req.on('end', () => {
      const kind = req.headers['x-document-kind'] as string | undefined;
      seen.push({ auth: req.headers.authorization, type: req.headers['content-type'], kind });
      if (down) {
        res.writeHead(502).end();
        return;
      }
      const fields = { full_name: null, national_id: null, date_of_birth: null, employer: null, net_pay: null, gross_pay: null, pay_date: null, currency: null, ...reads[kind ?? ''] };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'read', engine: 'tesseract', fields, warnings: [] }));
    });
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-docs-')),
    SCORING_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, SCORING_TOKEN: TOKEN,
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

  // A new version of the trader product that asks for a payslip and approves small, clean applications at once.
  const active = (await request(http).get('/v1/products?status=active').set(as('officer')).expect(200)).body.data.find((x: { code: string }) => x.code === 'TRADER-WK');
  const drafts = await request(http).get('/v1/products?status=draft').set(as('admin')).expect(200);
  const draftId = drafts.body.data.find((x: { code: string }) => x.code === 'TRADER-WK')?.id
    ?? (await request(http).post(`/v1/products/${active.id}/revise`).set(as('admin')).expect(201)).body.id;
  const draft = await request(http).get(`/v1/products/${draftId}`).set(as('admin')).expect(200);
  const bad = await request(http).patch(`/v1/products/${draftId}`).set(as('admin')).set('If-Match', draft.headers.etag as string)
    .send({ policy: { ...draft.body.policy, instant_decision: { approve: { max_amount: '5000.00', min_score: 600 } } } }).expect(422);
  expect(bad.body.errors[0].path).toBe('policy.instant_decision.approve.max_amount');
  await request(http).patch(`/v1/products/${draftId}`).set(as('admin')).set('If-Match', draft.headers.etag as string)
    .send({ policy: { ...draft.body.policy, required_documents: ['id_front', 'stall_photo', 'payslip'], instant_decision: { approve: { max_amount: '150.00', min_score: 300 } } } })
    .expect(200);
  await request(http).post(`/v1/products/${draftId}/activate`).set(as('admin')).expect(200);
  product = draftId;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
  stub?.close();
});

beforeEach(() => {
  down = false;
  seen.length = 0;
  for (const k of Object.keys(reads)) delete reads[k];
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });

// Letters only: the name comparison reads words, and unique names keep the duplicate-borrower checks quiet.
const NAMES = ['Tendai', 'Rufaro', 'Nyasha', 'Tatenda', 'Chipo', 'Farai', 'Kudzai', 'Rutendo'];
const SURNAMES = ['Moyo', 'Ncube', 'Dube', 'Sibanda', 'Mutasa', 'Chikore', 'Zvobgo', 'Marufu'];
let seq = 0;

async function upload(ownerId: string, kind: string, mime: string): Promise<void> {
  const bytes = mime === 'application/pdf' ? Buffer.concat([Buffer.from('%PDF-1.4\n'), randomBytes(64)]) : Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64)]);
  const pre = await request(http).post('/v1/files/presign').set(as('officer'))
    .send({ owner_type: 'borrower', owner_id: ownerId, kind, mime, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }).expect(201);
  await request(http).put(pre.body.upload_url).set(pre.body.headers).send(bytes).expect(204);
  await request(http).post(`/v1/files/${pre.body.file_id}/complete`).set(as('officer')).expect(200);
}

/** A KYC-verified borrower with the three checklist files, and their details as printed on an ID. */
async function borrower() {
  seq += 1;
  const first = NAMES[seq % NAMES.length]!;
  const last = `${SURNAMES[seq % SURNAMES.length]!}${'abcdefghij'[Math.floor(seq / SURNAMES.length)]}`;
  const id = `63-5${String(seq).padStart(5, '0')} C ${String(20 + seq)}`;
  const dob = `1988-03-${String(seq).padStart(2, '0')}`;
  const b = await request(http).post('/v1/borrowers').set(as('officer'))
    .send({ type: 'individual', first_name: first, last_name: last, date_of_birth: dob, national_id: id, district: 'Harare' }).expect(201);
  const borrowerId = b.body.borrower.id as string;
  for (const purpose of ['data_processing', 'credit_bureau_check']) {
    await request(http).post(`/v1/borrowers/${borrowerId}/consents`).set(as('officer'))
      .send({ purpose, granted: true, text_version: 'v1', language: 'en', channel: 'branch' }).expect(201);
  }
  await upload(borrowerId, 'id_front', 'image/jpeg');
  await upload(borrowerId, 'stall_photo', 'image/jpeg');
  await upload(borrowerId, 'payslip', 'application/pdf');
  await request(http).post(`/v1/borrowers/${borrowerId}/kyc`).set(as('manager')).send({ check_type: 'document', result: 'pass' }).expect(201);
  return { borrowerId, idCard: { full_name: `${first} ${last}`.toUpperCase(), national_id: id, date_of_birth: dob } };
}

/** Created by the officer, submitted, verification started by the manager. */
async function inVerification(borrowerId: string, amount = '100.00') {
  const a = await request(http).post('/v1/applications').set(as('officer')).send({ borrower_id: borrowerId, product_id: product, amount, term: 8, purpose: 'Stock', form }).expect(201);
  await request(http).post(`/v1/applications/${a.body.id}/submit`).set(as('officer')).expect(200);
  const v = await request(http).post(`/v1/applications/${a.body.id}/verification/start`).set(as('manager')).expect(200);
  const doc = (kind: string) => (v.body.documents as { id: string; kind: string }[]).find((d) => d.kind === kind)!.id;
  return { id: a.body.id as string, docs: v.body.documents as { id: string; kind: string }[], doc };
}

const read = (appId: string, docId: string, who = 'manager') => request(http).post(`/v1/applications/${appId}/documents/${docId}/read`).set(as(who));

async function verifyAll(a: { id: string; docs: { id: string }[] }) {
  for (const d of a.docs) await request(http).post(`/v1/applications/${a.id}/documents/${d.id}`).set(as('manager')).send({ status: 'verified' }).expect(200);
}

describe('document reading', () => {
  it('reads the ID and payslip, compares them with the application and keeps no ID number in plain text', async () => {
    const { borrowerId, idCard } = await borrower();
    const a = await inVerification(borrowerId);
    reads.id_front = idCard;
    reads.payslip = { full_name: idCard.full_name, employer: 'ACME MINING PRIVATE LIMITED', net_pay: '950.00', gross_pay: '1200.00', pay_date: '2026-11-25', currency: 'USD' };

    const idRes = await read(a.id, a.doc('id_front')).expect(200);
    expect(seen).toEqual([{ auth: `Bearer ${TOKEN}`, type: 'image/jpeg', kind: 'id_front' }]);
    const idDoc = idRes.body.documents.find((d: { kind: string }) => d.kind === 'id_front');
    expect(idDoc.reading).toMatchObject({ status: 'read', provider: 'tesseract', stale: false, payslip: null });
    expect(Object.fromEntries(idDoc.reading.checks.map((c: { field: string; result: string }) => [c.field, c.result]))).toEqual({ name: 'match', national_id: 'match', date_of_birth: 'match' });

    const payRes = await read(a.id, a.doc('payslip')).expect(200);
    const payDoc = payRes.body.documents.find((d: { kind: string }) => d.kind === 'payslip');
    expect(Object.fromEntries(payDoc.reading.checks.map((c: { field: string; result: string }) => [c.field, c.result]))).toMatchObject({ name: 'match', employer: 'match', income: 'match' });
    expect(payDoc.reading.payslip).toMatchObject({ employer: 'ACME MINING PRIVATE LIMITED', net_pay: '950.00', currency: 'USD' });
    expect(payRes.body.fraud.status).toBe('clear');

    // Neither the API's answer nor the stored reading carries the ID number or date of birth in plain text.
    const digits = idCard.national_id.replace(/\D/g, '').slice(2, 8);
    expect(JSON.stringify(payRes.body)).not.toContain(digits);
    const stored = await withTenant(database.db, DEMO_TENANTS[0].id, (tx) =>
      tx.select({ reading: applicationDocuments.reading, enc: applicationDocuments.readingFieldsEnc }).from(applicationDocuments).where(eq(applicationDocuments.applicationId, a.id)));
    expect(stored.filter((r) => r.enc !== null)).toHaveLength(2);
    for (const row of stored) {
      expect(JSON.stringify(row.reading ?? null)).not.toContain(digits);
      expect(JSON.stringify(row.reading ?? null)).not.toContain(idCard.date_of_birth);
    }
  });

  it('flags a mismatch for the officer, never declines, and an ID belonging to another borrower is a fraud flag', async () => {
    const other = await borrower();
    const { borrowerId, idCard } = await borrower();
    const a = await inVerification(borrowerId);
    reads.id_front = { ...idCard, national_id: other.idCard.national_id };
    const res = await read(a.id, a.doc('id_front')).expect(200);
    const doc = res.body.documents.find((d: { kind: string }) => d.kind === 'id_front');
    expect(doc.reading.checks.find((c: { field: string }) => c.field === 'national_id').result).toBe('mismatch');
    expect(res.body.state).toBe('IN_VERIFICATION');
    expect(res.body.fraud.status).toBe('pending_review');
    expect(res.body.fraud.flags.map((f: { code: string }) => f.code)).toEqual(expect.arrayContaining(['DOCUMENT_ID_OTHER_BORROWER', 'DOCUMENT_MISMATCH']));
  });

  it('is for staff who verify only, for readable kinds only, and an outage stores nothing', async () => {
    const { borrowerId } = await borrower();
    const a = await inVerification(borrowerId);
    expect((await read(a.id, a.doc('id_front'), 'officer').expect(403)).body.code).toBe('PERMISSION_DENIED');
    expect((await read(a.id, a.doc('stall_photo')).expect(422)).body.code).toBe('NOT_READABLE');
    down = true;
    expect((await read(a.id, a.doc('id_front')).expect(503)).body.code).toBe('DOCUMENT_READER_UNAVAILABLE');
    const got = await request(http).get(`/v1/applications/${a.id}`).set(as('manager')).expect(200);
    expect(got.body.documents.every((d: { reading: unknown }) => d.reading === null)).toBe(true);
  });
});

describe('instant decisions', () => {
  it('approves a small, clean application when verification completes, recorded as the verifier', async () => {
    const { borrowerId, idCard } = await borrower();
    const a = await inVerification(borrowerId);
    reads.id_front = idCard;
    await read(a.id, a.doc('id_front')).expect(200);
    await verifyAll(a);
    const done = await request(http).post(`/v1/applications/${a.id}/verification/complete`).set(as('manager')).expect(200);
    expect(done.body.instant_decision).toMatchObject({ version: 'instant-1.0', outcome: 'approve', applied: true });
    expect(done.body.state).toBe('APPROVED');
    expect(done.body.decision).toMatchObject({ decision: 'approved', is_override: false });
  });

  it('sends anything above the limit to a person, with the reason', async () => {
    const { borrowerId } = await borrower();
    const a = await inVerification(borrowerId, '300.00');
    await verifyAll(a);
    const done = await request(http).post(`/v1/applications/${a.id}/verification/complete`).set(as('manager')).expect(200);
    expect(done.body.instant_decision).toMatchObject({ outcome: 'manual', applied: false });
    expect(done.body.instant_decision.reasons.join(' ')).toMatch(/above the instant-approval limit/);
    expect(done.body.state).toBe('IN_REVIEW');
  });

  it('sends an application with a document mismatch to a person even when the officer cleared the fraud flags', async () => {
    const { borrowerId, idCard } = await borrower();
    const a = await inVerification(borrowerId);
    reads.payslip = { full_name: idCard.full_name, employer: 'Some Other Company Ltd', net_pay: '950.00', currency: 'USD' };
    const res = await read(a.id, a.doc('payslip')).expect(200);
    if (res.body.fraud.status === 'pending_review') {
      await request(http).post(`/v1/applications/${a.id}/fraud-review`).set(as('manager')).send({ outcome: 'cleared', note: 'Checked the payslip' }).expect(200);
    }
    await verifyAll(a);
    const done = await request(http).post(`/v1/applications/${a.id}/verification/complete`).set(as('manager')).expect(200);
    expect(done.body.instant_decision.outcome).toBe('manual');
    expect(done.body.state).toBe('IN_REVIEW');
  });
});
