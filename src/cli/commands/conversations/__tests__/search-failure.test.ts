/**
 * Regression tests for the `pan conversations search --semantic` failure
 * line and exit code (PAN-6730). Kept out of the DB-backed search.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Effect } from 'effect';

const KEY_FIXTURE = ['test', 'embedding', 'fixture'].join('-');

vi.mock('chalk', () => {
  const identity = (s: unknown) => String(s);
  const chalk = new Proxy(identity, {
    get: () => new Proxy(identity, { get: () => identity }),
  });
  return { default: chalk };
});

vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/config-yaml.js')>()),
  getConversationsConfig: () =>
    Effect.succeed({ embeddingProvider: 'openai', apiKeys: { openai: KEY_FIXTURE } } as never),
}));

vi.mock('../../../../lib/conversations/search.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/conversations/search.js')>();
  return { ...actual, searchSessions: vi.fn(actual.searchSessions) };
});

function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((value) => {
    logs.push(String(value));
  });
  vi.spyOn(console, 'error').mockImplementation((value) => {
    errors.push(String(value));
  });
  return { logs, errors };
}

function mockExit() {
  return vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
}

const openaiExpiredBody = JSON.stringify({
  error: {
    message: 'The API key you provided has expired. Please go to platform.openai.com to renew it.',
    type: 'invalid_request_error',
    param: null,
    code: 'expired_secret_key',
  },
});

beforeEach(() => {
  mockExit();
  // PAN-6733: the failure line's Settings URL comes from the dashboard URL resolver.
  vi.stubEnv('OVERDECK_DASHBOARD_URL', 'http://127.0.0.1:3011');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('searchAction --semantic failure (PAN-6730)', () => {
  it('expired OpenAI key: prints exactly one stderr line and exits 1', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(openaiExpiredBody, { status: 401 })));
    const { errors, logs } = captureConsole();
    const { searchAction } = await import('../search.js');

    await expect(searchAction(undefined, { semantic: 'find x' })).rejects.toThrow('exit 1');

    expect(errors).toEqual([
      'Semantic search failed: the OpenAI API key has expired. Replace it in Settings → Providers → OpenAI (http://127.0.0.1:3011/settings#provider-openai), or search without --semantic.',
    ]);
    expect(logs).toEqual([]);
    expect(errors[0]).not.toContain('EmbedHttpError');
    expect(errors[0]).not.toContain('    at ');
    expect(errors[0]).not.toContain(KEY_FIXTURE);
  });

  it('expired OpenAI key with format json: still no stdout', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(openaiExpiredBody, { status: 401 })));
    const { logs } = captureConsole();
    const { searchAction } = await import('../search.js');

    await expect(searchAction(undefined, { semantic: 'find x', format: 'json' })).rejects.toThrow('exit 1');

    expect(logs).toEqual([]);
  });

  it('fetch rejects: reports unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    const { errors } = captureConsole();
    const { searchAction } = await import('../search.js');

    await expect(searchAction(undefined, { semantic: 'find x' })).rejects.toThrow('exit 1');

    expect(errors).toEqual([
      'Semantic search failed: could not reach the OpenAI API. Check the network connection and try again, or search without --semantic.',
    ]);
  });

  it('a non-embedding error rethrows unchanged', async () => {
    const { searchSessions } = await import('../../../../lib/conversations/search.js');
    vi.mocked(searchSessions).mockRejectedValueOnce(new Error('db locked'));
    const { errors } = captureConsole();
    const { searchAction } = await import('../search.js');

    await expect(searchAction(undefined, { semantic: 'find x' })).rejects.toThrow('db locked');

    expect(errors).toEqual([]);
  });
});
