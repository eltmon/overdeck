/**
 * A project whose tickets live in Jira, Linear or Rally, whose code lives on
 * GitHub, and that says `status_owner: tracker`: no lifecycle step may write
 * the ticket, and none may write to GitHub issue `#<n>` of the code repository,
 * which is something else that happens to have the ticket's number.
 *
 * Real: projects.yaml, the tracker resolution, the status-owner rule and every
 * step. Fake: the clients at the edge (`runGh`, the GitHub, Linear, Jira and
 * Rally clients). Each records what it was asked to write.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer } from 'effect';

const seen = vi.hoisted(() => ({ writes: [] as string[] }));

vi.mock('../../../../src/lib/github-quota/run-gh.js', async (original) => ({
  ...(await original<object>()),
  runGh: async (args: string[]) => {
    if (['close', 'reopen', 'edit', 'create', 'comment'].includes(args[1] ?? '')) seen.writes.push(`gh ${args.slice(0, 3).join(' ')}`);
    return { stdout: '[]', stderr: '' };
  },
}));

// Without an event store an entry would go to a running dashboard.
vi.mock('../../../../src/lib/activity-logger.js', async (original) => ({
  ...(await original<object>()), emitActivityEntryOncePortable: async () => 'appended',
}));

const STATES = vi.hoisted(() => [
  { id: 'todo', name: 'Todo', type: 'unstarted', position: 0 },
  { id: 'progress', name: 'In Progress', type: 'started', position: 1 },
  { id: 'review', name: 'In Review', type: 'started', position: 2 },
  { id: 'done', name: 'Done', type: 'completed', position: 3 },
  { id: 'canceled', name: 'Canceled', type: 'canceled', position: 4 },
]);
vi.mock('@linear/sdk', () => ({
  LinearClient: vi.fn().mockImplementation(function () {
    const node = (identifier: string) => ({
      id: `uuid-${identifier}`, identifier, title: 'T', description: '', url: 'u', priority: 0,
      state: Promise.resolve(STATES[0]),
      team: Promise.resolve({ id: 'team', key: identifier.split('-')[0], states: async () => ({ nodes: STATES }) }),
      labels: async () => ({ nodes: [] }),
      comments: async () => ({ nodes: [] }),
      update: async () => { seen.writes.push('linear update'); },
    });
    return {
      searchIssues: async (query: string) => ({ nodes: [node(query.toUpperCase())] }),
      issue: async (id: string) => node(id.replace('uuid-', '')),
      issues: async () => ({ nodes: [node('LIN-1')] }),
      team: async () => ({ states: async () => ({ nodes: STATES }) }),
      updateIssue: async () => { seen.writes.push('linear update'); },
      createComment: async () => undefined,
      issueLabels: async () => ({ nodes: [] }),
      createIssueLabel: async () => ({ issueLabel: Promise.resolve({ id: 'label' }) }),
    };
  }),
}));

import { updateLinearToInReview } from '../../../../src/cli/commands/done.js';
import { GitHubClient, type GitHubClientShape } from '../../../../src/dashboard/server/services/github-client.js';
import { IssueLifecycle, IssueLifecycleLive } from '../../../../src/dashboard/server/services/issue-lifecycle.js';
import { LinearClient, type LinearClientShape } from '../../../../src/dashboard/server/services/linear-client.js';
import { RallyClientOptionalLive } from '../../../../src/dashboard/server/services/rally-client.js';
import { transitionIssueToInProgress } from '../../../../src/lib/agents/spawn-prep.js';
import { currentGitHubEvent } from '../../../../src/lib/github-quota/event.js';
import { applyIssueParkedLabel } from '../../../../src/lib/backlog/label-ops.js';
import { closeIssue } from '../../../../src/lib/lifecycle/close-issue.js';
import { cleanupMergedLabels } from '../../../../src/lib/lifecycle/label-cleanup.js';
import type { LifecycleContext } from '../../../../src/lib/lifecycle/types.js';
import { __testInternals } from '../../../../src/lib/lifecycle/workflows.js';
import { OVERDECK_HOME } from '../../../../src/lib/paths.js';
import { saveProjectsConfig, type ProjectConfig } from '../../../../src/lib/projects.js';
import { _resetGitHubIssueWriteForTests } from '../../../../src/lib/tracker/github-issue-write.js';
import { GitHubTracker } from '../../../../src/lib/tracker/github.js';
import { JiraTracker } from '../../../../src/lib/tracker/jira.js';
import { RallyTracker } from '../../../../src/lib/tracker/rally.js';
import { resolveGitHubIssue, resolveGitHubPullRequestRepo } from '../../../../src/lib/tracker-utils.js';

const record = (line: string) => Effect.sync(() => { seen.writes.push(line); });

const github = Layer.succeed(GitHubClient, {
  getIssue: () => Effect.die('not read here'),
  closeIssue: (_o, repo, n) => record(`github close ${repo}#${n}`),
  reopenIssue: (_o, repo, n) => record(`github reopen ${repo}#${n}`),
  addLabel: (_o, repo, n, label) => record(`github label ${repo}#${n} +${label}`),
  removeLabel: (_o, repo, n, label) => record(`github label ${repo}#${n} -${label}`),
  ensureLabel: (_o, _r, name) => Effect.succeed({ id: 1, name, color: '' } as never),
  addComment: (_o, repo, n) => record(`github comment ${repo}#${n}`),
  getComments: () => Effect.succeed([]),
} satisfies GitHubClientShape);
const linear = Layer.succeed(LinearClient, {
  getIssue: () => Effect.succeed({
    id: 'uuid-LIN-1', identifier: 'LIN-1', title: 'T', description: '', url: 'u',
    state: { id: 'todo', name: 'Todo' }, team: { id: 'team', key: 'LIN' }, labels: [], priority: 0,
  }),
  getTeamStates: () => Effect.succeed(STATES),
  updateState: () => record('linear update'),
  addComment: () => Effect.void,
  findOrCreateLabel: () => Effect.succeed({ id: 'label', name: 'x', color: '' }),
  addLabel: () => Effect.void,
  removeLabel: () => Effect.void,
  getComments: () => Effect.succeed([]),
} satisfies LinearClientShape);

const lifecycle = (run: (service: typeof IssueLifecycle.Service) => Effect.Effect<unknown, unknown>) => Effect.runPromise(
  Effect.gen(function* () { yield* run(yield* IssueLifecycle); })
    .pipe(Effect.provide(IssueLifecycleLive), Effect.provide(github), Effect.provide(linear), Effect.provide(RallyClientOptionalLive)) as Effect.Effect<void>,
);

/** The context the merge handoff and close-out build: GitHub when the issue resolves there. */
function contextOf(issueId: string): LifecycleContext {
  const gh = resolveGitHubIssue(issueId);
  return { issueId, projectPath: '/p/app', ...(gh.isGitHub ? { github: { owner: gh.owner, repo: gh.repo, number: gh.number } } : {}) };
}

