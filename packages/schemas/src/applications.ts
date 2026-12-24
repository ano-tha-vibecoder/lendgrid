import { z } from 'zod';
import { ApplicantInput, OVERRIDE_REASONS } from './decisioning.js';
import { DeclineReasonCode } from './decline-reasons.js';
import { BusinessDate, Decimal } from './products.js';

export { DECLINE_REASONS, DeclineReasonCode, type DeclineReason } from './decline-reasons.js';

/**
 * Form answers for scoring (form_version "trader-v1"): the scorecard's applicant inputs, minus what the
 * server fills in from the borrower and product (name, location, amount, term, rate, fee).
 */
export const ApplicationForm = ApplicantInput.omit({ name: true, loc: true, amount: true, term: true, rate: true, fee: true }).extend({
  /**
   * Salaried applicants only, optional and not scored (the scorecard ignores them): compared with a payslip when one is
   * read (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md §3).
   */
  employer: z.string().trim().max(160).optional(),
  /** Take-home pay per month as the applicant states it, in the application's currency. */
  net_monthly_income: Decimal.optional(),
});
export type ApplicationForm = z.infer<typeof ApplicationForm>;
export const APPLICATION_FORM_VERSION = 'trader-v1';

export const APPLICATION_STATES = ['DRAFT', 'SUBMITTED', 'IN_VERIFICATION', 'IN_REVIEW', 'APPROVED', 'DECLINED', 'REFERRED', 'WITHDRAWN'] as const;
export type ApplicationState = (typeof APPLICATION_STATES)[number];


export const ApplicationCreateRequest = z.object({
  borrower_id: z.uuid(),
  product_id: z.uuid(),
  amount: Decimal,
  /** In the product's term unit. */
  term: z.number().int().min(1).max(520),
  purpose: z.string().trim().min(3, 'Say what the loan is for').max(300),
  form: ApplicationForm,
});
export type ApplicationCreateRequest = z.infer<typeof ApplicationCreateRequest>;

/** Draft edits (If-Match). The form is replaced as a whole, so its defaults are intended. */
export const ApplicationPatchRequest = z
  .object({ amount: Decimal, term: z.number().int().min(1).max(520), purpose: z.string().trim().min(3).max(300), form: ApplicationForm })
  .partial()
  .strict()
  .refine((p) => Object.keys(p).length > 0, 'Nothing to change');
export type ApplicationPatchRequest = z.infer<typeof ApplicationPatchRequest>;

export const DocumentReviewRequest = z.object({
  status: z.enum(['verified', 'rejected']),
  /** The borrower file checked; defaults to the latest uploaded file of this kind. */
  file_id: z.uuid().nullable().default(null),
  note: z.string().trim().max(500).default(''),
});
export type DocumentReviewRequest = z.infer<typeof DocumentReviewRequest>;

export const ApplicationDecisionRequest = z
  .object({
    decision: z.enum(['approve', 'decline', 'refer']),
    /** Approved amount and term; default to what was requested. */
    amount: Decimal.optional(),
    term: z.number().int().min(1).max(520).optional(),
    decline_reasons: z.array(DeclineReasonCode).max(5).default([]),
    /** Needed when the decision differs from the scorecard (an override). */
    override_reason_category: z.enum(OVERRIDE_REASONS).nullable().default(null),
    note: z.string().trim().max(2000).default(''),
  })
  .refine((d) => d.decision !== 'decline' || d.decline_reasons.length > 0, { path: ['decline_reasons'], message: 'Choose at least one reason' })
  .refine((d) => !d.decline_reasons.includes('OTHER') || d.note.length >= 10, { path: ['note'], message: 'Explain the "Other" reason' });
export type ApplicationDecisionRequest = z.infer<typeof ApplicationDecisionRequest>;

/** Second pair of eyes on an approval that needed sign-off (override against a decline, or above the affordable cap). */
export const ApplicationSignoffRequest = z
  .object({
    approved: z.boolean(),
    note: z.string().trim().max(1000).default(''),
    /** Required when refusing: the application is declined. */
    decline_reasons: z.array(DeclineReasonCode).max(5).default([]),
  })
  .refine((d) => d.approved || d.decline_reasons.length > 0, { path: ['decline_reasons'], message: 'Choose at least one reason for refusing' });
export type ApplicationSignoffRequest = z.infer<typeof ApplicationSignoffRequest>;

