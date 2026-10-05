import { and, eq, inArray, or } from 'drizzle-orm';
import { approvalLimits, userRoles, type Tx } from '@lendgrid/db';
import type { Principal } from './principal.js';

export type ApprovalAction = 'application.approve' | 'disbursement.approve' | 'writeoff.approve' | 'restructure.approve';

/**
 * The most this user may approve for `action` in `currency`, in minor units: the highest of their own limit and
 * their roles' limits. `null` means no limit is configured (so they may not approve). Admins (`*`) are unlimited.
 */
export async function approvalLimit(tx: Tx, p: Principal, action: ApprovalAction, currency: string): Promise<bigint | 'unlimited' | null> {
  if (p.permissions.includes('*')) return 'unlimited';
  const roleIds = (await tx.select({ roleId: userRoles.roleId }).from(userRoles).where(eq(userRoles.userId, p.userId))).map((r) => r.roleId);
  const rows = await tx
    .select({ max: approvalLimits.maxAmountMinor })
    .from(approvalLimits)
    .where(
      and(
        eq(approvalLimits.action, action),
        eq(approvalLimits.currency, currency),
        roleIds.length ? or(eq(approvalLimits.userId, p.userId), inArray(approvalLimits.roleId, roleIds)) : eq(approvalLimits.userId, p.userId),
      ),
    );
  if (!rows.length) return null;
  return rows.reduce((m, r) => (r.max > m ? r.max : m), 0n);
}


