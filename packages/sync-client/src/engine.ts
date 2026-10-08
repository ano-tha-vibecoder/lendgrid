import type { CaseSummaryDto, FileDto, MutationType, PresignRequest, PresignResponse, ProductDto, PulledBorrowerDto, SyncPullQuery, SyncPullResponse, SyncPushRequest, SyncPushResponse, SyncResult } from '@lendgrid/schemas';

/** The network is unreachable (airplane mode, no signal). Nothing was sent; try again later. */
export class OfflineError extends Error {
  constructor(cause?: unknown) {
    super('Offline');
    this.name = 'OfflineError';
    this.cause = cause;
  }
}

/** The server answered with an error status (problem+json body when available). */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface OutboxMutation {
  seq: number;
  mutation_id: string;
  type: MutationType;
  payload: Record<string, unknown>;
  client_ts: string;
  status: 'pending' | 'applied' | 'rejected';
  attempts: number;
  error?: SyncResult['error'];
  server_ids?: Record<string, string>;
}

export interface OutboxFile {
  /** Local id. */
  id: string;
  borrower_id: string;
  kind: PresignRequest['kind'];
  mime: PresignRequest['mime'];
  size: number;
  sha256: string;
  /** Where the bytes live on the device (file URI); read through Store.readFile. */
  uri: string;
  gps: { lat: number; lng: number } | null;
  captured_at: string;
  status: 'pending' | 'uploaded' | 'rejected';
  server_file_id?: string;
  error?: string;
}

/** Local persistence. SQLite on the device (apps/field), memory in tests. */
export interface SyncStore {
  addMutation(m: Omit<OutboxMutation, 'seq'>): Promise<number>;
  /** Pending mutations in capture order. */
  pendingMutations(limit: number): Promise<OutboxMutation[]>;
  saveResult(mutationId: string, result: SyncResult): Promise<void>;
  addFile(f: OutboxFile): Promise<void>;
  pendingFiles(): Promise<OutboxFile[]>;
  updateFile(id: string, patch: Partial<OutboxFile>): Promise<void>;
  readFile(uri: string): Promise<Uint8Array>;
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  /** `worklist` is the officer's whole open-case list: replace what is stored. */
  applyPull(borrowers: PulledBorrowerDto[], products: ProductDto[] | null, worklist: CaseSummaryDto[]): Promise<void>;
  /** Erase everything local: outbox, files, cached records, meta. */
  wipe(): Promise<void>;
}

/** The API, as seen by the engine. Throws OfflineError on network failure and HttpError on error statuses. */
export interface SyncTransport {
  push(body: SyncPushRequest): Promise<SyncPushResponse>;
  pull(q: SyncPullQuery): Promise<SyncPullResponse>;
  presign(body: PresignRequest): Promise<PresignResponse>;
  put(url: string, headers: Record<string, string>, bytes: Uint8Array): Promise<void>;
  complete(fileId: string): Promise<FileDto>;
  confirmWipe(deviceId: string): Promise<void>;
}

export interface SyncReport {
  offline: boolean;
  wiped: boolean;
  pushed: { applied: number; duplicate: number; rejected: number; retry: number };
  files: { uploaded: number; rejected: number; waiting: number };
  pulled: { borrowers: number; productsUpdated: boolean; cases: number };
}

const BATCH = 50;
const CURSOR = 'sync.cursor';

/**
 * Offline-first sync (docs/03-ARCHITECTURE.md §7). Captures go to the outbox immediately; `syncOnce`
 * pushes them in order, uploads photos whose borrower now exists on the server, then pulls changes.
 * Every step is safe to repeat: mutations carry client ids and the server dedupes on mutation_id.
 */
export class SyncEngine {
  private running: Promise<SyncReport> | null = null;

  constructor(
    private readonly store: SyncStore,
    private readonly transport: SyncTransport,
    private readonly opts: { deviceId: string; newId: () => string; now?: () => Date },
  ) {}

  /** Records an offline change. Returns the mutation id. */
  async capture(type: MutationType, payload: Record<string, unknown>): Promise<string> {
    const mutation_id = this.opts.newId();
    await this.store.addMutation({ mutation_id, type, payload, client_ts: this.now().toISOString(), status: 'pending', attempts: 0 });
    return mutation_id;
  }

  /** Queues a photo/PDF for upload once its borrower exists on the server. */
  async attachFile(f: Omit<OutboxFile, 'id' | 'status' | 'captured_at'> & { captured_at?: string }): Promise<string> {
    const id = this.opts.newId();
    await this.store.addFile({ ...f, id, status: 'pending', captured_at: f.captured_at ?? this.now().toISOString() });
    return id;
  }

