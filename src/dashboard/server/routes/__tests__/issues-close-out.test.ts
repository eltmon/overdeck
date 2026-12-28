import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { currentGitHubEvent } from '../../../../lib/github-quota/event.js';

const { closeOutMock, resolveProjectFromIssueMock, resolveGitHubIssueMock, issueDataServiceMock, isAliveMock, fetchIssuePullRequestMock } = vi.hoisted(() => ({
  closeOutMock: vi.fn(),
  resolveProjectFromIssueMock: vi.fn(),
  resolveGitHubIssueMock: vi.fn(),
  issueDataServiceMock: {
    getIssueSource: vi.fn(),
    getIssues: vi.fn(),
    patchIssue: vi.fn(),
    invalidateTracker: vi.fn(),
  },
  isAliveMock: vi.fn(),
  fetchIssuePullRequestMock: vi.fn(),
}));

vi.mock('../../../../lib/lifecycle/index.js', () => ({
  closeOut: closeOutMock,
}));

const completePlanningMock = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/overdeck/planning-promotion.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/planning-promotion.js')>()), completePlanningForIssue: completePlanningMock,
}));

vi.mock('../../../../lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/projects.js')>();
  return {
    ...actual,
    resolveProjectFromIssue: resolveProjectFromIssueMock,
    resolveProjectFromIssueSync: resolveProjectFromIssueMock,
    projectsForPrefix: () => [{ key: 'overdeck', config: { name: 'overdeck', path: '/tmp/overdeck' } }],
  };
});

vi.mock('../../../../lib/tracker-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/tracker-utils.js')>();
  return {
    ...actual,
    resolveGitHubIssue: resolveGitHubIssueMock,
  };
});

vi.mock('../../services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => issueDataServiceMock,
}));

vi.mock('../../../../lib/agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/liveness.js')>()),
  isAlive: isAliveMock,
}));

vi.mock('../../../../lib/overdeck/pull-requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/pull-requests.js')>()),
  fetchIssuePullRequest: fetchIssuePullRequestMock,
}));

import { issuesRouteLayer } from '../issues.js';
import { EventStoreService } from '../../services/domain-services.js';
import { IssueLifecycle } from '../../services/issue-lifecycle.js';
import { LinearClient } from '../../services/linear-client.js';
import { INTERNAL_TOKEN_HEADER, _resetInternalTokenCacheForTests } from '../../../../lib/internal-token.js';
import { DASHBOARD_CSRF_HEADER, DASHBOARD_SESSION_COOKIE, _resetDashboardSessionTokenForTests, dashboardCsrfToken } from '../dashboard-auth.js';
import { _resetTrustedOriginsForTests } from '../origin-validation.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

// PAN-3917 W6: the record plane is deleted by W3; these route trees still reach
// it transitively (config-yaml → tier-table → record, workspaces/resolver →
// overdeck/infra → record). Stub the chain entry so the route under test loads.

const originalApiPort = process.env.API_PORT;
const originalPort = process.env.PORT;
const originalDashboardUrl = process.env.DASHBOARD_URL;

function restoreEnv(name: 'API_PORT' | 'PORT' | 'DASHBOARD_URL', value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function pinDefaultDashboardOrigin(): void {
  process.env.API_PORT = '3011';
  delete process.env.PORT;
  delete process.env.DASHBOARD_URL;
}

function eventStoreLayerFor(appendedEvents: Record<string, unknown>[]) {
  return Layer.succeed(EventStoreService, {
    append: (event: Record<string, unknown>) => Effect.sync(() => {
      appendedEvents.push(event);
      return appendedEvents.length;
    }),
    appendAsync: (event: Record<string, unknown>) => Effect.sync(() => {
      appendedEvents.push(event);
      return appendedEvents.length;
    }),
    readFrom: () => Effect.succeed([]),
    queryByType: () => Effect.succeed([]),
    getLatestSequence: Effect.succeed(0),
    streamEvents: Stream.empty,
  });
}

const postCloseOut = (issueId: string, headers: Record<string, string> = {}, body?: Record<string, unknown>) => (
  post(`/api/issues/${issueId}/close-out`, { [INTERNAL_TOKEN_HEADER]: 'test-token', ...headers }, body));

async function post(path: string, headers: Record<string, string>, body?: Record<string, unknown>) {
  const appendedEvents: Record<string, unknown>[] = [];
  const eventStoreLayer = eventStoreLayerFor(appendedEvents);

  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }));

  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(issuesRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)
      ).pipe(Effect.provide(Layer.mergeAll(eventStoreLayer, Layer.succeed(LinearClient, {} as never), Layer.succeed(IssueLifecycle, {} as never)))),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text), appendedEvents };
}

