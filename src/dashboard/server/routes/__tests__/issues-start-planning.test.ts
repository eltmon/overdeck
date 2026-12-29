import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { eventually } from '../../../../../tests/helpers/eventually.js';

/**
 * Waits until `check()` holds. The real fs.readFile() in the file-first auth check (PAN-4628) needs
 * a varying number of real turns on a loaded host, so there is no turn count: the test's own timeout
 * is the only bound. The fake clock (and Effect's faked setImmediate scheduler) is left alone (PAN-6939).
 */
async function waitForRealCondition(check: () => boolean): Promise<void> {
  await eventually(() => expect(check()).toBe(true), { advanceFakeTimers: false });
}

// PAN-3917 W6: the record plane is deleted by W3; these route trees still reach
// it transitively (config-yaml → tier-table → record, workspaces/resolver →
// overdeck/infra → record). Stub the chain entry so the route under test loads.

const {
  issueDataServiceMock,
  mockResolveProjectFromIssue,
  mockResolveGitHubIssue,
  mockListSessionNames,
  mockSaveAgentStateSync,
  mockSpawnPlanningSession,
  mockTransitionTo,
  mockAddLabel,
  mockGitHubGetIssue,
  mockGitHubGetComments,
} = vi.hoisted(() => ({
  issueDataServiceMock: {
    getIssueSource: vi.fn(),
    getIssues: vi.fn(),
    patchIssue: vi.fn(),
    invalidateTracker: vi.fn(),
  },
  mockResolveProjectFromIssue: vi.fn(),
  mockResolveGitHubIssue: vi.fn(),
  mockListSessionNames: vi.fn(),
  mockSaveAgentStateSync: vi.fn(),
  mockSpawnPlanningSession: vi.fn(),
  mockTransitionTo: vi.fn(),
  mockAddLabel: vi.fn(),
  mockGitHubGetIssue: vi.fn(),
  mockGitHubGetComments: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  exec: vi.fn(),
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('node:util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:util')>();
  return {
    ...actual,
    promisify: () => vi.fn().mockResolvedValue({ stdout: '[]', stderr: '' }),
  };
});

vi.mock('../../../../lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/projects.js')>();
  return {
    ...actual,
    resolveProjectFromIssueSync: mockResolveProjectFromIssue,
  };
});

vi.mock('../../../../lib/tracker-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/tracker-utils.js')>();
  return {
    ...actual,
    resolveGitHubIssue: mockResolveGitHubIssue,
    resolveTrackerType: () => 'github',
  };
});

vi.mock('../../services/tracker-config.js', () => ({
  getGitHubConfig: () => ({
    token: 'test-token',
    repos: [{ owner: 'eltmon', repo: 'overdeck', prefix: 'PAN' }],
  }),
  getRallyConfig: () => null,
}));

vi.mock('../../services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => issueDataServiceMock,
}));

vi.mock('../../../../lib/tmux.js', () => ({
  // PAN-3917 (W6): the backend inventory's tmux fallback reads the pane list
  // synchronously; these tests have no tmux server, so it reads as empty.
  listSessionsSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValuesSync: () => [],
  listPaneValues: async () => [],
  listSessionNames: mockListSessionNames,
  killSession: vi.fn(() => Effect.void),
  sessionExists: vi.fn(() => Effect.succeed(false)),
}));

vi.mock('../../../../lib/agents.js', () => ({
  getAgentState: vi.fn(),
  saveAgentStateSync: mockSaveAgentStateSync,
  getProviderAuthMode: vi.fn(() => Promise.resolve('api')),
  normalizeAgentId: vi.fn((id: string) => id),
}));

vi.mock('../../../../lib/activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
}));

vi.mock('../../../../lib/planning/spawn-planning-session.js', () => ({
  resolveAutoSpawnOnFinalize: vi.fn(() => 'start'),
  spawnPlanningSession: mockSpawnPlanningSession,
}));

import { issuesRouteLayer } from '../issues.js';
import { EventStoreService } from '../../services/domain-services.js';
import { IssueLifecycle } from '../../services/issue-lifecycle.js';
import { LinearClient } from '../../services/linear-client.js';
import { GitHubClient } from '../../services/github-client.js';
import { RallyClient } from '../../services/rally-client.js';
import { IssueNotFound, TrackerApiError } from '../../services/typed-errors.js';

