import { NationalId } from '@lendgrid/schemas';
import { nameKey } from './pii.js';

/**
 * Comparing what was read off a document with the borrower record (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md §3).
 * Pure; results only, never the values. A mismatch is a prompt for the person checking the document, never a decision.
 */
export type FieldResult = 'match' | 'mismatch' | 'not_found' | 'not_compared';

/** Canonical form of an ID number as read ("63-123456 A 78" → "63123456A78"), or null when it is not a valid ID number. */
export function canonicalNationalId(raw: string | null): string | null {
  if (!raw) return null;
  const r = NationalId.safeParse(raw);
  return r.success ? r.data : null;
}

/**
 * Names match when every surname word appears on the document and the first given name appears in full or as an initial
 * ("MOYO TENDAI R", "T. Moyo"). Extra middle names on the document are fine; a different surname or first name is not.
 */
export function compareNames(record: { firstName: string | null; lastName: string | null }, read: string | null): FieldResult {
  if (!record.firstName || !record.lastName) return 'not_compared';
  if (!read) return 'not_found';
  const tokens = nameKey(read).split(' ').filter(Boolean);
  if (!tokens.length) return 'not_found';
  const surname = nameKey(record.lastName).split(' ').filter(Boolean);
  const first = nameKey(record.firstName).split(' ').filter(Boolean)[0];
  if (!first || !surname.length) return 'not_compared';
  const rest = [...tokens];
  for (const s of surname) {
    const i = rest.indexOf(s);
    if (i < 0) return 'mismatch';
    rest.splice(i, 1);
  }
  return rest.some((t) => t === first || (t.length === 1 && t === first[0])) ? 'match' : 'mismatch';
}

export function compareDates(record: string | null, read: string | null): FieldResult {
  if (!record) return 'not_compared';
  if (!read) return 'not_found';
  return record === read ? 'match' : 'mismatch';
}
