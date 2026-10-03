import { Body, Controller, Get, HttpCode, Inject, Module, Param, ParseUUIDPipe, Post, Put, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { MAX_FILE_BYTES, PresignRequest, type FileDto, type FileUrlResponse, type PresignResponse } from '@lendgrid/schemas';
import { createHash } from 'node:crypto';
import { AppError } from '../../common/app-error.js';
import { OBJECT_STORAGE, LocalDiskStorage, type ObjectStorage } from '../../common/storage.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditModule, type RequestMeta } from '../audit/index.js';
import { CurrentPrincipal, Public, ReqMeta, RequirePermission, type Principal } from '../identity/index.js';
import { FilesService } from './files.service.js';

export { FilesService, fileDto, fileUsable } from './files.service.js';

@Controller('files')
class FilesController {
  constructor(
    private readonly files: FilesService,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
  ) {}

  @RequirePermission('borrower.write')
  @Post('presign')
  @HttpCode(201)
  presign(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(PresignRequest)) body: PresignRequest, @ReqMeta() meta: RequestMeta): Promise<PresignResponse> {
    return this.files.presign(p, body, meta);
  }

  @RequirePermission('borrower.write')
  @Post(':id/complete')
  @HttpCode(200)
  complete(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @ReqMeta() meta: RequestMeta): Promise<FileDto> {
    return this.files.complete(p, id, meta);
  }

  @RequirePermission('borrower.read')
  @Get(':id')
  get(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string): Promise<FileDto> {
    return this.files.get(p, id);
  }

  @RequirePermission('borrower.read')
  @Get(':id/url')
  url(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @ReqMeta() meta: RequestMeta): Promise<FileUrlResponse> {
    return this.files.url(p, id, meta);
  }

  /**
   * Local-disk storage only (dev): the signed URL target. Authenticated by the HMAC token, like an S3 presigned
   * URL, so it carries no bearer token. Checks size and SHA-256 before writing.
   */
  @Public()
  @Put('blob/:token')
  @HttpCode(204)
  async putBlob(@Param('token') token: string, @Req() req: Request): Promise<void> {
    const local = this.localOnly();
    const claims = local.verify(token, 'put');
    if (!claims) throw new AppError(403, 'UPLOAD_EXPIRED', 'Upload link is invalid or has expired');
    if (req.get('content-type') !== claims.mime) throw new AppError(422, 'VALIDATION_FAILED', 'Content-Type does not match the presigned type');
    const data = await readBody(req, claims.size);
    if (data.length !== claims.size || createHash('sha256').update(data).digest('hex') !== claims.sha256Hex) {
      throw new AppError(422, 'VALIDATION_FAILED', 'Upload does not match the declared size and SHA-256');
    }
    await local.write(claims.key, data);
  }

  @Public()
  @Get('blob/:token')
  async getBlob(@Param('token') token: string, @Res() res: Response): Promise<void> {
    const local = this.localOnly();
    const claims = local.verify(token, 'get');
    if (!claims) throw new AppError(403, 'UPLOAD_EXPIRED', 'Download link is invalid or has expired');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(await local.read(claims.key));
  }

  private localOnly(): LocalDiskStorage {
    if (!(this.storage instanceof LocalDiskStorage)) throw new AppError(404, 'NOT_FOUND', 'Not found');
    return this.storage;
  }
}

function readBody(req: Request, expected: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > Math.min(expected, MAX_FILE_BYTES)) {
        req.destroy();
        reject(new AppError(413, 'VALIDATION_FAILED', 'Upload is larger than declared'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

@Module({ imports: [AuditModule], controllers: [FilesController], providers: [FilesService], exports: [FilesService] })
export class FilesModule {}
