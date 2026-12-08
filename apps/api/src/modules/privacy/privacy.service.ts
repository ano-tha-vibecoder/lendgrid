import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, type SQL } from 'drizzle-orm';
import { breachIncidents, dataSubjectRequests, newId, privacySettings, withTenant, type Db, type Tx } from '@lendgrid/db';
import {
  ApplicationListQuery,
  type AccessExportDto, type BreachCreateRequest, type BreachDto, type BreachUpdateRequest, type DataCategory, type DsrCloseRequest, type DsrCreateRequest,
  type DsrDto, type DsrListQuery, type PrivacySettingsDto, type PrivacySettingsRequest, type RopaDto,
} from '@lendgrid/schemas';
import { addDays } from '@lendgrid/loan-engine';
import { AppError } from '../../common/app-error.js';
import { todayInHarare } from '../../common/business-date.js';
import { DB } from '../../common/database.js';
import { APP_CONFIG, type AppConfig } from '../../config.js';
import { ApplicationsService } from '../applications/index.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { BorrowersService } from '../borrowers/index.js';
import { NotificationsService } from '../collections/index.js';
import { userNames, type Principal } from '../identity/index.js';
import { LoansService } from '../loans/index.js';
import { PaymentsService } from '../payments/index.js';
import { StatementsService } from '../statements/index.js';
import { TenancyService } from '../tenancy/index.js';

type Dsr = typeof dataSubjectRequests.$inferSelect;
type Breach = typeof breachIncidents.$inferSelect;

const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
const closed = (what: string) => new AppError(409, 'INVALID_STATE', `This ${what} is closed and cannot change`, 'Record a new one instead.');
const HOUR = 3_600_000;

const DEFAULTS = { dsrResponseDays: 30, breachRegulatorHours: 24, breachSubjectHours: 72 };

/**
 * Data protection operations for the MFI's DPO (docs/10-DATA-PROTECTION.md). Reads other modules only through their
 * public services. Erasure is not built yet: an erasure request can be recorded and refused, never completed (DB guard).
 */
