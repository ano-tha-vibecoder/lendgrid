/**
 * Drizzle mapping of migrations/0001_tenancy_identity.sql and 0002_auth_audit.sql. The SQL migration is the source of truth
 * for DDL (RLS policies, composite FKs); keep this file in step with it.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  char,
  customType,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

export const citext = customType<{ data: string }>({ dataType: () => 'citext' });
export const bytea = customType<{ data: Uint8Array }>({ dataType: () => 'bytea' });

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  legalName: text('legal_name'),
  rbzLicenceNo: text('rbz_licence_no'),
  country: char('country', { length: 2 }).notNull().default('ZW'),
  timezone: text('timezone').notNull().default('Africa/Harare'),
  baseReportingCurrency: char('base_reporting_currency', { length: 3 }).notNull().default('USD'),
  status: text('status', { enum: ['trial', 'active', 'suspended', 'closed'] }).notNull(),
  settings: jsonb('settings').notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
});

export const branches = pgTable(
  'branches',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    code: text('code').notNull(),
    locationLat: numeric('location_lat', { precision: 9, scale: 6 }),
    locationLng: numeric('location_lng', { precision: 9, scale: 6 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique().on(t.tenantId, t.code)],
);

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    email: citext('email').notNull(),
    phone: text('phone'),
    fullName: text('full_name').notNull(),
    passwordHash: text('password_hash').notNull(),
    totpSecretEnc: bytea('totp_secret_enc'),
    status: text('status', { enum: ['invited', 'active', 'locked', 'disabled'] }).notNull(),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    failedLoginCount: integer('failed_login_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    totpEnabledAt: timestamp('totp_enabled_at', { withTimezone: true }),
    totpLastStep: bigint('totp_last_step', { mode: 'number' }),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique().on(t.tenantId, t.email)],
);

export const roles = pgTable(
  'roles',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    name: text('name').notNull(),
    permissions: text('permissions').array().notNull(),
    isSystem: boolean('is_system').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique().on(t.tenantId, t.name)],
);

export const userRoles = pgTable('user_roles', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  userId: uuid('user_id').notNull(),
  roleId: uuid('role_id').notNull(),
  branchId: uuid('branch_id'),
});

export const approvalLimits = pgTable('approval_limits', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  roleId: uuid('role_id'),
  userId: uuid('user_id'),
  action: text('action', {
    enum: ['application.approve', 'disbursement.approve', 'writeoff.approve', 'restructure.approve'],
  }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  maxAmountMinor: bigint('max_amount_minor', { mode: 'bigint' }).notNull(),
});

export const devices = pgTable('devices', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  userId: uuid('user_id').notNull(),
  platform: text('platform'),
  appVersion: text('app_version'),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  wipeRequested: boolean('wipe_requested').notNull().default(false),
  name: text('name'),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  wipeConfirmedAt: timestamp('wipe_confirmed_at', { withTimezone: true }),
  createdAt: createdAt(),
});

export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  userId: uuid('user_id').notNull(),
  refreshTokenHash: text('refresh_token_hash').notNull(),
  deviceId: uuid('device_id'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  amr: text('amr').array().notNull().default(sql`'{pwd}'`),
  rotatedAt: timestamp('rotated_at', { withTimezone: true }),
  previousRefreshHash: text('previous_refresh_hash'),
  createdAt: createdAt(),
});

/** Migration 0016: single-use invite and password-reset links (hash of the secret only). */
export const userTokens = pgTable('user_tokens', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  userId: uuid('user_id').notNull(),
  purpose: text('purpose', { enum: ['invite', 'reset'] }).notNull(),
  tokenHash: text('token_hash').notNull(),
  createdBy: uuid('created_by'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: createdAt(),
});

/** slug -> tenant, readable without tenant context (login only). Not tenant-RLS protected. */
export const tenantDirectory = pgTable('tenant_directory', {
  slug: citext('slug').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
});
