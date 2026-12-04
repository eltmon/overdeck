/**
 * The frontend's display-currency store (PAN-6010 WI-8, D-11).
 *
 * `DisplayCurrencyBootstrap` fetches `/api/costs/display-currency` and calls
 * `setResponse`; everything else reads the resolved `DisplayCurrency` from
 * here. Render-path code must not call `getState()` — a row that formats a
 * cost takes `display` as an argument (from `useMoneyFormat()`, passed down
 * from its component), so it re-renders when the currency changes.
 * `getState()` is for event callbacks outside render only.
 */
import {
  type DisplayCurrency,
  type DisplayCurrencyResponse,
  type FormatMoneyOptions,
  formatMoney,
  formatUsd,
  isValidCurrencyCode,
  USD_DISPLAY,
} from '@overdeck/contracts';
import { create } from 'zustand';

interface DisplayCurrencyState {
  display: DisplayCurrency;
  response: DisplayCurrencyResponse | null;
  setResponse: (response: DisplayCurrencyResponse) => void;
}

export const useDisplayCurrencyStore = create<DisplayCurrencyState>((set) => ({
  display: { ...USD_DISPLAY, locale: navigator.language },
  response: null,
  // A response whose currency isn't a real ISO code (a malformed or empty
  // body from an unexpected proxy/stub) must not become `display`: every
  // formatter trusts that field unconditionally, and Intl.NumberFormat
  // throws rather than falling back when it's missing or invalid.
  setResponse: (response) => set({
    display: isValidCurrencyCode(response.currency) ? response : USD_DISPLAY,
    response,
  }),
}));

export function formatCost(usd: number | null | undefined, options?: FormatMoneyOptions, display?: DisplayCurrency): string {
  return formatMoney(usd, display ?? useDisplayCurrencyStore.getState().display, options);
}

export function formatPrice(usdPerM: number | null | undefined, options?: FormatMoneyOptions, display?: DisplayCurrency): string {
  return formatMoney(usdPerM, display ?? useDisplayCurrencyStore.getState().display, { ...options, mode: 'price' });
}

/** The full value in the display currency, plus the USD value when that differs from it. */
export function moneyTitle(usd: number | null | undefined, display?: DisplayCurrency): string {
  const resolved = display ?? useDisplayCurrencyStore.getState().display;
  const full = formatMoney(usd, resolved);
  if (resolved.currency === 'USD') return full;
  return `${full} · ${formatUsd(usd)}`;
}

/** Subscribes to the current display and binds the formatters to it, so callers re-render on change. */
export function useMoneyFormat(): {
  display: DisplayCurrency;
  formatCost: (usd: number | null | undefined, options?: FormatMoneyOptions) => string;
  formatPrice: (usdPerM: number | null | undefined, options?: FormatMoneyOptions) => string;
  moneyTitle: (usd: number | null | undefined) => string;
} {
  const display = useDisplayCurrencyStore((state) => state.display);
  return {
    display,
    formatCost: (usd, options) => formatCost(usd, options, display),
    formatPrice: (usdPerM, options) => formatPrice(usdPerM, options, display),
    moneyTitle: (usd) => moneyTitle(usd, display),
  };
}
