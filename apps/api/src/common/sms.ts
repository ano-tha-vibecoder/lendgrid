import { Logger } from '@nestjs/common';
import { AppError } from './app-error.js';

export const SMS_SENDER = Symbol('SMS_SENDER');

/** Where a message stands at the provider. `unknown`: the provider no longer reports it, or has no such status. */
export type SmsDeliveryStatus = 'queued' | 'submitted' | 'delivered' | 'failed' | 'unknown';

export interface SmsSender {
  /** `console`, `none` or `esms`: shown to admins and stored with each message. */
  readonly name: string;
  /** Throws SmsSendError when the provider did not take the message (or may have; see `kind`). */
  send(toE164: string, text: string): Promise<{ providerRef: string | null }>;
  /** The provider's delivery status for a message it accepted; null when this sender cannot tell. */
  status(providerRef: string): Promise<SmsDeliveryStatus | null>;
  /** Prepaid balance as shown by the provider (display only, never money in our books); null when not applicable. */
  balance(): Promise<{ amount: string; currency: string } | null>;
}

/**
 * Why a send failed, and whether trying again is safe:
 * - `retryable`: the provider certainly did not take it (could not connect, rate limited, out of credit, outage
 *   before acceptance); the dispatcher tries again later.
 * - `rejected`: the provider refused this message (bad number, sender id not approved, bad key); trying again won't help.
 * - `unknown`: the request may have reached the provider (timeout, connection reset, 5xx). Never retried, so a
 *   borrower is not texted twice (CLAUDE.md rule 6: unknown states are not blind-retried).
 * The message never contains the phone number, the text or the API key.
 */
export class SmsSendError extends AppError {
  constructor(readonly kind: 'retryable' | 'rejected' | 'unknown', readonly providerCode: string, message: string) {
    super(502, 'SMS_SEND_FAILED', 'The text message could not be sent', kind === 'unknown'
      ? `${message}. It may still arrive: wait a few minutes before sending again.`
      : kind === 'retryable' ? `${message}. Try again in a few minutes.` : message);
    this.name = 'SmsSendError';
  }
}

/** Connection errors where the request never reached the provider: safe to send again. */
export const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED']);

/** The network error code of a failed fetch (`timeout` for an abort), or '' when there is none. */
export function errorCode(err: unknown): string {
  const e = err as { name?: string; code?: string; cause?: { code?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'timeout';
  return e?.cause?.code ?? e?.code ?? '';
}

/** Provider messages may echo the number or text back: keep only a short, digit-free summary. */
export function safe(message: string): string {
  return message.replace(/\+?\d[\d\s-]{5,}/g, '[number]').slice(0, 120);
}

/** Development sender: logs the message and keeps the last 50 in memory (tests read them). Never in production. */
export class ConsoleSmsSender implements SmsSender {
  readonly name = 'console';
  readonly sent: { to: string; text: string }[] = [];
  private readonly logger = new Logger('Sms');
  private seq = 0;

  async send(to: string, text: string): Promise<{ providerRef: string | null }> {
    this.sent.push({ to, text });
    if (this.sent.length > 50) this.sent.shift();
    this.logger.log(`[dev sms] to ${to}: ${text}`);
    return { providerRef: `console-${++this.seq}` };
  }

  async status(): Promise<SmsDeliveryStatus> {
    return 'delivered';
  }

  async balance(): Promise<null> {
    return null;
  }
}

/** `SMS_PROVIDER=none`: refuses to send rather than pretend (production without a provider). */
export class UnavailableSmsSender implements SmsSender {
  readonly name = 'none';

  async send(): Promise<never> {
    throw new AppError(503, 'SMS_UNAVAILABLE', 'SMS is not configured', 'Phone verification is unavailable until an SMS provider is set up.');
  }

  async status(): Promise<null> {
    return null;
  }

  async balance(): Promise<null> {
    return null;
  }
}
