/** PAN-7867: the durable record of review routing, against a real overdeck.db and a real git repository. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  snapshotWorkspaceHeads: vi.fn(),
  repoRoots: vi.fn(),
  databaseError: { current: null as Error | null },
}));
vi.mock('../../git-utils.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../git-utils.js')>(),
  snapshotWorkspaceHeads: mocks.snapshotWorkspaceHeads,
}));
vi.mock('../../git/trusted-git-env.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../git/trusted-git-env.js')>(),
  resolveTrustedWorkspaceRepoRoots: mocks.repoRoots,
}));
vi.mock('../../overdeck/infra.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../overdeck/infra.js')>();
  return {
    ...actual,
    getOverdeckDatabase: (...args: Parameters<typeof actual.getOverdeckDatabase>) => {
      if (mocks.databaseError.current) throw mocks.databaseError.current;
      return actual.getOverdeckDatabase(...args);
    },
  };
});

import { getGlobalConfigPath } from '../../config-yaml.js';
import { getOverdeckDatabase } from '../../overdeck/infra.js';
import { recordReviewRouteDecision } from '../review-route-records.js';

const HEAD = 'a'.repeat(40);
const RUN = 'agent-pan-1-review-aaaaaaaa';
const cwd = process.cwd();
let dir: string;

interface DecisionRow {
  id: number;
  issue_id: string;
  run_id: string | null;
  commit_ref: string | null;
  mode: string;
  rule: string;
  policy_version: number;
  chosen_roles: string;
  skipped_roles: string;
  plan_items: string | null;
  workspace_path: string;
  decided_at: number;
}

const decisions = (): DecisionRow[] =>
  getOverdeckDatabase().prepare('SELECT * FROM review_route_decisions ORDER BY id').all<DecisionRow>();

const git = (...args: string[]): void => {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
};

const record = (input: Partial<Parameters<typeof recordReviewRouteDecision>[0]> = {}): Promise<void> =>
  recordReviewRouteDecision({ issueId: 'pan-1', workspace: dir, mode: 'quick', runId: RUN, ...input });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-7867-'));
  mocks.databaseError.current = null;
  mocks.snapshotWorkspaceHeads.mockReset().mockResolvedValue(HEAD);
  mocks.repoRoots.mockReset().mockImplementation(async () => [{ repoKey: 'app', dir, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false, gitEnv: process.env }]);
  getOverdeckDatabase().exec('DELETE FROM review_route_outcomes; DELETE FROM review_route_decisions;');
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'base', '-m', 'Item: on-main');
  git('switch', '-q', '-c', 'feature/pan-1');
  process.chdir(dir);
});

afterEach(() => {
  process.chdir(cwd);
  rmSync(getGlobalConfigPath(), { force: true });
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('recordReviewRouteDecision (PAN-7867)', () => {
  it('stores the route, the reason and the reviewed commit', async () => {
    await record();
    expect(decisions()).toEqual([{
      id: expect.any(Number),
      issue_id: 'PAN-1',
      run_id: RUN,
      commit_ref: HEAD,
      mode: 'quick',
      rule: 'default',
      policy_version: 1,
      chosen_roles: '["combined"]',
      skipped_roles: '["security","correctness","performance","requirements","synthesis"]',
      plan_items: '[]',
      workspace_path: dir,
      decided_at: expect.any(Number),
    }]);
  });

  it.each(['none', 'deft'] as const)('stores a %s dispatch, which has no run', async (mode) => {
    await record({ mode, runId: undefined });
    expect(decisions()).toMatchObject([{ run_id: null, mode, chosen_roles: '[]' }]);
  });

  it('names the config file that chose the mode, the project file first', async () => {
    writeFileSync(getGlobalConfigPath(), 'roles:\n  review:\n    mode: full\n');
    await record({ mode: 'full' });
    writeFileSync(join(dir, '.pan.yaml'), 'roles:\n  review:\n    mode: none\n');
    await record({ mode: 'none', runId: undefined });
    // The mode that runs is not the one the project file sets now.
    await record({ mode: 'full' });
    expect(decisions().map((row) => row.rule)).toEqual(['global-config', 'project-config', 'unknown']);
  });

  it('keeps null for a commit that cannot be read', async () => {
    mocks.snapshotWorkspaceHeads.mockRejectedValue(new Error('no worktree'));
    await record();
    expect(decisions()).toMatchObject([{ commit_ref: null, mode: 'quick' }]);
  });

  it('reads the plan items of the reviewed commits, and leaves out criteria, main and secrets', async () => {
    const secret = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
    git('commit', '-q', '--allow-empty', '-m', 'one', '-m', 'Item: first-item\nItem: first-item.ac1');
    git('commit', '-q', '--allow-empty', '-m', 'two', '-m', `Item: second-item\nItem: first-item\nItem: ${secret}\nSee Item: prose`);
    await record();
    expect(decisions()[0]!.plan_items).toBe('["first-item","second-item"]');
  });

  it('keeps null for plan items when git cannot be read', async () => {
    mocks.repoRoots.mockRejectedValue(new Error('Refused to run git'));
    await record();
    expect(decisions()).toMatchObject([{ plan_items: null, commit_ref: HEAD }]);
  });

  it('adds no row for another try of the same decision', async () => {
    await record();
    await record();
    expect(decisions()).toHaveLength(1);
    await record({ mode: 'none', runId: undefined });
    await record({ mode: 'none', runId: undefined });
    expect(decisions()).toHaveLength(2);
  });

  it.each([
    ['commit', () => { mocks.snapshotWorkspaceHeads.mockResolvedValue('b'.repeat(40)); return {}; }],
    ['run', () => ({ runId: 'agent-pan-1-review-bbbbbbbb' })],
    ['mode', () => ({ mode: 'full' as const })],
    ['rule', () => ({ requestedMode: 'quick' as const })],
  ])('adds a row when the %s differs', async (_what, change) => {
    await record();
    await record(change());
    expect(decisions()).toHaveLength(2);
  });

  it('adds a row for the same dispatch once the decision has a verdict', async () => {
    await record();
    getOverdeckDatabase().prepare(
      "INSERT INTO review_route_outcomes (decision_id, verdict, reviewer_done_at, verdict_at, reports) VALUES (?, 'APPROVED', 1, 1, '[]')",
    ).run(decisions()[0]!.id);
    await record();
    expect(decisions()).toHaveLength(2);
  });

  it('compares with the newest decision of the same issue only', async () => {
    await record();
    await record({ issueId: 'PAN-2' });
    await record();
    expect(decisions().map((row) => row.issue_id)).toEqual(['PAN-1', 'PAN-2']);
  });

  it('never throws when the database does', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.databaseError.current = new Error('SQLITE_BUSY');
    await expect(record()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SQLITE_BUSY'));
    mocks.databaseError.current = null;
    expect(decisions()).toEqual([]);
  });
});
