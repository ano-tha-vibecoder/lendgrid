const harare = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Today's business date (YYYY-MM-DD) in Africa/Harare, whatever the server's time zone. */
export function todayInHarare(now: Date = new Date()): string {
  return harare.format(now);
}
