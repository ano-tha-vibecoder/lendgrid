import { describe, expect, it } from 'vitest';
import { NationalId, ZimMobile } from '@lendgrid/schemas';
import { formatNationalId, maskNationalId, maskPhone, nameKey } from './pii.js';

describe('identifier normalisation', () => {
  it.each(['0771 234 567', '+263 77 123 4567', '263771234567', '(077) 123-4567'])('normalises %s to E.164', (input) => {
    expect(ZimMobile.parse(input)).toBe('+263771234567');
  });

  it('rejects landlines and foreign numbers', () => {
    expect(ZimMobile.safeParse('0242 123456').success).toBe(false);
    expect(ZimMobile.safeParse('+27 82 123 4567').success).toBe(false);
  });

  it.each(['63-123456 A 78', '63-1234567-a-78', '63123456A78'])('canonicalises the ID %s', (input) => {
    expect(NationalId.parse(input)).toMatch(/^63\d{6,7}A78$/);
  });

  it('rejects malformed IDs', () => {
    expect(NationalId.safeParse('63-12 A 78').success).toBe(false);
  });

  it('builds the same name key regardless of order, case, accents and punctuation', () => {
    expect(nameKey('Tendai', 'Moyo')).toBe('moyo tendai');
    expect(nameKey('  MOYO,', 'tendái ')).toBe('moyo tendai');
  });
});

describe('masking', () => {
  it('masks phones and IDs but keeps enough to recognise them', () => {
    expect(maskPhone('+263771234567')).toBe('+263 77 *** **67');
    expect(maskNationalId('631234567A78')).toBe('63-*******-A78');
    expect(formatNationalId('631234567A78')).toBe('63-1234567 A 78');
    expect(maskPhone(null)).toBeNull();
  });
});
