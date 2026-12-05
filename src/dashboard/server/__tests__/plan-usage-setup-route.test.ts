/**
 * PAN-6055 WI-17: the Settings → Usage setup routes, against a temp
 * OVERDECK_HOME set before the config path is computed. The plan-usage
 * service is mocked; the credential store and config writer are real.
 */
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageSetup } from '@overdeck/contracts';

const { overdeckHome } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-usage-setup-route-'));
  process.env.OVERDECK_HOME = home;
  return { overdeckHome: home };
});

const service = vi.hoisted(() => ({
  markPlanUsageDue: vi.fn(),
  refreshPlanUsage: vi.fn(async () => null),
}));
vi.mock('../services/plan-usage-service.js', () => service);
vi.mock('../services/plan-usage-collectors.js', () => ({
  getPlanUsageSourceStatus: () => ({ status: 'pending', error: null, accounts: 0 }),
}));
const validateOrigin = vi.hoisted(() => vi.fn(() => ({ ok: true }) as { ok: boolean; error?: string }));
const hasInternalToken = vi.hoisted(() => vi.fn(() => false));
vi.mock('../routes/origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/origin-validation.js')>()),
  validateOrigin,
  hasInternalToken,
}));

const { planUsageSetupRouteLayer } = await import('../routes/plan-usage-setup.js');
const { ROUTE_SCOPES } = await import('../route-scopes.js');
const { invalidatePlanUsageConfig } = await import('../../../lib/plan-usage/config.js');

const configPath = join(overdeckHome, 'config.yaml');
const storeDir = join(overdeckHome, 'secrets', 'plan-usage');
const DEEPSEEK_KEY = ['sk', 'route', 'fixture', '5d1e'].join('-');
const HUB_KEY = ['hub', 'route', 'fixture', '9a0b'].join('-');

async function call<T = PlanUsageSetup>(
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T; text: string }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    init.headers = { 'content-type': 'application/json' };
  }
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(planUsageSetupRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as T, text };
}

beforeEach(() => {
  writeFileSync(configPath, '# keep\nunrelated_key: keep-me\n');
  rmSync(storeDir, { recursive: true, force: true });
  invalidatePlanUsageConfig();
});

afterEach(() => {
  vi.clearAllMocks();
  validateOrigin.mockImplementation(() => ({ ok: true }));
  hasInternalToken.mockImplementation(() => false);
});

afterAll(() => {
  rmSync(overdeckHome, { recursive: true, force: true });
});

describe('credentials', () => {
  it('stores a key 0600 outside config.yaml and reports only that it is set', async () => {
    const put = await call('PUT', '/api/plan-usage/credentials/deepseek', { value: DEEPSEEK_KEY });
    expect(put.status).toBe(200);
    const file = join(storeDir, 'deepseek');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toBe(DEEPSEEK_KEY);
    const yaml = readFileSync(configPath, 'utf8');
    expect(yaml).not.toContain(DEEPSEEK_KEY);
    expect(yaml).not.toContain('api_keys');
    // Typing the key is the consent (D-4).
    expect(yaml).toMatch(/access:\s*\n\s*deepseek: allowed/);
    expect(service.markPlanUsageDue).toHaveBeenCalledWith({ provider: 'deepseek' });

    const setup = await call('GET', '/api/plan-usage/setup');
    expect(setup.body.providers.find((p) => p.id === 'deepseek')!.credential).toMatchObject({ id: 'deepseek', set: true });
    expect(setup.text).not.toContain(DEEPSEEK_KEY);
    expect(put.text).not.toContain(DEEPSEEK_KEY);
  });

  it('removes a key and refuses an unknown id or an empty value', async () => {
    await call('PUT', '/api/plan-usage/credentials/cursor', { value: 'token' });
    const removed = await call('DELETE', '/api/plan-usage/credentials/cursor');
    expect(removed.body.providers.find((p) => p.id === 'cursor')!.credential!.set).toBe(false);
    expect(existsSync(join(storeDir, 'cursor'))).toBe(false);
    expect((await call('PUT', '/api/plan-usage/credentials/source-abc', { value: 'x' })).status).toBe(404);
    expect((await call('PUT', '/api/plan-usage/credentials/zai', { value: '  ' })).status).toBe(400);
  });
});

