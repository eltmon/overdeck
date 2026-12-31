/**
 * PAN-5695: GET /api/settings never returns a stored provider API key or tracker token, and a
 * whole-document GET-then-PUT keeps the stored secrets. Driven through the real settings routes,
 * with config.yaml held in memory.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mergeConfigs } from '../../../src/lib/config-yaml.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../src/lib/internal-token.js';

const disk = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs');
  const { tmpdir } = require('node:os') as typeof import('node:os');
  const { join } = require('node:path') as typeof import('node:path');
  // PAN-5738: a real file mirrors the in-memory config.yaml, for the raw $VAR reference reader.
  return { yaml: {} as Record<string, unknown>, rawPath: join(mkdtempSync(join(tmpdir(), 'pan-5738-')), 'config.yaml') };
});
const loadConfigSyncMock = vi.hoisted(() => vi.fn());
const writeFileMock = vi.hoisted(() => vi.fn(async (_path: string, text: string) => {
  disk.yaml = (parse(text) ?? {}) as Record<string, unknown>;
  (require('node:fs') as typeof import('node:fs')).writeFileSync(disk.rawPath, text);
}));

vi.mock('../../../src/lib/config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: loadConfigSyncMock,
    getGlobalConfigPath: vi.fn(() => '/test/config.yaml'),
    clearConfigCache: vi.fn(),
    rawSecretReferences: () => actual.rawSecretReferences(disk.rawPath),
    fileHeldSecrets: (resolved: Parameters<typeof actual.fileHeldSecrets>[0]) => actual.fileHeldSecrets(resolved, disk.rawPath),
    withoutEnvironmentOnlySecrets: <T extends { api_keys?: object; tracker_keys?: object }>(settings: T, resolved: Parameters<typeof actual.withoutEnvironmentOnlySecrets>[1]) =>
      actual.withoutEnvironmentOnlySecrets(settings, resolved, disk.rawPath),
  };
});
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn(async () => {
      const error = new Error('missing config') as Error & { code: string };
      error.code = 'ENOENT';
      throw error;
    }),
    writeFile: writeFileMock,
    // PAN-6367: the save chmods config.yaml to 0600; the file here is in memory.
    chmod: vi.fn(async () => undefined),
  };
});
vi.mock('../../../src/dashboard/server/services/settings-saved.js', () => ({ applySavedSettings: vi.fn(async () => undefined) }));
const conflictsMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/lib/claude-settings-overlay.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/claude-settings-overlay.js')>();
  return { ...actual, detectProviderEnvConflicts: conflictsMock };
});

const { settingsRouteLayer } = await import('../../../src/dashboard/server/routes/settings.js');
const { OpenRouterService } = await import('../../../src/dashboard/server/services/openrouter-service.js');

const OPENAI = 'sk-proj-CANARY-openai-0123456789abcdef';
const GITHUB = 'ghp_CANARY_github_0123456789abcdefghij';
const OPENROUTER = 'sk-or-v1-CANARY-openrouter-0123456789';
const CANARY = 'CANARY';

const validated: string[] = [];
const openRouterLayer = Layer.succeed(OpenRouterService, {
  validateApiKey: (apiKey: string) => Effect.sync(() => {
    validated.push(apiKey);
    return { valid: true };
  }),
} as unknown as typeof OpenRouterService.Service);

function useDisk(yaml: Record<string, unknown>): void {
  disk.yaml = yaml;
  writeFileSync(disk.rawPath, stringify(yaml));
  loadConfigSyncMock.mockImplementation(() => ({ config: mergeConfigs(disk.yaml).config }));
}

/** PAN-5746: the resolved config also fills keys from the environment, as applyEnvironmentFallbacks does. */
function useDiskWithEnvironment(yaml: Record<string, unknown>, env: { apiKeys?: Record<string, string>; trackerKeys?: Record<string, string> }): void {
  useDisk(yaml);
  loadConfigSyncMock.mockImplementation(() => {
    const { config } = mergeConfigs(disk.yaml);
    return { config: { ...config, apiKeys: { ...env.apiKeys, ...config.apiKeys }, trackerKeys: { ...env.trackerKeys, ...config.trackerKeys } } };
  });
}

async function call(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const request = HttpServerRequest.fromWeb(new Request(`http://127.0.0.1:3011${path}`, {
    method,
    headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3011', ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(settingsRouteLayer), (app) =>
      app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.provide(openRouterLayer))),
  ) as Effect.Effect<{ status: number; body: unknown }, never, never>);
  const raw = (response.body as { body?: Uint8Array } | null)?.body;
  const text = raw ? new TextDecoder().decode(raw) : '';
  return { status: response.status, text, json: (text ? JSON.parse(text) : {}) as Record<string, any> };
}

