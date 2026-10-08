import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { OfferKeyFacts } from '@lendgrid/schemas';

/**
 * Wording version of the loan agreement. DRAFT pending legal review (like the consent text): bump it whenever
 * the text changes, and keep old versions reproducible for loans already signed under them.
 */
export const CONTRACT_VERSION = 'loan-agreement-en-2026-10-draft1';

export interface ContractInput {
  lender: string;
  loanNumber: string;
  borrower: { name: string; nationalId: string | null; address: string | null; phone: string | null };
  product: string;
  currency: 'USD' | 'ZWG';
  term: number;
  termUnit: string;
  facts: OfferKeyFacts;
  acceptedAt: Date;
  acceptedVia: string;
}

const money = (currency: string, d: string) => `${currency === 'USD' ? 'US$' : 'ZWG '}${Number(d).toLocaleString('en-ZW', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Renders the agreement from the frozen offer. Deterministic for the same input (no current-time reads). */
export async function renderContract(c: ContractInput): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Loan agreement ${c.loanNumber}`);
  pdf.setProducer('LendGrid');
  pdf.setCreator(CONTRACT_VERSION);
  pdf.setCreationDate(c.acceptedAt);
  pdf.setModificationDate(c.acceptedAt);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage([595, 842]);
  let y = 790;
  const m = (s: string) => money(c.currency, s);

  const line = (text: string, opts: { font?: PDFFont; size?: number; gap?: number; x?: number } = {}) => {
    if (y < 70) {
      page = pdf.addPage([595, 842]);
      y = 790;
    }
    page.drawText(text, { x: opts.x ?? 50, y, size: opts.size ?? 10, font: opts.font ?? regular, color: rgb(0.1, 0.1, 0.1) });
    y -= opts.gap ?? 15;
  };
  const wrap = (text: string, width = 95) => {
    const words = text.split(' ');
    let cur = '';
    for (const w of words) {
      if ((cur + ' ' + w).trim().length > width) {
        line(cur);
        cur = w;
      } else cur = `${cur} ${w}`.trim();
    }
    if (cur) line(cur);
  };

  line('LOAN AGREEMENT', { font: bold, size: 16, gap: 20 });
  line(`DRAFT WORDING PENDING LEGAL REVIEW (${CONTRACT_VERSION})`, { size: 8, gap: 22 });
  line(`Loan number: ${c.loanNumber}`, { font: bold });
  line(`Lender: ${c.lender}`);
  line(`Borrower: ${c.borrower.name}`);
  if (c.borrower.nationalId) line(`National ID: ${c.borrower.nationalId}`);
  if (c.borrower.address) line(`Address: ${c.borrower.address}`);
  if (c.borrower.phone) line(`Mobile: ${c.borrower.phone}`);
  line(`Product: ${c.product}`, { gap: 22 });

  line('1. Key facts', { font: bold, size: 12, gap: 18 });
  const f = c.facts;
  const facts: [string, string][] = [
    ['Amount borrowed', m(f.principal)],
    ['Amount paid to you', m(f.net_disbursed)],
    ['Term', `${c.term} ${c.termUnit}${c.term === 1 ? '' : 's'}, ${f.installments.length} payment${f.installments.length === 1 ? '' : 's'}`],
    ['Total interest', m(f.totals.interest)],
    ['Total fees', m(f.totals.fees)],
    ['Total to repay', m(f.totals.repayable)],
    ['Cost of the loan (interest + fees)', m(f.total_cost)],
    ['Annual percentage rate (APR)', `${(f.apr_bps / 100).toFixed(2)}%`],
  ];
  for (const [k, v] of facts) {
    page.drawText(k, { x: 60, y, size: 10, font: regular });
    page.drawText(v, { x: 330, y, size: 10, font: bold });
    y -= 15;
  }
  y -= 8;
  for (const fee of f.fees) line(`Fee ${fee.code}: ${m(fee.amount)} (${fee.timing.replace(/_/g, ' ')})`, { x: 60 });
  y -= 6;

  line('2. Repayment schedule', { font: bold, size: 12, gap: 18 });
  line(`Dates assume the money is paid out on ${f.expected_disbursement_date}. If it is paid out on a later day, the schedule starts from that day: the amounts stay the same and every due date moves with it.`, { size: 8 });
  y -= 4;
  drawRow(page, y, bold, ['#', 'Due', 'Principal', 'Interest', 'Fees', 'Total']);
  y -= 14;
  for (const i of f.installments) {
    if (y < 70) {
      page = pdf.addPage([595, 842]);
      y = 790;
    }
    drawRow(page, y, regular, [String(i.seq), i.due_on, m(i.principal), m(i.interest), m(i.fee), m(i.total)]);
    y -= 13;
  }
  y -= 10;

  line('3. Terms', { font: bold, size: 12, gap: 18 });
  for (const t of [
    'You agree to repay the total shown above on the dates in the schedule, using the loan number as the payment reference.',
    'Payments are applied first to penalties, then fees, then interest, then the amount borrowed.',
    'If a payment is late, the late-payment charges in the product terms apply. You can repay early at any time; ask for a settlement quote.',
    'You may cancel within the cooling-off period stated by the lender by repaying the amount paid to you.',
    'Your data is processed under the consents you gave. You can ask for a copy of this agreement at any time.',
  ]) wrap(`- ${t}`);
  y -= 10;
  line('4. Acceptance', { font: bold, size: 12, gap: 18 });
  wrap(
    `The borrower accepted these terms on ${c.acceptedAt.toISOString().replace('T', ' ').slice(0, 19)} UTC by entering the one-time code sent to their mobile number (${c.acceptedVia}).`,
  );
  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

function drawRow(page: PDFPage, y: number, font: PDFFont, cells: string[]) {
  const xs = [55, 80, 160, 260, 350, 440];
  cells.forEach((cell, i) => page.drawText(cell, { x: xs[i]!, y, size: 9, font }));
}
