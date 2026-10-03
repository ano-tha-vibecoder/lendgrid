import { describe, expect, it } from 'vitest';
import { ProductCreateRequest, ProductPatchRequest, SimulateRequest } from './products.js';

const valid = {
  code: 'trader-wk',
  name: 'Market trader weekly',
  segment: 'informal_trader',
  currency: 'USD',
  borrower_types: ['individual'],
  min_amount: '50',
  max_amount: '1000.00',
  min_term: 4,
  max_term: 26,
  term_unit: 'week',
  repayment_frequency: 'weekly',
  interest_method: 'flat',
  interest_rate_bps: 1000,
  interest_rate_period: 'month',
};

const paths = (r: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) =>
  (r.error?.issues ?? []).map((i) => i.path.join('.')).sort();

describe('ProductCreateRequest', () => {
  it('normalises the code and fills defaults', () => {
    const p = ProductCreateRequest.parse(valid);
    expect(p).toMatchObject({ code: 'TRADER-WK', grace_periods: 0, fees: [], penalty: null, allocation_order: ['penalty', 'fee', 'interest', 'principal'] });
  });

  it.each([
    ['amounts as numbers (never floats for money)', { min_amount: 50 }, ['min_amount']],
    ['three decimal places', { min_amount: '50.001' }, ['min_amount']],
    ['max below min', { max_amount: '10' }, ['max_amount']],
    ['term unit that does not match the frequency', { term_unit: 'month' }, ['term_unit']],
    ['odd fortnightly terms', { repayment_frequency: 'fortnightly', min_term: 3 }, ['min_term']],
    ['method none with a rate', { interest_method: 'none' }, ['interest_rate_bps']],
    ['a rate with method none missing', { interest_rate_bps: 0 }, ['interest_rate_bps']],
    ['grace on a bullet loan', { repayment_frequency: 'bullet', term_unit: 'month', grace_periods: 1 }, ['grace_periods']],
    ['duplicate fee codes', { fees: [{ code: 'ARR', type: 'percent', value_bps: 100, timing: 'amortised' }, { code: 'arr', type: 'fixed', amount: '5', timing: 'upfront_added' }] }, ['fees']],
    ['an incomplete allocation order', { allocation_order: ['fee', 'fee', 'interest', 'principal'] }, ['allocation_order']],
    ['a currency other than USD or ZWG', { currency: 'ZWL' }, ['currency']],
  ])('rejects %s', (_, override, expected) => {
    expect(paths(ProductCreateRequest.safeParse({ ...valid, ...override }))).toEqual(expected);
  });
});

describe('ProductPatchRequest', () => {
  it('does not inject defaults for fields that were not sent', () => {
    expect(ProductPatchRequest.parse({ name: 'Renamed' })).toEqual({ name: 'Renamed' });
  });

  it('refuses the code, unknown fields and empty patches', () => {
    expect(ProductPatchRequest.safeParse({ code: 'X' }).success).toBe(false);
    expect(ProductPatchRequest.safeParse({ colour: 'red' }).success).toBe(false);
    expect(ProductPatchRequest.safeParse({}).success).toBe(false);
  });
});

describe('SimulateRequest', () => {
  it('takes a string amount and an ISO business date', () => {
    expect(SimulateRequest.safeParse({ amount: '500', term: 4, disbursement_date: '2026-10-05' }).success).toBe(true);
    expect(SimulateRequest.safeParse({ amount: '500', term: 4, disbursement_date: '05/10/2026' }).success).toBe(false);
  });
});
