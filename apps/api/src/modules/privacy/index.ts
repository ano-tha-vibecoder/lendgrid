import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import {
  BreachCreateRequest, BreachUpdateRequest, DsrCloseRequest, DsrCreateRequest, DsrListQuery, PrivacySettingsRequest,
} from '@lendgrid/schemas';
import { ZodPipe } from '../../common/zod.pipe.js';
import { ApplicationsModule } from '../applications/index.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { BorrowersModule } from '../borrowers/index.js';
import { CollectionsModule } from '../collections/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { LoansModule } from '../loans/index.js';
import { PaymentsModule } from '../payments/index.js';
import { StatementsModule } from '../statements/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { PrivacyService } from './privacy.service.js';

export { PrivacyService } from './privacy.service.js';

const uuid = () => new ParseUUIDPipe();

/** Data protection operations for the DPO (docs/10-DATA-PROTECTION.md). Everything needs privacy.manage. */
@Controller('privacy')
class PrivacyController {
  constructor(private readonly privacy: PrivacyService) {}

  @RequirePermission('privacy.manage')
  @Get('settings')
  settings(@CurrentPrincipal() p: Principal) {
    return this.privacy.settings(p);
  }

  @RequirePermission('privacy.manage')
  @Put('settings')
  updateSettings(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(PrivacySettingsRequest)) body: PrivacySettingsRequest, @ReqMeta() meta: RequestMeta) {
    return this.privacy.updateSettings(p, body, meta);
  }

  @RequirePermission('privacy.manage')
  @Get('requests')
  async listRequests(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(DsrListQuery)) q: DsrListQuery) {
    return { data: await this.privacy.listRequests(p, q) };
  }

  @RequirePermission('privacy.manage')
  @Post('requests')
  createRequest(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(DsrCreateRequest)) body: DsrCreateRequest, @ReqMeta() meta: RequestMeta) {
    return this.privacy.createRequest(p, body, meta);
  }

  @RequirePermission('privacy.manage')
  @Get('requests/:id')
  getRequest(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.privacy.getRequest(p, id);
  }

  /** Full PII export for an open access request; logged as a PII read and on the request. */
  @RequirePermission('privacy.manage', 'borrower.view_pii')
  @Post('requests/:id/export')
  @HttpCode(200)
  exportRequest(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @ReqMeta() meta: RequestMeta) {
    return this.privacy.accessExport(p, id, meta);
  }

  @RequirePermission('privacy.manage')
  @Post('requests/:id/close')
  @HttpCode(200)
  closeRequest(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(DsrCloseRequest)) body: DsrCloseRequest, @ReqMeta() meta: RequestMeta) {
    return this.privacy.closeRequest(p, id, body, meta);
  }

  @RequirePermission('privacy.manage')
  @Get('breaches')
  async listBreaches(@CurrentPrincipal() p: Principal) {
    return { data: await this.privacy.listBreaches(p) };
  }

  @RequirePermission('privacy.manage')
  @Post('breaches')
  createBreach(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(BreachCreateRequest)) body: BreachCreateRequest, @ReqMeta() meta: RequestMeta) {
    return this.privacy.createBreach(p, body, meta);
  }

  @RequirePermission('privacy.manage')
  @Get('breaches/:id')
  getBreach(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string) {
    return this.privacy.getBreach(p, id);
  }

  @RequirePermission('privacy.manage')
  @Patch('breaches/:id')
  updateBreach(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(BreachUpdateRequest)) body: BreachUpdateRequest, @ReqMeta() meta: RequestMeta) {
    return this.privacy.updateBreach(p, id, body, meta);
  }

  /** Record of processing activities: generated draft for the DPO and counsel. */
  @RequirePermission('privacy.manage')
  @Get('ropa')
  ropa(@CurrentPrincipal() p: Principal, @ReqMeta() meta: RequestMeta) {
    return this.privacy.ropa(p, meta);
  }
}

@Module({
  imports: [AuditModule, ApplicationsModule, BorrowersModule, CollectionsModule, LoansModule, PaymentsModule, StatementsModule, TenancyModule],
  controllers: [PrivacyController],
  providers: [PrivacyService],
})
export class PrivacyModule {}
