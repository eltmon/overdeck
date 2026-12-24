/**
 * PAN-7108 (WI-19): proof that no lifecycle step writes a kept ticket's
 * status, and that the same step still writes it when the setting is unset.
 *
 * Fakes sit at the tracker client boundary only — JiraTracker.prototype and
 * RallyTracker.prototype are spied directly (both are constructed fresh by
 * the real factories on every call); @linear/sdk is replaced with one fake
 * client reused by every Linear code path. `status-owner.ts`, `projects.js`
 * and `tracker-utils.js` are never mocked: trackerOwnsStatus runs for real
 * against the real-ish projects.yaml fixture below, so a site that bypasses
 * the policy is caught the same way a real misconfiguration would be.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';

import { JiraTracker } from '../../../../src/lib/tracker/jira.js';
import { RallyTracker } from '../../../../src/lib/tracker/rally.js';
import { saveProjectsConfig, type ProjectConfig } from '../../../../src/lib/projects.js';
import { loadConfigSync, saveConfig } from '../../../../src/lib/config.js';
import { OVERDECK_HOME } from '../../../../src/lib/paths.js';
import type { LifecycleContext } from '../../../../src/lib/lifecycle/types.js';

// ─── A single reusable Linear node ─────────────────────────────────────────
// PAN-7108: every entry point's Linear write ends up calling one of
// client.updateIssue(id, patch), node.update(patch), or node's team/state
// reads en route to one of those. One node, reused everywhere, keeps the
// fake's shape consistent with every call site this file exercises.
//
// Everything the vi.mock('@linear/sdk', ...) factory below touches must live
// in this vi.hoisted block: static imports (including the transitive ones
// that pull in @linear/sdk) are hoisted above this file's own top-level
// `const`/`function` declarations, so the factory can run before an
// ordinary module-scope binding would exist.
const linearFixture = vi.hoisted(() => {
  const STATES = [
    { id: 'state-todo', name: 'Todo', type: 'unstarted', position: 0 },
    { id: 'state-inprogress', name: 'In Progress', type: 'started', position: 1 },
    { id: 'state-inreview', name: 'In Review', type: 'started', position: 2 },
    { id: 'state-done', name: 'Done', type: 'completed', position: 3 },
    { id: 'state-canceled', name: 'Canceled', type: 'canceled', position: 4 },
  ];

  const calls = {
    updateIssue: [] as unknown[],
    nodeUpdate: [] as unknown[],
    createComment: [] as unknown[],
  };

  function makeLinearNode(identifier: string) {
    return {
      id: `uuid-${identifier}`,
      identifier,
      title: 'Title',
      description: '',
      url: `https://linear.app/x/issue/${identifier}`,
      priority: 0,
      // Todo, not In Progress — several write sites no-op when the target
      // state is already the current one (issue-lifecycle.ts's
      // transitionTo), and every target this file transitions to differs from Todo.
      state: Promise.resolve(STATES[0]),
      team: Promise.resolve({ id: 'team-1', key: identifier.split('-')[0], states: async () => ({ nodes: STATES }) }),
      labels: async () => ({ nodes: [] }),
      comments: async () => ({ nodes: [] }),
      update: async (patch: unknown) => { calls.nodeUpdate.push({ identifier, patch }); },
    };
  }

  return { STATES, calls, makeLinearNode };
});
const linearCalls = linearFixture.calls;

vi.mock('@linear/sdk', () => ({
  LinearClient: vi.fn().mockImplementation(function () {
    const { STATES, calls, makeLinearNode } = linearFixture;
    return {
      searchIssues: async (query: string) => ({ nodes: [makeLinearNode(String(query).toUpperCase())] }),
      issue: async (id: string) => makeLinearNode(String(id).startsWith('uuid-') ? String(id).slice(5) : 'LIN-1'),
      issues: async () => ({ nodes: [makeLinearNode('LIN-1')] }),
      team: async () => ({ states: async () => ({ nodes: STATES }) }),
      updateIssue: async (id: string, patch: unknown) => { calls.updateIssue.push({ id, patch }); },
      createComment: async (args: unknown) => { calls.createComment.push(args); },
      issueLabels: async () => ({ nodes: [] }),
      createIssueLabel: async () => ({ issueLabel: Promise.resolve({ id: 'label-1' }) }),
      client: { rawRequest: async () => ({ data: { issue: { id: 'uuid-LIN-1', team: { states: { nodes: STATES } } } } }) },
    };
  }),
}));

// Imports that reach @linear/sdk transitively must come after the mock above.
import { transitionIssueToInProgress } from '../../../../src/lib/agents/spawn-prep.js';
import { markInProgress } from '../../../../src/cli/commands/start-remote.js';
import { updateJiraToInReview } from '../../../../src/cli/commands/done-jira.js';
import { updateLinearToInReview } from '../../../../src/cli/commands/done.js';
import { closeIssue } from '../../../../src/lib/lifecycle/close-issue.js';
import { reopenCommand } from '../../../../src/cli/commands/reopen.js';
import { __testInternals } from '../../../../src/lib/lifecycle/workflows.js';
import { IssueLifecycle, IssueLifecycleLive, IssueLifecycleWithClientLive } from '../../../../src/dashboard/server/services/issue-lifecycle.js';
import { LinearClient, type LinearClientShape } from '../../../../src/dashboard/server/services/linear-client.js';
import { GitHubClientOptionalLive } from '../../../../src/dashboard/server/services/github-client.js';
import { RallyClientOptionalLive } from '../../../../src/dashboard/server/services/rally-client.js';
import { Layer } from 'effect';

const jiraTransition = vi.spyOn(JiraTracker.prototype, 'transitionToCanonical');
const jiraLinkPR = vi.spyOn(JiraTracker.prototype, 'linkPR');
const jiraComment = vi.spyOn(JiraTracker.prototype, 'addComment');
const rallyTransition = vi.spyOn(RallyTracker.prototype, 'transitionIssue');

const JIRA_PROJECT: ProjectConfig = {
  name: 'Jira App', path: '/p/jira', tracker: 'jira', issue_prefix: 'JIR', jira: { site: 'https://entry-points-test.atlassian.net' },
};
const LINEAR_PROJECT: ProjectConfig = {
  name: 'Linear App', path: '/p/linear', tracker: 'linear', issue_prefix: 'LIN',
};
const RALLY_PROJECT: ProjectConfig = {
  name: 'Rally App', path: '/p/rally', tracker: 'rally', issue_prefix: 'RAL', rally_project: '/project/822404704163',
};

function registerProjects(statusOwner: 'tracker' | undefined) {
  const withOwner = (p: ProjectConfig): ProjectConfig => (statusOwner ? { ...p, status_owner: statusOwner } : { ...p });
  saveProjectsConfig({
    projects: {
      jiraApp: withOwner(JIRA_PROJECT),
      linearApp: withOwner(LINEAR_PROJECT),
      rallyApp: withOwner(RALLY_PROJECT),
    },
  });
}

function ctxFor(issueId: string, extra: Partial<LifecycleContext> = {}): LifecycleContext {
  const projectPath = issueId.startsWith('JIR') ? JIRA_PROJECT.path : issueId.startsWith('LIN') ? LINEAR_PROJECT.path : RALLY_PROJECT.path;
  return { issueId, projectPath, ...extra };
}

async function runIssueLifecycleTransitionTo(issueId: string, state: 'verifying_on_main' | 'in_progress'): Promise<void> {
  const program = Effect.gen(function* () {
    const lifecycle = yield* IssueLifecycle;
    yield* lifecycle.transitionTo(issueId, state);
  }).pipe(Effect.provide(IssueLifecycleWithClientLive));
  await Effect.runPromise(program);
}

// PAN-7108: the dashboard's LinearClientOptionalLive constructs a real
// @linear/sdk client lazily inside its own module scope (getLinearClient()),
// which this file's @linear/sdk module mock does not reach reliably through
// that path. Fake the LinearClient service directly instead, matching
// LinearClientShape, so the merge-handoff Linear row proves the same thing
// (a write call happens, or doesn't) without depending on SDK-mock plumbing.
const fakeLinearClientLayer = Layer.succeed(LinearClient, {
  getIssue: () =>
    Effect.succeed({
      id: 'uuid-LIN-1', identifier: 'LIN-1', title: 'Title', description: '', url: 'https://linear.app/x/issue/LIN-1',
      state: { id: 'state-todo', name: 'Todo' }, team: { id: 'team-1', key: 'LIN' }, labels: [], priority: 0,
    }),
  getTeamStates: () => Effect.succeed(linearFixture.STATES),
  updateState: (issueId: string, stateId: string) => Effect.sync(() => { linearCalls.updateIssue.push({ id: issueId, patch: { stateId } }); }),
  addComment: (issueId: string, body: string) => Effect.sync(() => { linearCalls.createComment.push({ issueId, body }); }),
  findOrCreateLabel: () => Effect.succeed({ id: 'label-1', name: 'x', color: '#666' }),
  addLabel: () => Effect.void,
  removeLabel: () => Effect.void,
  getComments: () => Effect.succeed([]),
} satisfies LinearClientShape);

async function runIssueLifecycleTransitionToLinear(issueId: string, state: 'verifying_on_main' | 'in_progress'): Promise<void> {
  const program = Effect.gen(function* () {
    const lifecycle = yield* IssueLifecycle;
    yield* lifecycle.transitionTo(issueId, state);
  }).pipe(
    Effect.provide(IssueLifecycleLive),
    Effect.provide(fakeLinearClientLayer),
    Effect.provide(GitHubClientOptionalLive),
    Effect.provide(RallyClientOptionalLive),
  );
  await Effect.runPromise(program);
}

beforeEach(() => {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  linearCalls.updateIssue.length = 0;
  linearCalls.nodeUpdate.length = 0;
  linearCalls.createComment.length = 0;
  jiraTransition.mockClear();
  jiraLinkPR.mockClear();
  jiraComment.mockClear();
  rallyTransition.mockClear();
  jiraTransition.mockImplementation(() => Effect.succeed({ kind: 'transitioned', message: 'moved' }));
  jiraLinkPR.mockImplementation(() => Effect.void);
  jiraComment.mockImplementation(() => Effect.succeed({ id: 'c1', body: '', author: 'bot', createdAt: new Date().toISOString() } as never));
  rallyTransition.mockImplementation(() => Effect.void);
  vi.stubEnv('LINEAR_API_KEY', 'test-linear-key');
  vi.stubEnv('RALLY_API_KEY', 'test-rally-key');
  vi.stubEnv('JIRA_API_TOKEN', 'test-jira-token');
  vi.stubEnv('JIRA_EMAIL', 'bot@example.test');
  const config = loadConfigSync();
  saveConfig({ ...config, trackers: { ...config.trackers, rally: { type: 'rally' } } });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(OVERDECK_HOME, { recursive: true, force: true });
});

const linearCallCount = () => linearCalls.updateIssue.length + linearCalls.nodeUpdate.length;

describe('status-owner-entry-points (PAN-7108)', () => {
  describe('start: transitionIssueToInProgress', () => {
    it('Jira: no call kept, a transitionToCanonical call unset', async () => {
      registerProjects('tracker');
      await transitionIssueToInProgress('JIR-1', JIRA_PROJECT.path);
      expect(jiraTransition).not.toHaveBeenCalled();

      registerProjects(undefined);
      await transitionIssueToInProgress('JIR-1', JIRA_PROJECT.path);
      expect(jiraTransition).toHaveBeenCalled();
    });

    it('Linear: no call kept, a write call unset', async () => {
      registerProjects('tracker');
      await transitionIssueToInProgress('LIN-1', LINEAR_PROJECT.path);
      expect(linearCallCount()).toBe(0);

      registerProjects(undefined);
      await transitionIssueToInProgress('LIN-1', LINEAR_PROJECT.path);
      expect(linearCallCount()).toBeGreaterThan(0);
    });

    it('Rally: no call kept, a transitionIssue call unset', async () => {
      registerProjects('tracker');
      await transitionIssueToInProgress('RAL-1', RALLY_PROJECT.path);
      expect(rallyTransition).not.toHaveBeenCalled();

      registerProjects(undefined);
      await transitionIssueToInProgress('RAL-1', RALLY_PROJECT.path);
      expect(rallyTransition).toHaveBeenCalled();
    });
  });

  describe('remote start: markInProgress (Linear only)', () => {
    it('no call kept, a write call unset', async () => {
      registerProjects('tracker');
      await markInProgress('LIN-1', undefined);
      expect(linearCallCount()).toBe(0);

      registerProjects(undefined);
      await markInProgress('LIN-1', undefined);
      expect(linearCallCount()).toBeGreaterThan(0);
    });
  });

  describe('done', () => {
    it('Jira: updateJiraToInReview links the PR, sends no transition when kept, sends one unset', async () => {
      const prUrl = 'https://github.com/o/r/pull/9';
      registerProjects('tracker');
      await updateJiraToInReview('JIR-1', [prUrl], 'note');
      expect(jiraTransition).not.toHaveBeenCalled();
      expect(jiraLinkPR).toHaveBeenCalledWith('JIR-1', prUrl); // ac3

      registerProjects(undefined);
      await updateJiraToInReview('JIR-1', [prUrl], 'note');
      expect(jiraTransition).toHaveBeenCalled();
    });

    it('Linear: updateLinearToInReview sends no write when kept, one unset', async () => {
      registerProjects('tracker');
      await updateLinearToInReview('key', 'LIN-1', 'note');
      expect(linearCallCount()).toBe(0);

      registerProjects(undefined);
      await updateLinearToInReview('key', 'LIN-1', 'note');
      expect(linearCallCount()).toBeGreaterThan(0);
    });
  });

  describe('merge handoff: IssueLifecycle.transitionTo(id, verifying_on_main)', () => {
    it('Jira: no transitionToCanonical call kept, one unset', async () => {
      registerProjects('tracker');
      await runIssueLifecycleTransitionTo('JIR-1', 'verifying_on_main');
      expect(jiraTransition).not.toHaveBeenCalled();

      registerProjects(undefined);
      await runIssueLifecycleTransitionTo('JIR-1', 'verifying_on_main');
      expect(jiraTransition).toHaveBeenCalled();
    });

    it('Linear: no write call kept, one unset', async () => {
      registerProjects('tracker');
      await runIssueLifecycleTransitionToLinear('LIN-1', 'verifying_on_main');
      expect(linearCallCount()).toBe(0);

      registerProjects(undefined);
      await runIssueLifecycleTransitionToLinear('LIN-1', 'verifying_on_main');
      expect(linearCallCount()).toBeGreaterThan(0);
    });

    it('Rally: no transitionIssue call kept, one unset', async () => {
      registerProjects('tracker');
      await runIssueLifecycleTransitionTo('RAL-1', 'verifying_on_main');
      expect(rallyTransition).not.toHaveBeenCalled();

      registerProjects(undefined);
      await runIssueLifecycleTransitionTo('RAL-1', 'verifying_on_main');
      expect(rallyTransition).toHaveBeenCalled();
    });
  });

  describe('close-out: closeIssue(ctx)', () => {
    it('Jira: with ctx.prUrl, links the PR and sends no transition kept, one unset (ac3)', async () => {
      const prUrl = 'https://github.com/o/r/pull/9';
      registerProjects('tracker');
      await Effect.runPromise(closeIssue(ctxFor('JIR-1', { prUrl })));
      expect(jiraTransition).not.toHaveBeenCalled();
      expect(jiraLinkPR).toHaveBeenCalledWith('JIR-1', prUrl); // ac3

      registerProjects(undefined);
      await Effect.runPromise(closeIssue(ctxFor('JIR-1', { prUrl })));
      expect(jiraTransition).toHaveBeenCalled();
    });

    it('Linear: no write call kept, one unset', async () => {
      registerProjects('tracker');
      await Effect.runPromise(closeIssue(ctxFor('LIN-1')));
      expect(linearCallCount()).toBe(0);

      registerProjects(undefined);
      await Effect.runPromise(closeIssue(ctxFor('LIN-1')));
      expect(linearCallCount()).toBeGreaterThan(0);
    });

    it('Rally: with ctx.rally, no transitionIssue call kept, one unset', async () => {
      const rally = { apiKey: 'test-rally-key', server: 's', workspace: 'w', project: 'p' };
      registerProjects('tracker');
      await Effect.runPromise(closeIssue(ctxFor('RAL-1', { rally })));
      expect(rallyTransition).not.toHaveBeenCalled();

      registerProjects(undefined);
      await Effect.runPromise(closeIssue(ctxFor('RAL-1', { rally })));
      expect(rallyTransition).toHaveBeenCalled();
    });
  });

  describe('reopen', () => {
    it('Jira: reopenCommand sends no transition kept, one unset', async () => {
      registerProjects('tracker');
      await reopenCommand('JIR-1', { force: true });
      expect(jiraTransition).not.toHaveBeenCalled();

      registerProjects(undefined);
      await reopenCommand('JIR-1', { force: true });
      expect(jiraTransition).toHaveBeenCalled();
    });

    it('Linear: reopenCommand sends no write call kept, one unset', async () => {
      registerProjects('tracker');
      await reopenCommand('LIN-1', { force: true });
      expect(linearCallCount()).toBe(0);

      registerProjects(undefined);
      await reopenCommand('LIN-1', { force: true });
      expect(linearCallCount()).toBeGreaterThan(0);
    });

    it('Rally: reopenCommand resets the workspace of a kept ticket instead of stopping (PAN-7293)', async () => {
      registerProjects('tracker');
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        await reopenCommand('RAL-1', { force: true });
        expect(log.mock.calls.flat().join('\n')).toContain('its status was left to Rally');
      } finally {
        log.mockRestore();
      }
      expect(rallyTransition).not.toHaveBeenCalled();
    });

    it('Rally: the dashboard path (IssueLifecycle.transitionTo) sends no call kept, one unset', async () => {
      registerProjects('tracker');
      await runIssueLifecycleTransitionTo('RAL-1', 'in_progress');
      expect(rallyTransition).not.toHaveBeenCalled();

      registerProjects(undefined);
      await runIssueLifecycleTransitionTo('RAL-1', 'in_progress');
      expect(rallyTransition).toHaveBeenCalled();
    });
  });

  describe('reset: __testInternals.resetIssueToTodo', () => {
    it('Jira: no transition call kept, one unset', async () => {
      registerProjects('tracker');
      await Effect.runPromise(__testInternals.resetIssueToTodo(ctxFor('JIR-1')));
      expect(jiraTransition).not.toHaveBeenCalled();

      registerProjects(undefined);
      await Effect.runPromise(__testInternals.resetIssueToTodo(ctxFor('JIR-1')));
      expect(jiraTransition).toHaveBeenCalled();
    });

    it('Linear: no write call kept, one unset', async () => {
      registerProjects('tracker');
      await Effect.runPromise(__testInternals.resetIssueToTodo(ctxFor('LIN-1')));
      expect(linearCallCount()).toBe(0);

      registerProjects(undefined);
      await Effect.runPromise(__testInternals.resetIssueToTodo(ctxFor('LIN-1')));
      expect(linearCallCount()).toBeGreaterThan(0);
    });

    // D-1/PRD exception: today resetIssueToTodoImpl has no Rally branch, so a
    // Rally-tracked id falls into the Linear path and never reaches Rally at all.
    it('Rally: kept makes no call at any client; unset falls into the Linear path, not Rally', async () => {
      registerProjects('tracker');
      await Effect.runPromise(__testInternals.resetIssueToTodo(ctxFor('RAL-1')));
      expect(rallyTransition).not.toHaveBeenCalled();
      expect(linearCallCount()).toBe(0);

      registerProjects(undefined);
      await Effect.runPromise(__testInternals.resetIssueToTodo(ctxFor('RAL-1')));
      expect(rallyTransition).not.toHaveBeenCalled();
      expect(linearCallCount()).toBeGreaterThan(0);
    });
  });

  describe('cancel: __testInternals.resetIssueToCanceled', () => {
    it('Jira: no transition call kept, one unset', async () => {
      registerProjects('tracker');
      await Effect.runPromise(__testInternals.resetIssueToCanceled(ctxFor('JIR-1')));
      expect(jiraTransition).not.toHaveBeenCalled();

      registerProjects(undefined);
      await Effect.runPromise(__testInternals.resetIssueToCanceled(ctxFor('JIR-1')));
      expect(jiraTransition).toHaveBeenCalled();
    });

    it('Linear: no write call kept, one unset', async () => {
      registerProjects('tracker');
      await Effect.runPromise(__testInternals.resetIssueToCanceled(ctxFor('LIN-1')));
      expect(linearCallCount()).toBe(0);

      registerProjects(undefined);
      await Effect.runPromise(__testInternals.resetIssueToCanceled(ctxFor('LIN-1')));
      expect(linearCallCount()).toBeGreaterThan(0);
    });

    it('Rally: kept makes no call at any client; unset falls into the Linear path, not Rally', async () => {
      registerProjects('tracker');
      await Effect.runPromise(__testInternals.resetIssueToCanceled(ctxFor('RAL-1')));
      expect(rallyTransition).not.toHaveBeenCalled();
      expect(linearCallCount()).toBe(0);

      registerProjects(undefined);
      await Effect.runPromise(__testInternals.resetIssueToCanceled(ctxFor('RAL-1')));
      expect(rallyTransition).not.toHaveBeenCalled();
      expect(linearCallCount()).toBeGreaterThan(0);
    });
  });
});
