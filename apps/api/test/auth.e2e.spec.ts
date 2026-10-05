/**
 * End-to-end auth flows against the real Nest app and a real Postgres (PGlite, in-process),
 * connected as lendgrid_app so RLS is enforced exactly as in production.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

const PASSWORD = 'correct horse battery staple';
let app: INestApplication;
let http: App;
let database: Database;

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'pglite://memory',
    JWT_SECRET: randomBytes(32).toString('hex'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD,
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
});

afterAll(async () => {
  await app?.close();
  await database?.close();
});

const login = (organisation: string, email: string, password = PASSWORD) =>
  request(http).post('/v1/auth/login').send({ organisation, email, password });

const refreshCookie = (res: request.Response): string | undefined =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('lg_rt='));

const cookieValue = (setCookie: string) => setCookie.split(';')[0]!;

describe('public surface', () => {
  it('serves health without a token', async () => {
    await request(http).get('/v1/health').expect(200, { status: 'ok' });
  });

  it('reports readiness from the database (Redis skipped when not configured)', async () => {
    await request(http).get('/v1/health/ready').expect(200, { status: 'ok', checks: { database: 'ok', redis: 'skipped' } });
  });

  it('echoes a well-formed X-Request-Id and replaces a malformed one', async () => {
    const kept = await request(http).get('/v1/health').set('X-Request-Id', 'proxy-req-12345678').expect(200);
    expect(kept.headers['x-request-id']).toBe('proxy-req-12345678');
    const replaced = await request(http).get('/v1/health').set('X-Request-Id', 'x"><script>').expect(200);
    expect(replaced.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rejects protected routes without a token as problem+json', async () => {
    const res = await request(http).get('/v1/me').expect(401);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.body).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
  });
});

describe('password login', () => {
  it('signs in a loan officer and sets a hardened refresh cookie', async () => {
    const res = await login('harare', 'officer@harare.demo').expect(200);
    expect(res.body).toMatchObject({ status: 'authenticated', token_type: 'Bearer', expires_in: 900, mfa_enrollment_required: false });
    expect(res.body.refresh_token).toBeUndefined();
    const cookie = refreshCookie(res)!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/Path=\/v1\/auth/);

    const me = await request(http).get('/v1/me').set('Authorization', `Bearer ${res.body.access_token}`).expect(200);
    expect(me.body).toMatchObject({ email: 'officer@harare.demo', roles: ['Loan Officer'], tenant: { name: 'Demo Microfinance Harare' } });
  });

  it('accepts organisation and email case-insensitively', async () => {
    await login('  HARARE ', 'Officer@Harare.Demo').expect(200);
  });

  it('gives the same answer for an unknown organisation, unknown user and wrong password', async () => {
    const bodies = await Promise.all([
      login('nowhere', 'officer@harare.demo').expect(401),
      login('harare', 'ghost@harare.demo').expect(401),
      login('harare', 'officer@harare.demo', 'wrong').expect(401),
    ]);
    for (const res of bodies) expect(res.body).toEqual(bodies[0]!.body);
    expect(bodies[0]!.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('validates input with field-level errors', async () => {
    const res = await request(http).post('/v1/auth/login').send({ organisation: 'x', email: 'nope', password: '' }).expect(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.errors.map((e: { path: string }) => e.path).sort()).toEqual(['email', 'organisation', 'password']);
  });

  it('does not let one tenant sign in to another', async () => {
    await login('byo', 'officer@harare.demo').expect(401);
  });

  it('locks the account after 5 failures, even for the right password', async () => {
    for (let i = 0; i < 4; i++) await login('byo', 'officer@byo.demo', 'wrong').expect(401);
    const fifth = await login('byo', 'officer@byo.demo', 'wrong').expect(423);
    expect(fifth.body.code).toBe('ACCOUNT_LOCKED');
    expect(Number(fifth.headers['retry-after'])).toBeGreaterThan(0);
    await login('byo', 'officer@byo.demo').expect(423);
  });
});

describe('refresh tokens', () => {
  it('rotates on use, tolerates a concurrent-tab race, and revokes the session on reuse', async () => {
    const first = cookieValue(refreshCookie(await login('harare', 'officer@harare.demo').expect(200))!);

    const r1 = await request(http).post('/v1/auth/refresh').set('Cookie', first).expect(200);
    const second = cookieValue(refreshCookie(r1)!);
    expect(second).not.toBe(first);

    // Another tab presents the just-replaced token within the grace window: served, no new cookie.
    const race = await request(http).post('/v1/auth/refresh').set('Cookie', first).expect(200);
    expect(refreshCookie(race)).toBeUndefined();

    const r2 = await request(http).post('/v1/auth/refresh').set('Cookie', second).expect(200);
    const third = cookieValue(refreshCookie(r2)!);

    // `first` is now two rotations old: that is reuse. The whole session dies, including `third`.
    const reuse = await request(http).post('/v1/auth/refresh').set('Cookie', first).expect(401);
    expect(reuse.body.code).toBe('SESSION_REVOKED');
    await request(http).post('/v1/auth/refresh').set('Cookie', third).expect(401);
    await request(http).get('/v1/me').set('Authorization', `Bearer ${r2.body.access_token}`).expect(401);
  });

  it('logout ends the session', async () => {
    const res = await login('harare', 'officer@harare.demo').expect(200);
    const cookie = cookieValue(refreshCookie(res)!);
    await request(http).post('/v1/auth/logout').set('Cookie', cookie).expect(204);
    await request(http).post('/v1/auth/refresh').set('Cookie', cookie).expect(401);
    await request(http).get('/v1/me').set('Authorization', `Bearer ${res.body.access_token}`).expect(401);
  });

  it('gives the field app its refresh token in the body instead of a cookie', async () => {
    const res = await request(http)
      .post('/v1/auth/login')
      .set('X-Client', 'field')
      .send({ organisation: 'harare', email: 'officer@harare.demo', password: PASSWORD })
      .expect(200);
    expect(refreshCookie(res)).toBeUndefined();
    expect(res.body.refresh_token).toMatch(/^[0-9a-f-]{36}\.[0-9a-f-]{36}\./);
    const rotated = await request(http)
      .post('/v1/auth/refresh')
      .set('X-Client', 'field')
      .send({ refresh_token: res.body.refresh_token })
      .expect(200);
    expect(rotated.body.refresh_token).not.toBe(res.body.refresh_token);
  });
});

describe('RBAC and mandatory TOTP', () => {
  it('denies a permission the role lacks', async () => {
    const { body } = await login('harare', 'officer@harare.demo').expect(200);
    const res = await request(http).get('/v1/roles').set('Authorization', `Bearer ${body.access_token}`).expect(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });

  it('forces an admin through TOTP enrollment, then requires the code at every sign-in', async () => {
    const first = await login('harare', 'admin@harare.demo').expect(200);
    expect(first.body.mfa_enrollment_required).toBe(true);
    const pending = { Authorization: `Bearer ${first.body.access_token}` };

    // Until enrolled, only /me and the MFA endpoints work.
    await request(http).get('/v1/me').set(pending).expect(200);
    const blocked = await request(http).get('/v1/roles').set(pending).expect(403);
    expect(blocked.body.code).toBe('MFA_REQUIRED');

    const setup = await request(http).post('/v1/auth/mfa/setup').set(pending).expect(200);
    expect(setup.body.otpauth_url).toMatch(/^otpauth:\/\/totp\/LendGrid%3Aadmin%40harare\.demo\?/);
    const secret = base32Decode(setup.body.secret);
    // Pin the step once: re-reading the clock could cross a 30 s boundary mid-test and turn "the used code" into a fresh one.
    const step = timeStep(Date.now());
    const codeAt = (offset: number) => hotp(secret, step + offset);

    const wrong = await request(http).post('/v1/auth/mfa/enable').set(pending).send({ code: '000000' === codeAt(0) ? '111111' : '000000' }).expect(401);
    expect(wrong.body.code).toBe('INVALID_MFA_CODE');

    const enabled = await request(http).post('/v1/auth/mfa/enable').set(pending).send({ code: codeAt(0) }).expect(200);
    expect(enabled.body.mfa_enrollment_required).toBe(false);
    const roles = await request(http).get('/v1/roles').set('Authorization', `Bearer ${enabled.body.access_token}`).expect(200);
    expect(roles.body.data.map((r: { name: string }) => r.name)).toContain('Admin');

    // The upgraded session keeps pwd+otp through refresh.
    const refreshed = await request(http).post('/v1/auth/refresh').set('Cookie', cookieValue(refreshCookie(first)!)).expect(200);
    await request(http).get('/v1/roles').set('Authorization', `Bearer ${refreshed.body.access_token}`).expect(200);

    // Next sign-in: password alone only yields a short-lived MFA challenge.
    const challenge = await login('harare', 'admin@harare.demo').expect(200);
    expect(challenge.body).toMatchObject({ status: 'mfa_required', expires_in: 300 });
    expect(refreshCookie(challenge)).toBeUndefined();
    await request(http).get('/v1/me').set('Authorization', `Bearer ${challenge.body.mfa_token}`).expect(401);

    // The code used to enable TOTP cannot be replayed; the next time step's code works.
    const replay = await request(http).post('/v1/auth/mfa/verify').send({ mfa_token: challenge.body.mfa_token, code: codeAt(0) }).expect(401);
    expect(replay.body.code).toBe('INVALID_MFA_CODE');
    const ok = await request(http).post('/v1/auth/mfa/verify').send({ mfa_token: challenge.body.mfa_token, code: codeAt(1) }).expect(200);
    expect(refreshCookie(ok)).toBeDefined();
    const me = await request(http).get('/v1/me').set('Authorization', `Bearer ${ok.body.access_token}`).expect(200);
    expect(me.body.mfa_enabled).toBe(true);

    await request(http).post('/v1/auth/mfa/setup').set('Authorization', `Bearer ${ok.body.access_token}`).expect(409);
  });
});
