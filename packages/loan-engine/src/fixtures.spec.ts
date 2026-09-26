import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, toDecimalString } from '@lendgrid/money';
import { generateSchedule, type FeeRule, type ScheduleInput } from './schedule.js';
import { scheduleAPR } from './apr.js';

/** Runs every partner schedule in docs/fixtures/partner-schedules (format: see README there). */
const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/fixtures/partner-schedules');

interface FixtureFee {
  code: string;
  type: 'percent' | 'fixed';
  valueBps?: number;
  amount?: string;
  timing: FeeRule['timing'];
}

interface Fixture {
  description: string;
  /** Schedule input as JSON; generateSchedule validates it at runtime. */
  input: { principal: string; currency: string; fees?: FixtureFee[] } & Record<string, unknown>;
  expected: {
    netDisbursed?: string;
    installments: { dueOn: string; principal: string; interest: string; fee: string; total: string }[];
    aprBps?: number | null;
  };
}

const files = existsSync(FIXTURE_DIR) ? readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.json')) : [];

function toInput(f: Fixture): ScheduleInput {
  const { principal, currency, fees, ...rest } = f.input;
  return {
    ...rest,
    principal: parse(principal, currency),
    fees: (fees ?? []).map((fee): FeeRule =>
      fee.type === 'percent'
        ? { code: fee.code, type: 'percent', valueBps: fee.valueBps!, timing: fee.timing }
        : { code: fee.code, type: 'fixed', amountMinor: parse(fee.amount!, currency).amountMinor, timing: fee.timing },
    ),
  } as unknown as ScheduleInput;
}

describe('partner schedule fixtures', () => {
  if (files.length === 0) it.todo('reproduce partner schedules: add fixtures to docs/fixtures/partner-schedules');

  for (const file of files) {
    const fixture = JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf8')) as Fixture;
    it(`${file}: ${fixture.description}`, () => {
      const s = generateSchedule(toInput(fixture));
      expect(
        s.installments.map((i) => ({
          dueOn: i.dueOn,
          principal: toDecimalString(i.principalDue),
          interest: toDecimalString(i.interestDue),
          fee: toDecimalString(i.feeDue),
          total: toDecimalString(i.totalDue),
        })),
      ).toEqual(fixture.expected.installments);
      if (fixture.expected.netDisbursed) expect(toDecimalString(s.netDisbursed)).toBe(fixture.expected.netDisbursed);
      if (fixture.expected.aprBps != null) expect(scheduleAPR(s)).toBe(fixture.expected.aprBps);
    });
  }
});
