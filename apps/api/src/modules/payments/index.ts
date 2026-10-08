import { Body, Controller, Get, Headers, HttpCode, Module, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  PayCheckoutRequest, PaymentAllocateRequest, PaymentCaptureRequest, PaymentChannelCreateRequest, PaymentChannelUpdateRequest, PaymentImportRequest,
  PaymentLinkCreateRequest, PaymentListQuery, PaymentReverseRequest, ReconciliationQuery,
  type CheckoutDto, type PayLinkPageDto, type PaymentChannelDto, type PaymentDto, type PaymentImportResultDto, type PaymentLinkDto, type ReconciliationDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { todayInHarare } from '../../common/business-date.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { BorrowersModule } from '../borrowers/index.js';
import { CurrentPrincipal, Public, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { LedgerModule } from '../ledger/index.js';
import { LoansModule } from '../loans/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { GatewayService } from './gateway.service.js';
import { PaymentsService } from './payments.service.js';

export { GatewayService } from './gateway.service.js';
export { PaymentsService } from './payments.service.js';

const uuid = () => new ParseUUIDPipe();

function idempotencyKey(value: string | undefined): string {
  if (!value || !/^[A-Za-z0-9._:-]{8,100}$/.test(value)) {
    throw new AppError(428, 'IDEMPOTENCY_KEY_REQUIRED', 'An Idempotency-Key header is required', 'Send a unique key (8–100 letters, digits, ._:-) per payment; reuse it to retry.');
  }
  return value;
}

@Controller()
class PaymentsController {
  constructor(private readonly payments: PaymentsService, private readonly gateways: GatewayService) {}

  @RequirePermission('loan.read')
  @Get('payments')
  async list(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(PaymentListQuery)) q: z.infer<typeof PaymentListQuery>): Promise<{ data: PaymentDto[] }> {
    return { data: await this.payments.list(p, q) };
  }

  @RequirePermission('loan.read')
  @Get('payments/:id')
  get(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string): Promise<PaymentDto> {
    return this.payments.get(p, id);
  }

  /** Cash or bank money taken in by staff. Money-moving POST: Idempotency-Key required (CLAUDE.md rule 6). */
  @RequirePermission('payment.write')
  @Post('payments')
  @HttpCode(201)
  capture(
    @CurrentPrincipal() p: Principal, @Body(new ZodPipe(PaymentCaptureRequest)) body: PaymentCaptureRequest, @Headers('idempotency-key') key: string | undefined,
    @ReqMeta() meta: RequestMeta,
  ): Promise<PaymentDto> {
    return this.payments.capture(p, body, idempotencyKey(key), meta);
  }

  @RequirePermission('payment.write')
  @Post('payments/import')
  @HttpCode(200)
  import(
    @CurrentPrincipal() p: Principal, @Body(new ZodPipe(PaymentImportRequest)) body: PaymentImportRequest, @Headers('idempotency-key') key: string | undefined,
    @ReqMeta() meta: RequestMeta,
  ): Promise<PaymentImportResultDto> {
    return this.payments.import(p, body, body.dry_run ? (key ?? 'dry-run-only') : idempotencyKey(key), meta);
  }

  /** Resolve suspense: put an unmatched payment on a loan. */
  @RequirePermission('payment.write')
  @Post('payments/:id/allocate')
  @HttpCode(200)
  allocate(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(PaymentAllocateRequest)) body: { loan_id: string }, @ReqMeta() meta: RequestMeta): Promise<PaymentDto> {
    return this.payments.allocate(p, id, body.loan_id, meta);
  }

  /** Maker: ask for a reversal. A second person approves it. */
  @RequirePermission('payment.write')
  @Post('payments/:id/reverse')
  @HttpCode(200)
  reverse(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(PaymentReverseRequest)) body: { reason: string }, @ReqMeta() meta: RequestMeta): Promise<PaymentDto> {
    return this.payments.requestReversal(p, id, body.reason, meta);
  }

  @RequirePermission('payment.reverse.approve')
  @Post('payments/:id/reverse/approve')
  @HttpCode(200)
  approveReversal(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ReqMeta() meta: RequestMeta): Promise<PaymentDto> {
    return this.payments.approveReversal(p, id, meta);
  }

  @RequirePermission('payment.write')
  @Post('payments/:id/reverse/reject')
  @HttpCode(200)
  rejectReversal(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ReqMeta() meta: RequestMeta): Promise<PaymentDto> {
    return this.payments.rejectReversal(p, id, meta);
  }

  @RequirePermission('payment.link')
  @Post('payment-links')
  @HttpCode(201)
  link(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(PaymentLinkCreateRequest)) body: PaymentLinkCreateRequest, @ReqMeta() meta: RequestMeta): Promise<PaymentLinkDto> {
    return this.gateways.createLink(p, body, meta);
  }

  @RequirePermission('payment.write')
  @Get('reconciliation')
  reconciliation(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(ReconciliationQuery)) q: z.infer<typeof ReconciliationQuery>): Promise<ReconciliationDto> {
    return this.payments.reconciliation(p, q.date ?? todayInHarare(), q.currency);
  }

  @RequirePermission('loan.read')
  @Get('payment-channels')
  async channels(@CurrentPrincipal() p: Principal): Promise<{ data: PaymentChannelDto[] }> {
    return { data: await this.gateways.channels(p) };
  }

  @RequirePermission('payment_channel.manage')
  @Post('payment-channels')
  @HttpCode(201)
  createChannel(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(PaymentChannelCreateRequest)) body: PaymentChannelCreateRequest, @ReqMeta() meta: RequestMeta): Promise<PaymentChannelDto> {
    return this.gateways.createChannel(p, body, meta);
  }

  @RequirePermission('payment_channel.manage')
  @Patch('payment-channels/:id')
  updateChannel(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(PaymentChannelUpdateRequest)) body: { status: 'active' | 'disabled' }, @ReqMeta() meta: RequestMeta): Promise<PaymentChannelDto> {
    return this.gateways.updateChannel(p, id, body.status, meta);
  }
}

