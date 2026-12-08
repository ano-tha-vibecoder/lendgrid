import { z } from 'zod';
import { BusinessDate } from './products.js';

/** Data protection operations (docs/10-DATA-PROTECTION.md). Deadlines are tenant settings: confirm them with counsel. */

export const DSR_KINDS = ['access', 'rectification', 'objection', 'restriction', 'erasure'] as const;
export type DsrKind = (typeof DSR_KINDS)[number];
export const DSR_CHANNELS = ['branch', 'phone', 'email', 'letter', 'field'] as const;

/** Categories used in the breach register and the record of processing. */
export const DATA_CATEGORIES = ['identity', 'contact', 'location', 'photos_documents', 'financial', 'mobile_money_statements', 'credit_scores', 'loan_and_payment_history'] as const;
export type DataCategory = (typeof DATA_CATEGORIES)[number];

const note = (min: number, max: number) => z.string().trim().min(min).max(max);

export const DsrCreateRequest = z.object({
  borrower_id: z.uuid(),
  kind: z.enum(DSR_KINDS),
  channel: z.enum(DSR_CHANNELS),
  received_on: BusinessDate,
  details: note(5, 2000),
});
export type DsrCreateRequest = z.infer<typeof DsrCreateRequest>;

export const DsrCloseRequest = z.object({ status: z.enum(['completed', 'refused']), outcome: note(10, 2000) });
export type DsrCloseRequest = z.infer<typeof DsrCloseRequest>;

export const DsrListQuery = z.object({ status: z.enum(['open', 'completed', 'refused']).optional(), borrower_id: z.uuid().optional() });
export type DsrListQuery = z.infer<typeof DsrListQuery>;

export interface DsrDto {
  id: string;
  borrower: { id: string; display_name: string };
  kind: DsrKind;
  channel: (typeof DSR_CHANNELS)[number];
  received_on: string;
  due_on: string;
  overdue: boolean;
  details: string;
  status: 'open' | 'completed' | 'refused';
  outcome: string | null;
  exported_at: string | null;
  created_by: string | null;
  closed_by: string | null;
  closed_at: string | null;
}

const Instant = z.iso.datetime({ offset: true });

export const BreachCreateRequest = z.object({
  title: note(5, 200),
  description: note(10, 4000),
  detected_at: Instant,
  occurred_at: Instant.nullable().optional(),
  data_categories: z.array(z.enum(DATA_CATEGORIES)).max(DATA_CATEGORIES.length).default([]),
  affected_estimate: z.number().int().min(0).max(10_000_000).nullable().optional(),
  severity: z.enum(['low', 'medium', 'high']),
  high_risk_to_people: z.boolean().default(false),
});
export type BreachCreateRequest = z.infer<typeof BreachCreateRequest>;

/** Updates while open. Closing needs containment and a root cause (also a DB CHECK). Timestamps cannot be in the future. */
export const BreachUpdateRequest = z.object({
  description: note(10, 4000).optional(),
  occurred_at: Instant.nullable().optional(),
  data_categories: z.array(z.enum(DATA_CATEGORIES)).max(DATA_CATEGORIES.length).optional(),
  affected_estimate: z.number().int().min(0).max(10_000_000).nullable().optional(),
  severity: z.enum(['low', 'medium', 'high']).optional(),
  high_risk_to_people: z.boolean().optional(),
  contained_at: Instant.nullable().optional(),
  regulator_notified_at: Instant.nullable().optional(),
  people_notified_at: Instant.nullable().optional(),
  root_cause: note(10, 4000).nullable().optional(),
  actions: note(10, 4000).nullable().optional(),
  close: z.boolean().optional(),
});
export type BreachUpdateRequest = z.infer<typeof BreachUpdateRequest>;

export interface BreachDto {
  id: string;
  title: string;
  description: string;
  detected_at: string;
  occurred_at: string | null;
  data_categories: DataCategory[];
  affected_estimate: number | null;
  severity: 'low' | 'medium' | 'high';
  high_risk_to_people: boolean;
  contained_at: string | null;
  regulator_notified_at: string | null;
  people_notified_at: string | null;
  /** Deadlines from detection and the tenant settings; people_due_at only when high risk to people. */
  regulator_due_at: string;
  people_due_at: string | null;
  /** Plain-words warnings: what is late or missing right now. */
  warnings: string[];
  root_cause: string | null;
  actions: string | null;
  status: 'open' | 'closed';
  closed_at: string | null;
  reported_by: string | null;
  updated_at: string;
}

export const PrivacySettingsRequest = z.object({
  dsr_response_days: z.number().int().min(1).max(90),
  breach_regulator_hours: z.number().int().min(1).max(720),
  breach_subject_hours: z.number().int().min(1).max(720),
  dpo_user_id: z.uuid().nullable(),
  licence_reference: z.string().trim().max(100).nullable(),
  licence_expires_on: BusinessDate.nullable(),
});
export type PrivacySettingsRequest = z.infer<typeof PrivacySettingsRequest>;
export interface PrivacySettingsDto extends PrivacySettingsRequest {
  dpo_name: string | null;
  updated_at: string;
}

/** Everything held about one borrower, for an access request. Contains full PII: handle as the borrower's own file. */
export interface AccessExportDto {
  request_id: string;
  generated_at: string;
  organisation: string;
  notice: string;
  borrower: unknown;
  applications: unknown[];
  loans: unknown[];
  payments: unknown[];
  statements: unknown[];
  messages: unknown[];
}

/** Record of processing activities, generated from what LendGrid does and this tenant's settings. A draft for the DPO. */
export interface RopaDto {
  generated_at: string;
  organisation: string;
  controller_note: string;
  processor: string;
  dpo: string | null;
  licence: { reference: string | null; expires_on: string | null; expires_in_days: number | null };
  data_subjects: { borrowers_total: number; borrowers_active: number };
  activities: { name: string; purpose: string; lawful_basis: string; categories: DataCategory[]; recipients: string[]; retention: string; security: string[] }[];
  open_items: string[];
}
