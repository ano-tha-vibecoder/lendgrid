/**
 * Borrowers, files, consent, phone OTP and KYC end to end: real Nest app, PGlite as lendgrid_app, local-disk storage.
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
import { auditLog, DEMO_TENANTS, withTenant } from '@lendgrid/db';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { SMS_SENDER, type ConsoleSmsSender } from '../src/common/sms.js';
import { ConsentsService } from '../src/modules/borrowers/index.js';

const PASSWORD = 'correct horse battery staple';
let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-files-')),
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  for (const [key, org, email] of [
    ['officer', 'harare', 'officer@harare.demo'],
    ['manager', 'harare', 'manager@harare.demo'],
    ['byoOfficer', 'byo', 'officer@byo.demo'],
  ] as const) {
    token[key] = (await request(http).post('/v1/auth/login').send({ organisation: org, email, password: PASSWORD }).expect(200)).body.access_token;
  }
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });
const HARARE = DEMO_TENANTS[0].id;

const rudo = {
  type: 'individual', first_name: 'Rudo', last_name: 'Chikore', date_of_birth: '1990-06-01', gender: 'female', national_id: '63-123456 A 78',
  phone: '0771 234 567', district: 'Harare', business: { sector: 'retail_clothing', premises: 'market_stall', verified_daily_sales: '35.50' },
};
const create = (who: string, body: object) => request(http).post('/v1/borrowers').set(as(who)).send(body);
let rudoId: string;

const auditActions = (entityId: string) =>
  withTenant(database.db, HARARE, async (tx) => (await tx.select({ action: auditLog.action }).from(auditLog).where(and(eq(auditLog.entityId, entityId)))).map((a) => a.action));

describe('onboarding and duplicates', () => {
  it('creates an individual with a business profile; ID and phone are masked by default', async () => {
    const res = await create('officer', rudo).expect(201);
    rudoId = res.body.borrower.id;
    expect(res.body.possible_duplicates).toEqual([]);
    expect(res.body.borrower).toMatchObject({
      display_name: 'Rudo Chikore', national_id: '63-******-A78', phone: '+263 77 *** **67', date_of_birth: '1990-**-**', pii_visible: false,
      phone_verified: false, kyc_status: 'pending', business: { sector: 'retail_clothing', verified_daily_sales: '35.50', currency: 'USD' },
    });
  });

  it('blocks a second borrower with the same ID number, however it is typed', async () => {
    const res = await create('officer', { ...rudo, first_name: 'R.', national_id: '63123456a78', phone: null }).expect(409);
    expect(res.body).toMatchObject({ code: 'DUPLICATE_BORROWER', errors: [{ path: 'national_id', message: rudoId }] });
  });

  it('flags (but allows) a shared phone or the same name and date of birth', async () => {
    const res = await create('officer', { ...rudo, first_name: 'CHIKORE', last_name: 'rudo', national_id: null, phone: '+263771234567' }).expect(201);
    expect(res.body.possible_duplicates).toEqual([{ borrower_id: rudoId, display_name: 'Rudo Chikore', matched_on: ['phone', 'name_and_dob'] }]);
    expect(res.body.borrower.risk_flags).toEqual(['possible_duplicate']);
  });

  it('keeps tenants apart: the same ID is a new borrower elsewhere, and harare borrowers are invisible to byo', async () => {
    await create('byoOfficer', rudo).expect(201);
    await request(http).get(`/v1/borrowers/${rudoId}`).set(as('byoOfficer')).expect(404);
    const search = await request(http).get('/v1/borrowers?national_id=63-123456A78').set(as('byoOfficer')).expect(200);
    expect(search.body.data.map((b: { id: string }) => b.id)).not.toContain(rudoId);
  });

  it('finds borrowers by ID number, phone or name', async () => {
    for (const q of ['national_id=63%20123456%20A%2078', 'phone=%2B263771234567', 'q=chikore']) {
      const res = await request(http).get(`/v1/borrowers?${q}`).set(as('officer')).expect(200);
      expect(res.body.data.map((b: { id: string }) => b.id), q).toContain(rudoId);
    }
  });

  it('validates Zimbabwean phone and ID formats', async () => {
    const res = await create('officer', { ...rudo, national_id: '12345', phone: '0242 123456' }).expect(422);
    expect(res.body.errors.map((e: { path: string }) => e.path).sort()).toEqual(['national_id', 'phone']);
  });
});

describe('PII access', () => {
  it('refuses to reveal without borrower.view_pii', async () => {
    await request(http).get(`/v1/borrowers/${rudoId}?reveal=pii`).set(as('officer')).expect(403);
  });

  it('masks search results even for users who may reveal (lists are not audited reads)', async () => {
    const res = await request(http).get('/v1/borrowers?q=chikore').set(as('manager')).expect(200);
    const phones = res.body.data.map((b: { phone: string | null }) => b.phone).filter(Boolean);
    expect(phones.length).toBeGreaterThan(0);
    for (const phone of phones) expect(phone).toContain('***');
  });

  it('reveals for a manager and writes a pii.read audit record naming the fields', async () => {
    const res = await request(http).get(`/v1/borrowers/${rudoId}?reveal=pii`).set(as('manager')).expect(200);
    expect(res.body).toMatchObject({ national_id: '63-123456 A 78', phone: '+263771234567', date_of_birth: '1990-06-01', pii_visible: true });
    expect(await auditActions(rudoId)).toContain('pii.read');
  });
});

describe('files', () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(200)]);
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const presign = (body: object) => request(http).post('/v1/files/presign').set(as('officer')).send({ owner_type: 'borrower', owner_id: rudoId, ...body });
  let photoId: string;

  it('uploads through a presigned URL, verifies the bytes on complete, and serves a short-lived link', async () => {
    const pre = await presign({ kind: 'id_front', mime: 'image/jpeg', size: jpeg.length, sha256: sha(jpeg) }).expect(201);
    await request(http).post(`/v1/files/${pre.body.file_id}/complete`).set(as('officer')).expect(409); // nothing uploaded yet
    await request(http).put(pre.body.upload_url).set(pre.body.headers).send(jpeg).expect(204);
    const done = await request(http).post(`/v1/files/${pre.body.file_id}/complete`).set(as('officer')).expect(200);
    expect(done.body).toMatchObject({ status: 'uploaded', scan_status: 'not_scanned' });
    photoId = pre.body.file_id;

    const link = await request(http).get(`/v1/files/${photoId}/url`).set(as('officer')).expect(200);
    const bytes = await request(http).get(link.body.url).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    }).expect(200);
    expect(Buffer.compare(bytes.body as Buffer, jpeg)).toBe(0);
    expect(await auditActions(photoId)).toEqual(expect.arrayContaining(['file.presign', 'file.upload', 'pii.read']));
  });

  it('refuses bytes that do not match the declared hash, and tampered or expired tokens', async () => {
    const pre = await presign({ kind: 'selfie', mime: 'image/jpeg', size: jpeg.length, sha256: sha(jpeg) }).expect(201);
    const other = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(200)]);
    await request(http).put(pre.body.upload_url).set(pre.body.headers).send(other).expect(422);
    await request(http).put(`${pre.body.upload_url}x`).set(pre.body.headers).send(jpeg).expect(403);
  });

  it('rejects a file whose content is not the declared type', async () => {
    const pdf = Buffer.from('%PDF-1.7\n' + 'x'.repeat(100));
    const pre = await presign({ kind: 'stall_photo', mime: 'image/png', size: pdf.length, sha256: sha(pdf) }).expect(201);
    await request(http).put(pre.body.upload_url).set(pre.body.headers).send(pdf).expect(204);
    const done = await request(http).post(`/v1/files/${pre.body.file_id}/complete`).set(as('officer')).expect(200);
    expect(done.body).toMatchObject({ status: 'rejected', reject_reason: 'content_type_mismatch' });
    await request(http).get(`/v1/files/${pre.body.file_id}/url`).set(as('officer')).expect(409);
  });

  it('cannot attach files to another tenant’s borrower', async () => {
    await request(http).post('/v1/files/presign').set(as('byoOfficer'))
      .send({ owner_type: 'borrower', owner_id: rudoId, kind: 'selfie', mime: 'image/jpeg', size: 10, sha256: sha(jpeg) }).expect(404);
  });

  describe('consent', () => {
    const consent = (body: object = {}) =>
      request(http).post(`/v1/borrowers/${rudoId}/consents`).set(as('officer'))
        .send({ purpose: 'statement_analysis', granted: true, text_version: 'consent-en-2026-10-v1', language: 'en', channel: 'branch', ...body });
    const active = () =>
      withTenant(database.db, HARARE, (tx) => app.get(ConsentsService).hasActiveConsent(tx, rudoId, 'statement_analysis'));

    it('captures consent with evidence; the gate opens', async () => {
      expect(await active()).toBe(false);
      const res = await consent({ evidence_file_id: photoId }).expect(201);
      expect(res.body.consents[0]).toMatchObject({ purpose: 'statement_analysis', granted: true, active: true, captured_by: 'Demo Officer' });
      expect(await active()).toBe(true);
    });

    it('refuses evidence that is not a usable file of this borrower', async () => {
      await consent({ evidence_file_id: '01926f00-0000-7000-8000-00000000dead' }).expect(422);
    });

    it('revocation closes the gate and cannot be repeated; a later refusal also counts', async () => {
      const b = await request(http).get(`/v1/borrowers/${rudoId}`).set(as('officer')).expect(200);
      const id = b.body.consents[0].id;
      const revoked = await request(http).post(`/v1/borrowers/${rudoId}/consents/${id}/revoke`).set(as('officer')).expect(200);
      expect(revoked.body.consents[0]).toMatchObject({ active: false });
      expect(revoked.body.consents[0].revoked_at).toBeTruthy();
      expect(await active()).toBe(false);
      await request(http).post(`/v1/borrowers/${rudoId}/consents/${id}/revoke`).set(as('officer')).expect(409);
      await consent().expect(201);
      expect(await active()).toBe(true);
      await consent({ granted: false }).expect(201);
      expect(await active()).toBe(false);
    });
  });
});

describe('phone verification', () => {
  const sms = () => app.get<ConsoleSmsSender>(SMS_SENDER).sent;

  it('sends a code by SMS; a wrong code fails, the right one verifies and records a KYC check', async () => {
    await request(http).post(`/v1/borrowers/${rudoId}/phone/verify/start`).set(as('officer')).expect(202);
    const last = sms().at(-1)!;
    expect(last.to).toBe('+263771234567');
    const code = /\b(\d{6})\b/.exec(last.text)![1]!;
    const wrong = code === '000000' ? '111111' : '000000';
    await request(http).post(`/v1/borrowers/${rudoId}/phone/verify/confirm`).set(as('officer')).send({ code: wrong }).expect(422);
    const ok = await request(http).post(`/v1/borrowers/${rudoId}/phone/verify/confirm`).set(as('officer')).send({ code }).expect(200);
    expect(ok.body.phone_verified).toBe(true);
    expect(ok.body.kyc_checks.map((c: { check_type: string; result: string }) => [c.check_type, c.result])).toContainEqual(['phone_otp', 'pass']);
    await request(http).post(`/v1/borrowers/${rudoId}/phone/verify/confirm`).set(as('officer')).send({ code }).expect(410);
  });

  it('changing the number makes it unverified again', async () => {
    const res = await request(http).patch(`/v1/borrowers/${rudoId}`).set(as('officer')).send({ phone: '0712 345 678' }).expect(200);
    expect(res.body).toMatchObject({ phone_verified: false, phone: '+263 71 *** **78' });
  });
});

describe('KYC', () => {
  it('officers cannot record KYC; a manager can, and the document pass verifies the borrower', async () => {
    await request(http).post(`/v1/borrowers/${rudoId}/kyc`).set(as('officer')).send({ check_type: 'document', result: 'pass' }).expect(403);
    const res = await request(http).post(`/v1/borrowers/${rudoId}/kyc`).set(as('manager')).send({ check_type: 'document', result: 'pass', notes: 'ID matches photo' }).expect(201);
    expect(res.body.kyc_status).toBe('verified');
  });

  it('maker ≠ checker: whoever onboarded a borrower cannot pass their ID document', async () => {
    const own = await create('manager', { ...rudo, first_name: 'Nyasha', national_id: '75-7654321 B 12', phone: null }).expect(201);
    const res = await request(http).post(`/v1/borrowers/${own.body.borrower.id}/kyc`).set(as('manager')).send({ check_type: 'document', result: 'pass' }).expect(403);
    expect(res.body.code).toBe('MAKER_CHECKER');
  });
});

describe('groups', () => {
  it('creates a group and adds an individual member', async () => {
    const g = await create('officer', { type: 'group', group_name: 'Glen View Traders', liability: 'joint', meeting_day: 'tue' }).expect(201);
    const res = await request(http).post(`/v1/borrowers/${g.body.borrower.id}/group-members`).set(as('officer')).send({ member_borrower_id: rudoId, role: 'treasurer', joined_on: '2026-10-01' }).expect(201);
    expect(res.body.group).toMatchObject({ liability: 'joint', members: [{ borrower_id: rudoId, display_name: 'Rudo Chikore', role: 'treasurer' }] });
    await request(http).post(`/v1/borrowers/${g.body.borrower.id}/group-members`).set(as('officer')).send({ member_borrower_id: g.body.borrower.id, joined_on: '2026-10-01' }).expect(422);
  });
});
