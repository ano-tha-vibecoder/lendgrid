/**
 * Supported currencies. Codes are ISO 4217: Zimbabwe Gold (ZiG) is `ZWG`.
 * Add a currency here before it can be used anywhere in the platform.
 */
export const CURRENCIES = {
  USD: { code: 'USD', minorUnits: 2, name: 'US Dollar' },
  ZWG: { code: 'ZWG', minorUnits: 2, name: 'Zimbabwe Gold (ZiG)' },
} as const;

export type Currency = keyof typeof CURRENCIES;

export function isCurrency(code: string): code is Currency {
  return Object.prototype.hasOwnProperty.call(CURRENCIES, code);
}

export function assertCurrency(code: string): Currency {
  if (!isCurrency(code)) throw new UnsupportedCurrencyError(code);
  return code;
}

export function minorUnits(currency: Currency): number {
  return CURRENCIES[currency].minorUnits;
}

export class UnsupportedCurrencyError extends Error {
  readonly code = 'UNSUPPORTED_CURRENCY';
  constructor(currency: string) {
    super(`Unsupported currency: ${currency}`);
    this.name = 'UnsupportedCurrencyError';
  }
}
