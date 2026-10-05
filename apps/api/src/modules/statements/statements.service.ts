import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { newId, statements, withTenant, type Db, type StoredTamperFlag, type Tx } from '@lendgrid/db';
import { CATEGORY_LABEL, features, type DocFlag, type StatementFeatures, type Txn } from '@lendgrid/scoring';
import {
  STATEMENT_FLAG_LABELS, type StatementCreateRequest, type StatementDto, type StatementInsights, type StatementParseResult, type StatementSource,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { CryptoService } from '../../common/crypto.service.js';
import { DB } from '../../common/database.js';
import { ExtractorUnavailable, STATEMENT_EXTRACTOR, type StatementExtractor } from '../../common/statement-extractor.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { BorrowersService, ConsentsService } from '../borrowers/index.js';
import { FilesService } from '../files/index.js';
import type { Principal } from '../identity/index.js';

type Row = typeof statements.$inferSelect;

/** A row as stored (encrypted) with the statement. Descriptions and references are PII. */
interface StoredRow {
  date: string;
  time: string | null;
  desc: string;
  amt: string;
  bal: string | null;
  ref: string | null;
}

/** What scoring needs from the borrower's latest usable statement. */
export interface StatementForScoring {
  id: string;
  rows: Txn[];
  skipped: number;
  docFlags: DocFlag[];
}

const aad = (tenantId: string, id: string) => `${tenantId}|statements.rows|${id}`;
const usd = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
const toTxn = (r: StoredRow): Txn => ({ date: r.date, desc: r.desc, amt: Number(r.amt), bal: r.bal === null ? null : Number(r.bal) });

/** Statement findings that count against the file itself, in the form the scorecard reads. */
const docFlags = (flags: StoredTamperFlag[]): DocFlag[] => flags.filter((f) => f.code !== 'balance_discontinuity').map((f) => ({ severity: f.severity, msg: f.detail }));

function insights(f: StatementFeatures): StatementInsights {
  return {
    months: f.months,
    full_months: f.months > 2 ? f.months - 2 : f.months,
    avg_monthly_income: usd(f.avgIn),
    avg_monthly_money_in: usd(f.avgAllIn),
    income_cv: Math.round(f.cv * 1000) / 1000,
    active_days_per_month: Math.round(f.activeDays * 10) / 10,
    min_balance_ratio: f.minBalRatio === null ? null : Math.round(f.minBalRatio * 1000) / 1000,
    betting_share: Math.round(f.betShare * 1000) / 1000,
    loan_payouts: f.loanIn,
    loan_repayments: f.loanRepay,
    reversals: f.rev,
    quality: {
      level: f.quality.level, issues: f.quality.issues,
      unclassified_in_share: Math.round(f.quality.unclassifiedInShare * 1000) / 1000, top_payer_share: Math.round(f.quality.topPayerShare * 1000) / 1000,
    },
    monthly: f.monthly.map((m) => ({ month: m.month, money_in: usd(m.in), income: usd(m.income), money_out: usd(m.out) })),
    by_category: f.byCategory.map((c) => ({ category: c.category, label: CATEGORY_LABEL[c.category], count: c.count, total: usd(c.total) })),
  };
}

/**
 * Statement analysis (docs/06-SCORING.md §6). The Python service extracts rows; categorisation, balance continuity
 * and features come from packages/scoring so they match what the scorecard sees.
 */
@Injectable()
export class StatementsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(STATEMENT_EXTRACTOR) private readonly extractor: StatementExtractor,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly borrowers: BorrowersService,
    private readonly consents: ConsentsService,
  ) {}

  async create(p: Principal, borrowerId: string, body: StatementCreateRequest, meta: RequestMeta): Promise<StatementDto> {
    await this.borrowers.snapshot(p, borrowerId);
    const existing = await withTenant(this.db, p.tenantId, async (tx) => {
      // Consent gate (CLAUDE.md rule 8): checked on the server, never taken from the request.
      if (!(await this.consents.hasActiveConsent(tx, borrowerId, 'statement_analysis'))) {
        throw new AppError(409, 'CONSENT_REQUIRED', 'The borrower has not consented to statement analysis', 'Record their consent first.');
      }
      const [row] = await tx.select().from(statements).where(eq(statements.fileId, body.file_id));
      return row;
    });
    if (existing) {
      if (existing.borrowerId !== borrowerId) throw new AppError(422, 'VALIDATION_FAILED', 'File not found for this borrower');
      return this.dto(existing);
    }

    const pdf = await this.files.readUsable(p.tenantId, body.file_id, { type: 'borrower', id: borrowerId, kind: 'statement', mime: 'application/pdf' });
    let parsed: StatementParseResult;
    try {
      parsed = await this.extractor.parse(pdf, body.source_hint);
    } catch (err) {
      if (err instanceof ExtractorUnavailable) {
        throw new AppError(503, 'STATEMENT_SERVICE_UNAVAILABLE', 'Statement analysis is unavailable right now', 'Try again in a few minutes.');
      }
      throw err;
    }

    const id = newId();
    const flags: StoredTamperFlag[] = parsed.tamper_flags.map((f) => ({ code: f.code, severity: f.severity, detail: f.detail }));
    let rowsEnc: Buffer | null = null;
    let featureJson: StatementInsights | null = null;
    const rows: StoredRow[] = parsed.transactions.map((t) => ({ date: t.date, time: t.time ?? null, desc: t.description, amt: t.amount, bal: t.balance, ref: t.reference ?? null }));
    if (parsed.parse_status === 'parsed' && rows.length) {
      const f = features(rows.map(toTxn), parsed.skipped_rows, {}, docFlags(flags));
      if (f.tampered) flags.push({ code: 'balance_discontinuity', severity: 'high', detail: `Balances do not add up on ${f.breaks} rows.` });
      featureJson = insights(f);
      rowsEnc = this.crypto.encrypt(new TextEncoder().encode(JSON.stringify(rows)), aad(p.tenantId, id));
    }
    const status = parsed.parse_status === 'parsed' && rows.length ? 'parsed' : parsed.parse_status === 'unsupported' ? 'unsupported' : 'failed';

    const [row] = await withTenant(this.db, p.tenantId, async (tx) => {
      const out = await tx
        .insert(statements)
        .values({
          id, tenantId: p.tenantId, borrowerId, fileId: body.file_id, sourceHint: body.source_hint ?? null, source: parsed.source, parser: parsed.parser,
          parserVersion: parsed.parser_version, serviceVersion: parsed.service_version, parseStatus: status, currency: parsed.currency,
          periodStart: parsed.period_start, periodEnd: parsed.period_end, pages: parsed.pages, rowCount: rows.length, skippedRows: parsed.skipped_rows,
          tamperFlags: flags.map((f) => f.code), tamperDetails: flags, rowsEnc, features: featureJson as Record<string, unknown> | null,
          error: status === 'parsed' ? null : (parsed.error ?? 'No transactions could be read.').slice(0, 300), createdBy: p.userId,
        })
        .onConflictDoNothing({ target: [statements.tenantId, statements.fileId] })
        .returning();
      // A concurrent request for the same file won the race: return its analysis.
      const saved = out[0] ?? (await tx.select().from(statements).where(eq(statements.fileId, body.file_id)))[0]!;
      if (out[0]) {
        await this.audit.record(tx, {
          tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'statement.analyse', entityType: 'statement', entityId: id,
          after: { borrower_id: borrowerId, file_id: body.file_id, status, parser: parsed.parser, rows: rows.length, flags: flags.map((f) => f.code) }, meta,
        });
      }
      return [saved];
    });
    return this.dto(row!);
  }

  async list(p: Principal, borrowerId: string): Promise<StatementDto[]> {
    await this.borrowers.snapshot(p, borrowerId);
    const rows = await withTenant(this.db, p.tenantId, (tx) =>
      tx.select().from(statements).where(eq(statements.borrowerId, borrowerId)).orderBy(desc(statements.createdAt)),
    );
    return rows.map((r) => this.dto(r));
  }

  async get(p: Principal, id: string): Promise<StatementDto> {
    const [row] = await withTenant(this.db, p.tenantId, (tx) => tx.select().from(statements).where(eq(statements.id, id)));
    if (!row) throw new AppError(404, 'NOT_FOUND', 'Statement not found');
    return this.dto(row);
  }

  /**
   * Inside the caller's transaction: the borrower's latest parsed statement, if they still consent to statement
   * analysis. Used by applications at scoring time; the rows go into the score run's encrypted inputs for replay.
   */
  async latestForScoring(tx: Tx, tenantId: string, borrowerId: string): Promise<StatementForScoring | null> {
    if (!(await this.consents.hasActiveConsent(tx, borrowerId, 'statement_analysis'))) return null;
    const [row] = await tx
      .select()
      .from(statements)
      .where(and(eq(statements.borrowerId, borrowerId), eq(statements.parseStatus, 'parsed')))
      .orderBy(desc(statements.createdAt))
      .limit(1);
    if (!row?.rowsEnc) return null;
    const stored = JSON.parse(new TextDecoder().decode(this.crypto.decrypt(row.rowsEnc, aad(tenantId, row.id)))) as StoredRow[];
    return { id: row.id, rows: stored.map(toTxn), skipped: row.skippedRows, docFlags: docFlags(row.tamperDetails) };
  }

  private dto(r: Row): StatementDto {
    return {
      id: r.id, borrower_id: r.borrowerId, file_id: r.fileId, source_hint: r.sourceHint as StatementSource | null, source: r.source, parser: r.parser,
      parser_version: r.parserVersion, parse_status: r.parseStatus, currency: r.currency as 'USD' | 'ZWG' | null, period_start: r.periodStart,
      period_end: r.periodEnd, pages: r.pages, row_count: r.rowCount, skipped_rows: r.skippedRows,
      tamper_flags: r.tamperDetails.map((f) => ({ ...f, label: STATEMENT_FLAG_LABELS[f.code] ?? f.code })),
      error: r.error, insights: (r.features as StatementInsights | null) ?? null, created_by: r.createdBy, created_at: r.createdAt.toISOString(),
    };
  }
}
