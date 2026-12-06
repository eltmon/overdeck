/**
 * PAN-6010 WI-6: `GET /api/costs/display-currency` refreshes the rate cache
 * only while the configured currency is not USD, and serves whatever
 * `loadDisplayCurrency()` resolves.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { DisplayCurrencyResponse } from '@overdeck/contracts';

const { readDisplayConfigMock, ensureFreshRatesMock, loadDisplayCurrencyMock } = vi.hoisted(() => ({
  readDisplayConfigMock: vi.fn(),
  ensureFreshRatesMock: vi.fn(async () => null),
  loadDisplayCurrencyMock: vi.fn(),
}));

vi.mock('../../../lib/currency/display-config.js', () => ({
  readDisplayConfig: readDisplayConfigMock,
}));
vi.mock('../../../lib/currency/exchange-rates.js', () => ({
  ensureFreshRates: ensureFreshRatesMock,
}));
vi.mock('../../../lib/currency/display.js', () => ({
  loadDisplayCurrency: loadDisplayCurrencyMock,
}));

import { requiredScopeFor } from '../route-scopes.js';
import { displayCurrencyRouteLayer } from '../routes/display-currency.js';

const USD_RESPONSE: DisplayCurrencyResponse = {
  currency: 'USD', usdRate: 1, requestedCurrency: 'USD', fallbackReason: null, rateDate: null,
  configuredLocale: null, localeInvalid: false, fetchedAt: null,
};

const EUR_RESPONSE: DisplayCurrencyResponse = {
  currency: 'EUR', usdRate: 0.92362, requestedCurrency: 'EUR', fallbackReason: null, rateDate: '2026-12-03',
  configuredLocale: 'de-DE', localeInvalid: false, fetchedAt: '2026-12-03T06:00:00.000Z',
};

async function getDisplayCurrency() {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/costs/display-currency'));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(displayCurrencyRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const payload = (response as { body: { body?: Uint8Array } }).body;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '';
  return { status: (response as { status?: number }).status ?? 200, json: JSON.parse(text) };
}

beforeEach(() => {
  vi.clearAllMocks();
  ensureFreshRatesMock.mockResolvedValue(null);
});

describe('GET /api/costs/display-currency (PAN-6010)', () => {
  it('ac1: never fetches while the configured currency is USD', async () => {
    readDisplayConfigMock.mockReturnValue({ currency: null, locale: null });
    loadDisplayCurrencyMock.mockReturnValue(USD_RESPONSE);

    const res = await getDisplayCurrency();

    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ currency: 'USD', usdRate: 1 });
    expect(ensureFreshRatesMock).toHaveBeenCalledTimes(0);
  });

  it('ac2: refreshes the cache and returns the full resolved body for a non-USD config', async () => {
    readDisplayConfigMock.mockReturnValue({ currency: 'EUR', locale: 'de-DE' });
    loadDisplayCurrencyMock.mockReturnValue(EUR_RESPONSE);

    const res = await getDisplayCurrency();

    expect(ensureFreshRatesMock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      currency: 'EUR',
      usdRate: 0.92362,
      requestedCurrency: 'EUR',
      fallbackReason: null,
      rateDate: '2026-12-03',
      configuredLocale: 'de-DE',
      localeInvalid: false,
      fetchedAt: '2026-12-03T06:00:00.000Z',
    });
  });

  it('ac3: is scoped read:costs', () => {
    expect(requiredScopeFor('GET', '/api/costs/display-currency')).toBe('read:costs');
  });
});