async function postBulkCloseOut(headers: Record<string, string> = {}) {
  const appendedEvents: Record<string, unknown>[] = [];
  const eventStoreLayer = eventStoreLayerFor(appendedEvents);
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/issues/bulk-close-out', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ issueIds: ['PAN-1190'] }),
  }));

  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(issuesRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)
      ).pipe(Effect.provide(eventStoreLayer)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text), appendedEvents };
}

afterEach(() => {
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_SESSION_TOKEN;
  delete process.env.OVERDECK_DASHBOARD_CSRF_TOKEN;
  delete process.env.OVERDECK_TRUSTED_ORIGINS;
  restoreEnv('API_PORT', originalApiPort);
  restoreEnv('PORT', originalPort);
  restoreEnv('DASHBOARD_URL', originalDashboardUrl);
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetTrustedOriginsForTests();
});

describe('POST /api/issues/:id/close-out', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
    process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = 'test-browser-session-token';
    process.env.OVERDECK_DASHBOARD_CSRF_TOKEN = 'test-csrf-token';
    // The token file wins over env (PAN-4628); delete any file a sibling
    // test in this worker's shared OVERDECK_HOME left behind.
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    delete process.env.OVERDECK_TRUSTED_ORIGINS;
    pinDefaultDashboardOrigin();
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
    resolveProjectFromIssueMock.mockReturnValue({
      projectName: 'overdeck',
      projectPath: '/tmp/overdeck',
    });
    resolveGitHubIssueMock.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 1190,
    });
    issueDataServiceMock.getIssueSource.mockReturnValue('github');
    issueDataServiceMock.getIssues.mockReturnValue([
      {
        identifier: 'PAN-1190',
        status: 'Verifying on Main',
        state: 'verifying_on_main',
        canonicalStatus: 'verifying_on_main',
        labels: ['bug', 'verifying-on-main', 'needs-close-out'],
      },
    ]);
    issueDataServiceMock.invalidateTracker.mockResolvedValue(undefined);
    // PAN-1249: closeOut returns Effect<WorkflowResult>, not Promise.
    closeOutMock.mockReturnValue(Effect.succeed({
      workflow: 'close-out',
      issueId: 'PAN-1190',
      success: true,
      steps: [
        { step: 'close-out:verify-merged', success: true, details: ['Branch already cleaned up (squash-merged)'] },
        { step: 'close-out:vbrief-completed', success: true },
        { step: 'close-issue:github', success: true },
      ],
      duration: 12,
    }));
  });

  it('returns a successful WorkflowResult and marks a verifying-on-main issue done', async () => {
    const result = await postCloseOut('PAN-1190');

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      workflow: 'close-out',
      issueId: 'PAN-1190',
      success: true,
    });
    expect(closeOutMock).toHaveBeenCalledWith({
      issueId: 'PAN-1190',
      projectName: 'overdeck',
      projectPath: '/tmp/overdeck',
      github: { owner: 'eltmon', repo: 'overdeck', number: 1190 },
    }, { dodAcceptedRows: [], dodAcceptedBy: 'dashboard-operator' });
    expect(issueDataServiceMock.patchIssue).toHaveBeenCalledWith('PAN-1190', {
      status: 'Done',
      state: 'done',
      canonicalStatus: 'done',
      targetCanonicalState: 'done',
      completedAt: expect.any(String),
      labels: ['bug', 'closed-out'],
    });
    expect(result.appendedEvents).toEqual([
      expect.objectContaining({
        type: 'issue.statusChanged',
        payload: {
          issueId: 'PAN-1190',
          status: 'Done',
          state: 'done',
          canonicalStatus: 'done',
          labels: ['bug', 'closed-out'],
        },
      }),
    ]);
  });

  it('uses trusted server attribution for accepted rows', async () => {
    const result = await postCloseOut('PAN-1190', {}, { acceptedRows: ['deploy'], acceptedBy: 'operator' });
    expect(result.status).toBe(200);
    expect(closeOutMock).toHaveBeenCalledWith(expect.anything(), {
      dodAcceptedRows: ['deploy'],
      dodAcceptedBy: 'dashboard-operator',
    });
  });

  it('rejects invalid accepted row ids with the valid list', async () => {
    const result = await postCloseOut('PAN-1190', {}, { acceptedRows: ['teardown'] });
    expect(result.status).toBe(400);
    expect(result.body.error).toContain('Invalid acceptedRows');
    expect(result.body.validRows).toContain('deploy');
    expect(closeOutMock).not.toHaveBeenCalled();
  });

  it('returns gate rows and misses in the 422 payload', async () => {
    closeOutMock.mockReturnValueOnce(Effect.succeed({
      workflow: 'close-out', issueId: 'PAN-1190', success: false, duration: 2,
      steps: [{ step: 'close-out:dod-gate', success: false, skipped: false, error: 'blocked' }],
      dodGate: {
        passed: false, misses: ['deploy'], accepted: [],
        rows: [{ id: 'deploy', num: 7, title: 'Deployed', expected: 'live build includes merge', observed: 'server stale', status: 'miss' }],
      },
    }));
    const result = await postCloseOut('PAN-1190');
    expect(result.status).toBe(422);
    expect(result.body.dodGate).toMatchObject({ misses: ['deploy'] });
    expect(result.body.dodGate.rows[0]).toMatchObject({ id: 'deploy', observed: 'server stale', status: 'miss' });
  });

  it('returns a successful no-op when close-out is repeated', async () => {
    const cachedIssue = {
      identifier: 'PAN-1190',
      status: 'Verifying on Main',
      state: 'verifying_on_main',
      canonicalStatus: 'verifying_on_main',
      labels: ['bug', 'verifying-on-main', 'needs-close-out'],
    };
    issueDataServiceMock.getIssues.mockReturnValue([cachedIssue]);
    issueDataServiceMock.patchIssue.mockImplementation((_id: string, patch: Record<string, unknown>) => {
      Object.assign(cachedIssue, patch);
    });

    const first = await postCloseOut('PAN-1190');
    const second = await postCloseOut('PAN-1190');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      workflow: 'close-out',
      issueId: 'PAN-1190',
      success: true,
      steps: [{ step: 'close-out:idempotent', success: true, skipped: true }],
    });
    expect(closeOutMock).toHaveBeenCalledOnce();
  });

  it('PAN-6926: preserves an existing completedAt instead of overwriting it', async () => {
    issueDataServiceMock.getIssues.mockReturnValue([
      {
        identifier: 'PAN-1190',
        status: 'Verifying on Main',
        state: 'verifying_on_main',
        canonicalStatus: 'verifying_on_main',
        labels: ['bug', 'verifying-on-main', 'needs-close-out'],
        completedAt: '2026-12-01T00:00:00.000Z',
      },
    ]);

    const result = await postCloseOut('PAN-1190');

    expect(result.status).toBe(200);
    expect(issueDataServiceMock.patchIssue).toHaveBeenCalledWith('PAN-1190', expect.objectContaining({
      completedAt: '2026-12-01T00:00:00.000Z',
    }));
  });

  it('PAN-6929: reads the stored row from the full view, so a backlog/canceled row keeps its completedAt and labels', async () => {
    // The mock must depend on the option: a plain mockReturnValue would pass on the old code too.
    const row = { identifier: 'PAN-1190', status: 'Shipped', labels: ['bug', 'in-review'], completedAt: '2026-12-01T00:00:00.000Z' };
    issueDataServiceMock.getIssues.mockImplementation((options?: { cycle?: string }) => (options?.cycle === 'all' ? [row] : []));

    const result = await postCloseOut('PAN-1190');

    expect(result.status).toBe(200);
    expect(issueDataServiceMock.patchIssue).toHaveBeenCalledWith('PAN-1190', expect.objectContaining({
      completedAt: '2026-12-01T00:00:00.000Z',
      labels: ['bug', 'closed-out'],
    }));
    expect(result.appendedEvents).toEqual([
      expect.objectContaining({
        type: 'issue.statusChanged',
        payload: expect.objectContaining({ labels: ['bug', 'closed-out'] }),
      }),
    ]);
  });

  it('PAN-6926: the close-out patch, merged over the child row, makes epicProgressByIssue count it closed', async () => {
    const { epicProgressByIssue } = await import('../../services/epic-progress.js');

    await postCloseOut('PAN-1190');

    const patch = issueDataServiceMock.patchIssue.mock.calls[0][1] as Record<string, unknown>;
    const childRow = { identifier: 'PAN-1190', source: 'github', completedAt: null, ...patch };
    const epicRow = { identifier: 'PAN-1', source: 'github', labels: ['epic'], description: '- #1190' };

    expect(epicProgressByIssue([epicRow, childRow]).get('PAN-1')).toEqual({ childTotal: 1, childDone: 1, lastChildClosedAt: patch.completedAt });
  });

  it('PAN-7501: a close-out and the end of a planning open the event of their issue', async () => {
    const seen: string[] = [];
    const note = () => { const event = currentGitHubEvent(); seen.push(event ? `${event.kind} ${event.subject}` : 'none'); };
    const closed = closeOutMock();
    closeOutMock.mockImplementation(() => Effect.sync(note).pipe(Effect.andThen(closed)));
    await postCloseOut('PAN-1190');
    completePlanningMock.mockImplementation(async () => { note(); return HttpServerResponse.jsonUnsafe({}); });
    await post('/api/issues/PAN-1190/complete-planning', { [INTERNAL_TOKEN_HEADER]: 'test-token' });
    expect(seen).toEqual(['close-out PAN-1190', 'planning PAN-1190']);
  });

  it('allows cookie-authenticated dashboard requests with exact trusted origin and CSRF token', async () => {
    const result = await postCloseOut('PAN-1190', {
      [INTERNAL_TOKEN_HEADER]: '',
      cookie: `${DASHBOARD_SESSION_COOKIE}=test-browser-session-token`,
      origin: 'http://localhost:3011',
      [DASHBOARD_CSRF_HEADER]: dashboardCsrfToken(),
    });

    expect(result.status).toBe(200);
    expect(closeOutMock).toHaveBeenCalledOnce();
  });

  it('rejects cookie-authenticated close-out requests from same-site workspace origins', async () => {
    const result = await postCloseOut('PAN-1190', {
      [INTERNAL_TOKEN_HEADER]: '',
      cookie: `${DASHBOARD_SESSION_COOKIE}=test-browser-session-token`,
      origin: 'http://api-feature-pan-1190.overdeck.localhost:3011',
      [DASHBOARD_CSRF_HEADER]: dashboardCsrfToken(),
    });

    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: 'Invalid origin' });
    expect(closeOutMock).not.toHaveBeenCalled();
  });

  it('rejects cookie-authenticated close-out requests without a CSRF token', async () => {
    const result = await postCloseOut('PAN-1190', {
      [INTERNAL_TOKEN_HEADER]: '',
      cookie: `${DASHBOARD_SESSION_COOKIE}=test-browser-session-token`,
      origin: 'http://localhost:3011',
    });

    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: 'Invalid CSRF token' });
    expect(closeOutMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/issues/bulk-close-out', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // PAN-6929: a probe that cannot answer counts as a live agent and skips the issue.
    isAliveMock.mockResolvedValue({ alive: false, reason: 'no-session' });
    fetchIssuePullRequestMock.mockResolvedValue({ issueId: 'PAN-1190', pr: null });
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-token';
    process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = 'test-browser-session-token';
    process.env.OVERDECK_DASHBOARD_CSRF_TOKEN = 'test-csrf-token';
    // The token file wins over env (PAN-4628); delete any file a sibling
    // test in this worker's shared OVERDECK_HOME left behind.
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true });
    delete process.env.OVERDECK_TRUSTED_ORIGINS;
    pinDefaultDashboardOrigin();
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetTrustedOriginsForTests();
  });

  it('rejects requests without dashboard authorization', async () => {
    const result = await postBulkCloseOut();

    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: 'unauthorized' });
    expect(closeOutMock).not.toHaveBeenCalled();
  });

  it('rejects cookie-authenticated bulk close-out from untrusted same-site origins', async () => {
    const result = await postBulkCloseOut({
      cookie: `${DASHBOARD_SESSION_COOKIE}=test-browser-session-token`,
      origin: 'http://feature-pan-1190.overdeck.localhost:3011',
      [DASHBOARD_CSRF_HEADER]: dashboardCsrfToken(),
    });

    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: 'Invalid origin' });
    expect(closeOutMock).not.toHaveBeenCalled();
  });

  it('PAN-6926: a successful bulk close-out patches the cache with completedAt', async () => {
    resolveProjectFromIssueMock.mockReturnValue({
      projectName: 'overdeck',
      projectPath: '/tmp/overdeck',
    });
    resolveGitHubIssueMock.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 1190,
    });
    issueDataServiceMock.getIssueSource.mockReturnValue('github');
    issueDataServiceMock.getIssues.mockReturnValue([
      {
        identifier: 'PAN-1190',
        status: 'Verifying on Main',
        state: 'verifying_on_main',
        canonicalStatus: 'verifying_on_main',
        labels: ['bug', 'verifying-on-main', 'needs-close-out'],
      },
    ]);
    issueDataServiceMock.invalidateTracker.mockResolvedValue(undefined);
    closeOutMock.mockReturnValue(Effect.succeed({
      workflow: 'close-out',
      issueId: 'PAN-1190',
      success: true,
      steps: [
        { step: 'close-out:verify-merged', success: true, details: ['Branch already cleaned up (squash-merged)'] },
        { step: 'close-out:vbrief-completed', success: true },
        { step: 'close-issue:github', success: true },
      ],
      duration: 12,
    }));

    const result = await postBulkCloseOut({ [INTERNAL_TOKEN_HEADER]: 'test-token' });

    expect(result.status).toBe(200);
    expect(issueDataServiceMock.patchIssue).toHaveBeenCalledWith('PAN-1190', expect.objectContaining({
      completedAt: expect.any(String),
    }));
    expect(isAliveMock.mock.calls.map(([agentId]) => agentId)).toEqual(['agent-pan-1190', 'planning-pan-1190']);
    expect(closeOutMock).toHaveBeenCalledOnce();
  });

  it('PAN-6926: a failed bulk close-out result never patches the cache', async () => {
    resolveProjectFromIssueMock.mockReturnValue({
      projectName: 'overdeck',
      projectPath: '/tmp/overdeck',
    });
    resolveGitHubIssueMock.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 1190,
    });
    issueDataServiceMock.getIssueSource.mockReturnValue('github');
    issueDataServiceMock.getIssues.mockReturnValue([
      {
        identifier: 'PAN-1190',
        status: 'Verifying on Main',
        state: 'verifying_on_main',
        canonicalStatus: 'verifying_on_main',
        labels: ['bug', 'verifying-on-main', 'needs-close-out'],
      },
    ]);
    issueDataServiceMock.invalidateTracker.mockResolvedValue(undefined);
    closeOutMock.mockReturnValue(Effect.succeed({
      workflow: 'close-out',
      issueId: 'PAN-1190',
      success: false,
      steps: [{ step: 'close-out:dod-gate', success: false, skipped: false, error: 'blocked' }],
      duration: 2,
    }));

    const result = await postBulkCloseOut({ [INTERNAL_TOKEN_HEADER]: 'test-token' });

    expect(result.status).toBe(200);
    expect(issueDataServiceMock.patchIssue).not.toHaveBeenCalled();
    expect(isAliveMock.mock.calls.map(([agentId]) => agentId)).toEqual(['agent-pan-1190', 'planning-pan-1190']);
    expect(closeOutMock).toHaveBeenCalledOnce();
    expect(result.body.results).toEqual([{ issueId: 'PAN-1190', success: false, error: 'blocked', skipped: false }]);
  });

  it('PAN-6929: reads the stored row from the full view, so a backlog/canceled row keeps its completedAt and labels', async () => {
    resolveProjectFromIssueMock.mockReturnValue({
      projectName: 'overdeck',
      projectPath: '/tmp/overdeck',
    });
    resolveGitHubIssueMock.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 1190,
    });
    issueDataServiceMock.getIssueSource.mockReturnValue('github');
    // The mock must depend on the option: a plain mockReturnValue would pass on the old code too.
    const row = { identifier: 'PAN-1190', status: 'Shipped', labels: ['bug', 'in-review'], completedAt: '2026-12-01T00:00:00.000Z' };
    issueDataServiceMock.getIssues.mockImplementation((options?: { cycle?: string }) => (options?.cycle === 'all' ? [row] : []));
    issueDataServiceMock.invalidateTracker.mockResolvedValue(undefined);
    closeOutMock.mockReturnValue(Effect.succeed({
      workflow: 'close-out',
      issueId: 'PAN-1190',
      success: true,
      steps: [
        { step: 'close-out:verify-merged', success: true, details: ['Branch already cleaned up (squash-merged)'] },
        { step: 'close-out:vbrief-completed', success: true },
        { step: 'close-issue:github', success: true },
      ],
      duration: 12,
    }));

    const result = await postBulkCloseOut({ [INTERNAL_TOKEN_HEADER]: 'test-token' });

    expect(result.status).toBe(200);
    expect(issueDataServiceMock.patchIssue).toHaveBeenCalledWith('PAN-1190', expect.objectContaining({
      completedAt: '2026-12-01T00:00:00.000Z',
      labels: ['bug', 'closed-out'],
    }));
    expect(result.appendedEvents).toEqual([
      expect.objectContaining({
        type: 'issue.statusChanged',
        payload: expect.objectContaining({ labels: ['bug', 'closed-out'] }),
      }),
    ]);
  });
});
