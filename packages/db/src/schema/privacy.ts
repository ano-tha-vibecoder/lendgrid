/** Drizzle mapping of migrations/0019_privacy.sql (the SQL is the source of truth). */
import { boolean, date, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const DSR_KINDS = ['access', 'rectification', 'objection', 'restriction', 'erasure'] as const;
export const DSR_CHANNELS = ['branch', 'phone', 'email', 'letter', 'field'] as const;

export const privacySettings = pgTable('privacy_settings', {
  tenantId: uuid('tenant_id').primaryKey(),
  dsrResponseDays: integer('dsr_response_days').notNull().default(30),
  breachRegulatorHours: integer('breach_regulator_hours').notNull().default(24),
  breachSubjectHours: integer('breach_subject_hours').notNull().default(72),
  dpoUserId: uuid('dpo_user_id'),
  licenceReference: text('licence_reference'),
  licenceExpiresOn: date('licence_expires_on', { mode: 'string' }),
  updatedBy: uuid('updated_by'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const dataSubjectRequests = pgTable('data_subject_requests', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  kind: text('kind', { enum: DSR_KINDS }).notNull(),
  channel: text('channel', { enum: DSR_CHANNELS }).notNull(),
  receivedOn: date('received_on', { mode: 'string' }).notNull(),
  dueOn: date('due_on', { mode: 'string' }).notNull(),
  details: text('details').notNull(),
  status: text('status', { enum: ['open', 'completed', 'refused'] }).notNull().default('open'),
  outcome: text('outcome'),
  exportedAt: ts('exported_at'),
  createdBy: uuid('created_by').notNull(),
  closedBy: uuid('closed_by'),
  closedAt: ts('closed_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const breachIncidents = pgTable('breach_incidents', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  detectedAt: ts('detected_at').notNull(),
  occurredAt: ts('occurred_at'),
  dataCategories: text('data_categories').array().notNull().default([]),
  affectedEstimate: integer('affected_estimate'),
  severity: text('severity', { enum: ['low', 'medium', 'high'] }).notNull(),
  highRiskToPeople: boolean('high_risk_to_people').notNull().default(false),
  containedAt: ts('contained_at'),
  regulatorNotifiedAt: ts('regulator_notified_at'),
  peopleNotifiedAt: ts('people_notified_at'),
  rootCause: text('root_cause'),
  actions: text('actions'),
  status: text('status', { enum: ['open', 'closed'] }).notNull().default('open'),
  closedAt: ts('closed_at'),
  reportedBy: uuid('reported_by').notNull(),
  updatedBy: uuid('updated_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});
