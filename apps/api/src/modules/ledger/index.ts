import { Controller, Get, Inject, Module, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { withTenant, type Db } from '@lendgrid/db';
import { JournalQuery, ProductCurrency, TrialBalanceQuery } from '@lendgrid/schemas';
import { todayInHarare } from '../../common/business-date.js';
import { DB } from '../../common/database.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditModule } from '../audit/index.js';
import { CurrentPrincipal, RequirePermission, type Principal } from '../identity/index.js';
import { LedgerService } from './ledger.service.js';

export { LedgerService, type PostedEntry, type PostingLine, type PostingRequest, type ReversalRequest } from './ledger.service.js';

/**
 * Read-only ledger views for Finance and Auditors. Nothing posts through HTTP directly: postings come from
 * the domain services (disbursements, payments, waivers) that own the state change, via LedgerService.post().
 */
@Controller('ledger')
@RequirePermission('ledger.read')
class LedgerController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: LedgerService,
  ) {}

  @Get('accounts')
  async accounts(@CurrentPrincipal() p: Principal, @Query('currency', new ZodPipe(ProductCurrency.optional())) currency?: 'USD' | 'ZWG') {
    return { data: await withTenant(this.db, p.tenantId, (tx) => this.ledger.accounts(tx, currency)) };
  }

  @Get('trial-balance')
  trialBalance(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(TrialBalanceQuery)) q: TrialBalanceQuery) {
    return withTenant(this.db, p.tenantId, (tx) => this.ledger.trialBalance(tx, q.currency, q.as_of ?? todayInHarare()));
  }

  @Get('entries')
  async entries(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(JournalQuery)) q: JournalQuery) {
    const filter = { limit: q.limit, ...(q.loan_id ? { loanId: q.loan_id } : {}) };
    return { data: await withTenant(this.db, p.tenantId, (tx) => this.ledger.entries(tx, filter)) };
  }

  @Get('entries/:id')
  entry(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    return withTenant(this.db, p.tenantId, (tx) => this.ledger.entry(tx, id));
  }
}

@Module({ imports: [AuditModule], controllers: [LedgerController], providers: [LedgerService], exports: [LedgerService] })
export class LedgerModule {}
