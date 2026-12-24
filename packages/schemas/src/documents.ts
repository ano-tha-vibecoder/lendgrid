import { z } from 'zod';
import { Decimal } from './products.js';

/** Document kinds that can be read (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md §3). */
export const READABLE_KINDS = ['id_front', 'payslip'] as const;
export type ReadableKind = (typeof READABLE_KINDS)[number];

const Text = (max: number) => z.string().trim().max(max).nullable().catch(null);

/**
 * What a document reader returns for one file. Stateless: the reader keeps nothing. Values are read off the page as they
 * appear and may be wrong; the API only compares them with the application and shows the results to the person checking
 * the document. A field the reader could not find is null.
 */
export const DocumentReadResult = z.object({
  status: z.enum(['read', 'unreadable', 'unsupported']),
  /** Which engine read it, e.g. "tesseract-5" or "pdf-text". */
  engine: z.string().max(40),
  fields: z.object({
    full_name: Text(160),
    /** As printed; the API normalises it before comparing. */
    national_id: Text(30),
    date_of_birth: z.iso.date().nullable().catch(null),
    employer: Text(160),
    net_pay: Decimal.nullable().catch(null),
    gross_pay: Decimal.nullable().catch(null),
    pay_date: z.iso.date().nullable().catch(null),
    currency: z.enum(['USD', 'ZWG']).nullable().catch(null),
  }),
  warnings: z.array(z.string().max(200)).max(10).catch([]),
});
export type DocumentReadResult = z.infer<typeof DocumentReadResult>;
