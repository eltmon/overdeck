/**
 * PAN-6944 item layout-exclude: an issue with attached member projects is
 * refused or skipped by every legacy single-PR workflow (merge train, batch
 * promotion, strike review, swarm slots, PR workspace adoption) before any
 * mutation. An ordinary issue next to it is handled as before.
 *
 * SVC-42 spans projects through a real membership record in a temporary
 * OVERDECK_HOME; SVC-7 has no record, so it is an ordinary issue.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { UatGeneration } from '../../../src/lib/overdeck/merge-types.js';
import type { ProjectConfig } from '../../../src/lib/projects.js';
import type { ReadyFeature } from '../../../src/lib/cloister/uat-generation-engine.js';
import type { XBriefItem } from '../../../src/lib/xbrief/types.js';

vi.mock('../../../src/dashboard/server/services/issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ getTrackerIssue: () => null }) }));
vi.mock('../../../src/lib/cloister/factory-release-store.js', () => ({ readReleaseHold: vi.fn(async () => null) }));

const { issueMembersPath } = await import('../../../src/lib/workspace-manager/issue-members.js');
const { excludedAsSpanning, spanningExclusion } = await import('../../../src/lib/workspace-manager/spanning-exclusion.js');
const { runMergeTrainReconcile } = await import('../../../src/lib/cloister/merge-train.js');
const { promoteUatGeneration } = await import('../../../src/lib/cloister/uat-promote.js');
const { departureEvidenceFor } = await import('../../../src/dashboard/server/services/uat-departure-evidence.js');
const { readPromoteMemberStates } = await import('../../../src/dashboard/server/services/uat-promote-members.js');
const { buildSelectBatch, _resetBatchWindowClockForTests } = await import('../../../src/dashboard/server/services/merge-train-batching.js');
const { startStrikeReview } = await import('../../../src/dashboard/server/services/strike-review.js');
const { ensureRegisteredSlotWorktree } = await import('../../../src/lib/agents/registered-slot-spawn.js');
const { verifyAndMergeSlot } = await import('../../../src/lib/agents/slot-merge.js');
const { preflightPrAdoption } = await import('../../../src/lib/cloister/pr-workspace-adoption.js');

const SPANNING = 'SVC-42';
const ORDINARY = 'SVC-7';
const reason = (path: string) => `Issues with attached member projects cannot use ${path}`;

let root: string;

function entry(key: string) {
  return { key, repository: `github:acme/${key}`, defaultBranch: 'main', targetBranch: 'main', state: 'ready', baseSha: 'a'.repeat(40) };
}

function writeRecord(issueId: string, body: string): void {
  mkdirSync(join(root, 'home', 'issue-members'), { recursive: true });
  writeFileSync(issueMembersPath(issueId), body);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'spanning-exclusions-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  writeRecord(SPANNING, JSON.stringify({ version: 1, issue: SPANNING, home: 'service', members: [entry('service'), entry('deploy')] }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function generation(): UatGeneration {
  return {
    name: 'uat/svc-otter-1', worktreePath: '/proj/workspaces/uat-svc-otter-1', projectRoot: '/proj',
    baseSha: 'main-sha', status: 'ready',
    members: [
      { issueId: ORDINARY, title: 'Ordinary', branch: 'feature/svc-7', headSha: 'h7', mergeOrder: 1 },
      { issueId: SPANNING, title: 'Spanning', branch: 'feature/svc-42', headSha: 'h42', mergeOrder: 2 },
    ],
    heldOut: [], resolutions: [], stackStartedAt: null,
    createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '',
  } as UatGeneration;
}

describe('spanning-issue test helpers', () => {
  it('names the path for a spanning issue and returns null for an ordinary one', () => {
    expect(spanningExclusion(SPANNING, 'the merge train')).toBe(reason('the merge train'));
    expect(spanningExclusion(ORDINARY, 'the merge train')).toBeNull();
  });

  it('treats an unreadable record as spanning in list filters (fail closed) and throws for a single refusal', () => {
    writeRecord('SVC-9', '{ not json');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(excludedAsSpanning('SVC-9')).toBe(true);
    expect(() => spanningExclusion('SVC-9', 'strike review')).toThrow(/incomplete or inconsistent/);
  });
});

describe('layout-exclude.ac1: the merge train and batch promotion exclude a spanning issue', () => {
  it('runMergeTrainReconcile never rebases, re-verifies or resolves a spanning sibling', async () => {
    const rebaseSibling = vi.fn(async () => ({ status: 'clean' as const }));
    const reDispatchVerification = vi.fn();
    const dispatchConflictResolver = vi.fn();
    const outcomes = await runMergeTrainReconcile('SVC-1', {
      enabled: () => true,
      deps: { getReadySiblings: () => [SPANNING, ORDINARY], rebaseSibling, reDispatchVerification, dispatchConflictResolver },
    });
    expect(rebaseSibling.mock.calls.map(([id]) => id)).toEqual([ORDINARY]);
    expect(reDispatchVerification).toHaveBeenCalledWith(ORDINARY);
    expect(outcomes).toEqual([{ issueId: ORDINARY, result: 'rebased' }]);
  });

  function promoteDeps(withPolyrepo: boolean) {
    const git = {
      fetchMain: vi.fn(async () => 'main-sha'),
      mergeIntoMain: vi.fn(async () => 'merge-sha'),
      changedFilesSince: vi.fn(async () => []),
      batchChangedFiles: vi.fn(async () => []),
    };
    const repoGit = {
      targetHeadSha: vi.fn(), changedFilesSince: vi.fn(), batchChangedFiles: vi.fn(),
      trialMerge: vi.fn(), publishPrepared: vi.fn(), discardPrepared: vi.fn(),
    };
    const firePostMerge = vi.fn(() => true);
    const teardownStack = vi.fn(async () => {});
    const gen = generation();
    return {
      git, repoGit, firePostMerge, teardownStack,
      deps: {
        git,
        ...(withPolyrepo ? { polyrepoGit: new Map([['api', repoGit]]), markRepoPromoted: vi.fn() } : {}),
        store: {
          get: (name: string) => (name === gen.name ? gen : null),
          insert: vi.fn(), update: vi.fn(), listNames: () => [gen.name], listChain: () => [gen],
        },
        teardownStack, firePostMerge,
        memberEligibility: () => ({ eligible: true }),
        log: () => {},
      },
    };
  }

  it.each([['monorepo', false], ['polyrepo', true]])('promoteUatGeneration (%s builder) refuses before any git and leaves the PRs unmerged', async (_label, withPolyrepo) => {
    const { deps, git, repoGit, firePostMerge, teardownStack } = promoteDeps(withPolyrepo);
    const result = await promoteUatGeneration('uat/svc-otter-1', '/proj', deps as never);
    expect(result).toEqual({ success: false, reason: 'member-not-ready', message: `${SPANNING}: ${reason('batch promotion')}` });
    expect(git.fetchMain).not.toHaveBeenCalled();
    expect(git.mergeIntoMain).not.toHaveBeenCalled();
    expect(repoGit.trialMerge).not.toHaveBeenCalled();
    expect(repoGit.publishPrepared).not.toHaveBeenCalled();
    expect(firePostMerge).not.toHaveBeenCalled();
    expect(teardownStack).not.toHaveBeenCalled();
  });

  it('the promote member gate marks a spanning member ineligible before any forge read', async () => {
    const gen = { ...generation(), members: [generation().members[1]!] } as UatGeneration;
    const states = await readPromoteMemberStates(gen, '/proj', { name: 'service', path: '/proj' } as ProjectConfig);
    expect(states.get(SPANNING)).toEqual({ eligible: false, reason: reason('batch promotion') });
  });

  it('departure evidence drops a spanning member from its live batch', async () => {
    const evidence = departureEvidenceFor('/proj', { name: 'service', path: '/proj' } as ProjectConfig);
    expect(await evidence(generation().members[1]!)).toBe(reason('batch promotion'));
  });

  it('the batch window never selects a spanning feature', async () => {
    vi.useFakeTimers();
    try {
      _resetBatchWindowClockForTests();
      const feature = (issueId: string): ReadyFeature => ({ issueId, title: issueId, branch: `feature/${issueId.toLowerCase()}` });
      const select = buildSelectBatch('/proj', { name: 'service', path: '/proj', auto_merge_default: 'auto' } as ProjectConfig, {
        forgeOf: () => 'github', isRequireUatBeforeMerge: () => false, getIssueLabels: () => [], lacksBatchCi: () => false,
        listOpenPrs: async () => [], batchSize: () => 1, batchWaitMinutes: () => 30, now: () => Date.now(),
      });
      expect(await select([feature(SPANNING), feature(ORDINARY)], [])).toEqual({ features: [feature(ORDINARY)] });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('layout-exclude.ac2: strike review and swarm slots refuse a spanning issue', () => {
  it('startStrikeReview refuses with the member-projects reason before reading the PR', async () => {
    const facts = vi.fn();
    const dispatch = vi.fn();
    const outcome = await startStrikeReview(SPANNING, {}, {
      target: () => ({ kind: 'strike', workspacePath: join(root, 'strike'), branch: 'strike/svc-42' }),
      facts, dispatch, journal: () => [],
    });
    expect(outcome).toEqual({ started: false, reason: 'member-projects', detail: reason('strike review') });
    expect(facts).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('a registered slot spawn throws before creating the slot worktree', async () => {
    const slot = {
      agentId: 'agent-svc-42-slot-1', branch: 'feature/svc-42-slot-1',
      workspace: join(root, 'workspaces', 'feature-svc-42-slot-1'), slotIndex: 1, slotItemId: 'item-a',
    };
    await expect(ensureRegisteredSlotWorktree(SPANNING, join(root, 'workspaces', 'feature-svc-42'), slot))
      .rejects.toThrow(reason('swarm slots'));
    expect(existsSync(slot.workspace)).toBe(false);
  });

  it('a slot merge refuses before running verify commands or merging', async () => {
    const run = vi.fn();
    const mergeBranch = vi.fn();
    const item = { id: 'item-a', title: 'A', status: 'pending', metadata: { verify_commands: ['true'], expected_outputs: ['ok'] } } as unknown as XBriefItem;
    const result = await verifyAndMergeSlot({ issueId: SPANNING, featureWorkspace: join(root, 'ws') }, 1, item, {
      deps: { run, mergeBranch, resolveRepoRoots: vi.fn(), gitEnvFor: vi.fn() } as never,
    });
    expect(result).toMatchObject({ verified: false, merged: false, failure: reason('swarm slots') });
    expect(run).not.toHaveBeenCalled();
    expect(mergeBranch).not.toHaveBeenCalled();
  });

  it('PR workspace adoption refuses before any git', async () => {
    const git = vi.fn(async () => '');
    const preflight = await preflightPrAdoption(
      { issueId: SPANNING, number: 12, headRef: 'feature/svc-42', headSha: 'b'.repeat(40), repo: 'acme/service' },
      { git, resolveProject: () => ({ projectPath: join(root, 'service'), projectName: 'service', polyrepo: false }) },
    );
    expect(preflight).toMatchObject({ ok: false, refusal: { adopted: false, reason: 'member-projects', detail: reason('PR workspace adoption') } });
    expect(git).not.toHaveBeenCalled();
  });
});

describe('layout-exclude.ac3: an ordinary issue is not refused', () => {
  it('passes the strike-review guard and reaches the PR read', async () => {
    const facts = vi.fn(async () => ({ exists: false, open: false }) as never);
    const outcome = await startStrikeReview(ORDINARY, {}, {
      target: () => ({ kind: 'strike', workspacePath: join(root, 'strike'), branch: 'strike/svc-7' }),
      facts, journal: () => [],
    });
    expect(facts).toHaveBeenCalled();
    expect(outcome).toMatchObject({ started: false, reason: 'no-pr' });
  });

  it('passes the slot-merge guard and runs its verify commands', async () => {
    const run = vi.fn(async () => ({ stdout: 'ok', stderr: '' }));
    const item = { id: 'item-a', title: 'A', status: 'pending', metadata: { verify_commands: ['true'], expected_outputs: ['ok'] } } as unknown as XBriefItem;
    await verifyAndMergeSlot({ issueId: ORDINARY, featureWorkspace: join(root, 'ws') }, 1, item, {
      deps: { run, mergeBranch: vi.fn(), resolveRepoRoots: () => [], gitEnvFor: vi.fn() } as never,
    });
    expect(run).toHaveBeenCalledWith('true', `${join(root, 'ws')}-slot-1`);
  });
});
