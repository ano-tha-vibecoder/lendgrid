import { describe, expect, it } from 'vitest';
import { canonicalNationalId, compareDates, compareNames } from './document-compare.js';

const tendai = { firstName: 'Tendai', lastName: 'Moyo' };

describe('compareNames', () => {
  it('matches the same person written in different orders, cases and with initials', () => {
    expect(compareNames(tendai, 'MOYO TENDAI')).toBe('match');
    expect(compareNames(tendai, 'Tendai Rudo Moyo')).toBe('match');
    expect(compareNames(tendai, 'T. MOYO')).toBe('match');
    expect(compareNames({ firstName: 'Tendai', lastName: 'van der Merwe' }, 'VAN DER MERWE, T')).toBe('match');
  });

  it('flags a different surname or first name', () => {
    expect(compareNames(tendai, 'TENDAI NCUBE')).toBe('mismatch');
    expect(compareNames(tendai, 'RUDO MOYO')).toBe('mismatch');
    expect(compareNames(tendai, 'R. MOYO')).toBe('mismatch');
    // The surname word is used once: "MOYO" alone cannot also stand for the first name.
    expect(compareNames({ firstName: 'Moyo', lastName: 'Moyo' }, 'MOYO')).toBe('mismatch');
  });

  it('says when there is nothing to compare', () => {
    expect(compareNames(tendai, null)).toBe('not_found');
    expect(compareNames(tendai, '  ')).toBe('not_found');
    expect(compareNames({ firstName: null, lastName: null }, 'TENDAI MOYO')).toBe('not_compared');
  });
});

describe('canonicalNationalId', () => {
  it('normalises printed forms and refuses anything else', () => {
    expect(canonicalNationalId('63-123456 A 78')).toBe('63123456A78');
    expect(canonicalNationalId('63-1234567-a-78')).toBe('631234567A78');
    expect(canonicalNationalId('not an id')).toBeNull();
    expect(canonicalNationalId(null)).toBeNull();
  });
});

describe('compareDates', () => {
  it('compares ISO dates', () => {
    expect(compareDates('1990-04-01', '1990-04-01')).toBe('match');
    expect(compareDates('1990-04-01', '1990-01-04')).toBe('mismatch');
    expect(compareDates('1990-04-01', null)).toBe('not_found');
    expect(compareDates(null, '1990-04-01')).toBe('not_compared');
  });
});