@Injectable()
export class PrivacyService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly borrowers: BorrowersService,
    private readonly applications: ApplicationsService,
    private readonly loans: LoansService,
    private readonly payments: PaymentsService,
    private readonly statements: StatementsService,
    private readonly notifications: NotificationsService,
    private readonly tenancy: TenancyService,
  ) {}

  // ---- Settings ---------------------------------------------------------------------------------------------------

  async settings(p: Principal): Promise<PrivacySettingsDto> {
    return withTenant(this.db, p.tenantId, (tx) => this.settingsIn(tx));
  }

  async updateSettings(p: Principal, body: PrivacySettingsRequest, meta: RequestMeta): Promise<PrivacySettingsDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const before = await this.settingsIn(tx);
      const values = {
        dsrResponseDays: body.dsr_response_days, breachRegulatorHours: body.breach_regulator_hours, breachSubjectHours: body.breach_subject_hours,
        dpoUserId: body.dpo_user_id, licenceReference: body.licence_reference || null, licenceExpiresOn: body.licence_expires_on,
        updatedBy: p.userId, updatedAt: new Date(),
      };
      await tx.insert(privacySettings).values({ tenantId: p.tenantId, ...values }).onConflictDoUpdate({ target: privacySettings.tenantId, set: values });
      const { dpo_name: _a, updated_at: _b, ...prev } = before;
      await this.record(tx, p, 'privacy.settings.update', 'privacy_settings', p.tenantId, meta, prev, body);
      return this.settingsIn(tx);
    });
  }

  private async settingsIn(tx: Tx): Promise<PrivacySettingsDto> {
    const [s] = await tx.select().from(privacySettings).limit(1);
    const names = await userNames(tx, [s?.dpoUserId]);
    return {
      dsr_response_days: s?.dsrResponseDays ?? DEFAULTS.dsrResponseDays,
      breach_regulator_hours: s?.breachRegulatorHours ?? DEFAULTS.breachRegulatorHours,
      breach_subject_hours: s?.breachSubjectHours ?? DEFAULTS.breachSubjectHours,
      dpo_user_id: s?.dpoUserId ?? null,
      dpo_name: s?.dpoUserId ? names.get(s.dpoUserId) ?? null : null,
      licence_reference: s?.licenceReference ?? null,
      licence_expires_on: s?.licenceExpiresOn ?? null,
      updated_at: (s?.updatedAt ?? new Date(0)).toISOString(),
    };
  }

  // ---- Data subject requests --------------------------------------------------------------------------------------

  async createRequest(p: Principal, body: DsrCreateRequest, meta: RequestMeta): Promise<DsrDto> {
    if (body.received_on > todayInHarare()) throw new AppError(422, 'VALIDATION_FAILED', 'The request cannot be received in the future');
    await this.borrowers.snapshot(p, body.borrower_id); // 404 for unknown or erased borrowers
    const id = newId();
    await withTenant(this.db, p.tenantId, async (tx) => {
      const s = await this.settingsIn(tx);
      await tx.insert(dataSubjectRequests).values({
        id, tenantId: p.tenantId, borrowerId: body.borrower_id, kind: body.kind, channel: body.channel, receivedOn: body.received_on,
        dueOn: addDays(body.received_on, s.dsr_response_days), details: body.details, createdBy: p.userId,
      });
      await this.record(tx, p, 'privacy.request.create', 'data_subject_request', id, meta, undefined, { kind: body.kind, borrower_id: body.borrower_id });
    });
    return this.getRequest(p, id);
  }

  async listRequests(p: Principal, q: DsrListQuery): Promise<DsrDto[]> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const where: SQL[] = [];
      if (q.status) where.push(eq(dataSubjectRequests.status, q.status));
      if (q.borrower_id) where.push(eq(dataSubjectRequests.borrowerId, q.borrower_id));
      const rows = await tx.select().from(dataSubjectRequests).where(and(...where))
        .orderBy(q.status === 'open' ? asc(dataSubjectRequests.dueOn) : desc(dataSubjectRequests.createdAt)).limit(200);
      return this.requestDtos(tx, rows);
    });
  }

  async getRequest(p: Principal, id: string): Promise<DsrDto> {
    return withTenant(this.db, p.tenantId, async (tx) => (await this.requestDtos(tx, [await this.loadRequest(tx, id)]))[0]!);
  }

  async closeRequest(p: Principal, id: string, body: DsrCloseRequest, meta: RequestMeta): Promise<DsrDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const r = await this.loadRequest(tx, id, true);
      if (r.status !== 'open') throw closed('request');
      if (r.kind === 'erasure' && body.status === 'completed') {
        throw new AppError(422, 'ERASURE_NOT_AVAILABLE', 'Erasure is not built yet', 'Refuse the request with the reason (for example the retention period), or keep it open.');
      }
      if (r.kind === 'access' && body.status === 'completed' && !r.exportedAt) {
        throw new AppError(422, 'NOT_READY', 'Generate the data export before completing an access request');
      }
      await tx.update(dataSubjectRequests)
        .set({ status: body.status, outcome: body.outcome, closedBy: p.userId, closedAt: new Date() })
        .where(eq(dataSubjectRequests.id, id));
      await this.record(tx, p, `privacy.request.${body.status}`, 'data_subject_request', id, meta, { status: 'open' }, { status: body.status });
    });
    return this.getRequest(p, id);
  }

  /**
   * Everything held about the borrower, for an open access request. Full PII (the borrower read logs a pii.read);
   * the export itself is audited and stamped on the request. Statements give derived figures, not raw rows
   * (rows also hold other people's names and numbers).
   */
  async accessExport(p: Principal, id: string, meta: RequestMeta): Promise<AccessExportDto> {
    const r = await withTenant(this.db, p.tenantId, (tx) => this.loadRequest(tx, id));
    if (r.kind !== 'access') throw new AppError(422, 'VALIDATION_FAILED', 'Only access requests produce a data export');
    if (r.status !== 'open') throw closed('request');

    const borrower = await this.borrowers.get(p, r.borrowerId, true, meta);
    const applications = await this.applications.list(p, ApplicationListQuery.parse({ borrower_id: r.borrowerId, limit: 200 }));
    const loans = await this.loans.list(p, { borrower_id: r.borrowerId });
    const payments = (await Promise.all(loans.map((l) => this.payments.list(p, { loan_id: l.id })))).flat();
    const statements = await this.statements.list(p, r.borrowerId);
    const messages = await this.notifications.list(p, { borrowerId: r.borrowerId });

    const organisation = await withTenant(this.db, p.tenantId, async (tx) => {
      await tx.update(dataSubjectRequests).set({ exportedAt: new Date() }).where(eq(dataSubjectRequests.id, id));
      await this.record(tx, p, 'privacy.request.export', 'data_subject_request', id, meta, undefined, {
        borrower_id: r.borrowerId, counts: { applications: applications.length, loans: loans.length, payments: payments.length, statements: statements.length, messages: messages.length },
      });
      return (await this.tenancy.getTenant(tx, p.tenantId))?.name ?? '';
    });
    return {
      request_id: id, generated_at: new Date().toISOString(), organisation,
      notice: 'This file contains personal information. Give it only to the person it is about, after checking their identity. Do not email it unencrypted.',
      borrower, applications, loans, payments, statements, messages,
    };
  }

  private async loadRequest(tx: Tx, id: string, forUpdate = false): Promise<Dsr> {
    const q = tx.select().from(dataSubjectRequests).where(eq(dataSubjectRequests.id, id));
    const [row] = forUpdate ? await q.for('update') : await q;
    if (!row) throw notFound('Request');
    return row;
  }

  private async requestDtos(tx: Tx, rows: Dsr[]): Promise<DsrDto[]> {
    const names = await userNames(tx, rows.flatMap((r) => [r.createdBy, r.closedBy]));
    const borrowerNames = await this.borrowers.namesIn(tx, [...new Set(rows.map((r) => r.borrowerId))]);
    const today = todayInHarare();
    return rows.map((r) => ({
      id: r.id, borrower: { id: r.borrowerId, display_name: borrowerNames.get(r.borrowerId) ?? 'Unknown' }, kind: r.kind, channel: r.channel,
      received_on: r.receivedOn, due_on: r.dueOn, overdue: r.status === 'open' && r.dueOn < today, details: r.details, status: r.status,
      outcome: r.outcome, exported_at: r.exportedAt?.toISOString() ?? null, created_by: names.get(r.createdBy) ?? null,
      closed_by: r.closedBy ? names.get(r.closedBy) ?? null : null, closed_at: r.closedAt?.toISOString() ?? null,
    }));
  }

  // ---- Breach register --------------------------------------------------------------------------------------------

  async createBreach(p: Principal, body: BreachCreateRequest, meta: RequestMeta): Promise<BreachDto> {
    this.notFuture(body.detected_at, body.occurred_at);
    const id = newId();
    await withTenant(this.db, p.tenantId, async (tx) => {
      await tx.insert(breachIncidents).values({
        id, tenantId: p.tenantId, title: body.title, description: body.description, detectedAt: new Date(body.detected_at),
        occurredAt: body.occurred_at ? new Date(body.occurred_at) : null, dataCategories: body.data_categories, affectedEstimate: body.affected_estimate ?? null,
        severity: body.severity, highRiskToPeople: body.high_risk_to_people, reportedBy: p.userId, updatedBy: p.userId,
      });
      await this.record(tx, p, 'privacy.breach.create', 'breach_incident', id, meta, undefined, { severity: body.severity, high_risk_to_people: body.high_risk_to_people });
    });
    return this.getBreach(p, id);
  }

  async updateBreach(p: Principal, id: string, body: BreachUpdateRequest, meta: RequestMeta): Promise<BreachDto> {
    this.notFuture(body.occurred_at, body.contained_at, body.regulator_notified_at, body.people_notified_at);
    await withTenant(this.db, p.tenantId, async (tx) => {
      const [b] = await tx.select().from(breachIncidents).where(eq(breachIncidents.id, id)).for('update');
      if (!b) throw notFound('Incident');
      if (b.status === 'closed') throw closed('incident');
      const date = (v: string | null | undefined) => (v === undefined ? undefined : v === null ? null : new Date(v));
      const set: Partial<Breach> = {
        description: body.description, occurredAt: date(body.occurred_at), dataCategories: body.data_categories, affectedEstimate: body.affected_estimate,
        severity: body.severity, highRiskToPeople: body.high_risk_to_people, containedAt: date(body.contained_at),
        regulatorNotifiedAt: date(body.regulator_notified_at), peopleNotifiedAt: date(body.people_notified_at), rootCause: body.root_cause, actions: body.actions,
      };
      for (const k of Object.keys(set) as (keyof typeof set)[]) if (set[k] === undefined) delete set[k];
      const next = { ...b, ...set };
      if (next.occurredAt && next.occurredAt > b.detectedAt) throw new AppError(422, 'VALIDATION_FAILED', 'It cannot have occurred after it was detected');
      if (body.close) {
        const missing = [!next.containedAt && 'when it was contained', !next.rootCause && 'the root cause'].filter(Boolean);
        if (missing.length) throw new AppError(422, 'NOT_READY', `Record ${missing.join(' and ')} before closing`);
      }
      await tx.update(breachIncidents)
        .set({ ...set, ...(body.close ? { status: 'closed' as const, closedAt: new Date() } : {}), updatedBy: p.userId, updatedAt: new Date() })
        .where(eq(breachIncidents.id, id));
      await this.record(tx, p, body.close ? 'privacy.breach.close' : 'privacy.breach.update', 'breach_incident', id, meta, undefined, {
        fields: Object.keys(set), ...(body.close ? { closed: true } : {}),
      });
    });
    return this.getBreach(p, id);
  }

  async listBreaches(p: Principal): Promise<BreachDto[]> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const rows = await tx.select().from(breachIncidents).orderBy(asc(breachIncidents.status), desc(breachIncidents.detectedAt)).limit(200);
      return this.breachDtos(tx, rows);
    });
  }

  async getBreach(p: Principal, id: string): Promise<BreachDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const [b] = await tx.select().from(breachIncidents).where(eq(breachIncidents.id, id));
      if (!b) throw notFound('Incident');
      return (await this.breachDtos(tx, [b]))[0]!;
    });
  }

  private async breachDtos(tx: Tx, rows: Breach[], now = new Date()): Promise<BreachDto[]> {
    const s = await this.settingsIn(tx);
    const names = await userNames(tx, rows.map((r) => r.reportedBy));
    return rows.map((b) => {
      const regulatorDue = new Date(b.detectedAt.getTime() + s.breach_regulator_hours * HOUR);
      const peopleDue = b.highRiskToPeople ? new Date(b.detectedAt.getTime() + s.breach_subject_hours * HOUR) : null;
      const warnings: string[] = [];
      if (b.status === 'open') {
        if (!b.regulatorNotifiedAt && now > regulatorDue) warnings.push(`POTRAZ notification is overdue (due ${s.breach_regulator_hours} h after detection).`);
        else if (!b.regulatorNotifiedAt) warnings.push(`Decide whether to notify POTRAZ before ${regulatorDue.toISOString()}.`);
        if (peopleDue && !b.peopleNotifiedAt) warnings.push(now > peopleDue ? 'Telling the affected people is overdue.' : `Tell the affected people before ${peopleDue.toISOString()}.`);
        if (!b.containedAt) warnings.push('Not contained yet.');
      }
      return {
        id: b.id, title: b.title, description: b.description, detected_at: b.detectedAt.toISOString(), occurred_at: b.occurredAt?.toISOString() ?? null,
        data_categories: b.dataCategories as DataCategory[], affected_estimate: b.affectedEstimate, severity: b.severity, high_risk_to_people: b.highRiskToPeople,
        contained_at: b.containedAt?.toISOString() ?? null, regulator_notified_at: b.regulatorNotifiedAt?.toISOString() ?? null,
        people_notified_at: b.peopleNotifiedAt?.toISOString() ?? null, regulator_due_at: regulatorDue.toISOString(), people_due_at: peopleDue?.toISOString() ?? null,
        warnings, root_cause: b.rootCause, actions: b.actions, status: b.status, closed_at: b.closedAt?.toISOString() ?? null,
        reported_by: names.get(b.reportedBy) ?? null, updated_at: b.updatedAt.toISOString(),
      };
    });
  }

  private notFuture(...values: (string | null | undefined)[]): void {
    const limit = Date.now() + 5 * 60_000; // small clock-skew allowance
    if (values.some((v) => v && new Date(v).getTime() > limit)) throw new AppError(422, 'VALIDATION_FAILED', 'Times cannot be in the future');
  }

  // ---- Record of processing ---------------------------------------------------------------------------------------

  /** Generated from what LendGrid does and this deployment's providers. A draft the DPO checks with counsel. */
  async ropa(p: Principal, meta: RequestMeta): Promise<RopaDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const s = await this.settingsIn(tx);
      const counts = await this.borrowers.countsIn(tx);
      const organisation = (await this.tenancy.getTenant(tx, p.tenantId))?.name ?? '';
      await this.record(tx, p, 'privacy.ropa.generate', 'privacy_settings', p.tenantId, meta);
      const c = this.config;
      const sms = c.SMS_PROVIDER === 'esms' ? 'eSMS Africa (SMS delivery)' : c.SMS_PROVIDER === 'africala' ? 'Africala / SMSALA (SMS delivery)' : null;
      const storage = c.FILE_STORAGE === 's3' ? `S3-compatible object storage (${c.S3_ENDPOINT ? new URL(c.S3_ENDPOINT).host : `AWS ${c.S3_REGION}`})` : 'Local disk on the application server (development only)';
      const hosting = 'LendGrid application and database hosting (GhostGrid Technologies, processor)';
      const today = todayInHarare();
      const expiresIn = s.licence_expires_on ? Math.round((Date.parse(s.licence_expires_on) - Date.parse(today)) / 86_400_000) : null;
      const retention = 'Not yet set: the retention schedule needs legal advice (AML record-keeping period [verify]: 5 or 7 years after the relationship ends).';
      const baseSecurity = ['Encryption in transit (TLS)', 'Per-tenant row-level security in the database', 'Role-based access with maker-checker on sensitive actions', 'Audit log of every change and every full-PII read'];
      const open: string[] = [];
      if (!s.dpo_user_id) open.push('Name a Data Protection Officer in the privacy settings.');
      if (!s.licence_reference) open.push('Record the POTRAZ data controller licence reference and expiry date.');
      else if (expiresIn !== null && expiresIn < 90) open.push(`The licence expires in ${expiresIn} days: apply for renewal at least 3 months before expiry.`);
      if (!sms) open.push('No SMS provider configured: confirm how borrowers receive offers and reminders.');
      if (c.FILE_STORAGE !== 's3') open.push('Files are on local disk: production must use S3-compatible storage.');
      open.push('Confirm lawful bases and retention periods with counsel; this record is generated and must be reviewed.');
      open.push('Complete a data protection impact assessment for credit scoring and statement analysis (profiling).');
      return {
        generated_at: new Date().toISOString(), organisation,
        controller_note: `${organisation} decides why and how borrower data is used, so it is the data controller.`,
        processor: 'GhostGrid Technologies runs LendGrid on the controller\'s behalf (processor). A data processing agreement should cover this.',
        dpo: s.dpo_name,
        licence: { reference: s.licence_reference, expires_on: s.licence_expires_on, expires_in_days: expiresIn },
        data_subjects: { borrowers_total: counts.total, borrowers_active: counts.active },
        activities: [
          {
            name: 'Borrower onboarding and KYC', purpose: 'Identify borrowers and meet anti-money-laundering duties.',
            lawful_basis: 'Legal obligation (AML/KYC) and consent to data processing [verify].', categories: ['identity', 'contact', 'location', 'photos_documents'],
            recipients: [hosting, storage], retention, security: [...baseSecurity, 'National ID encrypted (AES-GCM) with blind-index search', 'Uploaded files virus-scanned'],
          },
          {
            name: 'Credit assessment and scoring', purpose: 'Decide whether to lend and how much, using an explainable scorecard.',
            lawful_basis: 'Consent (credit bureau check) and steps before entering a contract [verify].', categories: ['financial', 'credit_scores', 'loan_and_payment_history'],
            recipients: [hosting], retention, security: [...baseSecurity, 'Score inputs encrypted and stored for replay', 'Protected characteristics never used as features'],
          },
          {
            name: 'Mobile money statement analysis', purpose: 'Estimate income and spending from statements the borrower provides.',
            lawful_basis: 'Consent (statement analysis), checked before every analysis.', categories: ['mobile_money_statements', 'financial'],
            recipients: [hosting, storage], retention, security: [...baseSecurity, 'Statement rows encrypted; only derived figures shown'],
          },
          {
            name: 'Loan servicing, payments and collections', purpose: 'Pay out loans, receive repayments, send reminders and recover arrears.',
            lawful_basis: 'Performance of the loan contract.', categories: ['contact', 'financial', 'loan_and_payment_history'],
            recipients: [hosting, ...(sms ? [sms] : []), 'Paynow (repayment checkout)', 'EcoCash / EcoPay (wallet payouts by batch file)'],
            retention, security: [...baseSecurity, 'Reminders limited to contact hours and caps; no third-party disclosure'],
          },
          {
            name: 'Fraud prevention', purpose: 'Flag possible fraud for review by a person (rules only, within this lender).',
            lawful_basis: 'Legitimate interest in preventing fraud [verify].', categories: ['contact', 'location', 'loan_and_payment_history'],
            recipients: [hosting], retention, security: [...baseSecurity, 'No data shared with other lenders'],
          },
        ],
        open_items: open,
      };
    });
  }

  private async record(tx: Tx, p: Principal, action: string, entityType: string, entityId: string, meta: RequestMeta, before?: Record<string, unknown>, after?: Record<string, unknown>) {
    await this.audit.record(tx, {
      tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action, entityType, entityId,
      ...(before ? { before } : {}), ...(after ? { after } : {}), meta,
    });
  }
}
