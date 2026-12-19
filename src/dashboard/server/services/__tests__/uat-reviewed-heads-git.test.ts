/**
 * PAN-5926: the UAT ready set and promote accept a polyrepo member whose
 * pushed head is its reviewed head plus bookkeeping-only commits, the same
 * heads the per-issue merge door accepts. These tests run the default deps
 * against real repositories: the pushed head is read from the project's member
 * checkout and checked there with the door's chain check. Only the review
 * record and the project config are stubbed.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  reviewedHeads: {} as Record<string, string>,
  repoPath: '',
}));

vi.mock('../../../../lib/activity-logger.js', () => ({ emitActivityEntryOnce: vi.fn(async () => 'appended') }));
vi.mock('../../../../lib/cloister/reviewed-heads-record.js', () => ({
  reviewedHeadsForMerge: vi.fn(async () => ({ heads: { ...mocks.reviewedHeads }, runId: 'agent-min-1-review-00000000', anchor: 'unused' })),
}));
vi.mock('../../../../lib/project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/project-repos.js')>()),
  resolveProjectReposForIssue: vi.fn(() => (mocks.repoPath ? [{
    projectKey: 'myn',
    projectPath: dirname(mocks.repoPath),
    repoKey: 'api',
    repoPath: mocks.repoPath,
    forge: 'gitlab',
    sourceBranch: BRANCH,
    targetBranch: 'main',
    mergeOrder: 0,
    required: true,
  }] : [])),
}));

import type { ReadyFeature } from '../../../../lib/cloister/uat-generation-engine.js';
import { memberReviewedHeadsRefusal, pinReadySetToReviewedHeads } from '../uat-reviewed-heads.js';

const BRANCH = 'feature/min-1';

let root: string;
/** The work agent's clone, which pushes the feature branch. */
let work: string;
/** The project's member checkout, where the ready set reads `origin/<branch>`. */
let checkout: string;
let reviewedHead: string;

const git = (dir: string, ...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commit(message: string, files: Record<string, string>): string {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), content);
  }
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', message);
  return git(work, 'rev-parse', 'HEAD');
}

/** Push the feature branch and let the checkout see it, as the ready set's ref refresh does. */
function push(): string {
  git(work, 'push', '-q', 'origin', BRANCH);
  git(checkout, 'fetch', '-q', 'origin');
  return git(work, 'rev-parse', 'HEAD');
}

const feature = (): ReadyFeature => ({
  issueId: 'MIN-1',
  title: 'MIN-1',
  branch: BRANCH,
  repoContributions: [{ repoKey: 'api', repoPath: checkout, branch: BRANCH, targetBranch: 'main', mergeOrder: 0 }],
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-5926-'));
  const origin = join(root, 'api.git');
  work = join(root, 'work');
  checkout = join(root, 'myn', 'api');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  mkdirSync(join(root, 'myn'), { recursive: true });
  for (const dir of [work, checkout]) {
    execFileSync('git', ['clone', '-q', origin, dir], { stdio: 'ignore' });
    git(dir, 'config', 'user.email', 'test@overdeck.local');
    git(dir, 'config', 'user.name', 'Overdeck Test');
    git(dir, 'config', 'commit.gpgsign', 'false');
  }
  git(work, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  commit('base', { 'src/app.ts': 'export const app = 1;\n' });
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'checkout', '-q', '-b', BRANCH);
  commit('feat: the reviewed change', { 'src/app.ts': 'export const app = 2;\n' });
  reviewedHead = push();
  mocks.reviewedHeads = { api: reviewedHead };
  mocks.repoPath = checkout;
});

afterEach(() => {
  mocks.repoPath = '';
  rmSync(root, { recursive: true, force: true });
});

describe('the UAT ready set accepts what the merge door accepts (PAN-5926)', () => {
  it('keeps a member whose pushed head is its reviewed head plus a continue-file commit, pinned to the pushed head', async () => {
    commit('chore: continue file', { '.pan/continues/min-1.json': '{"step":2}\n' });
    const pushed = push();
    const dropped = vi.fn();

    const kept = await pinReadySetToReviewedHeads([feature()], dropped);

    expect(dropped).not.toHaveBeenCalled();
    expect(kept.map((f) => f.repoContributions!.map((c) => c.reviewedSha))).toEqual([[pushed]]);
    // The promote then accepts the head the batch merged.
    await expect(memberReviewedHeadsRefusal({ issueId: 'MIN-1', repos: [{ repoKey: 'api', branch: BRANCH, headSha: pushed, mergeOrderInRepo: 1 }] }))
      .resolves.toBeNull();
  });

  it('drops a member whose pushed head adds a code commit, and the promote refuses that head', async () => {
    commit('chore: continue file', { '.pan/continues/min-1.json': '{"step":2}\n' });
    commit('fix: unreviewed', { 'src/app.ts': 'export const app = 3;\n' });
    const pushed = push();
    const dropped = vi.fn();

    const kept = await pinReadySetToReviewedHeads([feature()], dropped);

    expect(kept).toEqual([]);
    expect(dropped).toHaveBeenCalledWith('MIN-1', expect.stringMatching(/^needs re-review: api's branch at .* changes src\/app\.ts, which is not bookkeeping/));
    await expect(memberReviewedHeadsRefusal({ issueId: 'MIN-1', repos: [{ repoKey: 'api', branch: BRANCH, headSha: pushed, mergeOrderInRepo: 1 }] }))
      .resolves.toMatch(/^needs re-review: .* changes src\/app\.ts/);
  });

  it('rejects, dropping nothing, when the moved head cannot be checked', async () => {
    commit('chore: continue file', { '.pan/continues/min-1.json': '{"step":2}\n' });
    push();
    // The checkout's origin is gone, so the chain check's fetch fails.
    git(checkout, 'remote', 'set-url', 'origin', join(root, 'missing.git'));
    const dropped = vi.fn();

    await expect(pinReadySetToReviewedHeads([feature()], dropped)).rejects.toThrow('MIN-1: api at');
    expect(dropped).not.toHaveBeenCalled();
  });
});
