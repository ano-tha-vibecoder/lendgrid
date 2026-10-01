// Ported from LendGrid-demo/src/lib. Keep the two in step: same rules, same results.
/**
 * Scorecard settings as data. Every number the scorecard and affordability rule use lives in a versioned
 * JSON file under src/config/scorecards, so a credit committee can review, change and approve it, and any
 * past decision can be replayed on the exact version it was made with.
 */
import champion from './scorecards/expert-0.2.0.json' with { type: 'json' };
import draft from './scorecards/expert-0.3.0-draft.json' with { type: 'json' };

export type Cmp = 'lt' | 'le' | 'gt' | 'ge';
export interface Bin {
  when: Cmp;
  at: number;
  pts: number;
}
/** Bins are checked in order; the first that matches gives the points, otherwise `else`. */
export interface BinnedFactor {
  max: number;
  bins: Bin[];
  else: number;
}
type Choice<K extends string> = { max: number } & Record<K, number>;

export type SectorKey = 'veg' | 'grocery' | 'clothing' | 'salon' | 'food' | 'hardware' | 'transport';
export type BandKey = 'A' | 'B' | 'C' | 'D' | 'E';

export interface ScorecardConfig {
  version: string;
  status: 'champion' | 'draft' | 'retired';
  approved: string | null;
  effective: string | null;
  notes: string;
  dsrCap: number;
  sectorMargins: Record<SectorKey, number>;
  income: { statementStrong: number; statementWeak: number; field: number; claim: number; claimHaircut: number };
  factors: {
    tenure: BinnedFactor;
    premises: Choice<'mobile' | 'stall' | 'rented' | 'owned'>;
    contract: Choice<'yes' | 'no'>;
    cv: BinnedFactor;
    cvAgri: number;
    cvNoStatement: number;
    activeDays: BinnedFactor;
    activeDaysNoStatement: number;
    minBal: BinnedFactor;
    minBalUnknown: number;
    minBalNoStatement: number;
    betting: BinnedFactor;
    loanApp: { max: number; reversed: number; regular: number; regularMin: number; none: number };
    history: Choice<'none' | 'one' | 'two' | 'past' | 'now'>;
    bureau: Choice<'nofile' | 'clean' | 'adverse' | 'writtenoff'>;
    support: Choice<'none' | 'guarantor' | 'group'>;
    mukando: Choice<'yes' | 'no'>;
    officerMax: number;
    ratio: BinnedFactor;
  };
  scale: { minRaw: number; maxRaw: number; low: number; high: number };
  bands: Record<'A' | 'B' | 'C' | 'D', number>;
  bandMult: Record<BandKey, number>;
  policy: { productMax: { trader: number; agri: number }; minLoan: number; referBetShare: number };
}

export function binPoints(value: number, f: BinnedFactor): number {
  for (const b of f.bins) {
    const hit = b.when === 'lt' ? value < b.at : b.when === 'le' ? value <= b.at : b.when === 'gt' ? value > b.at : value >= b.at;
    if (hit) return b.pts;
  }
  return f.else;
}

const values = (o: object) => Object.entries(o).filter(([k]) => k !== 'max').map(([, v]) => v as number);
const binned = (f: BinnedFactor) => [...f.bins.map((b) => b.pts), f.else];

/** Lowest and highest raw totals a trader can reach under this config (the score scale's ends). */
export function rawRange(c: ScorecardConfig): { min: number; max: number } {
  const f = c.factors;
  const parts: number[][] = [
    binned(f.tenure), values(f.premises), binned(f.cv), binned(f.activeDays), binned(f.minBal), binned(f.betting),
    [f.loanApp.reversed, f.loanApp.regular, f.loanApp.none], values(f.history), values(f.bureau), values(f.support), values(f.mukando),
    [0, f.officerMax], binned(f.ratio),
  ];
  return { min: parts.reduce((s, p) => s + Math.min(...p), 0), max: parts.reduce((s, p) => s + Math.max(...p), 0) };
}

/** Structural checks a config must pass before it can be loaded. Returns problems; empty means valid. */
export function validateConfig(c: ScorecardConfig): string[] {
  const out: string[] = [];
  if (!/^expert-\d+\.\d+\.\d+/.test(c.version)) out.push('version must look like expert-X.Y.Z');
  if (!(c.dsrCap > 0 && c.dsrCap <= 0.5)) out.push('dsrCap must be above 0 and at most 0.5');
  for (const [k, m] of Object.entries(c.sectorMargins)) if (!(m > 0 && m < 1)) out.push(`sector margin ${k} must be between 0 and 1`);
  const w = c.income;
  if (!(w.claimHaircut >= 0 && w.claimHaircut < 1)) out.push('claimHaircut must be in [0, 1)');
  if ([w.statementStrong, w.statementWeak, w.field, w.claim].some((x) => !(x >= 0))) out.push('income weights must be non-negative');
  if (!(c.bands.A > c.bands.B && c.bands.B > c.bands.C && c.bands.C > c.bands.D)) out.push('band cut-offs must fall from A to D');
  const r = rawRange(c);
  if (r.min !== c.scale.minRaw || r.max !== c.scale.maxRaw) out.push(`scale must match the factors: raw ${r.min} to ${r.max}`);
  if (c.bandMult.E !== 0) out.push('band E must lend nothing');
  return out;
}

export const SCORECARDS: Record<string, ScorecardConfig> = Object.fromEntries(
  [champion, draft].map((c) => [c.version, c as ScorecardConfig]),
);
export const CHAMPION: ScorecardConfig = champion as ScorecardConfig;

for (const c of Object.values(SCORECARDS)) {
  const problems = validateConfig(c);
  if (problems.length) throw new Error(`Scorecard ${c.version} is invalid: ${problems.join('; ')}`);
}
