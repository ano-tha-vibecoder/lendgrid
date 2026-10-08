import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, count, desc, eq, gte, lte } from 'drizzle-orm';
import { newId, notificationSettings, notificationTemplates, notifications, withTenant, type Db, type Language, type SuppressionReason, type Tx } from '@lendgrid/db';
import {
  DEFAULT_TEMPLATES, renderTemplate, TEMPLATE_CODES, type DispatchResultDto, type NotificationDto, type NotificationSettingsDto, type TemplateCode, type TemplateDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { CryptoService } from '../../common/crypto.service.js';
import { DB } from '../../common/database.js';
import { SMS_SENDER, type SmsSender } from '../../common/sms.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { BorrowersService, ConsentsService } from '../borrowers/index.js';
import type { Principal } from '../identity/index.js';
import { LoansService } from '../loans/index.js';

/** Africa/Harare is UTC+2 all year (no DST), so local wall-clock times map to fixed offsets. */
const HARARE = '+02:00';
const MAX_ATTEMPTS = 3;
const toAad = (tenantId: string, id: string) => `${tenantId}|notifications.to|${id}`;
const hhmm = (t: string) => t.slice(0, 5);
export const harareDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const harareTime = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Harare', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
/** A business date at a local wall-clock time, as an instant. */
export const atHarare = (date: string, time: string) => new Date(`${date}T${hhmm(time)}:00${HARARE}`);

const DEFAULT_SETTINGS: NotificationSettingsDto = { reminders_enabled: true, send_from: '08:00', send_until: '18:00', max_per_day: 1, max_per_week: 3, reminder_offsets: [-3, 0, 1, 7] };

export interface QueueRequest {
  tenantId: string;
  borrowerId: string;
  loanId: string | null;
  code: TemplateCode;
  /** One message per purpose; queuing the same key again does nothing. */
  dedupeKey: string;
  vars: Record<string, string>;
  /** Business date the message belongs to: sent within that day's contact hours, or not at all. */
  on: string;
}

/**
 * Automated SMS with collections-conduct guardrails (docs/02-PRODUCT.md §6.1 H, docs/08): messages are queued with a
 * dedupe key, then the dispatcher sends only inside the tenant's contact hours, under the per-borrower daily and weekly
 * caps, to a verified number of a borrower who still consents, and only while the money is still owed. Anything held
 * back is kept as `suppressed` with the reason.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger('Notifications');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly borrowers: BorrowersService,
    private readonly consents: ConsentsService,
    private readonly loans: LoansService,
  ) {}

  // ---------------------------------------------------------------------------------------------------------------
  // Settings and wording

  async settingsIn(tx: Tx): Promise<NotificationSettingsDto> {
    const [s] = await tx.select().from(notificationSettings);
    if (!s) return DEFAULT_SETTINGS;
    return {
      reminders_enabled: s.remindersEnabled, send_from: hhmm(s.sendFrom), send_until: hhmm(s.sendUntil), max_per_day: s.maxPerDay, max_per_week: s.maxPerWeek,
      reminder_offsets: s.reminderOffsets,
    };
  }

  async settings(p: Principal): Promise<NotificationSettingsDto> {
    return withTenant(this.db, p.tenantId, (tx) => this.settingsIn(tx));
  }

  async updateSettings(p: Principal, body: NotificationSettingsDto, meta: RequestMeta): Promise<NotificationSettingsDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const before = await this.settingsIn(tx);
      const row = {
        remindersEnabled: body.reminders_enabled, sendFrom: body.send_from, sendUntil: body.send_until, maxPerDay: body.max_per_day, maxPerWeek: body.max_per_week,
        reminderOffsets: [...new Set(body.reminder_offsets)].sort((a, b) => a - b), updatedBy: p.userId, updatedAt: new Date(),
      };
      await tx.insert(notificationSettings).values({ tenantId: p.tenantId, ...row }).onConflictDoUpdate({ target: notificationSettings.tenantId, set: row });
      const after = await this.settingsIn(tx);
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'notification_settings.update', entityType: 'tenant', entityId: p.tenantId, before: { ...before }, after: { ...after }, meta });
      return after;
    });
  }

  async templates(p: Principal): Promise<TemplateDto[]> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const overrides = await tx.select().from(notificationTemplates);
      return TEMPLATE_CODES.flatMap((code) => (['en', 'sn', 'nd'] as const).map((language) => {
        const o = overrides.find((x) => x.code === code && x.language === language);
        return { code, language, body: o?.body ?? DEFAULT_TEMPLATES[code][language], is_default: !o, default_body: DEFAULT_TEMPLATES[code][language] };
      }));
    });
  }

  async saveTemplate(p: Principal, code: TemplateCode, language: Language, body: string | null, meta: RequestMeta): Promise<TemplateDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      if (body === null) {
        await tx.delete(notificationTemplates).where(and(eq(notificationTemplates.code, code), eq(notificationTemplates.language, language)));
      } else {
        await tx.insert(notificationTemplates).values({ id: newId(), tenantId: p.tenantId, code, language, body, updatedBy: p.userId })
          .onConflictDoUpdate({ target: [notificationTemplates.tenantId, notificationTemplates.code, notificationTemplates.channel, notificationTemplates.language], set: { body, updatedBy: p.userId, updatedAt: new Date() } });
      }
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: body === null ? 'notification_template.reset' : 'notification_template.save', entityType: 'notification_template', entityId: null, after: { code, language }, meta });
    });
    return (await this.templates(p)).find((t) => t.code === code && t.language === language)!;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Queue (inside the daily job's transaction) and dispatch

  /** Renders in the borrower's language and queues, unless this purpose was queued before. Returns true if new. */
  async queue(tx: Tx, req: QueueRequest, settings: NotificationSettingsDto): Promise<boolean> {
    const [exists] = await tx.select({ id: notifications.id }).from(notifications).where(eq(notifications.dedupeKey, req.dedupeKey));
    if (exists) return false;
    const contact = await this.borrowers.smsContact(tx, req.borrowerId);
    const [override] = await tx.select().from(notificationTemplates).where(and(eq(notificationTemplates.code, req.code), eq(notificationTemplates.language, contact.language)));
    const body = renderTemplate(override?.body ?? DEFAULT_TEMPLATES[req.code][contact.language], { first_name: contact.firstName, ...req.vars }).slice(0, 480);
    const id = newId();
    const to = contact.phoneE164 && contact.verified ? this.crypto.encrypt(new TextEncoder().encode(contact.phoneE164), toAad(req.tenantId, id)) : null;
    const [row] = await tx.insert(notifications).values({
      id, tenantId: req.tenantId, borrowerId: req.borrowerId, loanId: req.loanId, templateCode: req.code, language: contact.language, dedupeKey: req.dedupeKey,
      toAddressEnc: to, bodyRendered: body, scheduledFor: atHarare(req.on, settings.send_from), expiresAt: atHarare(req.on, settings.send_until),
      ...(to ? {} : { status: 'suppressed' as const, suppressionReason: 'no_verified_phone' as const }),
    }).onConflictDoNothing().returning({ id: notifications.id });
    return !!row;
  }

  /** Sends what is due now. Safe to run often and concurrently: each message is locked and decided in its own transaction. */
  async dispatch(tenantId: string, now: Date = new Date()): Promise<DispatchResultDto> {
    const result: DispatchResultDto = { sent: 0, suppressed: 0, failed: 0, waiting: 0 };
    const { settings, due } = await withTenant(this.db, tenantId, async (tx) => ({
      settings: await this.settingsIn(tx),
      due: await tx.select({ id: notifications.id }).from(notifications)
        .where(and(eq(notifications.status, 'queued'), lte(notifications.scheduledFor, now))).orderBy(asc(notifications.scheduledFor), asc(notifications.createdAt)).limit(500),
    }));
    const local = harareTime(now);
    const inHours = local >= settings.send_from && local < settings.send_until;
    for (const { id } of due) {
      const outcome = await withTenant(this.db, tenantId, async (tx) => {
        const [n] = await tx.select().from(notifications).where(eq(notifications.id, id)).for('update');
        if (!n || n.status !== 'queued') return 'skip' as const;
        const suppress = async (reason: SuppressionReason) => {
          await tx.update(notifications).set({ status: 'suppressed', suppressionReason: reason }).where(eq(notifications.id, id));
          return 'suppressed' as const;
        };
        if (now >= n.expiresAt) return suppress('outside_hours');
        if (!settings.reminders_enabled) return suppress('reminders_off');
        if (!inHours) return 'waiting' as const;
        if (!n.toAddressEnc) return suppress('no_verified_phone');
        if (n.loanId && n.templateCode.startsWith('REMINDER_') && !(await this.stillOwed(tx, n.loanId, n.dedupeKey))) return suppress('paid');
        if (!(await this.consents.hasActiveConsent(tx, n.borrowerId, 'data_processing'))) return suppress('consent_revoked');
        const dayStart = atHarare(harareDate(now), '00:00');
        const [today] = await tx.select({ n: count() }).from(notifications).where(and(eq(notifications.borrowerId, n.borrowerId), eq(notifications.status, 'sent'), gte(notifications.sentAt, dayStart)));
        const [week] = await tx.select({ n: count() }).from(notifications).where(and(eq(notifications.borrowerId, n.borrowerId), eq(notifications.status, 'sent'), gte(notifications.sentAt, new Date(now.getTime() - 7 * 86_400_000))));
        if ((today?.n ?? 0) >= settings.max_per_day || (week?.n ?? 0) >= settings.max_per_week) return suppress('frequency_cap');
        try {
          await this.sms.send(this.crypto.decrypt(n.toAddressEnc, toAad(tenantId, id)).toString('utf8'), n.bodyRendered);
        } catch (err) {
          const attempts = n.attempts + 1;
          await tx.update(notifications).set({ attempts, lastError: (err as Error).message.slice(0, 300), ...(attempts >= MAX_ATTEMPTS ? { status: 'failed' as const } : {}) }).where(eq(notifications.id, id));
          return attempts >= MAX_ATTEMPTS ? ('failed' as const) : ('waiting' as const);
        }
        await tx.update(notifications).set({ status: 'sent', sentAt: now, attempts: n.attempts + 1, lastError: null }).where(eq(notifications.id, id));
        return 'sent' as const;
      });
      if (outcome !== 'skip') result[outcome] += 1;
    }
    if (result.sent || result.failed) this.logger.log(`Tenant ${tenantId}: ${result.sent} sent, ${result.suppressed} held back, ${result.failed} failed`);
    return result;
  }

  async list(p: Principal, filter: { loanId?: string; borrowerId?: string }): Promise<NotificationDto[]> {
    return withTenant(this.db, p.tenantId, (tx) => this.listIn(tx, filter));
  }

  async listIn(tx: Tx, filter: { loanId?: string; borrowerId?: string }): Promise<NotificationDto[]> {
    const rows = await tx.select().from(notifications)
      .where(and(filter.loanId ? eq(notifications.loanId, filter.loanId) : undefined, filter.borrowerId ? eq(notifications.borrowerId, filter.borrowerId) : undefined))
      .orderBy(desc(notifications.scheduledFor)).limit(100);
    return rows.map((n) => ({
      id: n.id, borrower_id: n.borrowerId, loan_id: n.loanId, template_code: n.templateCode, language: n.language, body: n.bodyRendered, status: n.status,
      suppression_reason: n.suppressionReason, scheduled_for: n.scheduledFor.toISOString(), sent_at: n.sentAt?.toISOString() ?? null, last_error: n.lastError,
    }));
  }

  /** Reminder keys end in `:<loan id>:<instalment seq>`; the reminder is moot once that instalment is paid. */
  private async stillOwed(tx: Tx, loanId: string, dedupeKey: string): Promise<boolean> {
    const seq = Number(dedupeKey.split(':').at(-1));
    if (!Number.isInteger(seq)) return true;
    return (await this.loans.installmentOutstanding(tx, loanId, seq)) > 0n;
  }
}

export function assertTemplateCode(code: string): TemplateCode {
  if (!(TEMPLATE_CODES as readonly string[]).includes(code)) throw new AppError(404, 'NOT_FOUND', 'Unknown template');
  return code as TemplateCode;
}
