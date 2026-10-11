/**
 * RFC 4180-ish CSV reading for uploads (payment imports, loan-book imports): commas, double-quoted fields with ""
 * escapes, CRLF or LF, a leading UTF-8 BOM (Excel's "CSV UTF-8") ignored. Blank lines are skipped; each record keeps
 * its 1-based line number in the file so reports can point at it.
 */
export function parseCsvRecords(text: string): { line: number; fields: string[] }[] {
  const records: { line: number; fields: string[] }[] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  let line = 1;
  let start = 1;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const end = () => {
    record.push(field);
    field = '';
    if (record.some((f) => f.trim())) records.push({ line: start, fields: record });
    record = [];
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else { if (ch === '\n') line++; field += ch; }
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { record.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      end();
      line++;
      start = line;
    } else field += ch;
  }
  end();
  return records;
}

/** Header cell → snake_case key: "Legacy Loan Number" → legacy_loan_number. */
export const csvKey = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, '_');

/** A spreadsheet-safe CSV cell: quoted when needed, and never read as a formula (CSV injection). */
export function csvCell(v: string | number | bigint | null | undefined): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
