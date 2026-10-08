import { describe, expect, it } from 'vitest';
import { bps, csvCell } from './reports.service.js';

describe('csvCell', () => {
  it('quotes commas, quotes and line breaks', () => {
    expect(csvCell('Moyo, T')).toBe('"Moyo, T"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('a\nb')).toBe('"a\nb"');
    expect(csvCell(null)).toBe('');
  });

  it('never lets a cell become a spreadsheet formula, but keeps negative numbers', () => {
    expect(csvCell('=HYPERLINK("http://x","click")')).toBe('"\'=HYPERLINK(""http://x"",""click"")"');
    expect(csvCell('+263771234567')).toBe("'+263771234567");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('-12.50')).toBe('-12.50');
    expect(csvCell(-3)).toBe('-3');
  });
});

describe('bps', () => {
  it('rounds half up and is 0 without a book', () => {
    expect(bps(1n, 3n)).toBe(3333);
    expect(bps(2n, 3n)).toBe(6667);
    expect(bps(1n, 20_000n)).toBe(1); // 0.5 bp rounds up
    expect(bps(5n, 0n)).toBe(0);
    expect(bps(0n, 100n)).toBe(0);
  });
});
