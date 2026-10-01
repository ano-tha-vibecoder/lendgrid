// Ported from LendGrid-demo/src/lib. Keep the two in step: same rules, same results.
/**
 * Mobile-money statement analyser (demo version of the platform's Python service).
 * Reads CSV, categorises each transaction, runs the tamper and data-quality checks, and computes the scorecard features.
 */

export interface Txn {
  date: string;
  desc: string;
  amt: number;
  bal: number | null;
}

export interface StatementProfile {
  seed: number;
  start: number;
  farmer?: boolean;
  inDays?: number;
  inMin?: number;
  inMax?: number;
  perDay?: [number, number];
  supplierWk?: [number, number];
  betting?: number;
  loanApp?: boolean;
  reversals?: number;
}

export type Category =
  | 'business_in' | 'crop_in' | 'loan_in' | 'cash_in' | 'transfer_in' | 'other_in'
  | 'supplier' | 'cash_out' | 'airtime' | 'utility' | 'betting' | 'loan_repay' | 'fees' | 'transfer_out' | 'other_out'
  | 'reversal';

export const CATEGORY_LABEL: Record<Category, string> = {
  business_in: 'Customer payments',
  crop_in: 'Crop sales',
  loan_in: 'Loan payouts',
  cash_in: 'Own cash deposits',
  transfer_in: 'Transfers from own bank / account',
  other_in: 'Unclassified money in',
  supplier: 'Suppliers & merchants',
  cash_out: 'Cash out',
  airtime: 'Airtime & data',
  utility: 'Utilities',
  betting: 'Betting',
  loan_repay: 'Loan repayments',
  fees: 'Fees & taxes',
  transfer_out: 'Sent to people',
  other_out: 'Unclassified money out',
  reversal: 'Reversals & failed',
};

/** Categories that count as business income. Everything else is left out of the income estimate. */
export const INCOME_CATEGORIES: ReadonlySet<Category> = new Set(['business_in', 'crop_in']);

export type QualityLevel = 'good' | 'fair' | 'poor';

/** Officer corrections: row index → the category the officer says is right. */
export type CategoryOverrides = Record<number, Category>;

/** A problem with the statement file itself, found before reading its rows (e.g. PDF metadata). */
export interface DocFlag {
  severity: 'high' | 'medium';
  msg: string;
}

export interface StatementQuality {
  level: QualityLevel;
  /** Plain-language problems, worst first. */
  issues: string[];
  skipped: number;
  duplicates: number;
  maxGapDays: number;
  balanceCoverage: number;
  unclassifiedInShare: number;
  topPayerShare: number;
  roundTrips: number;
  /** Rows whose category the officer changed. */
  corrected: number;
}

export interface StatementFeatures {
  months: number;
  /** Average monthly business income (customer payments + crop sales), full months only. */
  avgIn: number;
  /** Average monthly money in of every kind, for comparison. */
  avgAllIn: number;
  cv: number;
  activeDays: number;
  minBalRatio: number | null;
  betShare: number;
  betOut: number;
  loanRepay: number;
  loanIn: number;
  rev: number;
  cropIn: number;
  tampered: boolean;
  breaks: number;
  rows: number;
  monthly: { month: string; in: number; income: number; out: number }[];
  byCategory: { category: Category; count: number; total: number }[];
  quality: StatementQuality;
}

