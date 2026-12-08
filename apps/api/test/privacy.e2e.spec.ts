/**
 * Data protection operations (docs/10-DATA-PROTECTION.md): data subject requests with an audited access export, erasure
 * recorded but not completable yet, the breach register with deadlines, settings and the generated record of processing.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { and, eq, sql } from 'drizzle-orm';
import { auditLog, withTenant } from '@lendgrid/db';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { todayInHarare } from '../src/common/business-date.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

const PASSWORD = 'correct horse battery staple';
const HARARE = '01926f00-0000-7000-8000-000000000001';

let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};
let borrowerId: string;

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-privacy-')), WEB_ORIGIN: 'http://localhost:3000',
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  token.manager = (await login('manager@harare.demo')).access_token;
  const pending = { Authorization: `Bearer ${(await login('admin@harare.demo')).access_token}` };
  const setup = await request(http).post('/v1/auth/mfa/setup').set(pending).expect(200);
  token.admin = (await request(http).post('/v1/auth/mfa/enable').set(pending).send({ code: hotp(base32Decode(setup.body.secret), timeStep(Date.now())) }).expect(200)).body.access_token;
  borrowerId = (await request(http).get('/v1/borrowers?q=Tendai').set(as('admin')).expect(200)).body.data[0].id;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await database?.close();
});

async function login(email: string) {
  return (await request(http).post('/v1/auth/login').send({ organisation: 'harare', email, password: PASSWORD }).expect(200)).body as { access_token: string };
}
const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });
const actions = async (entityId: string) =>
  (await withTenant(database.db, HARARE, (tx) => tx.select({ action: auditLog.action }).from(auditLog).where(and(eq(auditLog.entityId, entityId))))).map((a) => a.action);
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

describe('access control and settings', () => {
  it('needs privacy.manage', async () => {
    await request(http).get('/v1/privacy/requests').set(as('manager')).expect(403);
    await request(http).get('/v1/privacy/ropa').set(as('manager')).expect(403);
  });

  it('starts from the defaults and the seeded DPO; changes are audited', async () => {
    const s = await request(http).get('/v1/privacy/settings').set(as('admin')).expect(200);
    expect(s.body).toMatchObject({ dsr_response_days: 30, breach_regulator_hours: 24, breach_subject_hours: 72, dpo_name: 'Demo Admin' });
    const u = await request(http).put('/v1/privacy/settings').set(as('admin')).send({
      ...s.body, dsr_response_days: 21, licence_reference: 'DP/TEST/001', licence_expires_on: '2027-01-15', dpo_name: undefined, updated_at: undefined,
    }).expect(200);
    expect(u.body).toMatchObject({ dsr_response_days: 21, licence_reference: 'DP/TEST/001' });
    expect(await actions(HARARE)).toContain('privacy.settings.update');
  });
});

describe('access request', () => {
  let id: string;

  it('is logged with a deadline from the settings; a future date is refused', async () => {
    await request(http).post('/v1/privacy/requests').set(as('admin'))
      .send({ borrower_id: borrowerId, kind: 'access', channel: 'branch', received_on: '2099-01-01', details: 'Wants a copy' }).expect(422);
    const r = await request(http).post('/v1/privacy/requests').set(as('admin'))
      .send({ borrower_id: borrowerId, kind: 'access', channel: 'branch', received_on: '2026-11-01', details: 'Asked for a copy of all her records' }).expect(201);
    id = r.body.id;
    expect(r.body).toMatchObject({ kind: 'access', status: 'open', received_on: '2026-11-01', due_on: '2026-11-22', borrower: { display_name: 'Tendai Moyo' } });
    expect(r.body.overdue).toBe(todayInHarare() > '2026-11-22');
    const open = await request(http).get('/v1/privacy/requests?status=open').set(as('admin')).expect(200);
    expect(open.body.data.map((x: { id: string }) => x.id)).toContain(id);
  });

  it('cannot be completed before the export; the export has full PII and is audited', async () => {
    const early = await request(http).post(`/v1/privacy/requests/${id}/close`).set(as('admin')).send({ status: 'completed', outcome: 'Handed over the file' }).expect(422);
    expect(early.body.code).toBe('NOT_READY');
    const ex = await request(http).post(`/v1/privacy/requests/${id}/export`).set(as('admin')).expect(200);
    expect(ex.body.borrower).toMatchObject({ id: borrowerId, display_name: 'Tendai Moyo', pii_visible: true });
    expect(JSON.stringify(ex.body.borrower)).not.toMatch(/\*\*/); // nothing masked
    expect(ex.body.applications.length).toBeGreaterThanOrEqual(1);
    expect(ex.body).toHaveProperty('loans');
    expect(ex.body.notice).toMatch(/personal information/);
    expect(await actions(id)).toEqual(expect.arrayContaining(['privacy.request.create', 'privacy.request.export']));
    expect(await actions(borrowerId)).toContain('pii.read');
  });

  it('completes once, then is a closed record', async () => {
    const done = await request(http).post(`/v1/privacy/requests/${id}/close`).set(as('admin')).send({ status: 'completed', outcome: 'Handed over at the branch after ID check' }).expect(200);
    expect(done.body).toMatchObject({ status: 'completed', closed_by: 'Demo Admin' });
    expect(done.body.exported_at).not.toBeNull();
    await request(http).post(`/v1/privacy/requests/${id}/close`).set(as('admin')).send({ status: 'refused', outcome: 'Changed my mind here' }).expect(409);
    await request(http).post(`/v1/privacy/requests/${id}/export`).set(as('admin')).expect(409);
  });
});

