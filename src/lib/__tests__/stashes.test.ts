import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execMock = vi.hoisted(() => vi.fn());
// PAN-6174: nothing in stashes.ts should call `exec` (the shell) anymore.
const shellExecMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  // PAN-5702: refs and branch names go through execFile as argv; the mock sees the joined command.
  const execFile = (file: string, args: string[], options: unknown, callback: unknown) => execMock([file, ...args].join(' '), options, callback);
  return { ...actual, exec: shellExecMock, execFile };
});

import {
  _resetStashListCacheForTests,
  buildStashMessage,
  createRecoveryBranchFromStash,
  dropStash,
  isSalvageableStash,
  listStashes,
  listStashesCached,
  parseCanonicalStashMessage,
  parseStashListLine,
  resolveGitCommonDir,
} from '../stashes.js';

function mockExecImplementation(handler: (cmd: string) => { stdout: string; stderr?: string } | Error) {
  execMock.mockImplementation((cmd: string, _opts: unknown, cb?: (err: Error | null, result?: { stdout: string; stderr: string }) => void) => {
    const callback = (typeof _opts === 'function' ? _opts : cb)!;
    const result = handler(cmd);
    if (result instanceof Error) {
      callback(result);
      return;
    }
    callback(null, { stdout: result.stdout, stderr: result.stderr ?? '' });
  });
}

