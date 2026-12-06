/**
 * PAN-6010 WI-8: formatCost/formatPrice/moneyTitle and the display-currency
 * store they read from.
 */
import type { DisplayCurrencyResponse } from '@overdeck/contracts';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { formatCost, formatPrice, moneyTitle, useDisplayCurrencyStore, useMoneyFormat } from '../displayCurrency';

const USD_DISPLAY = { currency: 'USD', usdRate: 1, locale: 'en-US', requestedCurrency: 'USD', fallbackReason: null, rateDate: null } as const;

const EUR_RESPONSE: DisplayCurrencyResponse = {
  currency: 'EUR', usdRate: 0.92362, locale: 'de-DE', requestedCurrency: 'EUR', fallbackReason: null, rateDate: '2026-12-03',
  configuredLocale: 'de-DE', localeInvalid: false, fetchedAt: '2026-12-03T06:00:00.000Z',
};

beforeEach(() => {
  useDisplayCurrencyStore.setState({ display: USD_DISPLAY, response: null });
});

describe('formatCost / formatPrice (ac1)', () => {
  it('formats through the default en-US USD display', () => {
    expect(formatCost(12.4)).toBe('$12.40');
    expect(formatCost(1265287.43, { mode: 'compact' })).toBe('$1.27M');
  });

  it('formats a per-1M price in price mode', () => {
    expect(formatPrice(3)).toBe('$3.00');
  });
});

describe('setResponse (ac2)', () => {
  it('formatCost reads the EUR response once setResponse is called', () => {
    useDisplayCurrencyStore.getState().setResponse(EUR_RESPONSE);
    expect(formatCost(12.4)).toBe('11,45 €');
  });

  it('a component using useMoneyFormat() re-renders with the euro value', () => {
    const { result } = renderHook(() => useMoneyFormat());
    expect(result.current.formatCost(12.4)).toBe('$12.40');

    act(() => {
      useDisplayCurrencyStore.getState().setResponse(EUR_RESPONSE);
    });

    expect(result.current.formatCost(12.4)).toBe('11,45 €');
  });
});

describe('setResponse with a malformed body (regression)', () => {
  it('falls back to USD instead of crashing when currency is missing', () => {
    useDisplayCurrencyStore.getState().setResponse({} as DisplayCurrencyResponse);
    expect(formatCost(12.4)).toBe('$12.40');
    expect(useDisplayCurrencyStore.getState().display.currency).toBe('USD');
  });

  it('falls back to USD when currency is not a real ISO code', () => {
    useDisplayCurrencyStore.getState().setResponse({ ...EUR_RESPONSE, currency: 'not-a-code' });
    expect(formatCost(12.4)).toBe('$12.40');
  });
});

describe('moneyTitle', () => {
  it('shows only the full value for a USD display', () => {
    expect(moneyTitle(1265287.43, USD_DISPLAY)).toBe('$1,265,287');
  });

  it('appends the USD value for a converted display', () => {
    expect(moneyTitle(1265287.43, EUR_RESPONSE)).toBe('1.168.645 € · $1,265,287');
  });
});

describe('useMoneyFormat (ac4)', () => {
  it('rebinds formatCost, formatPrice and moneyTitle to the subscribed display', () => {
    const { result } = renderHook(() => useMoneyFormat());
    expect(result.current.display.currency).toBe('USD');

    act(() => {
      useDisplayCurrencyStore.getState().setResponse(EUR_RESPONSE);
    });

    expect(result.current.display.currency).toBe('EUR');
    expect(result.current.formatPrice(3)).toBe('2,7709 €');
    expect(result.current.moneyTitle(12.4)).toBe('11,45 € · $12.40');
  });
});
