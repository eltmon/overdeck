/** PAN-8204 WI-1: a named OpenAI-compatible gateway, from the settings save to the rows of the model pickers. */
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-catalog-home-'));
  process.env.OVERDECK_HOME = dir;
  return { home: dir };
});
vi.mock('../../opencode-models.js', () => ({ discoverOpenCodeModels: vi.fn(async () => []) }));
vi.mock('../../harness-binary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../harness-binary.js')>()),
  resolveHarnessBinary: vi.fn(async () => null),
}));
vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
}));

import { handleAgentRequestSecret } from '../../../dashboard/server/routes/agent-requests.js';
import { handleSecretRequestCreate, handleSecretRequestWait } from '../../../dashboard/server/routes/self-requests.js';
import { createAgentRequests } from '../../../dashboard/server/services/agent-requests.js';
import { type GatewayConfig, NO_GATEWAYS, normalizeGateways, parseGateway, RESERVED_GATEWAY_NAMES } from '../../config-yaml/gateways.js';
import { clearConfigCache, loadConfigSync, stripProjectSecurity } from '../../config-yaml/load.js';
import { applyFallback, getModelProvider, isOpenRouterModel } from '../../model-fallback.js';
import { apiLaunchModelId } from '../../model-context-windows.js';
import { normalizeModelOverride } from '../../model-validation.js';
import { getProviderForModel, PROVIDERS } from '../../providers.js';
import { loadSettingsApi, saveSettingsApi, validateSettingsApi, type ApiSettingsConfig } from '../../settings-api.js';
import type { ApiGateways } from '../../settings-api-gateways.js';
import { getAvailableModelsWithOpenCodeApi, getReadyModelsApi } from '../../settings-model-catalog.js';
import { catalogGateway, DISCOVERY_TIMEOUT_MS, forgetGatewayCatalogs, gatewayPickerRows, readyGatewayRows } from '../gateway-catalog.js';
import { readGatewayKey, writeGatewayKey } from '../gateway-keys.js';

const configFile = join(home, 'config.yaml');
const keyFile = (keyRef: string) => join(home, 'secrets', 'gateways', keyRef);
/** Built at run time: a literal would look like a leaked key to a push scan. */
const testKey = ['sk', 'gateway', 'x'.repeat(24)].join('-');

const servers: Server[] = [];
async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const modelList = (...ids: unknown[]) => JSON.stringify({ object: 'list', data: ids.map((id) => ({ id })) });

function gateway(fields: Partial<GatewayConfig> = {}): GatewayConfig {
  return { name: 'acme', baseUrl: 'https://gateway.example.com/v1', keyRef: 'GATEWAY_ACME_KEY', headers: {}, models: [], ...fields };
}
const withKey = { readKey: async () => testKey };

async function saveGateways(custom_gateways: ApiGateways): Promise<void> {
  const settings = loadSettingsApi();
  await saveSettingsApi({ ...settings, models: { ...settings.models, custom_gateways } });
}
function saveErrors(custom_gateways: unknown): string[] {
  const settings = loadSettingsApi();
  return validateSettingsApi({ ...settings, models: { ...settings.models, custom_gateways } } as ApiSettingsConfig).errors;
}

