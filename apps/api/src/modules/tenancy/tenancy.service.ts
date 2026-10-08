import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { branches, tenantDirectory, tenants, withTenant, type Db, type Tx } from '@lendgrid/db';
import { DB } from '../../common/database.js';

export interface TenantSummary {
  id: string;
  name: string;
  status: 'trial' | 'active' | 'suspended' | 'closed';
}

@Injectable()
export class TenancyService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Maps a login organisation slug to a tenant id. The only lookup allowed without tenant context. */
  async resolveSlug(slug: string): Promise<string | null> {
    const [row] = await this.db
      .select({ tenantId: tenantDirectory.tenantId })
      .from(tenantDirectory)
      .where(eq(tenantDirectory.slug, slug));
    return row?.tenantId ?? null;
  }

  /** The organisation slug for a tenant (public URLs such as pay links and gateway result URLs carry it). */
  async slugFor(tenantId: string): Promise<string | null> {
    const [row] = await this.db.select({ slug: tenantDirectory.slug }).from(tenantDirectory).where(eq(tenantDirectory.tenantId, tenantId));
    return row?.slug ?? null;
  }

  /** Tenants that are trading (trial or active), for background jobs. Reads the directory, then each tenant in its own context. */
  async operationalTenantIds(): Promise<string[]> {
    const ids = (await this.db.select({ tenantId: tenantDirectory.tenantId }).from(tenantDirectory)).map((r) => r.tenantId);
    const out: string[] = [];
    for (const id of ids) {
      const t = await withTenant(this.db, id, (tx) => this.getTenant(tx, id));
      if (t && this.isOperational(t)) out.push(id);
    }
    return out;
  }

  /** Branch names and codes by id, inside a withTenant transaction (reports). */
  async branchesIn(tx: Tx): Promise<Map<string, { code: string; name: string }>> {
    const rows = await tx.select({ id: branches.id, code: branches.code, name: branches.name }).from(branches);
    return new Map(rows.map((r) => [r.id, { code: r.code, name: r.name }]));
  }

  /** Reads the current tenant inside a withTenant transaction. */
  async getTenant(tx: Tx, id: string): Promise<TenantSummary | null> {
    const [row] = await tx
      .select({ id: tenants.id, name: tenants.name, status: tenants.status })
      .from(tenants)
      .where(eq(tenants.id, id));
    return row ?? null;
  }

  isOperational(tenant: TenantSummary): boolean {
    return tenant.status === 'trial' || tenant.status === 'active';
  }
}
