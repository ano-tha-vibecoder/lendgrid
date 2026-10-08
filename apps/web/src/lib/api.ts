import type { Problem } from '@lendgrid/schemas';

/** A failed API call, carrying the RFC 9457 problem body and any Retry-After (seconds). */
export class ApiError extends Error {
  constructor(
    readonly problem: Problem,
    readonly retryAfter: number | null,
  ) {
    super(problem.detail ?? problem.title);
    this.name = 'ApiError';
  }

  get code(): string {
    return this.problem.code;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string | null;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Sees the raw response (e.g. to read an ETag) before the body is parsed. */
  onResponse?: (res: Response) => void;
}

/** Calls the API through the same-origin /v1 proxy (see next.config.ts). */
export async function api<T>(path: string, { method = 'GET', body, token, signal, headers, onResponse }: RequestOptions = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/v1${path}`, {
      method,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json, application/problem+json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError(
      { type: 'about:blank', title: 'Cannot reach LendGrid', status: 0, code: 'NETWORK', detail: 'Check your connection and try again.' },
      null,
    );
  }

  onResponse?.(res);
  if (res.status === 204) return undefined as T;
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const problem =
      data && typeof data === 'object' && 'code' in data
        ? (data as Problem)
        : { type: 'about:blank', title: 'Something went wrong', status: res.status, code: 'INTERNAL' };
    const retry = Number(res.headers.get('retry-after'));
    throw new ApiError(problem, Number.isFinite(retry) && retry > 0 ? retry : null);
  }
  return data as T;
}
