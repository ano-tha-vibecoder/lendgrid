import { Body, Controller, Get, HttpCode, Module, Post, Query } from '@nestjs/common';
import { SyncPullQuery, SyncPushRequest, type SyncPullResponse, type SyncPushResponse } from '@lendgrid/schemas';
import { ZodPipe } from '../../common/zod.pipe.js';
import type { RequestMeta } from '../audit/index.js';
import { ApplicationsModule } from '../applications/index.js';
import { BorrowersModule } from '../borrowers/index.js';
import { CollectionsModule } from '../collections/index.js';
import { CurrentPrincipal, IdentityModule, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { ProductsModule } from '../products/index.js';
import { SyncService } from './sync.service.js';

/** Field-app sync (docs/07-API-SPEC.md §2.10). Each mutation is also authorised by the service it calls. */
@Controller('sync')
class SyncController {
  constructor(private readonly sync: SyncService) {}

  @RequirePermission('borrower.write')
  @Post('push')
  @HttpCode(200)
  push(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(SyncPushRequest)) body: SyncPushRequest, @ReqMeta() meta: RequestMeta): Promise<SyncPushResponse> {
    return this.sync.push(p, body, meta);
  }

  @RequirePermission('borrower.read')
  @Get('pull')
  pull(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(SyncPullQuery)) q: SyncPullQuery): Promise<SyncPullResponse> {
    return this.sync.pull(p, q);
  }
}

@Module({ imports: [IdentityModule, BorrowersModule, ProductsModule, ApplicationsModule, CollectionsModule], controllers: [SyncController], providers: [SyncService] })
export class SyncModule {}
