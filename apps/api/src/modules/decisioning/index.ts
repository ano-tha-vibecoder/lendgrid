import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { DecisionRequest, ScoreRunRequest, SignoffRequest } from '@lendgrid/schemas';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { DecisioningService, type DecisionDto, type ScoreRunDto } from './decisioning.service.js';

export { DecisioningService, type ScoreRunDto } from './decisioning.service.js';

/**
 * Scoring and credit decisions (docs/06-SCORING.md §1). The scorecard runs on the server from
 * @lendgrid/scoring, so a client can submit inputs but never a score. Decisions and sign-offs are append-only.
 */
@Controller()
class DecisioningController {
  constructor(private readonly service: DecisioningService) {}

  @RequirePermission('application.score')
  @Post('score-runs')
  @HttpCode(201)
  score(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(ScoreRunRequest)) body: ScoreRunRequest, @ReqMeta() meta: RequestMeta): Promise<ScoreRunDto> {
    return this.service.score(p, body, meta);
  }

  @RequirePermission('application.read')
  @Get('score-runs/:id/replay')
  replay(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.replay(p, id);
  }

  @RequirePermission('application.decide')
  @Post('decisions')
  @HttpCode(201)
  decide(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(DecisionRequest)) body: DecisionRequest, @ReqMeta() meta: RequestMeta): Promise<DecisionDto> {
    return this.service.decide(p, body, meta);
  }

  @RequirePermission('application.read')
  @Get('decisions')
  async list(@CurrentPrincipal() p: Principal, @Query('limit') limit?: string): Promise<{ data: DecisionDto[] }> {
    return { data: await this.service.listDecisions(p, Number(limit) || 50) };
  }

  @RequirePermission('application.override.signoff')
  @Post('decisions/:id/signoff')
  @HttpCode(200)
  signoff(
    @CurrentPrincipal() p: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(SignoffRequest)) body: SignoffRequest,
    @ReqMeta() meta: RequestMeta,
  ): Promise<DecisionDto> {
    return this.service.signoff(p, id, body, meta);
  }
}

@Module({ imports: [AuditModule], controllers: [DecisioningController], providers: [DecisioningService], exports: [DecisioningService] })
export class DecisioningModule {}