describe('stashes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetStashListCacheForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds, reads back and refuses stash messages for Rally ids (PAN-6605)', () => {
    const message = buildStashMessage('salvageable', 'us100', new Date('2026-04-27T14:15:16.123Z'), 'notes');
    expect(message).toBe('salvageable:US100:2026-04-27T14:15:16Z:notes');
    expect(parseCanonicalStashMessage(message)).toMatchObject({ kind: 'salvageable', issueId: 'US100', shortDescription: 'notes' });
    expect(parseCanonicalStashMessage('pre-merge:DE100:2026-04-27T14:15:16Z')).toMatchObject({ kind: 'pre-merge', issueId: 'DE100' });
    for (const id of ['UPDATE2', 'US100ABC', 'US']) expect(() => buildStashMessage('salvageable', id)).toThrow('Invalid issue ID format');
  });

  // PAN-1531: CanonicalStashKind narrowed to 'salvageable' only.
  // pre-spawn, pre-merge, review-temp are LegacyStashKind — recognized by
  // the parser for cleanup but never created by Overdeck code.
  it('builds canonical (salvageable-only) stash messages', () => {
    const when = new Date('2026-04-27T14:15:16.123Z');
    expect(buildStashMessage('salvageable', 'pan-879', when, 'UI Draft + notes')).toBe('salvageable:PAN-879:2026-04-27T14:15:16Z:ui-draft-notes');
    expect(buildStashMessage('salvageable', 'pan-879', when)).toBe('salvageable:PAN-879:2026-04-27T14:15:16Z:recovery');
  });

  it('rejects invalid issue ids at the stash-message boundary', () => {
    expect(() => buildStashMessage('salvageable', 'PAN-879; rm -rf /', new Date(), 'desc')).toThrow('Invalid issue ID format');
  });

  it('parses canonical stash messages and stash list lines', () => {
    const parsed = parseCanonicalStashMessage('salvageable:PAN-879:2026-04-27T14:15:16Z:workspace-notes');
    expect(parsed.kind).toBe('salvageable');
    expect(parsed.issueId).toBe('PAN-879');
    expect(parsed.shortDescription).toBe('workspace-notes');

    const offsetTimestamp = parseCanonicalStashMessage('pre-merge:PAN-879:2026-04-27T14:15:16.123+00:00');
    expect(offsetTimestamp).toMatchObject({
      kind: 'pre-merge',
      issueId: 'PAN-879',
    });
    expect(offsetTimestamp.createdAt?.toISOString()).toBe('2026-04-27T14:15:16.000Z');

    const line = parseStashListLine('stash@{2}\tabc123def456abc123def456abc123def456abcd\t2026-04-27T14:15:16+00:00\tOn feature/pan-879: pre-spawn:PAN-879:2026-04-27T14:15:16Z');
    expect(line).toMatchObject({
      ref: 'abc123def456abc123def456abc123def456abcd',
      stackRef: 'stash@{2}',
      kind: 'pre-spawn',
      issueId: 'PAN-879',
      message: 'pre-spawn:PAN-879:2026-04-27T14:15:16Z',
    });
    expect(line?.createdAt?.toISOString()).toBe('2026-04-27T14:15:16.000Z');

    const wipLine = parseStashListLine('stash@{3}\tdef456abc123def456abc123def456abc123def4\t2026-04-26T10:11:12Z\tWIP on feature/pan-879: salvageable:PAN-879:2026-04-26T10:11:12Z:user-work');
    expect(wipLine).toMatchObject({
      ref: 'def456abc123def456abc123def456abc123def4',
      stackRef: 'stash@{3}',
      kind: 'salvageable',
      shortDescription: 'user-work',
    });

    const reviewTemp = parseCanonicalStashMessage('review-temp:PAN-879:7');
    expect(reviewTemp).toMatchObject({
      kind: 'review-temp',
      issueId: 'PAN-879',
      sequence: 7,
    });

    const multiHyphenReviewTemp = parseCanonicalStashMessage('review-temp:KRUX-SUB-3:8');
    expect(multiHyphenReviewTemp).toMatchObject({
      kind: 'review-temp',
      issueId: 'KRUX-SUB-3',
      sequence: 8,
    });

    const multiHyphen = parseCanonicalStashMessage('pre-merge:KRUX-SUB-3:2026-04-27T14:15:16Z');
    expect(multiHyphen).toMatchObject({
      kind: 'pre-merge',
      issueId: 'KRUX-SUB-3',
    });

    expect(parseStashListLine('')).toBeNull();

    const invalidDateLine = parseStashListLine('stash@{1}\tabc123def456abc123def456abc123def456abcd\tnot-a-date\tOn feature/pan-879: pre-spawn:PAN-879:2026-04-27T14:15:16Z');
    expect(invalidDateLine).toMatchObject({
      ref: 'abc123def456abc123def456abc123def456abcd',
      stackRef: 'stash@{1}',
      kind: 'pre-spawn',
    });
    expect(invalidDateLine?.createdAt?.toISOString()).toBe('2026-04-27T14:15:16.000Z');

    const legacyLine = parseStashListLine('stash@{4}: On feature/pan-879: pre-merge:PAN-879:2026-04-27T14:15:16Z');
    expect(legacyLine).toMatchObject({
      ref: 'stash@{4}',
      stackRef: 'stash@{4}',
      kind: 'pre-merge',
    });
  });


  it('lists stashes with stable refs and stack refs', async () => {
    mockExecImplementation((cmd) => {
      if (cmd === 'git stash list --format=%gd%x09%H%x09%cI%x09%gs') {
        return {
          stdout: [
            'stash@{1}\tabc123def456abc123def456abc123def456abcd\t2026-04-27T14:15:16+00:00\tOn feature/pan-879: pre-spawn:PAN-879:2026-04-27T14:15:16Z',
            'stash@{0}\tdef456abc123def456abc123def456abc123def4\t2026-04-26T10:11:12Z\tWIP on feature/pan-879: salvageable:PAN-879:2026-04-26T10:11:12Z:user-work',
          ].join('\n'),
        };
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    await expect(listStashes('/tmp/workspace')).resolves.toMatchObject([
      {
        ref: 'abc123def456abc123def456abc123def456abcd',
        stackRef: 'stash@{1}',
        kind: 'pre-spawn',
      },
      {
        ref: 'def456abc123def456abc123def456abc123def4',
        stackRef: 'stash@{0}',
        kind: 'salvageable',
      },
    ]);
    expect(shellExecMock).not.toHaveBeenCalled();
  });

  it('returns no stashes for a directory that is not a git repository', async () => {
    mockExecImplementation((cmd) => {
      if (cmd === 'git stash list --format=%gd%x09%H%x09%cI%x09%gs') {
        throw new Error('Command failed: git stash list\nfatal: not a git repository (or any of the parent directories): .git');
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    await expect(listStashes('/tmp/wrapper-workspace')).resolves.toEqual([]);
    expect(shellExecMock).not.toHaveBeenCalled();
  });

  describe('resolveGitCommonDir / listStashesCached (PAN-6174)', () => {
    let tmpRoot: string;
    let mainDir: string;
    let wtDir: string;

    beforeEach(() => {
      tmpRoot = mkdtempSync(join(tmpdir(), 'overdeck-stashes-test-'));
      mainDir = join(tmpRoot, 'main');
      wtDir = join(tmpRoot, 'wt');
      mkdirSync(join(mainDir, '.git', 'worktrees', 'w1'), { recursive: true });
      writeFileSync(join(mainDir, '.git', 'worktrees', 'w1', 'commondir'), '../..\n');
      mkdirSync(wtDir, { recursive: true });
      writeFileSync(join(wtDir, '.git'), `gitdir: ${join(mainDir, '.git', 'worktrees', 'w1')}\n`);
    });

    afterEach(() => {
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('resolves worktree and main repo dirs to the same common .git dir, and a dirless path to itself', async () => {
      const expected = join(mainDir, '.git');
      await expect(resolveGitCommonDir(wtDir)).resolves.toBe(expected);
      await expect(resolveGitCommonDir(mainDir)).resolves.toBe(expected);
      const plainDir = join(tmpRoot, 'no-git-here');
      mkdirSync(plainDir, { recursive: true });
      await expect(resolveGitCommonDir(plainDir)).resolves.toBe(plainDir);
    });

    it('listStashesCached shares one git stash list for main and a worktree of the same repo, and re-reads after the TTL', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      mockExecImplementation((cmd) => {
        if (cmd === 'git stash list --format=%gd%x09%H%x09%cI%x09%gs') return { stdout: '' };
        throw new Error(`unexpected command: ${cmd}`);
      });

      await listStashesCached(mainDir);
      await listStashesCached(wtDir);
      expect(execMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(15_000);
      await listStashesCached(wtDir);
      expect(execMock).toHaveBeenCalledTimes(2);
    });

    it('dropStash invalidates the cached stash list for the repo', async () => {
      mockExecImplementation((cmd) => {
        if (cmd === 'git stash list --format=%gd%x09%H%x09%cI%x09%gs') return { stdout: '' };
        if (cmd === 'git rev-parse --verify --end-of-options stash@{0}') return { stdout: 'abc123def456abc123def456abc123def456abcd\n' };
        if (cmd === 'git stash drop stash@{0}') return { stdout: '' };
        throw new Error(`unexpected command: ${cmd}`);
      });

      await listStashesCached(mainDir);
      expect(execMock).toHaveBeenCalledTimes(1);

      await dropStash(mainDir, 'abc123def456abc123def456abc123def456abcd', 'stash@{0}');

      await listStashesCached(wtDir);
      expect(execMock).toHaveBeenCalledTimes(1 + 2 + 1); // list, rev-parse, drop, list again
    });
  });

  it('re-resolves a stable stash sha before destructive operations', async () => {
    mockExecImplementation((cmd) => {
      if (cmd === 'git stash list --format=%gd%x09%H%x09%cI%x09%gs') {
        return {
          stdout: 'stash@{3}\tabc123def456abc123def456abc123def456abcd\t2026-04-27T14:15:16+00:00\tOn feature/pan-879: pre-merge:PAN-879:2026-04-27T14:15:16Z',
        };
      }
      if (cmd === 'git rev-parse --verify --end-of-options stash@{3}') return { stdout: 'abc123def456abc123def456abc123def456abcd\n' };
      if (cmd === 'git stash drop stash@{3}') return { stdout: '' };
      if (cmd === 'git branch --no-track recovery/PAN-879-ui-draft-notes stash@{3}') return { stdout: '' };
      throw new Error(`unexpected command: ${cmd}`);
    });

    await dropStash('/tmp/workspace', 'abc123def456abc123def456abc123def456abcd');
    await expect(createRecoveryBranchFromStash('/tmp/workspace', 'abc123def456abc123def456abc123def456abcd', 'PAN-879', 'UI Draft + notes')).resolves.toBe('recovery/PAN-879-ui-draft-notes');
  });

  it('uses the provided stack ref to avoid rescanning the stash list', async () => {
    mockExecImplementation((cmd) => {
      if (cmd === 'git rev-parse --verify --end-of-options stash@{7}') return { stdout: 'abc123def456abc123def456abc123def456abcd\n' };
      if (cmd === 'git stash drop stash@{7}') return { stdout: '' };
      throw new Error(`unexpected command: ${cmd}`);
    });

    await dropStash('/tmp/workspace', 'abc123def456abc123def456abc123def456abcd', 'stash@{7}');

    expect(execMock).not.toHaveBeenCalledWith(
      'git stash list --format=%gd%x09%H%x09%cI%x09%gs',
      expect.anything(),
      expect.any(Function),
    );
  });

  it('rejects invalid issue ids when creating recovery branches', async () => {
    mockExecImplementation((cmd) => {
      if (cmd === 'git rev-parse --verify --end-of-options stash@{3}') return { stdout: 'abc123def456abc123def456abc123def456abcd\n' };
      throw new Error(`unexpected command: ${cmd}`);
    });

    await expect(createRecoveryBranchFromStash('/tmp/workspace', 'abc123def456abc123def456abc123def456abcd', 'PAN-879; touch /tmp/pwned', 'UI Draft + notes', 'stash@{3}')).rejects.toThrow('Invalid issue ID format');
  });

  it('identifies salvageable stash entries', () => {
    const salvageable = parseCanonicalStashMessage('salvageable:PAN-879:2026-04-27T14:15:16Z:user-work');
    const unknown = parseCanonicalStashMessage('random stash');

    expect(isSalvageableStash(salvageable)).toBe(true);
    expect(isSalvageableStash(unknown)).toBe(false);
  });

});
