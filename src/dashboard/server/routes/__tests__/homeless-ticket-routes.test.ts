/**
 * PAN-7807: a ticket of a prefix that two projects share. Without a chosen home its write routes
 * answer 409 before anything is written; with one, every path is in that project. The registry, the
 * folders and the records are real; the trackers, git and the agents are test doubles.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';

const mocks = vi.hoisted(() => ({
  spawnPlanningSession: vi.fn(),
  saveAgentStateSync: vi.fn(),
  runDestructiveIssueLifecycle: vi.fn(),
  tracker: vi.fn(),
  append: vi.fn(),
  closeOut: vi.fn(),
  jira: vi.fn(),
}));
vi.mock('../origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../origin-validation.js')>()),
  validateOrigin: () => ({ ok: true }),
}));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-auth.js')>()),
  rejectUnsafeDashboardMutationRequest: () => null,
}));
vi.mock('../../../../lib/planning/spawn-planning-session.js', () => ({ spawnPlanningSession: mocks.spawnPlanningSession }));
vi.mock('../../../../lib/lifecycle/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/lifecycle/index.js')>()),
  closeOut: mocks.closeOut,
}));
vi.mock('../../../../lib/tracker/factory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tracker/factory.js')>()),
  createJiraTrackerForProject: mocks.jira,
}));
vi.mock('../../../../lib/tracker/jira-lifecycle.js', () => ({ transitionJiraIssue: async () => ({ kind: 'transitioned', message: 'ok' }) }));
vi.mock('../../../../lib/overdeck/pull-requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/pull-requests.js')>()),
  fetchIssuePullRequest: async () => ({ pr: null }),
}));
vi.mock('../../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents.js')>()),
  saveAgentStateSync: mocks.saveAgentStateSync,
}));
vi.mock('../../../../lib/overdeck/issue-transitions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/issue-transitions.js')>()),
  runDestructiveIssueLifecycle: mocks.runDestructiveIssueLifecycle,
}));

import { requireIssueProjectPath } from '../../../../lib/issue-home.js';
import { issueProjectPath } from '../../../../lib/issue-project-path.js';
import { EventStoreService } from '../../services/domain-services.js';
import { IssueLifecycle } from '../../services/issue-lifecycle.js';
import { LinearClient } from '../../services/linear-client.js';
import { GitHubClient } from '../../services/github-client.js';
import { RallyClient } from '../../services/rally-client.js';
import { issuesRouteLayer } from '../issues.js';
import { getWorkspaceInfoForIssue } from '../workspaces.js';

let root: string;
let cleanup: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.spawnPlanningSession.mockResolvedValue({ success: true });
  mocks.closeOut.mockReturnValue(Effect.succeed({ success: true, steps: [] }));
  mocks.jira.mockReturnValue({
    getIssue: () => Effect.succeed({ id: '3', ref: 'ACME-3', title: 'Third', description: '', state: 'open', labels: [], url: 'https://jira.example.com/browse/ACME-3' }),
    getComments: () => Effect.succeed([]),
  });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7807-routes-')));
  for (const key of ['analytics', 'monolith']) mkdirSync(join(root, key));
  const project = (key: string) => ({ path: join(root, key), issue_prefix: 'ACME', tracker: 'jira' as const });
  cleanup = seedSharedPrefix({ analytics: project('analytics'), monolith: project('monolith') }, { 'ACME-1': 'analytics', 'ACME-3': 'monolith' });
});
afterEach(() => {
  cleanup();
  rmSync(root, { recursive: true, force: true });
});

const trackerDouble = new Proxy({}, { get: (_target, name) => (...args: unknown[]) => { mocks.tracker(name, ...args); return Effect.die('no tracker call expected'); } });
const eventStore = new Proxy({}, { get: () => (event: unknown) => { mocks.append(event); return Effect.void; } });
const services = Layer.mergeAll(
  Layer.succeed(EventStoreService, eventStore as never),
  Layer.succeed(LinearClient, trackerDouble as never),
  Layer.succeed(GitHubClient, trackerDouble as never),
  Layer.succeed(RallyClient, trackerDouble as never),
  Layer.succeed(IssueLifecycle, { transitionTo: (...args: unknown[]) => { mocks.tracker('transitionTo', ...args); return Effect.void; } } as never),
);

async function post(path: string, body: unknown = {}) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(issuesRouteLayer as never),
    (app) => Effect.provideService(app as never, HttpServerRequest.HttpServerRequest, request),
  )).pipe(Effect.provide(services)) as Effect.Effect<{ status: number; body: unknown }>);
  const bytes = (response.body as { body?: Uint8Array } | null)?.body;
  return { status: response.status, body: JSON.parse(bytes ? new TextDecoder().decode(bytes) : '{}') as Record<string, unknown> };
}

describe('write routes for a ticket without a chosen home (PAN-7807)', () => {
  it.each(['start-planning', 'next-part', 'deep-wipe', 'close', 'reset', 'reopen', 'complete-planning', 'close-out'])(
    'POST /api/issues/ACME-2/%s answers 409 before the first write',
    async (route) => {
      const answer = await post(`/api/issues/ACME-2/${route}`, { deleteWorkspace: true });

      expect(answer.status).toBe(409);
      expect(answer.body.error).toMatch(/ACME-2[\s\S]*analytics[\s\S]*monolith[\s\S]*pan project home ACME-2/);
      for (const mock of Object.values(mocks)) expect(mock).not.toHaveBeenCalled();
      for (const key of ['analytics', 'monolith']) expect(existsSync(join(root, key, 'workspaces'))).toBe(false);
    },
  );
});

describe('paths of two tickets of one prefix with different homes (PAN-7807)', () => {
  it('answers the folder of the home, for reads and for doors', () => {
    expect(['ACME-1', 'ACME-3'].map(issueProjectPath)).toEqual([join(root, 'analytics'), join(root, 'monolith')]);
    expect(['ACME-1', 'ACME-3'].map(requireIssueProjectPath)).toEqual([join(root, 'analytics'), join(root, 'monolith')]);
  });

  it('review and merge look for the workspace of ACME-3 in monolith only', () => {
    mkdirSync(join(root, 'analytics', 'workspaces', 'feature-acme-3'), { recursive: true });
    expect(getWorkspaceInfoForIssue('ACME-3')).toMatchObject({ exists: false });

    const own = join(root, 'monolith', 'workspaces', 'feature-acme-3');
    mkdirSync(own, { recursive: true });
    expect(getWorkspaceInfoForIssue('ACME-3')).toMatchObject({ exists: true, localPath: own });
  });

  it('planning of ACME-3 starts with the folder and the workspace of monolith', async () => {
    const answer = await post('/api/issues/ACME-3/start-planning');

    expect(answer.status).toBe(200);
    await eventually(() => expect(mocks.spawnPlanningSession).toHaveBeenCalledWith(expect.objectContaining({
      projectPath: join(root, 'monolith'), workspacePath: join(root, 'monolith', 'workspaces', 'feature-acme-3'),
    })));
  });

  it('close-out of ACME-3 works in monolith', async () => {
    await post('/api/issues/ACME-3/close-out');

    expect(mocks.closeOut).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'ACME-3', projectPath: join(root, 'monolith') }), expect.anything());
  });
});
