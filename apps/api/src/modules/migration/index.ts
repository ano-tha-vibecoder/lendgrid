import { Body, Controller, Get, Headers, HttpCode, Module, Post } from '@nestjs/common';
import { LoanImportRequest, type LoanImportResultDto, type LoanImportSummaryDto } from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { BorrowersModule } from '../borrowers/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { LoansModule } from '../loans/index.js';
import { ProductsModule } from '../products/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { MigrationService } from './migration.service.js';

export { MigrationService } from './migration.service.js';

/** Loan-book migration at go-live (docs/runbooks/go-live.md). Admin only: it creates loans and opening balances. */
@Controller()
class MigrationController {
  constructor(private readonly migration: MigrationService) {}

  @RequirePermission('loan.migrate')
  @Get('loan-imports')
  async list(@CurrentPrincipal() p: Principal): Promise<{ data: LoanImportSummaryDto[] }> {
    return { data: await this.migration.list(p) };
  }

  /** Dry run by default. The real run posts opening balances: Idempotency-Key required (CLAUDE.md rule 6). */
  @RequirePermission('loan.migrate')
  @Post('loan-imports')
  @HttpCode(200)
  import(
    @CurrentPrincipal() p: Principal, @Body(new ZodPipe(LoanImportRequest)) body: LoanImportRequest, @Headers('idempotency-key') key: string | undefined,
    @ReqMeta() meta: RequestMeta,
  ): Promise<LoanImportResultDto> {
    if (!body.dry_run && (!key || !/^[A-Za-z0-9._:-]{8,100}$/.test(key))) {
      throw new AppError(428, 'IDEMPOTENCY_KEY_REQUIRED', 'An Idempotency-Key header is required', 'Send a unique key (8–100 letters, digits, ._:-) per import; reuse it to retry.');
    }
    return this.migration.import(p, body, key ?? 'dry-run-only', meta);
  }
}

@Module({
  imports: [AuditModule, BorrowersModule, LoansModule, ProductsModule, TenancyModule],
  controllers: [MigrationController],
  providers: [MigrationService],
})
export class MigrationModule {}
