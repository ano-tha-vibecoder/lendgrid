import { Body, Controller, Get, Headers, HttpCode, Module, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  ApplicationCreateRequest, ApplicationDecisionRequest, ApplicationListQuery, ApplicationPatchRequest, ApplicationSignoffRequest, DocumentReviewRequest, FraudReportQuery, FraudReviewRequest,
  type ApplicationDto, type ApplicationSummaryDto,
} from '@lendgrid/schemas';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { BorrowersModule } from '../borrowers/index.js';
import { DecisioningModule } from '../decisioning/index.js';
import { FilesModule } from '../files/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { ProductsModule } from '../products/index.js';
import { StatementsModule } from '../statements/index.js';
import { applicationEtag, ApplicationsService } from './applications.service.js';

export { ApplicationsService } from './applications.service.js';

type Id = string;
const uuid = () => new ParseUUIDPipe();

/** Loan applications (docs/07-API-SPEC.md §2.5). */
@Controller('applications')
class ApplicationsController {
  constructor(private readonly apps: ApplicationsService) {}

  private etag(res: Response, dto: ApplicationDto): ApplicationDto {
    res.setHeader('ETag', applicationEtag(dto));
    return dto;
  }

  @RequirePermission('application.write')
  @Post()
  @HttpCode(201)
  async create(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(ApplicationCreateRequest)) body: ApplicationCreateRequest, @ReqMeta() meta: RequestMeta, @Res({ passthrough: true }) res: Response) {
    return this.etag(res, await this.apps.create(p, body, meta));
  }

  @RequirePermission('application.read')
  @Get()
  async list(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(ApplicationListQuery)) q: ApplicationListQuery): Promise<{ data: ApplicationSummaryDto[] }> {
    return { data: await this.apps.list(p, q) };
  }

  /** Per-rule fire / clear / confirm counts for tuning thresholds. Declared before `:id` so it is not parsed as an id. */
  @RequirePermission('fraud.review')
  @Get('fraud-report')
  fraudReport(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(FraudReportQuery)) q: FraudReportQuery) {
    return this.apps.fraudReport(p, q);
  }

  @RequirePermission('application.read')
  @Get(':id')
  async get(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @Res({ passthrough: true }) res: Response) {
    return this.etag(res, await this.apps.get(p, id));
  }

  /** Deterministic replay of the application's score run: same inputs + scorecard version + policy → same result. */
  @RequirePermission('application.read')
  @Get(':id/replay')
  replay(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id) {
    return this.apps.replay(p, id);
  }

  @RequirePermission('application.write')
  @Patch(':id')
  async patch(
    @CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @Body(new ZodPipe(ApplicationPatchRequest)) body: ApplicationPatchRequest,
    @Headers('if-match') ifMatch: string | undefined, @ReqMeta() meta: RequestMeta, @Res({ passthrough: true }) res: Response,
  ) {
    return this.etag(res, await this.apps.patch(p, id, body, ifMatch, meta));
  }

  @RequirePermission('application.write')
  @Post(':id/submit')
  @HttpCode(200)
  submit(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @ReqMeta() meta: RequestMeta) {
    return this.apps.submit(p, id, meta);
  }

  @RequirePermission('application.verify')
  @Post(':id/verification/start')
  @HttpCode(200)
  startVerification(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @ReqMeta() meta: RequestMeta) {
    return this.apps.startVerification(p, id, meta);
  }

  @RequirePermission('application.verify')
  @Post(':id/documents/:docId')
  @HttpCode(200)
  reviewDocument(
    @CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @Param('docId', uuid()) docId: Id,
    @Body(new ZodPipe(DocumentReviewRequest)) body: DocumentReviewRequest, @ReqMeta() meta: RequestMeta,
  ) {
    return this.apps.reviewDocument(p, id, docId, body, meta);
  }

  /** Reads an ID or payslip and compares it with the application (docs/11 §3). Helps the checker; decides nothing. */
  @RequirePermission('application.verify')
  @Post(':id/documents/:docId/read')
  @HttpCode(200)
  readDocument(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @Param('docId', uuid()) docId: Id, @ReqMeta() meta: RequestMeta) {
    return this.apps.readDocument(p, id, docId, meta);
  }

  /** Completes verification and scores the application on the server (consent from the borrower's records). */
  @RequirePermission('application.verify', 'application.score')
  @Post(':id/verification/complete')
  @HttpCode(200)
  completeVerification(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @ReqMeta() meta: RequestMeta) {
    return this.apps.completeVerification(p, id, meta);
  }

  @RequirePermission('application.decide')
  @Post(':id/decision')
  @HttpCode(200)
  decide(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @Body(new ZodPipe(ApplicationDecisionRequest)) body: ApplicationDecisionRequest, @ReqMeta() meta: RequestMeta) {
    return this.apps.decide(p, id, body, meta);
  }

  @RequirePermission('application.override.signoff')
  @Post(':id/signoff')
  @HttpCode(200)
  signoff(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @Body(new ZodPipe(ApplicationSignoffRequest)) body: ApplicationSignoffRequest, @ReqMeta() meta: RequestMeta) {
    return this.apps.signoff(p, id, body, meta);
  }

  /** Re-runs the fraud rules (docs/09-FRAUD-CHECKS.md); a check with the same flags keeps its review. */
  @RequirePermission('application.verify')
  @Post(':id/fraud-checks')
  @HttpCode(200)
  rerunFraudCheck(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @ReqMeta() meta: RequestMeta) {
    return this.apps.rerunFraudCheck(p, id, meta);
  }

  /** Clears or confirms the latest flagged fraud check; never the capturing officer. */
  @RequirePermission('fraud.review')
  @Post(':id/fraud-review')
  @HttpCode(200)
  reviewFraud(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @Body(new ZodPipe(FraudReviewRequest)) body: FraudReviewRequest, @ReqMeta() meta: RequestMeta) {
    return this.apps.reviewFraud(p, id, body, meta);
  }

  @RequirePermission('application.write')
  @Post(':id/withdraw')
  @HttpCode(200)
  withdraw(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: Id, @ReqMeta() meta: RequestMeta) {
    return this.apps.withdraw(p, id, meta);
  }
}

@Module({
  imports: [AuditModule, BorrowersModule, DecisioningModule, FilesModule, ProductsModule, StatementsModule],
  controllers: [ApplicationsController],
  providers: [ApplicationsService],
  exports: [ApplicationsService],
})
export class ApplicationsModule {}