/** Deterministic PRNG so sample statements are identical on every load. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Six months of sample EcoCash activity, shaped by the applicant's profile. */
export function generateStatement(s: StatementProfile): Txn[] {
  const r = rng(s.seed);
  const rows: Txn[] = [];
  let bal = s.start;
  const end = new Date(Date.UTC(2026, 8, 20));
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 181);
  const push = (d: Date, desc: string, amt: number) => {
    if (amt < 0 && bal + amt < 0) return;
    bal = Math.round((bal + amt) * 100) / 100;
    rows.push({ date: iso(d), desc, amt: Math.round(amt * 100) / 100, bal });
  };
  const between = (a: number, b: number) => a + r() * (b - a);
  for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const dow = d.getUTCDay();
    const m = d.getUTCMonth();
    if (s.farmer) {
      if (r() < 0.12) push(d, `Payment from 0773${Math.floor(r() * 900000 + 100000)}`, between(5, 30));
      if ((m === 3 || m === 4 || m === 5) && dow === 3 && r() < 0.6) push(d, 'Tobacco sale payment - contractor', between(700, 1500));
      if (r() < 0.1) push(d, `Cash out agent ${Math.floor(r() * 900 + 100)}`, -between(20, 120));
      if (r() < 0.08) push(d, 'Airtime purchase', -between(1, 3));
      if ((m === 3 || m === 4) && dow === 5 && r() < 0.5) push(d, 'Merchant payment Farm & City', -between(60, 250));
      continue;
    }
    const perDay = s.perDay ?? [1, 3];
    if (dow !== 0 && r() < (s.inDays ?? 0.7)) {
      const n = perDay[0] + Math.floor(r() * (perDay[1] - perDay[0] + 1));
      for (let i = 0; i < n; i++) push(d, `Payment from 077${Math.floor(r() * 9000000 + 1000000)}`, between(s.inMin ?? 5, s.inMax ?? 20));
    }
    const sup = s.supplierWk ?? [40, 80];
    if (dow === 1) push(d, 'Merchant payment wholesaler', -between(sup[0], sup[1]));
    if (r() < 0.18) push(d, 'Airtime purchase', -between(1, 5));
    if (r() < 0.06) push(d, 'ZESA token purchase', -between(5, 15));
    if (r() < 0.07) push(d, `Cash out agent ${Math.floor(r() * 900 + 100)}`, -between(20, 80));
    if ((s.betting ?? 0) > 0 && r() < (s.betting ?? 0) * 1.6) push(d, 'Merchant payment BETPLAY ZW', -between(3, 25));
    if (s.loanApp && d.getUTCDate() === 25) push(d, 'Mobile loan repayment', -between(30, 60));
    if (s.loanApp && d.getUTCDate() === 3 && m % 2 === 0) push(d, 'Mobile loan disbursement', between(80, 150));
  }
  for (let i = 0; i < (s.reversals ?? 0); i++) {
    const row = rows[Math.floor(r() * rows.length)]!;
    rows.push({ date: row.date, desc: 'Mobile loan repayment failed - reversed', amt: 0, bal: null });
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return rows;
}

/* ---------- CSV parsing ---------- */

function splitCSV(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

function num(s: string | undefined): number | null {
  if (s == null || s === '') return null;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s);
  const v = parseFloat(String(s).replace(/[^0-9.]/g, ''));
  return Number.isNaN(v) ? null : neg ? -v : v;
}

