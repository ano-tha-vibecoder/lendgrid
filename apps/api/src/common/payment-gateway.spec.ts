import { describe, expect, it } from 'vitest';
import { PaynowGateway, SimulatedPaynowGateway, paynowHash, paynowStatus, signedPaynowNotification, simulatorKey } from './payment-gateway.js';

const KEY = 'a1b2c3d4-e5f6-7890-abcd-ef0123456789';
const replyWith = (fields: Record<string, string>, key = KEY) => {
  const signed = { ...fields, hash: paynowHash(Object.values(fields), key) };
  return new URLSearchParams(signed).toString();
};
const fakeFetch = (body: string, status = 200) =>
  (async (_url: string | URL | Request, init?: RequestInit) => {
    fakeFetch.last = { url: String(_url), body: String(init?.body ?? '') };
    return new Response(body, { status });
  }) as unknown as typeof fetch;
fakeFetch.last = { url: '', body: '' };

const request = { reference: '0192aaaa-0000-7000-8000-000000000001', amount: '55.00', description: 'Loan LN-2026-000001', returnUrl: 'https://pay.example/p/x', resultUrl: 'https://api.example/v1/webhooks/paynow/x/y' };

describe('paynow hash', () => {
  it('is SHA-512 of the values then the key, uppercase hex', () => {
    expect(paynowHash(['1201', 'ref', '10.00'], 'k')).toMatch(/^[0-9A-F]{128}$/);
    expect(paynowHash(['1201', 'ref', '10.00'], 'k')).not.toBe(paynowHash(['1201', 'ref', '10.01'], 'k'));
  });

  it('maps statuses conservatively: only paid, awaiting delivery and delivered count as money', () => {
    expect(['Paid', 'Awaiting Delivery', 'Delivered'].map(paynowStatus)).toEqual(['paid', 'paid', 'paid']);
    expect(['Created', 'Sent'].map(paynowStatus)).toEqual(['pending', 'pending']);
    expect(paynowStatus('Cancelled')).toBe('cancelled');
    expect(['Failed', 'Disputed', 'Refunded', 'Something new'].map(paynowStatus)).toEqual(['failed', 'failed', 'failed', 'failed']);
  });
});

describe('PaynowGateway', () => {
  it('signs a mobile checkout and accepts a correctly hashed reply', async () => {
    const reply = replyWith({ status: 'Ok', instructions: 'Dial *151#', paynowreference: '123', pollurl: 'https://www.paynow.co.zw/Interface/CheckPayment/?guid=abc' });
    const gw = new PaynowGateway('1201', KEY, fakeFetch(reply));
    const out = await gw.start({ ...request, method: 'ecocash', phone: '0771111111', authEmail: 'pay@lender.co.zw' });
    expect(out).toMatchObject({ ok: true, pollUrl: 'https://www.paynow.co.zw/Interface/CheckPayment/?guid=abc', instructions: 'Dial *151#' });
    expect(fakeFetch.last.url).toBe('https://www.paynow.co.zw/interface/remotetransaction');
    const sent = new URLSearchParams(fakeFetch.last.body);
    expect(sent.get('method')).toBe('ecocash');
    const values = [...sent.entries()].filter(([k]) => k !== 'hash').map(([, v]) => v);
    expect(sent.get('hash')).toBe(paynowHash(values, KEY));
  });

  it('treats a tampered reply as uncertain and a refusal as a clean failure', async () => {
    const tampered = replyWith({ status: 'Ok', browserurl: 'https://www.paynow.co.zw/x', pollurl: 'https://www.paynow.co.zw/p' }, 'wrong-key');
    expect(await new PaynowGateway('1201', KEY, fakeFetch(tampered)).start({ ...request, method: 'web' })).toMatchObject({ ok: false, uncertain: true });
    const refused = new URLSearchParams({ status: 'Error', error: 'Invalid amount' }).toString();
    expect(await new PaynowGateway('1201', KEY, fakeFetch(refused)).start({ ...request, method: 'web' })).toEqual({ ok: false, error: 'Invalid amount', uncertain: false });
    const timeout = (async () => { throw new Error('timeout'); }) as unknown as typeof fetch;
    expect(await new PaynowGateway('1201', KEY, timeout).start({ ...request, method: 'web' })).toMatchObject({ ok: false, uncertain: true });
  });

  it('polls only Paynow URLs and verifies the answer', async () => {
    const status = replyWith({ reference: request.reference, paynowreference: '987', amount: '55.00', status: 'Paid', pollurl: 'https://www.paynow.co.zw/p' });
    const gw = new PaynowGateway('1201', KEY, fakeFetch(status));
    expect(await gw.poll('https://www.paynow.co.zw/Interface/CheckPayment/?guid=abc')).toMatchObject({ reference: request.reference, providerRef: '987', amount: '55.00', status: 'paid' });
    await expect(gw.poll('http://169.254.169.254/latest/meta-data')).rejects.toThrow(/Not a Paynow poll URL/);
    await expect(new PaynowGateway('1201', 'other', fakeFetch(status)).poll('https://www.paynow.co.zw/x')).rejects.toThrow(/integrity/);
  });

  it('verifies result-URL notifications', () => {
    const gw = new PaynowGateway('1201', KEY);
    const n = signedPaynowNotification(KEY, { reference: 'r1', paynowreference: '55', amount: '10.00', status: 'Paid', pollurl: 'https://www.paynow.co.zw/p' });
    expect(gw.verify(n)).toMatchObject({ reference: 'r1', status: 'paid', amount: '10.00' });
    expect(gw.verify({ ...n, amount: '1000.00' })).toBeNull();
    expect(gw.verify({ ...n, hash: '' })).toBeNull();
  });
});

describe('SimulatedPaynowGateway', () => {
  const id = '0192bbbb-0000-7000-8000-000000000002';
  const at = (now: number) => new SimulatedPaynowGateway(id, () => now);

  it('follows Paynow test numbers', async () => {
    const statusFor = async (phone: string, later = 0) => {
      const start = await at(1_000).start({ ...request, method: 'ecocash', phone });
      if (!start.ok) throw new Error('start failed');
      return (await at(1_000 + later).poll(start.pollUrl)).status;
    };
    expect(await statusFor('0771111111')).toBe('paid');
    expect(await statusFor('0772222222')).toBe('pending');
    expect(await statusFor('0772222222', SimulatedPaynowGateway.DELAY_MS)).toBe('paid');
    expect(await statusFor('0773333333')).toBe('cancelled');
    expect(await statusFor('0774444444')).toBe('failed');
  });

  it('gives a stable provider reference and checks notifications with the channel key', async () => {
    const start = await at(1).start({ ...request, method: 'web' });
    if (!start.ok) throw new Error('start failed');
    const a = await at(2).poll(start.pollUrl);
    const b = await at(3).poll(start.pollUrl);
    expect(a.providerRef).toBe(b.providerRef);
    const n = signedPaynowNotification(simulatorKey(id), { reference: request.reference, paynowreference: 'x', amount: '55.00', status: 'Paid', pollurl: start.pollUrl });
    expect(at(4).verify(n)).not.toBeNull();
    expect(new SimulatedPaynowGateway('another-channel').verify(n)).toBeNull();
  });
});
