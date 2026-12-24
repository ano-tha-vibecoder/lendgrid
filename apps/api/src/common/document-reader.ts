import { DocumentReadResult, type ReadableKind } from '@lendgrid/schemas';

export const DOCUMENT_READER = Symbol('DOCUMENT_READER');

/**
 * Reads fields off an ID or payslip (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md §3). Swappable: the default sends the
 * file to LendGrid's own Python service (services/scoring), which reads it with Tesseract and keeps nothing, so ID images
 * never leave LendGrid's servers. A hosted provider can be added as another implementation, configured from environment
 * variables (never a committed key). Implementations must not store, cache or log the file or the values read.
 */
export interface DocumentReader {
  read(file: Buffer, mime: string, kind: ReadableKind): Promise<DocumentReadResult>;
}

/** The reader could not be reached or answered with an error. Nothing is stored; the officer can retry. */
export class ReaderUnavailable extends Error {}

export class HttpDocumentReader implements DocumentReader {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs = 60_000,
  ) {}

  async read(file: Buffer, mime: string, kind: ReadableKind): Promise<DocumentReadResult> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/v1/documents/read`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': mime, 'X-Document-Kind': kind },
        body: new Uint8Array(file),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new ReaderUnavailable('Document reading service unreachable');
    }
    if (!res.ok) throw new ReaderUnavailable(`Document reading service answered ${res.status}`);
    const parsed = DocumentReadResult.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new ReaderUnavailable('Document reading service sent an unexpected response');
    return parsed.data;
  }
}

/** No reader configured (SCORING_URL unset, or DOCUMENT_READER=none). */
export class UnconfiguredReader implements DocumentReader {
  async read(): Promise<DocumentReadResult> {
    throw new ReaderUnavailable('Document reading is not configured');
  }
}