function parseDate(input: string | undefined): string | null {
  const s = String(input ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/);
  if (m) return `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}

export const CSV_TEMPLATE = `date,description,amount,balance
2026-08-01,Payment from 0772xxxxxx,25.00,140.00
2026-08-01,Merchant payment Mbare wholesaler,-80.00,60.00
2026-08-02,Airtime purchase,-1.00,59.00`;

export interface ParsedStatement {
  rows: Txn[];
  /** Data rows that could not be read (no valid date or amount). */
  skipped: number;
}

export function parseCSV(text: string): ParsedStatement {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('The file has no transaction rows.');
  const head = splitCSV(lines[0]!).map((h) => h.toLowerCase());
  const find = (...names: string[]) => head.findIndex((h) => names.some((n) => h.includes(n)));
  const iDate = find('date');
  const iDesc = find('desc', 'detail', 'narration', 'reference', 'particular');
  const iAmt = head.findIndex((h) => h === 'amount' || h.startsWith('amount'));
  const iIn = find('money in', 'credit', 'paid in', 'in (');
  const iOut = find('money out', 'debit', 'paid out', 'withdraw', 'out (');
  const iBal = find('balance');
  if (iDate < 0) throw new Error('No "date" column found. Check the header row.');
  if (iAmt < 0 && (iIn < 0 || iOut < 0)) throw new Error('Need an "amount" column, or both "money in" and "money out" columns.');
  const rows: Txn[] = [];
  let skipped = 0;
  for (let k = 1; k < lines.length; k++) {
    const c = splitCSV(lines[k]!);
    const date = parseDate(c[iDate]);
    const amt = !date ? null : iAmt >= 0 ? num(c[iAmt]) : (num(c[iIn]) ?? 0) - Math.abs(num(c[iOut]) ?? 0);
    if (!date || amt == null) {
      skipped++;
      continue;
    }
    rows.push({ date, desc: iDesc >= 0 ? (c[iDesc] ?? '') : '', amt, bal: iBal >= 0 ? num(c[iBal]) : null });
  }
  if (!rows.length) throw new Error('No rows could be read. Check dates and amounts.');
  if (rows[0]!.date > rows[rows.length - 1]!.date) rows.reverse();
  return { rows, skipped };
}

/* ---------- features ---------- */

const RX_REV = /revers|failed|insufficient|refund/i;
const RX_BET = /bet|casino|lotto|lottery|jackpot|sporty|gaming|premier ?bet|africabet|gamble/i;
const RX_LOAN_IN = /loan (disburse|credit|advance)|disbursement/i;
const RX_LOAN_OUT = /loan repay|repayment|kashagi/i;
const RX_CROP = /tobacco|crop|harvest|gmb|contractor|auction/i;
const RX_CASH_IN = /cash ?in|deposit/i;
const RX_TRANSFER_IN = /bank transfer|from bank|own account|zipit|rtgs|wallet top ?up|transfer from (cbz|stanbic|fbc|steward|nmb|cabs|zb|bank)/i;
const RX_CUSTOMER = /payment from|received from|transfer from|merchant receipt|pos sale|sale|paid by/i;
const RX_SUPPLIER = /merchant payment|wholesal|supplier|pay merchant|goods/i;
const RX_CASH_OUT = /cash ?out|withdraw/i;
const RX_AIRTIME = /airtime|data bundle|bundle/i;
const RX_UTILITY = /zesa|electricity|water|council|dstv|school fee/i;
const RX_FEES = /fee|charge|levy|imtt|tax/i;
const RX_SEND = /send money|sent to|transfer to|payment to/i;
const RX_PHONE = /(?:\+?263|0)7\d{8}/;

/** Rule-based categoriser. Rules are checked in order; the first match wins. */
export function categorise(t: Pick<Txn, 'desc' | 'amt'>): Category {
  const d = t.desc;
  if (RX_REV.test(d)) return 'reversal';
  if (t.amt > 0) {
    if (RX_LOAN_IN.test(d)) return 'loan_in';
    if (RX_CROP.test(d)) return 'crop_in';
    if (RX_TRANSFER_IN.test(d)) return 'transfer_in';
    if (RX_CASH_IN.test(d)) return 'cash_in';
    if (RX_CUSTOMER.test(d)) return 'business_in';
    return 'other_in';
  }
  if (RX_BET.test(d)) return 'betting';
  if (RX_LOAN_OUT.test(d)) return 'loan_repay';
  if (RX_SUPPLIER.test(d)) return 'supplier';
  if (RX_CASH_OUT.test(d)) return 'cash_out';
  if (RX_AIRTIME.test(d)) return 'airtime';
  if (RX_UTILITY.test(d)) return 'utility';
  if (RX_FEES.test(d)) return 'fees';
  if (RX_SEND.test(d)) return 'transfer_out';
  return 'other_out';
}

const counterparty = (desc: string) => desc.match(RX_PHONE)?.[0].replace(/^\+?263/, '0') ?? null;
const dayNo = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

export function features(rows: Txn[], skipped = 0, overrides: CategoryOverrides = {}, docFlags: DocFlag[] = []): StatementFeatures {
  const months: Record<string, { in: number; income: number; out: number }> = {};
  const cats = new Map<Category, { count: number; total: number }>();
  const payerIn = new Map<string, number>();
  const payeeOut = new Map<string, number>();
  const seen = new Set<string>();
  let totalOut = 0, betOut = 0, loanRepay = 0, loanIn = 0, rev = 0, cropIn = 0, minBal = Infinity, breaks = 0, balChecks = 0;
  let withBal = 0, duplicates = 0, incomeTotal = 0, otherIn = 0, maxGapDays = 0;
  const days = new Set<string>();
  let prevBal: number | null = null;
  let prevDay: number | null = null;
  let corrected = 0;
  for (const [i, t] of rows.entries()) {
    const auto = categorise(t);
    const cat = overrides[i] ?? auto;
    if (cat !== auto) corrected++;
    const c = cats.get(cat) ?? { count: 0, total: 0 };
    c.count++;
    c.total += Math.abs(t.amt);
    cats.set(cat, c);

    const key = `${t.date}|${t.desc}|${t.amt}|${t.bal}`;
    if (seen.has(key)) duplicates++;
    seen.add(key);

    const dn = dayNo(t.date);
    if (prevDay != null) maxGapDays = Math.max(maxGapDays, dn - prevDay);
    prevDay = dn;

    const mk = t.date.slice(0, 7);
    const bucket = (months[mk] ??= { in: 0, income: 0, out: 0 });
    if (t.amt > 0) {
      bucket.in += t.amt;
      if (INCOME_CATEGORIES.has(cat)) {
        bucket.income += t.amt;
        incomeTotal += t.amt;
        const who = counterparty(t.desc);
        if (who) payerIn.set(who, (payerIn.get(who) ?? 0) + t.amt);
      }
      if (cat === 'other_in') otherIn += t.amt;
    } else {
      bucket.out += -t.amt;
      totalOut += -t.amt;
      const who = counterparty(t.desc);
      if (who) payeeOut.set(who, (payeeOut.get(who) ?? 0) + -t.amt);
    }
    if (t.amt !== 0) days.add(t.date);
    if (cat === 'betting') betOut += -t.amt;
    if (cat === 'reversal') rev++;
    if (cat === 'loan_repay') loanRepay++;
    if (cat === 'loan_in') loanIn++;
    if (cat === 'crop_in') cropIn += t.amt;
    if (t.bal != null) {
      withBal++;
      minBal = Math.min(minBal, t.bal);
      if (prevBal != null) {
        balChecks++;
        if (Math.abs(prevBal + t.amt - t.bal) > 0.02) breaks++;
      }
      prevBal = t.bal;
    }
  }
  const keys = Object.keys(months).sort();
  const full = keys.length > 2 ? keys.slice(1, -1) : keys; // drop partial first/last month
  const ins = full.map((k) => months[k]!.income);
  const avgIn = ins.reduce((a, b) => a + b, 0) / Math.max(ins.length, 1);
  const avgAllIn = full.reduce((a, k) => a + months[k]!.in, 0) / Math.max(full.length, 1);
  const sd = Math.sqrt(ins.reduce((a, b) => a + (b - avgIn) ** 2, 0) / Math.max(ins.length, 1));
  // One break can be a statement quirk (a fee shown on its own line); two or more means the figures were changed.
  const tampered = breaks >= 2;

  /* data quality */
  const balanceCoverage = rows.length ? withBal / rows.length : 0;
  const classifiable = incomeTotal + otherIn;
  const unclassifiedInShare = classifiable > 0 ? otherIn / classifiable : 0;
  const topPayerShare = incomeTotal > 0 && payerIn.size ? Math.max(...payerIn.values()) / incomeTotal : 0;
  let roundTrips = 0;
  for (const [who, got] of payerIn) {
    const sent = payeeOut.get(who) ?? 0;
    if (got >= 50 && sent >= got * 0.8) roundTrips++;
  }
  const poor: string[] = [];
  const fair: string[] = [];
  for (const f of docFlags) (f.severity === 'high' ? poor : fair).push(f.msg);
  if (tampered) poor.push(`Balances do not add up on ${breaks} rows. The statement may have been edited.`);
  if (keys.length < 2) poor.push('Covers less than two months. Too short to judge income.');
  if (unclassifiedInShare > 0.5) poor.push(`${Math.round(unclassifiedInShare * 100)}% of money in could not be classified. Check the file format.`);
  if (breaks === 1) fair.push('One row’s balance does not add up. Check that line against the original statement.');
  if (rows.length && balanceCoverage < 0.5) fair.push('No running balance on most rows, so edits cannot be detected.');
  if (skipped > 0) fair.push(`${skipped} row${skipped > 1 ? 's' : ''} could not be read (bad date or amount) and ${skipped > 1 ? 'were' : 'was'} left out.`);
  if (duplicates > 0) fair.push(`${duplicates} duplicate row${duplicates > 1 ? 's' : ''} found.`);
  if (maxGapDays > 28) fair.push(`A ${maxGapDays}-day gap with no transactions. Ask why.`);
  if (topPayerShare > 0.4) fair.push(`One number sent ${Math.round(topPayerShare * 100)}% of income. Could be a relative or a single buyer, not trade.`);
  if (roundTrips > 0) fair.push(`${roundTrips} number${roundTrips > 1 ? 's' : ''} sent money in and got most of it back. Possible inflated turnover.`);
  if (unclassifiedInShare > 0.15 && unclassifiedInShare <= 0.5) fair.push(`${Math.round(unclassifiedInShare * 100)}% of money in is unclassified and not counted as income.`);
  const level: QualityLevel = poor.length ? 'poor' : fair.length ? 'fair' : 'good';

  const order = Object.keys(CATEGORY_LABEL) as Category[];
  return {
    months: keys.length,
    avgIn,
    avgAllIn,
    cv: avgIn > 0 ? sd / avgIn : 9,
    activeDays: days.size / Math.max(keys.length, 1),
    minBalRatio: Number.isFinite(minBal) && avgIn > 0 ? minBal / avgIn : null,
    betShare: totalOut > 0 ? betOut / totalOut : 0,
    betOut,
    loanRepay,
    loanIn,
    rev,
    cropIn,
    tampered,
    breaks,
    rows: rows.length,
    monthly: keys.map((k) => ({ month: k, in: months[k]!.in, income: months[k]!.income, out: months[k]!.out })),
    byCategory: order.filter((k) => cats.has(k)).map((k) => ({ category: k, ...cats.get(k)! })),
    quality: { level, issues: [...poor, ...fair], skipped, duplicates, maxGapDays, balanceCoverage, unclassifiedInShare, topPayerShare, roundTrips, corrected },
  };
}
