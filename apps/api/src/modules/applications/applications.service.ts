import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { applicationDocuments, applications, FILE_KINDS, fraudChecks, fraudReviews, newId, withTenant, type Db, type Tx } from '@lendgrid/db';
import { money, parse, toDecimalString } from '@lendgrid/money';
import {
  APPLICATION_FORM_VERSION, DECLINE_REASONS, ScoreRunRequest, type ApplicationCreateRequest, type ApplicationDecisionRequest, type ApplicationDto,
  type ApplicationListQuery, type ApplicationPatchRequest, type FraudCheckDto, type FraudReportDto, type FraudReportQuery, type FraudReviewRequest, type FraudStatus, type ApplicationSignoffRequest, type ApplicationSummaryDto, type DeclineReason,
  type DocumentReadingDto, type DocumentReviewRequest, type InstantDecisionDto, type ProductDto, READABLE_KINDS, type ReadableKind, type ReplayDto,
} from '@lendgrid/schemas';
import { addDays, addMonths } from '@lendgrid/loan-engine';
import { DEFAULT_POLICY_RULES, ScorecardCurrencyError, scorecardLoan, type Facts, type PolicyRule } from '@lendgrid/scoring';
import { AppError } from '../../common/app-error.js';
import { CryptoService } from '../../common/crypto.service.js';
import { DOCUMENT_READER, ReaderUnavailable, type DocumentReader } from '../../common/document-reader.js';
import { todayInHarare } from '../../common/business-date.js';
import { DB } from '../../common/database.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { BorrowersService, ConsentsService } from '../borrowers/index.js';
import { DecisioningService, type ScoreRunDto } from '../decisioning/index.js';
import { fileUsable, FilesService } from '../files/index.js';
import { approvalLimit, hasPermission, userNames, type Principal } from '../identity/index.js';
import { StatementsService } from '../statements/index.js';
import { ProductsService } from '../products/index.js';
import { buildReading, identifyingFields, readingHasMismatch, readingOtherBorrowers, type StoredReading } from './document-reading.js';
import { INSTANT_DECISION_VERSION, instantDecision, type InstantOutcome } from './instant-decision.js';
import { evaluateFraud, FRAUD_RULES_VERSION, NEARBY_DEGREES, sameFlags, type FraudCode, type FraudFacts, type FraudFlag, type FraudRelated } from './fraud-rules.js';

type Row = typeof applications.$inferSelect;

const notFound = () => new AppError(404, 'NOT_FOUND', 'Application not found');
const invalidState = (row: Row, action: string) =>
  new AppError(409, 'INVALID_STATE', `Cannot ${action} an application that is ${row.state.toLowerCase().replace('_', ' ')}`);
const makerChecker = (what: string) => new AppError(403, 'MAKER_CHECKER', `You captured this application`, `Another staff member must ${what}.`);
export const applicationEtag = (r: { id: string; revision: number }) => `W/"${r.id}:${r.revision}"`;
const KNOWN_KINDS = new Set<string>(FILE_KINDS);
/** Submitted and not yet final: fraud checks can run and be reviewed only in these states. */
const CHECKABLE_STATES = ['SUBMITTED', 'IN_VERIFICATION', 'IN_REVIEW', 'REFERRED'] as const;
const MAX_RELATED = 20;
const fraudConfirmed = () =>
  new AppError(422, 'FRAUD_CONFIRMED', 'A reviewer confirmed fraud on this application', 'It cannot be approved. Decline it with the reason "suspected fraud".');

const readingAad = (tenantId: string, documentId: string) => `${tenantId}|application_documents.reading_fields|${documentId}`;
type DocRow = typeof applicationDocuments.$inferSelect;
/** A reading counts while it belongs to the file on the checklist (or no file has been chosen yet). */
const currentReading = (d: DocRow) => d.readingStatus !== null && (d.fileId === null || d.fileId === d.readingFileId);

type FraudState = { check: typeof fraudChecks.$inferSelect | null; review: typeof fraudReviews.$inferSelect | null; confirmed: boolean };
function fraudStatus(f: FraudState | undefined): FraudStatus {
  if (!f?.check) return f?.confirmed ? 'confirmed' : 'not_checked';
  if (f.confirmed) return 'confirmed';
  if (f.check.outcome === 'clear') return 'clear';
  return f.review ? 'cleared' : 'pending_review';
}

type StoredPolicyResult = { outcome: 'pass' | 'refer' | 'decline'; results: { id: string; fired: boolean; outcome: 'refer' | 'decline'; reason: string; values: Record<string, string | number | boolean | null> }[] };
function policyDto(raw: unknown): NonNullable<ApplicationDto['score']>['policy'] {
  if (!raw) return null;
  const r = raw as StoredPolicyResult;
  return {
    outcome: r.outcome,
    rules: r.results.map((x) => ({ ...x, reason_text: DECLINE_REASONS[x.reason as DeclineReason] ?? x.reason })),
  };
}

function readingDto(d: DocRow, names: Map<string, string>): DocumentReadingDto | null {
  if (!d.readingStatus || !d.readAt) return null;
  const r = d.reading as Partial<StoredReading> | null;
  return {
    status: d.readingStatus, provider: r?.engine ?? 'unknown', stale: !currentReading(d),
    checks: Array.isArray(r?.checks) ? r.checks : [], payslip: r?.payslip ?? null,
    read_by: d.readBy ? (names.get(d.readBy) ?? null) : null, read_at: d.readAt.toISOString(),
  };
}

/** Approximate last repayment date if disbursed on `from` (calendar arithmetic only, via loan-engine dates). */
function maturity(from: string, term: number, unit: 'day' | 'week' | 'month'): string {
  return unit === 'month' ? addMonths(from, term) : addDays(from, unit === 'week' ? term * 7 : term);
}

/** Whole years of age on `date` for someone born on `dob` (both YYYY-MM-DD). */
export function ageOn(dob: string, date: string): number {
  const years = Number(date.slice(0, 4)) - Number(dob.slice(0, 4));
  return date.slice(5) < dob.slice(5) ? years - 1 : years;
}

/**
 * Origination (docs/03-ARCHITECTURE.md §5.4): DRAFT → SUBMITTED → IN_VERIFICATION → IN_REVIEW → APPROVED | DECLINED | REFERRED,
 * plus WITHDRAWN. Each transition is an explicit command with guards and an audit record; the database refuses any
 * other transition and freezes terms after submission. The person who captured an application never verifies or decides it.
 */
