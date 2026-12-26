import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';

// PAN-6698: the strike check asks the forge through the metered `runGh` door.
const { runGhMock } = vi.hoisted(() => ({ runGhMock: vi.fn() }));
vi.mock('../../../lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/github-quota/run-gh.js')>()),
  runGh: runGhMock,
}));

// PAN-7108 (WI-7, done-gate): updateLinearToInReview checks trackerOwnsStatus itself.
const { trackerOwnsStatusMock, linearMocks } = vi.hoisted(() => ({
  trackerOwnsStatusMock: vi.fn(() => false),
  linearMocks: {
    searchIssues: vi.fn(),
    issue: vi.fn(),
    createComment: vi.fn(),
    issueUpdate: vi.fn(),
  },
}));
vi.mock('../../../lib/tracker/status-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/tracker/status-owner.js')>()),
  trackerOwnsStatus: trackerOwnsStatusMock,
}));
vi.mock('@linear/sdk', () => ({
  LinearClient: vi.fn().mockImplementation(function () {
    return {
      searchIssues: linearMocks.searchIssues,
      issue: linearMocks.issue,
      createComment: linearMocks.createComment,
    };
  }),
}));

import { augmentCommentWithWaiver, commitPendingIssueArtifacts, recordTestWaiver, trackerStatusLine, trackerSummaryLine, updateLinearToInReview } from '../done.js';
import { verifyStrikeBranchMergedIntoMain } from '../strike-merge-verification.js';
import { readContinueState } from '../../../lib/xbrief/continue-state.js';

const execFileAsync = promisify(execFile);
const CLI = join(process.cwd(), 'dist', 'cli', 'index.js');

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd });
}

async function createStrikeRepo(issueId = 'PAN-2013'): Promise<{ projectPath: string }> {
  const root = mkdtempSync(join(tmpdir(), 'pan-strike-merged-'));
  const remotePath = join(root, 'remote.git');
  const projectPath = join(root, 'project');

  await execFileAsync('git', ['init', '--bare', remotePath]);
  mkdirSync(projectPath);
  await git(projectPath, ['init', '-b', 'main']);
  await git(projectPath, ['config', 'user.email', 'test@example.com']);
  await git(projectPath, ['config', 'user.name', 'Test User']);
  writeFileSync(join(projectPath, 'README.md'), 'base\n');
  await git(projectPath, ['add', 'README.md']);
  await git(projectPath, ['commit', '-m', 'initial']);
  await git(projectPath, ['branch', `strike/${issueId.toLowerCase()}`]);
  await git(projectPath, ['remote', 'add', 'origin', remotePath]);
  await git(projectPath, ['push', '-u', 'origin', 'main']);

  return { projectPath };
}

describe('pan done CLI options', () => {
  beforeAll(() => {
    if (!existsSync(CLI)) {
      execFileSync('npm', ['run', 'build:cli'], { cwd: process.cwd(), stdio: 'pipe', timeout: 300_000 });
    }
  }, 310_000);

  it('lists --test-waived in pan done --help (AC1)', () => {
    const output = execFileSync('node', [CLI, 'done', '--help'], { encoding: 'utf8' });
    expect(output).toContain('--test-waived <reason>');
    expect(output).toContain('Skip the test-requirement gate');
  });

  it('rejects --test-waived without a reason (AC4)', () => {
    expect(() => execFileSync('node', [CLI, 'done', 'PAN-1501', '--test-waived'])).toThrow(
      /error: option '--test-waived <reason>' argument missing/i,
    );
  });
});

describe('updateLinearToInReview (PAN-7108, done-gate.ac2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    trackerOwnsStatusMock.mockReturnValue(false);
    linearMocks.searchIssues.mockResolvedValue({ nodes: [{ id: 'issue-uuid', identifier: 'MIN-1' }] });
    linearMocks.issue.mockResolvedValue({
      id: 'issue-uuid',
      team: Promise.resolve({ states: async () => ({ nodes: [{ id: 'state-in-review', name: 'In Review', type: 'started' }] }) }),
      update: linearMocks.issueUpdate,
    });
    linearMocks.createComment.mockResolvedValue({});
  });

  it('skips the state lookup and the write, but still posts the comment, for a kept ticket', async () => {
    trackerOwnsStatusMock.mockReturnValue(true);

    await expect(updateLinearToInReview('key', 'MIN-1', 'note')).resolves.toBe(false);

    expect(linearMocks.issueUpdate).not.toHaveBeenCalled();
    expect(linearMocks.createComment).toHaveBeenCalledWith({ issueId: 'issue-uuid', body: '🤖 **Agent completed work:**\n\nnote' });
  });

  it('updates the state and returns true when the setting is unset', async () => {
    await expect(updateLinearToInReview('key', 'MIN-1', 'note')).resolves.toBe(true);

    expect(linearMocks.issueUpdate).toHaveBeenCalledWith({ stateId: 'state-in-review' });
    expect(linearMocks.createComment).toHaveBeenCalled();
  });
});

