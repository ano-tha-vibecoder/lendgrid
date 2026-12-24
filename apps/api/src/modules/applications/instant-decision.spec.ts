import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { InstantDecisionPolicy } from '@lendgrid/schemas';
import { instantDecision, type InstantDecisionFacts } from './instant-decision.js';

const policy: InstantDecisionPolicy = { approve: { max_amount: '300.00', min_score: 650 }, decline_on_policy: false };
const clean: InstantDecisionFacts = {
  currency: 'USD',
  requestedMinor: 20_000n,
  maxAmountMinor: 30_000n,
  run: { score: 700, recommendation: 'approve', limitMinor: 20_000n, inputErrors: 0, policyDeclines: [] },
  fraud: 'clear',
  documentMismatches: 0,
  decider: { canDecide: true, withinApprovalLimit: true },
};
const run = (r: Partial<InstantDecisionFacts['run']>) => ({ ...clean, run: { ...clean.run, ...r } });

describe('instantDecision', () => {
  it('approves a small, clean application that meets the product rule', () => {
    expect(instantDecision(policy, clean).outcome).toBe('approve');
  });

  it('leaves everything to a person when the product has no rule', () => {
    expect(instantDecision(undefined, clean).outcome).toBe('manual');
    expect(instantDecision({ approve: null, decline_on_policy: false }, clean).outcome).toBe('manual');
  });

  it('refers on each failed condition, with a plain reason', () => {
    const manual = (f: InstantDecisionFacts) => {
      const r = instantDecision(policy, f);
      expect(r.outcome).toBe('manual');
      expect(r.reasons.length).toBeGreaterThan(0);
    };
    manual({ ...clean, currency: 'ZWG' });
    manual(run({ recommendation: 'refer' }));
    manual(run({ score: 649 }));
    manual({ ...clean, requestedMinor: 30_001n, run: { ...clean.run, limitMinor: 30_001n } });
    manual(run({ limitMinor: 19_990n }));
    manual(run({ inputErrors: 1 }));
    manual({ ...clean, fraud: 'pending_review' });
    manual({ ...clean, fraud: 'cleared' });
    manual({ ...clean, documentMismatches: 1 });
    manual({ ...clean, decider: { canDecide: false, withinApprovalLimit: true } });
    manual({ ...clean, decider: { canDecide: true, withinApprovalLimit: false } });
  });

  it('accepts the boundary values', () => {
    expect(instantDecision(policy, run({ score: 650 })).outcome).toBe('approve');
    expect(instantDecision(policy, { ...clean, requestedMinor: 30_000n, run: { ...clean.run, limitMinor: 30_000n } }).outcome).toBe('approve');
  });

  it('declines on a policy decline only when the lender switched it on', () => {
    const declined = run({ recommendation: 'decline', limitMinor: 0n, policyDeclines: [{ id: 'AGE_AT_MATURITY', reason: 'POLICY_KNOCKOUT' }] });
    expect(instantDecision(policy, declined).outcome).toBe('manual');
    const on = instantDecision({ ...policy, decline_on_policy: true }, declined);
    expect(on).toMatchObject({ outcome: 'decline', declineReasons: ['POLICY_KNOCKOUT'] });
  });

  it('never declines instantly on a scorecard-only decline or anything fraud-related', () => {
    const on = { ...policy, decline_on_policy: true };
    expect(instantDecision(on, run({ recommendation: 'decline', limitMinor: 0n })).outcome).toBe('manual');
    const fraud = run({ recommendation: 'decline', limitMinor: 0n, policyDeclines: [{ id: 'CUSTOM', reason: 'SUSPECTED_FRAUD' }] });
    expect(instantDecision(on, fraud).outcome).toBe('manual');
    const mixed = run({ recommendation: 'decline', limitMinor: 0n, policyDeclines: [{ id: 'A', reason: 'POLICY_KNOCKOUT' }, { id: 'B', reason: 'SUSPECTED_FRAUD' }] });
    expect(instantDecision(on, mixed).outcome).toBe('manual');
  });

  it('never approves unless every condition holds', () => {
    const facts = fc.record({
      currency: fc.constantFrom('USD', 'ZWG'),
      requestedMinor: fc.bigInt({ min: 1n, max: 100_000n }),
      maxAmountMinor: fc.option(fc.bigInt({ min: 1n, max: 100_000n }), { nil: null }),
      run: fc.record({
        score: fc.integer({ min: 300, max: 850 }),
        recommendation: fc.constantFrom('approve' as const, 'refer' as const, 'decline' as const),
        limitMinor: fc.bigInt({ min: 0n, max: 100_000n }),
        inputErrors: fc.nat(2),
        policyDeclines: fc.constant([]),
      }),
      fraud: fc.constantFrom('clear' as const, 'pending_review' as const, 'cleared' as const, 'confirmed' as const, 'not_checked' as const),
      documentMismatches: fc.nat(2),
      decider: fc.record({ canDecide: fc.boolean(), withinApprovalLimit: fc.boolean() }),
    });
    fc.assert(
      fc.property(facts, (f) => {
        if (instantDecision(policy, f).outcome !== 'approve') return;
        expect(f.currency).toBe('USD');
        expect(f.run.recommendation).toBe('approve');
        expect(f.run.score).toBeGreaterThanOrEqual(650);
        expect(f.maxAmountMinor).not.toBeNull();
        expect(f.requestedMinor <= f.maxAmountMinor!).toBe(true);
        expect(f.run.limitMinor).toBe(f.requestedMinor);
        expect(f.run.inputErrors).toBe(0);
        expect(f.fraud).toBe('clear');
        expect(f.documentMismatches).toBe(0);
        expect(f.decider).toEqual({ canDecide: true, withinApprovalLimit: true });
      }),
    );
  });
});