@Injectable()
export class ApplicationsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly borrowers: BorrowersService,
    private readonly consents: ConsentsService,
    private readonly files: FilesService,
    private readonly products: ProductsService,
    private readonly decisioning: DecisioningService,
    private readonly statements: StatementsService,
    private readonly crypto: CryptoService,
    @Inject(DOCUMENT_READER) private readonly reader: DocumentReader,
  ) {}

  async create(p: Principal, body: ApplicationCreateRequest, meta: RequestMeta, opts: { id?: string; source?: 'field' | 'branch' } = {}): Promise<ApplicationDto & { replayed?: boolean }> {
    const id = opts.id ?? newId();
    const borrower = await this.borrowers.snapshot(p, body.borrower_id);
    const product = await this.products.get(p, body.product_id);
    if (product.status !== 'active') throw new AppError(422, 'PRODUCT_NOT_ACTIVE', 'This product is not available for new loans');
    const amountMinor = this.checkLimits(product, body.amount, body.term);
    const replayed = await withTenant(this.db, p.tenantId, async (tx) => {
      if (opts.id) {
        const [existing] = await tx.select({ officerId: applications.officerId }).from(applications).where(eq(applications.id, opts.id));
        if (existing?.officerId === p.userId) return true;
        if (existing) throw new AppError(409, 'VALIDATION_FAILED', 'This id is already used by another record');
      }
      await tx.insert(applications).values({
        id, tenantId: p.tenantId, branchId: borrower.branchId, borrowerId: borrower.id, productId: product.id, officerId: p.userId,
        currency: product.currency, requestedAmountMinor: amountMinor, requestedTerm: body.term, purpose: body.purpose, data: body.form,
        formVersion: APPLICATION_FORM_VERSION, source: opts.source ?? 'branch',
      });
      await this.record(tx, p, 'application.create', id, meta, { product: `${product.code} v${product.version}`, amount: body.amount, term: body.term });
      return false;
    });
    return { ...(await this.get(p, id)), ...(replayed ? { replayed: true } : {}) };
  }

  async patch(p: Principal, id: string, body: ApplicationPatchRequest, ifMatch: string | undefined, meta: RequestMeta): Promise<ApplicationDto> {
    if (!ifMatch) throw new AppError(428, 'PRECONDITION_REQUIRED', 'If-Match header required', 'Send the ETag from your last read of this application.');
    const row = await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id));
    if (row.state !== 'DRAFT') throw invalidState(row, 'edit');
    if (ifMatch !== applicationEtag(row)) throw new AppError(412, 'PRECONDITION_FAILED', 'This application changed since you loaded it', 'Reload it, then make your change again.');
    const product = await this.products.get(p, row.productId);
    const amount = body.amount ?? toDecimalString(money(row.requestedAmountMinor, row.currency));
    const amountMinor = this.checkLimits(product, amount, body.term ?? row.requestedTerm);
    await withTenant(this.db, p.tenantId, async (tx) => {
      const updated = await tx
        .update(applications)
        .set({
          requestedAmountMinor: amountMinor, requestedTerm: body.term ?? row.requestedTerm, purpose: body.purpose ?? row.purpose,
          data: body.form ?? row.data, revision: row.revision + 1,
        })
        .where(and(eq(applications.id, id), eq(applications.revision, row.revision)))
        .returning({ id: applications.id });
      if (!updated.length) throw new AppError(412, 'PRECONDITION_FAILED', 'This application changed since you loaded it');
      await this.record(tx, p, 'application.update', id, meta, { fields: Object.keys(body) });
    });
    return this.get(p, id);
  }

  /** DRAFT → SUBMITTED: needs processing consent, a borrower not failed at KYC, a live product; builds the document checklist. */
  async submit(p: Principal, id: string, meta: RequestMeta): Promise<ApplicationDto> {
    const row = await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id));
    if (row.state !== 'DRAFT') throw invalidState(row, 'submit');
    const product = await this.products.get(p, row.productId);
    if (product.status !== 'active') throw new AppError(422, 'PRODUCT_NOT_ACTIVE', 'This product version is no longer available', 'Start a new application on the current version.');
    const borrower = await this.borrowers.snapshot(p, row.borrowerId);
    if (borrower.kycStatus === 'failed') throw new AppError(422, 'NOT_READY', 'The borrower failed KYC');
    const required = (product.policy.required_documents ?? []).filter((k) => KNOWN_KINDS.has(k));
    await withTenant(this.db, p.tenantId, async (tx) => {
      const current = await this.load(tx, id, true);
      if (current.state !== 'DRAFT') throw invalidState(current, 'submit');
      if (!(await this.consents.hasActiveConsent(tx, row.borrowerId, 'data_processing'))) {
        throw new AppError(422, 'CONSENT_REQUIRED', 'The borrower has not consented to processing their information', 'Record consent on the borrower first.');
      }
      const latest = await this.latestFiles(tx, row.borrowerId);
      if (required.length) {
        await tx
          .insert(applicationDocuments)
          .values(required.map((kind) => ({ id: newId(), tenantId: p.tenantId, applicationId: id, kind, fileId: latest.get(kind) ?? null })))
          .onConflictDoNothing();
      }
      await tx.update(applications).set({ state: 'SUBMITTED', submittedAt: new Date() }).where(eq(applications.id, id));
      await this.record(tx, p, 'application.submit', id, meta, { required_documents: required });
      await this.runFraudCheckIn(tx, p, current, 'submit', meta);
    });
    return this.get(p, id);
  }

  /** SUBMITTED → IN_VERIFICATION, by someone other than the officer. */
  async startVerification(p: Principal, id: string, meta: RequestMeta): Promise<ApplicationDto> {
    await this.transition(p, id, meta, 'SUBMITTED', 'IN_VERIFICATION', 'application.verification.start', 'verify it');
    return this.get(p, id);
  }

  async reviewDocument(p: Principal, id: string, documentId: string, body: DocumentReviewRequest, meta: RequestMeta): Promise<ApplicationDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id, true);
      if (row.state !== 'IN_VERIFICATION') throw invalidState(row, 'review documents for');
      if (row.officerId === p.userId) throw makerChecker('check the documents');
      const [doc] = await tx.select().from(applicationDocuments).where(and(eq(applicationDocuments.id, documentId), eq(applicationDocuments.applicationId, id)));
      if (!doc) throw new AppError(404, 'NOT_FOUND', 'Document not found');
      let fileId = body.file_id ?? (await this.latestFiles(tx, row.borrowerId)).get(doc.kind) ?? null;
      if (body.file_id) await this.files.assertUsableFor(tx, body.file_id, 'borrower', row.borrowerId);
      if (body.status === 'verified' && !fileId) throw new AppError(422, 'NOT_READY', `No ${doc.kind.replace('_', ' ')} has been uploaded for this borrower`);
      fileId ??= doc.fileId;
      await tx
        .update(applicationDocuments)
        .set({ status: body.status, fileId, note: body.note, verifiedBy: p.userId, verifiedAt: new Date() })
        .where(eq(applicationDocuments.id, documentId));
      await this.record(tx, p, `application.document.${body.status}`, id, meta, { kind: doc.kind });
    });
    return this.get(p, id);
  }

  /**
   * Reads an ID (front) or payslip on the checklist and compares it with the application (docs/11 §3). Only while
   * verifying, never by the capturing officer. The reading helps the person checking the document: it never verifies,
   * rejects or declines anything. The file is read into memory and sent to the reader, which keeps nothing; no copy of
   * the image is made. The values read that identify the borrower are stored encrypted only, and never logged.
   */
  async readDocument(p: Principal, id: string, documentId: string, meta: RequestMeta): Promise<ApplicationDto> {
    const { row, doc, file } = await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id);
      if (row.state !== 'IN_VERIFICATION') throw invalidState(row, 'read documents for');
      if (row.officerId === p.userId) throw makerChecker('check the documents');
      const [doc] = await tx.select().from(applicationDocuments).where(and(eq(applicationDocuments.id, documentId), eq(applicationDocuments.applicationId, id)));
      if (!doc) throw new AppError(404, 'NOT_FOUND', 'Document not found');
      if (!(READABLE_KINDS as readonly string[]).includes(doc.kind)) {
        throw new AppError(422, 'NOT_READABLE', `A ${doc.kind.replace('_', ' ')} cannot be read automatically`, 'Only the front of an ID and payslips can be read.');
      }
      const fileId = doc.fileId ?? (await this.latestFiles(tx, row.borrowerId)).get(doc.kind) ?? null;
      if (!fileId) throw new AppError(422, 'NOT_READY', `No ${doc.kind.replace('_', ' ')} has been uploaded for this borrower`);
      const file = (await this.files.listFor(tx, 'borrower', row.borrowerId)).find((f) => f.id === fileId);
      if (!file) throw new AppError(422, 'NOT_READY', 'The file on the checklist is no longer available');
      return { row, doc, file };
    });
    const kind = doc.kind as ReadableKind;
    const bytes = await this.files.readUsable(p.tenantId, file.id, { type: 'borrower', id: row.borrowerId, kind, mime: file.mime });
    let result;
    try {
      result = await this.reader.read(bytes, file.mime, kind);
    } catch (err) {
      if (err instanceof ReaderUnavailable) {
        throw new AppError(503, 'DOCUMENT_READER_UNAVAILABLE', 'Document reading is unavailable right now', 'Check the document by eye, or try again in a few minutes.');
      }
      throw err;
    }
    const identifying = identifyingFields(result);
    await withTenant(this.db, p.tenantId, async (tx) => {
      const current = await this.load(tx, id, true);
      if (current.state !== 'IN_VERIFICATION') throw invalidState(current, 'read documents for');
      const match = await this.borrowers.documentMatchIn(tx, p.tenantId, row.borrowerId, {
        fullName: identifying.full_name, nationalId: identifying.national_id, dateOfBirth: identifying.date_of_birth,
      });
      const reading = buildReading(kind, result, match, row.data as { employer?: string; net_monthly_income?: string }, row.currency);
      await tx
        .update(applicationDocuments)
        .set({
          readingStatus: result.status, reading, readingFileId: file.id, readBy: p.userId, readAt: new Date(),
          readingFieldsEnc: this.crypto.encrypt(new TextEncoder().encode(JSON.stringify(identifying)), readingAad(p.tenantId, doc.id)),
        })
        .where(eq(applicationDocuments.id, doc.id));
      // The file was processed and identifying values were read from it (CLAUDE.md rule 7); names the kind, never values.
      await this.audit.logPiiAccess(tx, { tenantId: p.tenantId, actorId: p.userId, entityType: 'file', entityId: file.id, fields: [kind], meta });
      await this.record(tx, p, 'application.document.read', id, meta, {
        kind, status: result.status, engine: result.engine, checks: reading.checks.map((c) => `${c.field}:${c.result}`),
      });
      await this.runFraudCheckIn(tx, p, current, 'document', meta);
    });
    return this.get(p, id);
  }

  /**
   * IN_VERIFICATION → IN_REVIEW: every document verified and the borrower's KYC verified; then scores the application on the
   * server. Consent for bureau data comes from the borrower's consent records, never from the client (CLAUDE.md rule 8).
   */
  async completeVerification(p: Principal, id: string, meta: RequestMeta): Promise<ApplicationDto> {
    const row = await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id));
    if (row.state !== 'IN_VERIFICATION') throw invalidState(row, 'complete verification of');
    if (row.officerId === p.userId) throw makerChecker('complete verification');
    // Re-check with what is known now; a check that raises the same concerns keeps its review (no new row).
    await withTenant(this.db, p.tenantId, (tx) => this.runFraudCheckIn(tx, p, row, 'verification', meta));
    const blockers = await this.verificationBlockers(p, row);
    if (blockers.length) throw new AppError(422, 'NOT_READY', 'Verification is not complete', blockers.join(' '));
    const run = await this.scoreApplication(p, row, meta);
    await withTenant(this.db, p.tenantId, async (tx) => {
      const current = await this.load(tx, id, true);
      if (current.state !== 'IN_VERIFICATION') throw invalidState(current, 'complete verification of');
      await tx.update(applications).set({ state: 'IN_REVIEW', verifiedAt: new Date(), scoreRunId: run.id }).where(eq(applications.id, id));
      await this.record(tx, p, 'application.verification.complete', id, meta, { score_run_id: run.id, recommendation: run.recommendation });
    });
    await this.applyInstantDecision(p, row, run, meta);
    return this.get(p, id);
  }

  /**
   * The product's instant-decision rule (docs/11 §1), applied once, right after verification completed. An approval or
   * decline goes through decide() as the person who completed verification, so every existing guard (maker-checker,
   * approval limit, confirmed fraud, override rules, database checks) still applies; if any of them refuses, the
   * application simply stays in review for a person. The outcome and its reasons are stored on the application.
   */
  private async applyInstantDecision(p: Principal, row: Row, run: ScoreRunDto, meta: RequestMeta): Promise<void> {
    const product = await this.products.get(p, row.productId);
    const config = product.policy.instant_decision;
    if (!config || (!config.approve && !config.decline_on_policy)) return;
    const { fraud, docs, limit } = await withTenant(this.db, p.tenantId, async (tx) => ({
      fraud: (await this.fraudStates(tx, [row.id])).get(row.id),
      docs: await tx.select().from(applicationDocuments).where(eq(applicationDocuments.applicationId, row.id)),
      limit: await approvalLimit(tx, p, 'application.approve', row.currency),
    }));
    const policy = run.result.policy as StoredPolicyResult | undefined;
    const issues = (run.result.input_issues as { level: string }[] | undefined) ?? [];
    let result: InstantOutcome = instantDecision(config, {
      currency: row.currency,
      requestedMinor: row.requestedAmountMinor,
      maxAmountMinor: config.approve ? parse(config.approve.max_amount, product.currency).amountMinor : null,
      run: {
        score: run.score, recommendation: run.recommendation, limitMinor: BigInt(Math.round(run.limit * 100)),
        inputErrors: issues.filter((i) => i.level === 'error').length,
        policyDeclines: (policy?.results ?? []).filter((r) => r.fired && r.outcome === 'decline').map((r) => ({ id: r.id, reason: r.reason })),
      },
      fraud: fraudStatus(fraud),
      documentMismatches: docs.filter((d) => currentReading(d) && readingHasMismatch(d.reading)).length,
      decider: {
        canDecide: hasPermission(p, 'application.decide'),
        withinApprovalLimit: limit === 'unlimited' || (limit !== null && row.requestedAmountMinor <= limit),
      },
    });
    let applied = false;
    if (result.outcome !== 'manual') {
      const note = `Instant decision (${INSTANT_DECISION_VERSION}): ${result.reasons.join(' ')}`.slice(0, 2000);
      try {
        await this.decide(p, row.id, result.outcome === 'approve'
          ? { decision: 'approve', decline_reasons: [], override_reason_category: null, note }
          : { decision: 'decline', decline_reasons: result.declineReasons, override_reason_category: null, note }, meta);
        applied = true;
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        result = { outcome: 'manual', reasons: [`Could not ${result.outcome} automatically: ${err.message}.`] };
      }
    }
    const stored = { version: INSTANT_DECISION_VERSION, outcome: result.outcome, applied, reasons: result.reasons, at: new Date().toISOString() };
    await withTenant(this.db, p.tenantId, async (tx) => {
      await tx.update(applications).set({ instantDecision: stored }).where(eq(applications.id, row.id));
      await this.record(tx, p, 'application.instant_decision', row.id, meta, { version: stored.version, outcome: stored.outcome, applied });
    });
  }

  /** Approve, decline or refer. Approvals respect the decider's approval limit; overrides follow the decisioning rules. */
  async decide(p: Principal, id: string, body: ApplicationDecisionRequest, meta: RequestMeta): Promise<ApplicationDto> {
    const row = await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id));
    if (row.state !== 'IN_REVIEW' && row.state !== 'REFERRED') throw invalidState(row, 'decide');
    if (row.officerId === p.userId) throw makerChecker('decide it');
    // A REFERRED application with a credit decision is an approval waiting for sign-off, not a new decision.
    if (row.state === 'REFERRED' && row.decisionId) throw new AppError(409, 'INVALID_STATE', 'This approval is waiting for sign-off', 'Use sign-off instead of a new decision.');
    if (body.decision === 'refer') {
      // Escalation, not a credit decision: the next decider decides on the same score run.
      await withTenant(this.db, p.tenantId, async (tx) => {
        const current = await this.load(tx, id, true);
        if (current.state !== 'IN_REVIEW') throw invalidState(current, 'refer');
        await tx.update(applications).set({ state: 'REFERRED', decision: 'referred', decidedBy: p.userId, decidedAt: new Date() }).where(eq(applications.id, id));
        await this.record(tx, p, 'application.refer', id, meta, { note: body.note.slice(0, 200) });
      });
      return this.get(p, id);
    }
    if (!row.scoreRunId) throw new AppError(409, 'NOT_READY', 'This application has not been scored');

    const product = await this.products.get(p, row.productId);
    const amountMinor = body.decision === 'approve' && body.amount ? this.checkLimits(product, body.amount, body.term ?? row.requestedTerm) : row.requestedAmountMinor;
    const term = body.term ?? row.requestedTerm;
    if (body.decision === 'approve') {
      await this.assertNotConfirmedFraud(p, id);
      await this.assertWithinApprovalLimit(p, row.currency, amountMinor);
    }

    const decision =
      (await this.decisioning.decisionForRun(p, row.scoreRunId)) ??
      (await this.decisioning.decide(
        p,
        {
          score_run_id: row.scoreRunId, decision: body.decision as 'approve' | 'decline', amount: body.decision === 'approve' ? Number(amountMinor) / 100 : 0,
          reason_category: body.override_reason_category, reason: body.note,
        },
        meta,
      ));

    await withTenant(this.db, p.tenantId, async (tx) => {
      const current = await this.load(tx, id, true);
      if (current.state !== row.state) throw invalidState(current, 'decide');
      const base = { decisionId: decision.id, decidedBy: p.userId, decidedAt: new Date() };
      if (body.decision === 'decline') {
        await tx.update(applications).set({ ...base, state: 'DECLINED', decision: 'declined', declineReasons: body.decline_reasons }).where(eq(applications.id, id));
      } else if (decision.needs_signoff) {
        // An approval that needs a second person's sign-off before it is final.
        await tx
          .update(applications)
          .set({ ...base, state: 'REFERRED', decision: 'referred', approvedAmountMinor: amountMinor, approvedTerm: term })
          .where(eq(applications.id, id));
      } else {
        await tx.update(applications).set({ ...base, state: 'APPROVED', decision: 'approved', approvedAmountMinor: amountMinor, approvedTerm: term }).where(eq(applications.id, id));
      }
      await this.record(tx, p, 'application.decide', id, meta, {
        decision: body.decision, amount: toDecimalString(money(amountMinor, row.currency)), is_override: decision.is_override,
        needs_signoff: decision.needs_signoff, decline_reasons: body.decline_reasons,
      });
    });
    return this.get(p, id);
  }

  /** Sign-off on an approval that needed it: approve makes it final, refusing declines the application. */
  async signoff(p: Principal, id: string, body: ApplicationSignoffRequest, meta: RequestMeta): Promise<ApplicationDto> {
    const row = await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id));
    if (row.state !== 'REFERRED' || !row.decisionId || !row.approvedAmountMinor) throw invalidState(row, 'sign off');
    if (row.officerId === p.userId) throw makerChecker('sign it off');
    if (body.approved) {
      await this.assertNotConfirmedFraud(p, id);
      await this.assertWithinApprovalLimit(p, row.currency, row.approvedAmountMinor);
    }
    const d = await this.decisioning.signoff(p, row.decisionId, { approved: body.approved, note: body.note }, meta);
    await withTenant(this.db, p.tenantId, async (tx) => {
      const current = await this.load(tx, id, true);
      if (current.state !== 'REFERRED') throw invalidState(current, 'sign off');
      if (body.approved) {
        // decided_by stays the original decider; the sign-off itself is recorded in decision_signoffs.
        await tx.update(applications).set({ state: 'APPROVED', decision: 'approved', decidedAt: new Date() }).where(eq(applications.id, id));
      } else {
        await tx.update(applications).set({ state: 'DECLINED', decision: 'declined', declineReasons: body.decline_reasons, decidedAt: new Date() }).where(eq(applications.id, id));
      }
      await this.record(tx, p, body.approved ? 'application.signoff.approve' : 'application.signoff.refuse', id, meta, { decision_id: d.id });
    });
    return this.get(p, id);
  }

  /** The approved terms a loan offer is made from (loans module). Only an APPROVED application has them. */
  async approvedForLoan(p: Principal, id: string): Promise<{
    id: string; borrowerId: string; productId: string; branchId: string | null; officerId: string; currency: 'USD' | 'ZWG'; amountMinor: bigint; term: number;
  }> {
    const row = await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id));
    if (row.state !== 'APPROVED' || row.approvedAmountMinor === null || row.approvedTerm === null) {
      throw new AppError(409, 'INVALID_STATE', 'Only an approved application can be offered', `This application is ${row.state}.`);
    }
    return {
      id: row.id, borrowerId: row.borrowerId, productId: row.productId, branchId: row.branchId, officerId: row.officerId,
      currency: row.currency as 'USD' | 'ZWG', amountMinor: row.approvedAmountMinor, term: row.approvedTerm,
    };
  }

  /** Re-runs the application's score run from its stored inputs, scorecard version and policy (rule 9: replayable). */
  async replay(p: Principal, id: string): Promise<ReplayDto> {
    const row = await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id));
    if (!row.scoreRunId) throw new AppError(409, 'NOT_READY', 'This application has not been scored');
    return (await this.decisioning.replay(p, row.scoreRunId)) as ReplayDto;
  }

  async withdraw(p: Principal, id: string, meta: RequestMeta): Promise<ApplicationDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id, true);
      if (['APPROVED', 'DECLINED', 'WITHDRAWN'].includes(row.state)) throw invalidState(row, 'withdraw');
      await tx.update(applications).set({ state: 'WITHDRAWN' }).where(eq(applications.id, id));
      await this.record(tx, p, 'application.withdraw', id, meta, { from: row.state });
    });
    return this.get(p, id);
  }

  async list(p: Principal, q: ApplicationListQuery): Promise<ApplicationSummaryDto[]> {
    const rows = await withTenant(this.db, p.tenantId, (tx) =>
      tx
        .select()
        .from(applications)
        .where(and(
          q.state ? eq(applications.state, q.state) : q.fraud ? inArray(applications.state, [...CHECKABLE_STATES]) : ne(applications.state, 'WITHDRAWN'),
          q.borrower_id ? eq(applications.borrowerId, q.borrower_id) : undefined,
          q.fraud === 'pending' ? sql`${applications.id} IN (
            SELECT c.application_id FROM fraud_checks c
            WHERE c.outcome = 'flagged'
              AND NOT EXISTS (SELECT 1 FROM fraud_reviews r WHERE r.fraud_check_id = c.id)
              AND NOT EXISTS (SELECT 1 FROM fraud_reviews r2 WHERE r2.application_id = c.application_id AND r2.outcome = 'confirmed')
              AND c.created_at = (SELECT max(c2.created_at) FROM fraud_checks c2 WHERE c2.application_id = c.application_id))` : undefined,
        ))
        .orderBy(q.sort === 'sla' ? asc(applications.stateChangedAt) : desc(applications.createdAt))
        .limit(q.limit),
    );
    return this.summaries(p, rows);
  }

  async get(p: Principal, id: string): Promise<ApplicationDto> {
    const { row, docs } = await withTenant(this.db, p.tenantId, async (tx) => ({
      row: await this.load(tx, id),
      docs: await tx.select().from(applicationDocuments).where(eq(applicationDocuments.applicationId, id)).orderBy(asc(applicationDocuments.kind)),
    }));
    const [summary] = await this.summaries(p, [row]);
    const fraud = (await withTenant(this.db, p.tenantId, (tx) => this.fraudStates(tx, [id]))).get(id);
    const names = await withTenant(this.db, p.tenantId, (tx) => userNames(tx, [row.decidedBy, ...docs.map((d) => d.verifiedBy), ...docs.map((d) => d.readBy), fraud?.review?.reviewedBy ?? null]));
    const run = row.scoreRunId ? await this.decisioning.scoreRunSummary(p, row.scoreRunId) : null;
    const decision = row.decisionId ? await this.decisioning.getDecision(p, row.decisionId) : null;
    const dec = (minor: bigint | null) => (minor === null ? null : toDecimalString(money(minor, row.currency)));
    return {
      ...summary!,
      purpose: row.purpose,
      form: row.data,
      form_version: row.formVersion,
      revision: row.revision,
      source: row.source,
      submitted_at: row.submittedAt?.toISOString() ?? null,
      verified_at: row.verifiedAt?.toISOString() ?? null,
      documents: docs.map((d) => ({
        id: d.id, kind: d.kind, file_id: d.fileId, status: d.status, note: d.note, verified_by: d.verifiedBy ? (names.get(d.verifiedBy) ?? null) : null,
        verified_at: d.verifiedAt?.toISOString() ?? null,
        reading: readingDto(d, names),
      })),
      score: run
        ? {
            score_run_id: run.id, score: run.score, band: run.band, recommendation: run.recommendation,
            limit: toDecimalString(money(BigInt(Math.round(run.limit * 100)), 'USD')), scorecard_version: run.scorecard_version,
            reasons_against: (run.result.reasons_against as string[] | undefined) ?? [],
            warnings: (run.result.warnings as string[] | undefined) ?? [],
            statement: (run.result.statement_quality as { level: 'good' | 'fair' | 'poor'; issues: string[] } | null | undefined) ?? null,
            scorecard_recommendation: (run.result.scorecard_recommendation as 'approve' | 'refer' | 'decline' | undefined) ?? run.recommendation,
            policy: policyDto(run.result.policy),
          }
        : null,
      decision: row.decision
        ? {
            decision: row.decision, approved_amount: dec(row.approvedAmountMinor), approved_term: row.approvedTerm,
            decline_reasons: row.declineReasons.map((c) => ({ code: c, text: DECLINE_REASONS[c as DeclineReason] ?? c })),
            decided_by: row.decidedBy ? (names.get(row.decidedBy) ?? null) : null, decided_at: row.decidedAt?.toISOString() ?? null,
            is_override: decision?.is_override ?? false, needs_signoff: decision?.status === 'awaiting sign-off',
          }
        : null,
      instant_decision: (row.instantDecision as InstantDecisionDto | null) ?? null,
      fraud: {
        status: fraudStatus(fraud),
        check_id: fraud?.check?.id ?? null,
        rules_version: fraud?.check?.rulesVersion ?? null,
        checked_at: fraud?.check?.createdAt.toISOString() ?? null,
        flags: (fraud?.check?.flags ?? []) as FraudCheckDto['flags'],
        review: fraud?.review
          ? { outcome: fraud.review.outcome, note: fraud.review.note, reviewed_by: names.get(fraud.review.reviewedBy) ?? null, reviewed_at: fraud.review.createdAt.toISOString() }
          : null,
      },
      blockers: await this.blockers(p, row),
    };
  }

  /** Runs the fraud rules again on demand (e.g. after a borrower's details were corrected). */
  async rerunFraudCheck(p: Principal, id: string, meta: RequestMeta): Promise<ApplicationDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id, true);
      if (!(CHECKABLE_STATES as readonly string[]).includes(row.state)) throw invalidState(row, 'run fraud checks on');
      await this.runFraudCheckIn(tx, p, row, 'manual', meta);
    });
    return this.get(p, id);
  }

  /**
   * A reviewer's decision on the latest flagged check: cleared (the flags have an innocent explanation) or confirmed
   * (fraud; the application can then only be declined or withdrawn). Never the capturing officer (also a DB trigger).
   */
  async reviewFraud(p: Principal, id: string, body: FraudReviewRequest, meta: RequestMeta): Promise<ApplicationDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id, true);
      if (!(CHECKABLE_STATES as readonly string[]).includes(row.state)) throw invalidState(row, 'review fraud flags on');
      if (row.officerId === p.userId) throw makerChecker('review the fraud flags');
      const state = (await this.fraudStates(tx, [id])).get(id);
      const status = fraudStatus(state);
      if (status !== 'pending_review') {
        throw new AppError(409, 'INVALID_STATE', status === 'confirmed' ? 'Fraud has already been confirmed on this application' : 'There are no fraud flags waiting for review');
      }
      await tx.insert(fraudReviews).values({
        id: newId(), tenantId: p.tenantId, applicationId: id, fraudCheckId: state!.check!.id, outcome: body.outcome, note: body.note, reviewedBy: p.userId,
      });
      await this.record(tx, p, `application.fraud.${body.outcome}`, id, meta, {
        fraud_check_id: state!.check!.id, flags: (state!.check!.flags as FraudFlag[]).map((f) => f.code),
      });
    });
    return this.get(p, id);
  }

  /**
   * Per-rule fire, clear and confirm counts over a window of business dates (by check date). A review counts for every
   * rule its check fired. Small numbers mean little: the web page says so below 20 reviews.
   */
  async fraudReport(p: Principal, q: FraudReportQuery): Promise<FraudReportDto> {
    const to = q.to ?? todayInHarare();
    const from = q.from ?? addDays(to, -89);
    return withTenant(this.db, p.tenantId, async (tx) => {
      const window = sql`(c.created_at AT TIME ZONE 'Africa/Harare')::date BETWEEN ${from}::date AND ${to}::date`;
      const live = sql`a.state IN ('SUBMITTED','IN_VERIFICATION','IN_REVIEW','REFERRED')`;
      const latest = sql`c.created_at = (SELECT max(c2.created_at) FROM fraud_checks c2 WHERE c2.application_id = c.application_id)`;
      const rows = async <T>(q: ReturnType<typeof sql>) => ((await tx.execute(q)) as unknown as { rows: T[] }).rows;
      type RuleRow = { rules_version: string; code: string; fired: number; cleared: number; confirmed: number; pending: number; abandoned: number; median_hours: number | string | null };
      const rules = await rows<RuleRow>(sql`
        SELECT c.rules_version, f->>'code' AS code, count(*)::int AS fired,
          count(*) FILTER (WHERE r.outcome = 'cleared')::int AS cleared,
          count(*) FILTER (WHERE r.outcome = 'confirmed')::int AS confirmed,
          count(*) FILTER (WHERE r.id IS NULL AND ${latest} AND ${live})::int AS pending,
          count(*) FILTER (WHERE r.id IS NULL AND NOT (${latest} AND ${live}))::int AS abandoned,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM r.created_at - c.created_at) / 3600) AS median_hours
        FROM fraud_checks c
        CROSS JOIN LATERAL jsonb_array_elements(c.flags) f
        JOIN applications a ON a.id = c.application_id
        LEFT JOIN fraud_reviews r ON r.fraud_check_id = c.id
        WHERE c.outcome = 'flagged' AND ${window}
        GROUP BY 1, 2
        ORDER BY 1 DESC, fired DESC, 2`);
      const [t] = await rows<Record<string, number>>(sql`
        SELECT count(DISTINCT c.application_id)::int AS checked,
          count(DISTINCT c.application_id) FILTER (WHERE c.outcome = 'flagged')::int AS flagged,
          count(DISTINCT r.id) FILTER (WHERE r.outcome = 'cleared')::int AS cleared,
          count(DISTINCT r.id) FILTER (WHERE r.outcome = 'confirmed')::int AS confirmed,
          count(DISTINCT c.id) FILTER (WHERE c.outcome = 'flagged' AND r.id IS NULL AND ${latest} AND ${live})::int AS pending,
          count(DISTINCT c.id) FILTER (WHERE c.outcome = 'flagged' AND r.id IS NULL AND NOT (${latest} AND ${live}))::int AS abandoned
        FROM fraud_checks c
        JOIN applications a ON a.id = c.application_id
        LEFT JOIN fraud_reviews r ON r.fraud_check_id = c.id
        WHERE ${window}`);
      return {
        from, to,
        totals: {
          applications_checked: t?.checked ?? 0, applications_flagged: t?.flagged ?? 0, cleared: t?.cleared ?? 0,
          confirmed: t?.confirmed ?? 0, pending: t?.pending ?? 0, abandoned: t?.abandoned ?? 0,
        },
        rules: rules.map((r) => {
          const reviewed = r.cleared + r.confirmed;
          return {
            rules_version: r.rules_version, code: r.code, fired: r.fired, cleared: r.cleared, confirmed: r.confirmed, pending: r.pending, abandoned: r.abandoned,
            confirm_rate_bp: reviewed ? Math.round((r.confirmed * 10_000) / reviewed) : null,
            median_hours_to_review: r.median_hours === null ? null : Math.round(Number(r.median_hours) * 10) / 10,
          };
        }),
      };
    });
  }

  // ---------------------------------------------------------------------------------------------------------------

  /**
   * Gathers the facts inside the caller's transaction (tenant data only, ids only), evaluates the fixed rules and stores
   * the check. If the latest check fired the same rules, it is kept (with any review) instead of asking for a new review.
   */
  private async runFraudCheckIn(tx: Tx, p: Principal, row: Row, trigger: 'submit' | 'verification' | 'manual' | 'document', meta: RequestMeta): Promise<void> {
    const signals = await this.borrowers.fraudSignalsIn(tx, row.borrowerId, NEARBY_DEGREES);
    const group = [row.borrowerId, ...signals.phoneSharedBorrowerIds];
    const since = new Date(Date.now() - 30 * 86_400_000);
    const open = await tx
      .select({ id: applications.id })
      .from(applications)
      .where(and(eq(applications.borrowerId, row.borrowerId), ne(applications.id, row.id), inArray(applications.state, [...CHECKABLE_STATES])));
    const recent = await tx
      .select({ id: applications.id })
      .from(applications)
      .where(and(inArray(applications.borrowerId, group), gt(applications.createdAt, since)));
    const confirmed = await tx
      .selectDistinct({ id: fraudReviews.applicationId })
      .from(fraudReviews)
      .innerJoin(applications, eq(applications.id, fraudReviews.applicationId))
      .where(and(eq(fraudReviews.outcome, 'confirmed'), inArray(applications.borrowerId, group), ne(applications.id, row.id)));

    const docs = await tx.select().from(applicationDocuments).where(eq(applicationDocuments.applicationId, row.id));
    const docOthers = [...new Set(docs.filter(currentReading).flatMap((d) => readingOtherBorrowers(d.reading)))];
    const facts: FraudFacts = {
      prior_confirmed_fraud: confirmed.length,
      open_applications_other: open.length,
      phone_shared_with: signals.phoneSharedBorrowerIds.length,
      possible_duplicate: signals.possibleDuplicate,
      phone_group_applications_30d: recent.length + (recent.some((r) => r.id === row.id) ? 0 : 1),
      nearby_borrowers_30d: signals.nearbyBorrowerIds30d?.length ?? null,
      document_id_other_borrowers: docOthers.length,
      document_mismatches: docs.filter((d) => currentReading(d) && readingHasMismatch(d.reading)).length,
    };
    const ids = (xs: { id: string }[]) => xs.map((x) => x.id).filter((x) => x !== row.id).slice(0, MAX_RELATED);
    const related: Partial<Record<FraudCode, FraudRelated>> = {
      PRIOR_CONFIRMED_FRAUD: { borrower_ids: [], application_ids: ids(confirmed) },
      OPEN_APPLICATION: { borrower_ids: [], application_ids: ids(open) },
      SHARED_PHONE: { borrower_ids: signals.phoneSharedBorrowerIds.slice(0, MAX_RELATED), application_ids: [] },
      PHONE_VELOCITY: { borrower_ids: [], application_ids: ids(recent) },
      LOCATION_CLUSTER: { borrower_ids: (signals.nearbyBorrowerIds30d ?? []).slice(0, MAX_RELATED), application_ids: [] },
      DOCUMENT_ID_OTHER_BORROWER: { borrower_ids: docOthers.slice(0, MAX_RELATED), application_ids: [] },
    };
    const result = evaluateFraud(facts, related);

    const latest = (await this.fraudStates(tx, [row.id])).get(row.id)?.check;
    if (latest && latest.rulesVersion === FRAUD_RULES_VERSION && latest.outcome === result.outcome && sameFlags(latest.flags as FraudFlag[], result.flags)) return;
    const checkId = newId();
    await tx.insert(fraudChecks).values({
      id: checkId, tenantId: p.tenantId, applicationId: row.id, rulesVersion: FRAUD_RULES_VERSION, trigger, facts, flags: result.flags, outcome: result.outcome, runBy: p.userId,
    });
    await this.record(tx, p, 'application.fraud.check', row.id, meta, { fraud_check_id: checkId, trigger, outcome: result.outcome, flags: result.flags.map((f) => f.code) });
  }

  /** Latest check per application, its review, and whether fraud was ever confirmed (sticky across later checks). */
  private async fraudStates(tx: Tx, applicationIds: string[]): Promise<Map<string, FraudState>> {
    const out = new Map<string, FraudState>();
    if (!applicationIds.length) return out;
    const checks = await tx
      .select()
      .from(fraudChecks)
      .where(inArray(fraudChecks.applicationId, applicationIds))
      .orderBy(desc(fraudChecks.createdAt), desc(fraudChecks.id));
    const reviews = await tx.select().from(fraudReviews).where(inArray(fraudReviews.applicationId, applicationIds));
    for (const c of checks) if (!out.has(c.applicationId)) out.set(c.applicationId, { check: c, review: null, confirmed: false });
    for (const r of reviews) {
      const s = out.get(r.applicationId) ?? { check: null, review: null, confirmed: false };
      if (r.outcome === 'confirmed') s.confirmed = true;
      if (s.check?.id === r.fraudCheckId) s.review = r;
      out.set(r.applicationId, s);
    }
    return out;
  }

  private async assertNotConfirmedFraud(p: Principal, id: string): Promise<void> {
    const state = (await withTenant(this.db, p.tenantId, (tx) => this.fraudStates(tx, [id]))).get(id);
    if (state?.confirmed) throw fraudConfirmed();
  }

  private async transition(p: Principal, id: string, meta: RequestMeta, from: Row['state'], to: Row['state'], action: string, what: string): Promise<void> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id, true);
      if (row.state !== from) throw invalidState(row, action.split('.').pop() ?? 'change');
      if (row.officerId === p.userId) throw makerChecker(what);
      await tx.update(applications).set({ state: to }).where(eq(applications.id, id));
      await this.record(tx, p, action, id, meta, { from, to });
    });
  }

  private async scoreApplication(p: Principal, row: Row, meta: RequestMeta) {
    const product = await this.products.get(p, row.productId);
    const borrower = await this.borrowers.snapshot(p, row.borrowerId);
    let loan;
    try {
      loan = scorecardLoan({
        currency: row.currency, amountMinor: row.requestedAmountMinor, term: row.requestedTerm, termUnit: product.term_unit,
        interestRateBps: product.interest_rate_bps, interestRatePeriod: product.interest_rate_period,
        percentFeesBps: product.fees.flatMap((f) => (f.type === 'percent' ? [f.value_bps] : [])),
      });
    } catch (err) {
      if (err instanceof ScorecardCurrencyError) throw new AppError(422, 'SCORING_CURRENCY_UNSUPPORTED', err.message);
      throw err;
    }
    const { bureau, declined, statement } = await withTenant(this.db, p.tenantId, async (tx) => ({
      bureau: await this.consents.activeConsent(tx, row.borrowerId, 'credit_bureau_check'),
      // The latest parsed statement, only while statement-analysis consent is active (CLAUDE.md rule 8).
      statement: await this.statements.latestForScoring(tx, p.tenantId, row.borrowerId),
      declined: (
        await tx
          .select({ id: applications.id })
          .from(applications)
          .where(and(eq(applications.borrowerId, row.borrowerId), eq(applications.state, 'DECLINED'), gt(applications.decidedAt, new Date(Date.now() - 30 * 86_400_000))))
      ).length,
    }));
    const form = row.data as { tenure?: number; history?: string; bureau?: string };
    // docs/06 §2–3 facts. Policy rules read only these; they are stored with the run so replay re-evaluates them exactly.
    const facts: Facts = {
      'applicant.age_at_maturity': borrower.dateOfBirth ? ageOn(borrower.dateOfBirth, maturity(todayInHarare(), row.requestedTerm, product.term_unit)) : null,
      'business.tenure_months': form.tenure ?? null,
      'loan.amount': Number(row.requestedAmountMinor) / 100,
      'loan.term_months': loan.term,
      'product.code': product.code,
      'product.segment': product.segment,
      'internal.history': form.history ?? 'none',
      // Until loans exist (S8) the officer's answer is the only internal record.
      'internal.current_arrears': form.history === 'now',
      'bureau.consented': bureau !== null,
      'bureau.status': bureau !== null ? (form.bureau ?? 'nofile') : 'nofile',
      'kyc.status': borrower.kycStatus,
      'borrower.possible_duplicate': borrower.riskFlags.includes('possible_duplicate'),
      'borrower.phone_shared_count': borrower.phoneSharedCount,
      'applications.declined_last_30d': declined,
    };
    const rules: PolicyRule[] = [...DEFAULT_POLICY_RULES, ...(product.policy.rules ?? [])];
    const request = ScoreRunRequest.parse({
      applicant_ref: row.id,
      applicant: { ...row.data, ...loan, name: borrower.displayName, loc: borrower.district ?? '' },
      consent: { given: bureau !== null, version: bureau?.textVersion ?? 'none' },
      statement: statement ? { rows: statement.rows, skipped: statement.skipped, doc_flags: statement.docFlags } : null,
    });
    return this.decisioning.score(p, request, meta, {
      applicationId: row.id, policy: { rules, facts }, ...(statement ? { statementId: statement.id, statementConsent: true } : {}),
    });
  }

  private async verificationBlockers(p: Principal, row: Row): Promise<string[]> {
    const out: string[] = [];
    const docs = await withTenant(this.db, p.tenantId, (tx) => tx.select().from(applicationDocuments).where(eq(applicationDocuments.applicationId, row.id)));
    const open = docs.filter((d) => d.status !== 'verified').map((d) => d.kind.replace('_', ' '));
    if (open.length) out.push(`Verify the documents: ${open.join(', ')}.`);
    const borrower = await this.borrowers.snapshot(p, row.borrowerId);
    if (borrower.kycStatus !== 'verified') out.push("The borrower's ID document has not been verified (KYC).");
    if (row.currency !== 'USD') out.push('ZiG applications cannot be scored yet: the scorecard is calibrated in USD.');
    const fraud = (await withTenant(this.db, p.tenantId, (tx) => this.fraudStates(tx, [row.id]))).get(row.id);
    if (fraudStatus(fraud) === 'pending_review') {
      const codes = ((fraud?.check?.flags ?? []) as FraudFlag[]).map((f) => f.code.toLowerCase().replaceAll('_', ' '));
      out.push(`A fraud reviewer (not the capturing officer) must review the flags: ${codes.join(', ')}.`);
    }
    return out;
  }

  private async blockers(p: Principal, row: Row): Promise<string[]> {
    switch (row.state) {
      case 'DRAFT': {
        const out: string[] = [];
        const consent = await withTenant(this.db, p.tenantId, (tx) => this.consents.hasActiveConsent(tx, row.borrowerId, 'data_processing'));
        if (!consent) out.push('The borrower has not consented to processing their information.');
        const borrower = await this.borrowers.snapshot(p, row.borrowerId);
        if (borrower.kycStatus === 'failed') out.push('The borrower failed KYC.');
        return out;
      }
      case 'SUBMITTED':
        return ['Waiting for a verifier (not the capturing officer) to start verification.'];
      case 'IN_VERIFICATION':
        return this.verificationBlockers(p, row);
      case 'REFERRED':
        // An approval awaiting sign-off keeps its approved amount; a plain referral has none.
        return row.approvedAmountMinor
          ? ['Waiting for sign-off by someone other than the decider, within their approval limit.']
          : ['Referred to someone with a higher approval limit.'];
      default:
        return [];
    }
  }

  private async assertWithinApprovalLimit(p: Principal, currency: string, amountMinor: bigint): Promise<void> {
    const limit = await withTenant(this.db, p.tenantId, (tx) => approvalLimit(tx, p, 'application.approve', currency));
    if (limit === 'unlimited') return;
    if (limit === null) throw new AppError(403, 'ABOVE_APPROVAL_LIMIT', `You have no approval limit in ${currency}`, 'Refer this application instead.');
    if (amountMinor > limit) {
      throw new AppError(403, 'ABOVE_APPROVAL_LIMIT', 'Above your approval limit', `Your limit is ${toDecimalString(money(limit, currency))} ${currency}. Refer this application instead.`);
    }
  }

  /** Amount (string decimal) and term within the product's limits; returns the amount in minor units. */
  private checkLimits(product: ProductDto, amount: string, term: number): bigint {
    const minor = parse(amount, product.currency).amountMinor;
    const errors: { path: string; message: string }[] = [];
    const min = parse(product.min_amount, product.currency).amountMinor;
    const max = parse(product.max_amount, product.currency).amountMinor;
    if (minor < min || minor > max) errors.push({ path: 'amount', message: `Between ${product.min_amount} and ${product.max_amount} ${product.currency}` });
    if (term < product.min_term || term > product.max_term) errors.push({ path: 'term', message: `Between ${product.min_term} and ${product.max_term} ${product.term_unit}s` });
    if (product.repayment_frequency === 'fortnightly' && term % 2 !== 0) errors.push({ path: 'term', message: 'Fortnightly loans run for an even number of weeks' });
    if (errors.length) throw new AppError(422, 'OUTSIDE_PRODUCT_LIMITS', 'Outside this product’s limits', undefined, errors);
    return minor;
  }

  /** Latest usable borrower file per kind. */
  private async latestFiles(tx: Tx, borrowerId: string): Promise<Map<string, string>> {
    const files = (await this.files.listFor(tx, 'borrower', borrowerId)).filter(fileUsable).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return new Map(files.map((f) => [f.kind, f.id]));
  }

  private async summaries(p: Principal, rows: Row[]): Promise<ApplicationSummaryDto[]> {
    if (!rows.length) return [];
    const borrowerNames = await this.borrowers.names(p, rows.map((r) => r.borrowerId));
    const productIds = [...new Set(rows.map((r) => r.productId))];
    const products = new Map((await Promise.all(productIds.map((id) => this.products.get(p, id)))).map((x) => [x.id, x]));
    const officers = await withTenant(this.db, p.tenantId, (tx) => userNames(tx, rows.map((r) => r.officerId)));
    const fraud = await withTenant(this.db, p.tenantId, (tx) => this.fraudStates(tx, rows.map((r) => r.id)));
    return rows.map((r) => {
      const prod = products.get(r.productId)!;
      return {
        id: r.id, state: r.state, borrower: { id: r.borrowerId, display_name: borrowerNames.get(r.borrowerId) ?? '' },
        product: { id: prod.id, code: prod.code, version: prod.version, name: prod.name }, currency: r.currency as 'USD' | 'ZWG',
        requested_amount: toDecimalString(money(r.requestedAmountMinor, r.currency)), requested_term: r.requestedTerm, term_unit: prod.term_unit,
        officer: { id: r.officerId, name: officers.get(r.officerId) ?? '' }, state_changed_at: r.stateChangedAt.toISOString(), created_at: r.createdAt.toISOString(),
        fraud_status: fraudStatus(fraud.get(r.id)),
      };
    });
  }

  private async load(tx: Tx, id: string, forUpdate = false): Promise<Row> {
    const q = tx.select().from(applications).where(eq(applications.id, id));
    const [row] = forUpdate ? await q.for('update') : await q;
    if (!row) throw notFound();
    return row;
  }

  private record(tx: Tx, p: Principal, action: string, id: string, meta: RequestMeta, after: Record<string, unknown>) {
    return this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action, entityType: 'application', entityId: id, after, meta });
  }
}

