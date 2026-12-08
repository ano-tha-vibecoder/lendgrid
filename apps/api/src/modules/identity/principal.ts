import type { Amr } from './token.service.js';

/** The authenticated caller, loaded fresh from the database on every request. */
export interface Principal {
  userId: string;
  tenantId: string;
  tenantName: string;
  sessionId: string;
  email: string;
  fullName: string;
  roles: string[];
  permissions: string[];
  amr: Amr[];
  mfaEnabled: boolean;
  /** A role requires TOTP (docs/03-ARCHITECTURE.md §8) and this session has not proven it. */
  mfaPending: boolean;
}

/** TOTP is mandatory for these system roles. */
export const MFA_REQUIRED_ROLES = new Set(['Admin', 'Finance', 'Credit Analyst', 'Data Protection Officer']);

export function hasPermission(principal: Pick<Principal, 'permissions'>, permission: string): boolean {
  return principal.permissions.includes('*') || principal.permissions.includes(permission);
}