export const ApplicationListQuery = z.object({
  state: z.enum(APPLICATION_STATES).optional(),
  borrower_id: z.uuid().optional(),
  /** Review queue: oldest state change first (SLA order). Default: newest first. */
  sort: z.enum(['sla', 'recent']).default('recent'),
  /** Fraud review queue: applications whose latest fraud check is flagged and not yet reviewed. */
  fraud: z.enum(['pending']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type ApplicationListQuery = z.infer<typeof ApplicationListQuery>;

/** A reviewer's decision on the latest flagged fraud check (docs/09-FRAUD-CHECKS.md). */
export const FraudReviewRequest = z.object({
  outcome: z.enum(['cleared', 'confirmed']),
  note: z.string().trim().min(10, 'Say what you checked (at least 10 characters)').max(1000),
});
export type FraudReviewRequest = z.infer<typeof FraudReviewRequest>;

/** not_checked: never checked (drafts); pending_review: flagged and waiting for a reviewer. */
export type FraudStatus = 'not_checked' | 'clear' | 'pending_review' | 'cleared' | 'confirmed';

export interface FraudCheckDto {
  status: FraudStatus;
  check_id: string | null;
  rules_version: string | null;
  checked_at: string | null;
  flags: { code: string; severity: 'high' | 'medium'; message: string; related: { borrower_ids: string[]; application_ids: string[] } }[];
  review: { outcome: 'cleared' | 'confirmed'; note: string; reviewed_by: string | null; reviewed_at: string } | null;
}

/** Fraud rule report window (business dates, Africa/Harare); defaults to the last 90 days. */
export const FraudReportQuery = z
  .object({ from: BusinessDate.optional(), to: BusinessDate.optional() })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: '`from` must not be after `to`', path: ['from'] });
export type FraudReportQuery = z.infer<typeof FraudReportQuery>;

/** How each fraud rule behaved in a window: used to tune thresholds (docs/09-FRAUD-CHECKS.md §7). */
export interface FraudReportDto {
  from: string;
  to: string;
  totals: { applications_checked: number; applications_flagged: number; cleared: number; confirmed: number; pending: number; abandoned: number };
  rules: {
    rules_version: string;
    code: string;
    /** Flagged checks that fired this rule. */
    fired: number;
    cleared: number;
    confirmed: number;
    /** Latest check, not yet reviewed, application still in progress. */
    pending: number;
    /** Never reviewed: the application was withdrawn, declined or approved first, or a later check replaced this one. */
    abandoned: number;
    /** confirmed ÷ (cleared + confirmed), in basis points; null before any review. */
    confirm_rate_bp: number | null;
    median_hours_to_review: number | null;
  }[];
}

export interface ReplayDto {
  score_run_id: string;
  scorecard_version: string;
  /** match: re-running the stored inputs on the stored scorecard version and policy gives the same result. */
  status: 'match' | 'differs';
  diffs: string[];
}

/** One comparison between a field read from a document and the application (docs/11 §3). Never holds the values themselves. */
export interface DocumentCheckDto {
  field: 'name' | 'national_id' | 'date_of_birth' | 'employer' | 'income';
  result: 'match' | 'mismatch' | 'not_found' | 'not_compared';
  message: string;
}

/**
 * What document reading found on a checklist document. A reading only helps the person checking the document: it
 * never verifies, rejects or declines anything. `stale`: a newer file was attached after this reading.
 */
export interface DocumentReadingDto {
  status: 'read' | 'unreadable' | 'unsupported';
  provider: string;
  stale: boolean;
  checks: DocumentCheckDto[];
  /** Payslip values that are not identifying, shown for the officer to judge (salaried income is not scored yet). */
  payslip: { employer: string | null; net_pay: string | null; gross_pay: string | null; pay_date: string | null; currency: string | null } | null;
  read_by: string | null;
  read_at: string;
}

export interface ApplicationDocumentDto {
  id: string;
  kind: string;
  file_id: string | null;
  status: 'pending' | 'verified' | 'rejected';
  note: string;
  verified_by: string | null;
  verified_at: string | null;
  /** Latest reading of this document (ID and payslip only); null when never read. */
  reading: DocumentReadingDto | null;
}

/** What the product's instant-decision rule concluded when verification completed (docs/11 §1). */
export interface InstantDecisionDto {
  version: string;
  outcome: 'approve' | 'decline' | 'manual';
  /** True when the approval or decline was recorded; false when it went to a person. */
  applied: boolean;
  reasons: string[];
  at: string;
}

export interface ApplicationSummaryDto {
  id: string;
  state: ApplicationState;
  borrower: { id: string; display_name: string };
  product: { id: string; code: string; version: number; name: string };
  currency: 'USD' | 'ZWG';
  requested_amount: string;
  requested_term: number;
  term_unit: 'day' | 'week' | 'month';
  officer: { id: string; name: string };
  state_changed_at: string;
  created_at: string;
  fraud_status: FraudStatus;
}

export interface ApplicationDto extends ApplicationSummaryDto {
  purpose: string;
  form: Record<string, unknown>;
  form_version: string;
  revision: number;
  source: string;
  submitted_at: string | null;
  verified_at: string | null;
  documents: ApplicationDocumentDto[];
  score: {
    score_run_id: string;
    score: number;
    band: string;
    /** Final recommendation: the scorecard's, made stricter by any policy rule that fired. */
    recommendation: 'approve' | 'refer' | 'decline';
    scorecard_recommendation: 'approve' | 'refer' | 'decline';
    limit: string;
    scorecard_version: string;
    reasons_against: string[];
    /** Scorecard warnings in plain language (e.g. statement used with caution). */
    warnings: string[];
    /** The statement the run used, if any (docs/06 §6); null when scored without one. */
    statement: { level: 'good' | 'fair' | 'poor'; issues: string[] } | null;
    policy: {
      outcome: 'pass' | 'refer' | 'decline';
      rules: { id: string; fired: boolean; outcome: 'refer' | 'decline'; reason: string; reason_text: string; values: Record<string, string | number | boolean | null> }[];
    } | null;
  } | null;
  decision: {
    decision: 'approved' | 'declined' | 'referred';
    approved_amount: string | null;
    approved_term: number | null;
    decline_reasons: { code: string; text: string }[];
    decided_by: string | null;
    decided_at: string | null;
    is_override: boolean;
    needs_signoff: boolean;
  } | null;
  /** Null when the product has no instant-decision rule or verification has not completed. */
  instant_decision: InstantDecisionDto | null;
  /** Latest fraud check and its review. */
  fraud: FraudCheckDto;
  /** Things that must happen before the next step, in plain words (empty when ready). */
  blockers: string[];
}
