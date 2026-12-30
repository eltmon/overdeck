/** PAN-7867: the durable record of review routing, against a real overdeck.db and a real git repository. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
import { describeReviewRoute } from '../review-route.js';
import { listReviewRoutes, recordReviewRouteDecision, recordReviewRouteOutcome } from '../review-route-records.js';

const HEAD = 'a'.repeat(40);
const RUN = 'agent-pan-1-review-aaaaaaaa';
// PAN-8154: the project file is found from the registered folder of the issue's project, never from the cwd.
const projectsFile = join(dirname(getGlobalConfigPath()), 'projects.yaml');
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
  getOverdeckDatabase().exec('DELETE FROM review_route_outcomes; DELETE FROM review_route_decisions; DELETE FROM cost_events;');
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'base', '-m', 'Item: on-main');
  git('switch', '-q', '-c', 'feature/pan-1');
  writeFileSync(projectsFile, JSON.stringify({ projects: { app: { name: 'app', path: dir, issue_prefix: 'PAN' } } }));
});

afterEach(() => {
  rmSync(projectsFile, { force: true });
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

describe('the outcome and the reader (PAN-7867)', () => {
  const T0 = Date.parse('2026-12-10T10:00:00.000Z');
  const MIN = 60_000;
  const PR = 'https://github.com/o/r/pull/1';

  /** A dispatch at `T0 + minutes`. */
  const decideAt = async (minutes: number, input: Parameters<typeof record>[0] = {}): Promise<void> => {
    vi.spyOn(Date, 'now').mockReturnValue(T0 + minutes * MIN);
    await record(input);
    vi.mocked(Date.now).mockRestore();
  };
  const verdictAt = (minutes: number, data: Record<string, unknown> = {}, prUrl: string | null = PR): void =>
    recordReviewRouteOutcome({ type: 'review.verdict', issueId: 'PAN-1', at: new Date(T0 + minutes * MIN).toISOString(), data: { verdict: 'APPROVED', subRole: 'review', runId: RUN, ...data } }, prUrl);
  const report = (name: string, text = `# ${name}`): { sha256: string; bytes: number } => {
    const folder = join(dir, '.pan', 'review', RUN);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${name}.md`), text);
    return { sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) };
  };
  const held = (minutes: number, runId = RUN): string =>
    `${JSON.stringify({ at: new Date(T0 + minutes * MIN).toISOString(), type: 'review.verdict-held', issueId: 'PAN-1', data: { runId } })}\n`;
  const journal = (...lines: string[]): void => {
    mkdirSync(join(dir, '.overdeck'), { recursive: true });
    writeFileSync(join(dir, '.overdeck', 'pipeline.jsonl'), lines.join(''));
  };
  const usage = (role: string, minutes: number, cost: number | null, options: { covered?: boolean; tokens?: number } = {}): void => {
    getOverdeckDatabase().prepare('INSERT INTO cost_events (ts, agent_id, cost, input, source_file) VALUES (?, ?, ?, ?, ?)')
      .run(T0 + minutes * MIN, `agent-pan-1-review${role}`, cost, options.tokens ?? 100, options.covered ? 'subscription-covered' : null);
  };
  const outcomeText = (index = 0): string | null => describeReviewRoute(listReviewRoutes('PAN-1')[index]!).outcome;

  it('closes the decision with the verdict, the report digest and the pull request address', async () => {
    const digest = report('review');
    await decideAt(0);
    verdictAt(12, { verdict: 'CHANGES_REQUESTED' }, 'https://user:pw@github.com/o/r/pull/1?token=x#f');

    expect(listReviewRoutes('pan-1')).toEqual([{
      id: expect.any(Number), issueId: 'PAN-1', runId: RUN, commitRef: HEAD, mode: 'quick', rule: 'default', policyVersion: 1,
      chosenRoles: ['combined'], skippedRoles: ['security', 'correctness', 'performance', 'requirements', 'synthesis'], planItems: [], decidedAt: T0,
      outcome: { verdict: 'CHANGES_REQUESTED', reviewerDoneAt: T0 + 12 * MIN, verdictAt: T0 + 12 * MIN, reports: [{ role: 'combined', ...digest }], prUrl: PR },
      elapsedMs: 12 * MIN, superseded: false,
      cost: { billedUsd: null, coveredUsd: null, unpricedCalls: 0, rolesWithoutUsage: ['combined'] },
    }]);
  });

  it('keeps no address that is not https', async () => {
    await decideAt(0);
    verdictAt(1, {}, 'http://forge.local/pull/1');
    expect(listReviewRoutes('PAN-1')[0]!.outcome!.prUrl).toBeNull();
  });

  it('ends the review at the newest held verdict of the run, not after the wait for verification', async () => {
    journal(held(-5), held(8), held(10), held(11, 'another-run'));
    await decideAt(0);
    verdictAt(45);
    expect(listReviewRoutes('PAN-1')[0]).toMatchObject({ elapsedMs: 10 * MIN, outcome: { reviewerDoneAt: T0 + 10 * MIN, verdictAt: T0 + 45 * MIN } });
  });

  it('joins a verdict to the newest decision of its run made before it, once', async () => {
    await decideAt(0);
    verdictAt(5);
    await decideAt(10);
    // The replayed first verdict belongs to the first decision, which has its outcome.
    verdictAt(5);
    expect(listReviewRoutes('PAN-1').map((view) => [view.superseded, view.outcome?.verdict])).toEqual([[true, 'APPROVED'], [false, undefined]]);
    verdictAt(20, { verdict: 'CHANGES_REQUESTED' });
    verdictAt(20, { verdict: 'CHANGES_REQUESTED' });
    expect(listReviewRoutes('PAN-1').map((view) => [view.elapsedMs, view.outcome?.verdict])).toEqual([[5 * MIN, 'APPROVED'], [10 * MIN, 'CHANGES_REQUESTED']]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a run nobody recorded', { runId: 'other' }],
    ['no run', { runId: undefined }],
    ['a lane', { subRole: 'security' }],
    ['another verdict', { verdict: 'COMMENTED' }],
  ])('ignores a verdict of %s', async (_what, data) => {
    await decideAt(0);
    verdictAt(5, data);
    expect(listReviewRoutes('PAN-1')[0]!.outcome).toBeNull();
  });

  it('names the missing lane of a full review and keeps the other digests', async () => {
    for (const name of ['security', 'correctness', 'synthesis']) report(name);
    report('requirements', 'x'.repeat(1024 * 1024 + 1));
    symlinkSync(join(dir, '.pan', 'review', RUN, 'security.md'), join(dir, '.pan', 'review', RUN, 'performance.md'));
    await decideAt(0, { mode: 'full' });
    verdictAt(5);
    const { reports } = listReviewRoutes('PAN-1')[0]!.outcome!;
    expect(reports.filter((entry) => entry.sha256 === null)).toEqual([{ role: 'performance', sha256: null, bytes: null }, { role: 'requirements', sha256: null, bytes: null }]);
    expect(reports.filter((entry) => entry.sha256 !== null).map((entry) => entry.role)).toEqual(['security', 'correctness', 'synthesis']);
    expect(outcomeText()).toContain('Reports missing: performance, requirements.');
  });

  it('never shows an unknown cost as $0', async () => {
    await decideAt(0, { mode: 'full' });
    verdictAt(5);
    const costs = (): string => outcomeText()!.replace(/^.*?Cost: |Reports missing.*$/g, '').trim();
    expect(costs()).toBe('not known (no usage recorded for the reviewers).');

    usage('', 1, 0);
    usage('-security', 1, null);
    expect(listReviewRoutes('PAN-1')[0]!.cost).toEqual({ billedUsd: null, coveredUsd: null, unpricedCalls: 2, rolesWithoutUsage: ['correctness', 'performance', 'requirements'] });
    expect(costs()).toBe('not known (no usage recorded for correctness, performance, requirements; 2 calls have no price).');

    usage('-correctness', 1, 1.34);
    usage('-requirements', 1, 2.1, { covered: true });
    expect(costs()).toBe('at least $1.34, and $2.10 covered by a subscription (no usage recorded for performance; 2 calls have no price).');
  });

  it('reads the cost of a review a subscription covers', async () => {
    await decideAt(0);
    verdictAt(5);
    usage('', 1, 2.1, { covered: true });
    expect(outcomeText()).toContain('Cost: $2.10, covered by a subscription.');
  });

  it('splits the cost between two decisions', async () => {
    await decideAt(0);
    verdictAt(5);
    await decideAt(10);
    usage('', -1, 100);
    usage('', 1, 1);
    // Usage often arrives after the verdict.
    usage('', 9, 2);
    usage('', 10, 4);
    expect(listReviewRoutes('PAN-1').map((view) => view.cost.billedUsd)).toEqual([3, 4]);
  });

  it('names no role and no cost for a dispatch without a reviewer', async () => {
    await decideAt(0, { mode: 'none', runId: undefined });
    expect(listReviewRoutes('PAN-1')[0]!.cost).toEqual({ billedUsd: null, coveredUsd: null, unpricedCalls: 0, rolesWithoutUsage: [] });
  });

  it('stores no part of the notes, the summary or the reports, and returns no workspace path', async () => {
    const secret = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
    report('review', `reviewtext ${secret}`);
    await decideAt(0);
    verdictAt(5, { summary: `summarytext ${secret}`, notes: `notestext ${secret}`, uatNotes: `uattext ${secret}` });
    const stored = JSON.stringify([decisions(), getOverdeckDatabase().prepare('SELECT * FROM review_route_outcomes').all()]);
    expect(stored).toContain('APPROVED');
    for (const part of [secret, 'reviewtext', 'summarytext', 'notestext', 'uattext']) expect(stored).not.toContain(part);
    expect(JSON.stringify(listReviewRoutes('PAN-1'))).not.toContain(dir);
  });

  it('reads the same after the workspace is deleted', async () => {
    report('review');
    await decideAt(0);
    verdictAt(5);
    const before = listReviewRoutes('PAN-1');
    rmSync(dir, { recursive: true, force: true });
    expect(listReviewRoutes('PAN-1')).toEqual(before);
    expect(before).toHaveLength(1);
  });

  it('never throws when the database does', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.databaseError.current = new Error('SQLITE_BUSY');
    expect(() => verdictAt(5)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SQLITE_BUSY'));
    mocks.databaseError.current = null;
  });
});
