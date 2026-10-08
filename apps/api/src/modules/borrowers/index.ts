import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  BorrowerCreateRequest, BorrowerPatchRequest, BorrowerSearchQuery, BusinessProfile, ConsentCaptureRequest, FarmProfile, GroupMemberRequest,
  KycCheckRequest, PhoneVerifyConfirmRequest, type BorrowerCreatedDto, type BorrowerDto, type BorrowerSummaryDto,
} from '@lendgrid/schemas';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { FilesModule } from '../files/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { BorrowersService } from './borrowers.service.js';
import { ConsentsService } from './consents.service.js';

export { BorrowersService } from './borrowers.service.js';
/** Other modules check consent through this before scoring, bureau pulls or statement analysis (CLAUDE.md rule 8). */
export { ConsentsService } from './consents.service.js';
export { maskNationalId } from './pii.js';

const Reveal = z.enum(['pii']).optional();
type Id = string;

/** Borrowers, KYC and consent (docs/07-API-SPEC.md §2.2). */
@Controller('borrowers')
class BorrowersController {
  constructor(private readonly borrowers: BorrowersService) {}

  @RequirePermission('borrower.write')
  @Post()
  @HttpCode(201)
  create(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(BorrowerCreateRequest)) body: BorrowerCreateRequest, @ReqMeta() meta: RequestMeta): Promise<BorrowerCreatedDto> {
    return this.borrowers.create(p, body, meta);
  }

  @RequirePermission('borrower.read')
  @Get()
  async search(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(BorrowerSearchQuery)) q: BorrowerSearchQuery): Promise<{ data: BorrowerSummaryDto[] }> {
    return { data: await this.borrowers.search(p, q) };
  }

  /** `?reveal=pii` returns full ID number, phone and date of birth (needs borrower.view_pii; audit-logged). */
  @RequirePermission('borrower.read')
  @Get(':id')
  get(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: Id, @Query('reveal', new ZodPipe(Reveal)) reveal: 'pii' | undefined, @ReqMeta() meta: RequestMeta): Promise<BorrowerDto> {
    return this.borrowers.get(p, id, reveal === 'pii', meta);
  }

  @RequirePermission('borrower.write')
  @Patch(':id')
  patch(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: Id, @Body(new ZodPipe(BorrowerPatchRequest)) body: BorrowerPatchRequest, @ReqMeta() meta: RequestMeta): Promise<BorrowerDto> {
    return this.borrowers.patch(p, id, body, meta);
  }

  @RequirePermission('borrower.write')
  @Put(':id/business')
  business(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: Id, @Body(new ZodPipe(BusinessProfile)) body: BusinessProfile, @ReqMeta() meta: RequestMeta): Promise<BorrowerDto> {
    return this.borrowers.setBusiness(p, id, body, meta);
  }

  @RequirePermission('borrower.write')
  @Put(':id/farm')
  farm(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: Id, @Body(new ZodPipe(FarmProfile)) body: FarmProfile, @ReqMeta() meta: RequestMeta): Promise<BorrowerDto> {
    return this.borrowers.setFarm(p, id, body, meta);
  }

  @RequirePermission('borrower.write')
  @Post(':id/group-members')
  @HttpCode(201)
  addMember(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: Id, @Body(new ZodPipe(GroupMemberRequest)) body: GroupMemberRequest, @ReqMeta() meta: RequestMeta): Promise<BorrowerDto> {
    return this.borrowers.addGroupMember(p, id, body, meta);
  }

  @RequirePermission('borrower.write')
  @Post(':id/consents')
  @HttpCode(201)
  consent(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: Id, @Body(new ZodPipe(ConsentCaptureRequest)) body: ConsentCaptureRequest, @ReqMeta() meta: RequestMeta): Promise<BorrowerDto> {
    return this.borrowers.captureConsent(p, id, body, meta);
  }

  @RequirePermission('borrower.write')
  @Post(':id/consents/:consentId/revoke')
  @HttpCode(200)
  revoke(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: Id, @Param('consentId', new ParseUUIDPipe()) consentId: Id, @ReqMeta() meta: RequestMeta): Promise<BorrowerDto> {
    return this.borrowers.revokeConsent(p, id, consentId, meta);
  }

  @RequirePermission('borrower.write')
  @Post(':id/phone/verify/start')
  @HttpCode(202)
  startOtp(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: Id, @ReqMeta() meta: RequestMeta): Promise<{ expires_at: string }> {
    return this.borrowers.startPhoneVerification(p, id, meta);
  }

  @RequirePermission('borrower.write')
  @Post(':id/phone/verify/confirm')
  @HttpCode(200)
  confirmOtp(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: Id, @Body(new ZodPipe(PhoneVerifyConfirmRequest)) body: { code: string }, @ReqMeta() meta: RequestMeta): Promise<BorrowerDto> {
    return this.borrowers.confirmPhoneVerification(p, id, body.code, meta);
  }

  @RequirePermission('borrower.kyc')
  @Post(':id/kyc')
  @HttpCode(201)
  kyc(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: Id, @Body(new ZodPipe(KycCheckRequest)) body: KycCheckRequest, @ReqMeta() meta: RequestMeta): Promise<BorrowerDto> {
    return this.borrowers.recordKyc(p, id, body, meta);
  }
}

@Module({
  imports: [AuditModule, FilesModule],
  controllers: [BorrowersController],
  providers: [BorrowersService, ConsentsService],
  exports: [BorrowersService, ConsentsService],
})
export class BorrowersModule {}
