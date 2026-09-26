import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { roles, sessions, userRoles, users, withTenant, type Db, type Tx } from '@lendgrid/db';
import { DB } from '../../common/database.js';
import { AppError } from '../../common/app-error.js';
import { TenancyService } from '../tenancy/index.js';
import { MFA_REQUIRED_ROLES, type Principal } from './principal.js';
import type { AccessClaims } from './token.service.js';

@Injectable()
export class IdentityService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly tenancy: TenancyService,
  ) {}

  async rolesOf(tx: Tx, userId: string): Promise<{ names: string[]; permissions: string[] }> {
    const rows = await tx
      .select({ name: roles.name, permissions: roles.permissions })
      .from(userRoles)
      .innerJoin(roles, and(eq(roles.id, userRoles.roleId), eq(roles.tenantId, userRoles.tenantId)))
      .where(eq(userRoles.userId, userId));
    return {
      names: [...new Set(rows.map((r) => r.name))].sort(),
      permissions: [...new Set(rows.flatMap((r) => r.permissions))].sort(),
    };
  }

  requiresMfa(roleNames: string[]): boolean {
    return roleNames.some((r) => MFA_REQUIRED_ROLES.has(r));
  }

  /**
   * Resolves an access token to a principal. Runs on every request so disabling a user,
   * revoking a session or changing roles takes effect immediately, not when the token expires.
   */
  async loadPrincipal(claims: AccessClaims): Promise<Principal> {
    const principal = await withTenant(this.db, claims.tenantId, async (tx) => {
      const tenant = await this.tenancy.getTenant(tx, claims.tenantId);
      if (!tenant || !this.tenancy.isOperational(tenant)) return 'tenant_suspended' as const;

      const [session] = await tx
        .select({ userId: sessions.userId, revokedAt: sessions.revokedAt, expiresAt: sessions.expiresAt })
        .from(sessions)
        .where(eq(sessions.id, claims.sessionId));
      if (!session || session.userId !== claims.userId || session.revokedAt || session.expiresAt <= new Date()) {
        return 'session_revoked' as const;
      }

      const [user] = await tx
        .select({ email: users.email, fullName: users.fullName, status: users.status, totpEnabledAt: users.totpEnabledAt })
        .from(users)
        .where(eq(users.id, claims.userId));
      if (!user || user.status !== 'active') return 'session_revoked' as const;

      const { names, permissions } = await this.rolesOf(tx, claims.userId);
      return {
        userId: claims.userId,
        tenantId: claims.tenantId,
        tenantName: tenant.name,
        sessionId: claims.sessionId,
        email: user.email,
        fullName: user.fullName,
        roles: names,
        permissions,
        amr: claims.amr,
        mfaEnabled: user.totpEnabledAt !== null,
        mfaPending: this.requiresMfa(names) && !claims.amr.includes('otp'),
      } satisfies Principal;
    });

    if (principal === 'tenant_suspended') {
      throw new AppError(403, 'TENANT_SUSPENDED', 'Organisation suspended', 'Contact LendGrid support.');
    }
    if (principal === 'session_revoked') {
      throw new AppError(401, 'SESSION_REVOKED', 'Session ended', 'Sign in again.');
    }
    return principal;
  }
}
