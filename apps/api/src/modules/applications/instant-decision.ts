import type { DeclineReason, FraudStatus, InstantDecisionPolicy } from '@lendgrid/schemas';

/**
 * Instant decisions (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md §1). A fixed rule, applied once when verification
 * completes: small, clean applications are approved at once, clear policy failures can be declined at once (only if the
 * lender switched that on), and everything else goes to a person as before. It reads the scorecard run and the product's
 * settings; it is rules, not a model, and it never decides on fraud or document results.
 *
 * Pure: the caller gathers the facts. Bump INSTANT_DECISION_VERSION whenever a condition changes.
 */
export const INSTANT_DECISION_VERSION = 'instant-1.0';

export interface InstantDecisionFacts {
  currency: string;
  requestedMinor: bigint;
  /** The product's instant approve ceiling in minor units (parsed from the policy by the caller); null when not set. */
  maxAmountMinor: bigint | null;
  run: {
    score: number;
    /** Final recommendation (scorecard made stricter by policy). */
    recommendation: 'approve' | 'refer' | 'decline';
    limitMinor: bigint;
    inputErrors: number;
    /** Fired policy rules with outcome "decline", with their reason codes. */
    policyDeclines: readonly { id: string; reason: string }[];
  };
  fraud: FraudStatus;
  /** Checklist documents whose reading found something that does not match the application. */
  documentMismatches: number;
  decider: { canDecide: boolean; withinApprovalLimit: boolean };
}

export type InstantOutcome =
  | { outcome: 'approve'; reasons: string[] }
  | { outcome: 'decline'; reasons: string[]; declineReasons: DeclineReason[] }
  | { outcome: 'manual'; reasons: string[] };

/** Never decline instantly for these: a person decides anything that looks like fraud. */
const NEVER_INSTANT_DECLINE = new Set(['SUSPECTED_FRAUD']);

export function instantDecision(policy: InstantDecisionPolicy | undefined, f: InstantDecisionFacts): InstantOutcome {
  if (!policy || (!policy.approve && !policy.decline_on_policy)) return { outcome: 'manual', reasons: ['This product has no instant-decision rule.'] };

  const declines = f.run.policyDeclines.filter((d) => !NEVER_INSTANT_DECLINE.has(d.reason));
  if (policy.decline_on_policy && f.run.recommendation === 'decline' && declines.length && declines.length === f.run.policyDeclines.length) {
    if (!f.decider.canDecide) return { outcome: 'manual', reasons: ['A credit policy rule says decline, but you cannot record decisions, so a decider must confirm it.'] };
    const codes = [...new Set(declines.map((d) => d.reason as DeclineReason))].slice(0, 5);
    return { outcome: 'decline', reasons: [`Declined by credit policy: ${declines.map((d) => d.id).join(', ')}.`], declineReasons: codes };
  }

  const approve = policy.approve;
  if (!approve) return { outcome: 'manual', reasons: ['Instant approval is off for this product.'] };
  const why: string[] = [];
  if (f.currency !== 'USD') why.push('Only USD applications can be approved instantly.');
  if (f.run.recommendation !== 'approve') why.push(`The scorecard recommends ${f.run.recommendation}, not approve.`);
  if (f.run.score < approve.min_score) why.push(`Score ${f.run.score} is below the instant-approval minimum of ${approve.min_score}.`);
  if (f.maxAmountMinor === null || f.requestedMinor > f.maxAmountMinor) why.push(`The amount is above the instant-approval limit of ${approve.max_amount}.`);
  if (f.run.limitMinor !== f.requestedMinor) why.push('The scorecard limit is lower than the amount requested.');
  if (f.run.inputErrors > 0) why.push('Some answers failed the plausibility checks.');
  if (f.fraud !== 'clear') why.push('Fraud checks raised flags, so a person decides.');
  if (f.documentMismatches > 0) why.push('A document reading did not match the application, so a person decides.');
  if (!f.decider.canDecide) why.push('You cannot record decisions.');
  else if (!f.decider.withinApprovalLimit) why.push('The amount is above your approval limit.');
  if (why.length) return { outcome: 'manual', reasons: why };
  return { outcome: 'approve', reasons: [`Score ${f.run.score} and amount within this product's instant-approval rule; no fraud flags or document mismatches.`] };
}
