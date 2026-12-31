/**
 * PAN-8204: the custom OpenAI-compatible gateways of Settings → Providers.
 *
 *   GET /api/settings/custom-gateways[?check=1]  every gateway, what its catalog answers, and the
 *                                                entries of config.yaml that did not load
 *   PUT /api/settings/custom-gateways            { name, gateway } saves one; `gateway: null` removes it
 *
 * Both wait for the gateways, so the list of the model pickers is ready after a save.
 *
 * One gateway per save, so a page that was loaded earlier cannot undo another change. No answer holds a key.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { loadConfigSync } from '../../../lib/config-yaml.js';
import { GATEWAY_HEADERS, NO_GATEWAYS } from '../../../lib/config-yaml/gateways.js';
import { catalogGateway, forgetGatewayCatalogs } from '../../../lib/fleet/gateway-catalog.js';
import { saveCustomGateway } from '../../../lib/settings-api.js';
import { gatewaySettingsFromConfig, validateGatewaySettings, type ApiGateway } from '../../../lib/settings-api-gateways.js';
import { getAvailableModelsWithOpenCodeApi, getReadyModelsApi } from '../../../lib/settings-model-catalog.js';
import { jsonResponse } from '../http-helpers.js';
import { applySavedSettings } from '../services/settings-saved.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export interface GatewayStatus {
  source: 'configured' | 'discovered';
  modelCount: number;
  /** Ids that the gateway lists and Overdeck leaves out as malformed or ambiguous. */
  rejected: number;
  error?: string;
}

async function gatewayList() {
  const config = loadConfigSync().config.customGateways ?? NO_GATEWAYS;
  const settings = gatewaySettingsFromConfig(config);
  const gateways = await Promise.all([...config.gateways.values()].map(async (gateway) => {
    const catalog = await catalogGateway(gateway);
    const status: GatewayStatus = {
      source: catalog.source,
      modelCount: catalog.models.length,
      rejected: catalog.rejected,
      ...(catalog.error ? { error: catalog.error } : {}),
    };
    return { name: gateway.name, ...settings[gateway.name], status };
  }));
  return { gateways, problems: [...config.problems].map(([name, reason]) => ({ name, reason })), allowedHeaders: GATEWAY_HEADERS };
}

/** Says that a gateway is still being asked. A header, because every key of the body is a provider. */
const GATEWAYS_PENDING_HEADER = 'x-overdeck-gateways-pending';

/**
 * The answer of GET /api/settings/available-models (PAN-8267): what is known now. With `?wait=gateways`
 * it comes after every gateway has answered or its time is over.
 */
export async function answerAvailableModels(url: string) {
  if (new URL(url, 'http://localhost').searchParams.get('wait') === 'gateways') return jsonResponse(await getAvailableModelsWithOpenCodeApi());
  const { models, gatewaysPending } = await getReadyModelsApi();
  return jsonResponse(models, gatewaysPending ? { headers: { [GATEWAYS_PENDING_HEADER]: '1' } } : undefined);
}

const getCustomGatewaysRoute = HttpRouter.add(
  'GET',
  '/api/settings/custom-gateways',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (new URL(request.url, 'http://localhost').searchParams.get('check') === '1') forgetGatewayCatalogs();
    return jsonResponse(yield* Effect.promise(gatewayList));
  })),
);

const putCustomGatewayRoute = HttpRouter.add(
  'PUT',
  '/api/settings/custom-gateways',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rejected = rejectUnsafeDashboardMutationRequest(request);
    if (rejected) return rejected;
    const text = yield* request.text;
    return yield* Effect.promise(async () => {
      let body: { name?: unknown; gateway?: unknown } | null;
      try {
        body = JSON.parse(text) as typeof body;
      } catch {
        body = null;
      }
      if (typeof body?.name !== 'string' || body.gateway === undefined) {
        return jsonResponse({ error: 'name and gateway are required' }, { status: 400 });
      }
      const errors: string[] = [];
      validateGatewaySettings({ [body.name]: body.gateway }, errors);
      if (errors.length > 0) return jsonResponse({ error: errors.join('; ') }, { status: 400 });
      await saveCustomGateway(body.name, body.gateway as ApiGateway | null);
      await applySavedSettings();
      return jsonResponse(await gatewayList());
    });
  })),
);

export const settingsGatewayRouteLayer = Layer.mergeAll(getCustomGatewaysRoute, putCustomGatewayRoute);
