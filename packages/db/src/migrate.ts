import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../migrations');

/** Minimal driver surface the migrator needs; adapters exist for postgres-js and PGlite. */
export interface MigrationTarget {
  /** Runs a multi-statement SQL script atomically. */
  execInTransaction(script: string): Promise<void>;
  query<T>(text: string): Promise<T[]>;
}

export class MigrationChecksumError extends Error {
  constructor(version: string) {
    super(`Migration ${version} was modified after it was applied. Add a new migration instead.`);
    this.name = 'MigrationChecksumError';
  }
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Applies pending `migrations/*.sql` files in filename order, one transaction each.
 * Applied files are recorded with a checksum; editing an applied migration is an error
 * (migrations are expand → migrate → contract, never rewritten).
 */
export async function runMigrations(target: MigrationTarget, dir = MIGRATIONS_DIR): Promise<string[]> {
  await target.execInTransaction(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version text PRIMARY KEY,
       checksum text NOT NULL,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
  const applied = new Map(
    (await target.query<{ version: string; checksum: string }>('SELECT version, checksum FROM schema_migrations')).map(
      (r) => [r.version, r.checksum],
    ),
  );
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const newlyApplied: string[] = [];
  for (const file of files) {
    const script = readFileSync(join(dir, file), 'utf8');
    const checksum = createHash('sha256').update(script).digest('hex');
    const existing = applied.get(file);
    if (existing !== undefined) {
      if (existing !== checksum) throw new MigrationChecksumError(file);
      continue;
    }
    await target.execInTransaction(
      `${script}\n;\nINSERT INTO schema_migrations (version, checksum) VALUES (${quote(file)}, ${quote(checksum)});`,
    );
    newlyApplied.push(file);
  }
  return newlyApplied;
}
