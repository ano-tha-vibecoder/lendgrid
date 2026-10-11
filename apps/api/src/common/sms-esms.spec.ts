import { describe, expect, it } from 'vitest';
import { EsmsSmsSender } from './sms-esms.js';
import { SmsSendError } from './sms.js';

const KEY = 'esms_test_fakeKeyForUnitTests';
const TO = '+263771234567';
const TEXT = 'Your code is 482913';

/** A fetch that records the request and answers with `reply` (or throws it). */
function fakeFetch(reply: { status?: number; body?: unknown } | Error) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    if (reply instanceof Error) throw reply;
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { impl, calls };
}
const netError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

async function sendError(reply: Parameters<typeof fakeFetch>[0]): Promise<SmsSendError> {
  const { impl } = fakeFetch(reply);
  const err = await new EsmsSmsSender({ apiKey: KEY }, impl).send(TO, TEXT).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SmsSendError);
  const e = err as SmsSendError;
  // Nothing secret or personal in what goes to logs or the API client.
  for (const s of [e.message, e.detail ?? '', e.title]) {
    expect(s).not.toContain(KEY);
    expect(s).not.toContain('771234567');
    expect(s).not.toContain('482913');
  }
  return e;
}

describe('EsmsSmsSender', () => {
  it('posts the message with the Bearer key and sender id, and returns the provider id', async () => {
    const { impl, calls } = fakeFetch({ body: { id: 'msg_123', status: 'submitted', segments: 1 } });
    const sms = new EsmsSmsSender({ apiKey: KEY, senderId: 'LendGrid', baseUrl: 'https://example.test/api/' }, impl);
    await expect(sms.send(TO, TEXT)).resolves.toEqual({ providerRef: 'msg_123' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://example.test/api/messages/send');
    expect(calls[0]!.init.method).toBe('POST');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ to: TO, text: TEXT, sender_id: 'LendGrid' });
  });

  it('uses the production API and the route default sender when none is configured', async () => {
    const { impl, calls } = fakeFetch({ body: { id: 7 } });
    await expect(new EsmsSmsSender({ apiKey: KEY }, impl).send(TO, TEXT)).resolves.toEqual({ providerRef: '7' });
    expect(calls[0]!.url).toBe('https://sms.esmsafrica.io/api/messages/send');
    expect(JSON.parse(String(calls[0]!.init.body))).not.toHaveProperty('sender_id');
  });

  it.each([
    ['could not connect', netError('ECONNREFUSED'), 'retryable'],
    ['DNS failure', netError('ENOTFOUND'), 'retryable'],
    ['rate limited', { status: 429, body: { detail: 'slow down' } }, 'retryable'],
    ['out of credit', { status: 422, body: { detail: { code: 'insufficient_balance', message: 'Balance too low', balance: 0.1 } } }, 'retryable'],
    ['bad key', { status: 401, body: { detail: 'invalid api key' } }, 'rejected'],
    ['bad number', { status: 400, body: { detail: { code: 'invalid_number', message: `Invalid number ${TO}` } } }, 'rejected'],
    ['provider error', { status: 502, body: null }, 'unknown'],
    ['connection reset after sending', netError('ECONNRESET'), 'unknown'],
    ['timeout', Object.assign(new Error('timed out'), { name: 'TimeoutError' }), 'unknown'],
  ] as const)('%s → %s', async (_, reply, kind) => {
    const e = await sendError(reply as Parameters<typeof fakeFetch>[0]);
    expect(e.kind).toBe(kind);
    expect(e.code).toBe('SMS_SEND_FAILED');
    expect(e.status).toBe(502);
  });

  it('tells staff a possibly-sent message may still arrive', async () => {
    const e = await sendError(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    expect(e.detail).toMatch(/may still arrive/);
  });

  it('reads delivery status and maps the provider vocabulary', async () => {
    for (const [provider, ours] of [['delivered', 'delivered'], ['failed', 'failed'], ['submitted', 'submitted'], ['queued', 'queued'], ['something_new', 'unknown']]) {
      const { impl, calls } = fakeFetch({ body: { id: 'm1', status: provider } });
      await expect(new EsmsSmsSender({ apiKey: KEY }, impl).status('m 1')).resolves.toBe(ours);
      expect(calls[0]!.url).toBe('https://sms.esmsafrica.io/api/messages/m%201');
    }
    await expect(new EsmsSmsSender({ apiKey: KEY }, fakeFetch({ status: 404, body: {} }).impl).status('gone')).resolves.toBe('unknown');
    await expect(new EsmsSmsSender({ apiKey: KEY }, fakeFetch({ status: 503, body: {} }).impl).status('later')).resolves.toBeNull();
  });

  it('reads the balance for display', async () => {
    const { impl } = fakeFetch({ body: { balance: 12.5, currency: 'USD', sms_estimate: 400 } });
    await expect(new EsmsSmsSender({ apiKey: KEY }, impl).balance()).resolves.toEqual({ amount: '12.50', currency: 'USD' });
    await expect(new EsmsSmsSender({ apiKey: KEY }, fakeFetch({ status: 401, body: {} }).impl).balance()).rejects.toMatchObject({ kind: 'rejected' });
  });

  it('refuses to start without a key', () => {
    expect(() => new EsmsSmsSender({ apiKey: '' })).toThrow(/ESMS_API_KEY/);
  });
});
