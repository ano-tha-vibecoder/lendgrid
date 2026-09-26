/**
 * Business-date helpers. Business dates are ISO `YYYY-MM-DD` strings with no time or zone
 * (they are interpreted in the tenant's zone, Africa/Harare, by the caller).
 * All arithmetic is done on UTC midnights so DST and host time zone cannot shift a date.
 */
export type BusinessDate = string;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

export function parseDate(date: BusinessDate): Date {
  const m = DATE_RE.exec(date);
  if (!m) throw new RangeError(`Invalid business date: "${date}"`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (formatDate(d) !== date) throw new RangeError(`Invalid business date: "${date}"`);
  return d;
}

export function formatDate(d: Date): BusinessDate {
  return d.toISOString().slice(0, 10);
}

export function addDays(date: BusinessDate, days: number): BusinessDate {
  return formatDate(new Date(parseDate(date).getTime() + days * MS_PER_DAY));
}

/** Adds calendar months, clamping to the last day of the target month (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(date: BusinessDate, months: number): BusinessDate {
  const d = parseDate(date);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return formatDate(new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay))));
}

/** Whole days from `from` to `to` (negative if `to` is earlier). */
export function daysBetween(from: BusinessDate, to: BusinessDate): number {
  return Math.round((parseDate(to).getTime() - parseDate(from).getTime()) / MS_PER_DAY);
}
