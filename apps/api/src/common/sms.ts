import { Logger } from '@nestjs/common';
import { AppError } from './app-error.js';

export const SMS_SENDER = Symbol('SMS_SENDER');

export interface SmsSender {
  send(toE164: string, text: string): Promise<void>;
}

/**
 * Development sender: logs the message and keeps the last 50 in memory (tests read them).
 * No real provider is integrated yet; production refuses to send rather than pretend.
 */
export class ConsoleSmsSender implements SmsSender {
  readonly sent: { to: string; text: string }[] = [];
  private readonly logger = new Logger('Sms');

  async send(to: string, text: string): Promise<void> {
    this.sent.push({ to, text });
    if (this.sent.length > 50) this.sent.shift();
    this.logger.log(`[dev sms] to ${to}: ${text}`);
  }
}

export class UnavailableSmsSender implements SmsSender {
  async send(): Promise<void> {
    throw new AppError(503, 'SMS_UNAVAILABLE', 'SMS is not configured', 'Phone verification is unavailable until an SMS provider is set up.');
  }
}
