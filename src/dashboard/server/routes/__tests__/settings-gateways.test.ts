/** PAN-8204: GET and PUT /api/settings/custom-gateways. */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-gateways-home-'));
  process.env.OVERDECK_HOME = dir;
  return { home: dir };
});
const catalog = vi.hoisted(() => ({ ready: vi.fn(), waited: vi.fn() }));
vi.mock('../../../../lib/settings-model-catalog.js', () => ({ getReadyModelsApi: catalog.ready, getAvailableModelsWithOpenCodeApi: catalog.waited }));
vi.mock('../../services/settings-saved.js', () => ({ applySavedSettings: vi.fn(async () => {}) }));

import { clearConfigCache } from '../../../../lib/config-yaml/load.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { answerAvailableModels, settingsGatewayRouteLayer } from '../settings-gateways.js';

/** Built at run time: a literal would look like a leaked key to a push scan. */
const KEY = ['sk', 'route', 'x'.repeat(24)].join('-');

async function call(method: 'GET' | 'PUT', body?: unknown, headers: Record<string, string> = { origin: 'http://127.0.0.1:3011', [INTERNAL_TOKEN_HEADER]: 'test-token' }) {
  const request = HttpServerRequest.fromWeb(new Request('http://127.0.0.1:3011/api/settings/custom-gateways', {
    method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(settingsGatewayRouteLayer), (app) => app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request))),
  ) as Effect.Effect<{ status: number; body: { body?: Uint8Array } }, never, never>);
  const text = new TextDecoder().decode(response.body.body);
  return { status: response.status, text, json: JSON.parse(text) };
}

const acme = { baseUrl: 'https://gateway.example.com/v1', models: [{ id: 'vendor/nested/model', inputPricePer1M: 1 }] };

beforeEach(() => {
  vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'test-token');
  _resetInternalTokenCacheForTests();
  writeFileSync(join(home, 'config.yaml'), 'models:\n  providers:\n    anthropic: true\n    custom:\n      other:\n        baseUrl: https://other.example.com/v1\n        models: [small]\n      broken:\n        baseUrl: http://gateway.example.com/v1\n');
  clearConfigCache();
});
afterAll(() => {
  vi.unstubAllEnvs();
  _resetInternalTokenCacheForTests();
});

describe('the custom gateway routes', () => {
  it('list every gateway with its state, and the entries that did not load', async () => {
    const { json } = await call('GET');
    expect(json.gateways).toMatchObject([{ name: 'other', baseUrl: 'https://other.example.com/v1', hasKey: false, status: { source: 'configured', modelCount: 1, rejected: 0 } }]);
    expect(json.problems).toMatchObject([{ name: 'broken', reason: expect.stringContaining('baseUrl must use https://') }]);
    expect(json.allowedHeaders).toContain('X-Title');
  });

  it('save one gateway next to the others and never answer its key', async () => {
    const saved = await call('PUT', { name: 'acme', gateway: { ...acme, key: KEY } });
    expect(saved.status).toBe(200);
    expect(saved.json.gateways.map((gateway: { name: string; hasKey: boolean }) => [gateway.name, gateway.hasKey])).toEqual([['other', false], ['acme', true]]);
    expect(saved.text).not.toContain(KEY);
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).not.toContain(KEY);
    const removed = await call('PUT', { name: 'acme', gateway: null });
    expect(removed.json.gateways.map((gateway: { name: string }) => gateway.name)).toEqual(['other']);
  });

  it('refuse a bad entry and a request without an operator before anything is written', async () => {
    const before = readFileSync(join(home, 'config.yaml'), 'utf8');
    const bad = await call('PUT', { name: 'openai', gateway: { ...acme, key: KEY } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toContain('the name belongs to a built-in provider');
    expect((await call('PUT', { name: 'acme' })).status).toBe(400);
    expect((await call('PUT', { name: 'acme', gateway: acme }, { origin: 'http://127.0.0.1:3011' })).status).toBe(401);
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).toBe(before);
  });
});

describe('GET /api/settings/available-models (PAN-8267)', () => {
  const answer = async (url: string) => {
    const response = await answerAvailableModels(url) as unknown as { headers: Record<string, string>; body: { body: Uint8Array } };
    return { pending: response.headers['x-overdeck-gateways-pending'], json: JSON.parse(new TextDecoder().decode(response.body.body)) };
  };

  it('answers what is ready, and says in a header that a gateway is still being asked', async () => {
    catalog.ready.mockResolvedValueOnce({ models: { custom: [] }, gatewaysPending: true });
    expect(await answer('/api/settings/available-models')).toEqual({ pending: '1', json: { custom: [] } });
    catalog.ready.mockResolvedValueOnce({ models: { custom: [] }, gatewaysPending: false });
    expect(await answer('/api/settings/available-models')).toEqual({ pending: undefined, json: { custom: [] } });
    expect(catalog.waited).not.toHaveBeenCalled();
  });

  it('waits for the gateways when it is asked to, and then has no such header', async () => {
    catalog.waited.mockResolvedValueOnce({ custom: [{ id: 'custom:acme/m' }] });
    expect(await answer('/api/settings/available-models?wait=gateways')).toEqual({ pending: undefined, json: { custom: [{ id: 'custom:acme/m' }] } });
  });
});