let projectPath: string;
let originalHome: string | undefined;
let originalOverdeckHome: string | undefined;
let originalInternalToken: string | undefined;

function eventStoreLayer(appendedEvents: Record<string, unknown>[]) {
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

function routeServicesLayer(appendedEvents: Record<string, unknown>[]) {
  return Layer.mergeAll(
    eventStoreLayer(appendedEvents),
    Layer.succeed(IssueLifecycle, {
      transitionTo: mockTransitionTo,
      addLabel: mockAddLabel,
      removeLabel: vi.fn(),
      close: vi.fn(),
    }),
    Layer.succeed(LinearClient, {
      getIssue: vi.fn(),
      getTeamStates: vi.fn(),
      updateState: vi.fn(),
      addComment: vi.fn(),
      findOrCreateLabel: vi.fn(),
      addLabel: vi.fn(),
      removeLabel: vi.fn(),
    }),
    Layer.succeed(GitHubClient, {
      getIssue: mockGitHubGetIssue,
      getComments: mockGitHubGetComments,
      closeIssue: vi.fn(),
      reopenIssue: vi.fn(),
      addLabel: vi.fn(),
      removeLabel: vi.fn(),
      ensureLabel: vi.fn(),
      addComment: vi.fn(),
    }),
    Layer.succeed(RallyClient, {
      getIssue: vi.fn(),
      getChildIssues: vi.fn(),
      getTeamStates: vi.fn(),
      updateState: vi.fn(),
      addComment: vi.fn(),
      addLabel: vi.fn(),
      removeLabel: vi.fn(),
    }),
  );
}

/** Runs the route until it answers; `abort` is the client that leaves. */
function runStartPlanning(
  issueId: string,
  appendedEvents: Record<string, unknown>[],
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  abort?: AbortSignal,
) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/issues/${issueId}/start-planning`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ auto: true, autoStart: true, ...body }),
  }));

  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(issuesRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)
      ).pipe(Effect.provide(routeServicesLayer(appendedEvents))),
    ),
    { signal: abort },
  );
}

async function postStartPlanning(
  issueId: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const appendedEvents: Record<string, unknown>[] = [];
  const response = await runStartPlanning(issueId, appendedEvents, body, headers);
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text), appendedEvents };
}

describe('POST /api/issues/:id/start-planning', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    projectPath = await mkdtemp(join(tmpdir(), 'pan-start-planning-'));
    originalHome = process.env.HOME;
    originalOverdeckHome = process.env.OVERDECK_HOME;
    originalInternalToken = process.env.OVERDECK_INTERNAL_TOKEN;
    process.env.HOME = projectPath;
    process.env.OVERDECK_HOME = join(projectPath, '.overdeck');
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-internal-token';
    mockResolveProjectFromIssue.mockReturnValue({
      projectKey: 'overdeck',
      projectName: 'Overdeck',
      projectPath,
      linearTeam: 'PAN',
    });
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      prefix: 'PAN',
      number: 1993,
    });
    mockListSessionNames.mockReturnValue(Effect.succeed([]));
    mockGitHubGetComments.mockReturnValue(Effect.succeed([]));
    mockTransitionTo.mockReturnValue(Effect.void);
    mockAddLabel.mockReturnValue(Effect.void);
    mockSpawnPlanningSession.mockResolvedValue({ success: true, sessionName: 'planning-pan-1993' });
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalOverdeckHome === undefined) {
      delete process.env.OVERDECK_HOME;
    } else {
      process.env.OVERDECK_HOME = originalOverdeckHome;
    }
    if (originalInternalToken === undefined) delete process.env.OVERDECK_INTERNAL_TOKEN;
    else process.env.OVERDECK_INTERNAL_TOKEN = originalInternalToken;
    if (projectPath) await rm(projectPath, { recursive: true, force: true });
  });

  it('retries transient GitHub 404s before starting planning', async () => {
    mockGitHubGetIssue
      .mockReturnValueOnce(Effect.fail(new IssueNotFound({ id: 'PAN-1993' })))
      .mockReturnValueOnce(Effect.fail(new IssueNotFound({ id: 'PAN-1993' })))
      .mockReturnValueOnce(Effect.succeed({
        number: 1993,
        title: 'Planning race',
        body: 'Retry propagation lag.',
        state: 'open',
        labels: [],
        htmlUrl: 'https://github.com/eltmon/overdeck/issues/1993',
      }));

    const resultPromise = postStartPlanning('PAN-1993');
    // Let the real event loop's poll phase complete the auth check's real
    // fs.readFile() (PAN-4628) before advancing the fake clock — advancing
    // fake timers alone never yields to pending real I/O. Wait for the
    // actual signal (the first GitHub call) rather than a fixed tick count.
    await waitForRealCondition(() => mockGitHubGetIssue.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(500);
    const result = await resultPromise;

    expect(result.status).toBe(200);
    expect(mockGitHubGetIssue).toHaveBeenCalledTimes(3);
    expect(mockGitHubGetIssue).toHaveBeenNthCalledWith(1, 'eltmon', 'overdeck', 1993);
    expect(mockGitHubGetIssue).toHaveBeenNthCalledWith(3, 'eltmon', 'overdeck', 1993);
    expect(mockSaveAgentStateSync).toHaveBeenCalledWith(expect.objectContaining({
      id: 'planning-pan-1993',
      issueId: 'PAN-1993',
      role: 'plan',
      startedBy: 'operator:dashboard',
    }));
    expect(mockSpawnPlanningSession).toHaveBeenCalledWith(expect.objectContaining({
      startedBy: 'operator:dashboard',
    }));
  }, 20_000);

  it('ignores browser-supplied planning provenance', async () => {
    mockGitHubGetIssue.mockReturnValue(Effect.succeed({
      number: 1993,
      title: 'Planning provenance',
      body: 'Browser callers cannot select internal origins.',
      state: 'open',
      labels: [],
      htmlUrl: 'https://github.com/eltmon/overdeck/issues/1993',
    }));

    await postStartPlanning('PAN-1993', { startedBy: 'flywheel:forged' });

    expect(mockSpawnPlanningSession).toHaveBeenCalledWith(expect.objectContaining({
      startedBy: 'operator:dashboard',
    }));
  });

  it('preserves allowlisted planning provenance for internal callers', async () => {
    mockGitHubGetIssue.mockReturnValue(Effect.succeed({
      number: 1993,
      title: 'Planning provenance',
      body: 'CLI caller is authenticated by the internal token.',
      state: 'open',
      labels: [],
      htmlUrl: 'https://github.com/eltmon/overdeck/issues/1993',
    }));

    await postStartPlanning(
      'PAN-1993',
      { startedBy: 'operator:cli:pan-start' },
      { 'x-overdeck-internal-token': 'test-internal-token' },
    );

    expect(mockSpawnPlanningSession).toHaveBeenCalledWith(expect.objectContaining({
      startedBy: 'operator:cli:pan-start',
    }));
  });

  it('forwards an explicit workModel to spawnPlanningSession (PAN-3022)', async () => {
    mockGitHubGetIssue.mockReturnValue(Effect.succeed({
      number: 1993,
      title: 'Work model threading',
      body: 'Operator picked a work model at planning start.',
      state: 'open',
      labels: [],
      htmlUrl: 'https://github.com/eltmon/overdeck/issues/1993',
    }));

    await postStartPlanning('PAN-1993', { workModel: 'k3' });

    expect(mockSpawnPlanningSession).toHaveBeenCalledWith(expect.objectContaining({
      workModel: 'k3',
    }));
  });

  it('passes workModel undefined to spawnPlanningSession when the request omits it', async () => {
    mockGitHubGetIssue.mockReturnValue(Effect.succeed({
      number: 1993,
      title: 'Work model threading',
      body: 'No operator work model on this request.',
      state: 'open',
      labels: [],
      htmlUrl: 'https://github.com/eltmon/overdeck/issues/1993',
    }));

    await postStartPlanning('PAN-1993');

    expect(mockSpawnPlanningSession).toHaveBeenCalledWith(expect.objectContaining({
      workModel: undefined,
    }));
  });

  it('returns a descriptive error after GitHub issue fetch retries are exhausted', async () => {
    mockGitHubGetIssue.mockReturnValue(Effect.fail(new IssueNotFound({ id: 'PAN-1993' })));

    const resultPromise = postStartPlanning('PAN-1993');
    // See the comment on the equivalent line in the retry-then-succeed test.
    await waitForRealCondition(() => mockGitHubGetIssue.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(250 + 500 + 750 + 1000);
    const result = await resultPromise;

    expect(result.status).toBe(502);
    expect(result.body.error).toContain('could not fetch PAN-1993 from GitHub after 5 attempts');
    expect(mockGitHubGetIssue).toHaveBeenCalledTimes(5);
    expect(mockSpawnPlanningSession).not.toHaveBeenCalled();
  }, 20_000);

  describe('records how the start went (PAN-7978)', () => {
    const issue = { number: 1993, title: 'Start', body: '', state: 'open', labels: [], htmlUrl: 'https://github.com/eltmon/overdeck/issues/1993' };
    const starts = (events: Record<string, unknown>[]) => events.filter(({ type }) => type === 'issue.start').map(({ payload }) => payload);
    const accepted = { issueId: 'PAN-1993', step: 'plan', phase: 'accepted' };
    const ended = { issueId: 'PAN-1993', step: 'plan', phase: 'ended' };
    const failed = (reason: string) => ({ issueId: 'PAN-1993', step: 'plan', phase: 'failed', reason });

    beforeEach(() => { mockGitHubGetIssue.mockReturnValue(Effect.succeed(issue)); });

    it('as accepted before the tracker is asked, and as ended after the launch', async () => {
      const events: Record<string, unknown>[] = [];
      mockGitHubGetIssue.mockImplementation(() => { expect(starts(events)).toEqual([accepted]); return Effect.succeed(issue); });
      expect((await runStartPlanning('PAN-1993', events)).status).toBe(200);
      await waitForRealCondition(() => starts(events).length === 2);
      expect(starts(events)).toEqual([accepted, ended]);
    });

    it.each([
      ['is refused', () => Promise.resolve({ success: false, error: 'the harness is not signed in' })],
      ['throws', () => Promise.reject(new Error('the harness is not signed in'))],
    ])('as failed with the reason when the launch %s, and accepts a second start', async (_how, launch) => {
      const events: Record<string, unknown>[] = [];
      mockSpawnPlanningSession.mockImplementationOnce(launch);
      await runStartPlanning('PAN-1993', events);
      await waitForRealCondition(() => starts(events).length === 2);
      expect(starts(events)).toEqual([accepted, failed('the harness is not signed in')]);

      expect((await runStartPlanning('PAN-1993', events)).status).toBe(200);
      await waitForRealCondition(() => starts(events).length === 4);
      expect(starts(events).slice(2)).toEqual([accepted, ended]);
    });

    it('as failed when the tracker cannot be read', async () => {
      mockGitHubGetIssue.mockReturnValue(Effect.fail(new TrackerApiError({ tracker: 'github', message: 'bad gateway' })));
      const events: Record<string, unknown>[] = [];
      expect((await runStartPlanning('PAN-1993', events)).status).toBe(502);
      expect(starts(events)).toEqual([accepted, failed('bad gateway')]);
    });

    it('as failed when something breaks before the launch', async () => {
      mockSaveAgentStateSync.mockImplementationOnce(() => { throw new Error('disk full'); });
      const events: Record<string, unknown>[] = [];
      expect((await runStartPlanning('PAN-1993', events)).status).toBe(500);
      expect(starts(events)).toEqual([accepted, failed('disk full')]);
    });

    it('to its end when the client leaves before the stream begins', async () => {
      const client = new AbortController();
      const events: Record<string, unknown>[] = [];
      let answer: (value: unknown) => void = () => {};
      mockGitHubGetIssue.mockReturnValue(Effect.promise(() => new Promise((resolve) => { answer = resolve; })));
      const gone = runStartPlanning('PAN-1993', events, {}, {}, client.signal).catch(() => 'gone');
      await waitForRealCondition(() => mockGitHubGetIssue.mock.calls.length > 0);
      client.abort();
      answer(issue);
      await gone;
      await waitForRealCondition(() => starts(events).length === 2);
      expect(mockSpawnPlanningSession).toHaveBeenCalledOnce();
      expect(starts(events)).toEqual([accepted, ended]);
    });

    it('not at all when a work agent already runs', async () => {
      mockListSessionNames.mockReturnValue(Effect.succeed(['agent-pan-1993']));
      const events: Record<string, unknown>[] = [];
      expect((await runStartPlanning('PAN-1993', events)).status).toBe(409);
      expect(starts(events)).toEqual([]);
    });
  });
});
