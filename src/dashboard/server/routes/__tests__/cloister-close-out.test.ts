import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readCloseOutSettings: vi.fn(),
  writeCloseOutSetting: vi.fn(),
  reloadDurableCloisterConfig: vi.fn(() => ({ accepted: true as const })),
  collectClosedIssueWorkspaces: vi.fn(),
  cleanupClosedIssueWorkspaces: vi.fn(),
  refreshMergedIssueStates: vi.fn(),
}));

class MockCloseOutSettingsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409
  ) {
    super(message);
  }
}

vi.mock('../../../../lib/cloister/close-out-settings.js', () => ({
  readCloseOutSettings: mocks.readCloseOutSettings,
  writeCloseOutSetting: mocks.writeCloseOutSetting,
  CloseOutSettingsError: MockCloseOutSettingsError,
}));

vi.mock('../../services/cloister-control-surface.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/cloister-control-surface.js')>()),
  reloadDurableCloisterConfig: mocks.reloadDurableCloisterConfig,
}));

vi.mock('../../services/issue-pr-refresh.js', () => ({ refreshMergedIssueStates: mocks.refreshMergedIssueStates }));

vi.mock('../../../../lib/workspaces/closed-issue-workspaces.js', () => ({
  collectClosedIssueWorkspaces: mocks.collectClosedIssueWorkspaces,
  cleanupClosedIssueWorkspaces: mocks.cleanupClosedIssueWorkspaces,
}));

interface RouteResult {
  status: number;
  body: unknown;
}

async function requestCloisterRoute(path: string, init: RequestInit = {}): Promise<RouteResult> {
  const { cloisterRouteLayer } = await import('../cloister.js');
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

const SETTINGS_VIEW = {
  remove_workspace: { value: true, source: 'default' },
  delete_feature_branch: { value: false, source: 'default' },
  auto: { value: true, source: 'default' },
  auto_delay_minutes: { value: 60, source: 'default' },
};

describe('cloister close-out routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reloadDurableCloisterConfig.mockReturnValue({ accepted: true });
  });

  it('GET /api/cloister/close-out returns the settings view', async () => {
    mocks.readCloseOutSettings.mockResolvedValue(SETTINGS_VIEW);

    const result = await requestCloisterRoute('/api/cloister/close-out');

    expect(result).toEqual({ status: 200, body: SETTINGS_VIEW });
  });

  it('PUT /api/cloister/close-out writes the key and reloads the live child', async () => {
    mocks.writeCloseOutSetting.mockResolvedValue(SETTINGS_VIEW);

    const result = await requestCloisterRoute('/api/cloister/close-out', {
      method: 'PUT',
      body: JSON.stringify({ key: 'remove_workspace', value: false }),
    });

    expect(mocks.writeCloseOutSetting).toHaveBeenCalledWith('remove_workspace', false);
    expect(mocks.reloadDurableCloisterConfig).toHaveBeenCalled();
    expect(result).toEqual({ status: 200, body: { settings: SETTINGS_VIEW, reloaded: true } });
  });

  it('PAN-4547: PUT /api/cloister/close-out passes auto_delay_minutes through as a number', async () => {
    mocks.writeCloseOutSetting.mockResolvedValue(SETTINGS_VIEW);

    const result = await requestCloisterRoute('/api/cloister/close-out', {
      method: 'PUT',
      body: JSON.stringify({ key: 'auto_delay_minutes', value: 90 }),
    });

    expect(mocks.writeCloseOutSetting).toHaveBeenCalledWith('auto_delay_minutes', 90);
    expect(result.status).toBe(200);
  });

  it.each([['auto', false, 1], ['auto_delay_minutes', 90, 1], ['remove_workspace', false, 0]])(
    'PAN-7452: PUT /api/cloister/close-out of %s derives the merged issues again only when it says when they close',
    async (key, value, times) => {
      mocks.writeCloseOutSetting.mockResolvedValue(SETTINGS_VIEW);
      await requestCloisterRoute('/api/cloister/close-out', { method: 'PUT', body: JSON.stringify({ key, value }) });
      expect(mocks.refreshMergedIssueStates).toHaveBeenCalledTimes(times);
    },
  );

  it('PUT /api/cloister/close-out returns the error status and does not reload on failure', async () => {
    mocks.writeCloseOutSetting.mockRejectedValue(
      new MockCloseOutSettingsError('auto_delay_minutes must be a whole number of minutes from 0 to 10080', 400),
    );

    const result = await requestCloisterRoute('/api/cloister/close-out', {
      method: 'PUT',
      body: JSON.stringify({ key: 'auto_delay_minutes', value: -5 }),
    });

    expect(result).toEqual({
      status: 400,
      body: { error: 'auto_delay_minutes must be a whole number of minutes from 0 to 10080' },
    });
    expect(mocks.reloadDurableCloisterConfig).not.toHaveBeenCalled();
    expect(mocks.refreshMergedIssueStates).not.toHaveBeenCalled();
  });

  it('GET /api/cloister/close-out/disk returns the collected report', async () => {
    const report = {
      closedCount: 2,
      totalBytes: 12_400_000_000,
      unknownSizeCount: 0,
      trackerReadsPaused: false,
      rows: [],
      computedAt: '2026-09-28T00:00:00.000Z',
    };
    mocks.collectClosedIssueWorkspaces.mockResolvedValue(report);

    const result = await requestCloisterRoute('/api/cloister/close-out/disk');

    expect(result).toEqual({ status: 200, body: report });
  });

  it('POST /api/cloister/close-out/cleanup returns the cleanup result', async () => {
    const cleanupResult = {
      removed: [{ issueId: 'PAN-1', freedBytes: 100 }],
      skipped: [{ issueId: 'PAN-2', reason: 'uncommitted changes in feature-pan-2' }],
    };
    mocks.cleanupClosedIssueWorkspaces.mockResolvedValue(cleanupResult);

    const result = await requestCloisterRoute('/api/cloister/close-out/cleanup', { method: 'POST' });

    expect(result).toEqual({ status: 200, body: cleanupResult });
  });

  it('POST /api/cloister/close-out/cleanup returns 500 with an error body on failure', async () => {
    mocks.cleanupClosedIssueWorkspaces.mockRejectedValue(new Error('destroy binary not found'));

    const result = await requestCloisterRoute('/api/cloister/close-out/cleanup', { method: 'POST' });

    expect(result).toEqual({ status: 500, body: { error: 'destroy binary not found' } });
  });
});
