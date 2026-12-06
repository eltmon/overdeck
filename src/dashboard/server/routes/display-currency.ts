/**
 * `GET /api/costs/display-currency` (PAN-6010 FR-8, D-13, `read:costs`): the
 * resolved display currency for the dashboard and phone. Refreshes the
 * exchange-rate cache first, but only while the configured currency is not
 * USD (NFR-1: no outbound request while display.currency is USD).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { readDisplayConfig } from '../../../lib/currency/display-config.js';
import { ensureFreshRates } from '../../../lib/currency/exchange-rates.js';
import { loadDisplayCurrency } from '../../../lib/currency/display.js';
import { jsonResponse } from '../http-helpers.js';
import { httpHandler } from './http-handler.js';

const getDisplayCurrencyRoute = HttpRouter.add(
  'GET',
  '/api/costs/display-currency',
  httpHandler(Effect.gen(function* () {
    const { currency } = readDisplayConfig();
    if ((currency ?? 'USD').toUpperCase() !== 'USD') {
      yield* Effect.promise(() => ensureFreshRates());
    }
    return jsonResponse(loadDisplayCurrency());
  })),
);

export const displayCurrencyRouteLayer = Layer.mergeAll(getDisplayCurrencyRoute);