const storedApiKeys = () => (disk.yaml['api_keys'] ?? {}) as Record<string, string>;
const storedTrackerKeys = () => (disk.yaml['tracker_keys'] ?? {}) as Record<string, string>;

beforeEach(() => {
  validated.length = 0;
  writeFileMock.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  useDisk({
    api_keys: { openai: OPENAI, openrouter: OPENROUTER, google: '$GOOGLE_API_KEY' },
    tracker_keys: { github: GITHUB, jira_email: 'dev@example.com' },
  });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('settings secret masking (PAN-5695)', () => {
  it('GET returns no stored secret, keeps env references and non-secret tracker fields', async () => {
    const res = await call('GET', '/api/settings');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(CANARY);
    expect(res.json.api_keys.openai).toMatch(/^•{8}cdef$/);
    expect(res.json.api_keys.google).toBe('$GOOGLE_API_KEY');
    expect(res.json.tracker_keys.github).toMatch(/^•{8}ghij$/);
    expect(res.json.tracker_keys.jira_email).toBe('dev@example.com');
  });

  it('a GET-then-PUT with the keys untouched keeps every stored secret', async () => {
    const settings = (await call('GET', '/api/settings')).json;
    expect((await call('PUT', '/api/settings', settings)).status).toBe(200);
    expect(writeFileMock).toHaveBeenCalled();
    expect(storedApiKeys()).toMatchObject({ openai: OPENAI, openrouter: OPENROUTER, google: '$GOOGLE_API_KEY' });
    expect(storedTrackerKeys()).toMatchObject({ github: GITHUB, jira_email: 'dev@example.com' });
    expect(JSON.stringify(disk.yaml)).not.toContain('•');
  });

  it('keeps a key rotated on disk between the GET and the PUT', async () => {
    const settings = (await call('GET', '/api/settings')).json;
    useDisk({ ...disk.yaml, api_keys: { ...storedApiKeys(), openai: 'sk-proj-ROTATED-0123456789abcdef' } });
    await call('PUT', '/api/settings', settings);
    expect(storedApiKeys().openai).toBe('sk-proj-ROTATED-0123456789abcdef');
  });

  it('replaces a key with a new value, and clearing a key removes it', async () => {
    const settings = (await call('GET', '/api/settings')).json;
    settings.api_keys.openai = 'sk-proj-NEW-value-0123456789';
    delete settings.tracker_keys.github;
    await call('PUT', '/api/settings', settings);
    expect(storedApiKeys().openai).toBe('sk-proj-NEW-value-0123456789');
    expect(storedTrackerKeys().github).toBeUndefined();
  });

  it('writes nothing for a mask whose key is no longer stored', async () => {
    const settings = (await call('GET', '/api/settings')).json;
    useDisk({ ...disk.yaml, api_keys: { openrouter: OPENROUTER } });
    await call('PUT', '/api/settings', settings);
    expect(storedApiKeys().openai).toBeUndefined();
    expect(JSON.stringify(disk.yaml)).not.toContain('•');
  });

  it('refuses an edited mask with 400 and keeps the stored key', async () => {
    const settings = (await call('GET', '/api/settings')).json;
    settings.api_keys.openai = `${settings.api_keys.openai}EXTRA`;
    const res = await call('PUT', '/api/settings', settings);
    expect(res.status).toBe(400);
    expect(res.json.error).toContain('api_keys.openai');
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it('tests the stored key when the Settings page sends the mask', async () => {
    const mask = (await call('GET', '/api/settings')).json.api_keys.openai as string;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '5' } }] }), { status: 200 }));
    await call('POST', '/api/settings/test-api-key', { provider: 'openai', apiKey: mask });
    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${OPENAI}`);
    expect((await call('POST', '/api/settings/test-api-key', { provider: 'openai', apiKey: `${mask}x` })).status).toBe(400);
  });

  it('OpenRouter: tests the stored key for a mask, keeps it on save, and answers masked', async () => {
    const mask = (await call('GET', '/api/settings')).json.api_keys.openrouter as string;
    await call('POST', '/api/settings/openrouter/test-key', { apiKey: mask });
    expect(validated).toEqual([OPENROUTER]);
    const saved = await call('PUT', '/api/settings/openrouter/api-key', { apiKey: mask });
    expect(saved.status).toBe(200);
    expect(saved.text).not.toContain(CANARY);
    expect(storedApiKeys().openrouter).toBe(OPENROUTER);
    expect((await call('PUT', '/api/settings/openrouter/api-key', { apiKey: `${mask}x` })).status).toBe(400);
  });

  it('OpenRouter: answers a newly saved key masked', async () => {
    const fresh = 'sk-or-v1-CANARY-fresh-0123456789abcd';
    const saved = await call('PUT', '/api/settings/openrouter/api-key', { apiKey: fresh });
    expect(saved.status).toBe(200);
    expect(saved.text).not.toContain(CANARY);
    expect(saved.json.apiKey).toMatch(/^\u2022{8}abcd$/);
    expect(storedApiKeys().openrouter).toBe(fresh);
  });

  describe('POST /api/settings/provider-env-conflicts (PAN-6288)', () => {
    const credentialHeaders = { [INTERNAL_TOKEN_HEADER]: 'pan-6288-settings-internal-token' };

    beforeEach(() => {
      conflictsMock.mockClear();
      process.env.OVERDECK_INTERNAL_TOKEN = 'pan-6288-settings-internal-token';
      _resetInternalTokenCacheForTests();
    });
    afterEach(() => {
      delete process.env.OVERDECK_INTERNAL_TOKEN;
      _resetInternalTokenCacheForTests();
    });

    it('reports provider env conflicts with their values masked', async () => {
      conflictsMock.mockReturnValue(Effect.succeed([{ key: 'ANTHROPIC_AUTH_TOKEN', userValue: 'sk-ant-CANARY-user-0123456789', proposedValue: 'sk-ant-CANARY-proposed-0123456789', source: '/x' }]));
      const res = await call('POST', '/api/settings/provider-env-conflicts', { model: 'claude-sonnet-5-5' }, credentialHeaders);
      expect(res.status).toBe(200);
      expect(res.text).not.toContain(CANARY);
      expect(res.json.conflicts[0].userValue).toMatch(/^\u2022{8}/);
    });

    it('answers for a Gemini model, which needs no provider env on Antigravity (PAN-7431)', async () => {
      conflictsMock.mockReturnValue(Effect.succeed([]));
      const res = await call('POST', '/api/settings/provider-env-conflicts', { model: 'gemini-4-argon' }, credentialHeaders);
      expect(res.status).toBe(200);
      expect(conflictsMock).toHaveBeenCalledWith({});
    });

    it('refuses with no credential and calls detectProviderEnvConflicts never', async () => {
      conflictsMock.mockReturnValue(Effect.succeed([]));
      const res = await call('POST', '/api/settings/provider-env-conflicts', { model: 'claude-sonnet-5-5' });
      expect(res.status).toBe(401);
      expect(conflictsMock).not.toHaveBeenCalled();
    });

    it('refuses an invalid model and calls detectProviderEnvConflicts never', async () => {
      conflictsMock.mockReturnValue(Effect.succeed([]));
      const res = await call('POST', '/api/settings/provider-env-conflicts', { model: 'bad model!' }, credentialHeaders);
      expect(res.status).toBe(400);
      expect(conflictsMock).not.toHaveBeenCalled();
    });
  });

  it('refuses an unknown tracker key name', async () => {
    const settings = (await call('GET', '/api/settings')).json;
    settings.tracker_keys.shortcut = 'x';
    const res = await call('PUT', '/api/settings', settings);
    expect(res.status).toBe(400);
    expect(res.json.error).toContain('tracker_keys.shortcut');
  });

  describe('$VAR references in config.yaml (PAN-5738)', () => {
    const REF_VALUE = 'sk-proj-ENVONLY-from-env-0123456789';
    beforeEach(() => { vi.stubEnv('PAN5738_OPENAI_KEY', REF_VALUE); vi.stubEnv('PAN5738_GOOGLE_KEY', REF_VALUE); vi.stubEnv('PAN5738_GH_TOKEN', REF_VALUE); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it('shows a reference as written and keeps it on an untouched save', async () => {
      useDisk({ api_keys: { openai: '$PAN5738_OPENAI_KEY', openrouter: OPENROUTER } });
      const settings = (await call('GET', '/api/settings')).json;
      expect(settings.api_keys.openai).toBe('$PAN5738_OPENAI_KEY');
      await call('PUT', '/api/settings', settings);
      expect(storedApiKeys().openai).toBe('$PAN5738_OPENAI_KEY');
      expect(JSON.stringify(disk.yaml)).not.toContain(REF_VALUE);
    });

    it('keeps the reference when a page sends the mask or another path saves the resolved value', async () => {
      useDisk({ api_keys: { openai: '$PAN5738_OPENAI_KEY', openrouter: OPENROUTER } });
      const settings = (await call('GET', '/api/settings')).json;
      settings.api_keys.openai = `${'\u2022'.repeat(8)}6789`;
      await call('PUT', '/api/settings', settings);
      expect(storedApiKeys().openai).toBe('$PAN5738_OPENAI_KEY');
      // The OpenRouter key save rewrites the whole document from the resolved config.
      await call('PUT', '/api/settings/openrouter/api-key', { apiKey: 'sk-or-v1-other-key-0123456789' });
      expect(storedApiKeys().openai).toBe('$PAN5738_OPENAI_KEY');
      expect(JSON.stringify(disk.yaml)).not.toContain(REF_VALUE);
    });

    it('keeps a provider-block reference as a reference', async () => {
      useDisk({ api_keys: { openrouter: OPENROUTER }, models: { providers: { google: { enabled: true, api_key: '$PAN5738_GOOGLE_KEY' } } } });
      const settings = (await call('GET', '/api/settings')).json;
      await call('PUT', '/api/settings', settings);
      expect(JSON.stringify(disk.yaml)).not.toContain(REF_VALUE);
    });

    it('keeps references through the theme and token-mint writers, which skip the PUT route', async () => {
      useDisk({ api_keys: { openai: '$PAN5738_OPENAI_KEY', openrouter: OPENROUTER }, tracker_keys: { github: '$PAN5738_GH_TOKEN' } });
      const { saveDesignLanguage, saveJiraToken, saveRequireTokenMint } = await import('../../../src/lib/settings-api.js');
      await saveDesignLanguage('ledger');
      expect(storedApiKeys().openai).toBe('$PAN5738_OPENAI_KEY');
      expect(storedTrackerKeys().github).toBe('$PAN5738_GH_TOKEN');
      await saveRequireTokenMint();
      expect(storedApiKeys().openai).toBe('$PAN5738_OPENAI_KEY');
      expect(storedTrackerKeys().github).toBe('$PAN5738_GH_TOKEN');
      await saveJiraToken({ jira_email: 'dev@example.com' });
      expect(storedApiKeys().openai).toBe('$PAN5738_OPENAI_KEY');
      expect(storedTrackerKeys()).toEqual({ github: '$PAN5738_GH_TOKEN', jira_email: 'dev@example.com' });
      expect(JSON.stringify(disk.yaml)).not.toContain(REF_VALUE);
    });

    it('shows and keeps a tracker-token reference', async () => {
      useDisk({ api_keys: { openrouter: OPENROUTER }, tracker_keys: { github: '$PAN5738_GH_TOKEN' } });
      const settings = (await call('GET', '/api/settings')).json;
      expect(settings.tracker_keys.github).toBe('$PAN5738_GH_TOKEN');
      settings.tracker_keys.github = `${'\u2022'.repeat(8)}6789`;
      await call('PUT', '/api/settings', settings);
      expect(storedTrackerKeys().github).toBe('$PAN5738_GH_TOKEN');
      expect(JSON.stringify(disk.yaml)).not.toContain(REF_VALUE);
    });

    it('writes a new value the user typed over a reference', async () => {
      useDisk({ api_keys: { openai: '$PAN5738_OPENAI_KEY', openrouter: OPENROUTER } });
      const settings = (await call('GET', '/api/settings')).json;
      settings.api_keys.openai = 'sk-proj-typed-by-user-0123456789';
      await call('PUT', '/api/settings', settings);
      expect(storedApiKeys().openai).toBe('sk-proj-typed-by-user-0123456789');
    });
  });

  describe('environment-only keys (PAN-5746)', () => {
    const ENV_OPENAI = 'sk-proj-ENVONLY-openai-0123456789abcd';
    const ENV_GITHUB = 'ghp_ENVONLY_github_0123456789abcdefgh';
    beforeEach(() => {
      useDiskWithEnvironment(
        { api_keys: { openrouter: OPENROUTER }, tracker_keys: { jira_email: 'dev@example.com' } },
        { apiKeys: { openai: ENV_OPENAI }, trackerKeys: { github: ENV_GITHUB } },
      );
    });

    it('a GET-then-PUT with the keys untouched writes no environment-only key', async () => {
      const settings = (await call('GET', '/api/settings')).json;
      expect(settings.api_keys.openai).toMatch(/^\u2022{8}/);
      expect((await call('PUT', '/api/settings', settings)).status).toBe(200);
      expect(writeFileMock).toHaveBeenCalled();
      expect(JSON.stringify(disk.yaml)).not.toContain('ENVONLY');
      expect(storedApiKeys()).toEqual({ openrouter: OPENROUTER });
    });

    it('an internal writer (the OpenRouter key save) writes no environment-only key', async () => {
      const fresh = 'sk-or-v1-fresh-0123456789abcdefgh';
      expect((await call('PUT', '/api/settings/openrouter/api-key', { apiKey: fresh })).status).toBe(200);
      expect(storedApiKeys()).toEqual({ openrouter: fresh });
      expect(JSON.stringify(disk.yaml)).not.toContain('ENVONLY');
    });

    it('keeps a key that config.yaml holds only in its provider block through a whole-settings save', async () => {
      const PROVIDER_KEY = 'sk-proj-PROVIDERBLOCK-0123456789ab';
      useDiskWithEnvironment(
        { models: { providers: { openai: { enabled: true, api_key: PROVIDER_KEY } } } },
        { trackerKeys: { github: ENV_GITHUB } },
      );
      const settings = (await call('GET', '/api/settings')).json;
      expect(settings.api_keys.openai).toMatch(/^\u2022{8}/);
      expect((await call('PUT', '/api/settings', settings)).status).toBe(200);
      expect(JSON.stringify(disk.yaml)).toContain(PROVIDER_KEY);
      expect(JSON.stringify(disk.yaml)).not.toContain('ENVONLY');
    });

    it('a value the user enters for an environment-only key is saved', async () => {
      const settings = (await call('GET', '/api/settings')).json;
      settings.api_keys.openai = 'sk-proj-ENTERED-by-the-user-01234';
      await call('PUT', '/api/settings', settings);
      expect(storedApiKeys().openai).toBe('sk-proj-ENTERED-by-the-user-01234');
      expect(JSON.stringify(disk.yaml)).not.toContain('ENVONLY');
    });
  });
});

describe('xAI API key in Settings (PAN-6367)', () => {
  const XAI = 'xai-CANARY-xai-0123456789abcdef';

  beforeEach(() => {
    useDisk({ api_keys: { xai: XAI } });
  });

  it('answers the stored xAI key masked', async () => {
    const res = await call('GET', '/api/settings');
    expect(res.text).not.toContain(CANARY);
    expect(res.json.api_keys.xai).toMatch(/^•{8}cdef$/);
  });

  it('tests the stored key by listing models, without a prompt', async () => {
    const mask = (await call('GET', '/api/settings')).json.api_keys.xai as string;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ data: [{ id: 'grok-4.7' }, { id: 'grok-4.3' }] }), { status: 200 }));

    const res = await call('POST', '/api/settings/test-api-key', { provider: 'xai', apiKey: mask });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('https://api.x.ai/v1/models');
    expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(`Bearer ${XAI}`);
    expect(fetchSpy.mock.calls[0]?.[1]?.body).toBeUndefined();
    expect(res.json.success).toBe(true);
    expect(res.text).not.toContain(CANARY);
  });

  it('reports a model the key cannot list', async () => {
    const mask = (await call('GET', '/api/settings')).json.api_keys.xai as string;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ data: [{ id: 'grok-4.7' }] }), { status: 200 }));

    const res = await call('POST', '/api/settings/test-api-key', { provider: 'xai', apiKey: mask, model: 'grok-9' });

    expect(res.json.success).toBe(false);
    expect(res.json.error).toBe('Model not found: grok-9');
  });
});

describe('Kimi key check (PAN-8044)', () => {
  it.each([
    ['sk-kimi-CANARY0123456789abcdef', 'https://api.kimi.com/coding/v1/messages', 'k3.1-pro'],
    ['sk-CANARY0123456789abcdef', 'https://api.moonshot.ai/anthropic/v1/messages', 'kimi-k3.1-pro'],
  ])('asks K3.1 Pro at the endpoint of the key', async (apiKey, url, model) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 401 }));
    const res = await call('POST', '/api/settings/test-api-key', { provider: 'kimi', apiKey });
    expect(fetchSpy.mock.calls.map(([input]) => input)).toEqual([url]);
    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)).model).toBe(model);
    expect(res.json.error).toBe('Invalid API key');
  });

  it('lists models below the coding endpoint', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ data: [{ id: 'k3.1-pro' }] }), { status: 200 }));
    const res = await call('POST', '/api/settings/validate-api-key', { provider: 'kimi', apiKey: 'sk-kimi-CANARY0123456789abcdef' });
    expect(fetchSpy.mock.calls.map(([input]) => input)).toEqual(['https://api.kimi.com/coding/v1/models']);
    expect(res.json.models).toEqual(['k3.1-pro']);
  });
});
