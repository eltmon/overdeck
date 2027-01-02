/**
 * PAN-8021 WI-5: what happens by itself to an approved issue that stays on this
 * computer. Real repositories and records, a clock the test moves; the merge, the
 * tracker and the delivery to the agent are replaced.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitFile, git, makeRepo } from '../../../../../tests/helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-auto-merge-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});
const mocks = vi.hoisted(() => ({ pause: vi.fn() }));
vi.mock('../../../../lib/agents/agent-state.js', async (original) => ({ ...await original<object>(), getIssuePause: mocks.pause }));

import { AUTO_MERGE_COOLDOWN_MS } from '../../../../lib/cloister/auto-merge-config.js';
import { appendLocalPipelineRecord } from '../../../../lib/cloister/local-pipeline-records.js';
import { readPipelineJournal } from '../../../../lib/cloister/pipeline-journal.js';
import { appendReviewRunRecord, markLegacyReviewImportDone } from '../../../../lib/cloister/review-run-records.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { invalidateProjectsConfigCache } from '../../../../lib/projects.js';
import { __resetLocalAutoMergeForTests, LOCAL_MERGE_RETRY_MS, runLocalAutoMergeTick, type LocalAutoMergeDeps } from '../local-auto-merge.js';

const ISSUE = 'ACME-1';
const MINUTE = 60_000;
let root: string;
let repo: string;
let workspace: string;
let head: string;
let deps: { [K in keyof Required<LocalAutoMergeDeps>]: ReturnType<typeof vi.fn> };

function configure(project: Record<string, unknown> = { auto_merge_default: 'auto' }): void {
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: { name: 'acme', path: repo, issue_prefix: 'ACME', push_policy: 'never', ...project } } }));
  invalidateProjectsConfigCache();
}
function approve(): void {
  const runId = `agent-acme-1-review-${head.slice(0, 8)}`;
  appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'dispatched', mode: 'quick', anchor: head, source: 'review-dispatch' });
  appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'verdict', verdict: 'APPROVED', anchor: head, source: 'verdict-route' });
  appendLocalPipelineRecord({ issueId: ISSUE, kind: 'verified', head, targetBranch: 'main' });
}
const tick = () => runLocalAutoMergeTick(deps as LocalAutoMergeDeps);
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  // Only the clock: git and the files need their real timers.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-04T10:00:00Z') });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'local-auto-merge-')));
  repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  configure();
  closeOverdeckDatabase();
  markLegacyReviewImportDone();
  makeRepo(repo);
  commitFile(repo, '.gitignore', '.overdeck/\n');
  commitFile(repo, 'shared.txt', 'base\n');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
  head = commitFile(workspace, 'shared.txt', 'feature\n');
  approve();
  mocks.pause.mockReset().mockReturnValue({ status: 'unpaused' });
  deps = {
    listWorkspaces: vi.fn(() => [{ issueId: ISSUE, path: workspace }]),
    readLabels: vi.fn(async () => []),
    isOpen: vi.fn(async () => true),
    merge: vi.fn(async () => ({ success: true, statusCode: 200, outcome: 'merged' })),
    resolveTarget: vi.fn(async () => ({ agentId: 'agent-acme-1' })),
    deliver: vi.fn(async () => ({ delivered: true })),
    surfaceNeedsYou: vi.fn(async () => undefined),
  };
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

afterEach(() => {
  __resetLocalAutoMergeForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('merging by itself (PAN-8021)', () => {
  it('merges the reviewed commit once the approval is five minutes old, without a stored row (ac1)', async () => {
    later(AUTO_MERGE_COOLDOWN_MS - 1);
    expect(await tick()).toEqual([]);
    expect(deps.merge).not.toHaveBeenCalled();
    later(1);
    expect(await tick()).toEqual([`ACME-1: merged ${head.slice(0, 8)}`]);
    expect(deps.merge).toHaveBeenCalledExactlyOnceWith(ISSUE, { kind: 'normal', expectedHeadSha: head });
    expect(getOverdeckDatabase().prepare('SELECT COUNT(*) AS n FROM pending_auto_merges').get()).toEqual({ n: 0 });
  });

  it.each<[string, () => void]>([
    ['the project holds', () => configure({ auto_merge_default: 'hold' })],
    ['nothing says auto', () => configure({})],
    ['a label holds', () => deps.readLabels.mockResolvedValue(['hold-for-uat'])],
    ['the labels cannot be read', () => deps.readLabels.mockRejectedValue(new Error('offline'))],
    ['a blocker label is set', () => deps.readLabels.mockResolvedValue(['auto-merge', 'do-not-merge'])],
    ['the issue is paused', () => mocks.pause.mockReturnValue({ status: 'paused', agentId: 'agent-acme-1', stoppedAgents: [] })],
    ['the pause cannot be read', () => mocks.pause.mockReturnValue({ status: 'unknown', agentId: 'agent-acme-1', reason: 'broken' })],
    ['the ticket is closed', () => deps.isOpen.mockResolvedValue(false)],
    ['this is a peer dashboard', () => vi.stubEnv('OVERDECK_DISABLE_DEACON', '1')],
    ['automatic merging is off', () => vi.stubEnv('OVERDECK_DISABLE_AUTO_MERGE', '1')],
    ['the project has another policy', () => configure({ auto_merge_default: 'auto', push_policy: 'operator' })],
    ['the branch moved', () => { commitFile(workspace, 'more.txt', 'more\n'); }],
  ])('does not merge when %s (ac2)', async (_, prepare) => {
    prepare();
    later(AUTO_MERGE_COOLDOWN_MS);
    await tick();
    expect(deps.merge).not.toHaveBeenCalled();
  });

  it('merges with the label auto-merge in a project that holds', async () => {
    configure({ auto_merge_default: 'hold' });
    deps.readLabels.mockResolvedValue(['auto-merge']);
    later(AUTO_MERGE_COOLDOWN_MS);
    await tick();
    expect(deps.merge).toHaveBeenCalledTimes(1);
  });

  it('asks a refused merge again only after a change or ten minutes (ac3)', async () => {
    deps.merge.mockResolvedValue({ success: false, statusCode: 409, refused: true, error: 'unsaved changes' });
    writeFileSync(join(repo, 'shared.txt'), 'mine\n');
    later(AUTO_MERGE_COOLDOWN_MS);
    expect(await tick()).toEqual(['ACME-1: not merged: unsaved changes']);
    later(MINUTE);
    expect(await tick()).toEqual([]);
    expect(deps.merge).toHaveBeenCalledTimes(1);
    expect(deps.readLabels).toHaveBeenCalledTimes(1);

    git(repo, 'checkout', '-q', '--', 'shared.txt');
    await tick();
    expect(deps.merge).toHaveBeenCalledTimes(2);

    commitFile(repo, 'later.txt', 'later\n');
    await tick();
    expect(deps.merge).toHaveBeenCalledTimes(3);

    head = commitFile(workspace, 'more.txt', 'more\n');
    approve();
    later(AUTO_MERGE_COOLDOWN_MS);
    await tick();
    expect(deps.merge).toHaveBeenLastCalledWith(ISSUE, { kind: 'normal', expectedHeadSha: head });
    expect(deps.merge).toHaveBeenCalledTimes(4);

    later(LOCAL_MERGE_RETRY_MS - 1);
    await tick();
    expect(deps.merge).toHaveBeenCalledTimes(4);
    later(1);
    await tick();
    expect(deps.merge).toHaveBeenCalledTimes(5);
  });

  it('asks a held issue again as soon as the project allows it', async () => {
    configure({ auto_merge_default: 'hold' });
    later(AUTO_MERGE_COOLDOWN_MS);
    await tick();
    configure();
    await tick();
    expect(deps.merge).toHaveBeenCalledTimes(1);
  });

  it('asks a deferred merge again on the next tick', async () => {
    deps.merge.mockResolvedValueOnce({ success: false, statusCode: 409, deferred: true, error: 'another merge runs' });
    later(AUTO_MERGE_COOLDOWN_MS);
    await tick();
    await tick();
    expect(deps.merge).toHaveBeenCalledTimes(2);
  });
});

describe('the repair of a conflict that came after the approval (PAN-8021)', () => {
  it('goes to the work agent once for each pair of commits, also with automatic merging off (ac4)', async () => {
    vi.stubEnv('OVERDECK_DISABLE_AUTO_MERGE', '1');
    configure({ auto_merge_default: 'hold' });
    const target = commitFile(repo, 'shared.txt', 'target\n');
    expect(await tick()).toEqual([`ACME-1: sent the conflict repair for ${head.slice(0, 8)} to agent-acme-1`]);
    const [agentId, prompt, key] = deps.deliver.mock.calls[0]!;
    expect(agentId).toBe('agent-acme-1');
    expect(key).toBe(`conflict-repair:acme-1:${head.slice(0, 8)}:${target.slice(0, 8)}`);
    expect(prompt).toContain('conflicts with the local branch main');
    expect(prompt).toContain('Conflicting paths: shared.txt');
    expect(prompt).toContain('pan sync-main ACME-1');
    expect(prompt).toContain('pan done ACME-1');
    expect(prompt).not.toMatch(/origin|GitHub|the PR/);

    __resetLocalAutoMergeForTests(); // A restart.
    expect(await tick()).toEqual([]);
    expect(deps.deliver).toHaveBeenCalledTimes(1);
    commitFile(repo, 'later.txt', 'later\n');
    await tick();
    expect(deps.deliver).toHaveBeenCalledTimes(2);
    expect(deps.merge).not.toHaveBeenCalled();
  });

  it('asks a person once when no agent can be reached', async () => {
    commitFile(repo, 'shared.txt', 'target\n');
    deps.resolveTarget.mockResolvedValue({ needsYou: true, reason: 'no work agent' });
    await tick();
    await tick();
    expect(deps.surfaceNeedsYou).toHaveBeenCalledExactlyOnceWith(ISSUE, expect.stringContaining('no work agent'), expect.anything());
    expect(readPipelineJournal(workspace).filter(({ type }) => type === 'conflict.repair-escalated')).toHaveLength(1);
  });

  it('records nothing while the agent waits for memory, and asks again (PAN-8472)', async () => {
    commitFile(repo, 'shared.txt', 'target\n');
    deps.resolveTarget.mockResolvedValue({ waitsForMemory: true, reason: 'too little memory' });
    expect(await tick()).toEqual([]);
    expect(await tick()).toEqual([]);
    expect(deps.resolveTarget).toHaveBeenCalledTimes(2);
    expect(deps.deliver).not.toHaveBeenCalled();
    expect(deps.surfaceNeedsYou).not.toHaveBeenCalled();
    expect(readPipelineJournal(workspace).filter(({ type }) => type.startsWith('conflict.'))).toEqual([]);
  });

  it('sends nothing for a closed ticket, or when the repair patrol is switched off', async () => {
    commitFile(repo, 'shared.txt', 'target\n');
    deps.isOpen.mockResolvedValueOnce(false);
    await tick();
    vi.stubEnv('OVERDECK_DISABLE_CONFLICT_REPAIR', '1');
    await tick();
    expect(deps.deliver).not.toHaveBeenCalled();
  });
});
