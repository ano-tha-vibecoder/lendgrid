/** Normalisation and masking for borrower identifiers. Pure functions; unit-tested in pii.spec.ts. */

/**
 * Key for the "near-identical name + DOB" duplicate check: accents stripped, lower-cased, punctuation removed,
 * tokens sorted, so "Moyo, Tendai" and "tendai  MOYO" match.
 */
export function nameKey(...parts: (string | null | undefined)[]): string {
  return parts
    .filter((p): p is string => !!p)
    .join(' ')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(' ');
}

/** "+263771234567" → "+263 77 *** **67". */
export function maskPhone(e164: string | null): string | null {
  if (!e164) return null;
  const m = /^\+263(\d{2})\d{5}(\d{2})$/.exec(e164);
  return m ? `+263 ${m[1]} *** **${m[2]}` : `${e164.slice(0, 4)} *** ${e164.slice(-2)}`;
}

/** "631234567A78" → "63-*******-A78". */
export function maskNationalId(id: string | null): string | null {
  if (!id) return null;
  return `${id.slice(0, 2)}-${'*'.repeat(Math.max(0, id.length - 5))}-${id.slice(-3)}`;
}

/** Canonical "631234567A78" → printed form "63-1234567 A 78". */
export function formatNationalId(id: string): string {
  const m = /^(\d{2})(\d{6,7})([A-Z])(\d{2})$/.exec(id);
  return m ? `${m[1]}-${m[2]} ${m[3]} ${m[4]}` : id;
}
