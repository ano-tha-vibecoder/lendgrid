import type { FileDto, PresignRequest, PresignResponse, SyncPullQuery, SyncPullResponse, SyncPushRequest, SyncPushResponse } from '@lendgrid/schemas';
import { HttpError, OfflineError, type SyncTransport } from './engine.js';

export interface FetchTransportOptions {
  /** e.g. https://app.example.co.zw (no trailing slash). Relative upload URLs (local dev storage) resolve against it. */
  baseUrl: string;
  /** Current access token; the app refreshes it (X-Client: field) before it expires. */
  token: () => Promise<string | null>;
  fetch?: typeof fetch;
}

/** SyncTransport over fetch: works in React Native, browsers and Node 18+. */
export function fetchTransport(opts: FetchTransportOptions): SyncTransport {
  const f = opts.fetch ?? fetch;
  const abs = (url: string) => (/^https?:\/\//.test(url) ? url : `${opts.baseUrl}${url}`);

  async function call<T>(path: string, init: { method: string; body?: unknown; query?: Record<string, string | number | undefined> }): Promise<T> {
    const qs = init.query
      ? '?' + Object.entries(init.query).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&')
      : '';
    const token = await opts.token();
    let res: Response;
    try {
      res = await f(`${opts.baseUrl}/v1${path}${qs}`, {
        method: init.method,
        headers: {
          Accept: 'application/json',
          'X-Client': 'field',
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch (err) {
      throw new OfflineError(err);
    }
    if (res.status === 204) return undefined as T;
    const data = (await res.json().catch(() => null)) as { code?: string; title?: string } | null;
    if (!res.ok) throw new HttpError(res.status, data?.code ?? 'HTTP_ERROR', data?.title ?? `HTTP ${res.status}`);
    return data as T;
  }

  return {
    push: (body: SyncPushRequest) => call<SyncPushResponse>('/sync/push', { method: 'POST', body }),
    pull: (q: SyncPullQuery) => call<SyncPullResponse>('/sync/pull', { method: 'GET', query: { device_id: q.device_id, cursor: q.cursor, limit: q.limit } }),
    presign: (body: PresignRequest) => call<PresignResponse>('/files/presign', { method: 'POST', body }),
    complete: (id: string) => call<FileDto>(`/files/${id}/complete`, { method: 'POST' }),
    confirmWipe: (id: string) => call<void>(`/devices/${id}/wipe-confirm`, { method: 'POST' }),
    async put(url, headers, bytes) {
      let res: Response;
      try {
        res = await f(abs(url), { method: 'PUT', headers, body: bytes as unknown as BodyInit });
      } catch (err) {
        throw new OfflineError(err);
      }
      if (!res.ok) throw new HttpError(res.status, 'UPLOAD_FAILED', `Upload failed (${res.status})`);
    },
  };
}
