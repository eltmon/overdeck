/**
 * PAN-7128 WI-19: an operator-push issue whose work waits for the operator's
 * push derives attention awaiting-push (never stuck), with the wait's branch,
 * commits and fix, in both the single and the batch loader.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ projectPath: '', policy: 'operator' as 'agent' | 'operator' }));
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'test', projectName: 'test', projectPath: env.projectPath }),
}));
vi.mock('../../../../src/lib/projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/projects/push-policy.js')>()),
  issuePushPolicy: () => env.policy,
}));
vi.mock('../../../../src/lib/pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import type { DerivedOperatorPush } from '@overdeck/contracts';
import {
  deriveIssueState,
  getDerivedIssueState,
  loadIssueStatesForProject,
  type IssueStateFacts,
} from '../../../../src/lib/overdeck/derived-issue-state.js';
import { appendPipelineEntry } from '../../../../src/lib/cloister/pipeline-journal.js';

const NOW = 1_800_000_000_000;
const ISSUE = 'PAN-7';

const wait: DerivedOperatorPush = {
  status: 'push', at: '2026-12-23T00:00:00Z', fix: 'Ready, waiting for your push',
  repos: [{ repoKey: 'app', path: '/ws', branch: 'feature/pan-7', commitCount: 2, commits: [{ sha: 'abc', subject: 'feat: x' }], pushCommand: 'git -C /ws push --force-with-lease=feature/pan-7: origin HEAD:feature/pan-7' }],
};

function facts(overrides: Partial<IssueStateFacts> = {}): IssueStateFacts {
  return {
    issueId: ISSUE, issueOpen: true, labels: [], parkedListed: false, specExists: true,
    panes: [], prMerged: false, apiError: false, now: NOW, ...overrides,
  };
}

const idlePane = { issue: ISSUE, role: 'work', state: 'idle', stateSince: NOW - 60 * 60_000 } as never;
const unpushed = { aheadOfMain: 3, pushed: false } as never;
const pr = { url: 'https://github.com/o/r/pull/9', number: 9, reviewState: 'changes-requested', checks: 'green', mergeable: true } as never;

describe('deriveIssueState with an operator-push wait (PAN-7128)', () => {
  it('is never stuck for an operator-push issue with an idle pane and unpushed commits (ac2)', () => {
    expect(deriveIssueState(facts({ panes: [idlePane], branch: unpushed })).attention).toBe('stuck');
    expect(deriveIssueState(facts({ panes: [idlePane], branch: unpushed, operatorPushPolicy: true })).attention).toBeUndefined();
  });

  it('keeps pr and awaiting-push together for a push wait after review feedback (ac3)', () => {
    const derived = deriveIssueState(facts({ pr, operatorPush: wait, operatorPushPolicy: true }));
    expect(derived.pr?.number).toBe(9);
    expect(derived.attention).toBe('awaiting-push');
    expect(derived.operatorPush).toEqual(wait);
  });

  it('drops a pull-request wait once a pull request exists', () => {
    const derived = deriveIssueState(facts({ pr, operatorPush: { ...wait, status: 'pull-request', repos: [] }, operatorPushPolicy: true }));
    expect(derived.operatorPush).toBeUndefined();
    expect(derived.attention).toBeUndefined();
  });

  it('drops any wait for a merged pull request or a closed issue (ac4)', () => {
    expect(deriveIssueState(facts({ operatorPush: wait, prMerged: true })).operatorPush).toBeUndefined();
    expect(deriveIssueState(facts({ operatorPush: wait, issueOpen: false })).operatorPush).toBeUndefined();
  });

  it('ranks awaiting-push below a blocked pane and above api-error', () => {
    const blocked = { issue: ISSUE, role: 'work', state: 'blocked' } as never;
    expect(deriveIssueState(facts({ operatorPush: wait, panes: [blocked] })).attention).toBe('needs-you');
    expect(deriveIssueState(facts({ operatorPush: wait, apiError: true })).attention).toBe('awaiting-push');
  });
});

describe('both loaders read the push wait (PAN-7128 ac1)', () => {
  beforeEach(() => {
    env.projectPath = mkdtempSync(join(tmpdir(), 'derived-operator-push-'));
    env.policy = 'operator';
    const workspace = join(env.projectPath, 'workspaces', 'feature-pan-7');
    mkdirSync(workspace, { recursive: true });
    appendPipelineEntry(workspace, {
      type: 'operator.push-requested',
      issueId: ISSUE,
      data: { repos: [{ repoKey: 'app', dir: workspace, branch: 'feature/pan-7', targetBranch: 'main', head: 'abc', remoteTip: null, commitCount: 1, commits: [{ sha: 'abc', subject: 'feat: x' }], planFiles: [] }] },
    });
  });

  afterEach(() => {
    rmSync(env.projectPath, { recursive: true, force: true });
  });

  const expectWait = (derived: { attention?: string; operatorPush?: DerivedOperatorPush }) => {
    expect(derived.attention).toBe('awaiting-push');
    expect(derived.operatorPush).toMatchObject({
      status: 'push',
      repos: [{
        repoKey: 'app', branch: 'feature/pan-7', commitCount: 1, commits: [{ sha: 'abc', subject: 'feat: x' }],
        pushCommand: expect.stringContaining('push --force-with-lease=feature/pan-7: origin HEAD:feature/pan-7'),
      }],
    });
    expect(derived.operatorPush?.fix).toContain('Ready, waiting for your push: 1 commit(s) on feature/pan-7');
  };

  it('the single loader', async () => {
    expectWait(await getDerivedIssueState(ISSUE, {
      now: () => NOW, panes: [], readPr: async () => null, readBranch: async () => null, readPaneText: async () => '',
      readWorkStart: () => null, readIssue: async () => ({ open: true, labels: [] }), isDeftPipeline: async () => false,
    }));
  });

  it('the batch loader', async () => {
    const states = await loadIssueStatesForProject(env.projectPath, [ISSUE], {
      now: () => NOW, panes: [], issues: { [ISSUE]: { open: true, labels: [] } }, listPullRequests: async () => [],
      readBranch: async () => null, readWorkStart: () => null, isDeftPipeline: async () => false,
    });
    expectWait(states.get(ISSUE)!);
  });

  it('reads no wait for an ordinary issue', async () => {
    env.policy = 'agent';
    const states = await loadIssueStatesForProject(env.projectPath, [ISSUE], {
      now: () => NOW, panes: [], issues: { [ISSUE]: { open: true, labels: [] } }, listPullRequests: async () => [],
      readBranch: async () => null, readWorkStart: () => null,
    });
    expect(states.get(ISSUE)?.operatorPush).toBeUndefined();
  });
});