describe('access export of a borrower with ID and phone', () => {
  it('returns them in full, not masked', async () => {
    const b = await request(http).post('/v1/borrowers').set(as('admin')).send({
      type: 'individual', first_name: 'Rudo', last_name: 'Export', date_of_birth: '1990-05-05', national_id: '63-4000001 A 11', phone: '0774 400 001', district: 'Harare',
    }).expect(201);
    const id = b.body.borrower.id as string;
    expect(b.body.borrower.national_id).toMatch(/\*/); // masked in normal reads
    const r = await request(http).post('/v1/privacy/requests').set(as('admin'))
      .send({ borrower_id: id, kind: 'access', channel: 'email', received_on: '2026-11-03', details: 'Copy of my data please' }).expect(201);
    const ex = await request(http).post(`/v1/privacy/requests/${r.body.id}/export`).set(as('admin')).expect(200);
    expect(ex.body.borrower.national_id).not.toMatch(/\*/);
    expect(ex.body.borrower.national_id).toMatch(/4000001/);
    expect(ex.body.borrower.phone).toMatch(/774\D?400\D?001|774400001/);
  });
});

describe('erasure request', () => {
  it('can be refused with a reason but never completed (service and database)', async () => {
    const r = await request(http).post('/v1/privacy/requests').set(as('admin'))
      .send({ borrower_id: borrowerId, kind: 'erasure', channel: 'letter', received_on: '2026-11-02', details: 'Wants everything deleted' }).expect(201);
    const done = await request(http).post(`/v1/privacy/requests/${r.body.id}/close`).set(as('admin')).send({ status: 'completed', outcome: 'Deleted everything' }).expect(422);
    expect(done.body.code).toBe('ERASURE_NOT_AVAILABLE');
    await request(http).post(`/v1/privacy/requests/${r.body.id}/export`).set(as('admin')).expect(422);
    const err = await withTenant(database.db, HARARE, (tx) => tx.execute(sql`
      UPDATE data_subject_requests SET status = 'completed', outcome = 'bypassing the service', closed_by = created_by, closed_at = now() WHERE id = ${r.body.id}`)).catch((e: unknown) => e);
    expect(String((err as { cause?: { message?: string } }).cause?.message ?? err)).toMatch(/privacy_erasure_unavailable/);
    await request(http).post(`/v1/privacy/requests/${r.body.id}/close`).set(as('admin'))
      .send({ status: 'refused', outcome: 'Active loan and AML retention period; restricted processing explained' }).expect(200);
  });
});

