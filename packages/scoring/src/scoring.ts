// Ported from LendGrid-demo/src/lib. Keep the two in step: same rules, same results.
/**
 * Expert scorecard + affordability (docs/06-SCORING §4–5, Phase A).
 * Every weight, bin and threshold comes from the versioned settings in src/config/scorecards (see scorecard.ts).
 * The values are illustrative; each lender's credit team calibrates them.
 */
import { generateSchedule, scheduleAPR, type Schedule } from '@lendgrid/loan-engine';
import { money } from '@lendgrid/money';
import { usd, fmt } from './format.js';
import { binPoints, CHAMPION, type BandKey, type ScorecardConfig, type SectorKey } from './scorecard.js';
import { features, type CategoryOverrides, type DocFlag, type StatementFeatures, type Txn } from './statement.js';

/** Sector names. Their gross margins are scorecard settings (sectorMargins). */
export const SECTORS: Record<SectorKey, { label: string }> = {
  veg: { label: 'Vegetables & fruit' },
  grocery: { label: 'Groceries / tuckshop' },
  clothing: { label: 'Clothing & shoes' },
  salon: { label: 'Hair salon / barber' },
  food: { label: 'Cooked food vending' },
  hardware: { label: 'Hardware & building' },
  transport: { label: 'Transport / kombi' },
};
export type Sector = SectorKey;

export const CHECKS = [
  'Stock seen matches what the applicant described',
  'Keeps a sales book, receipts or supplier invoices',
  'Good standing with neighbours, suppliers or market committee',
  'Household has another steady income',
  'Clear, realistic plan for using the loan',
] as const;

export type Premises = 'mobile' | 'stall' | 'rented' | 'owned';
export type History = 'none' | 'one' | 'two' | 'past' | 'now';
export type Bureau = 'nofile' | 'clean' | 'adverse' | 'writtenoff';
export type Support = 'none' | 'guarantor' | 'group';

export interface Applicant {
  name: string;
  loc: string;
  product: 'trader' | 'agri';
  sector: Sector;
  tenure: number;
  premises: Premises;
  daily: number;
  days: number;
  stock: number;
  claim: number;
  crop: 'tobacco' | 'maize' | 'soya';
  years: number;
  ha: number;
  yield: number;
  price: number;
  costs: number;
  contract: 'yes' | 'no';
  oblig: number;
  informal: number;
  history: History;
  bureau: Bureau;
  support: Support;
  mukando: 'yes' | 'no';
  checks: number[];
  amount: number;
  term: number;
  rate: number;
  fee: number;
}

const base: Omit<Applicant, 'name' | 'loc'> = {
  product: 'trader', sector: 'veg', tenure: 0, premises: 'stall', daily: 0, days: 26, stock: 0, claim: 0,
  crop: 'tobacco', years: 0, ha: 0, yield: 0, price: 2.2, costs: 0, contract: 'yes',
  oblig: 0, informal: 0, history: 'none', bureau: 'nofile', support: 'none', mukando: 'no',
  checks: [3, 3, 3, 3, 3], amount: 200, term: 4, rate: 4, fee: 3,
};

export const BLANK_APPLICANT: Applicant = { ...base, name: '', loc: '' };

export type Band = BandKey;
export type Recommendation = 'approve' | 'refer' | 'decline';
export type Confidence = 'high' | 'medium' | 'low' | 'none';

export interface Factor {
  key: string;
  label: string;
  pts: number;
  max: number;
  neg: string;
  pos: string;
}

export interface Evidence {
  label: string;
  val: number | null;
  w: number;
  conf: Confidence;
  note: string;
}

export interface InputIssue {
  /** `error` blocks an approval recommendation; `warn` asks the officer to check. */
  level: 'error' | 'warn';
  field: keyof Applicant;
  msg: string;
}

/** Version of the scorecard currently in use. Stored with every run so it can be replayed. */
export const SCORECARD_VERSION = CHAMPION.version;
/** Share of income that all loan repayments together may take, in the version in use. */
export const DSR_CAP = CHAMPION.dsrCap;
export const BAND_MULT = CHAMPION.bandMult;

/** FNV-1a 32-bit hash: a short, stable fingerprint of a run's inputs. Not a security hash. */
export function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export interface Assessment {
  v: Applicant;
  /** Hash of applicant inputs + statement + officer corrections + scorecard version. Same inputs, same ID, same result. */
  runId: string;
  version: string;
  card: ScorecardConfig;
  agri: boolean;
  F: StatementFeatures | null;
  useStmt: boolean;
  factors: Factor[];
  raw: number;
  score: number;
  band: Band;
  rec: Recommendation;
  limit: number;
  knock: string[];
  evidence: Evidence[];
  income: number;
  seasonNet: number;
  warnings: string[];
  inputIssues: InputIssue[];
  obligations: number;
  maxInst: number;
  maxAmt: number;
  negs: Factor[];
  poss: Factor[];
  schedule: Schedule | null;
  aprBps: number | null;
  n: number;
}

