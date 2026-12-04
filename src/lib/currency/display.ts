/**
 * The resolved display currency for the CLI and the dashboard server
 * (PAN-6010 WI-5). Sync: combines the configured `display:` block with
 * whatever exchange-rate snapshot is already cached. Never fetches — only
 * the dashboard route's handler calls `ensureFreshRates()`.
 */
import { type DisplayCurrencyResponse, type FormatMoneyOptions, formatMoney, isValidLocale, resolveDisplayCurrency } from '@overdeck/contracts';

import { readDisplayConfig } from './display-config.js';
import { readCachedRatesSync } from './exchange-rates.js';

export function loadDisplayCurrency(now: Date = new Date()): DisplayCurrencyResponse {
  const config = readDisplayConfig();
  const snapshot = readCachedRatesSync();
  const resolved = resolveDisplayCurrency(config, snapshot, now);
  const localeInvalid = config.locale !== null && !isValidLocale(config.locale);
  const configuredLocale = config.locale !== null && !localeInvalid ? config.locale : null;
  return {
    ...resolved,
    configuredLocale,
    localeInvalid,
    fetchedAt: snapshot?.fetchedAt ?? null,
  };
}

export function formatDisplayCost(usd: number | null | undefined, options?: FormatMoneyOptions): string {
  return formatMoney(usd, loadDisplayCurrency(), options);
}
