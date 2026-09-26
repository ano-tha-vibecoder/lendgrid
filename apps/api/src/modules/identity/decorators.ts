import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { RequestMeta } from '../audit/index.js';
import type { Principal } from './principal.js';

export const IS_PUBLIC = 'lendgrid:public';
export const ALLOW_MFA_PENDING = 'lendgrid:allow-mfa-pending';
export const REQUIRED_PERMISSIONS = 'lendgrid:permissions';

/** No access token needed (login, refresh, health). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/**
 * Reachable by a user whose role requires TOTP but who has not enrolled yet. Everything else
 * returns 403 MFA_REQUIRED for them until enrollment is done.
 */
export const AllowMfaPending = () => SetMetadata(ALLOW_MFA_PENDING, true);

/** Permission strings checked server-side by PermissionGuard, e.g. `@RequirePermission('loan.disburse.approve')`. */
export const RequirePermission = (...permissions: string[]) => SetMetadata(REQUIRED_PERMISSIONS, permissions);

export type AuthenticatedRequest = Request & { principal?: Principal };

export const CurrentPrincipal = createParamDecorator((_: unknown, ctx: ExecutionContext): Principal => {
  const principal = ctx.switchToHttp().getRequest<AuthenticatedRequest>().principal;
  if (!principal) throw new Error('CurrentPrincipal used on a public route');
  return principal;
});

export function requestMeta(req: Request): RequestMeta {
  return { ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null };
}

export const ReqMeta = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestMeta =>
  requestMeta(ctx.switchToHttp().getRequest<Request>()),
);
