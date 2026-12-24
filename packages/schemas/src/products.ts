import { z } from 'zod';
import { DeclineReasonCode } from './decline-reasons.js';

/** Money in API payloads: a string decimal in major units with up to 2 places (CLAUDE.md rule 1). */
export const Decimal = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,2})?$/, 'Enter an amount like 500 or 500.00');

export const BusinessDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const ProductCurrency = z.enum(['USD', 'ZWG']);
export const Segment = z.enum(['informal_trader', 'sme', 'agri', 'salary', 'group', 'other']);
export const BorrowerType = z.enum(['individual', 'business', 'group']);
export const TermUnit = z.enum(['day', 'week', 'month']);
export const RepaymentFrequency = z.enum(['weekly', 'fortnightly', 'monthly', 'bullet']);
export const InterestMethod = z.enum(['flat', 'declining_equal_installment', 'declining_equal_principal', 'none']);
export const RatePeriod = z.enum(['month', 'year']);
export const FeeTiming = z.enum(['upfront_deducted', 'upfront_added', 'amortised']);
export const AllocationComponent = z.enum(['penalty', 'fee', 'interest', 'principal']);

const FeeCode = z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{1,15}$/, 'Use 2–16 capitals, digits or _');

export const FeeRule = z.discriminatedUnion('type', [
  z.object({ code: FeeCode, type: z.literal('percent'), value_bps: z.number().int().min(0).max(5_000), timing: FeeTiming }),
  z.object({ code: FeeCode, type: z.literal('fixed'), amount: Decimal, timing: FeeTiming }),
]);
export type FeeRule = z.infer<typeof FeeRule>;

const PenaltyCommon = {
  per: z.enum(['day', 'week', 'month']),
  grace_days: z.number().int().min(0).max(90),
  /** In-duplum-style cap: total penalties ≤ this share of principal (bps). Null = no cap configured. */
  cap_bps_of_principal: z.number().int().min(0).max(100_000).nullable(),
};
export const PenaltyRule = z.discriminatedUnion('type', [
  z.object({ type: z.literal('percent_of_arrears'), value_bps: z.number().int().min(0).max(2_000), ...PenaltyCommon }),
  z.object({ type: z.literal('fixed'), amount: Decimal, ...PenaltyCommon }),
]);
export type PenaltyRule = z.infer<typeof PenaltyRule>;

/**
 * A product policy rule (docs/06-SCORING.md §3). `when` is checked against the fact list when the product is saved
 * (packages/scoring parsePolicyExpression); the platform defaults always apply as well.
 */
export const PolicyRuleSchema = z.object({
  id: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{1,40}$/, 'Use capitals, digits and _'),
  when: z.string().trim().min(3).max(300),
  outcome: z.enum(['refer', 'decline']),
  reason: DeclineReasonCode,
});
export type PolicyRuleInput = z.infer<typeof PolicyRuleSchema>;

/**
 * Instant decisions (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md): a fixed rule, applied when verification completes, that
 * approves small, clean applications at once and can decline clear policy failures. It is rules, not a model. Each
 * lender sets its own limits on the product; changing them means a new product version, like any other term.
 */
export const InstantDecisionPolicy = z.object({
  /** Approve at once when every condition holds; null or absent: never approve instantly. */
  approve: z
    .object({
      /** Largest requested amount that can be approved instantly, in the product's currency. */
      max_amount: Decimal,
      /** Lowest scorecard score (300–850) that can be approved instantly. */
      min_score: z.number().int().min(300).max(850),
    })
    .nullable()
    .default(null),
  /** Decline at once when a credit policy rule with outcome "decline" fired. Scorecard-only declines always go to a person. */
  decline_on_policy: z.boolean().default(false),
});
export type InstantDecisionPolicy = z.infer<typeof InstantDecisionPolicy>;

export const ProductPolicy = z.object({
  dsr_cap_bps: z.number().int().min(0).max(10_000).optional(),
  max_concurrent_loans: z.number().int().min(1).max(10).optional(),
  min_age: z.number().int().min(16).max(100).optional(),
  required_documents: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  rules: z.array(PolicyRuleSchema).max(20).optional(),
  instant_decision: InstantDecisionPolicy.optional(),
});

const DEFAULT_ORDER = ['penalty', 'fee', 'interest', 'principal'] as const;

const ProductFields = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{1,19}$/, 'Use 2–20 capitals, digits, - or _'),
  name: z.string().trim().min(1, 'Enter a name').max(120, 'Keep it under 120 characters'),
  segment: Segment,
  currency: ProductCurrency,
  borrower_types: z.array(BorrowerType).min(1, 'Pick at least one').max(3),
  min_amount: Decimal,
  max_amount: Decimal,
  min_term: z.number({ error: 'Enter a whole number' }).int('Enter a whole number').min(1, 'At least 1').max(520, 'At most 520'),
  max_term: z.number({ error: 'Enter a whole number' }).int('Enter a whole number').min(1, 'At least 1').max(520, 'At most 520'),
  term_unit: TermUnit,
  repayment_frequency: RepaymentFrequency,
  interest_method: InterestMethod,
  /** Quoted rate in basis points per `interest_rate_period` (1000 = 10%). */
  interest_rate_bps: z.number({ error: 'Enter a rate like 10 or 7.5' }).int().min(0).max(100_000, 'At most 1000%'),
  interest_rate_period: RatePeriod,
  grace_periods: z.number({ error: 'Enter a whole number' }).int('Enter a whole number').min(0).max(12, 'At most 12').default(0),
  fees: z.array(FeeRule).max(10).default([]),
  penalty: PenaltyRule.nullable().default(null),
  allocation_order: z.array(AllocationComponent).length(4).default([...DEFAULT_ORDER]),
  scorecard_version: z.string().trim().max(64).nullable().default(null),
  policy: ProductPolicy.default({}),
});

