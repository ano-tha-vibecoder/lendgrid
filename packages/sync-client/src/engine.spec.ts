import { describe, expect, it } from 'vitest';
import { uuidv7 } from 'uuidv7';
import type { SyncPushRequest, SyncResult } from '@lendgrid/schemas';
import { HttpError, OfflineError, SyncEngine, type SyncTransport } from './engine.js';
import { MemorySyncStore } from './memory-store.js';

/** A scripted server: decide each mutation's result; records what was sent. */
function fakeTransport(decide: (m: SyncPushRequest['mutations'][number]) => Omit<SyncResult, 'mutation_id'> = () => ({ status: 'applied' })) {
  const pushes: SyncPushRequest[] = [];
  const calls: string[] = [];
  const t: SyncTransport & { pushes: typeof pushes; calls: typeof calls; failPull?: Error } = {
    pushes,
    calls,
    async push(body) {
      pushes.push(body);
      calls.push('push');
      return { results: body.mutations.map((m) => ({ mutation_id: m.mutation_id, ...decide(m) })) };
    },
    async pull() {
      calls.push('pull');
      if (t.failPull) throw t.failPull;
      return { changes: { products: null, borrowers: [] }, next_cursor: 'c1', has_more: false, wipe: false };
    },
    async presign() {
      calls.push('presign');
      return { file_id: 'f1', upload_url: '/u', headers: {}, expires_at: '' };
    },
    async put() {
      calls.push('put');
    },
    async complete() {
      calls.push('complete');
      return { id: 'f1', status: 'uploaded' } as never;
    },
    async confirmWipe() {
      calls.push('confirmWipe');
    },
  };
  return t;
}

const engineWith = (t: SyncTransport, store = new MemorySyncStore()) => ({ store, engine: new SyncEngine(store, t, { deviceId: uuidv7(), newId: uuidv7 }) });

describe('SyncEngine', () => {
  it('pushes in capture order, in batches of 50', async () => {
    const t = fakeTransport();
    const { engine } = engineWith(t);
    const ids: string[] = [];
    for (let i = 0; i < 120; i++) ids.push(await engine.capture('borrower.create', { id: uuidv7(), n: i }));
    const r = await engine.syncOnce();
    expect(t.pushes.map((p) => p.mutations.length)).toEqual([50, 50, 20]);
    expect(t.pushes.flatMap((p) => p.mutations.map((m) => m.mutation_id))).toEqual(ids);
    expect(r.pushed.applied).toBe(120);
  });

  it('keeps retryable mutations pending and stops instead of looping', async () => {
    const t = fakeTransport(() => ({ status: 'retry', error: { code: 'FILE_NOT_READY', message: 'later' } }));
    const { engine, store } = engineWith(t);
    await engine.capture('consent.capture', { id: uuidv7() });
    const r = await engine.syncOnce();
    expect(t.pushes).toHaveLength(1);
    expect(r.pushed.retry).toBe(1);
    expect(await store.pendingMutations(10)).toHaveLength(1);
  });

  it('a rejected mutation leaves the outbox with its error, for the officer to fix', async () => {
    const t = fakeTransport(() => ({ status: 'rejected', error: { code: 'DUPLICATE_BORROWER', message: 'exists' } }));
    const { engine, store } = engineWith(t);
    await engine.capture('borrower.create', { id: uuidv7() });
    await engine.syncOnce();
    expect(store.mutations[0]).toMatchObject({ status: 'rejected', error: { code: 'DUPLICATE_BORROWER' } });
    expect(await store.pendingMutations(10)).toHaveLength(0);
  });

  it('offline: reports it, keeps everything, and sends nothing further', async () => {
    const t = fakeTransport();
    t.push = async () => {
      throw new OfflineError();
    };
    const { engine, store } = engineWith(t);
    await engine.capture('borrower.create', { id: uuidv7() });
    expect((await engine.syncOnce()).offline).toBe(true);
    expect(await store.pendingMutations(10)).toHaveLength(1);
  });

  it('holds a photo until its borrower is on the server', async () => {
    const t = fakeTransport(() => ({ status: 'retry' }));
    const { engine } = engineWith(t);
    const borrowerId = uuidv7();
    await engine.capture('borrower.create', { id: borrowerId });
    await engine.attachFile({ borrower_id: borrowerId, kind: 'selfie', mime: 'image/jpeg', size: 1, sha256: 'x', uri: 'u', gps: null });
    const r = await engine.syncOnce();
    expect(r.files).toEqual({ uploaded: 0, rejected: 0, waiting: 1 });
    expect(t.calls).not.toContain('presign');
  });

  it('concurrent sync calls share one run', async () => {
    const t = fakeTransport();
    const { engine } = engineWith(t);
    await engine.capture('borrower.create', { id: uuidv7() });
    const [a, b] = await Promise.all([engine.syncOnce(), engine.syncOnce()]);
    expect(a).toBe(b);
    expect(t.pushes).toHaveLength(1);
  });

  it('a revoked device wipes local data and confirms', async () => {
    const t = fakeTransport();
    t.failPull = new HttpError(403, 'DEVICE_REVOKED', 'revoked');
    const { engine, store } = engineWith(t);
    await store.setMeta('sync.cursor', 'c0');
    const r = await engine.syncOnce();
    expect(r.wiped).toBe(true);
    expect(store.meta.size).toBe(0);
    expect(t.calls.at(-1)).toBe('confirmWipe');
  });
});
