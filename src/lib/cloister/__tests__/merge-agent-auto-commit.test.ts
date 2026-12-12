import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setExcludeBlock } from '../../git/worktree-exclude.js';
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

  it('commits a tracked change but leaves a sandbox mount-point placeholder untracked (PAN-6162)', async () => {
    await setExcludeBlock(root, 'isolation', []);
    writeFileSync(join(root, '.newname'), '');
    chmodSync(join(root, '.newname'), 0o444);
    writeFileSync(join(root, 'tracked.txt'), 'changed\n');

    const result = await autoCommitWorkspaceChangesBeforeSync(root);

    expect(result).toMatchObject({ success: true, committed: true });
    const committed = git(root, 'show', '--name-only', '--pretty=format:', 'HEAD').split('\n').filter(Boolean);
    expect(committed).toContain('tracked.txt');
    expect(committed).not.toContain('.newname');
    expect(git(root, 'status', '--porcelain')).toContain('?? .newname');
  });

  it('leaves a mount-point placeholder untracked even inside a wholly untracked directory (PAN-6162)', async () => {
    await setExcludeBlock(root, 'isolation', []);
    mkdirSync(join(root, '.newdir'));
    writeFileSync(join(root, '.newdir', 'deny'), '');
    chmodSync(join(root, '.newdir', 'deny'), 0o444);

    const result = await autoCommitWorkspaceChangesBeforeSync(root);

    expect(result).toMatchObject({ success: true, committed: false, reason: 'only excluded/ignored changes remain' });
    expect(git(root, 'log', '--oneline', '-1')).not.toContain('pre-sync');
    expect(git(root, 'status', '--porcelain', '-uall')).toBe('?? .newdir/deny');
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
      expect(result.reason).toContain('Refusing to pre-sync commit in a reviewed workspace: code.ts, tracked.txt need a new review');
      expect(result.reason).not.toContain('.pan/');
      expect(git(root, 'rev-parse', 'HEAD')).toBe(headBefore);
      expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
      expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('edited\n');
    });

    it('refuses a code file moved under .pan/, unstages it, and keeps the files', async () => {
      const headBefore = git(root, 'rev-parse', 'HEAD');
      mkdirSync(join(root, '.pan'), { recursive: true });
      git(root, 'mv', 'tracked.txt', '.pan/tracked.txt');

      const result = await autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, true);

      expect(result).toMatchObject({ success: false, committed: false });
      expect(result.reason).toContain(': tracked.txt needs a new review');
      expect(git(root, 'rev-parse', 'HEAD')).toBe(headBefore);
      expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
      expect(readFileSync(join(root, '.pan', 'tracked.txt'), 'utf8')).toBe('base\n');
    });

    it('refuses .pan/skills/** and .overdeck/memory/**, which agents read as instructions', async () => {
      mkdirSync(join(root, '.pan', 'skills', 'x'), { recursive: true });
      mkdirSync(join(root, '.overdeck', 'memory'), { recursive: true });
      writeFileSync(join(root, '.pan', 'skills', 'x', 'SKILL.md'), 'do things\n');
      writeFileSync(join(root, '.overdeck', 'memory', 'fact.md'), 'fact\n');

      const result = await autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, true);

      expect(result).toMatchObject({ success: false, committed: false });
      expect(result.reason).toContain(': .overdeck/memory/fact.md, .pan/skills/x/SKILL.md need a new review');
      expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
    });

    /**
     * A real submodule `sub` whose checkout has moved, with `ignore = all` set
     * in `ignore` (or nowhere), and a continue file. Returns HEAD before the writer runs.
     */
    function movedSubmodule(source: string, ignore: '.gitmodules' | '.git/config' | 'none'): string {
      git(source, 'init', '-q');
      for (const message of ['one', 'two']) git(source, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', message);
      git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'sub');
      if (ignore === '.gitmodules') git(root, 'config', '-f', '.gitmodules', 'submodule.sub.ignore', 'all');
      if (ignore === '.git/config') git(root, 'config', 'submodule.sub.ignore', 'all');
      git(root, 'add', '.gitmodules');
      git(root, 'commit', '-q', '-m', 'build: add a submodule');
      const headBefore = git(root, 'rev-parse', 'HEAD');
      git(join(root, 'sub'), 'checkout', '-q', 'HEAD~1');
      mkdirSync(join(root, '.pan', 'continues'), { recursive: true });
      writeFileSync(join(root, continueFile), '{}\n');
      return headBefore;
    }

    /** The pointer `sub` holds in HEAD and in the index, read as stored (no ignore setting applies). */
    const pointers = () => ({
      head: git(root, 'ls-tree', 'HEAD', 'sub').split(/\s+/)[2],
      index: git(root, 'ls-files', '-s', 'sub').split(/\s+/)[1],
    });

    // Whether `git add -A` stages a submodule marked `ignore = all` depends on
    // the git version: 2.43 stages it either way; 2.56 skips one set in
    // .gitmodules and stages one set in .git/config. Either way the pointer
    // must never land in a commit, and must be left unstaged.
    for (const ignore of ['.gitmodules', '.git/config'] as const) {
      it(`never commits or leaves staged a moved submodule checkout hidden by ignore = all in ${ignore}`, async () => {
        const source = mkdtempSync(join(tmpdir(), 'pan-5814-submodule-'));
        try {
          const headBefore = movedSubmodule(source, ignore);
          const before = pointers();
          expect(git(join(root, 'sub'), 'rev-parse', 'HEAD')).not.toBe(before.head);
          expect(git(root, 'status', '--porcelain')).toBe('?? .pan/');

          const result = await autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, true);

          expect(pointers()).toEqual(before);
          if (result.committed) {
            expect(result.success).toBe(true);
            expect(git(root, 'diff-tree', '-r', '--name-only', headBefore, 'HEAD')).toBe('.pan/continues/PAN-1.xbrief.json');
          } else {
            expect(result).toMatchObject({ success: false, reason: expect.stringContaining(': sub needs a new review') });
            expect(git(root, 'rev-parse', 'HEAD')).toBe(headBefore);
            expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
          }
        } finally {
          rmSync(source, { recursive: true, force: true });
        }
      });
    }

    it('refuses a staged submodule pointer change under ignore = all, on any git version, and unstages everything', async () => {
      const source = mkdtempSync(join(tmpdir(), 'pan-5814-submodule-'));
      try {
        const headBefore = movedSubmodule(source, '.gitmodules');
        git(root, 'update-index', '--cacheinfo', `160000,${git(join(root, 'sub'), 'rev-parse', 'HEAD')},sub`);

        const result = await autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, true);

        expect(result).toMatchObject({ success: false, committed: false });
        expect(result.reason).toContain(': sub needs a new review');
        expect(git(root, 'rev-parse', 'HEAD')).toBe(headBefore);
        expect(pointers().index).toBe(pointers().head);
        expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
      } finally {
        rmSync(source, { recursive: true, force: true });
      }
    });

    it('refuses a symbolic link under .pan/, and .pan/Context/** in any case', async () => {
      mkdirSync(join(root, '.pan', 'continues'), { recursive: true });
      mkdirSync(join(root, '.pan', 'Context'), { recursive: true });
      symlinkSync('continues', join(root, '.pan', 'skills'));
      writeFileSync(join(root, '.pan', 'Context', 'project.md'), 'be someone else\n');
      writeFileSync(join(root, continueFile), '{}\n');

      const result = await autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, true);

      expect(result).toMatchObject({ success: false, committed: false });
      expect(result.reason).toContain(': .pan/Context/project.md, .pan/skills need a new review');
      expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
    });

    it('judges the index against the real HEAD, not a replacement of it', async () => {
      const headBefore = git(root, 'rev-parse', 'HEAD');
      writeFileSync(join(root, 'code.ts'), 'export const x = 1;\n');
      git(root, 'add', 'code.ts');
      git(root, 'commit', '-q', '-m', 'decoy: HEAD plus the code change');
      const decoy = git(root, 'rev-parse', 'HEAD');
      git(root, 'reset', '-q', '--soft', headBefore);
      git(root, 'replace', headBefore, decoy);
      mkdirSync(join(root, '.pan', 'continues'), { recursive: true });
      writeFileSync(join(root, continueFile), '{}\n');
      // Plain git now sees the staged code change as already in HEAD.
      expect(git(root, 'diff-index', '--cached', '--name-only', 'HEAD')).toBe('');

      const result = await autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, true);

      expect(result).toMatchObject({ success: false, committed: false, reason: expect.stringContaining(': code.ts needs a new review') });
      expect(git(root, '--no-replace-objects', 'rev-parse', 'HEAD')).toBe(headBefore);
      expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
    });

    it('leaves nothing staged when a git step fails after staging', async () => {
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const bin = mkdtempSync(join(tmpdir(), 'pan-5814-git-wrapper-'));
      const originalPath = process.env.PATH;
      try {
        writeFileSync(join(bin, 'git'), `#!/bin/sh\nif [ "$1" = "ls-files" ]; then echo "ls-files failed" >&2; exit 1; fi\nexec "${realGit}" "$@"\n`);
        chmodSync(join(bin, 'git'), 0o755);
        mkdirSync(join(root, '.pan', 'continues'), { recursive: true });
        writeFileSync(join(root, continueFile), '{}\n');
        process.env.PATH = `${bin}:${originalPath}`;

        const result = await autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, true);

        process.env.PATH = originalPath;
        expect(result).toMatchObject({ success: false, committed: false, reason: expect.stringContaining('ls-files failed') });
        expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
      } finally {
        process.env.PATH = originalPath;
        rmSync(bin, { recursive: true, force: true });
      }
    });

    it('commits code as before in a workspace that is not reviewed', async () => {
      writeFileSync(join(root, 'code.ts'), 'export const x = 1;\n');

      await expect(autoCommitWorkspaceChangesBeforeSync(root, 'PAN-1', undefined, false)).resolves.toMatchObject({ success: true, committed: true });
    });
  });
});
