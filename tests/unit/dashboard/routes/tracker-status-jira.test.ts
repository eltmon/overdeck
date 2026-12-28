import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { IntegrationInstallView } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listProjectsSync: vi.fn(),
  loadYamlConfig: vi.fn(),
  loadPanConfig: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', () => ({ listProjectsSync: mocks.listProjectsSync }));
vi.mock('../../../../src/lib/config-yaml.js', () => ({ loadConfigSync: mocks.loadYamlConfig }));
vi.mock('../../../../src/lib/config.js', () => ({ loadConfigSync: mocks.loadPanConfig }));
vi.mock('../../../../src/dashboard/server/services/tracker-config.js', () => ({
  getLinearApiKey: () => null,
  getGitHubConfig: () => null,
  getRallyConfig: () => null,
}));

import { trackersRouteLayer } from '../../../../src/dashboard/server/routes/misc/trackers.js';
import { type DirectoryClient, setDirectoryClient } from '../../../../src/dashboard/server/services/directory-client.js';
import { IntegrationInstalls, setIntegrationInstalls } from '../../../../src/dashboard/server/services/integration-installs.js';
import { type JiraCallOutcome, type JiraOAuthClient, setJiraOAuthClient } from '../../../../src/dashboard/server/services/jira-oauth.js';
import { clearJiraBindingsSnapshot, jiraBindingsPath, markDisconnected, selectBinding } from '../../../../src/lib/tracker/jira-bindings.js';
import { NO_SIGN_IN } from '../../../../src/lib/user-access.js';

// Built at runtime so push protection never sees a token-shaped literal (NFR-3).
const fakeToken = ['fake', 'jira', 'token'].join('-');

async function request(method: string, path: string): Promise<{ status: number; body: any }> {
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(trackersRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, req)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

let home = '';
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'overdeck-tracker-status-'));
  vi.stubEnv('OVERDECK_HOME', home);
  clearJiraBindingsSnapshot();
  vi.clearAllMocks();
  mocks.loadPanConfig.mockReturnValue({ trackers: { primary: 'linear' } });
  mocks.listProjectsSync.mockReturnValue([
    { key: 'proj', config: { name: 'Proj', path: '/p', tracker: 'jira', issue_prefix: 'PROJ', jira: { site: 'https://acme.atlassian.net' } } },
  ]);
});

