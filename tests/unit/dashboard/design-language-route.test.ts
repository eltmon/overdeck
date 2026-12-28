/** PAN-7134: PUT /api/settings/design-language accepts every registered theme and nothing else. */
import { DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGE_RULE } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../src/lib/internal-token.js';

const saveDesignLanguage = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../../src/lib/settings-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/settings-api.js')>()),
  saveDesignLanguage,
}));

const { settingsRouteLayer } = await import('../../../src/dashboard/server/routes/settings.js');
const { OpenRouterService } = await import('../../../src/dashboard/server/services/openrouter-service.js');

async function put(theme: unknown) {
  const request = HttpServerRequest.fromWeb(new Request('http://127.0.0.1:3011/api/settings/design-language', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3011', [INTERNAL_TOKEN_HEADER]: 'test-token' },
    body: JSON.stringify({ theme }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(settingsRouteLayer), (app) => app.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      Effect.provide(Layer.succeed(OpenRouterService, {} as typeof OpenRouterService.Service)),
    )),
  ) as Effect.Effect<{ status: number; body: { body?: Uint8Array } }, never, never>);
  return { status: response.status, json: JSON.parse(new TextDecoder().decode(response.body.body)) as { error?: string } };
}

describe('PUT /api/settings/design-language', () => {
  beforeEach(() => {
    vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'test-token');
    _resetInternalTokenCacheForTests();
    saveDesignLanguage.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    _resetInternalTokenCacheForTests();
  });

  it.each(DESIGN_LANGUAGE_IDS)('saves %s', async (theme) => {
    expect((await put(theme)).status).toBe(200);
    expect(saveDesignLanguage).toHaveBeenCalledWith(theme);
  });

  it.each(['xbrief', 'toString', undefined])('refuses %s with the allowed values', async (theme) => {
    const { status, json } = await put(theme);
    expect(status).toBe(400);
    expect(json.error).toBe(`theme ${DESIGN_LANGUAGE_RULE}`);
    expect(saveDesignLanguage).not.toHaveBeenCalled();
  });
});
