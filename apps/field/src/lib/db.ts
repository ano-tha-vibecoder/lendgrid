import * as Crypto from 'expo-crypto';
import { File } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';
import type { CaseSummaryDto, ProductDto, PulledBorrowerDto, SyncResult } from '@lendgrid/schemas';
import type { OutboxFile, OutboxMutation, SyncStore } from '@lendgrid/sync-client';

const KEY = 'lg.db-key';

/**
 * Local database, encrypted with SQLCipher (app.json: expo-sqlite useSQLCipher). The key is random per
 * install and lives only in the OS keystore, so a copied database file is unreadable (docs/03 §7).
 */
export async function openLocalDb(): Promise<SQLite.SQLiteDatabase> {
  let key = await SecureStore.getItemAsync(KEY);
  if (!key) {
    key = Array.from(Crypto.getRandomBytes(32), (b) => b.toString(16).padStart(2, '0')).join('');
    await SecureStore.setItemAsync(KEY, key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
  }
  const db = await SQLite.openDatabaseAsync('lendgrid.db');
  await db.execAsync(`PRAGMA key = '${key}';`);
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, mutation_id TEXT UNIQUE NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL,
      client_ts TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, server_ids TEXT
    );
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY, borrower_id TEXT NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
      uri TEXT NOT NULL, gps TEXT, captured_at TEXT NOT NULL, status TEXT NOT NULL, server_file_id TEXT, error TEXT
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS borrowers (id TEXT PRIMARY KEY, data TEXT NOT NULL, change_seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cases (id TEXT PRIMARY KEY, data TEXT NOT NULL, priority INTEGER NOT NULL);
  `);
  return db;
}

interface OutboxRow {
  seq: number;
  mutation_id: string;
  type: string;
  payload: string;
  client_ts: string;
  status: string;
  attempts: number;
  error: string | null;
  server_ids: string | null;
}

interface FileRow extends Omit<OutboxFile, 'gps' | 'server_file_id' | 'error'> {
  gps: string | null;
  server_file_id: string | null;
  error: string | null;
}

const toMutation = (r: OutboxRow): OutboxMutation => ({
  seq: r.seq, mutation_id: r.mutation_id, type: r.type as OutboxMutation['type'], payload: JSON.parse(r.payload) as Record<string, unknown>,
  client_ts: r.client_ts, status: r.status as OutboxMutation['status'], attempts: r.attempts,
  ...(r.error ? { error: JSON.parse(r.error) as OutboxMutation['error'] } : {}),
  ...(r.server_ids ? { server_ids: JSON.parse(r.server_ids) as Record<string, string> } : {}),
});

const toFile = ({ gps, server_file_id, error, ...r }: FileRow): OutboxFile => ({
  ...r, gps: gps ? (JSON.parse(gps) as OutboxFile['gps']) : null,
  ...(server_file_id ? { server_file_id } : {}), ...(error ? { error } : {}),
});

const FILE_COLUMNS = new Set(['status', 'server_file_id', 'error']);

export class SqliteSyncStore implements SyncStore {
  constructor(private readonly db: SQLite.SQLiteDatabase) {}

  async addMutation(m: Omit<OutboxMutation, 'seq'>): Promise<number> {
    const r = await this.db.runAsync(
      'INSERT INTO outbox (mutation_id, type, payload, client_ts, status, attempts) VALUES (?, ?, ?, ?, ?, ?)',
      m.mutation_id, m.type, JSON.stringify(m.payload), m.client_ts, m.status, m.attempts,
    );
    return r.lastInsertRowId;
  }

  async pendingMutations(limit: number): Promise<OutboxMutation[]> {
    return (await this.db.getAllAsync<OutboxRow>("SELECT * FROM outbox WHERE status = 'pending' ORDER BY seq LIMIT ?", limit)).map(toMutation);
  }

  /** Everything, newest first, for the outbox screen. */
  async allMutations(): Promise<OutboxMutation[]> {
    return (await this.db.getAllAsync<OutboxRow>('SELECT * FROM outbox ORDER BY seq DESC')).map(toMutation);
  }

  async saveResult(mutationId: string, r: SyncResult): Promise<void> {
    const status = r.status === 'retry' ? 'pending' : r.status === 'rejected' ? 'rejected' : 'applied';
    await this.db.runAsync(
      'UPDATE outbox SET status = ?, attempts = attempts + 1, error = ?, server_ids = COALESCE(?, server_ids) WHERE mutation_id = ?',
      status, r.error ? JSON.stringify(r.error) : null, r.server_ids ? JSON.stringify(r.server_ids) : null, mutationId,
    );
  }

  async addFile(f: OutboxFile): Promise<void> {
    await this.db.runAsync(
      'INSERT INTO files (id, borrower_id, kind, mime, size, sha256, uri, gps, captured_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      f.id, f.borrower_id, f.kind, f.mime, f.size, f.sha256, f.uri, f.gps ? JSON.stringify(f.gps) : null, f.captured_at, f.status,
    );
  }

  async pendingFiles(): Promise<OutboxFile[]> {
    return (await this.db.getAllAsync<FileRow>("SELECT * FROM files WHERE status = 'pending' ORDER BY captured_at")).map(toFile);
  }

  async filesFor(borrowerId: string): Promise<OutboxFile[]> {
    return (await this.db.getAllAsync<FileRow>('SELECT * FROM files WHERE borrower_id = ? ORDER BY captured_at', borrowerId)).map(toFile);
  }

  async updateFile(id: string, patch: Partial<OutboxFile>): Promise<void> {
    // Column names come from a fixed list, never from the patch object itself.
    const entries = Object.entries(patch).filter(([k]) => FILE_COLUMNS.has(k));
    if (!entries.length) return;
    await this.db.runAsync(
      `UPDATE files SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`,
      ...entries.map(([, v]) => (v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : (v as string | number))),
      id,
    );
    // Uploaded photos are on the server now: free the space on the phone.
    if (patch.status === 'uploaded') {
      const row = await this.db.getFirstAsync<{ uri: string }>('SELECT uri FROM files WHERE id = ?', id);
      if (row) new File(row.uri).delete();
    }
  }

  async readFile(uri: string): Promise<Uint8Array> {
    return new File(uri).bytes();
  }

  async getMeta(key: string): Promise<string | null> {
    return (await this.db.getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key = ?', key))?.value ?? null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.db.runAsync('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }

  async applyPull(borrowers: PulledBorrowerDto[], products: ProductDto[] | null, worklist: CaseSummaryDto[]): Promise<void> {
    await this.db.withTransactionAsync(async () => {
      for (const b of borrowers) {
        await this.db.runAsync(
          'INSERT INTO borrowers (id, data, change_seq) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, change_seq = excluded.change_seq',
          b.id, JSON.stringify(b), Number(b.change_seq),
        );
      }
      await this.db.runAsync('DELETE FROM cases');
      for (const c of worklist) await this.db.runAsync('INSERT INTO cases (id, data, priority) VALUES (?, ?, ?)', c.id, JSON.stringify(c), c.priority_score);
      if (products) {
        await this.db.runAsync('DELETE FROM products');
        for (const p of products) await this.db.runAsync('INSERT INTO products (id, data) VALUES (?, ?)', p.id, JSON.stringify(p));
      }
    });
  }

  /** The officer's open collection cases from the last pull, highest priority first. */
  async worklist(): Promise<CaseSummaryDto[]> {
    return (await this.db.getAllAsync<{ data: string }>('SELECT data FROM cases ORDER BY priority DESC')).map((r) => JSON.parse(r.data) as CaseSummaryDto);
  }

  async liveProducts(): Promise<ProductDto[]> {
    return (await this.db.getAllAsync<{ data: string }>('SELECT data FROM products')).map((r) => JSON.parse(r.data) as ProductDto);
  }

  async syncedBorrowers(): Promise<PulledBorrowerDto[]> {
    return (await this.db.getAllAsync<{ data: string }>('SELECT data FROM borrowers ORDER BY change_seq DESC')).map((r) => JSON.parse(r.data) as PulledBorrowerDto);
  }

  async wipe(): Promise<void> {
    const files = await this.db.getAllAsync<{ uri: string }>('SELECT uri FROM files');
    for (const f of files) {
      try {
        new File(f.uri).delete();
      } catch {
        // already gone
      }
    }
    await this.db.execAsync('DELETE FROM outbox; DELETE FROM files; DELETE FROM meta; DELETE FROM borrowers; DELETE FROM products; DELETE FROM cases;');
  }
}