const STEPS: ReadonlyArray<readonly [string, (id: string) => Promise<unknown>]> = [
  ['start', (id) => transitionIssueToInProgress(id, '/p/app')],
  ['merge handoff', (id) => lifecycle((service) => service.transitionTo(id, 'verifying_on_main'))],
  ['labels after the merge', (id) => Effect.runPromise(cleanupMergedLabels(contextOf(id)))],
  ['close-out', (id) => Effect.runPromise(closeIssue(contextOf(id)))],
  ['close in the dashboard', (id) => lifecycle((service) => service.close(id))],
  ['reopen', (id) => lifecycle((service) => service.transitionTo(id, 'in_progress'))],
  ['reset', (id) => Effect.runPromise(__testInternals.resetIssueToTodo(contextOf(id)))],
  ['cancel', (id) => Effect.runPromise(__testInternals.resetIssueToCanceled(contextOf(id)))],
  ['a workflow label', (id) => lifecycle((service) => service.addLabel(id, 'planned'))],
  ['a backlog label', (id) => applyIssueParkedLabel(id)],
];

const PROJECTS: Record<string, ProjectConfig> = {
  'JIR-1': { name: 'App', path: '/p/app', issue_prefix: 'JIR', tracker: 'jira', jira: { site: 'https://example.atlassian.net' }, github_repo: 'acme/app' },
  'LIN-1': { name: 'App', path: '/p/app', issue_prefix: 'LIN', tracker: 'linear', github_repo: 'acme/app' },
  'RAL-1': { name: 'App', path: '/p/app', issue_prefix: 'RAL', tracker: 'rally', rally_project: '/project/1', github_repo: 'acme/app' },
};
const register = (id: string, more: Partial<ProjectConfig> = {}) => saveProjectsConfig({ projects: { app: { ...PROJECTS[id]!, ...more } } });

beforeEach(() => {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  seen.writes.length = 0;
  vi.spyOn(JiraTracker.prototype, 'transitionToCanonical').mockImplementation(() => record('jira transition') as never);
  vi.spyOn(RallyTracker.prototype, 'transitionIssue').mockImplementation(() => record('rally transition') as never);
  vi.spyOn(GitHubTracker.prototype, 'transitionIssue').mockImplementation((id: string) => record(`github transition ${id}`) as never);
  vi.stubEnv('LINEAR_API_KEY', 'test');
  vi.stubEnv('RALLY_API_KEY', 'test');
  vi.stubEnv('JIRA_API_TOKEN', 'test');
  vi.stubEnv('JIRA_EMAIL', 'bot@example.test');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(OVERDECK_HOME, { recursive: true, force: true });
});

describe.each(Object.keys(PROJECTS))('status_owner: tracker with the code on GitHub, ticket %s', (id) => {
  it.each(STEPS)('%s writes nothing, neither the ticket nor GitHub #1', async (_name, step) => {
    register(id, { status_owner: 'tracker' });
    await step(id);
    expect(seen.writes).toEqual([]);
  });

  it('still finds its pull requests on GitHub', () => {
    register(id, { status_owner: 'tracker' });
    expect(resolveGitHubPullRequestRepo(id)).toEqual({ owner: 'acme', repo: 'app' });
  });
});

describe.each(['LIN-1', 'RAL-1'])('without the setting, while GitHub #1 is not known to be the ticket, %s', (id) => {
  it.each(STEPS)('%s writes nothing to GitHub #1', async (_name, step) => {
    _resetGitHubIssueWriteForTests();
    register(id);
    await step(id);
    expect(seen.writes).toEqual([]);
  });
});

it('the status that the start of an agent sets is work on the issue, its reads included (PAN-7552)', async () => {
  saveProjectsConfig({ projects: { app: { name: 'App', path: '/p/app', issue_prefix: 'APP', github_repo: 'acme/app' } } });
  vi.spyOn(GitHubTracker.prototype, 'transitionIssue').mockImplementation(() => Effect.sync(() => {
    seen.writes.push(`${currentGitHubEvent()?.kind} ${currentGitHubEvent()?.subject}`);
  }));
  vi.stubEnv('GITHUB_TOKEN', 'test');
  await transitionIssueToInProgress('app-7', '/p/app');
  expect(seen.writes).toEqual(['issue-write APP-7']);
});

it('pan done does not move the Linear ticket', async () => {
  register('LIN-1', { status_owner: 'tracker' });
  await updateLinearToInReview('key', 'LIN-1', 'note');
  expect(seen.writes).toEqual([]);
});
