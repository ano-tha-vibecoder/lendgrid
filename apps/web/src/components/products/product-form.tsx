'use client';

import { useState } from 'react';
import { DECLINE_REASONS, ProductCreateRequest, type DeclineReason, type ProductDto } from '@lendgrid/schemas';
import { FieldError, Grid, ReadOnly, Section, SelectField as Select, TextField as Text } from '@/components/form';
import { Alert, PrimaryButton } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { LABELS } from '@/lib/format';

type Terms = ProductCreateRequest;

interface FeeDraft {
  code: string;
  type: 'percent' | 'fixed';
  value: string;
  timing: 'upfront_deducted' | 'upfront_added' | 'amortised';
}

interface RuleDraft {
  id: string;
  when: string;
  outcome: 'refer' | 'decline';
  reason: DeclineReason;
}

/** Facts a rule may use; the server checks each expression when the product is saved. */
const RULE_FACTS = 'loan.amount, loan.term_months, business.tenure_months, applicant.age_at_maturity, score.value, score.band, bureau.status, kyc.status, internal.history, borrower.phone_shared_count, applications.declined_last_30d';

interface FormState {
  code: string;
  name: string;
  segment: Terms['segment'];
  currency: Terms['currency'];
  borrower_types: Terms['borrower_types'];
  min_amount: string;
  max_amount: string;
  min_term: string;
  max_term: string;
  term_unit: Terms['term_unit'];
  repayment_frequency: Terms['repayment_frequency'];
  interest_method: Terms['interest_method'];
  rate_pct: string;
  interest_rate_period: Terms['interest_rate_period'];
  grace_periods: string;
  fees: FeeDraft[];
  penalty_on: boolean;
  penalty_type: 'percent_of_arrears' | 'fixed';
  penalty_value: string;
  penalty_per: 'day' | 'week' | 'month';
  penalty_grace_days: string;
  penalty_cap_pct: string;
  dsr_cap_pct: string;
  max_concurrent_loans: string;
  rules: RuleDraft[];
  /** Kept as loaded: the form has no checklist editor yet, and saving must not drop it. */
  required_documents: string[] | undefined;
  instant_approve_on: boolean;
  instant_max_amount: string;
  instant_min_score: string;
  instant_decline_on_policy: boolean;
  allocation_order: Terms['allocation_order'];
  scorecard_version: string | null;
}

/** "10.5" → 1050 without floating point. Returns NaN for malformed input so validation flags it. */
export function pctToBps(s: string): number {
  const m = /^(\d{1,4})(?:\.(\d{1,2}))?$/.exec(s.trim());
  if (!m) return Number.NaN;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}
const bpsToPct = (bps: number) => (bps / 100).toFixed(2).replace(/\.?0+$/, '');
const int = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s) : Number.NaN);