  /** One full round. Concurrent callers share the same run. */
  syncOnce(): Promise<SyncReport> {
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(): Promise<SyncReport> {
    const report: SyncReport = {
      offline: false, wiped: false, pushed: { applied: 0, duplicate: 0, rejected: 0, retry: 0 }, files: { uploaded: 0, rejected: 0, waiting: 0 },
      pulled: { borrowers: 0, productsUpdated: false, cases: 0 },
    };
    try {
      await this.pushAll(report);
      await this.uploadFiles(report);
      await this.pullAll(report);
    } catch (err) {
      if (err instanceof OfflineError) report.offline = true;
      // A pending wipe also blocks pushes: wipe and confirm, so the server can end this device's session.
      else if (err instanceof HttpError && err.code === 'DEVICE_REVOKED') await this.wipe(report);
      else throw err;
    }
    return report;
  }

  private async pushAll(report: SyncReport): Promise<void> {
    // Stop when a whole batch comes back as retry: pushing it again now would just loop.
    for (;;) {
      const batch = await this.store.pendingMutations(BATCH);
      if (!batch.length) return;
      const res = await this.transport.push({
        device_id: this.opts.deviceId,
        batch_id: this.opts.newId(),
        mutations: batch.map((m) => ({ mutation_id: m.mutation_id, type: m.type, payload: m.payload, client_ts: m.client_ts })),
      });
      let progressed = false;
      for (const r of res.results) {
        report.pushed[r.status] += 1;
        await this.store.saveResult(r.mutation_id, r);
        if (r.status !== 'retry') progressed = true;
      }
      if (!progressed) return;
    }
  }

  private async uploadFiles(report: SyncReport): Promise<void> {
    const pending = await this.store.pendingFiles();
    if (!pending.length) return;
    // A photo can only be attached to a borrower the server already has.
    const unsynced = new Set(
      (await this.store.pendingMutations(10_000)).filter((m) => m.type === 'borrower.create').map((m) => String(m.payload.id)),
    );
    for (const f of pending) {
      if (unsynced.has(f.borrower_id)) {
        report.files.waiting += 1;
        continue;
      }
      try {
        const bytes = await this.store.readFile(f.uri);
        const pre = await this.transport.presign({
          owner_type: 'borrower', owner_id: f.borrower_id, kind: f.kind, mime: f.mime, size: f.size, sha256: f.sha256, gps: f.gps, captured_at: f.captured_at,
        });
        await this.transport.put(pre.upload_url, pre.headers, bytes);
        const done = await this.transport.complete(pre.file_id);
        if (done.status === 'uploaded') {
          await this.store.updateFile(f.id, { status: 'uploaded', server_file_id: done.id });
          report.files.uploaded += 1;
        } else {
          await this.store.updateFile(f.id, { status: 'rejected', server_file_id: done.id, error: done.reject_reason ?? 'rejected' });
          report.files.rejected += 1;
        }
      } catch (err) {
        if (err instanceof OfflineError) throw err;
        // The borrower was rejected (e.g. duplicate ID): the photo has nowhere to go.
        if (err instanceof HttpError && err.status === 404) {
          await this.store.updateFile(f.id, { status: 'rejected', error: 'borrower_not_on_server' });
          report.files.rejected += 1;
        } else if (err instanceof HttpError && err.status >= 400 && err.status < 500 && err.status !== 409 && err.status !== 429) {
          await this.store.updateFile(f.id, { status: 'rejected', error: err.code });
          report.files.rejected += 1;
        } else {
          report.files.waiting += 1; // transient; next round
        }
      }
    }
  }

  private async pullAll(report: SyncReport): Promise<void> {
    for (;;) {
      const cursor = (await this.store.getMeta(CURSOR)) ?? undefined;
      const res = await this.transport.pull({ device_id: this.opts.deviceId, limit: 200, ...(cursor ? { cursor } : {}) });
      if (res.wipe) {
        await this.wipe(report);
        return;
      }
      await this.store.applyPull(res.changes.borrowers, res.changes.products, res.changes.worklist ?? []);
      await this.store.setMeta(CURSOR, res.next_cursor);
      report.pulled.borrowers += res.changes.borrowers.length;
      report.pulled.productsUpdated ||= res.changes.products !== null;
      report.pulled.cases = (res.changes.worklist ?? []).length;
      if (!res.has_more) return;
    }
  }

  private async wipe(report: SyncReport): Promise<void> {
    await this.store.wipe();
    report.wiped = true;
    // Best effort: a hard-revoked device (no wipe requested) gets 409 here, and is already cut off anyway.
    await this.transport.confirmWipe(this.opts.deviceId).catch(() => undefined);
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }
}
