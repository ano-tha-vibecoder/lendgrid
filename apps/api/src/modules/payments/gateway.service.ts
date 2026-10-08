import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, ne } from 'drizzle-orm';
import { newId, paymentChannels, paymentCheckouts, paymentLinks, payments, webhookEvents, withTenant, type Db, type Tx } from '@lendgrid/db';
import { money, parse, toDecimalString } from '@lendgrid/money';
import type {
  CheckoutDto, PayCheckoutRequest, PayLinkPageDto, PaymentChannelCreateRequest, PaymentChannelDto, PaymentLinkCreateRequest, PaymentLinkDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { todayInHarare } from '../../common/business-date.js';
import { CryptoService } from '../../common/crypto.service.js';
import { DB } from '../../common/database.js';
import {
  GatewayUnavailable, PaynowGateway, SimulatedPaynowGateway, type CollectionGateway, type GatewayStatus,
} from '../../common/payment-gateway.js';
import { RateLimiter } from '../../common/rate-limiter.js';
import { SMS_SENDER, type SmsSender } from '../../common/sms.js';
import { APP_CONFIG, type AppConfig } from '../../config.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { BorrowersService } from '../borrowers/index.js';
import type { Principal } from '../identity/index.js';
import { LoansService } from '../loans/index.js';
import { TenancyService } from '../tenancy/index.js';
import { PaymentsService } from './payments.service.js';

type Channel = typeof paymentChannels.$inferSelect;
type Checkout = typeof paymentCheckouts.$inferSelect;
type Link = typeof paymentLinks.$inferSelect;

const LINK_TTL_DAYS = 7;
const POLL_EVERY_MS = 4_000;
const credAad = (tenantId: string, id: string) => `${tenantId}|payment_channels.credentials|${id}`;
const fmt = (minor: bigint, currency: string) => toDecimalString(money(minor, currency));
const maskTail = (s: string) => `****${s.slice(-4)}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const linkGone = () => new AppError(404, 'NOT_FOUND', 'This payment link is not valid', 'Ask your loan officer for a new link.');

/**
 * Gateway collections: tenant gateway channels, pay links sent to borrowers, checkouts started from them, and the
 * gateway's result URL. A checkout is never re-sent: an uncertain one is resolved by polling (CLAUDE.md rule 6), and
 * the payment it produces is deduplicated on the gateway's reference by PaymentsService.receive.
 */
@Injectable()
export class GatewayService {
  private readonly logger = new Logger('Gateways');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
    private readonly crypto: CryptoService,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
    private readonly tenancy: TenancyService,
    private readonly loans: LoansService,
    private readonly borrowers: BorrowersService,
    private readonly payments: PaymentsService,
  ) {}

  // ---------------------------------------------------------------------------------------------------------------
  // Channels (Admin)

  async channels(p: Principal): Promise<PaymentChannelDto[]> {
    const slug = await this.slug(p.tenantId);
    return withTenant(this.db, p.tenantId, async (tx) => (await tx.select().from(paymentChannels).orderBy(desc(paymentChannels.createdAt))).map((c) => this.channelDto(c, slug)));
  }

  async createChannel(p: Principal, body: PaymentChannelCreateRequest, meta: RequestMeta): Promise<PaymentChannelDto> {
    if (body.mode === 'simulator' && this.config.NODE_ENV === 'production') throw new AppError(422, 'VALIDATION_FAILED', 'The simulator moves no money and is not allowed in production');
    const id = newId();
    const row = await withTenant(this.db, p.tenantId, async (tx) => {
      await tx.update(paymentChannels).set({ status: 'disabled' }).where(and(eq(paymentChannels.currency, body.currency), eq(paymentChannels.status, 'active')));
      const creds = body.mode === 'live' ? JSON.stringify({ integration_id: body.integration_id, integration_key: body.integration_key }) : null;
      const [out] = await tx.insert(paymentChannels).values({
        id, tenantId: p.tenantId, provider: 'paynow', name: body.name, currency: body.currency, mode: body.mode,
        credentialsEnc: creds ? this.crypto.encrypt(new TextEncoder().encode(creds), credAad(p.tenantId, id)) : null,
        config: { ...(body.auth_email ? { auth_email: body.auth_email } : {}), ...(body.integration_id ? { integration_id_masked: maskTail(body.integration_id) } : {}) },
        createdBy: p.userId,
      }).returning();
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'payment_channel.create', entityType: 'payment_channel', entityId: id,
        after: { provider: 'paynow', currency: body.currency, mode: body.mode }, meta,
      });
      return out!;
    });
    return this.channelDto(row, await this.slug(p.tenantId));
  }

  async updateChannel(p: Principal, id: string, status: 'active' | 'disabled', meta: RequestMeta): Promise<PaymentChannelDto> {
    const row = await withTenant(this.db, p.tenantId, async (tx) => {
      const [c] = await tx.select().from(paymentChannels).where(eq(paymentChannels.id, id)).for('update');
      if (!c) throw new AppError(404, 'NOT_FOUND', 'Payment channel not found');
      if (status === 'active') {
        if (c.mode === 'simulator' && this.config.NODE_ENV === 'production') throw new AppError(422, 'VALIDATION_FAILED', 'The simulator is not allowed in production');
        await tx.update(paymentChannels).set({ status: 'disabled' }).where(and(eq(paymentChannels.currency, c.currency), eq(paymentChannels.status, 'active')));
      }
      const [out] = await tx.update(paymentChannels).set({ status, updatedAt: new Date() }).where(eq(paymentChannels.id, id)).returning();
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: `payment_channel.${status}`, entityType: 'payment_channel', entityId: id, meta });
      return out!;
    });
    return this.channelDto(row, await this.slug(p.tenantId));
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Pay links (staff) and the public pay page

  async createLink(p: Principal, body: PaymentLinkCreateRequest, meta: RequestMeta): Promise<PaymentLinkDto> {
    const token = randomBytes(16).toString('base64url');
    const slug = await this.slug(p.tenantId);
    const url = `${this.config.payPageUrl}/p/${slug}/${token}`;
    const { link, target } = await withTenant(this.db, p.tenantId, async (tx) => {
      const target = await this.loans.repaymentTarget(tx, body.loan_id);
      if (target.state !== 'ACTIVE' && target.state !== 'IN_ARREARS') throw new AppError(409, 'LOAN_NOT_REPAYABLE', `A loan that is ${target.state} does not take repayments`);
      const amountMinor = body.amount ? parse(body.amount, target.currency).amountMinor : null;
      if (amountMinor !== null && amountMinor <= 0n) throw new AppError(422, 'VALIDATION_FAILED', 'The amount must be positive');
      const contact = body.send_sms ? await this.borrowers.smsContact(tx, target.borrowerId) : null;
      if (body.send_sms && (!contact?.phoneE164 || !contact.verified)) throw new AppError(409, 'PHONE_NOT_VERIFIED', 'The borrower’s mobile number must be verified to send a pay link');
      const id = newId();
      const [link] = await tx.insert(paymentLinks).values({
        id, tenantId: p.tenantId, loanId: target.id, tokenHash: this.crypto.blindIndex(p.tenantId, 'paylink', token), amountMinor,
        expiresAt: new Date(Date.now() + LINK_TTL_DAYS * 86_400_000), createdBy: p.userId, sentToMasked: contact?.phoneE164 ? maskTail(contact.phoneE164) : null,
      }).returning();
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'payment_link.create', entityType: 'payment_link', entityId: id,
        after: { loan_id: target.id, amount: amountMinor === null ? null : fmt(amountMinor, target.currency), sms: body.send_sms }, meta,
      });
      return { link: { ...link!, phone: contact?.phoneE164 ?? null }, target };
    });
    if (link.phone) {
      const c = target.currency === 'USD' ? 'US$' : 'ZWG ';
      const due = link.amountMinor === null ? '' : ` ${c}${fmt(link.amountMinor, target.currency)}`;
      await this.sms.send(link.phone, `Pay${due} towards loan ${target.loanNumber} with EcoCash or card: ${url} (valid ${LINK_TTL_DAYS} days). We never ask for your PIN.`);
    }
    return { id: link.id, loan_id: link.loanId, url, amount: link.amountMinor === null ? null : fmt(link.amountMinor, target.currency), expires_at: link.expiresAt.toISOString(), sent_to: link.sentToMasked };
  }

  /**
   * A pay link for an automated reminder, inside the caller's transaction. Recorded as created by the loan's officer
   * (there is no signed-in user); the token is returned only in the URL, never stored. Pass the org slug (looked up
   * before the transaction: a second query outside it would wait on it, and on PGlite never finish).
   */
  async issueSystemLink(tx: Tx, tenantId: string, slug: string, loanId: string, createdBy: string, ttlDays = LINK_TTL_DAYS): Promise<string> {
    const token = randomBytes(16).toString('base64url');
    await tx.insert(paymentLinks).values({
      id: newId(), tenantId, loanId, tokenHash: this.crypto.blindIndex(tenantId, 'paylink', token), amountMinor: null,
      expiresAt: new Date(Date.now() + ttlDays * 86_400_000), createdBy,
    });
    return `${this.config.payPageUrl}/p/${slug}/${token}`;
  }

  /** The org slug for public URLs (call outside any open transaction). */
  async slugOf(tenantId: string): Promise<string> {
    return this.slug(tenantId);
  }

  async page(slug: string, token: string): Promise<PayLinkPageDto> {
    const tenantId = await this.tenantFor(slug);
    return withTenant(this.db, tenantId, async (tx) => {
      const link = await this.findLink(tx, tenantId, token);
      const tenant = await this.tenancy.getTenant(tx, tenantId);
      const target = await this.loans.repaymentTarget(tx, link.loanId);
      const contact = await this.borrowers.smsContact(tx, target.borrowerId);
      const due = await this.amountDue(tx, link, target.id, target.currency);
      const channel = await this.activeChannel(tx, target.currency);
      const repayable = target.state === 'ACTIVE' || target.state === 'IN_ARREARS';
      const b = await this.loans.balances(tx, target.id, todayInHarare());
      return {
        lender: tenant?.name ?? 'Your lender', loan_number: target.loanNumber, borrower: initials(contact.displayName), currency: target.currency as 'USD' | 'ZWG',
        amount_due: fmt(due, target.currency), fixed_amount: link.amountMinor !== null, next_due_on: b.next_due?.due_on ?? null, expires_at: link.expiresAt.toISOString(),
        methods: channel ? ['ecocash', 'web'] : [],
        status: link.expiresAt < new Date() ? 'expired' : !repayable || due <= 0n ? 'nothing_due' : 'open',
      };
    });
  }

  /** Starts a gateway transaction for a pay link. Rate-limited per link; the payer's number is never stored in clear. */
  async startCheckout(slug: string, token: string, body: PayCheckoutRequest, meta: RequestMeta): Promise<CheckoutDto> {
    const tenantId = await this.tenantFor(slug);
    const wait = await this.limiter.hit(`checkout:${tenantId}:${token}`, 5, 10 * 60_000);
    if (wait > 0) throw new AppError(429, 'RATE_LIMITED', 'Too many payment attempts', `Try again in ${Math.ceil(wait / 60)} minute(s).`, undefined, { 'Retry-After': String(wait) });
    const { checkout, channel, loanNumber } = await withTenant(this.db, tenantId, async (tx) => {
      const link = await this.findLink(tx, tenantId, token);
      if (link.expiresAt < new Date()) throw new AppError(410, 'LINK_EXPIRED', 'This payment link has expired', 'Ask your loan officer for a new link.');
      const target = await this.loans.repaymentTarget(tx, link.loanId);
      if (target.state !== 'ACTIVE' && target.state !== 'IN_ARREARS') throw new AppError(409, 'LOAN_NOT_REPAYABLE', 'Nothing is due on this loan');
      const channel = await this.activeChannel(tx, target.currency);
      if (!channel) throw new AppError(503, 'PROVIDER_UNAVAILABLE', 'Online payment is not available right now', 'Pay at the branch or try again later.');
      const owed = parse((await this.loans.balances(tx, target.id, todayInHarare())).outstanding.total, target.currency).amountMinor;
      let amount: bigint;
      if (link.amountMinor !== null) {
        amount = link.amountMinor;
        if (body.amount && parse(body.amount, target.currency).amountMinor !== amount) throw new AppError(422, 'VALIDATION_FAILED', 'This link is for a fixed amount');
      } else {
        amount = body.amount ? parse(body.amount, target.currency).amountMinor : await this.amountDue(tx, link, target.id, target.currency);
      }
      if (amount <= 0n) throw new AppError(422, 'VALIDATION_FAILED', 'Nothing is due right now', 'Enter the amount you want to pay.');
      if (amount > owed) throw new AppError(422, 'AMOUNT_OUT_OF_RANGE', `The most you can pay is ${fmt(owed, target.currency)}`);
      const [row] = await tx.insert(paymentCheckouts).values({
        id: newId(), tenantId, loanId: target.id, linkId: link.id, channelId: channel.id, method: body.method, amountMinor: amount, currency: target.currency,
        payerMasked: body.method === 'ecocash' ? maskTail(body.phone) : null,
      }).returning();
      await this.audit.record(tx, {
        tenantId, actorType: 'system', actorId: null, action: 'payment_checkout.start', entityType: 'payment_checkout', entityId: row!.id,
        after: { loan_id: target.id, method: body.method, amount: fmt(amount, target.currency) }, meta,
      });
      return { checkout: row!, channel, loanNumber: target.loanNumber };
    });

    const started = await this.gateway(channel).start({
      reference: checkout.id, amount: fmt(checkout.amountMinor, checkout.currency), method: body.method,
      ...(body.method === 'ecocash' ? { phone: `0${body.phone.slice(-9)}` } : {}),
      description: `Loan ${loanNumber}`, returnUrl: `${this.config.payPageUrl}/p/${slug}/${token}?checkout=${checkout.id}`,
      resultUrl: `${this.config.PUBLIC_API_URL}/v1/webhooks/paynow/${slug}/${channel.id}`,
      ...(typeof channel.config.auth_email === 'string' ? { authEmail: channel.config.auth_email } : {}),
    });
    const updated = await withTenant(this.db, tenantId, async (tx) => {
      const set = started.ok
        ? { status: 'sent' as const, pollUrl: started.pollUrl, providerRef: started.providerRef }
        : { status: started.uncertain ? ('unknown' as const) : ('failed' as const), lastError: started.error };
      const [row] = await tx.update(paymentCheckouts).set({ ...set, updatedAt: new Date() }).where(eq(paymentCheckouts.id, checkout.id)).returning();
      return row!;
    });
    return {
      ...(await this.checkoutDto(tenantId, updated)),
      redirect_url: started.ok ? started.redirectUrl : null, instructions: started.ok ? started.instructions : null,
    };
  }

  /** The pay page asks until the checkout settles; between notifications we poll the gateway (at most every few seconds). */
  async checkoutStatus(slug: string, token: string, checkoutId: string): Promise<CheckoutDto> {
    const tenantId = await this.tenantFor(slug);
    if (!UUID.test(checkoutId)) throw linkGone();
    const { checkout, channel } = await withTenant(this.db, tenantId, async (tx) => {
      const link = await this.findLink(tx, tenantId, token);
      const [c] = await tx.select().from(paymentCheckouts).where(and(eq(paymentCheckouts.id, checkoutId), eq(paymentCheckouts.linkId, link.id)));
      if (!c) throw linkGone();
      const [ch] = await tx.select().from(paymentChannels).where(eq(paymentChannels.id, c.channelId));
      return { checkout: c, channel: ch! };
    });
    const due = (checkout.status === 'sent' || checkout.status === 'unknown') && checkout.pollUrl
      && (!checkout.lastPolledAt || Date.now() - checkout.lastPolledAt.getTime() >= POLL_EVERY_MS);
    if (due) {
      await withTenant(this.db, tenantId, (tx) => tx.update(paymentCheckouts).set({ lastPolledAt: new Date() }).where(eq(paymentCheckouts.id, checkout.id)));
      try {
        await this.settle(tenantId, checkout, channel, await this.gateway(channel).poll(checkout.pollUrl!));
      } catch (err) {
        if (!(err instanceof GatewayUnavailable)) throw err;
      }
    }
    const fresh = await withTenant(this.db, tenantId, async (tx) => (await tx.select().from(paymentCheckouts).where(eq(paymentCheckouts.id, checkout.id)))[0]!);
    return { ...(await this.checkoutDto(tenantId, fresh)), redirect_url: null, instructions: null };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Result URL (public, hash-verified)

  /**
   * Paynow's notification. Verify the hash, keep the notification, then confirm by polling the URL we stored when the
   * checkout started (never one from the request). Duplicate notifications find the same payment. Returns quietly for
   * anything verified, so the gateway does not retry what we already hold.
   */
  async paynowResult(slug: string, channelId: string, fields: Record<string, string>): Promise<void> {
    const tenantId = await this.tenancy.resolveSlug(slug);
    if (!tenantId || !UUID.test(channelId)) throw new AppError(404, 'NOT_FOUND', 'Unknown result URL');
    const channel = await withTenant(this.db, tenantId, async (tx) => (await tx.select().from(paymentChannels).where(eq(paymentChannels.id, channelId)))[0]);
    if (!channel) throw new AppError(404, 'NOT_FOUND', 'Unknown result URL');
    const status = this.gateway(channel).verify(fields);
    if (!status) throw new AppError(401, 'SIGNATURE_INVALID', 'The notification failed the integrity check');

    const reference = status.reference.slice(0, 100);
    const event = await withTenant(this.db, tenantId, async (tx) => {
      const [inserted] = await tx.insert(webhookEvents).values({
        id: newId(), tenantId, channelId, provider: 'paynow', externalRef: reference, providerStatus: status.rawStatus.slice(0, 40) || 'unknown',
        payload: Object.fromEntries(Object.entries(fields).filter(([k]) => k.toLowerCase() !== 'hash').map(([k, v]) => [k, String(v).slice(0, 300)])),
      }).onConflictDoNothing().returning();
      if (inserted) return inserted;
      const [prior] = await tx.select().from(webhookEvents).where(and(eq(webhookEvents.channelId, channelId), eq(webhookEvents.externalRef, reference), eq(webhookEvents.providerStatus, status.rawStatus.slice(0, 40) || 'unknown')));
      return prior!;
    });
    if (event.outcome && event.outcome !== 'error') return; // the same notification again: already handled

    let outcome: 'paid' | 'pending' | 'failed' | 'ignored' | 'error' = 'ignored';
    let error: string | null = null;
    try {
      const checkout = UUID.test(reference)
        ? await withTenant(this.db, tenantId, async (tx) => (await tx.select().from(paymentCheckouts).where(and(eq(paymentCheckouts.id, reference), eq(paymentCheckouts.channelId, channelId))))[0])
        : undefined;
      if (checkout?.pollUrl) {
        const confirmed = await this.gateway(channel).poll(checkout.pollUrl);
        outcome = await this.settle(tenantId, checkout, channel, confirmed);
      } else {
        error = 'No checkout with this reference';
      }
    } catch (err) {
      outcome = 'error';
      error = err instanceof GatewayUnavailable ? err.message : (err as Error).name;
      this.logger.warn(`Paynow notification ${event.id} not processed: ${error}`);
    }
    await withTenant(this.db, tenantId, (tx) => tx.update(webhookEvents).set({ processedAt: new Date(), outcome, error: error?.slice(0, 300) ?? null }).where(eq(webhookEvents.id, event.id)));
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals

  /** Applies a confirmed gateway status to a checkout: a paid one becomes a payment (once). */
  private async settle(tenantId: string, checkout: Checkout, channel: Channel, s: GatewayStatus): Promise<'paid' | 'pending' | 'failed'> {
    if (s.reference !== checkout.id) throw new GatewayUnavailable('The gateway answered for a different transaction');
    if (s.status === 'pending') return 'pending';
    if (s.status !== 'paid') {
      await withTenant(this.db, tenantId, (tx) =>
        tx.update(paymentCheckouts).set({ status: s.status === 'cancelled' ? 'cancelled' : 'failed', lastError: s.rawStatus.slice(0, 300), updatedAt: new Date() })
          .where(and(eq(paymentCheckouts.id, checkout.id), ne(paymentCheckouts.status, 'paid'))));
      return 'failed';
    }
    if (checkout.status === 'paid') return 'paid';
    const amount = parse(s.amount, channel.currency);
    await this.payments.receiveFromGateway(
      {
        tenantId, provider: 'paynow', providerRef: s.providerRef ?? `checkout:${checkout.id}`, source: 'gateway', amount, receivedAt: new Date(),
        receivedOn: todayInHarare(), referenceText: `Pay link checkout ${checkout.id}`, payerMasked: checkout.payerMasked, channelId: channel.id,
        checkoutId: checkout.id, loanId: checkout.loanId, capturedBy: null,
      },
      async (tx, payment) => {
        await tx.update(paymentCheckouts).set({ status: 'paid', paymentId: payment.id, providerRef: s.providerRef, lastError: null, updatedAt: new Date() })
          .where(eq(paymentCheckouts.id, checkout.id));
      },
    );
    return 'paid';
  }

  private gateway(channel: Channel): CollectionGateway {
    if (channel.mode === 'simulator') {
      if (this.config.NODE_ENV === 'production') throw new AppError(503, 'PROVIDER_UNAVAILABLE', 'The payment simulator is disabled in production');
      return new SimulatedPaynowGateway(channel.id);
    }
    const creds = JSON.parse(this.crypto.decrypt(channel.credentialsEnc!, credAad(channel.tenantId, channel.id)).toString('utf8')) as { integration_id: string; integration_key: string };
    return new PaynowGateway(creds.integration_id, creds.integration_key);
  }

  private async amountDue(tx: Tx, link: Link, loanId: string, currency: string): Promise<bigint> {
    if (link.amountMinor !== null) return link.amountMinor;
    const b = await this.loans.balances(tx, loanId, todayInHarare());
    const overdue = parse(b.overdue, currency).amountMinor;
    return overdue > 0n ? overdue : b.next_due ? parse(b.next_due.amount, currency).amountMinor : 0n;
  }

  private async activeChannel(tx: Tx, currency: string): Promise<Channel | null> {
    const [c] = await tx.select().from(paymentChannels).where(and(eq(paymentChannels.currency, currency), eq(paymentChannels.status, 'active')));
    if (!c || (c.mode === 'simulator' && this.config.NODE_ENV === 'production')) return null;
    return c;
  }

  private async findLink(tx: Tx, tenantId: string, token: string): Promise<Link> {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw linkGone();
    const [link] = await tx.select().from(paymentLinks).where(eq(paymentLinks.tokenHash, this.crypto.blindIndex(tenantId, 'paylink', token)));
    if (!link) throw linkGone();
    return link;
  }

  private async tenantFor(slug: string): Promise<string> {
    const id = /^[a-z0-9-]{2,40}$/.test(slug) ? await this.tenancy.resolveSlug(slug) : null;
    if (!id) throw linkGone();
    return id;
  }

  private async slug(tenantId: string): Promise<string> {
    return (await this.tenancy.slugFor(tenantId)) ?? tenantId;
  }

  private async checkoutDto(tenantId: string, c: Checkout): Promise<CheckoutDto> {
    const receipt = c.paymentId
      ? await withTenant(this.db, tenantId, async (tx) => (await tx.select({ n: payments.receiptNumber }).from(payments).where(eq(payments.id, c.paymentId!)))[0]?.n ?? null)
      : null;
    return {
      id: c.id, status: c.status, amount: fmt(c.amountMinor, c.currency), currency: c.currency as 'USD' | 'ZWG', method: c.method, redirect_url: null, instructions: null,
      receipt_number: receipt, error: c.status === 'failed' || c.status === 'cancelled' || c.status === 'unknown' ? c.lastError : null,
    };
  }

  private channelDto(c: Channel, slug: string): PaymentChannelDto {
    return {
      id: c.id, provider: c.provider, name: c.name, currency: c.currency as 'USD' | 'ZWG', mode: c.mode, status: c.status,
      result_url: `${this.config.PUBLIC_API_URL}/v1/webhooks/paynow/${slug}/${c.id}`,
      integration_id: typeof c.config.integration_id_masked === 'string' ? c.config.integration_id_masked : null,
      auth_email: typeof c.config.auth_email === 'string' ? c.config.auth_email : null, created_at: c.createdAt.toISOString(),
    };
  }
}

/** "Tendai Moyo" → "T. M." — enough for a payer to recognise their own loan, no more. */
function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => `${w[0]!.toUpperCase()}.`).join(' ') || '—';
}