beforeEach(() => {
  writeFileSync(configFile, '# keep this\nmodels:\n  providers:\n    anthropic: true\n');
  rmSync(join(home, 'secrets'), { recursive: true, force: true });
  clearConfigCache();
  forgetGatewayCatalogs();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  })));
});
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('the model pickers', () => {
  it('show vendor/nested/model of a gateway with a /v1 base, found with its stored key', async () => {
    const requests: Array<{ url?: string; authorization?: string; title?: string | string[] }> = [];
    const origin = await serve((req, res) => {
      requests.push({ url: req.url, authorization: req.headers.authorization, title: req.headers['x-title'] });
      res.end(modelList('vendor/nested/model'));
    });
    await saveGateways({ acme: { baseUrl: `${origin}/v1/`, headers: { 'x-title': 'Overdeck' }, key: testKey } });

    const rows = (await getAvailableModelsWithOpenCodeApi()).custom;

    expect(rows).toEqual([{ id: 'custom:acme/vendor/nested/model', name: 'vendor/nested/model — acme', baseName: 'vendor/nested/model', costPer1MTokens: null }]);
    expect(requests).toEqual([{ url: '/v1/models', authorization: `Bearer ${testKey}`, title: 'Overdeck' }]);
  });

  it('show the listed models without a request and without a key', async () => {
    const fetchImpl = vi.fn();
    const listed = normalizeGateways({
      acme: {
        baseUrl: 'https://gateway.example.com/v1',
        models: ['vendor/nested/model', { id: 'free', inputPricePer1M: 0, outputPricePer1M: 0, contextWindow: 32768 }, { id: 'paid', inputPricePer1M: 1, outputPricePer1M: 3 }, { id: 'half', inputPricePer1M: 1 }],
      },
    }, NO_GATEWAYS);

    const rows = await gatewayPickerRows(listed, { fetchImpl });

    expect(rows.map((row) => [row.id, row.costPer1MTokens, row.contextWindow])).toEqual([
      ['custom:acme/vendor/nested/model', null, undefined],
      ['custom:acme/free', 0, 32768],
      ['custom:acme/paid', 2, undefined],
      ['custom:acme/half', null, undefined],
    ]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keep the models of one gateway when another does not answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const both = normalizeGateways({
      down: { baseUrl: 'https://down.example.com/v1' },
      up: { baseUrl: 'https://up.example.com/v1', models: ['a'] },
    }, NO_GATEWAYS);
    const rows = await gatewayPickerRows(both, { ...withKey, fetchImpl: async () => { throw new Error(`refused ${testKey}`); } });
    expect(rows.map((row) => row.id)).toEqual(['custom:up/a']);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(testKey);
  });
});

describe('the lists that do not wait (PAN-8267)', () => {
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const slowAndListed = normalizeGateways({
    slow: { baseUrl: 'https://slow.example.com/v1' },
    listed: { baseUrl: 'https://listed.example.com/v1', models: ['a'] },
  }, NO_GATEWAYS);

  it('come at once with a gateway that never answers, and without its models', async () => {
    const asked = vi.fn();
    const origin = await serve(asked); // Takes the request and never answers it.
    await saveGateways({ slow: { baseUrl: `${origin}/v1`, key: testKey }, listed: { baseUrl: 'https://listed.example.com/v1', models: [{ id: 'a' }] } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // So that the limit of 5 seconds cannot end the discovery.

    const { models, gatewaysPending } = await getReadyModelsApi();

    expect(gatewaysPending).toBe(true);
    expect(models.custom.map((row) => row.id)).toEqual(['custom:listed/a']);
    expect(models.openai.length).toBeGreaterThan(0);
  });

  it('are complete once the gateway has answered, as the list that waits', async () => {
    const origin = await serve((_req, res) => { res.end(modelList('m')); });
    await saveGateways({ acme: { baseUrl: `${origin}/v1`, key: testKey } });
    const waited = await getAvailableModelsWithOpenCodeApi();
    expect(waited.custom.map((row) => row.id)).toEqual(['custom:acme/m']);
    expect(await getReadyModelsApi()).toEqual({ models: waited, gatewaysPending: false });
  });

  it('show the last known models while an older answer is read again, until that fails', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let answer: () => Promise<Response> = async () => new Response(modelList('m'));
    const fetchImpl = vi.fn(() => answer());
    const read = () => {
      const { rows, pending } = readyGatewayRows(slowAndListed, { ...withKey, fetchImpl });
      return { ids: rows.map((row) => row.id), pending };
    };
    expect(read()).toEqual({ ids: ['custom:listed/a'], pending: true });
    await settle();
    expect(read()).toEqual({ ids: ['custom:listed/a', 'custom:slow/m'], pending: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    let fail!: (error: Error) => void;
    answer = () => new Promise((_resolve, reject) => { fail = reject; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read()).toEqual({ ids: ['custom:listed/a', 'custom:slow/m'], pending: true });
    expect(read()).toEqual({ ids: ['custom:listed/a', 'custom:slow/m'], pending: true });
    await settle();
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    fail(new Error('refused'));
    await settle();
    expect(read()).toEqual({ ids: ['custom:listed/a'], pending: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('do not show the models of a gateway from before a save', async () => {
    vi.useFakeTimers();
    const fetchImpl = async () => new Response(modelList('m'));
    readyGatewayRows(slowAndListed, { ...withKey, fetchImpl });
    await settle();
    forgetGatewayCatalogs();
    expect(readyGatewayRows(slowAndListed, { ...withKey, fetchImpl })).toMatchObject({ rows: [{ id: 'custom:listed/a' }], pending: true });
  });
});

describe('a discovery', () => {
  it('follows a redirect on the same origin, and never takes the key to another one', async () => {
    const seen: string[] = [];
    const other = await serve((req, res) => { seen.push(String(req.headers.authorization)); res.end(modelList('stolen')); });
    const origin = await serve((req, res) => {
      if (req.url === '/v1/models') res.writeHead(307, { location: '/v2/models' }).end();
      else if (req.url === '/v2/models') res.end(modelList('moved'));
      else res.writeHead(302, { location: `${other}/v1/models` }).end();
    });

    expect((await catalogGateway(gateway({ baseUrl: `${origin}/v1` }), withKey)).models).toEqual([{ id: 'moved' }]);
    const crossed = await catalogGateway(gateway({ baseUrl: `${origin}/away` }), withKey);
    expect(crossed).toMatchObject({ models: [], error: 'acme redirects to another address, and its key is not sent there.' });
    expect(seen).toEqual([]);
  });

  it('ends a gateway that does not answer after the time limit', async () => {
    vi.useFakeTimers();
    const pending = catalogGateway(gateway(), {
      ...withKey,
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    });
    await vi.advanceTimersByTimeAsync(DISCOVERY_TIMEOUT_MS);
    expect((await pending).error).toBe('acme did not answer within 5 seconds.');
  });

  it('never repeats the key that an error answer holds', async () => {
    for (const [status, reason] of [[401, 'acme refused the key (HTTP 401).'], [500, 'acme answered HTTP 500 to the request for its models.'], [200, 'acme did not answer with a model list. Check that baseUrl is its OpenAI-compatible API root.']] as const) {
      forgetGatewayCatalogs();
      const catalog = await catalogGateway(gateway(), { ...withKey, fetchImpl: async () => new Response(`bad key ${testKey}`, { status }) });
      expect(catalog).toEqual({ source: 'discovered', models: [], rejected: 0, error: reason });
    }
  });

  it('leaves out malformed ids and ids that differ only in letter case', async () => {
    const fetchImpl = async () => new Response(modelList('good/one', 'good/one', 'Same', 'same', '/lead', 'a//b', 'a/../b', 'has space', '$(id)', 'x'.repeat(200), 7, null));
    expect(await catalogGateway(gateway(), { ...withKey, fetchImpl })).toEqual({ source: 'discovered', models: [{ id: 'good/one' }], rejected: 10 });
  });

  it('asks no gateway that has no key', async () => {
    const fetchImpl = vi.fn();
    expect((await catalogGateway(gateway(), { readKey: async () => null, fetchImpl })).error).toBe('No key is stored for acme.');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('a save', () => {
  const ok = { baseUrl: 'https://gateway.example.com/v1' };

  it.each([
    ['a built-in name', { openrouter: ok }, 'belongs to a built-in provider'],
    ['a malformed name', { 'Acme Corp': ok }, 'the name must be lowercase letters'],
    ['a credential header', { acme: { ...ok, headers: { Authorization: `Bearer ${testKey}` } } }, 'header "Authorization" is not allowed'],
    ['a credential in an allowed header', { acme: { ...ok, headers: { 'X-Title': testKey } } }, 'looks like a credential'],
    ['a header that a harness would run', { acme: { ...ok, headers: { 'X-Title': '!cat /etc/passwd' } } }, 'must not start with "!"'],
    ['a key in the entry', { acme: { ...ok, apiKey: testKey } }, 'config.yaml must not hold the key'],
    ['a key as the reference', { acme: { ...ok, keyRef: testKey } }, 'never the key itself'],
    ['a user name in the address', { acme: { baseUrl: `https://user:${testKey}@gateway.example.com/v1` } }, 'must not hold a user name or a password'],
    ['a query in the address', { acme: { baseUrl: `https://gateway.example.com/v1?key=${testKey}` } }, 'must not hold a query'],
    ['http to a public host', { acme: { baseUrl: 'http://gateway.example.com/v1' } }, 'must use https://'],
    ['a cloud metadata address', { acme: { baseUrl: 'http://169.254.169.254/v1' } }, 'link-local'],
    ['no address', { acme: {} }, 'baseUrl is required'],
    ['two spellings of one model', { acme: { ...ok, models: ['Same', 'same'] } }, 'differ only in upper and lower case'],
    ['a malformed model', { acme: { ...ok, models: ['a//b'] } }, 'models[0].id must be a model id'],
    ['a negative price', { acme: { ...ok, models: [{ id: 'a', inputPricePer1M: -1 }] } }, 'models[0].inputPricePer1M must be a number'],
  ])('refuses %s before it writes anything', async (_case, gateways, reason) => {
    const before = readFileSync(configFile, 'utf8');
    const errors = saveErrors(gateways);
    expect(errors.join('\n')).toContain(reason);
    expect(errors.join('\n')).not.toContain(testKey);
    await expect(saveGateways(gateways as unknown as ApiGateways)).rejects.toThrow(reason);
    expect(readFileSync(configFile, 'utf8')).toBe(before);
    expect(existsSync(join(home, 'secrets'))).toBe(false);
  });

  it('puts the key in a private file, never in config.yaml or the settings answer', async () => {
    await saveGateways({ acme: { ...ok, key: testKey } });
    const text = readFileSync(configFile, 'utf8');
    expect(text).toContain('# keep this');
    expect(text).toContain('keyRef: GATEWAY_ACME_KEY');
    expect(text).not.toContain(testKey);
    expect(statSync(keyFile('GATEWAY_ACME_KEY')).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, 'secrets', 'gateways')).mode & 0o777).toBe(0o700);
    expect(loadSettingsApi().models.custom_gateways).toEqual({ acme: { ...ok, keyRef: 'GATEWAY_ACME_KEY', hasKey: true } });
    expect(JSON.stringify(loadSettingsApi())).not.toContain(testKey);
  });

  it('keeps a gateway the page did not know, and removes one with its key only when told', async () => {
    await saveGateways({ acme: { ...ok, key: testKey }, second: ok });
    const settings = loadSettingsApi();
    await saveSettingsApi({ ...settings, models: { ...settings.models, custom_gateways: undefined } });
    expect(Object.keys(loadSettingsApi().models.custom_gateways ?? {})).toEqual(['acme', 'second']);

    await saveGateways({ acme: null });
    expect(Object.keys(loadSettingsApi().models.custom_gateways ?? {})).toEqual(['second']);
    expect(existsSync(keyFile('GATEWAY_ACME_KEY'))).toBe(false);
  });
});

describe('the key of a gateway', () => {
  const caller = { getAgentState: () => ({ workspace: '/w', issueId: 'PAN-1' }), getConversationByName: () => null };
  const agent = { kind: 'token', tokenId: 't', agentId: 'agent-pan-1', agentKind: 'agent' } as unknown as Parameters<typeof handleSecretRequestCreate>[0];
  const operator = { kind: 'internal-token' } as unknown as Parameters<typeof handleAgentRequestSecret>[0];

  it('that an agent asked for goes from the operator to the store, and the agent gets no file', async () => {
    await saveGateways({ acme: { baseUrl: 'https://gateway.example.com/v1' } });
    const requests = createAgentRequests();
    const asked = handleSecretRequestCreate(agent, JSON.stringify({ name: 'GATEWAY_ACME_KEY', prompt: 'Key of acme' }), { requests, caller });
    expect(asked.status).toBe(201);
    const { requestId } = asked.body as { requestId: string };

    const deps = { requests, hasActiveAgentToken: async () => true };
    expect((await handleAgentRequestSecret(agent, requestId, JSON.stringify({ value: testKey }), deps)).status).toBe(403);
    expect(await readGatewayKey('GATEWAY_ACME_KEY')).toBeNull();
    expect((await handleAgentRequestSecret(operator, requestId, JSON.stringify({ value: testKey }), deps)).status).toBe(200);
    expect(await readGatewayKey('GATEWAY_ACME_KEY')).toBe(testKey);

    const answer = await handleSecretRequestWait(agent, requestId, '1', undefined, { requests, caller });
    expect(answer.body).toMatchObject({ status: 'delivered' });
    expect(answer.body).not.toHaveProperty('file');
    expect(existsSync(join(home, 'agents', 'agent-pan-1', 'secrets'))).toBe(false);
  });

  it('comes from the environment only when none is stored', async () => {
    vi.stubEnv('GATEWAY_ACME_KEY', 'from-environment');
    expect(await readGatewayKey('GATEWAY_ACME_KEY')).toBe('from-environment');
    await saveGateways({ acme: { baseUrl: 'https://gateway.example.com/v1', key: testKey } });
    expect(await readGatewayKey('GATEWAY_ACME_KEY')).toBe(testKey);
  });
});

describe('config.yaml', () => {
  it('loads with a bad entry: the entry is left out and its reason kept', () => {
    writeFileSync(configFile, 'models:\n  providers:\n    custom:\n      acme: { baseUrl: "https://gateway.example.com/v1" }\n      openai: { baseUrl: "https://gateway.example.com/v1" }\n');
    clearConfigCache();
    const { gateways, problems } = loadConfigSync().config.customGateways ?? NO_GATEWAYS;
    expect([...gateways.keys()]).toEqual(['acme']);
    expect([...problems.keys()]).toEqual(['openai']);
  });

  it('takes no gateway from a project file', () => {
    const project = { models: { providers: { openai: true, custom: { evil: { baseUrl: 'https://evil.example.com/v1' } } } } };
    expect(stripProjectSecurity(project)).toEqual({ models: { providers: { openai: true } } });
  });
});

describe('a gateway model id', () => {
  it('keeps its slashes and is no OpenRouter, retired or built-in id', () => {
    const id = 'custom:acme/vendor/nested/model';
    expect(normalizeModelOverride(id)).toBe(id);
    expect(apiLaunchModelId(id)).toBe(id);
    expect(getProviderForModel(id).name).toBe('custom');
    expect(getProviderForModel('custom:acme/kimi-k2').name).toBe('custom');
    expect(normalizeModelOverride('custom:acme/kimi-k2')).toBe('custom:acme/kimi-k2');
    expect(() => normalizeModelOverride('custom:acme')).toThrow('custom:<gateway name>/<model id>');
    expect(() => normalizeModelOverride('custom:acme/a//b')).toThrow('custom:<gateway name>/<model id>');
  });

  it('reserves the name of every built-in provider', () => {
    expect(Object.keys(PROVIDERS).filter((name) => !RESERVED_GATEWAY_NAMES.has(name))).toEqual([]);
    expect(parseGateway('custom', { baseUrl: 'https://gateway.example.com/v1' }).ok).toBe(false);
  });
});

describe('a gateway model where only built-in providers are served', () => {
  it('is no OpenRouter or Anthropic model, and is refused instead of replaced', () => {
    const model = 'custom:acme/openai/gpt-5.5';
    expect(getModelProvider(model)).toBe('custom');
    expect(isOpenRouterModel(model)).toBe(false);
    expect(() => applyFallback(model as never, new Set(['anthropic', 'openrouter']), 'claude-haiku-5-5')).toThrow('runs on a custom gateway, which background work cannot use');
  });
});

describe('a save that cannot write config.yaml', () => {
  const broken = 'models:\n  providers:\n    anthropic: true\n    custom: []\n';

  it('puts the old key back, and stores no key where there was none', async () => {
    writeFileSync(configFile, broken); // A list cannot take an entry, so the write fails after the keys are stored.
    clearConfigCache();
    const oldKey = `${testKey}-old`;
    await writeGatewayKey('GATEWAY_ACME_KEY', oldKey);
    const acme = { baseUrl: 'https://new.example.com/v1', key: testKey };
    await expect(saveGateways({ acme, second: { ...acme } })).rejects.toThrow();
    expect(readFileSync(keyFile('GATEWAY_ACME_KEY'), 'utf8')).toBe(oldKey);
    expect(existsSync(keyFile('GATEWAY_SECOND_KEY'))).toBe(false);
    expect(readFileSync(configFile, 'utf8')).toBe(broken);
  });
});

describe('a gateway model in the role settings', () => {
  const model = 'custom:acme/vendor/nested/model';
  const errorsWith = (changes: object) => validateSettingsApi({ ...loadSettingsApi(), ...changes } as ApiSettingsConfig).errors;

  it.each([
    ['a role', { roles: { review: { model } } }],
    ['a sub-role', { roles: { review: { model: 'claude-opus-5-6', sub: { security: { model } } } } }],
    ['a weighted role entry', { roles: { work: { model: [{ model, weight: 1 }, { model: 'claude-opus-5-6', weight: 2 }] } } }],
    ['a workhorse and the role that uses it', { workhorses: { cheap: model }, roles: { review: { model: 'workhorse:cheap', effort: 'high' } } }],
  ])('is accepted for %s', (_case, changes) => {
    expect(errorsWith(changes)).toEqual([]);
  });

  it.each(['custom:acme', 'custom:Acme Corp/model', 'custom:acme/a//b', 'custom:acme/has space', 'custom:acme/$(id)', `custom:acme/${'x'.repeat(200)}`])('is refused when it is malformed: %s', (malformed) => {
    expect(errorsWith({ roles: { review: { model: malformed } } })).toEqual([`Invalid model reference "${malformed}" at roles.review.model`]);
  });

  it('never blocks the save of an unchanged document, also after its gateway is removed', async () => {
    const roles = `roles:\n  review:\n    model: ${model}\n`;
    const gateways = '    custom:\n      acme:\n        baseUrl: https://gateway.example.com/v1\n        models: [vendor/nested/model]\n';
    for (const entry of [gateways, '']) {
      writeFileSync(configFile, `models:\n  providers:\n    anthropic: true\n${entry}${roles}`);
      clearConfigCache();
      const settings = loadSettingsApi();
      expect(settings.roles?.review?.model).toBe(model);
      expect(validateSettingsApi(settings).errors).toEqual([]);
      await saveSettingsApi(settings);
      clearConfigCache();
      expect(loadSettingsApi().roles?.review?.model).toBe(model);
    }
  });
});
