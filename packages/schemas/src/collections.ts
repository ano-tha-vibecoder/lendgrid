import { z } from 'zod';
import { ZimMobile } from './borrowers.js';
import { BusinessDate, Decimal } from './products.js';

export const LANGUAGES = ['en', 'sn', 'nd'] as const;
export type LanguageDto = (typeof LANGUAGES)[number];
export const ARREARS_BUCKETS = ['0', '1-7', '8-30', '31-60', '61-90', '90+'] as const;
export type ArrearsBucketDto = (typeof ARREARS_BUCKETS)[number];

// ---------------------------------------------------------------------------------------------------------------
// SMS wording

export const TEMPLATE_CODES = ['REMINDER_BEFORE', 'REMINDER_DUE', 'REMINDER_LATE', 'REMINDER_ARREARS'] as const;
export type TemplateCode = (typeof TEMPLATE_CODES)[number];
export const TEMPLATE_VARIABLES = ['first_name', 'amount', 'due_on', 'loan_number', 'pay_link', 'lender'] as const;

/**
 * Platform wording, used unless a tenant saves its own. Collections conduct (docs/08): no threats, no third parties,
 * only what is due. The Shona (sn) and Ndebele (nd) texts are DRAFTS pending review by native speakers; bump
 * TEMPLATES_VERSION when any wording changes.
 */
export const TEMPLATES_VERSION = 'draft-2026-10';
export const DEFAULT_TEMPLATES: Record<TemplateCode, Record<LanguageDto, string>> = {
  REMINDER_BEFORE: {
    en: 'Hi {{first_name}}, your payment of {{amount}} for loan {{loan_number}} is due on {{due_on}}. Pay here: {{pay_link}} - {{lender}}',
    sn: 'Mhoro {{first_name}}, mubhadharo we{{amount}} wechikwereti {{loan_number}} unofanira kubhadharwa musi wa{{due_on}}. Bhadharai pano: {{pay_link}} - {{lender}}',
    nd: 'Salibonani {{first_name}}, inkokhelo ka{{amount}} yesikweletu {{loan_number}} ifanele ukubhadalwa ngomhla ka{{due_on}}. Bhadalani lapha: {{pay_link}} - {{lender}}',
  },
  REMINDER_DUE: {
    en: 'Hi {{first_name}}, {{amount}} for loan {{loan_number}} is due today. Pay here: {{pay_link}} - {{lender}}',
    sn: 'Mhoro {{first_name}}, nhasi ndiro zuva rekubhadhara {{amount}} pachikwereti {{loan_number}}. Bhadharai pano: {{pay_link}} - {{lender}}',
    nd: 'Salibonani {{first_name}}, lamuhla yilanga lokubhadala {{amount}} esikweletini {{loan_number}}. Bhadalani lapha: {{pay_link}} - {{lender}}',
  },
  REMINDER_LATE: {
    en: 'Hi {{first_name}}, {{amount}} for loan {{loan_number}} was due on {{due_on}}. Please pay today: {{pay_link}} - {{lender}}',
    sn: 'Mhoro {{first_name}}, {{amount}} pachikwereti {{loan_number}} yaifanira kubhadharwa musi wa{{due_on}}. Ndapota bhadharai nhasi: {{pay_link}} - {{lender}}',
    nd: 'Salibonani {{first_name}}, u{{amount}} wesikweletu {{loan_number}} ubufanele ukubhadalwa ngomhla ka{{due_on}}. Sicela libhadale lamuhla: {{pay_link}} - {{lender}}',
  },
  REMINDER_ARREARS: {
    en: '{{first_name}}, loan {{loan_number}} has {{amount}} overdue. Pay here or call us to agree a plan: {{pay_link}} - {{lender}}',
    sn: '{{first_name}}, chikwereti {{loan_number}} chine {{amount}} chakasarira. Bhadharai pano kana kutifonera kuti tiwirirane: {{pay_link}} - {{lender}}',
    nd: '{{first_name}}, isikweletu {{loan_number}} silo{{amount}} esingakabhadalwa. Bhadalani lapha kumbe lisifonele ukuze sivumelane: {{pay_link}} - {{lender}}',
  },
};

/** Fills {{variables}}; unknown or missing variables render as empty (never as the raw tag). */
export function renderTemplate(body: string, vars: Partial<Record<(typeof TEMPLATE_VARIABLES)[number], string>>): string {
  return body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k: string) => (vars as Record<string, string | undefined>)[k] ?? '').replace(/\s{2,}/g, ' ').trim();
}

export const TemplateUpdateRequest = z.object({
  body: z.string().trim().min(10).max(480).refine((b) => [...b.matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)].every((m) => (TEMPLATE_VARIABLES as readonly string[]).includes(m[1]!)), {
    message: `Only these variables: ${TEMPLATE_VARIABLES.map((v) => `{{${v}}}`).join(', ')}`,
  }),
});