describe('breach register', () => {
  let id: string;

  it('tracks the POTRAZ and people deadlines from detection', async () => {
    await request(http).post('/v1/privacy/breaches').set(as('admin'))
      .send({ title: 'Future breach', description: 'This has not happened yet', detected_at: '2099-01-01T00:00:00Z', severity: 'low' }).expect(422);
    const b = await request(http).post('/v1/privacy/breaches').set(as('admin')).send({
      title: 'Officer phone stolen', description: 'Field phone stolen in town; app locked, wipe requested', detected_at: hoursAgo(30),
      data_categories: ['identity', 'contact'], affected_estimate: 40, severity: 'high', high_risk_to_people: true,
    }).expect(201);
    id = b.body.id;
    expect(Date.parse(b.body.regulator_due_at) - Date.parse(b.body.detected_at)).toBe(24 * 3_600_000);
    expect(Date.parse(b.body.people_due_at) - Date.parse(b.body.detected_at)).toBe(72 * 3_600_000);
    expect(b.body.warnings.join(' ')).toMatch(/POTRAZ notification is overdue/);
    expect(b.body.warnings.join(' ')).toMatch(/Tell the affected people before/);
    expect(b.body.warnings).toContain('Not contained yet.');
  });

  it('closes only when contained with a root cause, then cannot change', async () => {
    const early = await request(http).patch(`/v1/privacy/breaches/${id}`).set(as('admin')).send({ close: true }).expect(422);
    expect(early.body.title).toMatch(/when it was contained and the root cause/);
    await request(http).patch(`/v1/privacy/breaches/${id}`).set(as('admin')).send({ contained_at: '2099-01-01T00:00:00Z' }).expect(422);
    const upd = await request(http).patch(`/v1/privacy/breaches/${id}`).set(as('admin')).send({
      contained_at: hoursAgo(29), regulator_notified_at: hoursAgo(20), people_notified_at: hoursAgo(10),
      root_cause: 'Phone left in an unlocked car', actions: 'Device wiped; staff reminded to keep phones on them',
    }).expect(200);
    expect(upd.body.warnings).toEqual([]);
    const closed = await request(http).patch(`/v1/privacy/breaches/${id}`).set(as('admin')).send({ close: true }).expect(200);
    expect(closed.body.status).toBe('closed');
    await request(http).patch(`/v1/privacy/breaches/${id}`).set(as('admin')).send({ severity: 'low' }).expect(409);
    expect(await actions(id)).toEqual(expect.arrayContaining(['privacy.breach.create', 'privacy.breach.update', 'privacy.breach.close']));
    const list = await request(http).get('/v1/privacy/breaches').set(as('admin')).expect(200);
    expect(list.body.data.length).toBeGreaterThanOrEqual(2); // seed drill + this one
  });
});

describe('record of processing', () => {
  it('is generated with counts, settings and open items, and holds no PII', async () => {
    const r = await request(http).get('/v1/privacy/ropa').set(as('admin')).expect(200);
    expect(r.body).toMatchObject({ organisation: 'Demo Microfinance Harare', dpo: 'Demo Admin', licence: { reference: 'DP/TEST/001', expires_on: '2027-01-15' } });
    expect(r.body.data_subjects.borrowers_total).toBeGreaterThanOrEqual(1);
    expect(r.body.activities).toHaveLength(5);
    expect(r.body.open_items.join(' ')).toMatch(/Files are on local disk/);
    expect(r.body.open_items.join(' ')).toMatch(/counsel/);
    expect(JSON.stringify(r.body)).not.toMatch(/\d{2}-\d{6,7} ?[A-Z] ?\d{2}|\+263/);
  });
});
