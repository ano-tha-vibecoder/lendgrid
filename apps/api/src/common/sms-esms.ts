import { SmsSendError, type SmsDeliveryStatus, type SmsSender } from './sms.js';

/** eSMS Africa's production API (from their official SDKs, github.com/eSMS-Africa). */
export const ESMS_DEFAULT_BASE_URL = 'https://sms.esmsafrica.io/api';
const TIMEOUT_MS = 15_000;
/** Connection errors where the request never reached the provider: safe to send again. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED']);
const STATUSES: Record<string, SmsDeliveryStatus> = {
  queued: 'queued', scheduled: 'queued', pending: 'queued', submitted: 'submitted', sent: 'submitted', accepted: 'submitted',
  delivered: 'delivered', failed: 'failed', rejected: 'failed', undelivered: 'failed', expired: 'failed',
};

export interface EsmsConfig {
  apiKey: string;
  /** Approved sender id (what the borrower sees). Unset: the route's default. */
  senderId?: string | undefined;
  baseUrl?: string | undefined;
}

/**
 * Sends through eSMS Africa: `POST /messages/send` with a Bearer key, `GET /messages/{id}` for delivery, `GET /balance`.
 * No automatic retries: a send that may have reached the provider is reported as `unknown` and left alone, so a
 * borrower is never texted twice; the notification dispatcher retries only what certainly was not taken.
 * Nothing it throws or returns contains the key, the number or the message text.
 */
export class EsmsSmsSender implements SmsSender {
  readonly name = 'esms';
  private readonly baseUrl: string;

  constructor(private readonly config: EsmsConfig, private readonly fetchImpl: typeof fetch = fetch) {
    if (!config.apiKey) throw new Error('ESMS_API_KEY is required for SMS_PROVIDER=esms');
    this.baseUrl = (config.baseUrl ?? ESMS_DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  async send(toE164: string, text: string): Promise<{ providerRef: string | null }> {
    const body = { to: toE164, text, ...(this.config.senderId ? { sender_id: this.config.senderId } : {}) };
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/messages/send`, { method: 'POST', headers: this.headers(true), body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      const code = errorCode(err);
      if (NOT_SENT.has(code)) throw new SmsSendError('retryable', code, `Could not reach eSMS Africa (${code})`);
      throw new SmsSendError('unknown', code || 'network', `No answer from eSMS Africa (${code || 'network error'})`);
    }
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok) {
      const id = typeof json?.id === 'string' || typeof json?.id === 'number' ? String(json.id) : null;
      return { providerRef: id };
    }
    const { code, message } = problem(json, res.status);
    if (res.status === 429) throw new SmsSendError('retryable', code || 'rate_limited', 'eSMS Africa is rate limiting');
    if (code === 'insufficient_balance') throw new SmsSendError('retryable', code, 'The eSMS Africa account is out of credit');
    if (res.status >= 500) throw new SmsSendError('unknown', code || `http_${res.status}`, `eSMS Africa error (HTTP ${res.status})`);
    if (res.status === 401 || res.status === 403) throw new SmsSendError('rejected', code || `http_${res.status}`, 'eSMS Africa refused the API key');
    throw new SmsSendError('rejected', code || `http_${res.status}`, `eSMS Africa refused the message (${safe(message)})`);
  }

  async status(providerRef: string): Promise<SmsDeliveryStatus | null> {
    const res = await this.fetchImpl(`${this.baseUrl}/messages/${encodeURIComponent(providerRef)}`, { headers: this.headers(false), signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 404) return 'unknown';
    if (!res.ok) return null; // try again on the next round
    const json = (await res.json().catch(() => null)) as { status?: unknown } | null;
    return typeof json?.status === 'string' ? (STATUSES[json.status.toLowerCase()] ?? 'unknown') : null;
  }

  async balance(): Promise<{ amount: string; currency: string } | null> {
    const res = await this.fetchImpl(`${this.baseUrl}/balance`, { headers: this.headers(false), signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new SmsSendError(res.status === 401 || res.status === 403 ? 'rejected' : 'retryable', `http_${res.status}`, `eSMS Africa balance check failed (HTTP ${res.status})`);
    const json = (await res.json().catch(() => null)) as { balance?: unknown; currency?: unknown } | null;
    if (typeof json?.balance !== 'number' && typeof json?.balance !== 'string') return null;
    // Display only: the provider reports a float; it never enters the ledger.
    return { amount: Number(json.balance).toFixed(2), currency: typeof json.currency === 'string' ? json.currency : '' };
  }

  private headers(withBody: boolean): Record<string, string> {
    return { Authorization: `Bearer ${this.config.apiKey}`, Accept: 'application/json', 'User-Agent': 'lendgrid-api', ...(withBody ? { 'Content-Type': 'application/json' } : {}) };
  }
}

function errorCode(err: unknown): string {
  const e = err as { name?: string; code?: string; cause?: { code?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'timeout';
  return e?.cause?.code ?? e?.code ?? '';
}

/** eSMS errors look like {"detail": {"code": "...", "message": "..."}} or {"detail": "..."}. */
function problem(json: Record<string, unknown> | null, status: number): { code: string; message: string } {
  const detail = json?.detail ?? json;
  if (detail && typeof detail === 'object') {
    const d = detail as { code?: unknown; message?: unknown };
    return { code: typeof d.code === 'string' ? d.code : '', message: typeof d.message === 'string' ? d.message : `HTTP ${status}` };
  }
  return { code: '', message: typeof detail === 'string' ? detail : `HTTP ${status}` };
}

/** Provider messages may echo the number or text back: keep only a short, digit-free summary. */
function safe(message: string): string {
  return message.replace(/\+?\d[\d\s-]{5,}/g, '[number]').slice(0, 120);
}
