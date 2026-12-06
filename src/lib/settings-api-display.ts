/** PAN-6010: the `display` (currency/locale) block of the settings API, kept out of settings-api.ts (a god file). */
import { isValidCurrencyCode, isValidLocale } from '@overdeck/contracts';

import { readDisplayConfig } from './currency/display-config.js';

export interface ApiDisplayConfig {
  currency?: string;
  locale?: string;
}

export function validateDisplaySettings(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('display must be an object');
    return;
  }
  const { currency, locale } = value as ApiDisplayConfig;
  if (currency !== undefined && (typeof currency !== 'string' || !isValidCurrencyCode(currency.toUpperCase()))) {
    errors.push('display.currency must be a valid 3-letter ISO currency code');
  }
  if (locale !== undefined && locale !== '' && (typeof locale !== 'string' || !isValidLocale(locale))) {
    errors.push('display.locale must be a valid locale, or empty for automatic');
  }
}

/** Default `{ currency: 'USD', locale: '' }` when the `display:` block is absent. */
export function displaySettingsFromConfig(): ApiDisplayConfig {
  const config = readDisplayConfig();
  return { currency: config.currency?.toUpperCase() ?? 'USD', locale: config.locale ?? '' };
}