afterEach(async () => {
  setDirectoryClient(null);
  setIntegrationInstalls(null);
  setJiraOAuthClient(null);
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('GET /api/tracker-status with a Jira project (PAN-5152)', () => {
  it('lists Jira with hasKey true when a token and a site are configured', async () => {
    mocks.loadYamlConfig.mockReturnValue({ config: { trackerKeys: { jira: fakeToken } } });

    const { status, body } = await request('GET', '/api/tracker-status');
    expect(status).toBe(200);
    expect(body.configured).toContainEqual(expect.objectContaining({ type: 'jira', name: 'Jira', hasKey: true, envVar: 'JIRA_API_TOKEN' }));
  });

  it('reports hasKey false without a token', async () => {
    mocks.loadYamlConfig.mockReturnValue({ config: { trackerKeys: {} } });

    const { body } = await request('GET', '/api/tracker-status');
    expect(body.configured).toContainEqual(expect.objectContaining({ type: 'jira', hasKey: false }));
  });

  it('omits Jira when no project uses it', async () => {
    mocks.listProjectsSync.mockReturnValue([{ key: 'lin', config: { name: 'Lin', path: '/l', issue_prefix: 'LIN' } }]);
    mocks.loadYamlConfig.mockReturnValue({ config: { trackerKeys: { jira: fakeToken } } });

    const { body } = await request('GET', '/api/tracker-status');
    expect(body.configured.some((entry: { type: string }) => entry.type === 'jira')).toBe(false);
  });

  it('PAN-5695: counts a Linear key set in config.yaml', async () => {
    const saved = process.env.LINEAR_API_KEY;
    delete process.env.LINEAR_API_KEY;
    mocks.listProjectsSync.mockReturnValue([{ key: 'lin', config: { name: 'Lin', path: '/l', linear_project: 'LIN', issue_prefix: 'LIN' } }]);
    mocks.loadYamlConfig.mockReturnValue({ config: { trackerKeys: { linear: fakeToken } } });
    try {
      const { body } = await request('GET', '/api/tracker-status');
      expect(body.configured).toContainEqual(expect.objectContaining({ type: 'linear', hasKey: true }));
    } finally {
      if (saved !== undefined) process.env.LINEAR_API_KEY = saved;
    }
  });
});

describe('GET /api/tracker-status per Jira site (PAN-6924)', () => {
  const A = 'https://a.atlassian.net';
  const B = 'https://b.atlassian.net';
  const DC = 'https://jira.example.com';
  const GRANT_A = '1'.repeat(64);
  const GRANT_B = '2'.repeat(64);
  const project = (site?: string, deployment?: string) => ({ key: site ?? 'none', config: { name: 'P', path: '/p', tracker: 'jira', issue_prefix: 'P', jira: { site, deployment } } });
  const grant = (workspaceId: string, status: 'active' | 'reconnect' = 'active') => ({ provider: 'jira', workspaceId, status }) as IntegrationInstallView;
  let outcomes: Record<string, JiraCallOutcome>;
  const noFrame = vi.fn(async () => { throw new Error('a directory request was made'); });
  const noFetch = vi.fn(async () => { throw new Error('a network request was made'); });

  /** Fills the real installs cache the way an `integration-installs` frame does. */
  function cached(list: IntegrationInstallView[]): void {
    const handlers = new Map<string, (frame: unknown) => void>();
    const installs = new IntegrationInstalls({ isOnline: () => true, send: () => true, on: (type: string, handler: (frame: never) => void) => { handlers.set(type, handler as (frame: unknown) => void); return () => {}; } } as never, noFrame as never);
    installs.start();
    handlers.get('integration-installs')?.({ installs: list });
    setIntegrationInstalls(installs);
  }

  beforeEach(async () => {
    outcomes = {};
    vi.stubGlobal('fetch', noFetch);
    setJiraOAuthClient({ lastOutcome: (id: string) => outcomes[id] ?? null } as unknown as JiraOAuthClient);
    mocks.loadYamlConfig.mockReturnValue({ config: { trackerKeys: {} } });
    await selectBinding(A, { cloudId: 'cloud-a', workspaceId: GRANT_A, deviceId: 'device-secret' }, null);
    await selectBinding(B, { cloudId: 'cloud-b', workspaceId: GRANT_B, deviceId: 'device-secret' }, null);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    expect(noFrame).not.toHaveBeenCalled();
    expect(noFetch).not.toHaveBeenCalled();
  });

  async function jira(...projects: unknown[]): Promise<{ hasKey: boolean; sites: Record<string, string>; rows: Array<{ message: string }>; text: string }> {
    mocks.listProjectsSync.mockReturnValue(projects);
    const { body } = await request('GET', '/api/tracker-status');
    const entry = body.configured.find((candidate: { type: string }) => candidate.type === 'jira');
    return { hasKey: entry.hasKey, sites: Object.fromEntries(entry.jiraSites.map((row: { site: string; state: string }) => [row.site, row.state])), rows: entry.jiraSites, text: JSON.stringify(body) };
  }

  it('one disconnected site remains visible beside a healthy site', async () => {
    await markDisconnected(GRANT_A);
    const status = await jira(project(A), project(`${B}/`), project(B));
    expect(status.sites).toEqual({ [A]: 'disconnected', [B]: 'connected' });
    expect(status.hasKey).toBe(false);
  });

  it('a project that only uses a connected site needs no token', async () => {
    cached([grant(GRANT_A), grant(GRANT_B)]);
    const status = await jira(project(A));
    expect(status).toMatchObject({ hasKey: true, sites: { [A]: 'connected' } });
    expect((await jira(project())).sites).toEqual({ [A]: 'connected' });
  });

  it('follows the last outcome, and a newer success clears it', async () => {
    for (const [outcome, state, hasKey] of [['unavailable', 'unavailable', true], ['no_permission', 'no_permission', true], ['needs_reconnect', 'needs_reconnect', false], ['ok', 'connected', true]] as const) {
      outcomes[GRANT_A] = outcome;
      expect(await jira(project(A)), outcome).toMatchObject({ hasKey, sites: { [A]: state } });
    }
  });

  it('a grant the account lost or that stopped working needs a reconnect', async () => {
    cached([grant(GRANT_A, 'reconnect')]);
    expect((await jira(project(A), project(B))).sites).toEqual({ [A]: 'needs_reconnect', [B]: 'needs_reconnect' });
  });

  it('asks a signed-out machine to sign in, whatever the last call showed', async () => {
    setDirectoryClient({ status: () => ({ signedIn: false }) } as unknown as DirectoryClient);
    outcomes[GRANT_A] = 'unavailable';
    mocks.loadYamlConfig.mockReturnValue({ config: { trackerKeys: { jira: fakeToken } } });
    expect(await jira(project(A), project(DC, 'datacenter'))).toMatchObject({ hasKey: false, sites: { [A]: 'signed_out', [DC]: 'token' } });
  });

  it('shows token and missing sites as they are', async () => {
    mocks.loadYamlConfig.mockReturnValue({ config: { trackerKeys: { jira: fakeToken } } });
    expect(await jira(project(DC, 'datacenter'), project(A))).toMatchObject({ hasKey: true, sites: { [DC]: 'token', [A]: 'connected' } });
    mocks.loadYamlConfig.mockReturnValue({ config: { trackerKeys: {} } });
    expect(await jira(project(DC, 'datacenter'))).toMatchObject({ hasKey: false, sites: { [DC]: 'missing' } });
  });

  it('carries no token, email, grant id or device', async () => {
    mocks.loadYamlConfig.mockReturnValue({ config: { trackerKeys: { jira: fakeToken, jiraEmail: 'dev@example.com' } } });
    const { text } = await jira(project(A), project(B), project(DC));
    for (const secret of [fakeToken, 'dev@example.com', GRANT_A, GRANT_B, 'device-secret']) expect(text).not.toContain(secret);
  });

  it('names an unreadable bindings file instead of failing the whole answer', async () => {
    await mkdir(dirname(jiraBindingsPath()), { recursive: true });
    await writeFile(jiraBindingsPath(), 'not json');
    const status = await jira(project(A));
    expect(status.sites).toEqual({ [A]: 'unavailable' });
    expect(status.rows[0]?.message).toContain('jira-sites.json');
  });
});

it('reports no GitLab key for the stand-in of a missing sign-in (PAN-7850)', async () => {
  mocks.loadPanConfig.mockReturnValue({ trackers: { primary: 'gitlab' } });
  mocks.loadYamlConfig.mockReturnValue({ config: { trackerKeys: {} } });
  mocks.listProjectsSync.mockReturnValue([{ key: 'lab', config: { name: 'Lab', path: '/p', gitlab_repo: 'g/lab' } }]);
  const gitlab = async () => (await request('GET', '/api/tracker-status')).body.configured;
  vi.stubEnv('GITLAB_TOKEN', NO_SIGN_IN);
  expect(await gitlab()).toEqual([expect.objectContaining({ type: 'gitlab', hasKey: false })]);
  vi.stubEnv('GITLAB_TOKEN', fakeToken);
  expect(await gitlab()).toEqual([expect.objectContaining({ type: 'gitlab', hasKey: true })]);
});
