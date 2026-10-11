/** Drizzle mapping of migrations/0011_collections.sql (the SQL is the source of truth). */
import { bigint, boolean, char, date, integer, jsonb, numeric, pgTable, text, time, timestamp, uuid } from 'drizzle-orm/pg-core';
import { bytea } from './identity.js';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const LANGUAGES = ['en', 'sn', 'nd'] as const;
export type Language = (typeof LANGUAGES)[number];
export const NOTIFICATION_STATUSES = ['queued', 'sent', 'failed', 'suppressed', 'cancelled'] as const;
export const SUPPRESSION_REASONS = ['outside_hours', 'frequency_cap', 'consent_revoked', 'no_verified_phone', 'reminders_off', 'paid'] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];
export const CASE_STATUSES = ['open', 'ptp', 'escalated', 'legal', 'resolved'] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];
export const ACTION_TYPES = ['call', 'sms', 'visit', 'whatsapp', 'letter'] as const;
export const ACTION_OUTCOMES = ['no_answer', 'ptp', 'paid', 'refused', 'wrong_number', 'dispute', 'not_home', 'other'] as const;
export const PTP_STATUSES = ['open', 'kept', 'partially_kept', 'broken', 'cancelled'] as const;

export const dailyRuns = pgTable('daily_runs', {
  tenantId: uuid('tenant_id').notNull(),
  asOf: date('as_of', { mode: 'string' }).notNull(),
  status: text('status', { enum: ['running', 'done', 'failed'] }).notNull(),
  startedAt: ts('started_at').notNull().defaultNow(),
  finishedAt: ts('finished_at'),
  stats: jsonb('stats').$type<Record<string, number>>().notNull().default({}),
  error: text('error'),
});

export const notificationSettings = pgTable('notification_settings', {
  tenantId: uuid('tenant_id').primaryKey(),
  remindersEnabled: boolean('reminders_enabled').notNull().default(true),
  sendFrom: time('send_from').notNull().default('08:00'),
  sendUntil: time('send_until').notNull().default('18:00'),
  maxPerDay: integer('max_per_day').notNull().default(1),
  maxPerWeek: integer('max_per_week').notNull().default(3),
  reminderOffsets: integer('reminder_offsets').array().notNull().default([-3, 0, 1, 7]),
  updatedBy: uuid('updated_by'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const notificationTemplates = pgTable('notification_templates', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: text('code').notNull(),
  channel: text('channel', { enum: ['sms'] }).notNull().default('sms'),
  language: text('language', { enum: LANGUAGES }).notNull(),
  body: text('body').notNull(),
  updatedBy: uuid('updated_by').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const notifications = pgTable('notifications', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  loanId: uuid('loan_id'),
  channel: text('channel', { enum: ['sms'] }).notNull().default('sms'),
  templateCode: text('template_code').notNull(),
  language: text('language', { enum: LANGUAGES }).notNull(),
  dedupeKey: text('dedupe_key').notNull(),
  toAddressEnc: bytea('to_address_enc'),
  bodyRendered: text('body_rendered').notNull(),
  status: text('status', { enum: NOTIFICATION_STATUSES }).notNull().default('queued'),
  suppressionReason: text('suppression_reason', { enum: SUPPRESSION_REASONS }),
  scheduledFor: ts('scheduled_for').notNull(),
  expiresAt: ts('expires_at').notNull(),
  sentAt: ts('sent_at'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  /** S13 (migrations 0014, 0015): the provider that took the message, its message id and the delivery it reports. */
  provider: text('provider', { enum: ['console', 'esms', 'africala'] }),
  providerRef: text('provider_ref'),
  deliveryStatus: text('delivery_status', { enum: ['queued', 'submitted', 'delivered', 'failed', 'unknown'] }),
  deliveryCheckedAt: ts('delivery_checked_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const collectionCases = pgTable('collection_cases', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  loanId: uuid('loan_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  assignedTo: uuid('assigned_to'),
  priorityScore: integer('priority_score').notNull().default(0),
  status: text('status', { enum: CASE_STATUSES }).notNull().default('open'),
  openedOn: date('opened_on', { mode: 'string' }).notNull(),
  openedAt: ts('opened_at').notNull().defaultNow(),
  resolvedAt: ts('resolved_at'),
  resolution: text('resolution', { enum: ['cured', 'closed', 'written_off'] }),
  lastActionAt: ts('last_action_at'),
  nextActionOn: date('next_action_on', { mode: 'string' }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const collectionActions = pgTable('collection_actions', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  caseId: uuid('case_id').notNull(),
  type: text('type', { enum: ACTION_TYPES }).notNull(),
  outcome: text('outcome', { enum: ACTION_OUTCOMES }).notNull(),
  note: text('note'),
  gpsLat: numeric('gps_lat', { precision: 9, scale: 6 }),
  gpsLng: numeric('gps_lng', { precision: 9, scale: 6 }),
  userId: uuid('user_id').notNull(),
  performedAt: ts('performed_at').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const promisesToPay = pgTable('promises_to_pay', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  caseId: uuid('case_id').notNull(),
  loanId: uuid('loan_id').notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  promisedOn: date('promised_on', { mode: 'string' }).notNull(),
  madeOn: date('made_on', { mode: 'string' }).notNull(),
  status: text('status', { enum: PTP_STATUSES }).notNull().default('open'),
  paidMinor: bigint('paid_minor', { mode: 'bigint' }).notNull().default(0n),
  settledOn: date('settled_on', { mode: 'string' }),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});
