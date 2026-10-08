import { and, eq, inArray } from 'drizzle-orm';
import { users, type Tx } from '@lendgrid/db';

/** Display names for user ids, for other modules' read models (so they never query `users` themselves). */
export async function userNames(tx: Tx, ids: readonly (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (!unique.length) return new Map();
  const rows = await tx.select({ id: users.id, name: users.fullName }).from(users).where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Active users by email (case-insensitive), for imports that name staff by email (loan-book migration). */
export async function activeUserIdsByEmail(tx: Tx, emails: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = await tx.select({ id: users.id, email: users.email }).from(users).where(and(inArray(users.email, unique), eq(users.status, 'active')));
  return new Map(rows.map((r) => [r.email.toLowerCase(), r.id]));
}