describe('trackerStatusLine / trackerSummaryLine (PAN-7108, done-gate.ac3)', () => {
  it('prints "left to the tracker", never "not updated", for a kept ticket', () => {
    expect(trackerStatusLine('MIN-1', false, true)).toBe('Ticket status left to the tracker');
    expect(trackerSummaryLine(false, true)).toBe('Left to the tracker');
  });

  it('prints "not updated" for an unset ticket whose tracker write failed', () => {
    expect(trackerStatusLine('MIN-1', false, false)).toBe('Tracker not updated');
    expect(trackerSummaryLine(false, false)).toBe('Not updated');
  });

  it('prints the issue id and "In Review" when the tracker write succeeded', () => {
    expect(trackerStatusLine('MIN-1', true, false)).toBe('Updated MIN-1 to In Review');
    expect(trackerSummaryLine(true, false)).toBe('In Review');
  });
});

describe('augmentCommentWithWaiver', () => {
  it('sets the comment to the waiver text when no comment is provided (AC2)', () => {
    expect(augmentCommentWithWaiver(undefined, 'covered by abc123')).toBe(
      'Test gate waived: covered by abc123',
    );
  });

  it('appends the waiver to an existing comment with a blank line separator (AC3)', () => {
    expect(augmentCommentWithWaiver('Initial comment', 'covered by abc123')).toBe(
      'Initial comment\n\nTest gate waived: covered by abc123',
    );
  });
});

describe('recordTestWaiver', () => {
  it('appends a D-test-waived decision to the issue continue file', async () => {
    // Workspace path must end in feature-pan-<N> for issueId detection.
    const workspace = mkdtempSync(join(tmpdir(), 'pan-done-waiver-'));
    const workspacePath = join(workspace, 'feature-pan-1501');
    mkdirSync(join(workspacePath, '.pan', 'continues'), { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: workspacePath });

    await recordTestWaiver(workspacePath, 'covered by existing test at abc123', []);

    const state = readContinueState(workspacePath, 'PAN-1501');
    expect(state?.decisions).toHaveLength(1);
    expect(state?.decisions[0].id).toBe('D-test-waived');
    expect(state?.decisions[0].summary).toBe('Test gate waived: covered by existing test at abc123');
    rmSync(workspace, { recursive: true, force: true });
  });

  it('changes nothing when the same waiver is given again, and records another reason (PAN-7390)', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-done-waiver-'));
    const workspacePath = join(workspace, 'feature-pan-1501');
    mkdirSync(workspacePath, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: workspacePath });

    await recordTestWaiver(workspacePath, 'covered at abc123', []);
    const first = readContinueState(workspacePath, 'PAN-1501');
    await recordTestWaiver(workspacePath, 'covered at abc123', []);
    expect(readContinueState(workspacePath, 'PAN-1501')).toEqual(first);

    await recordTestWaiver(workspacePath, 'covered at def456', []);
    expect(readContinueState(workspacePath, 'PAN-1501')?.decisions).toHaveLength(2);
    rmSync(workspace, { recursive: true, force: true });
  });
});

