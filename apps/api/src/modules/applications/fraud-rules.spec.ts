import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { evaluateFraud, FRAUD_THRESHOLDS, sameFlags, type FraudFacts } from './fraud-rules.js';

const clean: FraudFacts = {
  prior_confirmed_fraud: 0, open_applications_other: 0, phone_shared_with: 0, possible_duplicate: false, phone_group_applications_30d: 1,
  nearby_borrowers_30d: 0, document_id_other_borrowers: 0, document_mismatches: 0,
};

const facts = fc.record({
  prior_confirmed_fraud: fc.nat(5), open_applications_other: fc.nat(5), phone_shared_with: fc.nat(5), possible_duplicate: fc.boolean(),
  phone_group_applications_30d: fc.nat(10), nearby_borrowers_30d: fc.option(fc.nat(20), { nil: null }),
  document_id_other_borrowers: fc.nat(3), document_mismatches: fc.nat(3),
});

describe('evaluateFraud', () => {
  it('clears an ordinary application', () => {
    expect(evaluateFraud(clean)).toEqual({ outcome: 'clear', flags: [] });
  });

  it('fires each rule on its own fact', () => {
    const codes = (f: Partial<FraudFacts>) => evaluateFraud({ ...clean, ...f }).flags.map((x) => x.code);
    expect(codes({ prior_confirmed_fraud: 1 })).toEqual(['PRIOR_CONFIRMED_FRAUD']);
    expect(codes({ open_applications_other: 1 })).toEqual(['OPEN_APPLICATION']);
    expect(codes({ phone_shared_with: 2 })).toEqual(['SHARED_PHONE']);
    expect(codes({ possible_duplicate: true })).toEqual(['POSSIBLE_DUPLICATE']);
    expect(codes({ phone_group_applications_30d: FRAUD_THRESHOLDS.phoneGroupApplications30d })).toEqual(['PHONE_VELOCITY']);
    expect(codes({ phone_group_applications_30d: FRAUD_THRESHOLDS.phoneGroupApplications30d - 1 })).toEqual([]);
    expect(codes({ nearby_borrowers_30d: FRAUD_THRESHOLDS.nearbyBorrowers30d })).toEqual(['LOCATION_CLUSTER']);
    expect(codes({ nearby_borrowers_30d: null })).toEqual([]);
    expect(codes({ document_id_other_borrowers: 1 })).toEqual(['DOCUMENT_ID_OTHER_BORROWER']);
    expect(codes({ document_mismatches: 2 })).toEqual(['DOCUMENT_MISMATCH']);
  });

  it('puts high-severity flags first and attaches related ids', () => {
    const r = evaluateFraud({ ...clean, open_applications_other: 1, prior_confirmed_fraud: 1 }, {
      OPEN_APPLICATION: { borrower_ids: [], application_ids: ['a'] },
    });
    expect(r.flags.map((f) => f.code)).toEqual(['PRIOR_CONFIRMED_FRAUD', 'OPEN_APPLICATION']);
    expect(r.flags[1]!.related.application_ids).toEqual(['a']);
    expect(r.flags[0]!.related).toEqual({ borrower_ids: [], application_ids: [] });
  });

  it('is flagged exactly when it has flags, and more suspicious facts never remove a flag', () => {
    fc.assert(
      fc.property(facts, facts, (a, b) => {
        const r = evaluateFraud(a);
        expect(r.outcome === 'flagged').toBe(r.flags.length > 0);
        // Pointwise maximum of two fact sets is at least as suspicious as either.
        const worse: FraudFacts = {
          prior_confirmed_fraud: Math.max(a.prior_confirmed_fraud, b.prior_confirmed_fraud),
          open_applications_other: Math.max(a.open_applications_other, b.open_applications_other),
          phone_shared_with: Math.max(a.phone_shared_with, b.phone_shared_with),
          possible_duplicate: a.possible_duplicate || b.possible_duplicate,
          phone_group_applications_30d: Math.max(a.phone_group_applications_30d, b.phone_group_applications_30d),
          nearby_borrowers_30d: a.nearby_borrowers_30d === null ? b.nearby_borrowers_30d : Math.max(a.nearby_borrowers_30d, b.nearby_borrowers_30d ?? 0),
          document_id_other_borrowers: Math.max(a.document_id_other_borrowers, b.document_id_other_borrowers),
          document_mismatches: Math.max(a.document_mismatches, b.document_mismatches),
        };
        const worseCodes = new Set(evaluateFraud(worse).flags.map((f) => f.code));
        for (const f of r.flags) expect(worseCodes.has(f.code)).toBe(true);
      }),
    );
  });

  it('never puts numbers that could be PII into messages beyond counts', () => {
    fc.assert(fc.property(facts, (f) => {
      for (const flag of evaluateFraud(f).flags) expect(flag.message).not.toMatch(/\+?\d{9,}/);
    }));
  });
});

describe('sameFlags', () => {
  it('compares fired rules, not counts or order', () => {
    expect(sameFlags([{ code: 'A' }, { code: 'B' }], [{ code: 'B' }, { code: 'A' }])).toBe(true);
    expect(sameFlags([{ code: 'A' }], [{ code: 'A' }, { code: 'B' }])).toBe(false);
    expect(sameFlags([], [])).toBe(true);
  });
});