/** Borrower-facing pay links (docs/07-API-SPEC.md §2.12): public, token-based, rate-limited. */
@Controller('p')
class PayLinkController {
  constructor(private readonly gateways: GatewayService) {}

  @Public()
  @Get(':org/:token')
  page(@Param('org') org: string, @Param('token') token: string): Promise<PayLinkPageDto> {
    return this.gateways.page(org, token);
  }

  @Public()
  @Post(':org/:token/pay')
  @HttpCode(201)
  pay(@Param('org') org: string, @Param('token') token: string, @Body(new ZodPipe(PayCheckoutRequest)) body: PayCheckoutRequest, @ReqMeta() meta: RequestMeta): Promise<CheckoutDto> {
    return this.gateways.startCheckout(org, token, body, meta);
  }

  @Public()
  @Get(':org/:token/checkouts/:id')
  checkout(@Param('org') org: string, @Param('token') token: string, @Param('id') id: string): Promise<CheckoutDto> {
    return this.gateways.checkoutStatus(org, token, id);
  }
}

/** Inbound gateway notifications (docs/07-API-SPEC.md §2.11): public, verified by the provider's hash. */
@Controller('webhooks')
class WebhooksController {
  constructor(private readonly gateways: GatewayService) {}

  @Public()
  @Post('paynow/:org/:channel')
  @HttpCode(200)
  async paynow(@Param('org') org: string, @Param('channel') channel: string, @Body() body: unknown): Promise<{ received: true }> {
    const fields = Object.fromEntries(Object.entries(body && typeof body === 'object' ? body : {}).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
    await this.gateways.paynowResult(org, channel, fields);
    return { received: true };
  }
}

@Module({
  imports: [AuditModule, BorrowersModule, LedgerModule, LoansModule, TenancyModule],
  controllers: [PaymentsController, PayLinkController, WebhooksController],
  providers: [PaymentsService, GatewayService],
  exports: [PaymentsService, GatewayService],
})
export class PaymentsModule {}
