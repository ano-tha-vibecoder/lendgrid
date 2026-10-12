/**
 * Security review (S12): every route is either @Public() (and on the reviewed list below) or needs a token; and every
 * authenticated route either requires a permission or is on the reviewed list of routes any signed-in user may call
 * (their own session, profile and the like). A new route fails this test until someone decides which it is.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { ALLOW_MFA_PENDING, IS_PUBLIC, REQUIRED_PERMISSIONS } from '../src/modules/identity/decorators.js';

/** Reachable without a token. Each needs its own protection (rate limits, signatures, unguessable tokens). */
const PUBLIC = [
  'GET /health', 'GET /health/ready',
  // Login is rate-limited and locks out; the second factor needs the short-lived challenge from the first step.
  'POST /auth/login', 'POST /auth/mfa/verify', 'POST /auth/refresh', 'POST /auth/logout',
  // Pay links: HMAC'd single-purpose tokens, rate-limited; amounts and names masked.
  'GET /p/:org/:token', 'POST /p/:org/:token/pay', 'GET /p/:org/:token/checkouts/:id',
  // Local-disk storage only (refused when FILE_STORAGE=s3): signed, expiring, single-object tokens; size + SHA-256 checked.
  'GET /files/blob/:token', 'PUT /files/blob/:token',
  // Gateway notifications: hash verified, then the stored poll URL is polled (never trusted as sent).
  'POST /webhooks/paynow/:org/:channel',
  // Invite/reset links: 256-bit single-use secrets stored hashed, expiring, rate-limited per IP; inspect shows only the
  // invited person's own name and email.
  'POST /auth/link/inspect', 'POST /auth/link/set-password',
];

/** Any signed-in user, by design: their own account, session and device. */
const ANY_SIGNED_IN = [
  'GET /me', 'POST /auth/mfa/setup', 'POST /auth/mfa/enable',
  // Changing one's own password needs the current one, is rate-limited, and ends the user's other sessions.
  'POST /auth/password',
  // The field app registers the phone it runs on (refused if registered to someone else or revoked) and confirms a
  // wipe of its own device (refused for anyone else's).
  'POST /devices/register', 'POST /devices/:id/wipe-confirm',
];

interface Route { route: string; isPublic: boolean; permissions: string[]; mfaPending: boolean }

let app: INestApplication;
let database: Database;
let routes: Route[];

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SEED_PASSWORD: 'route-audit-password', LOCAL_STORAGE_DIR: mkdtempSync(join(tmpdir(), 'lendgrid-routes-')), WEB_ORIGIN: 'http://localhost:3000',
  });
  database = await openDatabase(config);
  app = await createApp(config, database);
  await app.init();
  routes = [];
  for (const mod of app.get(ModulesContainer).values()) {
    for (const wrapper of mod.controllers.values()) {
      const ctrl = wrapper.metatype as (new (...a: unknown[]) => unknown) | null;
      if (!ctrl) continue;
      const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
      for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
        const handler = (ctrl.prototype as Record<string, unknown>)[name];
        if (name === 'constructor' || typeof handler !== 'function' || Reflect.getMetadata(METHOD_METADATA, handler) === undefined) continue;
        const path = `/${[base, String(Reflect.getMetadata(PATH_METADATA, handler))].filter((s) => s && s !== '/').join('/')}`.replace(/\/+/g, '/');
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number];
        const meta = <T>(key: string) => (Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, ctrl)) as T | undefined;
        routes.push({ route: `${method} ${path}`, isPublic: !!meta<boolean>(IS_PUBLIC), permissions: meta<string[]>(REQUIRED_PERMISSIONS) ?? [], mfaPending: !!meta<boolean>(ALLOW_MFA_PENDING) });
      }
    }
  }
}, 120_000);

afterAll(async () => {
  await app?.close();
  await database?.close();
});

describe('route access review', () => {
  it('finds the routes', () => {
    expect(routes.length).toBeGreaterThan(100);
  });

  it('only the reviewed routes are public', () => {
    expect(routes.filter((r) => r.isPublic).map((r) => r.route).sort()).toEqual([...PUBLIC].sort());
  });

  it('every other route needs a permission, or is on the reviewed any-signed-in list', () => {
    expect(routes.filter((r) => !r.isPublic && !r.permissions.length).map((r) => r.route).sort()).toEqual([...ANY_SIGNED_IN].sort());
  });

  it('only enrolment and session routes are reachable before a privileged user sets up two-factor', () => {
    expect(routes.filter((r) => r.mfaPending).map((r) => r.route).sort()).toEqual(['GET /me', 'POST /auth/mfa/enable', 'POST /auth/mfa/setup'].sort());
  });

  it('money-moving and approval routes need the specific permission, not just loan.read', () => {
    const need = (route: string) => routes.find((r) => r.route === route)?.permissions ?? [];
    expect(need('POST /loan-imports')).toEqual(['loan.migrate']);
    expect(need('POST /payments')).toEqual(['payment.write']);
    expect(need('POST /disbursements/:id/approve')).toEqual(['loan.disburse.approve']);
    expect(need('POST /payments/:id/reverse/approve')).toEqual(['payment.reverse.approve']);
  });

  it('API responses are not cacheable and carry the helmet headers', async () => {
    const http = app.getHttpServer() as App;
    for (const res of [await request(http).get('/v1/health'), await request(http).get('/v1/me'), await request(http).post('/v1/auth/login').send({})]) {
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-powered-by']).toBeUndefined();
    }
  });
});