function fromProduct(p?: ProductDto): FormState {
  if (!p) {
    return {
      code: '', name: '', segment: 'informal_trader', currency: 'USD', borrower_types: ['individual'], min_amount: '', max_amount: '',
      min_term: '', max_term: '', term_unit: 'week', repayment_frequency: 'weekly', interest_method: 'flat', rate_pct: '',
      interest_rate_period: 'month', grace_periods: '0', fees: [], penalty_on: false, penalty_type: 'percent_of_arrears', penalty_value: '',
      penalty_per: 'month', penalty_grace_days: '3', penalty_cap_pct: '100', dsr_cap_pct: '50', max_concurrent_loans: '1', rules: [],
      required_documents: undefined, instant_approve_on: false, instant_max_amount: '', instant_min_score: '650', instant_decline_on_policy: false,
      allocation_order: ['penalty', 'fee', 'interest', 'principal'], scorecard_version: null,
    };
  }
  const pen = p.penalty;
  return {
    code: p.code, name: p.name, segment: p.segment, currency: p.currency, borrower_types: p.borrower_types, min_amount: p.min_amount,
    max_amount: p.max_amount, min_term: String(p.min_term), max_term: String(p.max_term), term_unit: p.term_unit,
    repayment_frequency: p.repayment_frequency, interest_method: p.interest_method, rate_pct: bpsToPct(p.interest_rate_bps),
    interest_rate_period: p.interest_rate_period, grace_periods: String(p.grace_periods),
    fees: p.fees.map((f) => ({ code: f.code, type: f.type, value: f.type === 'percent' ? bpsToPct(f.value_bps) : f.amount, timing: f.timing })),
    penalty_on: pen !== null, penalty_type: pen?.type ?? 'percent_of_arrears',
    penalty_value: pen ? (pen.type === 'percent_of_arrears' ? bpsToPct(pen.value_bps) : pen.amount) : '', penalty_per: pen?.per ?? 'month',
    penalty_grace_days: String(pen?.grace_days ?? 3), penalty_cap_pct: pen?.cap_bps_of_principal != null ? bpsToPct(pen.cap_bps_of_principal) : '',
    dsr_cap_pct: p.policy.dsr_cap_bps != null ? bpsToPct(p.policy.dsr_cap_bps) : '', max_concurrent_loans: p.policy.max_concurrent_loans != null ? String(p.policy.max_concurrent_loans) : '',
    rules: (p.policy.rules ?? []).map((r) => ({ ...r })),
    required_documents: p.policy.required_documents,
    instant_approve_on: !!p.policy.instant_decision?.approve, instant_max_amount: p.policy.instant_decision?.approve?.max_amount ?? '',
    instant_min_score: String(p.policy.instant_decision?.approve?.min_score ?? 650), instant_decline_on_policy: p.policy.instant_decision?.decline_on_policy ?? false,
    allocation_order: p.allocation_order, scorecard_version: p.scorecard_version,
  };
}

function toTerms(f: FormState): unknown {
  const common = { per: f.penalty_per, grace_days: int(f.penalty_grace_days), cap_bps_of_principal: f.penalty_cap_pct.trim() ? pctToBps(f.penalty_cap_pct) : null };
  return {
    code: f.code, name: f.name, segment: f.segment, currency: f.currency, borrower_types: f.borrower_types, min_amount: f.min_amount,
    max_amount: f.max_amount, min_term: int(f.min_term), max_term: int(f.max_term), term_unit: f.term_unit,
    repayment_frequency: f.repayment_frequency, interest_method: f.interest_method,
    interest_rate_bps: f.interest_method === 'none' ? 0 : pctToBps(f.rate_pct), interest_rate_period: f.interest_rate_period,
    grace_periods: f.repayment_frequency === 'bullet' ? 0 : int(f.grace_periods),
    fees: f.fees.map((x) =>
      x.type === 'percent' ? { code: x.code, type: 'percent', value_bps: pctToBps(x.value), timing: x.timing } : { code: x.code, type: 'fixed', amount: x.value, timing: x.timing },
    ),
    penalty: !f.penalty_on
      ? null
      : f.penalty_type === 'percent_of_arrears'
        ? { type: 'percent_of_arrears', value_bps: pctToBps(f.penalty_value), ...common }
        : { type: 'fixed', amount: f.penalty_value, ...common },
    allocation_order: f.allocation_order,
    scorecard_version: f.scorecard_version,
    policy: {
      ...(f.dsr_cap_pct.trim() ? { dsr_cap_bps: pctToBps(f.dsr_cap_pct) } : {}),
      ...(f.max_concurrent_loans.trim() ? { max_concurrent_loans: int(f.max_concurrent_loans) } : {}),
      ...(f.rules.length ? { rules: f.rules.map((r) => ({ ...r, id: r.id.trim(), when: r.when.trim() })) } : {}),
      ...(f.required_documents ? { required_documents: f.required_documents } : {}),
      ...(f.instant_approve_on || f.instant_decline_on_policy
        ? {
            instant_decision: {
              approve: f.instant_approve_on ? { max_amount: f.instant_max_amount.trim(), min_score: int(f.instant_min_score) } : null,
              decline_on_policy: f.instant_decline_on_policy,
            },
          }
        : {}),
    },
  };
}

