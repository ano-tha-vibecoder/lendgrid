import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  applyPolicy, DEFAULT_POLICY_RULES, evaluatePolicy, FACT_TYPES, parsePolicyExpression, PolicyExpressionError, type Facts, type FactValue,
} from './policy.js';

const facts = (f: Partial<Record<keyof typeof FACT_TYPES, FactValue>>): Facts => f as Facts;
const fire = (when: string, f: Facts) => evaluatePolicy([{ id: 'T', when, outcome: 'refer', reason: 'OTHER' }], f).results[0]!.fired;

describe('policy expressions', () => {
  it('compares numbers, strings and booleans, with and / or / not / in and parentheses', () => {
    const f = facts({ 'loan.amount': 500, 'bureau.status': 'clean', 'internal.current_arrears': false, 'score.band': 'C' });
    expect(fire('loan.amount > 400', f)).toBe(true);
    expect(fire('loan.amount >= 500 and loan.amount <= 500', f)).toBe(true);
    expect(fire('bureau.status == "clean"', f)).toBe(true);
    expect(fire("bureau.status != 'clean'", f)).toBe(false);
    expect(fire('not internal.current_arrears == true', f)).toBe(true);
    expect(fire('score.band in ["D", "E"] or (loan.amount > 100 and bureau.status == "clean")', f)).toBe(true);
    expect(fire('score.band in ["D", "E"]', f)).toBe(false);
    expect(fire('loan.amount > -1', f)).toBe(true);
  });

  it('a missing fact never satisfies an ordering comparison', () => {
    expect(fire('applicant.age_at_maturity > 70', facts({}))).toBe(false);
    expect(fire('applicant.age_at_maturity < 18', facts({}))).toBe(false);
    expect(fire('applicant.age_at_maturity == null', facts({}))).toBe(true);
  });

  it.each([
    ['unknown fact (typo)', 'loan.amout > 1', /Unknown fact "loan.amout"/],
    ['code injection', 'process.exit()', /Unknown fact/],
    ['prototype access', 'constructor == 1', /Unknown fact/],
    ['dangling operator', 'loan.amount >', /ended early/],
    ['trailing text', 'loan.amount > 1 loan.term_months', /Unexpected text/],
    ['bad character', 'loan.amount > 1; drop', /Unexpected ";"/],
    ['in without a list', 'score.band in "A"', /needs a list/],
    ['unclosed string', 'score.band == "A', /Unclosed string/],
  ])('rejects %s', (_, src, message) => {
    expect(() => parsePolicyExpression(src)).toThrow(PolicyExpressionError);
    expect(() => parsePolicyExpression(src)).toThrow(message);
  });

  it('records the facts each rule read, for the explanation', () => {
    const r = evaluatePolicy([{ id: 'AGE', when: 'applicant.age_at_maturity > 70', outcome: 'decline', reason: 'POLICY_KNOCKOUT' }], facts({ 'applicant.age_at_maturity': 72 }));
    expect(r).toEqual({
      outcome: 'decline',
      results: [{ id: 'AGE', fired: true, outcome: 'decline', reason: 'POLICY_KNOCKOUT', values: { 'applicant.age_at_maturity': 72 } }],
    });
  });

  it('every default rule parses', () => {
    for (const r of DEFAULT_POLICY_RULES) expect(() => parsePolicyExpression(r.when), r.id).not.toThrow();
  });
});

describe('policy properties', () => {
  const factArb = fc.record(
    {
      'loan.amount': fc.integer({ min: 0, max: 10_000 }),
      'applicant.age_at_maturity': fc.integer({ min: 10, max: 90 }),
      'business.tenure_months': fc.integer({ min: 0, max: 600 }),
      'borrower.phone_shared_count': fc.integer({ min: 0, max: 6 }),
      'applications.declined_last_30d': fc.integer({ min: 0, max: 5 }),
      'internal.current_arrears': fc.boolean(),
      'borrower.possible_duplicate': fc.boolean(),
      'bureau.consented': fc.boolean(),
      'bureau.status': fc.constantFrom('nofile', 'clean', 'adverse', 'writtenoff'),
      'kyc.status': fc.constantFrom('pending', 'verified', 'failed', 'manual_review'),
      'product.segment': fc.constantFrom('informal_trader', 'sme', 'agri'),
    },
    { requiredKeys: [] },
  );

  it('is deterministic: the same rules and facts always give the same result', () => {
    fc.assert(
      fc.property(factArb, (f) => {
        expect(evaluatePolicy(DEFAULT_POLICY_RULES, f as Facts)).toEqual(evaluatePolicy(DEFAULT_POLICY_RULES, structuredClone(f) as Facts));
      }),
    );
  });

  it('outcome is decline if any decline rule fires, else refer if any refer fires, else pass', () => {
    fc.assert(
      fc.property(factArb, (f) => {
        const r = evaluatePolicy(DEFAULT_POLICY_RULES, f as Facts);
        const fired = r.results.filter((x) => x.fired);
        const expected = fired.some((x) => x.outcome === 'decline') ? 'decline' : fired.length ? 'refer' : 'pass';
        expect(r.outcome).toBe(expected);
      }),
    );
  });

  it('policy can only make a recommendation stricter, never more lenient', () => {
    const rank = { approve: 0, refer: 1, decline: 2 } as const;
    fc.assert(
      fc.property(fc.constantFrom('approve', 'refer', 'decline'), factArb, (rec, f) => {
        const out = applyPolicy(rec, evaluatePolicy(DEFAULT_POLICY_RULES, f as Facts));
        expect(rank[out]).toBeGreaterThanOrEqual(rank[rec]);
      }),
    );
  });

  it('known cases from docs/06: arrears and write-offs decline, shared phones refer, a clean thin file passes', () => {
    const clean = { 'applicant.age_at_maturity': 35, 'business.tenure_months': 24, 'product.segment': 'informal_trader', 'kyc.status': 'verified', 'bureau.consented': false, 'bureau.status': 'nofile' };
    expect(evaluatePolicy(DEFAULT_POLICY_RULES, facts(clean)).outcome).toBe('pass');
    expect(evaluatePolicy(DEFAULT_POLICY_RULES, facts({ ...clean, 'internal.current_arrears': true })).outcome).toBe('decline');
    // A write-off only counts when the borrower consented to the bureau check.
    expect(evaluatePolicy(DEFAULT_POLICY_RULES, facts({ ...clean, 'bureau.status': 'writtenoff' })).outcome).toBe('pass');
    expect(evaluatePolicy(DEFAULT_POLICY_RULES, facts({ ...clean, 'bureau.status': 'writtenoff', 'bureau.consented': true })).outcome).toBe('decline');
    expect(evaluatePolicy(DEFAULT_POLICY_RULES, facts({ ...clean, 'borrower.phone_shared_count': 3 })).outcome).toBe('refer');
    expect(evaluatePolicy(DEFAULT_POLICY_RULES, facts({ ...clean, 'business.tenure_months': 4 })).outcome).toBe('decline');
    expect(evaluatePolicy(DEFAULT_POLICY_RULES, facts({ ...clean, 'business.tenure_months': 4, 'product.segment': 'agri' })).outcome).toBe('pass');
  });
});

