/**
 * Phase 1 fraud checks (docs/09-FRAUD-CHECKS.md): fixed rules, no machine learning. There is no history of confirmed
 * fraud to learn from yet, so a model would only guess; these rules flag applications for a person to review.
 *
 * Pure: facts in, flags out. Facts are counts and ids computed inside this tenant only (never across lenders) and
 * never contain PII, so they can be stored with each check and shown to reviewers.
 *
 * Bump FRAUD_RULES_VERSION whenever a rule or threshold changes; the version is stored with every check.
 */

export const FRAUD_RULES_VERSION = 'fraud-1.1';

/** Thresholds are starting guesses, not calibrated numbers. Tune them with design partners once reviews pile up. */
export const FRAUD_THRESHOLDS = {
  /** Applications in 30 days across every borrower using this borrower's phone number (this one included). */
  phoneGroupApplications30d: 3,
  /** Other borrowers captured within about 30 m of this borrower in 30 days (ghost borrowers created in one place). */
  nearbyBorrowers30d: 5,
} as const;

/** Roughly 30 m of latitude; longitude degrees are shorter away from the equator, so the box is a little narrower there. */
export const NEARBY_DEGREES = 0.0003;

export type FraudFacts = {
  /** Applications from this borrower, or from a borrower sharing their phone, that a reviewer confirmed as fraud. */
  prior_confirmed_fraud: number;
  /** This borrower's other applications that are submitted and not yet decided or withdrawn. */
  open_applications_other: number;
  /** Other borrowers in this tenant with the same phone number (blind index match). */
  phone_shared_with: number;
  /** Set at borrower creation when a phone or name + date of birth match was found. */
  possible_duplicate: boolean;
  /** Applications created in the last 30 days by this borrower and everyone sharing their phone. */
  phone_group_applications_30d: number;
  /** Other borrowers captured near this borrower's GPS point in the last 30 days; null when no location was captured. */
  nearby_borrowers_30d: number | null;
  /**
   * fraud-1.1: other borrowers already registered with the ID number read from this application's ID document (blind
   * index match). 0 when no document was read.
   */
  document_id_other_borrowers: number;
  /** fraud-1.1: checklist documents whose reading did not match the application (name, ID number or date of birth). */
  document_mismatches: number;
};

/** Non-PII ids a reviewer can follow (the borrower and application pages apply their own permissions and masking). */
export type FraudRelated = { borrower_ids: string[]; application_ids: string[] };

export const FRAUD_CODES = [
  'PRIOR_CONFIRMED_FRAUD', 'OPEN_APPLICATION', 'SHARED_PHONE', 'POSSIBLE_DUPLICATE', 'PHONE_VELOCITY', 'LOCATION_CLUSTER',
  'DOCUMENT_ID_OTHER_BORROWER', 'DOCUMENT_MISMATCH',
] as const;
export type FraudCode = (typeof FRAUD_CODES)[number];

export type FraudFlag = { code: FraudCode; severity: 'high' | 'medium'; message: string; related: FraudRelated };
export type FraudResult = { outcome: 'clear' | 'flagged'; flags: FraudFlag[] };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const none: FraudRelated = { borrower_ids: [], application_ids: [] };

/**
 * Every fired rule needs a reviewer's decision before verification can complete; severity only orders the list.
 * `related` carries the ids gathered with the facts, keyed by rule.
 */
export function evaluateFraud(f: FraudFacts, related: Partial<Record<FraudCode, FraudRelated>> = {}): FraudResult {
  const flags: FraudFlag[] = [];
  const add = (code: FraudCode, severity: FraudFlag['severity'], message: string) => flags.push({ code, severity, message, related: related[code] ?? none });

  if (f.prior_confirmed_fraud > 0) {
    add('PRIOR_CONFIRMED_FRAUD', 'high', `${plural(f.prior_confirmed_fraud, 'earlier application')} from this borrower or their phone number was confirmed as fraud.`);
  }
  if (f.open_applications_other > 0) {
    add('OPEN_APPLICATION', 'medium', `This borrower already has ${plural(f.open_applications_other, 'other application')} in progress.`);
  }
  if (f.phone_shared_with > 0) {
    add('SHARED_PHONE', 'medium', `The phone number is also recorded for ${plural(f.phone_shared_with, 'other borrower')}.`);
  }
  if (f.possible_duplicate) {
    add('POSSIBLE_DUPLICATE', 'medium', 'When this borrower was captured, their phone or name and date of birth matched an existing borrower.');
  }
  if (f.phone_group_applications_30d >= FRAUD_THRESHOLDS.phoneGroupApplications30d) {
    add('PHONE_VELOCITY', 'medium', `${plural(f.phone_group_applications_30d, 'application')} in 30 days from borrowers using this phone number.`);
  }
  if (f.nearby_borrowers_30d !== null && f.nearby_borrowers_30d >= FRAUD_THRESHOLDS.nearbyBorrowers30d) {
    add('LOCATION_CLUSTER', 'medium', `${plural(f.nearby_borrowers_30d, 'other borrower')} captured within about 30 m in 30 days. Normal at a market; check that each person is real.`);
  }

  if (f.document_id_other_borrowers > 0) {
    add('DOCUMENT_ID_OTHER_BORROWER', 'high', `The ID number on the uploaded ID is already registered to ${plural(f.document_id_other_borrowers, 'other borrower')}.`);
  }
  if (f.document_mismatches > 0) {
    add('DOCUMENT_MISMATCH', 'medium', `${plural(f.document_mismatches, 'document')} did not match the application when read. Compare them with the borrower in person.`);
  }

  flags.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'high' ? -1 : 1));
  return { outcome: flags.length ? 'flagged' : 'clear', flags };
}

/** Two checks raise the same concerns when they fired the same rules; counts may differ without needing a new review. */
export function sameFlags(a: readonly { code: string }[], b: readonly { code: string }[]): boolean {
  const key = (x: readonly { code: string }[]) => [...new Set(x.map((f) => f.code))].sort().join(',');
  return key(a) === key(b);
}
