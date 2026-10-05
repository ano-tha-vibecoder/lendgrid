import { StatementParseResult } from '@lendgrid/schemas';

export const STATEMENT_EXTRACTOR = Symbol('STATEMENT_EXTRACTOR');

/** Reads a statement PDF into rows. Implemented by the Python service (services/scoring); stateless. */
export interface StatementExtractor {
  parse(pdf: Buffer, sourceHint?: string): Promise<StatementParseResult>;
}

/** The service could not be reached or answered with an error. Nothing is stored; the officer can retry. */
export class ExtractorUnavailable extends Error {}

export class HttpStatementExtractor implements StatementExtractor {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs = 60_000,
  ) {}

  async parse(pdf: Buffer, sourceHint?: string): Promise<StatementParseResult> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/v1/statements/parse`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/pdf',
          ...(sourceHint ? { 'X-Source-Hint': sourceHint } : {}),
        },
        body: new Uint8Array(pdf),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new ExtractorUnavailable('Statement service unreachable');
    }
    if (!res.ok) throw new ExtractorUnavailable(`Statement service answered ${res.status}`);
    const parsed = StatementParseResult.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new ExtractorUnavailable('Statement service sent an unexpected response');
    return parsed.data;
  }
}

/** No service configured (SCORING_URL unset). */
export class UnconfiguredExtractor implements StatementExtractor {
  async parse(): Promise<StatementParseResult> {
    throw new ExtractorUnavailable('SCORING_URL is not configured');
  }
}
