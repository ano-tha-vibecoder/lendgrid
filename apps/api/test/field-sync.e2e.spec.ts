/**
 * Sprint 4 "done when": borrowers captured in airplane mode sync correctly after reconnect.
 * Real API on a port, the real sync engine and fetch transport, an in-memory device store, and a
 * fetch wrapper that simulates no signal and a connection that drops after the server has replied.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { INestApplication } from '@nestjs/common';
import { uuidv7 } from 'uuidv7';
import { and, eq } from 'drizzle-orm';
import { borrowers, consents, DEMO_TENANTS, syncMutations, withTenant } from '@lendgrid/db';
import { fetchTransport, MemorySyncStore, SyncEngine } from '@lendgrid/sync-client';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';

const PASSWORD = 'correct horse battery staple';
const HARARE = DEMO_TENANTS[0].id;
let app: INestApplication;
let database: Database;
let base: string;

/** Network conditions for the device. */
const net = { offline: false, dropNextResponse: false };
const deviceFetch: typeof fetch = async (input, init) => {
  if (net.offline) throw new TypeError('Network request failed');
  const res = await fetch(input, init);
  if (net.dropNextResponse) {
    net.dropNextResponse = false;
    throw new TypeError('Network request failed'); // the server did the work; the phone never heard back
  }
  return res;
};

