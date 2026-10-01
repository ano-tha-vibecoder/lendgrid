// Ported from LendGrid-demo/src/lib. Keep the two in step: same rules, same results.
/**
 * "What would change the decision": try one realistic change at a time and keep those that improve the outcome.
 * Each suggestion is re-scored with the same scorecard version, so it is exact, not an estimate.
 */
import { assess, type Applicant, type AssessOptions, type Assessment, type Recommendation } from './scoring.js';
import { categorise, type Txn } from './statement.js';

export interface WhatIf {
  key: string;
  /** The change, in words an officer can say to the borrower. */
  change: string;
  rec: Recommendation;
  limit: number;
  score: number;
}

const RANK: Record<Recommendation, number> = { decline: 0, refer: 1, approve: 2 };

/** True when b is a better outcome for the applicant than a. */
function better(a: Pick<Assessment, 'rec' | 'limit'>, b: Pick<Assessment, 'rec' | 'limit'>): boolean {
  return RANK[b.rec] > RANK[a.rec] || (b.rec === a.rec && b.limit >= a.limit + 10);
}

export function whatIf(a: Assessment, rows: Txn[] | null, opts: AssessOptions = {}): WhatIf[] {
  const base = a.v;
  const out: WhatIf[] = [];
  const o = { ...opts, card: a.card };
  const tryIt = (key: string, change: string, v: Applicant, r: Txn[] | null = rows, oo: AssessOptions = o) => {
    const b = assess(v, r, oo);
    if (better(a, b)) out.push({ key, change, rec: b.rec, limit: b.limit, score: b.score });
    return b;
  };
  const fullyMet = a.rec === 'approve' && a.limit >= base.amount;
  if (fullyMet) return [];

  // 1. A smaller loan that is approved in full
  if (a.rec !== 'approve' || a.limit < base.amount) {
    let lo = a.card.policy.minLoan, hi = base.amount - 10, best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 20) * 10;
      const b = assess({ ...base, amount: mid }, rows, o);
      if (b.rec === 'approve' && b.limit >= mid) {
        best = mid;
        lo = mid + 10;
      } else hi = mid - 10;
    }
    if (best > 0 && (a.rec !== 'approve' || best > a.limit)) {
      const b = assess({ ...base, amount: best }, rows, o);
      out.push({ key: 'amount', change: `Ask for US$${best} instead of US$${base.amount}`, rec: b.rec, limit: b.limit, score: b.score });
    }
  }

  // 2. A longer term for the amount asked (monthly products only)
  if (base.product === 'trader') {
    for (let t = Math.round(base.term) + 1; t <= 24; t++) {
      const b = assess({ ...base, term: t }, rows, o);
      if (b.rec === 'approve' && b.limit >= base.amount) {
        out.push({ key: 'term', change: `Repay over ${t} months instead of ${Math.round(base.term)}`, rec: b.rec, limit: b.limit, score: b.score });
        break;
      }
    }
  }

  // 3. Backing
  if (base.support === 'none') tryIt('guarantor', 'Bring a verified guarantor', { ...base, support: 'guarantor' });
  if (base.support !== 'group') tryIt('group', 'Join a group loan with joint liability', { ...base, support: 'group' });
  if (base.mukando === 'no') tryIt('mukando', 'Join a savings group (mukando)', { ...base, mukando: 'yes' });

  // 4. Existing debts
  const debts = base.oblig + base.informal;
  if (debts > 0) tryIt('debts', `Clear the other US$${debts}/month of repayments first`, { ...base, oblig: 0, informal: 0 });

  // 5. Behaviour visible on the statement
  if (rows && a.F && a.F.betShare > 0.03) {
    // Drop the betting rows and carry the money they took forward in later balances, so the statement still adds up
    const noBet: Txn[] = [];
    let kept = 0;
    for (const t of rows) {
      if (categorise(t) === 'betting') kept += -t.amt;
      else noBet.push(t.bal == null ? t : { ...t, bal: Math.round((t.bal + kept) * 100) / 100 });
    }
    tryIt('betting', `Stop betting from the wallet (now ${Math.round(a.F.betShare * 100)}% of spending)`, base, noBet, { ...o, overrides: {} });
  }

  // Keep the three that help most: best outcome first, then the biggest offer
  return out
    .filter((x, i, xs) => xs.findIndex((y) => y.change === x.change) === i)
    .sort((x, y) => RANK[y.rec] - RANK[x.rec] || y.limit - x.limit)
    .slice(0, 3);
}
