import { Controller, Get, Inject } from '@nestjs/common';
import { asc } from 'drizzle-orm';
import { roles, withTenant, type Db } from '@lendgrid/db';
import { DB } from '../../common/database.js';
import { CurrentPrincipal, RequirePermission } from './decorators.js';
import type { Principal } from './principal.js';

export interface RoleDto {
  id: string;
  name: string;
  permissions: string[];
  is_system: boolean;
}

@Controller('roles')
export class RolesController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @RequirePermission('role.read')
  @Get()
  async list(@CurrentPrincipal() principal: Principal): Promise<{ data: RoleDto[] }> {
    const rows = await withTenant(this.db, principal.tenantId, (tx) =>
      tx.select().from(roles).orderBy(asc(roles.name)),
    );
    return { data: rows.map((r) => ({ id: r.id, name: r.name, permissions: r.permissions, is_system: r.isSystem })) };
  }
}
