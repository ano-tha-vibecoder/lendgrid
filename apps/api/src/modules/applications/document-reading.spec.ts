import { describe, expect, it } from 'vitest';
import type { DocumentReadResult } from '@lendgrid/schemas';
import { buildReading, compareEmployer, compareIncome, readingHasMismatch, readingOtherBorrowers, type BorrowerMatch } from './document-reading.js';

const fields: DocumentReadResult['fields'] = {
  full_name: 'TENDAI MOYO', national_id: '63-123456 A 78', date_of_birth: '1990-04-01', employer: 'Delta Beverages (Pvt) Ltd',
  net_pay: '450.00', gross_pay: '600.00', pay_date: '2026-11-25', currency: 'USD',
};
const read = (f: Partial<DocumentReadResult['fields']> = {}, status: DocumentReadResult['status'] = 'read'): DocumentReadResult => ({
  status, engine: 'test', fields: { ...fields, ...f }, warnings: [],
});
const matched: BorrowerMatch = { name: 'match', nationalId: 'match', dateOfBirth: 'match', nationalIdOtherBorrowerIds: [] };

describe('compareEmployer', () => {
  it('ignores company suffixes, case and punctuation', () => {
    expect(compareEmployer('Delta Beverages', 'DELTA BEVERAGES (PVT) LTD')).toBe('match');
    expect(compareEmployer('Delta Beverages Pvt Ltd', 'Delta Beverages')).toBe('match');
    expect(compareEmployer('Delta Beverages', 'Econet Wireless')).toBe('mismatch');
    expect(compareEmployer(undefined, 'Delta')).toBe('not_compared');
    expect(compareEmployer('Delta', null)).toBe('not_found');
  });
});

describe('compareIncome', () => {
  it('flags stated pay more than 10% above the payslip, never lower stated pay', () => {
    expect(compareIncome('495.00', { net_pay: '450.00', currency: 'USD' }, 'USD')).toBe('match');
    expect(compareIncome('495.01', { net_pay: '450.00', currency: 'USD' }, 'USD')).toBe('mismatch');
    expect(compareIncome('100.00', { net_pay: '450.00', currency: 'USD' }, 'USD')).toBe('match');
    expect(compareIncome('450.00', { net_pay: '450.00', currency: 'ZWG' }, 'USD')).toBe('not_compared');
    expect(compareIncome(undefined, { net_pay: '450.00', currency: 'USD' }, 'USD')).toBe('not_compared');
    expect(compareIncome('450.00', { net_pay: null, currency: null }, 'USD')).toBe('not_found');
  });
});

describe('buildReading', () => {
  it('checks name, ID number and date of birth on an ID and keeps no identifying values in plain form', () => {
    const r = buildReading('id_front', read(), matched, {}, 'USD');
    expect(r.checks.map((c) => [c.field, c.result])).toEqual([['name', 'match'], ['national_id', 'match'], ['date_of_birth', 'match']]);
    expect(r.payslip).toBeNull();
    const plain = JSON.stringify(r);
    expect(plain).not.toContain('TENDAI');
    expect(plain).not.toContain('123456');
    expect(plain).not.toContain('1990-04-01');
  });

  it('checks a payslip against the stated employer and pay, and shows the pay figures', () => {
    const r = buildReading('payslip', read({ national_id: null }), { ...matched, nationalId: 'not_found' }, { employer: 'Econet', net_monthly_income: '450.00' }, 'USD');
    expect(r.checks.map((c) => [c.field, c.result])).toEqual([['name', 'match'], ['employer', 'mismatch'], ['income', 'match']]);
    expect(r.payslip).toMatchObject({ employer: 'Delta Beverages (Pvt) Ltd', net_pay: '450.00' });
    expect(readingHasMismatch(r)).toBe(true);
  });

  it('keeps other borrowers holding the same ID number, as ids', () => {
    const r = buildReading('id_front', read(), { ...matched, nationalId: 'mismatch', nationalIdOtherBorrowerIds: ['b1'] }, {}, 'USD');
    expect(readingOtherBorrowers(r)).toEqual(['b1']);
    expect(readingHasMismatch(r)).toBe(true);
  });

  it('records an unreadable document without checks', () => {
    const r = buildReading('id_front', read({}, 'unreadable'), matched, {}, 'USD');
    expect(r.checks).toEqual([]);
    expect(readingHasMismatch(r)).toBe(false);
  });

  it('treats unknown stored shapes as no mismatch', () => {
    expect(readingHasMismatch(null)).toBe(false);
    expect(readingHasMismatch({ checks: 'x' })).toBe(false);
    expect(readingOtherBorrowers({})).toEqual([]);
  });
});
