import { describe, expect, it } from 'vitest';
import { AfricalaSmsSender } from './sms-africala.js';
import { SmsSendError } from './sms.js';

const TOKEN = 'fakeAfricalaUnitToken';
const TO = '+263771234567';
const TEXT = 'Your code is 482913';
const ok = (id: number) => [{ MessageId: id, OperationCode: 0, Status: 'Success', DlrStatus: null, UserReferenceId: null, DestinationAddress: '263771234567', Remarks: 'Message Submitted' }];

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
const sender = (impl: typeof fetch) => new AfricalaSmsSender({ apiToken: TOKEN, senderId: 'LendGrid' }, impl);

async function sendError(reply: Parameters<typeof fakeFetch>[0]): Promise<SmsSendError> {
  const err = await sender(fakeFetch(reply).impl).send(TO, TEXT).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SmsSendError);
  const e = err as SmsSendError;
  for (const s of [e.message, e.detail ?? '', e.title]) {
    expect(s).not.toContain(TOKEN);
    expect(s).not.toContain('771234567');
    expect(s).not.toContain('482913');
  }
  return e;
}

describe('AfricalaSmsSender', () => {
  it('posts one transactional message with the token in the body (not the URL) and returns the message id', async () => {
    const { impl, calls } = fakeFetch({ body: ok(25) });
    await expect(sender(impl).send(TO, TEXT)).resolves.toEqual({ providerRef: '25' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api2.smsala.com/SendSmsV2');
    expect(calls[0]!.url).not.toContain(TOKEN);
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual([{
      apiToken: TOKEN, messageType: '2', messageEncoding: '1', destinationAddress: '263771234567', sourceAddress: 'LendGrid', messageText: TEXT,
    }]);
  });

  it.each([
    ['could not connect', netError('ECONNREFUSED'), 'retryable'],
    ['rate limited', { status: 429, body: null }, 'retryable'],
    ['out of credit', { body: [{ MessageId: 0, OperationCode: 5, Status: 'Failed', Remarks: 'Insufficient balance' }] }, 'retryable'],
    ['out of credit (wrapped)', { body: { IsSuccess: false, ErrorCode: 12, ErrorDescription: 'Low credit' } }, 'retryable'],
    ['bad token', { status: 401, body: null }, 'rejected'],
    ['sender not approved', { body: [{ MessageId: 0, OperationCode: 3, Status: 'Failed', Remarks: 'Invalid sender id' }] }, 'rejected'],
    ['refused, number echoed', { body: { IsSuccess: false, ErrorCode: 9, ErrorDescription: `Invalid destination ${TO}` } }, 'rejected'],
    ['provider error', { status: 502, body: null }, 'unknown'],
    ['unreadable success', { body: 'oops' }, 'unknown'],
    ['connection reset after sending', netError('ECONNRESET'), 'unknown'],
    ['timeout', Object.assign(new Error('timed out'), { name: 'TimeoutError' }), 'unknown'],
  ] as const)('%s → %s', async (_, reply, kind) => {
    const e = await sendError(reply as Parameters<typeof fakeFetch>[0]);
    expect(e.kind).toBe(kind);
    expect(e.code).toBe('SMS_SEND_FAILED');
  });

  it('reads delivery reports by message id, in names or codes', async () => {
    const report = (dlr: unknown) => ({ body: { IsSuccess: true, ErrorCode: 0, ErrorDescription: 'OK', ReturnData: [{ MessageId: 25, DlrStatus: dlr }] } });
    for (const [dlr, ours] of [['Delivered', 'delivered'], ['Undeliverable', 'failed'], ['Rejected', 'failed'], ['Expired', 'failed'], ['Enroute', 'submitted'],
      ['Accepted', 'submitted'], ['Unknown', 'unknown'], [null, 'submitted'], [2, 'delivered'], [5, 'failed'], ['Something New', 'unknown']] as const) {
      const { impl, calls } = fakeFetch(report(dlr));
      await expect(sender(impl).status('25')).resolves.toBe(ours);
      expect(calls[0]!.url).toBe('https://api2.smsala.com/Dlr/GetDetails');
      expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ apiToken: TOKEN, messageId: 25 });
    }
    await expect(sender(fakeFetch({ status: 503, body: {} }).impl).status('25')).resolves.toBeNull();
    await expect(sender(fakeFetch({ body: { IsSuccess: false, ErrorCode: 4, ReturnData: [] } }).impl).status('25')).resolves.toBeNull();
  });

  it('has no balance endpoint to show', async () => {
    const { impl, calls } = fakeFetch({ body: {} });
    await expect(sender(impl).balance()).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('refuses to start without a token or a sender id', () => {
    expect(() => new AfricalaSmsSender({ apiToken: '', senderId: 'X' })).toThrow(/AFRICALA_API_TOKEN/);
    expect(() => new AfricalaSmsSender({ apiToken: TOKEN, senderId: '' })).toThrow(/AFRICALA_SENDER_ID/);
  });
});
