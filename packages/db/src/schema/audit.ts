import { bigserial, customType, inet, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Uint8Array }>({ dataType: () => 'bytea' });

/** Append-only (migrations/0002_auth_audit.sql): the app role has INSERT and SELECT only. */
export const auditLog = pgTable('audit_log', {
  id: bigserial('id', { mode: 'bigint' }).primaryKey(),
  tenantId: uuid('tenant_id'),
  actorType: text('actor_type', { enum: ['user', 'system', 'api_client', 'platform_admin'] }).notNull(),
  actorId: uuid('actor_id'),
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: uuid('entity_id'),
  before: jsonb('before'),
  after: jsonb('after'),
  ip: inet('ip'),
  userAgent: text('user_agent'),
  deviceId: uuid('device_id'),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  prevHash: bytea('prev_hash'),
  hash: bytea('hash'),
});
