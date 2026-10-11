import { Body, Controller, Delete, Get, HttpCode, Inject, Module, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  CaseUpdateRequest, CollectionActionRequest, SmsTestRequest, DailyRunRequest, DispatchRequest, LANGUAGES, NotificationSettingsRequest, PromiseToPayRequest, TemplateUpdateRequest, WorklistQuery,
  type CaseDetailDto, type CaseSummaryDto, type DailyRunDto, type DispatchResultDto, type NotificationDto, type NotificationSettingsDto, type SmsProviderDto, type TemplateDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { todayInHarare } from '../../common/business-date.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { APP_CONFIG, type AppConfig } from '../../config.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { BorrowersModule } from '../borrowers/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { LoansModule } from '../loans/index.js';
import { PaymentsModule } from '../payments/index.js';
import { ReportsModule } from '../reports/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { CollectionsService } from './collections.service.js';
import { assertTemplateCode, NotificationsService } from './notifications.service.js';

export { CollectionsService } from './collections.service.js';
export { NotificationsService } from './notifications.service.js';

const uuid = () => new ParseUUIDPipe();
const NotificationQuery = z.object({ loan_id: z.uuid().optional(), borrower_id: z.uuid().optional() });
const language = (v: string) => {
  if (!(LANGUAGES as readonly string[]).includes(v)) throw new AppError(404, 'NOT_FOUND', 'Unknown language');
  return v as (typeof LANGUAGES)[number];
};

@Controller()
class CollectionsController {
  constructor(
    private readonly collections: CollectionsService,
    private readonly notifications: NotificationsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @RequirePermission('loan.read')
  @Get('collections/worklist')
  async worklist(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(WorklistQuery)) q: z.infer<typeof WorklistQuery>): Promise<{ data: CaseSummaryDto[] }> {
    return { data: await this.collections.worklist(p, q) };
  }

  @RequirePermission('loan.read')
  @Get('collections/cases/:id')
  getCase(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string): Promise<CaseDetailDto> {
    return this.collections.getCase(p, id);
  }

  @RequirePermission('collection.write')
  @Post('collections/cases/:id/actions')
  @HttpCode(201)
  action(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(CollectionActionRequest)) body: CollectionActionRequest, @ReqMeta() meta: RequestMeta): Promise<CaseDetailDto> {
    return this.collections.addAction(p, id, body, meta);
  }

  @RequirePermission('collection.write')
  @Post('collections/cases/:id/ptp')
  @HttpCode(201)
  ptp(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(PromiseToPayRequest)) body: PromiseToPayRequest, @ReqMeta() meta: RequestMeta): Promise<CaseDetailDto> {
    return this.collections.promise(p, id, body, meta);
  }

  @RequirePermission('collection.write')
  @Patch('collections/cases/:id')
  update(@CurrentPrincipal() p: Principal, @Param('id', uuid()) id: string, @Body(new ZodPipe(CaseUpdateRequest)) body: z.infer<typeof CaseUpdateRequest>, @ReqMeta() meta: RequestMeta): Promise<CaseDetailDto> {
    return this.collections.update(p, id, body, meta);
  }

  @RequirePermission('loan.read')
  @Get('notifications')
  async list(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(NotificationQuery)) q: z.infer<typeof NotificationQuery>): Promise<{ data: NotificationDto[] }> {
    return { data: await this.notifications.list(p, { ...(q.loan_id ? { loanId: q.loan_id } : {}), ...(q.borrower_id ? { borrowerId: q.borrower_id } : {}) }) };
  }

  @RequirePermission('loan.read')
  @Get('collections/settings')
  settings(@CurrentPrincipal() p: Principal): Promise<NotificationSettingsDto> {
    return this.notifications.settings(p);
  }

  @RequirePermission('collection.manage')
  @Put('collections/settings')
  updateSettings(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(NotificationSettingsRequest)) body: NotificationSettingsDto, @ReqMeta() meta: RequestMeta): Promise<NotificationSettingsDto> {
    return this.notifications.updateSettings(p, body, meta);
  }

  @RequirePermission('loan.read')
  @Get('notification-templates')
  async templates(@CurrentPrincipal() p: Principal): Promise<{ data: TemplateDto[] }> {
    return { data: await this.notifications.templates(p) };
  }

  @RequirePermission('collection.manage')
  @Put('notification-templates/:code/:language')
  saveTemplate(@CurrentPrincipal() p: Principal, @Param('code') code: string, @Param('language') lang: string, @Body(new ZodPipe(TemplateUpdateRequest)) body: { body: string }, @ReqMeta() meta: RequestMeta): Promise<TemplateDto> {
    return this.notifications.saveTemplate(p, assertTemplateCode(code), language(lang), body.body, meta);
  }

  @RequirePermission('collection.manage')
  @Delete('notification-templates/:code/:language')
  resetTemplate(@CurrentPrincipal() p: Principal, @Param('code') code: string, @Param('language') lang: string, @ReqMeta() meta: RequestMeta): Promise<TemplateDto> {
    return this.notifications.saveTemplate(p, assertTemplateCode(code), language(lang), null, meta);
  }

  @RequirePermission('loan.read')
  @Get('collections/runs')
  async runs(@CurrentPrincipal() p: Principal): Promise<{ data: DailyRunDto[] }> {
    return { data: await this.collections.runs(p) };
  }

  /** Runs the daily job now (the worker does this every morning). Catches up missed days; a done day is a no-op. */
  @RequirePermission('collection.run')
  @Post('collections/run')
  @HttpCode(200)
  async run(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(DailyRunRequest)) body: z.infer<typeof DailyRunRequest>): Promise<{ data: DailyRunDto[] }> {
    const today = todayInHarare();
    const asOf = body.as_of ?? today;
    if (asOf > today && this.config.NODE_ENV === 'production') throw new AppError(422, 'VALIDATION_FAILED', 'The daily job cannot run for a future date');
    return { data: await this.collections.runUpTo(p.tenantId, asOf) };
  }

  /** The SMS provider in use, its balance and the last two days' delivery. */
  @RequirePermission('collection.manage')
  @Get('notifications/sms-provider')
  smsProvider(@CurrentPrincipal() p: Principal): Promise<SmsProviderDto> {
    return this.notifications.providerStatus(p, (this.config.SMS_PROVIDER === 'africala' ? this.config.AFRICALA_SENDER_ID : this.config.ESMS_SENDER_ID) ?? null);
  }

  /** Sends a test text to a staff phone (go-live checklist). */
  @RequirePermission('collection.manage')
  @Post('notifications/sms-test')
  @HttpCode(200)
  smsTest(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(SmsTestRequest)) body: SmsTestRequest, @ReqMeta() meta: RequestMeta): Promise<{ provider_ref: string | null }> {
    return this.notifications.sendTest(p, body.to, meta);
  }

  /** Sends queued messages that are due (the worker does this every few minutes). */
  @RequirePermission('collection.run')
  @Post('collections/dispatch')
  @HttpCode(200)
  dispatch(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(DispatchRequest)) body: z.infer<typeof DispatchRequest>): Promise<DispatchResultDto> {
    if (body.now && this.config.NODE_ENV === 'production') throw new AppError(422, 'VALIDATION_FAILED', '`now` is for development and tests only');
    return this.notifications.dispatch(p.tenantId, body.now ? new Date(body.now) : new Date());
  }
}

@Module({
  imports: [AuditModule, BorrowersModule, LoansModule, PaymentsModule, ReportsModule, TenancyModule],
  controllers: [CollectionsController],
  providers: [CollectionsService, NotificationsService],
  exports: [CollectionsService, NotificationsService],
})
export class CollectionsModule {}
