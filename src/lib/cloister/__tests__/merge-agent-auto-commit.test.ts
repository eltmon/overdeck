import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { autoCommitWorkspaceChangesBeforeSync } from '../merge-agent.js';

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

describe('sync-main pre-commit safety', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-sync-main-autocommit-'));
    git(root, 'init', '-q');
    git(root, 'config', 'user.email', 'test@overdeck.local');
    git(root, 'config', 'user.name', 'Overdeck Test');
    git(root, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(root, 'tracked.txt'), 'base\n');
    git(root, 'add', 'tracked.txt');
    git(root, 'commit', '-q', '-m', 'base');
    git(root, 'branch', '-M', 'main');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('does not complete an unresolved merge', async () => {
    git(root, 'switch', '-q', '-c', 'side');
    writeFileSync(join(root, 'tracked.txt'), 'side\n');
    git(root, 'commit', '-qam', 'side');
    git(root, 'switch', '-q', 'main');
    writeFileSync(join(root, 'tracked.txt'), 'main\n');
    git(root, 'commit', '-qam', 'main');
    const headBeforeMerge = git(root, 'rev-parse', 'HEAD');
    expect(() => git(root, 'merge', 'side')).toThrow();

    const result = await autoCommitWorkspaceChangesBeforeSync(root);

    expect(result).toMatchObject({ success: false, committed: false });
    expect(result.reason).toContain('MERGE_HEAD');
    expect(git(root, 'rev-parse', 'HEAD')).toBe(headBeforeMerge);
    expect(git(root, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).not.toBe('');
  });

  it('rejects tracked conflict-marker content without staging or committing it', async () => {
    const headBefore = git(root, 'rev-parse', 'HEAD');
    writeFileSync(join(root, 'tracked.txt'), '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> side\n');

    const result = await autoCommitWorkspaceChangesBeforeSync(root);

    expect(result).toMatchObject({ success: false, committed: false });
    expect(result.reason).toContain('tracked.txt');
    expect(git(root, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
    expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toContain('<<<<<<< HEAD');
  });

  it('commits .overdeck/memory/x.md and leaves .overdeck/config.yaml uncommitted (PAN-3957 D17)', async () => {
    mkdirSync(join(root, '.overdeck', 'memory'), { recursive: true });
    writeFileSync(join(root, '.overdeck', 'memory', 'x.md'), '---\ntype: feedback\ndescription: x\n---\nBody.\n');
    writeFileSync(join(root, '.overdeck', 'config.yaml'), 'machine: local\n');
    writeFileSync(join(root, 'code.ts'), 'export const x = 1;\n');

    const result = await autoCommitWorkspaceChangesBeforeSync(root);

    expect(result).toMatchObject({ success: true, committed: true });
    const committed = git(root, 'show', '--name-only', '--pretty=format:', 'HEAD').split('\n').filter(Boolean);
    expect(committed).toContain('.overdeck/memory/x.md');
    expect(committed).toContain('code.ts');
    expect(committed).not.toContain('.overdeck/config.yaml');
    expect(git(root, 'status', '--porcelain')).toContain('.overdeck/config.yaml');
  });

  describe('in a reviewed workspace (PAN-5814)', () => {
    const continueFile = join('.pan', 'continues', 'PAN-1.xbrief.json');

    it('commits bookkeeping-only changes', async () => {
      mkdirSync(join(root, '.pan', 'continues'), { recursive: true });
      writeFileSync(join(root, continueFile), '{}\n');
      writeFileSync(join(root, '.pan', 'continue.json'), '{}\n');

      const result = await autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, true);

      expect(result).toMatchObject({ success: true, committed: true });
      expect(git(root, 'show', '--name-only', '--pretty=format:', 'HEAD').split('\n').filter(Boolean)).toEqual(['.pan/continues/PAN-1.xbrief.json']);
    });

    it('refuses code changes, naming only them, and stages and commits nothing', async () => {
      const headBefore = git(root, 'rev-parse', 'HEAD');
      mkdirSync(join(root, '.pan', 'continues'), { recursive: true });
      writeFileSync(join(root, continueFile), '{}\n');
      writeFileSync(join(root, '.pan', 'continue.json'), '{}\n');
      writeFileSync(join(root, 'tracked.txt'), 'edited\n');
      writeFileSync(join(root, 'code.ts'), 'export const x = 1;\n');

      const result = await autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, true);

      expect(result).toMatchObject({ success: false, committed: false });
      expect(result.reason).toContain('Refusing to pre-sync commit in a reviewed workspace: tracked.txt, code.ts are not bookkeeping');
      expect(result.reason).not.toContain('.pan/');
      expect(git(root, 'rev-parse', 'HEAD')).toBe(headBefore);
      expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
    });

    it('refuses a code file moved under .pan/, and leaves the index as it was', async () => {
      const headBefore = git(root, 'rev-parse', 'HEAD');
      mkdirSync(join(root, '.pan'), { recursive: true });
      git(root, 'mv', 'tracked.txt', '.pan/tracked.txt');
      const staged = git(root, 'diff', '--cached', '--name-status');

      const result = await autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, true);

      expect(result).toMatchObject({ success: false, committed: false });
      expect(result.reason).toContain('tracked.txt is not bookkeeping');
      expect(git(root, 'rev-parse', 'HEAD')).toBe(headBefore);
      expect(git(root, 'diff', '--cached', '--name-status')).toBe(staged);
    });

    it('commits code as before in a workspace that is not reviewed', async () => {
      writeFileSync(join(root, 'code.ts'), 'export const x = 1;\n');

      await expect(autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, false)).resolves.toMatchObject({ success: true, committed: true });
    });
  });
});
