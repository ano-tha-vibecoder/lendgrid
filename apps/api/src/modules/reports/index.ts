import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  ExportCreateRequest, PortfolioQuery, ReportPeriodQuery, SnapshotRequest,
  type ExportDto, type OfficerReportDto, type ParTrendDto, type PortfolioReportDto, type ReportSummaryDto,
} from '@lendgrid/schemas';
import { todayInHarare } from '../../common/business-date.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { BorrowersModule } from '../borrowers/index.js';
import { FilesModule } from '../files/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { LoansModule } from '../loans/index.js';
import { PaymentsModule } from '../payments/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { ReportsService } from './reports.service.js';

export { ReportsService } from './reports.service.js';

@Controller()
class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @RequirePermission('report.read')
  @Get('reports/summary')
  summary(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(ReportPeriodQuery)) q: z.infer<typeof ReportPeriodQuery>): Promise<ReportSummaryDto> {
    return this.reports.summary(p, q);
  }

  @RequirePermission('report.read')
  @Get('reports/portfolio')
  portfolio(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(PortfolioQuery)) q: z.infer<typeof PortfolioQuery>): Promise<PortfolioReportDto> {
    return this.reports.portfolio(p, q);
  }

  @RequirePermission('report.read')
  @Get('reports/par')
  par(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(ReportPeriodQuery)) q: z.infer<typeof ReportPeriodQuery>): Promise<ParTrendDto> {
    return this.reports.parTrend(p, q);
  }

  @RequirePermission('report.read')
  @Get('reports/officers')
  officers(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(ReportPeriodQuery)) q: z.infer<typeof ReportPeriodQuery>): Promise<OfficerReportDto> {
    return this.reports.officers(p, q);
  }

  /** Rebuilds a day's snapshot (the daily job writes it every morning). */
  @RequirePermission('collection.run')
  @Post('reports/snapshots')
  @HttpCode(200)
  async snapshot(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(SnapshotRequest)) body: z.infer<typeof SnapshotRequest>): Promise<{ as_of: string; rows: number }> {
    const asOf = body.as_of ?? todayInHarare();
    return { as_of: asOf, rows: await this.reports.snapshot(p.tenantId, asOf) };
  }

  @RequirePermission('report.export')
  @Get('exports')
  async list(@CurrentPrincipal() p: Principal): Promise<{ data: ExportDto[] }> {
    return { data: await this.reports.listExports(p) };
  }

  @RequirePermission('report.export')
  @Post('exports')
  @HttpCode(201)
  create(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(ExportCreateRequest)) body: ExportCreateRequest, @ReqMeta() meta: RequestMeta): Promise<ExportDto> {
    return this.reports.createExport(p, body, meta);
  }

  /** A short-lived download link; every issue is audited. */
  @RequirePermission('report.export')
  @Get('exports/:id/url')
  url(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @ReqMeta() meta: RequestMeta): Promise<{ url: string; expires_at: string }> {
    return this.reports.exportLink(p, id, meta);
  }
}

@Module({
  imports: [AuditModule, BorrowersModule, FilesModule, LoansModule, PaymentsModule, TenancyModule],
  controllers: [ReportsController],
  providers: [ReportsService],
  exports: [ReportsService],
})
export class ReportsModule {}
