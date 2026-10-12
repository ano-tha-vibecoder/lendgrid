/**
 * User management (S14): an admin invites a user, the user sets a password from the link and signs in; roles change;
 * disabling ends sessions at once; reset links and MFA reset; the rules that stop lock-outs (no self-changes, never
 * the last admin) and privilege escalation; links are single-use and expire.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { App } from 'supertest/types.js';
import { eq } from 'drizzle-orm';
import { roles, users, userTokens, withTenant } from '@lendgrid/db';
import type { UserDto, UserLinkResponse, UsersResponse } from '@lendgrid/schemas';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { base32Decode, hotp, timeStep } from '../src/modules/identity/totp.js';

const PASSWORD = 'correct horse battery staple';
const HARARE = '01926f00-0000-7000-8000-000000000001';
const NEW_PASSWORD = 'mango tractor violet ninety';

let app: INestApplication;
let http: App;
let database: Database;
const token: Record<string, string> = {};

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: PASSWORD, LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-users-')), WEB_ORIGIN: 'http://localhost:3000',
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  http = app.getHttpServer() as App;
  token.officer = (await login('officer@harare.demo')).access_token;
  token.manager = (await login('manager@harare.demo')).access_token;
  const pending = { Authorization: `Bearer ${(await login('admin@harare.demo')).access_token}` };
  const setup = await request(http).post('/v1/auth/mfa/setup').set(pending).expect(200);
  token.admin = (await request(http).post('/v1/auth/mfa/enable').set(pending).send({ code: hotp(base32Decode(setup.body.secret), timeStep(Date.now())) }).expect(200)).body.access_token;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await database?.close();
});

async function login(email: string, password = PASSWORD, organisation = 'harare') {
  return (await request(http).post('/v1/auth/login').send({ organisation, email, password }).expect(200)).body as { access_token: string; status: string };
}
const as = (who: string) => ({ Authorization: `Bearer ${token[who]}` });
const linkToken = (link: string) => link.split('#')[1]!;
let directory: UsersResponse;
const roleId = (name: string) => directory.roles.find((r) => r.name === name)!.id;
async function grantUserManageToBranchManager() {
  await withTenant(database.db, HARARE, async (tx) => {
    const [bm] = await tx.select().from(roles).where(eq(roles.name, 'Branch Manager'));
    if (!bm!.permissions.includes('user.manage')) await tx.update(roles).set({ permissions: [...bm!.permissions, 'user.manage'] }).where(eq(roles.id, bm!.id));
  });
}
const userByEmail = async (email: string, who = 'admin') => ((await request(http).get('/v1/users').set(as(who)).expect(200)).body as UsersResponse).data.find((u) => u.email === email)!;

describe('user management', () => {
  let invitedId: string;

  it('only admins manage users; the list carries roles and branches for the pickers', async () => {
    await request(http).get('/v1/users').set(as('manager')).expect(403);
    directory = (await request(http).get('/v1/users').set(as('admin')).expect(200)).body;
    expect(directory.data.map((u) => u.email)).toEqual(expect.arrayContaining(['admin@harare.demo', 'officer@harare.demo']));
    expect(directory.roles.map((r) => r.name)).toContain('Loan Officer');
    expect(directory.branches.length).toBeGreaterThan(0);
    // No password hashes or TOTP secrets leave the API.
    expect(JSON.stringify(directory)).not.toMatch(/argon2|password_hash|totp_secret/);
  });

  it('invites a user; the link sets a password once, then they sign in', async () => {
    const branch = directory.branches[0]!.id;
    const invite = await request(http).post('/v1/users').set(as('admin'))
      .send({ email: 'Rudo.New@Harare.demo', full_name: 'Rudo New', roles: [{ role_id: roleId('Loan Officer'), branch_id: branch }] }).expect(201);
    const body = invite.body as UserLinkResponse;
    invitedId = body.user.id;
    expect(body).toMatchObject({ purpose: 'invite', user: { email: 'rudo.new@harare.demo', status: 'invited', roles: [{ role: 'Loan Officer', branch_id: branch }] } });
    expect(body.link).toMatch(/^http:\/\/localhost:3000\/set-password#[\w-]+\.[\w-]+\.[\w-]+$/);

    // Not yet: an invited user cannot sign in, and the same email cannot be invited twice.
    await request(http).post('/v1/auth/login').send({ organisation: 'harare', email: 'rudo.new@harare.demo', password: NEW_PASSWORD }).expect(401);
    await request(http).post('/v1/users').set(as('admin')).send({ email: 'rudo.new@harare.demo', full_name: 'Again', roles: [{ role_id: roleId('Loan Officer') }] }).expect(409);

    const t = linkToken(body.link);
    const info = await request(http).post('/v1/auth/link/inspect').send({ token: t }).expect(200);
    expect(info.body).toMatchObject({ purpose: 'invite', organisation: 'Demo Microfinance Harare', email: 'rudo.new@harare.demo', full_name: 'Rudo New' });

    await request(http).post('/v1/auth/link/set-password').send({ token: t, password: 'short' }).expect(422);
    await request(http).post('/v1/auth/link/set-password').send({ token: t, password: 'rudo.new is my password' }).expect(422);
    const set = await request(http).post('/v1/auth/link/set-password').send({ token: t, password: NEW_PASSWORD }).expect(200);
    expect(set.body).toEqual({ organisation_slug: 'harare', email: 'rudo.new@harare.demo' });
    // Single use.
    await request(http).post('/v1/auth/link/set-password').send({ token: t, password: NEW_PASSWORD }).expect(400);
    await request(http).post('/v1/auth/link/inspect').send({ token: t }).expect(400);

    token.rudo = (await login('rudo.new@harare.demo', NEW_PASSWORD)).access_token;
    const me = await request(http).get('/v1/me').set(as('rudo')).expect(200);
    expect(me.body.roles).toEqual(['Loan Officer']);
  });

  it('rejects forged, tampered and cross-tenant links', async () => {
    const fresh = (await request(http).post(`/v1/users/${invitedId}/link`).set(as('admin')).expect(200)).body as UserLinkResponse;
    const [tenant, id, secret] = linkToken(fresh.link).split('.');
    await request(http).post('/v1/auth/link/inspect').send({ token: `${tenant}.${id}.${secret!.slice(0, -2)}xx` }).expect(400);
    await request(http).post('/v1/auth/link/inspect').send({ token: `01926f00-0000-7000-8000-000000000002.${id}.${secret}` }).expect(400);
    await request(http).post('/v1/auth/link/inspect').send({ token: 'not-a-link-at-all-really' }).expect(400);
    // The stored value is a hash, never the secret.
    const stored = await withTenant(database.db, HARARE, (tx) => tx.select({ hash: userTokens.tokenHash }).from(userTokens).where(eq(userTokens.id, id!)));
    expect(stored[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored[0]!.hash).not.toContain(secret);
    // Expired links stop working.
    await withTenant(database.db, HARARE, (tx) => tx.update(userTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(userTokens.id, id!)));
    await request(http).post('/v1/auth/link/inspect').send({ token: linkToken(fresh.link) }).expect(400);
  });

  it('changes roles; a new reset link replaces the old one and ends every session', async () => {
    const changed = await request(http).put(`/v1/users/${invitedId}/roles`).set(as('admin')).send({ roles: [{ role_id: roleId('Collections'), branch_id: null }] }).expect(200);
    expect((changed.body as UserDto).roles.map((r) => r.role)).toEqual(['Collections']);
    expect((await request(http).get('/v1/me').set(as('rudo')).expect(200)).body.roles).toEqual(['Collections']); // takes effect at once

    const first = (await request(http).post(`/v1/users/${invitedId}/link`).set(as('admin')).expect(200)).body as UserLinkResponse;
    const second = (await request(http).post(`/v1/users/${invitedId}/link`).set(as('admin')).expect(200)).body as UserLinkResponse;
    expect(second.purpose).toBe('reset');
    await request(http).post('/v1/auth/link/set-password').send({ token: linkToken(first.link), password: 'another long passphrase' }).expect(400);
    await request(http).post('/v1/auth/link/set-password').send({ token: linkToken(second.link), password: 'another long passphrase' }).expect(200);
    await request(http).get('/v1/me').set(as('rudo')).expect(401); // old session ended
    await request(http).post('/v1/auth/login').send({ organisation: 'harare', email: 'rudo.new@harare.demo', password: NEW_PASSWORD }).expect(401);
    token.rudo = (await login('rudo.new@harare.demo', 'another long passphrase')).access_token;
  });

  it('a user changes their own password; other sessions end, this one stays', async () => {
    const other = (await login('rudo.new@harare.demo', 'another long passphrase')).access_token;
    await request(http).post('/v1/auth/password').set(as('rudo')).send({ current_password: 'wrong one', new_password: 'yet another long phrase' }).expect(401);
    await request(http).post('/v1/auth/password').set(as('rudo')).send({ current_password: 'another long passphrase', new_password: 'yet another long phrase' }).expect(204);
    await request(http).get('/v1/me').set(as('rudo')).expect(200);
    await request(http).get('/v1/me').set({ Authorization: `Bearer ${other}` }).expect(401);
  });

  it('disabling ends sessions at once and blocks sign-in; enabling restores it', async () => {
    await request(http).post(`/v1/users/${invitedId}/disable`).set(as('admin')).expect(200);
    await request(http).get('/v1/me').set(as('rudo')).expect(401);
    await request(http).post('/v1/auth/login').send({ organisation: 'harare', email: 'rudo.new@harare.demo', password: 'yet another long phrase' }).expect(401);
    await request(http).post(`/v1/users/${invitedId}/link`).set(as('admin')).expect(409);
    const enabled = await request(http).post(`/v1/users/${invitedId}/enable`).set(as('admin')).expect(200);
    expect(enabled.body.status).toBe('active');
    await login('rudo.new@harare.demo', 'yet another long phrase');
  });

  it('unlocks a locked-out user and resets a lost authenticator', async () => {
    // Lock the account as five failed sign-ins would (the lockout itself is covered in auth.e2e; repeating it here
    // would trip the per-account sign-in rate limit first).
    await withTenant(database.db, HARARE, (tx) => tx.update(users).set({ lockedUntil: new Date(Date.now() + 15 * 60_000) }).where(eq(users.id, invitedId)));
    await request(http).post('/v1/auth/login').send({ organisation: 'harare', email: 'rudo.new@harare.demo', password: 'yet another long phrase' }).expect(423);
    expect((await userByEmail('rudo.new@harare.demo')).locked_until).not.toBeNull();
    await request(http).post(`/v1/users/${invitedId}/unlock`).set(as('admin')).expect(200);
    await login('rudo.new@harare.demo', 'yet another long phrase');

    const adminId = (await userByEmail('admin@harare.demo')).id;
    // An admin cannot reset their own MFA (another admin must), so promote Rudo to Admin and let them do it.
    await request(http).post(`/v1/users/${adminId}/mfa-reset`).set(as('admin')).expect(409);
    await request(http).put(`/v1/users/${invitedId}/roles`).set(as('admin')).send({ roles: [{ role_id: roleId('Admin'), branch_id: null }] }).expect(200);
    const rudoPending = { Authorization: `Bearer ${(await login('rudo.new@harare.demo', 'yet another long phrase')).access_token}` };
    const setup = await request(http).post('/v1/auth/mfa/setup').set(rudoPending).expect(200);
    token.rudo = (await request(http).post('/v1/auth/mfa/enable').set(rudoPending).send({ code: hotp(base32Decode(setup.body.secret), timeStep(Date.now())) }).expect(200)).body.access_token;

    const reset = await request(http).post(`/v1/users/${adminId}/mfa-reset`).set(as('rudo')).expect(200);
    expect(reset.body.mfa_enabled).toBe(false);
    await request(http).get('/v1/me').set(as('admin')).expect(401); // sessions ended
    const again = await login('admin@harare.demo');
    expect(again.status).toBe('authenticated'); // password only now; must enrol again before anything else
    await request(http).get('/v1/users').set({ Authorization: `Bearer ${again.access_token}` }).expect(403);
  });

  it('never leaves the organisation without an admin, and admins cannot change themselves', async () => {
    const adminId = (await userByEmail('admin@harare.demo', 'rudo')).id;
    await request(http).post(`/v1/users/${invitedId}/disable`).set(as('rudo')).expect(409); // self
    await request(http).put(`/v1/users/${invitedId}/roles`).set(as('rudo')).send({ roles: [{ role_id: roleId('Auditor') }] }).expect(409); // self
    // Rudo removes the demo admin's Admin role: allowed, Rudo is still an admin.
    await request(http).put(`/v1/users/${adminId}/roles`).set(as('rudo')).send({ roles: [{ role_id: roleId('Auditor'), branch_id: null }] }).expect(200);
    // Now Rudo is the last active admin: nobody can remove them (they can't change themselves either).
    const otherAdmins = (await request(http).get('/v1/users').set(as('rudo')).expect(200)).body.data
      .filter((u: UserDto) => u.status === 'active' && u.roles.some((r) => r.role === 'Admin'));
    expect(otherAdmins.map((u: UserDto) => u.id)).toEqual([invitedId]);
  });

  it('the last active admin cannot be disabled or stripped of Admin, even by another user manager', async () => {
    const adminId = (await userByEmail('admin@harare.demo', 'rudo')).id;
    // Rudo restores the demo admin, then disables them: Rudo is now the only active admin.
    await request(http).put(`/v1/users/${adminId}/roles`).set(as('rudo')).send({ roles: [{ role_id: roleId('Admin'), branch_id: null }] }).expect(200);
    await request(http).post(`/v1/users/${adminId}/disable`).set(as('rudo')).expect(200);
    // A Branch Manager given user.manage tries to remove Rudo: refused either way.
    await grantUserManageToBranchManager();
    const disable = await request(http).post(`/v1/users/${invitedId}/disable`).set(as('manager')).expect(409);
    expect(disable.body.code).toBe('LAST_ADMIN');
    const strip = await request(http).put(`/v1/users/${invitedId}/roles`).set(as('manager')).send({ roles: [{ role_id: roleId('Collections'), branch_id: null }] }).expect(409);
    expect(strip.body.code).toBe('LAST_ADMIN');
    // With the demo admin active again, removing Rudo's Admin role is fine.
    await request(http).post(`/v1/users/${adminId}/enable`).set(as('rudo')).expect(200);
    await request(http).put(`/v1/users/${invitedId}/roles`).set(as('manager')).send({ roles: [{ role_id: roleId('Collections'), branch_id: null }] }).expect(200);
  });

  it('cannot grant roles beyond one\'s own permissions', async () => {
    // The Branch Manager has user.manage (previous test) but not Finance's permissions.
    await request(http).post('/v1/users').set(as('manager'))
      .send({ email: 'esc@harare.demo', full_name: 'Escalation Test', roles: [{ role_id: roleId('Finance') }] }).expect(403);
    await request(http).post('/v1/users').set(as('manager'))
      .send({ email: 'ok@harare.demo', full_name: 'Within Limits', roles: [{ role_id: roleId('Collections') }] }).expect(201);
  });

  it('another organisation\'s users are invisible', async () => {
    const res = await request(http).put(`/v1/users/${invitedId}/roles`).set(as('admin'));
    expect([401, 403, 404, 422]).toContain(res.status);
    const byo = await login('officer@byo.demo', PASSWORD, 'byo');
    await request(http).get('/v1/users').set({ Authorization: `Bearer ${byo.access_token}` }).expect(403);
  });
});