describe('access', () => {
  it('stores usage.access and reads the provider at once', async () => {
    const { status, body } = await call('PUT', '/api/plan-usage/access/copilot', { access: 'allowed' });
    expect(status).toBe(200);
    expect(readFileSync(configPath, 'utf8')).toMatch(/access:\s*\n\s*copilot: allowed/);
    expect(service.markPlanUsageDue).toHaveBeenCalledWith({ provider: 'copilot' });
    expect(service.refreshPlanUsage).toHaveBeenCalledWith({ manual: false });
    expect(body.providers.find((p) => p.id === 'copilot')!.access).toBe('allowed');
  });

  it('refuses an unknown provider and a bad body', async () => {
    expect((await call('PUT', '/api/plan-usage/access/nobody', { access: 'allowed' })).status).toBe(404);
    expect((await call('PUT', '/api/plan-usage/access/kimi', { access: 'maybe' })).status).toBe(400);
    expect((await call('PUT', '/api/plan-usage/access/kimi', `{"access":"denied","pad":"${'x'.repeat(9000)}"}`)).status).toBe(413);
  });
});

describe('sources', () => {
  it('refuses plain http to a public host and a hub without a key', async () => {
    expect((await call('POST', '/api/plan-usage/sources', { kind: 'http', url: 'http://example.com' })).status).toBe(400);
    const hub = await call<{ error: string }>('POST', '/api/plan-usage/sources', { kind: 'hub', url: 'https://hub.example.ts.net:8318' });
    expect(hub).toMatchObject({ status: 400, body: { error: 'Management key is required' } });
    const local = await call<{ error: string }>('POST', '/api/plan-usage/sources', { kind: 'hub', url: 'http://127.0.0.1:8317', secret: HUB_KEY });
    expect(local.body.error).toBe('The local CLIProxy is already read');
  });

  it('adds a hub with its key in the store, then deletes both', async () => {
    const added = await call('POST', '/api/plan-usage/sources', { kind: 'hub', url: 'https://hub.example.ts.net:8318/', label: 'Home hub', secret: HUB_KEY });
    expect(added.status).toBe(200);
    const [source] = added.body.sources;
    expect(source).toMatchObject({ kind: 'hub', url: 'https://hub.example.ts.net:8318', label: 'Home hub', secretSet: true, status: 'pending' });
    expect(source!.id).toMatch(/^[0-9a-f]{8}$/);
    expect(readFileSync(configPath, 'utf8')).not.toContain(HUB_KEY);
    expect(added.text).not.toContain(HUB_KEY);
    expect(service.markPlanUsageDue).toHaveBeenCalledWith({ sourceId: source!.id });

    const removed = await call('DELETE', `/api/plan-usage/sources/${source!.id}`);
    expect(removed.body.sources).toEqual([]);
    expect(existsSync(join(storeDir, `source-${source!.id}`))).toBe(false);
    expect((await call('DELETE', `/api/plan-usage/sources/${source!.id}`)).status).toBe(404);
  });
});

describe('trust and scopes', () => {
  it('refuses a mutation with neither a trusted Origin nor the internal token', async () => {
    validateOrigin.mockImplementation(() => ({ ok: false, error: 'untrusted origin' }));
    expect((await call('PUT', '/api/plan-usage/access/copilot', { access: 'allowed' })).status).toBe(403);
    expect((await call('POST', '/api/plan-usage/sources', { kind: 'http', url: 'https://q.example.com' })).status).toBe(403);
    expect((await call('DELETE', '/api/plan-usage/credentials/zai')).status).toBe(403);
    hasInternalToken.mockImplementation(() => true);
    expect((await call('PUT', '/api/plan-usage/access/copilot', { access: 'allowed' })).status).toBe(200);
  });

  it('leaves the six routes admin-only (no ROUTE_SCOPES row)', () => {
    const rows = ROUTE_SCOPES.filter((row) => /^\/api\/plan-usage\/(setup|credentials|access|sources)/.test(row.path));
    expect(rows).toEqual([]);
  });
});
