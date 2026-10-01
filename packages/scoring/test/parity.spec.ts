/**
 * Parity with the prototype (LendGrid-demo): the same four sample borrowers must score exactly the same
 * here as they do there (LendGrid-demo/test/scoring.spec.ts). If this fails, the two copies have drifted.
 */
import { describe, expect, it } from 'vitest';
import { assess, BLANK_APPLICANT, CHAMPION, SCORECARDS, validateConfig, whatIf, generateStatement, type Applicant, type StatementProfile } from '../src/index.js';

const base: Applicant = { ...BLANK_APPLICANT, checks: [3, 3, 3, 3, 3], amount: 200, term: 4, rate: 4, fee: 3 };
const SAMPLES: { key: string; applicant: Applicant; statement: StatementProfile; expected: [number, string, string, number] }[] = [
  {
    key: 'chiedza',
    applicant: { ...base, name: 'Chiedza Mutasa', loc: 'Mbare Musika, Harare', sector: 'veg', tenure: 38, premises: 'stall', daily: 45, days: 26, stock: 250, claim: 350, history: 'one', support: 'group', mukando: 'yes', checks: [4, 3, 5, 3, 4], amount: 300, term: 4 },
    statement: { seed: 11, inDays: 0.85, inMin: 6, inMax: 28, perDay: [1, 4], supplierWk: [90, 140], betting: 0, loanApp: false, reversals: 0, start: 60 },
    expected: [734, 'A', 'approve', 300],
  },
  {
    key: 'tatenda',
    applicant: { ...base, name: 'Tatenda Chikomo', loc: 'Unit L, Chitungwiza', sector: 'salon', tenure: 20, premises: 'rented', daily: 60, days: 24, stock: 120, claim: 700, oblig: 60, bureau: 'clean', support: 'guarantor', checks: [4, 4, 4, 3, 5], amount: 1200, term: 6 },
    statement: { seed: 23, inDays: 0.8, inMin: 5, inMax: 22, perDay: [2, 6], supplierWk: [40, 70], betting: 0.01, loanApp: true, reversals: 0, start: 90 },
    expected: [691, 'B', 'approve', 1090],
  },
  {
    key: 'tendai',
    applicant: { ...base, name: 'Tendai Moyo', loc: 'Gokwe South', product: 'agri', crop: 'tobacco', years: 12, ha: 1.5, yield: 1800, price: 2.2, costs: 900, contract: 'yes', informal: 15, history: 'one', support: 'group', mukando: 'yes', checks: [4, 3, 4, 2, 4], amount: 600, term: 7, rate: 3 },
    statement: { seed: 37, farmer: true, start: 30 },
    expected: [692, 'B', 'approve', 600],
  },
  {
    key: 'farai',
    applicant: { ...base, name: 'Farai Ncube', loc: 'Harare CBD, 4th St', sector: 'clothing', tenure: 8, premises: 'mobile', daily: 80, days: 26, stock: 300, claim: 900, oblig: 110, informal: 40, history: 'past', bureau: 'adverse', checks: [2, 1, 2, 2, 3], amount: 1000, term: 6 },
    statement: { seed: 51, inDays: 0.55, inMin: 4, inMax: 20, perDay: [1, 3], supplierWk: [30, 60], betting: 0.28, loanApp: true, reversals: 3, start: 20 },
    expected: [440, 'E', 'decline', 0],
  },
];

describe('parity with the prototype', () => {
  for (const s of SAMPLES)
    it(s.key, () => {
      const a = assess(s.applicant, generateStatement(s.statement));
      expect([a.score, a.band, a.rec, a.limit]).toEqual(s.expected);
    });

  it('settings are valid and the champion is expert-0.2.0', () => {
    expect(CHAMPION.version).toBe('expert-0.2.0');
    for (const c of Object.values(SCORECARDS)) expect(validateConfig(c)).toEqual([]);
  });

  it('what-if suggestions re-score to a better outcome', () => {
    const s = SAMPLES[3]!;
    const rows = generateStatement(s.statement);
    const a = assess(s.applicant, rows);
    for (const w of whatIf(a, rows)) expect(w.rec !== 'decline' || w.limit > a.limit).toBe(true);
  });
});
