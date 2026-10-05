/**
 * Policy rules as data (docs/06-SCORING.md §3): `{ id, when, outcome, reason }`, where `when` is a small boolean
 * expression over known facts, e.g. `internal.current_arrears == true or bureau.status == "writtenoff"`.
 * Expressions are parsed by this module (never eval'd), every identifier must be a known fact, and evaluation is
 * pure, so the same rules and facts always give the same result and a score run can be replayed exactly.
 */

export type FactValue = number | string | boolean | null;
export type Facts = Readonly<Record<string, FactValue>>;

/** Every fact a rule may refer to, with its type. Facts are flat dotted keys. */
export const FACT_TYPES = {
  'applicant.age_at_maturity': 'number',
  'business.tenure_months': 'number',
  'loan.amount': 'number',
  'loan.term_months': 'number',
  'product.code': 'string',
  'product.segment': 'string',
  'internal.current_arrears': 'boolean',
  'internal.history': 'string',
  'bureau.consented': 'boolean',
  'bureau.status': 'string',
  'kyc.status': 'string',
  'borrower.possible_duplicate': 'boolean',
  'borrower.phone_shared_count': 'number',
  'applications.declined_last_30d': 'number',
  'score.value': 'number',
  'score.band': 'string',
  'affordability.max_installment': 'number',
  'affordability.max_amount': 'number',
} as const satisfies Record<string, 'number' | 'string' | 'boolean'>;
export type FactKey = keyof typeof FACT_TYPES;

export interface PolicyRule {
  id: string;
  when: string;
  outcome: 'refer' | 'decline';
  /** A decline-reason code (schemas DECLINE_REASONS), stored with the decision. */
  reason: string;
}

export interface RuleResult {
  id: string;
  fired: boolean;
  outcome: PolicyRule['outcome'];
  reason: string;
  /** The facts the rule read, with their values: enough to explain the outcome. */
  values: Record<string, FactValue>;
}

export interface PolicyResult {
  outcome: 'pass' | 'refer' | 'decline';
  results: RuleResult[];
}

export class PolicyExpressionError extends Error {
  readonly code = 'POLICY_EXPRESSION_INVALID';
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Tokenizer and parser

type Token =
  | { t: 'num'; v: number; p: number }
  | { t: 'str'; v: string; p: number }
  | { t: 'id'; v: string; p: number }
  | { t: 'op'; v: string; p: number }
  | { t: 'end'; p: number };

const OPS = ['==', '!=', '<=', '>=', '<', '>', '(', ')', '[', ']', ','];

function tokenize(src: string): Token[] {
  if (src.length > 300) throw new PolicyExpressionError('Expression is too long (300 characters max)', 0);
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) {
      out.push({ t: 'op', v: op, p: i });
      i += op.length;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '-' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^-?\d+(\.\d+)?/.exec(src.slice(i))!;
      out.push({ t: 'num', v: Number(m[0]), p: i });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new PolicyExpressionError('Unclosed string', i);
      out.push({ t: 'str', v: src.slice(i + 1, end), p: i });
      i = end + 1;
      continue;
    }
    const m = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)*/.exec(src.slice(i));
    if (m) {
      out.push({ t: 'id', v: m[0], p: i });
      i += m[0].length;
      continue;
    }
    throw new PolicyExpressionError(`Unexpected "${c}"`, i);
  }
  out.push({ t: 'end', p: src.length });
  return out;
}

type Node =
  | { k: 'lit'; v: FactValue }
  | { k: 'fact'; key: FactKey }
  | { k: 'list'; items: Node[] }
  | { k: 'not'; e: Node }
  | { k: 'and' | 'or'; l: Node; r: Node }
  | { k: 'cmp'; op: string; l: Node; r: Node };

const KEYWORDS: Record<string, FactValue> = { true: true, false: false, null: null };

/** Parses an expression; throws PolicyExpressionError with a position for anything it does not understand. */
export function parsePolicyExpression(src: string): Node {
  const toks = tokenize(src);
  let i = 0;
  const peek = () => toks[i]!;
  const next = () => toks[i++]!;
  const expectOp = (v: string) => {
    const t = next();
    if (t.t !== 'op' || t.v !== v) throw new PolicyExpressionError(`Expected "${v}"`, t.p);
  };
  const isWord = (w: string) => peek().t === 'id' && (peek() as { v: string }).v === w;

  const orExpr = (): Node => {
    let l = andExpr();
    while (isWord('or')) {
      next();
      l = { k: 'or', l, r: andExpr() };
    }
    return l;
  };
  const andExpr = (): Node => {
    let l = notExpr();
    while (isWord('and')) {
      next();
      l = { k: 'and', l, r: notExpr() };
    }
    return l;
  };
  const notExpr = (): Node => {
    if (isWord('not')) {
      next();
      return { k: 'not', e: notExpr() };
    }
    return cmpExpr();
  };
  const cmpExpr = (): Node => {
    const l = value();
    const t = peek();
    if (t.t === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(t.v)) {
      next();
      return { k: 'cmp', op: t.v, l, r: value() };
    }
    if (isWord('in')) {
      next();
      const r = value();
      if (r.k !== 'list') throw new PolicyExpressionError('"in" needs a list, e.g. ["a", "b"]', t.p);
      return { k: 'cmp', op: 'in', l, r };
    }
    return l;
  };
  const value = (): Node => {
    const t = next();
    if (t.t === 'num' || t.t === 'str') return { k: 'lit', v: t.v };
    if (t.t === 'op' && t.v === '(') {
      const e = orExpr();
      expectOp(')');
      return e;
    }
    if (t.t === 'op' && t.v === '[') {
      const items: Node[] = [];
      if (!(peek().t === 'op' && (peek() as { v: string }).v === ']')) {
        do items.push(value());
        while (peek().t === 'op' && (peek() as { v: string }).v === ',' && next());
      }
      expectOp(']');
      if (items.some((x) => x.k !== 'lit')) throw new PolicyExpressionError('Lists may only contain values', t.p);
      return { k: 'list', items };
    }
    if (t.t === 'id') {
      // Own properties only: `in` would also accept inherited names like "constructor".
      if (Object.hasOwn(KEYWORDS, t.v)) return { k: 'lit', v: KEYWORDS[t.v]! };
      if (!Object.hasOwn(FACT_TYPES, t.v)) throw new PolicyExpressionError(`Unknown fact "${t.v}"`, t.p);
      return { k: 'fact', key: t.v as FactKey };
    }
    throw new PolicyExpressionError(t.t === 'end' ? 'Expression ended early' : `Unexpected "${(t as { v: unknown }).v}"`, t.p);
  };

  const tree = orExpr();
  const rest = peek();
  if (rest.t !== 'end') throw new PolicyExpressionError('Unexpected text after the expression', rest.p);
  return tree;
}

