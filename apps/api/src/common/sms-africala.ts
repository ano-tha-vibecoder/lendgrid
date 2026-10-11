import { errorCode, NOT_SENT, safe, SmsSendError, type SmsDeliveryStatus, type SmsSender } from './sms.js';

/** Africala's API, which is SMSALA's (africala.net/api1.pdf). */
export const AFRICALA_DEFAULT_BASE_URL = 'https://api2.smsala.com';
const TIMEOUT_MS = 15_000;
/** messageType 2: transactional (codes, receipts, reminders); messageEncoding 1: the network default (GSM 7-bit). */
const MESSAGE_TYPE = '2';
const ENCODING = '1';
/** DlrStatus names, and the numeric codes the document lists for them (0 None … 8 Rejected). */
const STATUSES: Record<string, SmsDeliveryStatus> = {
  none: 'submitted', enroute: 'submitted', accepted: 'submitted', delivered: 'delivered',
  expired: 'failed', deleted: 'failed', undeliverable: 'failed', rejected: 'failed', unknown: 'unknown',
};
const CODES = ['none', 'enroute', 'delivered', 'expired', 'deleted', 'undeliverable', 'accepted', 'unknown', 'rejected'];
/** Refusals that mean "top up and try again", not "this message is wrong". */
const OUT_OF_CREDIT = /insufficient|balance|credit/i;

export interface AfricalaConfig {
  apiToken: string;
  /** Sender id approved on the Africala account; the API requires one. */
  senderId: string;
  baseUrl?: string | undefined;
}

type Row = Record<string, unknown>;

/**
 * Sends through Africala: `POST /SendSmsV2` and `POST /Dlr/GetDetails`, with the token in the JSON body (never in a
 * URL, where proxies log it). Same rules as eSMS: a send that may have reached the provider is `unknown` and is
 * never retried. Africala documents no balance endpoint, so `balance()` returns null.
 * Nothing it throws or returns contains the token, the number or the message text.
 */
export class AfricalaSmsSender implements SmsSender {
  readonly name = 'africala';
  private readonly baseUrl: string;

  constructor(private readonly config: AfricalaConfig, private readonly fetchImpl: typeof fetch = fetch) {
    if (!config.apiToken) throw new Error('AFRICALA_API_TOKEN is required for SMS_PROVIDER=africala');
    if (!config.senderId) throw new Error('AFRICALA_SENDER_ID is required for SMS_PROVIDER=africala');
    this.baseUrl = (config.baseUrl ?? AFRICALA_DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  async send(toE164: string, text: string): Promise<{ providerRef: string | null }> {
    const body = [{
      apiToken: this.config.apiToken, messageType: MESSAGE_TYPE, messageEncoding: ENCODING,
      destinationAddress: toE164.replace(/^\+/, ''), sourceAddress: this.config.senderId, messageText: text,
    }];
    let res: Response;
    try {
      res = await this.post('/SendSmsV2', body);
    } catch (err) {
      const code = errorCode(err);
      if (NOT_SENT.has(code)) throw new SmsSendError('retryable', code, `Could not reach Africala (${code})`);
      throw new SmsSendError('unknown', code || 'network', `No answer from Africala (${code || 'network error'})`);
    }
    if (res.status === 429) throw new SmsSendError('retryable', 'rate_limited', 'Africala is rate limiting');
    if (res.status >= 500) throw new SmsSendError('unknown', `http_${res.status}`, `Africala error (HTTP ${res.status})`);
    if (res.status === 401 || res.status === 403) throw new SmsSendError('rejected', `http_${res.status}`, 'Africala refused the API token');
    const json = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) throw refusal(json, `http_${res.status}`);
    const row = (Array.isArray(json) ? json[0] : json) as Row | null | undefined;
    if (!row || typeof row !== 'object') {
      // Accepted at HTTP level but no readable answer: it may have gone out.
      throw new SmsSendError('unknown', 'unreadable', 'Africala gave an unreadable answer');
    }
    const op = field(row, 'OperationCode');
    const status = field(row, 'Status');
    const id = field(row, 'MessageId');
    if (Number(op) === 0 && /^success$/i.test(String(status)) && (typeof id === 'number' || typeof id === 'string')) return { providerRef: String(id) };
    throw refusal(row, `op_${String(op ?? field(row, 'ErrorCode') ?? 'unknown')}`);
  }

  async status(providerRef: string): Promise<SmsDeliveryStatus | null> {
    const id = Number(providerRef);
    const res = await this.post('/Dlr/GetDetails', { apiToken: this.config.apiToken, messageId: Number.isSafeInteger(id) ? id : providerRef });
    if (!res.ok) return null; // try again on the next round
    const json = (await res.json().catch(() => null)) as Row | null;
    const rows = json && field(json, 'IsSuccess') === true ? field(json, 'ReturnData') : null;
    const row = Array.isArray(rows) ? (rows[0] as Row | undefined) : undefined;
    if (!row) return null;
    const dlr = field(row, 'DlrStatus');
    if (dlr === null || dlr === undefined || dlr === '') return 'submitted'; // no report from the network yet
    const name = typeof dlr === 'number' ? (CODES[dlr] ?? '') : String(dlr).toLowerCase().replace(/\s+/g, '');
    return STATUSES[name] ?? 'unknown';
  }

  async balance(): Promise<null> {
    return null;
  }

  private post(path: string, body: unknown): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'lendgrid-api' },
    });
  }
}

/** SMSALA answers in PascalCase and its callbacks in camelCase: read either. */
function field(row: Row, name: string): unknown {
  return name in row ? row[name] : row[name[0]!.toLowerCase() + name.slice(1)];
}

/** The provider said no. Out of credit is worth retrying after a top-up; anything else is final. */
function refusal(json: unknown, code: string): SmsSendError {
  const row = (json && typeof json === 'object' ? json : {}) as Row;
  const said = [field(row, 'Remarks'), field(row, 'ErrorDescription'), field(row, 'Status')].find((v) => typeof v === 'string' && v) as string | undefined;
  if (said && OUT_OF_CREDIT.test(said)) return new SmsSendError('retryable', code, 'The Africala account is out of credit');
  return new SmsSendError('rejected', code, `Africala refused the message (${safe(said ?? 'no reason given')})`);
}