export interface AssessOptions {
  /** Statement rows that could not be read. */
  skipped?: number;
  /** Officer corrections to transaction categories, by row index. */
  overrides?: CategoryOverrides;
  /** Problems found in the statement file itself (e.g. PDF edited after creation). */
  docFlags?: DocFlag[];
  /** Scorecard version to run. Defaults to the champion. */
  card?: ScorecardConfig;
}

export const bandOf = (s: number, card: ScorecardConfig = CHAMPION): Band =>
  s >= card.bands.A ? 'A' : s >= card.bands.B ? 'B' : s >= card.bands.C ? 'C' : s >= card.bands.D ? 'D' : 'E';

/** Plausibility limits for officer and applicant inputs. Generous on purpose: they catch typos, not judgement calls. */
export const INPUT_LIMITS = {
  dailySalesWarn: 1000,
  dailySalesError: 5000,
  hectaresWarn: 20,
  yieldMax: { tobacco: 4000, maize: 12000, soya: 5000 },
  priceMax: { tobacco: 6, maize: 0.6, soya: 1.2 },
  rateWarn: 15,
} as const;

export function checkInputs(v: Applicant): InputIssue[] {
  const out: InputIssue[] = [];
  const L = INPUT_LIMITS;
  if (!(v.amount > 0)) out.push({ level: 'error', field: 'amount', msg: 'Loan amount must be above zero.' });
  if (!(v.term >= 1 && v.term <= 24)) out.push({ level: 'error', field: 'term', msg: 'Term must be 1 to 24 months.' });
  if (v.rate < 0) out.push({ level: 'error', field: 'rate', msg: 'Interest rate cannot be negative.' });
  else if (v.rate > L.rateWarn) out.push({ level: 'warn', field: 'rate', msg: `Interest of ${v.rate}% a month is unusually high. Check the product rate.` });
  if (v.checks.length !== 5 || v.checks.some((c) => !(c >= 1 && c <= 5))) out.push({ level: 'error', field: 'checks', msg: 'Each site check must be scored 1 to 5.' });
  if ([v.oblig, v.informal, v.claim, v.daily, v.stock].some((x) => x < 0)) out.push({ level: 'error', field: 'oblig', msg: 'Money amounts cannot be negative.' });
  if (v.product === 'trader') {
    if (v.days > 31) out.push({ level: 'error', field: 'days', msg: `${v.days} trading days in a month is not possible.` });
    if (v.daily > 0 && v.days <= 0) out.push({ level: 'warn', field: 'days', msg: 'Daily sales recorded but no trading days.' });
    if (v.daily > L.dailySalesError) out.push({ level: 'error', field: 'daily', msg: `Daily sales of US$${v.daily} look like a typo.` });
    else if (v.daily > L.dailySalesWarn) out.push({ level: 'warn', field: 'daily', msg: `Daily sales of US$${v.daily} are high for an informal trader. Confirm with records.` });
    if (v.tenure > 720) out.push({ level: 'error', field: 'tenure', msg: 'Months trading is over 60 years.' });
    const gross = v.daily * v.days;
    if (v.claim > 0 && gross > 0 && v.claim > gross) out.push({ level: 'warn', field: 'claim', msg: `Claimed monthly profit (US$${v.claim}) is more than the officer’s estimate of total sales (US$${gross}).` });
  } else {
    if (v.years > 70) out.push({ level: 'error', field: 'years', msg: 'Years farming is over 70.' });
    if (v.ha > L.hectaresWarn) out.push({ level: 'warn', field: 'ha', msg: `${v.ha} ha is large for this product. Check the figure.` });
    if (v.yield > L.yieldMax[v.crop]) out.push({ level: 'warn', field: 'yield', msg: `${v.yield} kg/ha is above a realistic ${v.crop} yield (${L.yieldMax[v.crop]} kg/ha).` });
    if (v.price > L.priceMax[v.crop]) out.push({ level: 'warn', field: 'price', msg: `US$${v.price}/kg is above a cautious ${v.crop} price.` });
  }
  return out;
}

