import { Body, Controller, Get, Headers, HttpCode, Module, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  ProductCreateRequest, ProductPatchRequest, SimulateRequest, type ProductDto, type ProductStatus, type SimulationDto,
} from '@lendgrid/schemas';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { LedgerModule } from '../ledger/index.js';
import { productEtag, ProductsService } from './products.service.js';

export { ProductsService, scheduleInput } from './products.service.js';

const StatusFilter = z.enum(['draft', 'active', 'retired']).optional();

/**
 * Loan products (docs/07-API-SPEC.md §2.4). Versions are immutable once active: change a live product by
 * revising it into a new draft, editing that, and activating it (which retires the old version).
 */
@Controller('products')
class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @RequirePermission('product.read')
  @Get()
  async list(@CurrentPrincipal() p: Principal, @Query('status', new ZodPipe(StatusFilter)) status?: ProductStatus): Promise<{ data: ProductDto[] }> {
    return { data: await this.products.list(p, status) };
  }

  @RequirePermission('product.read')
  @Get(':id')
  async get(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @Res({ passthrough: true }) res: Response) {
    return this.withEtag(res, await this.products.get(p, id));
  }

  @RequirePermission('product.write')
  @Post()
  @HttpCode(201)
  async create(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodPipe(ProductCreateRequest)) body: ProductCreateRequest,
    @ReqMeta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.withEtag(res, await this.products.create(p, body, meta));
  }

  @RequirePermission('product.write')
  @Patch(':id')
  async patch(
    @CurrentPrincipal() p: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(ProductPatchRequest)) body: ProductPatchRequest,
    @Headers('if-match') ifMatch: string | undefined,
    @ReqMeta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.withEtag(res, await this.products.patch(p, id, body, ifMatch, meta));
  }

  @RequirePermission('product.activate')
  @Post(':id/activate')
  @HttpCode(200)
  activate(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @ReqMeta() meta: RequestMeta): Promise<ProductDto> {
    return this.products.activate(p, id, meta);
  }

  @RequirePermission('product.write')
  @Post(':id/revise')
  @HttpCode(201)
  async revise(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @ReqMeta() meta: RequestMeta, @Res({ passthrough: true }) res: Response) {
    return this.withEtag(res, await this.products.revise(p, id, meta));
  }

  @RequirePermission('product.activate')
  @Post(':id/retire')
  @HttpCode(200)
  retire(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @ReqMeta() meta: RequestMeta): Promise<ProductDto> {
    return this.products.retire(p, id, meta);
  }

  @RequirePermission('product.read')
  @Post(':id/simulate')
  @HttpCode(200)
  simulate(
    @CurrentPrincipal() p: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(SimulateRequest)) body: SimulateRequest,
  ): Promise<SimulationDto> {
    return this.products.simulate(p, id, body);
  }

  private withEtag(res: Response, dto: ProductDto): ProductDto {
    res.setHeader('ETag', productEtag(dto));
    return dto;
  }
}

@Module({ imports: [AuditModule, LedgerModule], controllers: [ProductsController], providers: [ProductsService], exports: [ProductsService] })
export class ProductsModule {}
