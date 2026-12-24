import { parse } from '@lendgrid/money';
import type { DocumentCheckDto, DocumentReadResult, ReadableKind } from '@lendgrid/schemas';

/**
 * Turning a document reading into checks (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md §3). Pure.
 *
 * What is stored in plain form (application_documents.reading) is only what a reviewer needs and nothing that identifies
 * the borrower: comparison results, the reader's name, ids of other borrowers already holding the ID number read, and the
 * payslip's employer and pay figures. The values read that do identify the borrower (name, ID number, date of birth) are
 * stored encrypted, so a later audit can see what the reader saw. Nothing here decides anything: a mismatch is a prompt
 * for the person checking the document and a fraud flag for a reviewer.
 */
export const READING_VERSION = 'reading-1.0';

/** A payslip may differ a little from the stated take-home pay (overtime, deductions). Beyond this, it is a mismatch. */
export const INCOME_TOLERANCE_BPS = 1_000n;

export type BorrowerMatch = {
  name: DocumentCheckDto['result'];
  nationalId: DocumentCheckDto['result'];
  dateOfBirth: DocumentCheckDto['result'];
  nationalIdOtherBorrowerIds: string[];
};

export type StoredReading = {
  version: string;
  engine: string;
  checks: DocumentCheckDto[];
  payslip: { employer: string | null; net_pay: string | null; gross_pay: string | null; pay_date: string | null; currency: string | null } | null;
  /** Other borrowers already registered with the ID number read (ids only). */
  other_borrower_ids: string[];
  warnings: string[];
};

const COMPANY_WORDS = new Set(['pvt', 'private', 'ltd', 'limited', 'p', 'l', 't', 'a', 'the', 'inc', 'co', 'company', 'and', 'of', 'zimbabwe', 'zim']);
const companyTokens = (s: string) =>
  s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t && !COMPANY_WORDS.has(t));

/** Employers match when the significant words of one name all appear in the other ("Delta Beverages (Pvt) Ltd" ≈ "DELTA BEVERAGES"). */
export function compareEmployer(stated: string | undefined, read: string | null): DocumentCheckDto['result'] {
  if (!stated?.trim()) return 'not_compared';
  if (!read) return 'not_found';
  const a = companyTokens(stated);
  const b = companyTokens(read);
  if (!a.length || !b.length) return 'not_found';
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.every((t) => long.includes(t)) ? 'match' : 'mismatch';
}

/** The stated take-home pay is a mismatch only when it is more than 10% above what the payslip shows. */
export function compareIncome(
  stated: string | undefined, read: { net_pay: string | null; currency: string | null }, currency: string,
): DocumentCheckDto['result'] {
  if (!stated) return 'not_compared';
  if (!read.net_pay) return 'not_found';
  if (read.currency && read.currency !== currency) return 'not_compared';
  const s = parse(stated, currency).amountMinor;
  const n = parse(read.net_pay, currency).amountMinor;
  return s * 10_000n > n * (10_000n + INCOME_TOLERANCE_BPS) ? 'mismatch' : 'match';
}

const MESSAGES: Record<DocumentCheckDto['field'], Record<DocumentCheckDto['result'], string>> = {
  name: {
    match: 'The name matches the borrower.',
    mismatch: 'The name read does not match the borrower.',
    not_found: 'No name could be read.',
    not_compared: 'The borrower has no first and last name to compare.',
  },
  national_id: {
    match: 'The ID number matches the borrower.',
    mismatch: 'The ID number read is different from the borrower’s.',
    not_found: 'No valid ID number could be read.',
    not_compared: 'The borrower has no ID number on record to compare.',
  },
  date_of_birth: {
    match: 'The date of birth matches.',
    mismatch: 'The date of birth read is different from the borrower’s.',
    not_found: 'No date of birth could be read.',
    not_compared: 'The borrower has no date of birth on record.',
  },
  employer: {
    match: 'The employer matches the application.',
    mismatch: 'The employer on the payslip is different from the application.',
    not_found: 'No employer could be read.',
    not_compared: 'The application does not name an employer.',
  },
  income: {
    match: 'The stated take-home pay is in line with the payslip.',
    mismatch: 'The stated take-home pay is more than 10% above the payslip.',
    not_found: 'No net pay could be read.',
    not_compared: 'Not compared: no stated pay, or the payslip is in another currency.',
  },
};

const check = (field: DocumentCheckDto['field'], result: DocumentCheckDto['result']): DocumentCheckDto => ({ field, result, message: MESSAGES[field][result] });

export function buildReading(
  kind: ReadableKind,
  read: DocumentReadResult,
  match: BorrowerMatch,
  form: { employer?: string; net_monthly_income?: string },
  currency: string,
): StoredReading {
  const base = { version: READING_VERSION, engine: read.engine, warnings: read.warnings, other_borrower_ids: match.nationalIdOtherBorrowerIds.slice(0, 20) };
  if (read.status !== 'read') return { ...base, checks: [], payslip: null, other_borrower_ids: [] };
  const checks = [check('name', match.name)];
  if (kind === 'id_front') {
    checks.push(check('national_id', match.nationalId), check('date_of_birth', match.dateOfBirth));
    return { ...base, checks, payslip: null };
  }
  // Payslips often print the ID number; when they don't, there is nothing to compare and no reason to say so.
  if (match.nationalId !== 'not_found') checks.push(check('national_id', match.nationalId));
  checks.push(check('employer', compareEmployer(form.employer, read.fields.employer)), check('income', compareIncome(form.net_monthly_income, read.fields, currency)));
  const f = read.fields;
  return { ...base, checks, payslip: { employer: f.employer, net_pay: f.net_pay, gross_pay: f.gross_pay, pay_date: f.pay_date, currency: f.currency } };
}

/** True when any check found a mismatch. Unknown or older shapes count as no mismatch. */
export function readingHasMismatch(raw: unknown): boolean {
  const r = raw as Partial<StoredReading> | null;
  return Array.isArray(r?.checks) && r.checks.some((c) => c?.result === 'mismatch');
}

/** Number of other borrowers holding the ID number read; 0 for unknown shapes. */
export function readingOtherBorrowers(raw: unknown): string[] {
  const r = raw as Partial<StoredReading> | null;
  return Array.isArray(r?.other_borrower_ids) ? r.other_borrower_ids.filter((x): x is string => typeof x === 'string') : [];
}

/** The identifying values read, kept only encrypted (never logged, never in `reading`). */
export function identifyingFields(read: DocumentReadResult): { full_name: string | null; national_id: string | null; date_of_birth: string | null } {
  return { full_name: read.fields.full_name, national_id: read.fields.national_id, date_of_birth: read.fields.date_of_birth };
}
