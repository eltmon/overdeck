import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

const { mockSetProjectStatusOwner } = vi.hoisted(() => ({
  mockSetProjectStatusOwner: vi.fn(),
}));

// projectStatusOwner / projectStatusOwnerTracker resolve the tracker through
// resolveTrackerType against the real projects.yaml (PAN-7108, D-3): a real
// config fixture below, not a stub answer, proves the route reads it right.
// Only the setter is mocked, so a write-path test never touches the real file.
vi.mock('../../../../lib/tracker/status-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tracker/status-owner.js')>()),
  setProjectStatusOwner: mockSetProjectStatusOwner,
}));

import { projectsStatusOwnerRouteLayer } from '../projects-status-owner.js';
import { StatusOwnerUnsupportedError } from '../../../../lib/tracker/status-owner.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../../lib/projects.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';
import { getOverdeckHome, OVERDECK_HOME } from '../../../../lib/paths.js';

const AUTHED = { [INTERNAL_TOKEN_HEADER]: 'test-token' };

async function request(method: 'GET' | 'POST', projectKey: string, body?: unknown, headers: Record<string, string> = AUTHED) {
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost/api/projects/${projectKey}/status-owner`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(projectsStatusOwnerRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, req)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

const getStatusOwner = (projectKey: string) => request('GET', projectKey);
const postStatusOwner = (projectKey: string, body: unknown, headers?: Record<string, string>) =>
  request('POST', projectKey, body, headers);

function writeProjects(yaml: string) {
  writeFileSync(PROJECTS_CONFIG_FILE, yaml, 'utf-8');
}

function resetAuth() {
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
}

beforeEach(() => {
  vi.clearAllMocks();
  mkdirSync(OVERDECK_HOME, { recursive: true });
  saveProjectsConfig({ projects: {} });
  process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
  resetAuth();
  mockSetProjectStatusOwner.mockResolvedValue(undefined);
});

afterEach(() => {
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_CSRF_TOKEN;
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  resetAuth();
});

describe('GET /api/projects/:projectKey/status-owner (ac1)', () => {
  it('returns value and tracker jira for a Jira project', async () => {
    writeProjects(`
projects:
  acme:
    name: Acme
    path: /p/acme
    tracker: jira
    issue_prefix: ACME
    status_owner: tracker
`);

    const res = await getStatusOwner('acme');

    expect(res).toEqual({ status: 200, body: { value: 'tracker', tracker: 'jira' } });
  });

  it('returns tracker null for a GitHub project', async () => {
    writeProjects(`
projects:
  overdeck:
    name: Overdeck
    path: /p/overdeck
    github_repo: eltmon/overdeck
    issue_prefix: PAN
`);

    const res = await getStatusOwner('overdeck');

    expect(res).toEqual({ status: 200, body: { value: 'overdeck', tracker: null } });
  });

  it('404s for an unknown project', async () => {
    const res = await getStatusOwner('nope');

    expect(res.status).toBe(404);
  });
});

describe('POST /api/projects/:projectKey/status-owner (ac2, ac3, ac4)', () => {
  beforeEach(() => {
    writeProjects(`
projects:
  acme:
    name: Acme
    path: /p/acme
    tracker: jira
    issue_prefix: ACME
`);
  });

  it('ac2: saves tracker and returns the new value', async () => {
    const res = await postStatusOwner('acme', { value: 'tracker' });

    expect(res).toEqual({ status: 200, body: { value: 'tracker', tracker: 'jira' } });
    expect(mockSetProjectStatusOwner).toHaveBeenCalledWith('acme', 'tracker');
  });

  it('ac2: saves overdeck and returns the new value', async () => {
    const res = await postStatusOwner('acme', { value: 'overdeck' });

    expect(res).toEqual({ status: 200, body: { value: 'overdeck', tracker: 'jira' } });
    expect(mockSetProjectStatusOwner).toHaveBeenCalledWith('acme', 'overdeck');
  });

  it('ac3: 400 for another value, writes nothing', async () => {
    const res = await postStatusOwner('acme', { value: 'sometimes' });

    expect(res.status).toBe(400);
    expect(mockSetProjectStatusOwner).not.toHaveBeenCalled();
  });

  it('ac3: 404 for an unknown project, writes nothing', async () => {
    const res = await postStatusOwner('nope', { value: 'tracker' });

    expect(res.status).toBe(404);
    expect(mockSetProjectStatusOwner).not.toHaveBeenCalled();
  });

  it('ac3: 409 with the reason for an unsupported tracker, writes nothing beyond the attempt', async () => {
    mockSetProjectStatusOwner.mockRejectedValue(new StatusOwnerUnsupportedError('Issues of acme live on GitHub, where ...'));

    const res = await postStatusOwner('acme', { value: 'tracker' });

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('GitHub');
  });

  // CodeRabbit (thread 5039870472): JSON `null` must 400, not 500.
  it('400s for a JSON null body, writes nothing', async () => {
    const res = await postStatusOwner('acme', null);

    expect(res.status).toBe(400);
    expect(mockSetProjectStatusOwner).not.toHaveBeenCalled();
  });

  it('ac4: a mutation-guard refusal writes nothing', async () => {
    const res = await postStatusOwner('acme', { value: 'tracker' }, {});

    expect(res.status).not.toBe(200);
    expect(mockSetProjectStatusOwner).not.toHaveBeenCalled();
  });
});
