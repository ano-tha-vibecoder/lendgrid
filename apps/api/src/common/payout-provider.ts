import { createHash } from 'node:crypto';

export const PAYOUT_PROVIDER = Symbol('PAYOUT_PROVIDER');

export interface PayoutRequest {
  /** Our disbursement id: the provider's idempotency reference, so a resend can never pay twice. */
  reference: string;
  amountMinor: bigint;
  currency: 'USD' | 'ZWG';
  /** E.164 wallet number. */
  msisdn: string;
}

/**
 * Outcome of a payout or a lookup. `unknown` means we cannot tell whether money moved (timeout, 5xx): it must be
 * resolved with `lookup`, never by sending again (CLAUDE.md rule 6).
 */
export type PayoutResult =
  | { status: 'confirmed'; providerRef: string }
  | { status: 'pending'; providerRef: string | null }
  | { status: 'failed'; error: string }
  | { status: 'unknown'; error: string };

/** Mobile-wallet payouts (B2C). Real EcoCash B2C needs a merchant agreement; see docs/runbooks/payouts.md. */
export interface PayoutProvider {
  readonly name: string;
  /**
   * `instant`: approval sends the payout through `send` at once. `batch`: approved wallet payouts wait for a payout
   * batch (an EcoPay upload file) and are resolved by importing the provider's results; `send`/`lookup` are not used.
   */
  readonly mode: 'instant' | 'batch';
  send(req: PayoutRequest): Promise<PayoutResult>;
  lookup(reference: string): Promise<PayoutResult>;
}

/**
 * Sandbox simulator, for development and demos until EcoCash B2C credentials exist. Deterministic by the wallet
 * number's last digits: …0001 fails (insufficient float), …0002 times out on send (unknown) and is found
 * confirmed on lookup, …0003 stays pending until looked up; anything else confirms at once. Refused in production.
 */
export class SimulatedPayoutProvider implements PayoutProvider {
  readonly name = 'simulator';
  readonly mode = 'instant' as const;
  private readonly seen = new Map<string, PayoutResult>();

  async send(req: PayoutRequest): Promise<PayoutResult> {
    const prior = this.seen.get(req.reference);
    if (prior) return prior;
    const ref = `SIM${createHash('sha256').update(req.reference).digest('hex').slice(0, 10).toUpperCase()}`;
    const tail = req.msisdn.slice(-4);
    const settled: PayoutResult =
      tail === '0001' ? { status: 'failed', error: 'Insufficient float on the disbursement account' } : { status: 'confirmed', providerRef: ref };
    this.seen.set(req.reference, settled);
    if (tail === '0002') return { status: 'unknown', error: 'Timed out waiting for the provider' };
    if (tail === '0003') return { status: 'pending', providerRef: ref };
    return settled;
  }

  async lookup(reference: string): Promise<PayoutResult> {
    return this.seen.get(reference) ?? { status: 'failed', error: 'No such transaction at the provider' };
  }
}

/** No wallet payouts configured: cash and bank disbursements still work. */
export class UnavailablePayoutProvider implements PayoutProvider {
  readonly name = 'none';
  readonly mode = 'instant' as const;
  async send(): Promise<PayoutResult> {
    throw new PayoutUnavailable();
  }
  async lookup(): Promise<PayoutResult> {
    throw new PayoutUnavailable();
  }
}

/**
 * EcoCash wallet payouts through EcoPay bulk payments (EcoCash publishes no B2C API): approved payouts are grouped into
 * a batch, the batch file is uploaded in the EcoPay portal, and EcoPay's results file is imported back. Nothing is sent
 * from here; see PayoutBatchesService and docs/runbooks/payouts.md.
 */
export class EcoPayBatchProvider implements PayoutProvider {
  readonly name = 'ecopay_batch';
  readonly mode = 'batch' as const;
  async send(): Promise<PayoutResult> {
    throw new PayoutUnavailable();
  }
  async lookup(): Promise<PayoutResult> {
    throw new PayoutUnavailable();
  }
}

export class PayoutUnavailable extends Error {}
