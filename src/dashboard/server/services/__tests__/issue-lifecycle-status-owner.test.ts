// PAN-7108 (WI-3): a kept Linear or Rally ticket skips the status write, but
// issue.transitioned / issue.closed still fire — role dispatch (FR-6) depends on it.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cause, Effect, Exit, Layer } from 'effect';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../../lib/projects.js';
import { OVERDECK_HOME } from '../../../../lib/paths.js';
import type { EventStoreServiceShape } from '../domain-services.js';
import { EventStoreService } from '../domain-services.js';

async function runProgram<A, E>(effect: Effect.Effect<A, E, never>): Promise<A> {
  const exit = await Effect.runPromise(Effect.exit(effect));
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

function ok<T>(value: T): Effect.Effect<T, never> {
  return Effect.succeed(value);
}

function eventStoreCapturing(appended: Array<Record<string, unknown>>): EventStoreServiceShape {
  return {
    append: vi.fn((event: Record<string, unknown>) => {
      appended.push(event);
      return Effect.succeed(appended.length);
    }),
    appendAsync: vi.fn(),
    readFrom: vi.fn(),
    readFromBounded: vi.fn(),
    queryByType: vi.fn(),
    queryByTypeSince: vi.fn(),
    getLatestSequence: Effect.succeed(0),
    streamEvents: undefined as unknown as EventStoreServiceShape['streamEvents'],
  };
}

const mockLinearUpdateState = vi.fn();
const mockRallyUpdateState = vi.fn();

async function makeTestLayer(appended: Array<Record<string, unknown>>) {
  const { LinearClient } = await import('../linear-client.js');
  const { GitHubClient } = await import('../github-client.js');
  const { RallyClient } = await import('../rally-client.js');
  const { IssueLifecycleLive } = await import('../issue-lifecycle.js');

  const linearLayer = Layer.succeed(LinearClient, {
    getIssue: vi.fn(() => ok({ id: 'uuid-linear', identifier: 'KEP-1', team: { id: 'team-1', key: 'KEP' } })),
    getTeamStates: vi.fn(() => ok([
      { id: 'state-inprogress', name: 'In Progress', type: 'started' },
      { id: 'state-done', name: 'Done', type: 'completed' },
    ])),
    updateState: mockLinearUpdateState,
    addComment: vi.fn(),
    getComments: vi.fn(),
    findOrCreateLabel: vi.fn(),
    addLabel: vi.fn(),
    removeLabel: vi.fn(),
  });

  const githubLayer = Layer.succeed(GitHubClient, {
    getIssue: vi.fn(),
    addLabel: vi.fn(),
    removeLabel: vi.fn(),
    closeIssue: vi.fn(),
    reopenIssue: vi.fn(),
    ensureLabel: vi.fn(),
    addComment: vi.fn(),
    getComments: vi.fn(),
  });

  const rallyLayer = Layer.succeed(RallyClient, {
    getIssue: vi.fn(),
    getChildIssues: vi.fn(),
    updateState: mockRallyUpdateState.mockReturnValue(ok(undefined)),
    addComment: vi.fn(),
  });

  // EventStoreService is looked up lazily inside transitionTo/close, not at layer
  // build time, so it must be merged into the final context rather than fed in
  // through Layer.provide (which would be consumed while building IssueLifecycleLive
  // and never reach the later lookup).
  const eventStoreLayer = Layer.succeed(EventStoreService, eventStoreCapturing(appended));
  const issueLifecycleLayer = IssueLifecycleLive.pipe(
    Layer.provide(linearLayer),
    Layer.provide(githubLayer),
    Layer.provide(rallyLayer),
  );

  return Layer.merge(issueLifecycleLayer, eventStoreLayer);
}

function writeProjects(yaml: string) {
  writeFileSync(PROJECTS_CONFIG_FILE, yaml, 'utf-8');
}

describe('IssueLifecycle status_owner: tracker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mkdirSync(OVERDECK_HOME, { recursive: true });
    saveProjectsConfig({ projects: {} });
    mockLinearUpdateState.mockReturnValue(ok(undefined));
  });

  afterEach(() => {
    rmSync(PROJECTS_CONFIG_FILE, { force: true });
  });

  it('skips updateState and still appends issue.transitioned for a kept Linear ticket', async () => {
    writeProjects(`
projects:
  keptLinear:
    name: Kept Linear
    path: /p/kept-linear
    tracker: linear
    issue_prefix: KEP
    status_owner: tracker
`);
    const appended: Array<Record<string, unknown>> = [];
    const layer = await makeTestLayer(appended);
    const { IssueLifecycle } = await import('../issue-lifecycle.js');

    const program = Effect.gen(function* () {
      const lifecycle = yield* IssueLifecycle;
      yield* lifecycle.transitionTo('KEP-1', 'in_progress');
    }).pipe(Effect.provide(layer));

    await runProgram(program);

    expect(mockLinearUpdateState).not.toHaveBeenCalled();
    expect(appended).toEqual([
      expect.objectContaining({
        type: 'issue.transitioned',
        payload: { issueId: 'KEP-1', state: 'in_progress' },
      }),
    ]);
  });

  it('calls updateState and appends issue.transitioned when status_owner is unset', async () => {
    writeProjects(`
projects:
  openLinear:
    name: Open Linear
    path: /p/open-linear
    tracker: linear
    issue_prefix: OPN
`);
    const appended: Array<Record<string, unknown>> = [];
    const layer = await makeTestLayer(appended);
    const { IssueLifecycle } = await import('../issue-lifecycle.js');

    const program = Effect.gen(function* () {
      const lifecycle = yield* IssueLifecycle;
      yield* lifecycle.transitionTo('OPN-1', 'in_progress');
    }).pipe(Effect.provide(layer));

    await runProgram(program);

    expect(mockLinearUpdateState).toHaveBeenCalledTimes(1);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ type: 'issue.transitioned' });
  });

  it('skips Rally updateState and still appends issue.closed for a kept Rally ticket', async () => {
    writeProjects(`
projects:
  keptRally:
    name: Kept Rally
    path: /p/kept-rally
    tracker: rally
    issue_prefix: US
    rally_project: /project/822404704163
    status_owner: tracker
`);
    const appended: Array<Record<string, unknown>> = [];
    const layer = await makeTestLayer(appended);
    const { IssueLifecycle } = await import('../issue-lifecycle.js');

    const program = Effect.gen(function* () {
      const lifecycle = yield* IssueLifecycle;
      yield* lifecycle.close('US1234');
    }).pipe(Effect.provide(layer));

    await runProgram(program);

    expect(mockRallyUpdateState).not.toHaveBeenCalled();
    expect(appended).toEqual([
      expect.objectContaining({ type: 'issue.closed', payload: { issueId: 'US1234' } }),
    ]);
  });
});