async function login(email: string): Promise<string> {
  const res = await fetch(`${base}/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client': 'field' },
    body: JSON.stringify({ organisation: 'harare', email, password: PASSWORD }),
  });
  return ((await res.json()) as { access_token: string }).access_token;
}

const api = (token: string, path: string, init: { method?: string; body?: unknown } = {}) =>
  fetch(`${base}/v1${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-sync-')),
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

describe('field app offline capture and sync', () => {
  const store = new MemorySyncStore();
  const deviceId = uuidv7();
  let token: string;
  let engine: SyncEngine;
  const created: string[] = [];

  const jpeg = (seed: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, seed)]);

  it('signs in and binds the device', async () => {
    token = await login('officer@harare.demo');
    const res = await api(token, '/devices/register', { method: 'POST', body: { device_id: deviceId, platform: 'android', app_version: '0.1.0', name: 'Officer phone' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: deviceId, platform: 'android', wipe_requested: false, revoked_at: null });
    engine = new SyncEngine(store, fetchTransport({ baseUrl: base, token: async () => token, fetch: deviceFetch }), { deviceId, newId: uuidv7 });
  });

  it('captures 20 borrowers (with consents and photos) in airplane mode; nothing leaves the phone', async () => {
    net.offline = true;
    for (let i = 0; i < 20; i++) {
      const id = uuidv7();
      created.push(id);
      await engine.capture('borrower.create', {
        id, type: 'individual', first_name: `Field${i}`, last_name: 'Trader', date_of_birth: `198${i % 10}-0${(i % 9) + 1}-15`, gender: 'female',
        national_id: `63-${String(1_000_000 + i)} A ${String(10 + i).padStart(2, '0')}`, phone: `0772 ${String(100_000 + i).padStart(6, '0').replace(/(\d{3})(\d{3})/, '$1 $2')}`,
        district: 'Harare', business: { sector: 'retail_food', premises: 'market_stall', verified_daily_sales: `${20 + i}.00` },
      });
      if (i < 5) {
        await engine.capture('consent.capture', {
          id: uuidv7(), borrower_id: id,
          consent: { purpose: 'data_processing', granted: true, text_version: 'consent-en-2026-10-v1', language: 'en', channel: 'field_app' },
        });
      }
      if (i < 3) {
        const bytes = jpeg(i);
        store.blobs.set(`file://photo-${i}.jpg`, bytes);
        await engine.attachFile({
          borrower_id: id, kind: 'stall_photo', mime: 'image/jpeg', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
          uri: `file://photo-${i}.jpg`, gps: { lat: -17.85, lng: 31.05 },
        });
      }
    }
    const report = await engine.syncOnce();
    expect(report.offline).toBe(true);
    expect((await store.pendingMutations(1000)).length).toBe(25);
    const onServer = await withTenant(database.db, HARARE, (tx) => tx.select({ id: borrowers.id }).from(borrowers).where(eq(borrowers.source, 'field')));
    expect(onServer).toEqual([]);
  });

  it('after reconnect: every mutation applies once, photos upload, and the officer’s list comes back down', async () => {
    net.offline = false;
    const report = await engine.syncOnce();
    expect(report).toMatchObject({
      offline: false, wiped: false, pushed: { applied: 25, duplicate: 0, rejected: 0, retry: 0 }, files: { uploaded: 3, rejected: 0, waiting: 0 },
    });
    expect(report.pulled.productsUpdated).toBe(true);
    expect(store.products.length).toBeGreaterThan(0);
    // Pulled back: the 20 new borrowers plus the seed borrower assigned to this officer, all masked.
    for (const id of created) expect(store.borrowers.get(id)?.phone).toMatch(/\*\*\*/);
    expect(store.borrowers.size).toBe(21);

    const rows = await withTenant(database.db, HARARE, (tx) => tx.select({ id: borrowers.id, source: borrowers.source }).from(borrowers).where(eq(borrowers.source, 'field')));
    expect(rows.map((r) => r.id).sort()).toEqual([...created].sort());
    const consentRows = await withTenant(database.db, HARARE, (tx) => tx.select().from(consents).where(eq(consents.channel, 'field_app')));
    expect(consentRows).toHaveLength(5);
    const ledger = await withTenant(database.db, HARARE, (tx) => tx.select().from(syncMutations).where(eq(syncMutations.deviceId, deviceId)));
    expect(ledger).toHaveLength(25);
    expect(ledger.every((m) => m.status === 'applied' && JSON.stringify(m.result).indexOf('Trader') === -1)).toBe(true); // no PII in the ledger
  });

  it('a push whose response is lost is not applied twice when it is retried', async () => {
    const id = uuidv7();
    await engine.capture('borrower.create', { id, type: 'individual', first_name: 'Lost', last_name: 'Response', date_of_birth: '1995-05-05', district: 'Harare' });
    net.dropNextResponse = true;
    expect((await engine.syncOnce()).offline).toBe(true);
    const retry = await engine.syncOnce();
    expect(retry.pushed).toMatchObject({ duplicate: 1, applied: 0 });
    const rows = await withTenant(database.db, HARARE, (tx) => tx.select({ id: borrowers.id }).from(borrowers).where(eq(borrowers.id, id)));
    expect(rows).toHaveLength(1);
  });

  it('rejects an offline duplicate ID number with a reason for the officer, and drops its photo', async () => {
    const id = uuidv7();
    await engine.capture('borrower.create', {
      id, type: 'individual', first_name: 'Same', last_name: 'Person', date_of_birth: '1980-01-15', national_id: '63-1000000 A 10', district: 'Harare',
    });
    const bytes = jpeg(9);
    store.blobs.set('file://dup.jpg', bytes);
    await engine.attachFile({ borrower_id: id, kind: 'selfie', mime: 'image/jpeg', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), uri: 'file://dup.jpg', gps: null });
    const report = await engine.syncOnce();
    expect(report.pushed.rejected).toBe(1);
    expect(store.mutations.find((m) => m.payload.id === id)).toMatchObject({ status: 'rejected', error: { code: 'DUPLICATE_BORROWER' } });
    expect(report.files.rejected).toBe(1);
    expect(store.files.find((f) => f.borrower_id === id)).toMatchObject({ status: 'rejected', error: 'borrower_not_on_server' });
  });

  it('pulls only what changed since the cursor', async () => {
    const report = await engine.syncOnce();
    // Nothing changed since the cursor; the worklist (always sent whole) holds the seed's open case.
    expect(report.pulled).toEqual({ borrowers: 0, productsUpdated: false, cases: 1 });
  });

  it('refuses unknown mutation types and invalid payloads per mutation, without failing the batch', async () => {
    const res = await api(token, '/sync/push', {
      method: 'POST',
      body: {
        device_id: deviceId, batch_id: uuidv7(),
        mutations: [
          { mutation_id: uuidv7(), type: 'loan.disburse', payload: {}, client_ts: new Date().toISOString() },
          { mutation_id: uuidv7(), type: 'borrower.create', payload: { id: 'not-a-uuid', type: 'individual' }, client_ts: new Date().toISOString() },
        ],
      },
    });
    const body = (await res.json()) as { results: { status: string; error: { code: string } }[] };
    expect(body.results.map((r) => [r.status, r.error.code])).toEqual([
      ['rejected', 'UNSUPPORTED_MUTATION'],
      ['rejected', 'VALIDATION_FAILED'],
    ]);
  });

  it('another user cannot take over a bound device', async () => {
    const manager = await login('manager@harare.demo');
    const res = await api(manager, '/devices/register', { method: 'POST', body: { device_id: deviceId, platform: 'android', app_version: '0.1.0' } });
    expect(res.status).toBe(409);
    const push = await api(manager, '/sync/push', { method: 'POST', body: { device_id: deviceId, batch_id: uuidv7(), mutations: [{ mutation_id: uuidv7(), type: 'x', payload: {}, client_ts: new Date().toISOString() }] } });
    expect(push.status).toBe(403);
  });

  it('remote wipe: the next sync erases the phone, confirms, and the device and its session stop working', async () => {
    const manager = await login('manager@harare.demo');
    expect((await api(manager, `/devices/${deviceId}/wipe`, { method: 'POST' })).status).toBe(200);
    await engine.capture('borrower.create', { id: uuidv7(), type: 'individual', first_name: 'Never', last_name: 'Sent', date_of_birth: '1990-01-01' });
    const report = await engine.syncOnce();
    expect(report.wiped).toBe(true);
    expect(store.mutations).toEqual([]);
    expect(store.borrowers.size).toBe(0);
    expect((await api(token, '/me')).status).toBe(401);
    const devices = (await (await api(manager, '/devices')).json()) as { data: { id: string; revoked_at: string | null }[] };
    expect(devices.data.find((d) => d.id === deviceId)?.revoked_at).toBeTruthy();
    const unsent = await withTenant(database.db, HARARE, (tx) => tx.select().from(borrowers).where(and(eq(borrowers.firstName, 'Never'))));
    expect(unsent).toEqual([]);
  });
});
