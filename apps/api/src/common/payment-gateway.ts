import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Inbound payment gateways (C2B). Paynow is the first: it fronts EcoCash, OneMoney and cards, so an EcoCash "express"
 * checkout is a Paynow mobile transaction. Our merchant reference is the checkout id; Paynow calls the result URL and we
 * confirm by polling the poll URL we stored when the checkout started (docs/03-ARCHITECTURE.md §6.3).
 */

export interface CheckoutRequest {
  /** Our checkout id: the merchant reference the gateway echoes back. */
  reference: string;
  /** String decimal, e.g. "55.00". */
  amount: string;
  method: 'ecocash' | 'web';
  /** Local format 07XXXXXXXX, for mobile checkouts. */
  phone?: string;
  description: string;
  returnUrl: string;
  resultUrl: string;
  /** Paynow requires the payer's (in test mode: the merchant's) email for mobile checkouts. */
  authEmail?: string;
}

export type CheckoutStart =
  | { ok: true; pollUrl: string; redirectUrl: string | null; instructions: string | null; providerRef: string | null }
  /** `uncertain`: we cannot tell whether the gateway created the transaction (timeout). Never re-send; let it expire. */
  | { ok: false; error: string; uncertain: boolean };

export interface GatewayStatus {
  reference: string;
  providerRef: string | null;
  /** String decimal as reported by the gateway. */
  amount: string;
  status: 'paid' | 'pending' | 'failed' | 'cancelled';
  /** The gateway's own word, e.g. "Awaiting Delivery". */
  rawStatus: string;
}

export interface CollectionGateway {
  readonly name: 'paynow';
  start(req: CheckoutRequest): Promise<CheckoutStart>;
  /** Asks the gateway for the current status. Throws GatewayUnavailable when it cannot be reached. */
  poll(pollUrl: string): Promise<GatewayStatus>;
  /** A result-URL notification: the parsed status if the hash is valid, otherwise null. */
  verify(fields: Record<string, string>): GatewayStatus | null;
}

export class GatewayUnavailable extends Error {}

/** Paynow's integrity hash: the values in order, then the integration key, SHA-512, uppercase hex. */
export function paynowHash(values: readonly string[], key: string): string {
  return createHash('sha512').update(values.join('') + key, 'utf8').digest('hex').toUpperCase();
}

function hashMatches(fields: Record<string, string>, key: string): boolean {
  const given = fields.hash ?? fields.Hash;
  if (!given) return false;
  const values = Object.entries(fields).filter(([k]) => k.toLowerCase() !== 'hash').map(([, v]) => v);
  const expected = Buffer.from(paynowHash(values, key));
  const actual = Buffer.from(given.toUpperCase());
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const lower = (fields: Record<string, string>) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k.toLowerCase(), v]));

export function paynowStatus(raw: string): GatewayStatus['status'] {
  switch (raw.trim().toLowerCase()) {
    case 'paid':
    case 'awaiting delivery':
    case 'delivered':
      return 'paid';
    case 'created':
    case 'sent':
      return 'pending';
    case 'cancelled':
      return 'cancelled';
    default: // failed, disputed, refunded, anything unknown: not money we can count
      return 'failed';
  }
}

function toStatus(fields: Record<string, string>): GatewayStatus {
  const f = lower(fields);
  return { reference: f.reference ?? '', providerRef: f.paynowreference || null, amount: f.amount ?? '0', status: paynowStatus(f.status ?? ''), rawStatus: f.status ?? '' };
}

const PAYNOW = 'https://www.paynow.co.zw';

/** The live Paynow integration (https://developers.paynow.co.zw). One per integration ID, i.e. per currency. */
export class PaynowGateway implements CollectionGateway {
  readonly name = 'paynow' as const;

  constructor(
    private readonly integrationId: string,
    private readonly integrationKey: string,
    private readonly http: typeof fetch = fetch,
  ) {}

  async start(req: CheckoutRequest): Promise<CheckoutStart> {
    const mobile = req.method === 'ecocash';
    const fields: [string, string][] = [
      ['id', this.integrationId], ['reference', req.reference], ['amount', req.amount], ['additionalinfo', req.description],
      ['returnurl', req.returnUrl], ['resulturl', req.resultUrl], ['authemail', req.authEmail ?? ''],
      ...(mobile ? ([['phone', req.phone ?? ''], ['method', 'ecocash']] as [string, string][]) : []),
      ['status', 'Message'],
    ];
    fields.push(['hash', paynowHash(fields.map(([, v]) => v), this.integrationKey)]);
    let reply: Record<string, string>;
    try {
      reply = await this.post(`${PAYNOW}/interface/${mobile ? 'remotetransaction' : 'initiatetransaction'}`, new URLSearchParams(fields));
    } catch {
      return { ok: false, error: 'Paynow did not answer in time', uncertain: true };
    }
    const f = lower(reply);
    if (f.status?.toLowerCase() !== 'ok') return { ok: false, error: (f.error ?? 'Paynow refused the transaction').slice(0, 300), uncertain: false };
    if (!hashMatches(reply, this.integrationKey)) return { ok: false, error: 'Paynow reply failed the integrity check', uncertain: true };
    if (!f.pollurl?.startsWith(`${PAYNOW}/`)) return { ok: false, error: 'Paynow reply had no poll URL', uncertain: true };
    return { ok: true, pollUrl: f.pollurl, redirectUrl: f.browserurl ?? null, instructions: f.instructions ?? null, providerRef: f.paynowreference ?? null };
  }

