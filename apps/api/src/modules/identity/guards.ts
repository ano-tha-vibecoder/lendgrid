import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError } from '../../common/app-error.js';
import {
  ALLOW_MFA_PENDING,
  IS_PUBLIC,
  REQUIRED_PERMISSIONS,
  type AuthenticatedRequest,
} from './decorators.js';
import { IdentityService } from './identity.service.js';
import { hasPermission } from './principal.js';
import { TokenService } from './token.service.js';

/** Global: every route needs a valid access token unless marked @Public(). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly identity: IdentityService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = req.get('authorization') ?? '';
    const match = /^Bearer (.+)$/i.exec(header);
    if (!match) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required');

    const claims = await this.tokens.verifyAccess(match[1]!);
    const principal = await this.identity.loadPrincipal(claims);
    if (principal.mfaPending && !this.reflector.getAllAndOverride<boolean>(ALLOW_MFA_PENDING, targets)) {
      throw new AppError(403, 'MFA_REQUIRED', 'Two-factor authentication required', 'Set up an authenticator app to continue.');
    }
    req.principal = principal;
    return true;
  }
}

/** Global: enforces @RequirePermission(...) after AuthGuard has attached the principal. */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const required = this.reflector.getAllAndMerge<string[]>(REQUIRED_PERMISSIONS, [ctx.getHandler(), ctx.getClass()]);
    if (!required?.length) return true;
    const principal = ctx.switchToHttp().getRequest<AuthenticatedRequest>().principal;
    if (!principal || !required.every((p) => hasPermission(principal, p))) {
      throw new AppError(403, 'PERMISSION_DENIED', 'Permission denied');
    }
    return true;
  }
}
