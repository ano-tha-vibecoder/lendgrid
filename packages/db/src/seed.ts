import { createHash, randomBytes } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { eq } from 'drizzle-orm';
import { newId } from './ids.js';
import {
  approvalLimits,
  auditLog,
  branches,
  devices,
  roles,
  sessions,
  tenantDirectory,
  tenants,
  userRoles,
  users,
} from './schema/index.js';
import { withTenant, type Db } from './tenant.js';

/** System roles from docs/02-PRODUCT.md §6.1 A. Permission strings are checked server-side. */
export const SYSTEM_ROLES: Record<string, string[]> = {
  Admin: ['*'],
  'Branch Manager': ['role.read', 'borrower.read', 'borrower.write', 'application.read', 'application.approve', 'loan.read', 'report.read'],
  'Loan Officer': ['borrower.read', 'borrower.write', 'application.read', 'application.write', 'loan.read'],
  'Credit Analyst': ['borrower.read', 'borrower.view_pii', 'application.read', 'application.approve', 'loan.read'],
  Collections: ['borrower.read', 'loan.read', 'collection.write'],
  Finance: ['loan.read', 'loan.disburse.create', 'loan.disburse.approve', 'payment.write', 'report.read'],
  Auditor: ['borrower.read', 'application.read', 'loan.read', 'report.read', 'audit.read'],
};

/** Fixed ids so seeding is idempotent and tests can refer to the demo tenants. */
export const DEMO_TENANTS = [
  { id: '01926f00-0000-7000-8000-000000000001', name: 'Demo Microfinance Harare', slug: 'harare', branchCodes: ['HRE', 'CHT'] },
  { id: '01926f00-0000-7000-8000-000000000002', name: 'Demo Credit Bulawayo', slug: 'byo', branchCodes: ['BYO', 'GWE'] },
] as const;

/**
 * Seeds two demo tenants with branches, system roles, users, approval limits, a device, a session and
 * an audit entry. Run as the migration owner: the app role cannot write tenant_directory.
 * Every tenancy/identity table gets rows for both tenants so the RLS suite has something to leak.
 * Development and test only.
 */
export async function seedDemoTenants(db: Db, password: string): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to seed demo data in production');
  const passwordHash = await hash(password);

  for (const t of DEMO_TENANTS) {
    await withTenant(db, t.id, async (tx) => {
      const existing = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, t.id));
      if (existing.length > 0) return;

      await tx.insert(tenants).values({ id: t.id, name: t.name, status: 'trial' });
      await tx.insert(tenantDirectory).values({ slug: t.slug, tenantId: t.id });

      const branchIds = t.branchCodes.map(() => newId());
      await tx.insert(branches).values(
        t.branchCodes.map((code, i) => ({ id: branchIds[i]!, tenantId: t.id, code, name: `${code} branch` })),
      );

      const roleIds: Record<string, string> = {};
      await tx.insert(roles).values(
        Object.entries(SYSTEM_ROLES).map(([name, permissions]) => {
          roleIds[name] = newId();
          return { id: roleIds[name]!, tenantId: t.id, name, permissions, isSystem: true };
        }),
      );

      const adminId = newId();
      const officerId = newId();
      await tx.insert(users).values([
        { id: adminId, tenantId: t.id, email: `admin@${t.slug}.demo`, fullName: 'Demo Admin', passwordHash, status: 'active' },
        { id: officerId, tenantId: t.id, email: `officer@${t.slug}.demo`, fullName: 'Demo Officer', passwordHash, status: 'active' },
      ]);
      await tx.insert(userRoles).values([
        { id: newId(), tenantId: t.id, userId: adminId, roleId: roleIds.Admin! },
        { id: newId(), tenantId: t.id, userId: officerId, roleId: roleIds['Loan Officer']!, branchId: branchIds[0]! },
      ]);
      await tx.insert(approvalLimits).values([
        { id: newId(), tenantId: t.id, roleId: roleIds['Loan Officer']!, action: 'application.approve', currency: 'USD', maxAmountMinor: 50_000n },
        { id: newId(), tenantId: t.id, roleId: roleIds['Credit Analyst']!, action: 'application.approve', currency: 'USD', maxAmountMinor: 500_000n },
      ]);

      const deviceId = newId();
      await tx.insert(devices).values({ id: deviceId, tenantId: t.id, userId: officerId, platform: 'android', appVersion: '0.0.0' });
      await tx.insert(sessions).values({
        id: newId(),
        tenantId: t.id,
        userId: officerId,
        deviceId,
        refreshTokenHash: createHash('sha256').update(randomBytes(32)).digest('hex'),
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
      });
      await tx.insert(auditLog).values({ tenantId: t.id, actorType: 'system', action: 'tenant.seed', entityType: 'tenant', entityId: t.id });
    });
  }
}
