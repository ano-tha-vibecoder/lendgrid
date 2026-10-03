/** Drizzle mapping of migrations/0006_field_sync.sql (the SQL is the source of truth). */
import { jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const syncMutations = pgTable(
  'sync_mutations',
  {
    tenantId: uuid('tenant_id').notNull(),
    mutationId: uuid('mutation_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    userId: uuid('user_id').notNull(),
    batchId: uuid('batch_id').notNull(),
    type: text('type').notNull(),
    status: text('status', { enum: ['applied', 'rejected'] }).notNull(),
    result: jsonb('result').$type<Record<string, unknown>>().notNull(),
    clientTs: timestamp('client_ts', { withTimezone: true }),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.mutationId] })],
);
