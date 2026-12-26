import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// PAN-2421: a large module. Loaded here, it takes none of the first test's 5 s.
import { cloisterRouteLayer } from '../cloister.js';

const mocks = vi.hoisted(() => ({
  loadCloisterConfigSync: vi.fn(() => ({ startup: { auto_start: true } })),
  saveCloisterConfigSync: vi.fn(),
  reloadDurableCloisterConfig: vi.fn(() => ({ accepted: true as const })),
}));

vi.mock('../../../../lib/cloister/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/config.js')>()),
  loadCloisterConfigSync: mocks.loadCloisterConfigSync,
  saveCloisterConfigSync: mocks.saveCloisterConfigSync,
}));

vi.mock('../../services/cloister-control-surface.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/cloister-control-surface.js')>()),
  reloadDurableCloisterConfig: mocks.reloadDurableCloisterConfig,
}));

interface RouteResult {
  status: number;
  body: unknown;
}

async function requestCloisterRoute(path: string, init: RequestInit = {}): Promise<RouteResult> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(cloisterRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

describe('cloister config route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reloadDurableCloisterConfig.mockReturnValue({ accepted: true });
  });

  it('reloads the live child Cloister after saving config updates', async () => {
    const updates = { monitoring: { check_interval: 17 } };

    const result = await requestCloisterRoute('/api/cloister/config', {
      method: 'PUT',
      body: JSON.stringify(updates),
    });

    expect(result).toEqual({
      status: 200,
      body: { success: true, config: { ...updates, notifications: { slack_webhook_set: false } }, reloaded: true },
    });
    expect(mocks.saveCloisterConfigSync).toHaveBeenCalledWith({ ...updates, notifications: {} });
    expect(mocks.reloadDurableCloisterConfig).toHaveBeenCalled();
  });

  describe('Slack webhook (PAN-5739)', () => {
    const WEBHOOK = ['https://hooks.slack.com/services', 'T0FIXTURE', 'B0FIXTURE', 'fixturesecret'].join('/');
    const stored = () => ({ startup: { auto_start: true }, notifications: { slack_webhook: WEBHOOK, email: 'ops@example.com' } });
    const put = (body: unknown) => requestCloisterRoute('/api/cloister/config', { method: 'PUT', body: JSON.stringify(body) });

    beforeEach(() => { mocks.loadCloisterConfigSync.mockImplementation(stored as never); });

    it('GET reports the webhook only as set', async () => {
      const result = await requestCloisterRoute('/api/cloister/config');
      expect(JSON.stringify(result.body)).not.toContain('fixturesecret');
      expect(result.body).toMatchObject({ notifications: { slack_webhook_set: true, email: 'ops@example.com' } });
    });

    it('a GET-then-PUT of the whole config keeps the stored webhook and never stores the flag', async () => {
      const read = (await requestCloisterRoute('/api/cloister/config')).body;
      const result = await put(read);
      expect(mocks.saveCloisterConfigSync).toHaveBeenCalledWith(expect.objectContaining({
        notifications: { slack_webhook: WEBHOOK, email: 'ops@example.com' },
      }));
      expect(JSON.stringify(result.body)).not.toContain('fixturesecret');
    });

    it('a new webhook replaces the stored one and is not echoed back', async () => {
      const next = ['https://hooks.slack.com/services', 'T1', 'B1', 'newsecret'].join('/');
      const result = await put({ startup: { auto_start: true }, notifications: { slack_webhook: next } });
      expect(mocks.saveCloisterConfigSync).toHaveBeenCalledWith(expect.objectContaining({ notifications: { slack_webhook: next } }));
      expect(JSON.stringify(result.body)).not.toContain('newsecret');
    });

    it('null or an empty string clears the webhook', async () => {
      for (const cleared of [null, '']) {
        mocks.saveCloisterConfigSync.mockClear();
        await put({ startup: { auto_start: true }, notifications: { slack_webhook: cleared } });
        expect(mocks.saveCloisterConfigSync).toHaveBeenCalledWith(expect.objectContaining({ notifications: {} }));
      }
    });
  });
});