// ---------------------------------------------------------------------------------------------------------------
// Evaluation

function evaluate(n: Node, facts: Facts, read: Record<string, FactValue>): FactValue | FactValue[] {
  switch (n.k) {
    case 'lit':
      return n.v;
    case 'fact': {
      const v = Object.hasOwn(facts, n.key) ? (facts[n.key] ?? null) : null;
      read[n.key] = v;
      return v;
    }
    case 'list':
      return n.items.map((x) => evaluate(x, facts, read) as FactValue);
    case 'not':
      return !truthy(evaluate(n.e, facts, read));
    case 'and':
      // Both sides are always evaluated so the explanation lists every fact the rule depends on.
      return [truthy(evaluate(n.l, facts, read)), truthy(evaluate(n.r, facts, read))].every(Boolean);
    case 'or':
      return [truthy(evaluate(n.l, facts, read)), truthy(evaluate(n.r, facts, read))].some(Boolean);
    case 'cmp': {
      const l = evaluate(n.l, facts, read);
      const r = evaluate(n.r, facts, read);
      if (n.op === 'in') return Array.isArray(r) && r.some((x) => x === l);
      if (n.op === '==') return l === r;
      if (n.op === '!=') return l !== r;
      // Ordering only between two numbers; a missing (null) fact never satisfies it.
      if (typeof l !== 'number' || typeof r !== 'number') return false;
      return n.op === '<' ? l < r : n.op === '<=' ? l <= r : n.op === '>' ? l > r : l >= r;
    }
  }
}

const truthy = (v: FactValue | FactValue[]) => v === true;

/** Evaluates rules in order. Any fired decline → decline; else any fired refer → refer; else pass. */
export function evaluatePolicy(rules: readonly PolicyRule[], facts: Facts): PolicyResult {
  const results = rules.map((rule): RuleResult => {
    const read: Record<string, FactValue> = {};
    const fired = truthy(evaluate(parsePolicyExpression(rule.when), facts, read));
    return { id: rule.id, fired, outcome: rule.outcome, reason: rule.reason, values: read };
  });
  const fired = results.filter((r) => r.fired);
  const outcome = fired.some((r) => r.outcome === 'decline') ? 'decline' : fired.some((r) => r.outcome === 'refer') ? 'refer' : 'pass';
  return { outcome, results };
}

/** Combines the scorecard's recommendation with the policy outcome: policy can only make it stricter. */
export function applyPolicy(recommendation: 'approve' | 'refer' | 'decline', policy: PolicyResult): 'approve' | 'refer' | 'decline' {
  if (policy.outcome === 'decline' || recommendation === 'decline') return 'decline';
  if (policy.outcome === 'refer' || recommendation === 'refer') return 'refer';
  return 'approve';
}

/**
 * Platform defaults from docs/06-SCORING.md §2–3, applied to every product before its own rules.
 * Thresholds are starting points to calibrate with design partners.
 */
export const DEFAULT_POLICY_RULES: readonly PolicyRule[] = [
  { id: 'AGE_AT_MATURITY', when: 'applicant.age_at_maturity < 18 or applicant.age_at_maturity > 70', outcome: 'decline', reason: 'POLICY_KNOCKOUT' },
  { id: 'MIN_TRADING_TENURE', when: 'product.segment == "informal_trader" and business.tenure_months < 6', outcome: 'decline', reason: 'POLICY_KNOCKOUT' },
  { id: 'CURRENT_ARREARS', when: 'internal.current_arrears == true', outcome: 'decline', reason: 'ADVERSE_CREDIT_HISTORY' },
  { id: 'BUREAU_WRITTEN_OFF', when: 'bureau.consented == true and bureau.status == "writtenoff"', outcome: 'decline', reason: 'ADVERSE_CREDIT_HISTORY' },
  { id: 'KYC_FAILED', when: 'kyc.status == "failed"', outcome: 'decline', reason: 'KYC_NOT_VERIFIED' },
  { id: 'PHONE_SHARED', when: 'borrower.phone_shared_count >= 3', outcome: 'refer', reason: 'SUSPECTED_FRAUD' },
  { id: 'POSSIBLE_DUPLICATE', when: 'borrower.possible_duplicate == true', outcome: 'refer', reason: 'SUSPECTED_FRAUD' },
  { id: 'APPLICATION_VELOCITY', when: 'applications.declined_last_30d > 2', outcome: 'refer', reason: 'POLICY_KNOCKOUT' },
];
