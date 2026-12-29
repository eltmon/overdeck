/**
 * PAN-7293: before Overdeck writes to GitHub `#<n>` for a project that names
 * Linear or Rally, it checks that `#<n>` is this issue.
 *
 * Real: projects.yaml, the tracker resolution, the plan on disk and in git, the
 * rule and the lifecycle steps. Fake: `gh`, Linear and the activity feed.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  issue: { title: 'Uploads fail', pull_request: undefined as unknown },
  githubDown: false,
  linear: { nodes: [] as Array<{ title: string }>, down: false },
  prs: [] as object[], reads: [] as string[], writes: [] as string[], feed: [] as Array<{ id: string; message: string }>, adopted: [] as string[],
}));

vi.mock('../../../../src/lib/github-quota/run-gh.js', async (original) => ({
  ...(await original<object>()),
  runGh: async (args: string[]) => {
    if (args[0] === 'api') {
      fake.reads.push(args[1]!);
      if (fake.githubDown) throw new Error('HTTP 502');
      return { stdout: JSON.stringify(fake.issue) };
    }
    if (args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify(fake.prs) };
    if (['close', 'reopen', 'edit', 'comment'].includes(args[1] ?? '')) fake.writes.push(args.slice(0, 3).join(' '));
    return { stdout: '[]' };
  },
}));
vi.mock('@linear/sdk', () => ({
  LinearClient: vi.fn().mockImplementation(function () {
    return { issues: async () => { fake.reads.push('linear'); if (fake.linear.down) throw new Error('Linear is down'); return { nodes: fake.linear.nodes }; } };
  }),
}));
vi.mock('../../../../src/lib/activity-logger.js', async (original) => ({
  ...(await original<object>()),
  emitActivityEntryOncePortable: async (entry: { id: string; message: string }) => { if (!fake.feed.some(({ id }) => id === entry.id)) fake.feed.push(entry); return 'appended'; },
}));
vi.mock('../../../../src/lib/lifecycle/teardown-workspace.js', async (original) => ({
  ...(await original<object>()), teardownWorkspace: () => Effect.sync(() => { fake.writes.push('teardown'); return []; }),
}));
// PAN-7304: close-out also asks the tracker for the ticket; tests/integration/workspace-removal.test.ts has that part.
vi.mock('../../../../src/lib/cloister/issue-closed.js', async (original) => ({ ...(await original<object>()), readLiveTrackerIssueState: async () => 'open' }));
vi.mock('../../../../src/lib/workspace-manager/issue-members.js', async (original) => ({ ...(await original<object>()), adoptedMemberKeys: () => fake.adopted }));

import { applyIssueParkedLabel } from '../../../../src/lib/backlog/label-ops.js';
import { closeIssue } from '../../../../src/lib/lifecycle/close-issue.js';
import { cleanupMergedLabels } from '../../../../src/lib/lifecycle/label-cleanup.js';
import { closeOut } from '../../../../src/lib/lifecycle/index.js';
import { __testInternals } from '../../../../src/lib/lifecycle/workflows.js';
import { closeIssuePullRequest, reopenIssuePullRequest } from '../../../../src/lib/overdeck/issue-transitions.js';
import { OVERDECK_HOME } from '../../../../src/lib/paths.js';
import { saveProjectsConfig, type ProjectConfig } from '../../../../src/lib/projects.js';
import { isForeignGitHubIssue } from '../../../../src/lib/tracker/foreign-github-issues.js';
import { _resetGitHubIssueWriteForTests, githubIssueWrite, githubIssueWriteRefusal } from '../../../../src/lib/tracker/github-issue-write.js';
import { trackerOwnsStatus } from '../../../../src/lib/tracker/status-owner.js';
import { usersHomeInUse } from '../../../helpers/users-home.js';

let repo: string;
const register = (more: Partial<ProjectConfig> = {}) => saveProjectsConfig({
  projects: { app: { name: 'App', path: repo, issue_prefix: 'LIN', tracker: 'linear', github_repo: 'acme/app', ...more } },
});
const plan = (title: string, uri?: string) => JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { id: 'lin-1', title, status: 'running', references: uri ? [{ uri, type: 'issue' }] : [], items: [] } });
const writePlan = (content: string) => {
  mkdirSync(join(repo, '.pan/specs'), { recursive: true });
  writeFileSync(join(repo, '.pan/specs/2026-12-24-LIN-1-uploads.xbrief.json'), content);
};
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
const context = () => ({ issueId: 'LIN-1', projectPath: repo, github: { owner: 'acme', repo: 'app', number: 1 } });

beforeEach(() => {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'issue-write-')));
  git('init', '-q', '-b', 'main');
  Object.assign(fake, { issue: { title: 'Uploads fail', pull_request: undefined }, githubDown: false, linear: { nodes: [], down: false }, prs: [], reads: [], writes: [], feed: [], adopted: [] });
  _resetGitHubIssueWriteForTests();
  vi.stubEnv('LINEAR_API_KEY', 'test');
  register();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(repo, { recursive: true, force: true });
  rmSync(OVERDECK_HOME, { recursive: true, force: true });
});

describe('githubIssueWriteRefusal (PAN-7293)', () => {
  it('never writes to a pull request', async () => {
    fake.issue.pull_request = { url: 'x' };
    writePlan(plan('Uploads fail'));
    expect(await githubIssueWriteRefusal('LIN-1')).toContain('acme/app#1 is a pull request');
  });

  it.each([
    ['its title', plan('Uploads  fail.')],
    ['its link', plan('A title of our own', 'https://github.com/acme/app/issues/1')],
  ])('writes when the work was started from that GitHub issue, by %s', async (_by, content) => {
    writePlan(content);
    expect(await githubIssueWriteRefusal('LIN-1')).toBeNull();
    expect(fake.reads).toEqual(['repos/acme/app/issues/1']);
  });

  it.each([
    ['another title', plan('Billing page')],
    ['the link of a Linear ticket', plan('Billing page', 'https://linear.app/acme/issue/LIN-1')],
    ['the link of another number', plan('Billing page', 'https://github.com/acme/app/issues/11')],
  ])('does not write when the work was started with %s', async (_with, content) => {
    writePlan(content);
    expect(await githubIssueWriteRefusal('LIN-1')).toBe('Overdeck wrote nothing to GitHub for LIN-1: the work was started as "Billing page", and acme/app#1 is "Uploads fail". '
      + 'app names Linear as its tracker, but Overdeck reads its issues from GitHub (acme/app): set `tracker: github` if the issues are on GitHub, or `status_owner: tracker` if the tickets are in Linear.');
  });

  it('finds the plan on the feature branch', async () => {
    writePlan(plan('Billing page'));
    git('checkout', '-q', '-b', 'feature/lin-1');
    git('add', '-A');
    git('commit', '-q', '-m', 'plan');
    git('checkout', '-q', '--orphan', 'other');
    git('rm', '-rfq', '.');
    expect(await githubIssueWriteRefusal('LIN-1')).toContain('started as "Billing page"');
  });

  it('asks Linear when there is no plan: another ticket there means no write', async () => {
    fake.linear.nodes = [{ title: 'Billing page' }];
    expect(await githubIssueWriteRefusal('LIN-1')).toContain('the ticket is "Billing page", and acme/app#1 is "Uploads fail"');
  });

  it('writes when Linear has no such ticket, so a project with its issues on GitHub keeps its labels', async () => {
    expect(await githubIssueWriteRefusal('LIN-1')).toBeNull();
    await applyIssueParkedLabel('LIN-1');
    expect(fake.writes).toEqual(['issue edit 1']);
  });

  it.each([
    ['GitHub', () => { fake.githubDown = true; }, () => { fake.githubDown = false; }],
    ['Linear', () => { fake.linear.down = true; }, () => { fake.linear.down = false; }],
    ['a missing Linear key', () => { vi.stubEnv('LINEAR_API_KEY', ''); }, () => { vi.stubEnv('LINEAR_API_KEY', 'test'); }],
  ])('does not write while it cannot ask (%s), and checks again at the next write', async (_what, down, up) => {
    down();
    expect(await githubIssueWriteRefusal('LIN-1')).toContain('it could not check that acme/app#1 is this issue');
    up();
    expect(await githubIssueWriteRefusal('LIN-1')).toBeNull();
  });

  it('checks once per issue and says why once', async () => {
    fake.linear.nodes = [{ title: 'Billing page' }];
    await Promise.all([githubIssueWriteRefusal('LIN-1'), githubIssueWriteRefusal('LIN-1')]);
    await githubIssueWriteRefusal('LIN-1');
    expect(fake.reads).toEqual(['repos/acme/app/issues/1', 'linear']);
    expect(fake.feed).toHaveLength(1);
  });

  it.each([
    ['tracker: github', { tracker: 'github' as const }],
    ['no tracker named', { tracker: undefined }],
  ])('asks nothing for a project with %s', async (_name, more) => {
    register(more);
    expect(await githubIssueWriteRefusal('LIN-1')).toBeNull();
    expect(fake.reads).toEqual([]);
  });

  it('stops every step of the lifecycle, and the other work of the step goes on', async () => {
    fake.linear.nodes = [{ title: 'Billing page' }];
    const steps = await Promise.all([
      Effect.runPromise(closeIssue(context())).then((results) => results[0]!),
      Effect.runPromise(cleanupMergedLabels(context())),
      Effect.runPromise(__testInternals.resetIssueToTodo(context())),
      Effect.runPromise(__testInternals.resetIssueToCanceled(context())),
    ]);
    await applyIssueParkedLabel('LIN-1');
    for (const step of steps) expect(step).toMatchObject({ success: true, skipped: true, details: [expect.stringContaining('wrote nothing to GitHub for LIN-1')] });
    expect(fake.writes).toEqual([]);
    expect(fake.feed).toHaveLength(1);
  });
});

describe('close-out of an issue whose GitHub number is not known to be it (PAN-7293)', () => {
  const run = async () => {
    const result = await Effect.runPromise(closeOut(context(), { abandonDisposition: { reason: 'test', by: 'operator' } }));
    return { ...result, text: result.steps.map((step) => `${step.step}: ${step.error ?? step.details?.join(' ') ?? ''}`).join('\n') };
  };

  it('stops before any cleanup while it cannot be checked, and runs through later', async () => {
    fake.linear.down = true;
    const stopped = await run();
    expect(stopped.success).toBe(false);
    expect(stopped.text).toContain('close-out:github-issue: Stopped before any cleanup.');
    expect(fake.writes).toEqual([]);

    fake.linear.down = false;
    const closed = await run();
    expect(closed.success).toBe(true);
    expect(fake.writes).toEqual(['teardown', 'issue close 1', 'issue edit 1']);
    expect(closed.text).toContain('Tracker issue closed and labelled');
  });

  it('finishes in Overdeck and says that it left the GitHub issue alone when that is something else', async () => {
    fake.linear.nodes = [{ title: 'Billing page' }];
    const result = await run();
    expect(result.success).toBe(true);
    expect(fake.writes).toEqual(['teardown']);
    expect(result.text).toContain('mark-pipeline-terminal: Closed out in Overdeck only. Overdeck wrote nothing to GitHub for LIN-1');
    expect(result.text).not.toContain('Tracker issue closed');
  });

  it('keeps the rows of the unrelated issue unchanged until the project says where its issues are', async () => {
    fake.linear.nodes = [{ title: 'Billing page' }];
    await githubIssueWriteRefusal('LIN-1');
    expect(isForeignGitHubIssue('lin-1')).toBe(true);
    register({ tracker: 'github' });
    expect(await githubIssueWriteRefusal('LIN-1')).toBeNull();
    expect(isForeignGitHubIssue('LIN-1')).toBe(false);
  });
});

describe('a gathered ticket belongs to its tracker without the setting (PAN-7293)', () => {
  it.each([['linear', {}], ['rally', { rally_project: '/project/1' }]] as const)('%s with its code on GitHub', async (tracker, more) => {
    register({ tracker, ...more });
    expect(trackerOwnsStatus('LIN-1')).toBe(false);
    fake.adopted = ['app'];
    expect(trackerOwnsStatus('LIN-1')).toBe(true);
    await Effect.runPromise(closeIssue(context()));
    await Effect.runPromise(cleanupMergedLabels(context()));
    await applyIssueParkedLabel('LIN-1');
    expect(fake.writes).toEqual([]);
    expect(fake.reads).toEqual([]);
    expect(fake.feed.map(({ message }) => message)).toEqual([expect.stringMatching(/^LIN-1 was gathered from existing PRs .*`tracker: github`/)]);
  });

  it.each(['jira', 'linear', 'rally'] as const)('cancel and reopen still find the pull request when the tickets are in %s', async (tracker) => {
    fake.prs = [{ number: 40, mergedAt: null, isCrossRepository: false }];
    register({ tracker, status_owner: 'tracker' });
    await closeIssuePullRequest('LIN-1');
    await reopenIssuePullRequest('LIN-1');
    expect(fake.writes).toEqual(['pr close 40', 'pr reopen 40']);
  });

  it('writes no label either when only GITHUB_REPOS names the repository', async () => {
    register({ github_repo: undefined, status_owner: 'tracker' });
    await applyIssueParkedLabel('LIN-1');
    await Effect.runPromise(cleanupMergedLabels(context()));
    expect(fake.writes).toEqual([]);
  });

  it('does not touch a GitHub project', () => {
    register({ tracker: 'github' });
    fake.adopted = ['app'];
    expect(trackerOwnsStatus('LIN-1')).toBe(false);
  });
});

describe('an issue of another dashboard (PAN-7850)', () => {
  it('is not written, closed or closed out, and nobody is asked', async () => {
    const restore = usersHomeInUse(JSON.stringify({ projects: { real: { path: repo } } }));
    try {
      expect(await githubIssueWrite('LIN-1')).toMatchObject({ may: false, kind: 'elsewhere', reason: expect.stringContaining('only looks at app') });
      expect(await Effect.runPromise(closeIssue(context()))).toMatchObject([{ step: 'close-issue:transition', success: false }]);
      expect((await Effect.runPromise(closeOut(context()))).steps).toMatchObject([{ step: 'close-out:responsible', success: false }]);
      expect([...fake.reads, ...fake.writes, ...fake.feed]).toEqual([]);
    } finally {
      restore();
    }
  });
});