describe('commitPendingIssueArtifacts (PAN-4225)', () => {
  async function makeRepo(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'pan-done-commit-artifacts-'));
    await git(dir, ['init', '-q', '-b', 'main']);
    await git(dir, ['config', 'user.email', 'test@test.local']);
    await git(dir, ['config', 'user.name', 'Test']);
    return dir;
  }

  it('ac1: commits only .pan/continues (and .pan/specs) when a source file is also dirty', async () => {
    const dir = await makeRepo();
    mkdirSync(join(dir, '.pan', 'continues'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, '.pan', 'continues', 'PAN-5.xbrief.json'), '{"a":1}\n', 'utf-8');
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf-8');
    await execFileAsync('git', ['add', '-A'], { cwd: dir });
    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: dir });

    writeFileSync(join(dir, '.pan', 'continues', 'PAN-5.xbrief.json'), '{"a":2}\n', 'utf-8');
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 2;\n', 'utf-8');

    await commitPendingIssueArtifacts(dir, 'PAN-5');

    const { stdout: log } = await execFileAsync('git', ['log', '--format=%H'], { cwd: dir });
    expect(log.trim().split('\n')).toHaveLength(2);
    const { stdout: changed } = await execFileAsync('git', ['diff', '--name-only', 'HEAD~1', 'HEAD'], { cwd: dir });
    const changedPaths = changed.trim().split('\n').filter(Boolean);
    expect(changedPaths).toEqual(['.pan/continues/PAN-5.xbrief.json']);

    // ac2: the source file is still modified — untouched by the commit.
    const { stdout: status } = await execFileAsync('git', ['status', '--porcelain', '--', 'src/a.ts'], { cwd: dir });
    expect(status.trim()).toContain('src/a.ts');
    rmSync(dir, { recursive: true, force: true });
  });

  it('ac3: creates no commit and does not throw on a clean tree', async () => {
    const dir = await makeRepo();
    mkdirSync(join(dir, '.pan', 'continues'), { recursive: true });
    writeFileSync(join(dir, '.pan', 'continues', 'PAN-5.xbrief.json'), '{}\n', 'utf-8');
    await execFileAsync('git', ['add', '-A'], { cwd: dir });
    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: dir });

    await expect(commitPendingIssueArtifacts(dir, 'PAN-5')).resolves.toBeUndefined();

    const { stdout: log } = await execFileAsync('git', ['log', '--format=%H'], { cwd: dir });
    expect(log.trim().split('\n')).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });

  it('ac4: returns without throwing when there is no .pan directory', async () => {
    const dir = await makeRepo();
    writeFileSync(join(dir, 'README.md'), '# test\n');
    await execFileAsync('git', ['add', '-A'], { cwd: dir });
    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: dir });

    await expect(commitPendingIssueArtifacts(dir, 'PAN-5')).resolves.toBeUndefined();
    expect(existsSync(join(dir, '.pan'))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('verifyStrikeBranchMergedIntoMain', () => {
  beforeEach(() => {
    // These repos have a local bare remote, so `gh pr list` fails as it does for real.
    runGhMock.mockReset();
    runGhMock.mockRejectedValue(new Error('none of the git remotes configured for this repository point to a known GitHub host'));
  });

  it('accepts a strike branch contained in origin/main', async () => {
    const { projectPath } = await createStrikeRepo();

    await expect(verifyStrikeBranchMergedIntoMain('PAN-2013', projectPath)).resolves.toBe(
      'strike/pan-2013 is contained in origin/main',
    );
  });

  it('accepts a squash-merged strike branch with equivalent commits on origin/main', async () => {
    const { projectPath } = await createStrikeRepo();

    await git(projectPath, ['checkout', 'strike/pan-2013']);
    writeFileSync(join(projectPath, 'strike.txt'), 'squash merged\n');
    await git(projectPath, ['add', 'strike.txt']);
    await git(projectPath, ['commit', '-m', 'strike work']);
    await git(projectPath, ['checkout', 'main']);
    await git(projectPath, ['merge', '--squash', 'strike/pan-2013']);
    await git(projectPath, ['commit', '-m', 'squash strike work']);
    await git(projectPath, ['push', 'origin', 'main']);

    await expect(verifyStrikeBranchMergedIntoMain('PAN-2013', projectPath)).resolves.toBe(
      'strike/pan-2013 has no commits missing from origin/main',
    );
    // The branch name is one argument, not a shell-quoted string.
    expect(runGhMock).toHaveBeenCalledWith(
      ['pr', 'list', '--head', 'strike/pan-2013', '--state', 'merged', '--json', 'headRefOid,mergeCommit,isCrossRepository', '--limit', '30'],
      { caller: 'cli', cwd: projectPath, timeout: 15000 },
    );
  });

  it('accepts a strike branch whose merged PR landed a merge commit on origin/main', async () => {
    const { projectPath } = await createStrikeRepo();

    await git(projectPath, ['checkout', 'strike/pan-2013']);
    writeFileSync(join(projectPath, 'strike.txt'), 'squash merged\n');
    await git(projectPath, ['add', 'strike.txt']);
    await git(projectPath, ['commit', '-m', 'strike work']);
    const { stdout: branchHead } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: projectPath });
    await git(projectPath, ['checkout', 'main']);
    await git(projectPath, ['merge', '--squash', 'strike/pan-2013']);
    await git(projectPath, ['commit', '-m', 'squash strike work']);
    await git(projectPath, ['push', 'origin', 'main']);
    const { stdout: mainHead } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: projectPath });
    runGhMock.mockResolvedValue({
      stdout: JSON.stringify([
        { headRefOid: 'f'.repeat(40), mergeCommit: { oid: 'f'.repeat(40) }, isCrossRepository: true },
        { headRefOid: branchHead.trim(), mergeCommit: { oid: mainHead.trim() }, isCrossRepository: false },
      ]),
    });

    await expect(verifyStrikeBranchMergedIntoMain('PAN-2013', projectPath)).resolves.toBe(
      `strike/pan-2013 was merged by PR at ${mainHead.trim()}`,
    );
  });

  it('rejects a strike branch that has not landed on origin/main', async () => {
    const { projectPath } = await createStrikeRepo();

    await git(projectPath, ['checkout', 'strike/pan-2013']);
    writeFileSync(join(projectPath, 'strike.txt'), 'unmerged\n');
    await git(projectPath, ['add', 'strike.txt']);
    await git(projectPath, ['commit', '-m', 'strike work']);

    await expect(verifyStrikeBranchMergedIntoMain('PAN-2013', projectPath)).rejects.toThrow();
  });

  it('accepts a strike branch whose content landed under a different commit (PAN-3326)', async () => {
    const { projectPath } = await createStrikeRepo();

    // The strike commit carries the fix on its own.
    await git(projectPath, ['checkout', 'strike/pan-2013']);
    writeFileSync(join(projectPath, 'strike.txt'), 'the fix\n');
    await git(projectPath, ['add', 'strike.txt']);
    await git(projectPath, ['commit', '-m', 'strike work']);

    // main gets the same content via a commit that also touches another file, so
    // the patch-ids differ and `git cherry` reports the strike commit as missing.
    await git(projectPath, ['checkout', 'main']);
    writeFileSync(join(projectPath, 'strike.txt'), 'the fix\n');
    writeFileSync(join(projectPath, 'unrelated.txt'), 'rode along\n');
    await git(projectPath, ['add', 'strike.txt', 'unrelated.txt']);
    await git(projectPath, ['commit', '-m', 'same fix landed by another route']);
    await git(projectPath, ['push', 'origin', 'main']);

    await expect(verifyStrikeBranchMergedIntoMain('PAN-2013', projectPath)).resolves.toContain(
      'has no unlanded content on origin/main',
    );
  });

  it('accepts a fix plus fixup that landed as one squashed commit (PAN-3326)', async () => {
    const { projectPath } = await createStrikeRepo();

    // Two commits on the branch: the second supersedes the first, so neither
    // commit's own tree matches main — only the branch tip does.
    await git(projectPath, ['checkout', 'strike/pan-2013']);
    writeFileSync(join(projectPath, 'strike.txt'), 'first pass\n');
    await git(projectPath, ['add', 'strike.txt']);
    await git(projectPath, ['commit', '-m', 'strike work']);
    writeFileSync(join(projectPath, 'strike.txt'), 'final\n');
    await git(projectPath, ['add', 'strike.txt']);
    await git(projectPath, ['commit', '-m', 'strike fixup']);

    // main carries the combined result under a single commit that also touches
    // another file, so no patch-id on the branch matches anything upstream.
    await git(projectPath, ['checkout', 'main']);
    writeFileSync(join(projectPath, 'strike.txt'), 'final\n');
    writeFileSync(join(projectPath, 'unrelated.txt'), 'rode along\n');
    await git(projectPath, ['add', 'strike.txt', 'unrelated.txt']);
    await git(projectPath, ['commit', '-m', 'combined result landed elsewhere']);
    await git(projectPath, ['push', 'origin', 'main']);

    await expect(verifyStrikeBranchMergedIntoMain('PAN-2013', projectPath)).resolves.toContain(
      'has no unlanded content on origin/main',
    );
  });

  it('names the unlanded commit and paths when content really is missing (PAN-3326)', async () => {
    const { projectPath } = await createStrikeRepo();

    await git(projectPath, ['checkout', 'strike/pan-2013']);
    writeFileSync(join(projectPath, 'strike.txt'), 'never landed\n');
    await git(projectPath, ['add', 'strike.txt']);
    await git(projectPath, ['commit', '-m', 'strike work']);

    await expect(verifyStrikeBranchMergedIntoMain('PAN-2013', projectPath)).rejects.toThrow(
      /strike\.txt/,
    );
  });
});
