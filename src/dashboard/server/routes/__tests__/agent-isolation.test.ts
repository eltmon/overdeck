import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

const { mockReadSettings, mockSaveSettings } = vi.hoisted(() => ({
  mockReadSettings: vi.fn(),
  mockSaveSettings: vi.fn(),
}));

vi.mock('../../../../lib/agent-isolation/settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agent-isolation/settings.js')>()),
  readAgentIsolationSettings: mockReadSettings,
  saveAgentIsolationSettings: mockSaveSettings,
}));

import { agentIsolationRouteLayer } from '../agent-isolation.js';
import { requiredScopeFor } from '../../route-scopes.js';
import { AgentIsolationConfigError, AgentIsolationSettingsValidationError } from '../../../../lib/agent-isolation/settings.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';
import { getOverdeckHome } from '../../../../lib/paths.js';

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };

async function callRoute(method: string, path: string, body?: unknown, headers: Record<string, string> = AUTHED) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json', ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(agentIsolationRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

function resetAuth() {
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  resetAuth();
});

afterEach(() => {
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_CSRF_TOKEN;
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  resetAuth();
});

const VIEW = {
  enabled: true,
  allow_docker: false,
  allow_write: [],
  sources: { enabled: 'default', allow_docker: 'default', allow_write: 'default' },
  ignored_allow_write: [],
  config_path: '/home/op/.overdeck/config.yaml',
};

describe('GET /api/agent-isolation/settings (PAN-6196)', () => {
  it('returns the settings view', async () => {
    mockReadSettings.mockResolvedValue(VIEW);
    const res = await callRoute('GET', '/api/agent-isolation/settings');
    expect(res).toEqual({ status: 200, body: VIEW });
  });

  it('answers 422 on a config.yaml syntax or shape error', async () => {
    mockReadSettings.mockRejectedValue(new AgentIsolationConfigError('bad config'));
    const res = await callRoute('GET', '/api/agent-isolation/settings');
    expect(res).toEqual({ status: 422, body: { error: 'bad config' } });
  });
});

describe('PUT /api/agent-isolation/settings (PAN-6196)', () => {
  it('passes the body to saveAgentIsolationSettings and returns the new view', async () => {
    mockSaveSettings.mockResolvedValue({ ...VIEW, enabled: false, sources: { ...VIEW.sources, enabled: 'config' } });
    const res = await callRoute('PUT', '/api/agent-isolation/settings', { enabled: false });
    expect(mockSaveSettings).toHaveBeenCalledWith({ enabled: false });
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(false);
  });

  it('maps a validation error to 400', async () => {
    mockSaveSettings.mockImplementation(() => {
      throw new AgentIsolationSettingsValidationError('enabled must be true or false');
    });
    const res = await callRoute('PUT', '/api/agent-isolation/settings', { enabled: 'yes' });
    expect(res).toEqual({ status: 400, body: { error: 'enabled must be true or false' } });
  });

  it('maps a config error to 422', async () => {
    mockSaveSettings.mockRejectedValue(new AgentIsolationConfigError('bad config'));
    const res = await callRoute('PUT', '/api/agent-isolation/settings', { enabled: true });
    expect(res).toEqual({ status: 422, body: { error: 'bad config' } });
  });

  it('is refused without mutation headers, and the door is not called', async () => {
    const res = await callRoute('PUT', '/api/agent-isolation/settings', { enabled: true }, {});
    expect(res.status).toBe(401);
    expect(mockSaveSettings).not.toHaveBeenCalled();
  });
});

describe('route-scopes (PAN-6196)', () => {
  it('requires admin for both routes', () => {
    expect(requiredScopeFor('GET', '/api/agent-isolation/settings')).toBe('admin');
    expect(requiredScopeFor('PUT', '/api/agent-isolation/settings')).toBe('admin');
  });
});
