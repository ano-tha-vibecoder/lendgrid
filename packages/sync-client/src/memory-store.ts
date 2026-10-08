import type { CaseSummaryDto, ProductDto, PulledBorrowerDto, SyncResult } from '@lendgrid/schemas';
import type { OutboxFile, OutboxMutation, SyncStore } from './engine.js';

/** In-memory SyncStore for tests and the web preview. Same semantics as the SQLite store in apps/field. */
export class MemorySyncStore implements SyncStore {
  mutations: OutboxMutation[] = [];
  files: OutboxFile[] = [];
  blobs = new Map<string, Uint8Array>();
  meta = new Map<string, string>();
  borrowers = new Map<string, PulledBorrowerDto>();
  products: ProductDto[] = [];
  worklist: CaseSummaryDto[] = [];
  private seq = 0;

  async addMutation(m: Omit<OutboxMutation, 'seq'>): Promise<number> {
    this.seq += 1;
    this.mutations.push({ ...m, seq: this.seq });
    return this.seq;
  }

  async pendingMutations(limit: number): Promise<OutboxMutation[]> {
    return this.mutations.filter((m) => m.status === 'pending').slice(0, limit);
  }

  async saveResult(mutationId: string, r: SyncResult): Promise<void> {
    const m = this.mutations.find((x) => x.mutation_id === mutationId);
    if (!m) return;
    m.attempts += 1;
    if (r.status === 'retry') {
      m.error = r.error;
      return;
    }
    m.status = r.status === 'rejected' ? 'rejected' : 'applied';
    if (r.error) m.error = r.error;
    if (r.server_ids) m.server_ids = r.server_ids;
  }

  async addFile(f: OutboxFile): Promise<void> {
    this.files.push(f);
  }

  async pendingFiles(): Promise<OutboxFile[]> {
    return this.files.filter((f) => f.status === 'pending');
  }

  async updateFile(id: string, patch: Partial<OutboxFile>): Promise<void> {
    const f = this.files.find((x) => x.id === id);
    if (f) Object.assign(f, patch);
  }

  async readFile(uri: string): Promise<Uint8Array> {
    const b = this.blobs.get(uri);
    if (!b) throw new Error(`No local file ${uri}`);
    return b;
  }

  async getMeta(key: string): Promise<string | null> {
    return this.meta.get(key) ?? null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    this.meta.set(key, value);
  }

  async applyPull(borrowers: PulledBorrowerDto[], products: ProductDto[] | null, worklist: CaseSummaryDto[]): Promise<void> {
    for (const b of borrowers) this.borrowers.set(b.id, b);
    if (products) this.products = products;
    this.worklist = worklist;
  }

  async wipe(): Promise<void> {
    this.mutations = [];
    this.files = [];
    this.blobs.clear();
    this.meta.clear();
    this.borrowers.clear();
    this.products = [];
    this.worklist = [];
  }
}