export interface TemplateDto {
  code: TemplateCode;
  language: LanguageDto;
  body: string;
  is_default: boolean;
  /** The platform wording (shown next to an override). */
  default_body: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Contact rules

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');
export const NotificationSettingsRequest = z
  .object({
    reminders_enabled: z.boolean(),
    send_from: HHMM,
    send_until: HHMM,
    max_per_day: z.number().int().min(1).max(5),
    max_per_week: z.number().int().min(1).max(14),
    reminder_offsets: z.array(z.number().int().min(-14).max(60)).min(1).max(8),
  })
  .refine((v) => v.send_from < v.send_until, { path: ['send_until'], message: 'The end must be after the start' })
  .refine((v) => v.max_per_week >= v.max_per_day, { path: ['max_per_week'], message: 'At least the daily cap' });
export type NotificationSettingsDto = z.infer<typeof NotificationSettingsRequest>;

export interface NotificationDto {
  id: string;
  borrower_id: string;
  loan_id: string | null;
  template_code: string;
  language: LanguageDto;
  body: string;
  status: 'queued' | 'sent' | 'failed' | 'suppressed' | 'cancelled';
  suppression_reason: string | null;
  scheduled_for: string;
  sent_at: string | null;
  last_error: string | null;
  /** From the SMS provider once sent: queued, submitted (with the network), delivered, failed, or unknown. */
  delivery_status: 'queued' | 'submitted' | 'delivered' | 'failed' | 'unknown' | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Cases, actions, promises

export const CASE_STATUSES = ['open', 'ptp', 'escalated', 'legal', 'resolved'] as const;
export type CaseStatusDto = (typeof CASE_STATUSES)[number];
export const ACTION_TYPES = ['call', 'sms', 'visit', 'whatsapp', 'letter'] as const;
export const ACTION_OUTCOMES = ['no_answer', 'ptp', 'paid', 'refused', 'wrong_number', 'dispute', 'not_home', 'other'] as const;

export const WorklistQuery = z.object({
  assigned_to: z.union([z.literal('me'), z.literal('all'), z.literal('unassigned'), z.uuid()]).default('me'),
  bucket: z.enum(ARREARS_BUCKETS).optional(),
  status: z.enum(CASE_STATUSES).optional(),
});

export const CollectionActionRequest = z.object({
  type: z.enum(ACTION_TYPES),
  outcome: z.enum(ACTION_OUTCOMES),
  note: z.string().trim().max(1000).optional(),
  gps: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
  performed_at: z.iso.datetime().optional(),
});
export type CollectionActionRequest = z.infer<typeof CollectionActionRequest>;

export const PromiseToPayRequest = z.object({ amount: Decimal, promised_on: BusinessDate });
export type PromiseToPayRequest = z.infer<typeof PromiseToPayRequest>;

export const CaseUpdateRequest = z.object({
  assigned_to: z.uuid().nullable().optional(),
  status: z.enum(['open', 'escalated', 'legal']).optional(),
}).refine((v) => v.assigned_to !== undefined || v.status !== undefined, { message: 'Nothing to change' });

export interface CaseSummaryDto {
  id: string;
  loan: { id: string; loan_number: string; currency: 'USD' | 'ZWG' };
  borrower: { id: string; name: string };
  assigned_to: { id: string; name: string | null } | null;
  status: CaseStatusDto;
  priority_score: number;
  days_past_due: number;
  bucket: ArrearsBucketDto;
  overdue: string;
  opened_on: string;
  last_action_at: string | null;
  open_promise: { amount: string; promised_on: string } | null;
}

export interface CollectionActionDto {
  id: string;
  type: (typeof ACTION_TYPES)[number];
  outcome: (typeof ACTION_OUTCOMES)[number];
  note: string | null;
  gps: { lat: number; lng: number } | null;
  user: { id: string; name: string | null };
  performed_at: string;
}

export interface PromiseToPayDto {
  id: string;
  amount: string;
  promised_on: string;
  made_on: string;
  status: 'open' | 'kept' | 'partially_kept' | 'broken' | 'cancelled';
  paid: string;
  created_by: { id: string; name: string | null };
}

export interface CaseDetailDto extends CaseSummaryDto {
  resolved_at: string | null;
  resolution: 'cured' | 'closed' | 'written_off' | null;
  actions: CollectionActionDto[];
  promises: PromiseToPayDto[];
  notifications: NotificationDto[];
}

// ---------------------------------------------------------------------------------------------------------------
// Daily job

export const DailyRunRequest = z.object({
  /** Business date to run up to (default today). Future dates are refused in production. */
  as_of: BusinessDate.optional(),
});
export const DispatchRequest = z.object({
  /** Development and tests only: pretend it is this moment (contact hours are checked against it). */
  now: z.iso.datetime().optional(),
});

export interface DailyRunDto {
  as_of: string;
  status: 'running' | 'done' | 'failed';
  stats: Record<string, number>;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

export interface DispatchResultDto {
  sent: number;
  suppressed: number;
  failed: number;
  waiting: number;
}

// ---------------------------------------------------------------------------------------------------------------
// SMS provider (S13)

/** A staff phone to receive a test message (go-live check). */
export const SmsTestRequest = z.object({ to: ZimMobile });
export type SmsTestRequest = z.infer<typeof SmsTestRequest>;

/** Providers that send (stored with each message). */
export type SmsProviderName = 'console' | 'esms' | 'africala';

export interface SmsProviderDto {
  /** console (development), none (sending refused), esms (eSMS Africa) or africala (Africala). */
  provider: SmsProviderName | 'none';
  sender_id: string | null;
  /** Prepaid balance as the provider reports it (display only). */
  balance: { amount: string; currency: string } | null;
  balance_error: string | null;
  /** Last two days: messages taken by the provider and what it reported. */
  last_48h: { sent: number; delivered: number; failed: number; pending: number };
}
