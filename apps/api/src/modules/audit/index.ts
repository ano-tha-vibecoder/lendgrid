import { Module } from '@nestjs/common';
import { AuditService } from './audit.service.js';

export { AuditService, type AuditEntry, type RequestMeta } from './audit.service.js';

@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