  async poll(pollUrl: string): Promise<GatewayStatus> {
    // Only ever a URL we stored from Paynow's own reply; never one taken from a notification.
    if (!pollUrl.startsWith(`${PAYNOW}/`)) throw new GatewayUnavailable('Not a Paynow poll URL');
    let reply: Record<string, string>;
    try {
      reply = await this.post(pollUrl, new URLSearchParams());
    } catch {
      throw new GatewayUnavailable('Paynow did not answer in time');
    }
    if (!hashMatches(reply, this.integrationKey)) throw new GatewayUnavailable('Paynow status failed the integrity check');
    return toStatus(reply);
  }

  verify(fields: Record<string, string>): GatewayStatus | null {
    return hashMatches(fields, this.integrationKey) ? toStatus(fields) : null;
  }

  private async post(url: string, body: URLSearchParams): Promise<Record<string, string>> {
    const res = await this.http(url, {
      method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new GatewayUnavailable(`Paynow answered ${res.status}`);
    return Object.fromEntries(new URLSearchParams(await res.text()));
  }
}

/** The simulator's integration key for a channel: tests and the dev tooling sign notifications with it. */
export const simulatorKey = (channelId: string) => createHash('sha256').update(`lendgrid-paynow-simulator:${channelId}`).digest('hex');

/**
 * Sandbox Paynow for development and demos, refused in production. Stateless and deterministic, using Paynow's own
 * test numbers: …1111 pays at once, …2222 pays after a few seconds, …3333 is cancelled by the payer, …4444 fails
 * (insufficient balance); any other number, and every web checkout, pays at once. Notifications are hashed with
 * `simulatorKey(channelId)`, so the result URL can be exercised exactly as in production.
 */
export class SimulatedPaynowGateway implements CollectionGateway {
  readonly name = 'paynow' as const;
  static readonly DELAY_MS = 3_000;
  private readonly key: string;

  constructor(channelId: string, private readonly now: () => number = Date.now) {
    this.key = simulatorKey(channelId);
  }

  async start(req: CheckoutRequest): Promise<CheckoutStart> {
    const q = new URLSearchParams({ a: req.amount, m: req.method, p: (req.phone ?? '').slice(-4), t: String(this.now()) });
    const pollUrl = `sim://paynow/${req.reference}?${q}`;
    return req.method === 'web'
      ? { ok: true, pollUrl, redirectUrl: `${req.returnUrl}${req.returnUrl.includes('?') ? '&' : '?'}simulated=paid`, instructions: null, providerRef: null }
      : { ok: true, pollUrl, redirectUrl: null, instructions: 'Simulator: approve the payment on your phone (no real prompt is sent).', providerRef: null };
  }

  async poll(pollUrl: string): Promise<GatewayStatus> {
    const url = new URL(pollUrl);
    if (url.protocol !== 'sim:') throw new GatewayUnavailable('Not a simulator poll URL');
    const reference = url.pathname.replace(/^\/+/, '');
    const q = url.searchParams;
    const raw = (() => {
      if (q.get('m') === 'web') return 'Paid';
      switch (q.get('p')) {
        case '2222':
          return this.now() - Number(q.get('t')) >= SimulatedPaynowGateway.DELAY_MS ? 'Paid' : 'Sent';
        case '3333':
          return 'Cancelled';
        case '4444':
          return 'Failed';
        default:
          return 'Paid';
      }
    })();
    return { reference, providerRef: `SIMPN${createHash('sha256').update(reference).digest('hex').slice(0, 10).toUpperCase()}`, amount: q.get('a') ?? '0', status: paynowStatus(raw), rawStatus: raw };
  }

  verify(fields: Record<string, string>): GatewayStatus | null {
    return hashMatches(fields, this.key) ? toStatus(fields) : null;
  }
}

/** A notification as Paynow would post it, hashed with `key` (tests and dev tooling). */
export function signedPaynowNotification(key: string, f: { reference: string; paynowreference: string; amount: string; status: string; pollurl: string }): Record<string, string> {
  const fields = { reference: f.reference, paynowreference: f.paynowreference, amount: f.amount, status: f.status, pollurl: f.pollurl };
  return { ...fields, hash: paynowHash(Object.values(fields), key) };
}
