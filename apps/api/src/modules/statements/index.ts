import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { StatementCreateRequest, type StatementDto } from '@lendgrid/schemas';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { BorrowersModule } from '../borrowers/index.js';
import { FilesModule } from '../files/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { StatementsService } from './statements.service.js';

export { StatementsService, type StatementForScoring } from './statements.service.js';

@Controller()
class StatementsController {
  constructor(private readonly statements: StatementsService) {}

  /** Analyse an uploaded statement PDF (kind 'statement'). Needs an active statement_analysis consent. */
  @RequirePermission('borrower.write')
  @Post('borrowers/:id/statements')
  @HttpCode(201)
  create(
    @CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @Body(new ZodPipe(StatementCreateRequest)) body: StatementCreateRequest,
    @ReqMeta() meta: RequestMeta,
  ): Promise<StatementDto> {
    return this.statements.create(p, id, body, meta);
  }

  @RequirePermission('borrower.read')
  @Get('borrowers/:id/statements')
  async list(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string): Promise<{ data: StatementDto[] }> {
    return { data: await this.statements.list(p, id) };
  }

  @RequirePermission('borrower.read')
  @Get('statements/:id')
  get(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string): Promise<StatementDto> {
    return this.statements.get(p, id);
  }
}

@Module({
  imports: [AuditModule, FilesModule, BorrowersModule],
  controllers: [StatementsController],
  providers: [StatementsService],
  exports: [StatementsService],
})
export class StatementsModule {}