/** Builds the repayment schedule with the platform's loan engine (bigint minor units, exact APR). */
export function buildSchedule(amount: number, term: number, ratePctMonth: number, feePct: number, agri: boolean, disbursementDate = '2026-10-01'): { schedule: Schedule; aprBps: number } | null {
  if (!(amount > 0) || !(term >= 1)) return null;
  const principal = money(BigInt(Math.round(amount * 100)), 'USD');
  const common = {
    principal,
    interestMethod: 'flat' as const,
    interestRateBps: Math.round(ratePctMonth * 100),
    interestRatePeriod: 'month' as const,
    disbursementDate,
    fees: feePct > 0 ? [{ code: 'ARRANGEMENT', type: 'percent' as const, valueBps: Math.round(feePct * 100), timing: 'upfront_deducted' as const }] : [],
  };
  try {
    const schedule = agri
      ? generateSchedule({ ...common, repaymentFrequency: 'bullet', term: { count: Math.round(term), unit: 'month' } })
      : generateSchedule({ ...common, repaymentFrequency: 'monthly', numberOfInstallments: Math.round(term) });
    return { schedule, aprBps: scheduleAPR(schedule) };
  } catch {
    return null;
  }
}

export function assess(v: Applicant, rows: Txn[] | null, opts: AssessOptions = {}): Assessment {
  const card = opts.card ?? CHAMPION;
  const skipped = opts.skipped ?? 0;
  const overrides = opts.overrides ?? {};
  const docFlags = opts.docFlags ?? [];
  const cf = card.factors;
  const agri = v.product === 'agri';
  const F = rows ? features(rows, skipped, overrides, docFlags) : null;
  const useStmt = !!F && F.quality.level !== 'poor';
  const stmtStrong = useStmt && !!F && F.quality.level === 'good' && F.months >= 4;
  const factors: Factor[] = [];
  const add = (key: string, label: string, pts: number, max: number, neg: string, pos: string) => factors.push({ key, label, pts, max, neg, pos });

  const tenure = agri ? v.years * 12 : v.tenure;
  const tp = binPoints(tenure, cf.tenure);
  add('tenure', agri ? 'Farming experience' : 'Business tenure', tp, cf.tenure.max,
    tp > cf.tenure.bins[1]!.pts ? '' : agri ? 'Little farming experience' : 'Business is young (under a year)',
    agri ? `${v.years} years of farming experience` : `Trading for ${v.tenure} months`);

  if (agri) add('premises', 'Buyer contract', cf.contract[v.contract], cf.contract.max, 'No buyer contract; sale price is uncertain', 'Signed buyer contract for the crop');
  else add('premises', 'Premises', cf.premises[v.premises], cf.premises.max,
    v.premises === 'mobile' ? 'No fixed place of business' : '',
    v.premises === 'owned' ? 'Trades from own shop' : v.premises === 'rented' ? 'Trades from a rented shop' : 'Fixed market stall');

  if (useStmt && F) {
    if (agri) add('cv', 'Income stability', cf.cvAgri, cf.cv.max, '', '');
    else {
      const p = binPoints(F.cv, cf.cv);
      add('cv', 'Income stability', p, cf.cv.max, p <= cf.cv.bins[1]!.pts ? 'Mobile money income swings a lot month to month' : '', 'Steady mobile money income month to month');
    }
    const dp = binPoints(F.activeDays, cf.activeDays);
    add('days', 'Wallet activity', dp, cf.activeDays.max, dp <= cf.activeDays.bins[1]!.pts && !agri ? 'Wallet used only a few days a month' : '', `Wallet active about ${Math.round(F.activeDays)} days a month`);
    const mb = F.minBalRatio;
    const mp = mb == null ? cf.minBalUnknown : binPoints(mb, cf.minBal);
    add('minbal', 'Cash buffer', mp, cf.minBal.max, mb != null && mp === cf.minBal.bins[0]!.pts && !agri ? 'Wallet balance runs down to almost zero' : '', 'Keeps a cash buffer in the wallet');
    add('bet', 'Betting', binPoints(F.betShare, cf.betting), cf.betting.max, `Betting takes ${Math.round(F.betShare * 100)}% of wallet spending`, '');
    const la = cf.loanApp;
    add('loanapp', 'Other digital loans', F.rev > 0 ? la.reversed : F.loanRepay >= la.regularMin ? la.regular : la.none, la.max,
      F.rev > 0 ? 'Failed or reversed loan repayments on the statement' : '', 'Repays a mobile loan regularly');
  } else {
    add('cv', 'Income stability', cf.cvNoStatement, cf.cv.max, 'No usable mobile money statement', '');
    add('days', 'Wallet activity', cf.activeDaysNoStatement, cf.activeDays.max, '', '');
    add('minbal', 'Cash buffer', cf.minBalNoStatement, cf.minBal.max, '', '');
    add('bet', 'Betting', 0, cf.betting.max, '', '');
    add('loanapp', 'Other digital loans', cf.loanApp.none, cf.loanApp.max, '', '');
  }
  add('history', 'History with you', cf.history[v.history], cf.history.max,
    v.history === 'past' || v.history === 'now' ? 'Has been 30+ days late with you before' : '',
    v.history === 'two' ? 'Repaid 2+ loans with you on time' : 'Repaid a previous loan with you on time');
  add('bureau', 'Credit bureau', cf.bureau[v.bureau], cf.bureau.max,
    v.bureau === 'adverse' || v.bureau === 'writtenoff' ? 'Late payments on the credit bureau report' : '', 'Clean credit bureau record');
  add('support', 'Guarantor / group', cf.support[v.support], cf.support.max, 'No guarantor or group backing',
    v.support === 'group' ? 'Group loan with joint liability' : 'Verified guarantor');
  add('mukando', 'Savings group', cf.mukando[v.mukando], cf.mukando.max, '', 'Saves regularly in a mukando group');
  const qsum = v.checks.reduce((a, b) => a + b, 0);
  const op = Math.round(((qsum - 5) * cf.officerMax) / 20);
  add('officer', 'Officer site checks', op, cf.officerMax, op < Math.ceil(cf.officerMax / 2) ? 'Loan officer checks were weak' : '', 'Strong loan officer site checks');

  /* income evidence */
  const evidence: Evidence[] = [];
  let income = 0;
  let seasonNet = 0;
  const w = card.income;
  if (!agri) {
    const margin = card.sectorMargins[v.sector];
    const mm = useStmt && F ? F.avgIn * margin : null;
    const fld = v.daily > 0 && v.days > 0 ? v.daily * v.days * margin : null;
    const clm = v.claim > 0 ? v.claim * (1 - w.claimHaircut) : null;
    const items: Evidence[] = [
      { label: 'Mobile money business income × margin', val: mm, w: useStmt && F ? (stmtStrong ? w.statementStrong : w.statementWeak) : 0,
        conf: useStmt && F ? (stmtStrong ? 'high' : 'medium') : 'none',
        note: useStmt && F ? `${usd(F.avgIn)} a month from customers × ${Math.round(margin * 100)}% margin` : F ? 'Statement failed quality checks' : 'No statement' },
      { label: 'Officer sales estimate × margin', val: fld, w: fld != null ? w.field : 0, conf: fld != null ? 'medium' : 'none',
        note: fld != null ? `${usd(v.daily)}/day × ${v.days} days × ${Math.round(margin * 100)}%` : 'Not recorded' },
      { label: `Applicant’s own figure (cut ${Math.round(w.claimHaircut * 100)}%)`, val: clm, w: clm != null ? w.claim : 0, conf: clm != null ? 'low' : 'none',
        note: clm != null ? `Says ${usd(v.claim)}` : 'Not given' },
    ];
    const wsum = items.reduce((s, x) => s + (x.val != null ? x.w : 0), 0);
    income = wsum > 0 ? items.reduce((s, x) => s + (x.val != null ? x.val * x.w : 0), 0) / wsum : 0;
    evidence.push(...items);
  } else {
    seasonNet = Math.max(0, v.ha * v.yield * v.price - v.costs);
    evidence.push({ label: 'Expected harvest (officer yield × cautious price)', val: seasonNet, w: 1, conf: 'medium',
      note: `${v.ha} ha × ${fmt(v.yield)} kg × ${usd(v.price, 2)} − ${usd(v.costs)} costs` });
    evidence.push({ label: 'Crop payments on statement, last season', val: useStmt && F ? F.cropIn : null, w: 0,
      conf: useStmt && F ? (F.cropIn > 0 ? 'high' : 'low') : 'none',
      note: useStmt && F ? (F.cropIn > 0 ? 'Used as a check, not added' : 'None found') : 'No statement' });
  }

  /* conflicts */
  const warnings: string[] = [];
  const vals = evidence.filter((e) => e.val != null && e.val > 0 && e.w > 0).map((e) => e.val!);
  if (!agri && vals.length >= 2 && Math.max(...vals) / Math.min(...vals) > 1.8) {
    const [mmE, fE, clmE] = evidence as [Evidence, Evidence, Evidence];
    if (clmE.val && ((mmE.val && clmE.val > mmE.val * 1.8) || (fE.val && clmE.val > fE.val * 1.8)))
      warnings.push('The applicant’s income figure is much higher than the evidence shows. The lower evidence figures carry more weight.');
    else if (mmE.val && fE.val && fE.val > mmE.val * 1.8)
      warnings.push('Officer sales estimate is well above mobile money inflows. Normal for cash-heavy traders, but confirm with supplier receipts.');
    else warnings.push('Income estimates disagree by more than 80%. Check before approving.');
  }
  if (agri && useStmt && F && F.cropIn > 0 && F.cropIn < seasonNet * 0.5)
    warnings.push(`Last season's crop payments (${usd(F.cropIn)}) are well below this season's expected income (${usd(seasonNet)}). Check the yield estimate.`);
  if (F && F.quality.level === 'poor') warnings.push(`Statement not used: ${F.quality.issues[0]}`);
  else if (F && F.quality.level === 'fair') warnings.push(`Statement used with caution: ${F.quality.issues[0]}`);
  if (useStmt && F && F.loanIn > 0)
    warnings.push(`${F.loanIn} mobile loan payout${F.loanIn > 1 ? 's' : ''} found on the statement. They are not counted as income; make sure the repayments are in "loan repayments elsewhere".`);
  const inputIssues = checkInputs(v);

  /* affordability (debt-service cap) */
  const n = Math.max(1, Math.round(v.term));
  const r = v.rate;
  const obligations = v.oblig + v.informal;
  let maxInst: number;
  let maxAmt: number;
  if (agri) {
    maxInst = seasonNet * card.dsrCap - obligations * n;
    maxAmt = maxInst / (1 + (r / 100) * n);
  } else {
    maxInst = income * card.dsrCap - obligations;
    maxAmt = maxInst / (1 / n + r / 100);
  }
  maxAmt = Math.max(0, maxAmt);
  const incomeBase = agri ? seasonNet : income * n;
  const ratio = incomeBase > 0 ? v.amount / incomeBase : 9;
  const rp = binPoints(ratio, cf.ratio);
  add('ratio', 'Loan size vs income', rp, cf.ratio.max, rp < 0 ? 'Loan is large compared with income' : '', 'Loan is small compared with income');

  const raw = factors.reduce((s, f) => s + f.pts, 0);
  const { minRaw, maxRaw, low, high } = card.scale;
  const score = Math.round(low + Math.min(1, Math.max(0, (raw - minRaw) / (maxRaw - minRaw))) * (high - low));
  const band = bandOf(score, card);

  /* decision */
  const knock: string[] = [];
  if (v.history === 'now') knock.push('Has a loan in arrears with you right now.');
  if (v.bureau === 'writtenoff') knock.push('A previous loan was written off (credit bureau).');
  const capPct = Math.round(card.dsrCap * 100);
  if (maxInst <= 0) knock.push(agri ? `Existing debts would take more than ${capPct}% of the expected harvest income.` : `Existing repayments already take ${capPct}% of estimated income.`);
  const productMax = agri ? card.policy.productMax.agri : card.policy.productMax.trader;
  let limit = Math.floor(Math.min(v.amount, maxAmt * card.bandMult[band], productMax) / 10) * 10;
  let rec: Recommendation;
  if (knock.length) {
    rec = 'decline';
    limit = 0;
  } else if (band === 'E' || limit < card.policy.minLoan) {
    rec = 'decline';
    if (limit < card.policy.minLoan && band !== 'E') knock.push(`The affordable amount is below the US$${card.policy.minLoan} minimum.`);
    limit = 0;
  } else if (band === 'D' || F?.tampered || (useStmt && F && F.betShare > card.policy.referBetShare)) rec = 'refer';
  else rec = 'approve';
  if (rec === 'approve' && inputIssues.some((i) => i.level === 'error')) {
    rec = 'refer';
    warnings.unshift('Some inputs failed plausibility checks, so this cannot be approved until they are corrected.');
  }

  const negs = factors.filter((f) => f.neg && f.pts < f.max).sort((a, b) => b.max - b.pts - (a.max - a.pts)).slice(0, 3);
  const poss = factors.filter((f) => f.pos && f.pts > 0 && f.pts >= f.max * 0.6).sort((a, b) => b.pts - a.pts).slice(0, 3);

  const built = buildSchedule(limit > 0 ? limit : v.amount, n, r, v.fee, agri);
  const runId = fingerprint(JSON.stringify([card.version, v, rows, skipped, overrides, docFlags]));
  return {
    v, runId, version: card.version, card, agri, F, useStmt, factors, raw, score, band, rec, limit, knock, evidence, income, seasonNet, warnings, inputIssues,
    obligations, maxInst, maxAmt, negs, poss, schedule: built?.schedule ?? null, aprBps: built?.aprBps ?? null, n,
  };
}
