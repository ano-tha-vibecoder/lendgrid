import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuditModule } from '../audit/index.js';
import { TenancyModule } from '../tenancy/index.js';
import { AuthController } from './auth.controller.js';
import { RolesController } from './roles.controller.js';
import { DevicesController, DevicesService } from './devices.service.js';
import { AuthService } from './auth.service.js';
import { AuthGuard, PermissionGuard } from './guards.js';
import { IdentityService } from './identity.service.js';
import { TokenService } from './token.service.js';
import { UsersController } from './users.controller.js';
import { UsersService } from './users.service.js';

export { AllowMfaPending, CurrentPrincipal, Public, ReqMeta, RequirePermission } from './decorators.js';
export { hasPermission, type Principal } from './principal.js';
export { activeUserIdsByEmail, userNames } from './user-names.js';
export { DevicesService } from './devices.service.js';
export { approvalLimit, type ApprovalAction } from './approval-limits.js';

@Module({
  imports: [TenancyModule, AuditModule],
  controllers: [AuthController, RolesController, DevicesController, UsersController],
  providers: [
    AuthService,
    IdentityService,
    TokenService,
    DevicesService,
    UsersService,
    // Order matters: authenticate first, then check permissions.
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: PermissionGuard },
  ],
  exports: [DevicesService],
})
export class IdentityModule {}
