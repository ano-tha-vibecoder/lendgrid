import { Body, Controller, Get, Headers, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  DisbursementCancelRequest, DisbursementConfirmRequest, DisbursementCreateRequest, LoanListQuery, OfferAcceptRequest, OfferCancelRequest,
  PayoutBatchCreateRequest, PayoutResultsRequest,
  type DisbursementDto, type LoanDto, type LoanSummaryDto, type PayoutBatchDetailDto, type PayoutQueueDto, type PayoutResultsDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { ApplicationsModule } from '../applications/index.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { BorrowersModule } from '../borrowers/index.js';
import { FilesModule } from '../files/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { LedgerModule } from '../ledger/index.js';
import { ProductsModule } from '../products/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { LoansService } from './loans.service.js';
import { PayoutBatchesService } from './payout-batches.service.js';

export { LoansService, type AppliedRepayment, type DailyLoanResult, type MigrationPlan, type PortfolioRow, type RepaymentTarget } from './loans.service.js';

const uuid = () => new ParseUUIDPipe();
const DisbursementQuery = z.object({ status: z.enum(['pending_approval', 'approved', 'sent', 'confirmed', 'failed', 'unknown', 'cancelled']).optional() });

function idempotencyKey(value: string | undefined): string {
  if (!value || !/^[A-Za-z0-9._:-]{8,100}$/.test(value)) {
    throw new AppError(428, 'IDEMPOTENCY_KEY_REQUIRED', 'An Idempotency-Key header is required', 'Send a unique key (8–100 letters, digits, ._:-) per disbursement request; reuse it to retry.');
  }
  return value;
}

@Controller()
class LoansController {
  constructor(private readonly loans: LoansService) {}

  @RequirePermission('loan.offer')
  @Post('applications/:id/offer')
  @HttpCode(201)
  offer(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ReqMeta() meta: RequestMeta): Promise<LoanDto> {
    return this.loans.createOffer(p, id, meta);
  }

  @RequirePermission('loan.read')
  @Get('loans')
  async list(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(LoanListQuery)) q: z.infer<typeof LoanListQuery>): Promise<{ data: LoanSummaryDto[] }> {
    return { data: await this.loans.list(p, q) };
  }

  @RequirePermission('loan.read')
  @Get('loans/:id')
  get(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string): Promise<LoanDto> {
    return this.loans.get(p, id);
  }

  @RequirePermission('loan.offer')
  @Post('loans/:id/offer/code')
  @HttpCode(200)
  resend(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ReqMeta() meta: RequestMeta): Promise<LoanDto> {
    return this.loans.resendCode(p, id, meta);
  }

  @RequirePermission('loan.offer')
  @Post('loans/:id/offer/accept')
  @HttpCode(200)
  accept(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(OfferAcceptRequest)) body: OfferAcceptRequest, @ReqMeta() meta: RequestMeta): Promise<LoanDto> {
    return this.loans.accept(p, id, body.code, meta);
  }

  @RequirePermission('loan.offer')
  @Post('loans/:id/cancel')
  @HttpCode(200)
  cancel(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(OfferCancelRequest)) body: { reason: string }, @ReqMeta() meta: RequestMeta): Promise<LoanDto> {
    return this.loans.cancelOffer(p, id, body.reason, meta);
  }

  /** Maker: request the payout. Money-moving POST, so Idempotency-Key is required (CLAUDE.md rule 6). */
  @RequirePermission('loan.disburse.create')
  @Post('loans/:id/disbursements')
  @HttpCode(201)
  disburse(
    @CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(DisbursementCreateRequest)) body: DisbursementCreateRequest,
    @Headers('idempotency-key') key: string | undefined, @ReqMeta() meta: RequestMeta,
  ): Promise<DisbursementDto> {
    return this.loans.requestDisbursement(p, id, body, idempotencyKey(key), meta);
  }

  @RequirePermission('loan.read')
  @Get('disbursements')
  async queue(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(DisbursementQuery)) q: z.infer<typeof DisbursementQuery>): Promise<{ data: DisbursementDto[] }> {
    return { data: await this.loans.disbursementQueue(p, q.status) };
  }

  /** Checker (≠ maker). A wallet payout is sent on approval. */
  @RequirePermission('loan.disburse.approve')
  @Post('disbursements/:id/approve')
  @HttpCode(200)
  approve(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ReqMeta() meta: RequestMeta): Promise<DisbursementDto> {
    return this.loans.approveDisbursement(p, id, meta);
  }

  @RequirePermission('loan.disburse.create')
  @Post('disbursements/:id/confirm')
  @HttpCode(200)
  confirm(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(DisbursementConfirmRequest)) body: { reference: string }, @ReqMeta() meta: RequestMeta): Promise<DisbursementDto> {
    return this.loans.confirmManual(p, id, body.reference, meta);
  }

  @RequirePermission('loan.disburse.create')
  @Post('disbursements/:id/check')
  @HttpCode(200)
  check(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ReqMeta() meta: RequestMeta): Promise<DisbursementDto> {
    return this.loans.checkWithProvider(p, id, meta);
  }

  @RequirePermission('loan.disburse.create')
  @Post('disbursements/:id/cancel')
  @HttpCode(200)
  cancelDisbursement(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(DisbursementCancelRequest)) body: { reason: string }, @ReqMeta() meta: RequestMeta): Promise<DisbursementDto> {
    return this.loans.cancelDisbursement(p, id, body.reason, meta);
  }
}

/**
 * EcoCash wallet payouts by EcoPay batch file (PAYOUT_PROVIDER=ecopay_batch). Finance work: the payouts were already
 * approved by a checker; these routes group them, hand out the upload file and record EcoPay's results.
 */
@Controller('payout-batches')
class PayoutBatchesController {
  constructor(private readonly batches: PayoutBatchesService) {}

  @RequirePermission('loan.disburse.approve')
  @Get()
  queue(@CurrentPrincipal() p: Principal): Promise<PayoutQueueDto> {
    return this.batches.queue(p);
  }

  @RequirePermission('loan.disburse.approve')
  @Post()
  @HttpCode(201)
  create(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(PayoutBatchCreateRequest)) body: PayoutBatchCreateRequest, @ReqMeta() meta: RequestMeta): Promise<PayoutBatchDetailDto> {
    return this.batches.create(p, body.currency, meta);
  }

  @RequirePermission('loan.disburse.approve')
  @Get(':id')
  detail(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string): Promise<PayoutBatchDetailDto> {
    return this.batches.detail(p, id);
  }

  /** The EcoPay upload file (wallet numbers in full: each download is logged as PII access). */
  @RequirePermission('loan.disburse.approve')
  @Post(':id/file')
  @HttpCode(200)
  file(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ReqMeta() meta: RequestMeta): Promise<{ filename: string; csv: string }> {
    return this.batches.file(p, id, meta);
  }

  @RequirePermission('loan.disburse.approve')
  @Post(':id/results')
  @HttpCode(200)
  results(
    @CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(PayoutResultsRequest)) body: PayoutResultsRequest, @ReqMeta() meta: RequestMeta,
  ): Promise<PayoutResultsDto> {
    return this.batches.importResults(p, id, body.csv, body.dry_run, meta);
  }
}

@Module({
  imports: [AuditModule, ApplicationsModule, BorrowersModule, FilesModule, LedgerModule, ProductsModule, TenancyModule],
  controllers: [LoansController, PayoutBatchesController],
  providers: [LoansService, PayoutBatchesService],
  exports: [LoansService],
})
export class LoansModule {}