const toMinor = (d: string) => {
  const [whole, frac = ''] = d.split('.');
  return BigInt(whole!) * 100n + BigInt(frac.padEnd(2, '0'));
};

type Fields = z.infer<typeof ProductFields>;

/** Cross-field rules. The migration enforces the same ones as CHECK constraints. */
export function productTermIssues(p: Fields): { path: string[]; message: string }[] {
  const issues: { path: string[]; message: string }[] = [];
  if (toMinor(p.min_amount) <= 0n) issues.push({ path: ['min_amount'], message: 'Must be more than zero' });
  if (toMinor(p.max_amount) < toMinor(p.min_amount)) issues.push({ path: ['max_amount'], message: 'Must be at least the minimum' });
  if (p.max_term < p.min_term) issues.push({ path: ['max_term'], message: 'Must be at least the minimum' });
  if ((p.interest_method === 'none') !== (p.interest_rate_bps === 0)) {
    issues.push({ path: ['interest_rate_bps'], message: 'Use method "none" exactly when the rate is 0' });
  }
  const unitFor = { monthly: 'month', weekly: 'week', fortnightly: 'week' } as const;
  if (p.repayment_frequency !== 'bullet' && p.term_unit !== unitFor[p.repayment_frequency]) {
    issues.push({ path: ['term_unit'], message: `Terms for ${p.repayment_frequency} repayment are counted in ${unitFor[p.repayment_frequency]}s` });
  }
  if (p.repayment_frequency === 'fortnightly' && (p.min_term % 2 !== 0 || p.max_term % 2 !== 0)) {
    issues.push({ path: ['min_term'], message: 'Fortnightly terms are a whole number of fortnights (an even number of weeks)' });
  }
  if (p.repayment_frequency === 'bullet' && p.grace_periods > 0) {
    issues.push({ path: ['grace_periods'], message: 'A bullet loan has no grace periods' });
  }
  if (new Set(p.borrower_types).size !== p.borrower_types.length) issues.push({ path: ['borrower_types'], message: 'Listed twice' });
  if (new Set(p.fees.map((f) => f.code)).size !== p.fees.length) issues.push({ path: ['fees'], message: 'Fee codes must be unique' });
  if (new Set(p.allocation_order).size !== 4) issues.push({ path: ['allocation_order'], message: 'List each component once' });
  return issues;
}

export const ProductCreateRequest = ProductFields.superRefine((p, ctx) => {
  for (const i of productTermIssues(p)) ctx.addIssue({ code: 'custom', path: i.path, message: i.message });
});
export type ProductCreateRequest = z.infer<typeof ProductCreateRequest>;

type PatchFields = Partial<Omit<Fields, 'code'>>;

/**
 * Draft edits: any subset of fields except the code. The merged result is re-validated as a whole.
 * Defaults are stripped first: `.partial()` keeps them, so an edit of `name` alone would otherwise
 * come through with `fees: []` and wipe the stored fees.
 */
export const ProductPatchRequest = z
  .object(
    Object.fromEntries(
      Object.entries(ProductFields.omit({ code: true }).shape).map(([k, s]) => [k, (s instanceof z.ZodDefault ? s.unwrap() : s).optional()]),
    ),
  )
  .strict()
  .refine((p) => Object.keys(p).length > 0, 'Nothing to change') as unknown as z.ZodType<PatchFields>;
export type ProductPatchRequest = PatchFields;

export const SimulateRequest = z.object({
  amount: Decimal,
  /** In the product's term unit; for weekly/fortnightly/monthly this is the number of weeks/weeks/months. */
  term: z.number().int().min(1).max(520),
  disbursement_date: BusinessDate,
});
export type SimulateRequest = z.infer<typeof SimulateRequest>;

export type ProductStatus = 'draft' | 'active' | 'retired';

export interface ProductDto extends Omit<Fields, 'grace_periods' | 'fees' | 'penalty' | 'allocation_order' | 'scorecard_version' | 'policy'> {
  id: string;
  version: number;
  status: ProductStatus;
  revision: number;
  grace_periods: number;
  fees: FeeRule[];
  penalty: PenaltyRule | null;
  allocation_order: z.infer<typeof AllocationComponent>[];
  scorecard_version: string | null;
  policy: z.infer<typeof ProductPolicy>;
  created_at: string;
  activated_at: string | null;
  retired_at: string | null;
}

export interface SimulationInstallmentDto {
  seq: number;
  due_on: string;
  principal: string;
  interest: string;
  fee: string;
  total: string;
  closing_principal: string;
}

export interface SimulationDto {
  product_id: string;
  product_version: number;
  currency: 'USD' | 'ZWG';
  principal: string;
  net_disbursed: string;
  fees: { code: string; timing: z.infer<typeof FeeTiming>; amount: string }[];
  installments: SimulationInstallmentDto[];
  totals: { principal: string; interest: string; fees: string; repayable: string };
  /** Interest + fees: what the loan costs the borrower. */
  total_cost: string;
  /** Effective annual rate (XIRR on net cash received vs. repayments), basis points. */
  apr_bps: number;
  maturity_on: string;
}
