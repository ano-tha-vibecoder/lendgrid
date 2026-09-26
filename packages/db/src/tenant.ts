import { sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type * as schema from './schema/index.js';
import { isUuid } from './ids.js';

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export class TenantContextError extends Error {
  readonly code = 'INVALID_TENANT_CONTEXT';
  constructor(message: string) {
    super(message);
    this.name = 'TenantContextError';
  }
}

/**
 * Runs `fn` in a transaction scoped to one tenant. Every DB access in app code goes through this
 * (CLAUDE.md rule 4): it sets `app.tenant_id` for the transaction only, so RLS policies apply and
 * the setting cannot leak to the next user of a pooled connection.
 */
export async function withTenant<T>(db: Db, tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!isUuid(tenantId)) throw new TenantContextError(`Invalid tenant id: ${tenantId}`);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}