/** Maps contract paths (e.g. `interest_rate_bps`, `fees.0.value_bps`) to the form control that shows the error. */
function fieldFor(path: string): string {
  if (path === 'interest_rate_bps') return 'rate_pct';
  if (path.startsWith('fees')) return 'fees';
  if (path.startsWith('penalty')) return 'penalty';
  const rule = /^policy\.rules\.(\d+)/.exec(path);
  if (rule) return `rules.${rule[1]}`;
  if (path.startsWith('policy.instant_decision')) return 'instant_decision';
  if (path.startsWith('policy')) return 'policy';
  return path.split('.')[0]!;
}

interface Props {
  initial?: ProductDto;
  submitLabel: string;
  onSubmit(terms: Terms): Promise<void>;
}

export function ProductForm({ initial, submitLabel, onSubmit }: Props) {
  const [f, setF] = useState<FormState>(() => fromProduct(initial));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editing = initial !== undefined;

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((s) => ({ ...s, [k]: v }));
  const setFrequency = (freq: FormState['repayment_frequency']) =>
    setF((s) => ({ ...s, repayment_frequency: freq, term_unit: freq === 'monthly' ? 'month' : freq === 'bullet' ? s.term_unit : 'week' }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const parsed = ProductCreateRequest.safeParse(toTerms(f));
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const i of parsed.error.issues) next[fieldFor(i.path.join('.'))] ??= i.message;
      setErrors(next);
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      await onSubmit(parsed.data);
    } catch (err) {
      if (err instanceof ApiError) {
        const next: Record<string, string> = {};
        for (const i of err.problem.errors ?? []) next[fieldFor(i.path)] ??= i.message;
        setErrors(next);
        setFormError(err.problem.detail ? `${err.problem.title}. ${err.problem.detail}` : err.problem.title);
      } else setFormError('Something went wrong. Try again.');
    } finally {
      setSaving(false);
    }
  };

  const unit = LABELS.unit[f.term_unit];
  return (
    <form onSubmit={submit} noValidate className="space-y-6">
      {formError ? <Alert tone="danger" title={formError} /> : null}

      <Section title="Product">
        <Grid>
          <Text label="Code" value={f.code} onChange={(v) => set('code', v.toUpperCase())} error={errors.code} disabled={editing} hint={editing ? 'Fixed' : 'e.g. TRADER-WK'} />
          <Text label="Name" value={f.name} onChange={(v) => set('name', v)} error={errors.name} wide />
          <Select label="Segment" value={f.segment} onChange={(v) => set('segment', v)} options={LABELS.segment} />
          <Select label="Currency" value={f.currency} onChange={(v) => set('currency', v)} options={{ USD: 'US dollar (USD)', ZWG: 'Zimbabwe Gold (ZWG)' }} />
        </Grid>
        <fieldset className="mt-4">
          <legend className="mb-1.5 text-sm font-semibold">Borrower types</legend>
          <div className="flex flex-wrap gap-4">
            {(Object.keys(LABELS.borrower) as (keyof typeof LABELS.borrower)[]).map((b) => (
              <label key={b} className="inline-flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="size-4 accent-forest-700"
                  checked={f.borrower_types.includes(b)}
                  onChange={(e) => set('borrower_types', e.target.checked ? [...f.borrower_types, b] : f.borrower_types.filter((x) => x !== b))}
                />
                {LABELS.borrower[b]}
              </label>
            ))}
          </div>
          <FieldError message={errors.borrower_types} />
        </fieldset>
      </Section>

      <Section title="Amount and term">
        <Grid>
          <Text label={`Minimum amount (${f.currency})`} value={f.min_amount} onChange={(v) => set('min_amount', v)} error={errors.min_amount} inputMode="decimal" />
          <Text label={`Maximum amount (${f.currency})`} value={f.max_amount} onChange={(v) => set('max_amount', v)} error={errors.max_amount} inputMode="decimal" />
          <Select label="Repayment" value={f.repayment_frequency} onChange={setFrequency} options={LABELS.frequency} />
          {f.repayment_frequency === 'bullet' ? (
            <Select label="Term counted in" value={f.term_unit} onChange={(v) => set('term_unit', v)} options={LABELS.unit} />
          ) : (
            <ReadOnly label="Term counted in" value={unit} />
          )}
          <Text label={`Minimum term (${unit})`} value={f.min_term} onChange={(v) => set('min_term', v)} error={errors.min_term} inputMode="numeric" />
          <Text label={`Maximum term (${unit})`} value={f.max_term} onChange={(v) => set('max_term', v)} error={errors.max_term} inputMode="numeric" />
        </Grid>
        <FieldError message={errors.term_unit} />
      </Section>

      <Section title="Interest">
        <Grid>
          <Select label="Method" value={f.interest_method} onChange={(v) => set('interest_method', v)} options={LABELS.method} />
          {f.interest_method !== 'none' ? (
            <>
              <Text label="Rate (%)" value={f.rate_pct} onChange={(v) => set('rate_pct', v)} error={errors.rate_pct} inputMode="decimal" />
              <Select label="Per" value={f.interest_rate_period} onChange={(v) => set('interest_rate_period', v)} options={{ month: 'Month', year: 'Year' }} />
            </>
          ) : null}
          {f.repayment_frequency !== 'bullet' ? (
            <Text label="Interest-free grace periods" value={f.grace_periods} onChange={(v) => set('grace_periods', v)} error={errors.grace_periods} inputMode="numeric" />
          ) : null}
        </Grid>
      </Section>

      <Section title="Fees" aside={<button type="button" className="text-sm font-semibold text-forest-700 hover:underline" onClick={() => set('fees', [...f.fees, { code: '', type: 'percent', value: '', timing: 'upfront_deducted' }])}>Add fee</button>}>
        {f.fees.length === 0 ? <p className="text-sm text-muted">No fees.</p> : null}
        <div className="space-y-3">
          {f.fees.map((fee, i) => {
            const update = (patch: Partial<FeeDraft>) => set('fees', f.fees.map((x, j) => (j === i ? { ...x, ...patch } : x)));
            return (
              <div key={i} className="grid gap-3 rounded-xl border border-line p-3 sm:grid-cols-[1fr_1fr_1fr_2fr_auto] sm:items-end">
                <Text label="Code" value={fee.code} onChange={(v) => update({ code: v.toUpperCase() })} />
                <Select label="Type" value={fee.type} onChange={(v) => update({ type: v })} options={{ percent: '% of principal', fixed: `Fixed ${f.currency}` }} />
                <Text label={fee.type === 'percent' ? 'Rate (%)' : 'Amount'} value={fee.value} onChange={(v) => update({ value: v })} inputMode="decimal" />
                <Select label="When" value={fee.timing} onChange={(v) => update({ timing: v })} options={LABELS.timing} />
                <button type="button" onClick={() => set('fees', f.fees.filter((_, j) => j !== i))} className="h-11 rounded-lg px-3 text-sm font-semibold text-danger hover:bg-danger-soft">
                  Remove
                </button>
              </div>
            );
          })}
        </div>
        <FieldError message={errors.fees} />
      </Section>

      <Section title="Late-payment penalty">
        <label className="inline-flex items-center gap-2 text-sm">
          <input type="checkbox" className="size-4 accent-forest-700" checked={f.penalty_on} onChange={(e) => set('penalty_on', e.target.checked)} />
          Charge a penalty on arrears
        </label>
        {f.penalty_on ? (
          <Grid className="mt-4">
            <Select label="Type" value={f.penalty_type} onChange={(v) => set('penalty_type', v)} options={{ percent_of_arrears: '% of amount in arrears', fixed: `Fixed ${f.currency}` }} />
            <Text label={f.penalty_type === 'fixed' ? 'Amount' : 'Rate (%)'} value={f.penalty_value} onChange={(v) => set('penalty_value', v)} inputMode="decimal" />
            <Select label="Per" value={f.penalty_per} onChange={(v) => set('penalty_per', v)} options={{ day: 'Day', week: 'Week', month: 'Month' }} />
            <Text label="Grace days" value={f.penalty_grace_days} onChange={(v) => set('penalty_grace_days', v)} inputMode="numeric" />
            <Text label="Cap (% of principal)" value={f.penalty_cap_pct} onChange={(v) => set('penalty_cap_pct', v)} inputMode="decimal" hint="Blank = no cap" />
          </Grid>
        ) : null}
        <FieldError message={errors.penalty} />
      </Section>

      <Section title="Lending policy">
        <Grid>
          <Text label="Debt-service cap (% of income)" value={f.dsr_cap_pct} onChange={(v) => set('dsr_cap_pct', v)} inputMode="decimal" />
          <Text label="Max loans at once" value={f.max_concurrent_loans} onChange={(v) => set('max_concurrent_loans', v)} inputMode="numeric" />
        </Grid>
        <FieldError message={errors.policy} />
        <p className="mt-3 text-xs text-muted">Payments are applied in this order: {f.allocation_order.join(' → ')}.</p>
      </Section>

      <Section title="Instant decisions">
        <p className="mb-3 text-sm text-muted">
          Applied once when verification is completed, using the scorecard result. Anything outside these settings, any fraud flag and any document
          mismatch goes to a person as usual.
        </p>
        <label className="flex items-center gap-2 text-sm font-semibold">
          <input type="checkbox" checked={f.instant_approve_on} onChange={(e) => set('instant_approve_on', e.target.checked)} /> Approve small, clean applications at once
        </label>
        {f.instant_approve_on ? (
          <Grid>
            <Text label={`Up to (${f.currency})`} value={f.instant_max_amount} onChange={(v) => set('instant_max_amount', v)} error={errors.instant_decision} inputMode="decimal" />
            <Text label="Minimum score (300–850)" value={f.instant_min_score} onChange={(v) => set('instant_min_score', v)} inputMode="numeric" />
          </Grid>
        ) : null}
        <label className="mt-3 flex items-center gap-2 text-sm font-semibold">
          <input type="checkbox" checked={f.instant_decline_on_policy} onChange={(e) => set('instant_decline_on_policy', e.target.checked)} /> Decline at once when a credit policy rule says decline
        </label>
        <p className="mt-1 text-xs text-muted">Never for suspected fraud, and never on the score alone.</p>
      </Section>

      <Section
        title="Policy rules"
        aside={<button type="button" className="text-sm font-semibold text-forest-700 hover:underline" onClick={() => set('rules', [...f.rules, { id: '', when: '', outcome: 'refer', reason: 'POLICY_KNOCKOUT' }])}>Add rule</button>}
      >
        <p className="text-sm text-muted">
          Applied after the platform rules (age, arrears, write-offs, KYC, shared phones). A rule can only make a recommendation stricter. Example: <code className="font-mono text-xs">loan.amount &gt; 500 and business.tenure_months &lt; 12</code>
        </p>
        <div className="mt-3 space-y-3">
          {f.rules.map((rule, i) => {
            const update = (patch: Partial<RuleDraft>) => set('rules', f.rules.map((x, j) => (j === i ? { ...x, ...patch } : x)));
            return (
              <div key={i} className="rounded-xl border border-line p-3">
                <div className="grid gap-3 sm:grid-cols-[1fr_1fr_2fr_auto] sm:items-end">
                  <Text label="Rule id" value={rule.id} onChange={(v) => update({ id: v.toUpperCase().replace(/[^A-Z0-9_]/g, '_') })} placeholder="BIG_LOAN" />
                  <Select label="Outcome" value={rule.outcome} onChange={(v) => update({ outcome: v })} options={{ refer: 'Refer', decline: 'Decline' }} />
                  <Select label="Reason shown" value={rule.reason} onChange={(v) => update({ reason: v })} options={DECLINE_REASONS} />
                  <button type="button" onClick={() => set('rules', f.rules.filter((_, j) => j !== i))} className="h-11 rounded-lg px-3 text-sm font-semibold text-danger hover:bg-danger-soft">
                    Remove
                  </button>
                </div>
                <div className="mt-3">
                  <Text label="When" value={rule.when} onChange={(v) => update({ when: v })} error={errors[`rules.${i}`]} wide placeholder="loan.amount > 500" />
                </div>
              </div>
            );
          })}
        </div>
        <p className="mt-3 text-xs text-muted">Facts: {RULE_FACTS}. Operators: == != &lt; &lt;= &gt; &gt;= in [..] and or not.</p>
      </Section>

      <div className="flex justify-end">
        <PrimaryButton type="submit" loading={saving} className="sm:w-auto">
          {submitLabel}
        </PrimaryButton>
      </div>
    </form>
  );
}
