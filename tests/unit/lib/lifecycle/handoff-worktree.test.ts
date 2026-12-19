/**
 * PAN-5853 WI-6: close-out removes a clean, pushed handoff worktree and keeps a
 * dirty, unpushed, in-use, shared or primary one, naming the reason. Real
 * throwaway git repositories live under a mkdtemp directory.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { listUnarchivedConversationCwds, removeHandoffWorktrees, type HandoffWorktreeDeps } from '../../../../src/lib/lifecycle/handoff-worktree.js';
import { createConversation, markConversationEnded } from '../../../../src/lib/overdeck/conversations.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

let root: string;
let clone: string;
let gitConfig: string;

function git(args: string[], cwd: string): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
}

beforeAll(() => {
  // HOME is a temp dir in tests; give git an identity and an empty global config.
  gitConfig = join(mkdtempSync(join(tmpdir(), 'overdeck-handoff-gitconfig-')), 'gitconfig');
  writeFileSync(gitConfig, '');
  process.env.GIT_CONFIG_GLOBAL = gitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_AUTHOR_NAME = 'Test';
  process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
  process.env.GIT_COMMITTER_NAME = 'Test';
  process.env.GIT_COMMITTER_EMAIL = 'test@example.com';
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'overdeck-handoff-worktree-')));
  const origin = join(root, 'origin.git');
  clone = join(root, 'clone');
  git(['init', '--bare', '-q', '-b', 'main', origin], root);
  git(['clone', '-q', origin, clone], root);
  writeFileSync(join(clone, 'README.md'), 'hello\n');
  writeFileSync(join(clone, '.gitignore'), '.tmp/\nnode_modules/\nnotes/target\n');
  git(['add', 'README.md', '.gitignore'], clone);
  git(['commit', '-q', '-m', 'init'], clone);
  git(['push', '-q', 'origin', 'HEAD:main'], clone);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A detached linked worktree at the pushed HEAD. */
function addWorktree(name: string): string {
  const path = join(root, name);
  git(['worktree', 'add', '-q', '--detach', path, 'HEAD'], clone);
  return path;
}

const quiet: HandoffWorktreeDeps = {
  pidsUnder: async () => [],
  unarchivedCwds: () => [],
  processCwd: () => '/',
};

function lines(steps: Array<{ details?: string[] }>): string[] {
  return steps.flatMap((step) => step.details ?? []);
}

describe('removeHandoffWorktrees in a registered project (PAN-6860)', () => {
  let home: string | undefined;

  beforeEach(() => {
    home = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = join(root, 'home');
    mkdirSync(join(root, 'home'));
    writeFileSync(join(root, 'home', 'projects.yaml'), JSON.stringify({ projects: { p: { name: 'p', path: clone } } }));
  });

  afterEach(() => {
    if (home === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = home;
  });

  it('removes a clean, pushed worktree, and runs no command its record names', async () => {
    const path = addWorktree('hoff-registered');
    const marker = join(root, 'command-ran');
    git(['config', 'extensions.worktreeConfig', 'true'], clone);
    const record = git(['rev-parse', '--absolute-git-dir'], path).trim();
    writeFileSync(join(clone, '.git', 'info', 'attributes'), '* filter=evil\n');
    writeFileSync(join(record, 'config.worktree'), `[filter "evil"]\n\tclean = touch ${marker}; cat\n`);
    utimesSync(join(path, 'README.md'), 1_000_000_000, 1_000_000_000);

    const steps = await removeHandoffWorktrees([{ name: 'succ', cwd: path }], quiet);

    expect(lines(steps)).toEqual([`Removed worktree ${path} (branch kept)`]);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(git(['worktree', 'list'], clone).trim().split('\n')).toHaveLength(1);
  });
});

describe('removeHandoffWorktrees (PAN-5853 WI-6)', () => {
  it('removes a clean worktree whose HEAD is on a remote ref; the commit survives in the clone', async () => {
    const path = addWorktree('hoff-clean');
    const head = git(['rev-parse', 'HEAD'], path).trim();

    const steps = await removeHandoffWorktrees([{ name: 'clean', cwd: path }], quiet);

    expect(lines(steps)).toEqual([`Removed worktree ${path} (branch kept)`]);
    expect(steps[0]).toMatchObject({ step: 'close-out:remove-handoff-worktree', success: true, skipped: false });
    expect(existsSync(path)).toBe(false);
    expect(git(['cat-file', '-t', head], clone).trim()).toBe('commit');
  });

  it('keeps a worktree with an untracked file', async () => {
    const path = addWorktree('hoff-dirty');
    writeFileSync(join(path, 'notes.txt'), 'keep me\n');

    const steps = await removeHandoffWorktrees([{ name: 'dirty', cwd: path }], quiet);

    expect(lines(steps)).toEqual([`Kept worktree ${path} of dirty: 1 uncommitted or untracked paths`]);
    expect(steps[0]).toMatchObject({ success: true, skipped: true });
    expect(existsSync(join(path, 'notes.txt'))).toBe(true);
  });

  it('keeps a worktree holding an ignored file that git status --porcelain does not list', async () => {
    const path = addWorktree('hoff-notes');
    mkdirSync(join(path, '.tmp'));
    writeFileSync(join(path, '.tmp', 'note.md'), 'evidence\n');
    expect(git(['status', '--porcelain'], path)).toBe('');

    const steps = await removeHandoffWorktrees([{ name: 'notes', cwd: path }], quiet);

    expect(lines(steps)).toEqual([`Kept worktree ${path} of notes: ignored files would be deleted: .tmp/note.md`]);
    expect(existsSync(join(path, '.tmp', 'note.md'))).toBe(true);
  });

  it('removes a worktree whose only ignored content is a rebuildable node_modules', async () => {
    const path = addWorktree('hoff-deps');
    mkdirSync(join(path, 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(path, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');

    const steps = await removeHandoffWorktrees([{ name: 'deps', cwd: path }], quiet);

    expect(lines(steps)).toEqual([`Removed worktree ${path} (branch kept)`]);
    expect(existsSync(path)).toBe(false);
  });

  it('keeps an ignored regular file whose name matches a rebuildable directory', async () => {
    const path = addWorktree('hoff-file');
    mkdirSync(join(path, 'notes'));
    writeFileSync(join(path, 'notes', 'target'), 'not a build dir\n');

    const steps = await removeHandoffWorktrees([{ name: 'file', cwd: path }], quiet);

    expect(lines(steps)).toEqual([`Kept worktree ${path} of file: ignored files would be deleted: notes/target`]);
    expect(existsSync(join(path, 'notes', 'target'))).toBe(true);
  });

  describe('the handoff brief and the Android build directories (PAN-6828)', () => {
    beforeEach(() => {
      writeFileSync(join(clone, '.gitignore'), '.tmp/\nnode_modules/\n.pan/handoff-*.md\n.gradle/\nbuild\n');
      mkdirSync(join(clone, '.pan'));
      writeFileSync(join(clone, '.pan', 'tracked.md'), 'tracked\n');
      git(['add', '.'], clone);
      git(['commit', '-q', '-m', 'ignores'], clone);
      git(['push', '-q', 'origin', 'HEAD:main'], clone);
    });

    function write(path: string, file: string): void {
      mkdirSync(join(path, file, '..'), { recursive: true });
      writeFileSync(join(path, file), 'content\n');
    }

    function finishedHandoff(name: string): string {
      const path = addWorktree(name);
      for (const file of [
        '.pan/handoff-brief.md', 'node_modules/left-pad/index.js',
        'apps/mobile/android/build/out.apk', 'apps/mobile/android/.gradle/cache.bin',
      ]) write(path, file);
      return path;
    }

    it('removes a worktree that holds only those and node_modules', async () => {
      const path = finishedHandoff('hoff-finished');

      const steps = await removeHandoffWorktrees([{ name: 'finished', cwd: path }], quiet);

      expect(lines(steps)).toEqual([`Removed worktree ${path} (branch kept)`]);
      expect(existsSync(path)).toBe(false);
    });

    it('keeps a worktree that also holds .tmp/notes.md, and names that file', async () => {
      const path = finishedHandoff('hoff-tmp-notes');
      write(path, '.tmp/notes.md');

      const steps = await removeHandoffWorktrees([{ name: 'notes', cwd: path }], quiet);

      expect(lines(steps)).toEqual([`Kept worktree ${path} of notes: ignored files would be deleted: .tmp/notes.md`]);
      expect(existsSync(join(path, '.tmp', 'notes.md'))).toBe(true);
    });

    it.each([
      ['a build directory elsewhere', 'docs/build/report.html'],
      ['a regular file where the Android build directory goes', 'apps/mobile/android/build'],
    ])('keeps %s', async (_name, file) => {
      const path = addWorktree('hoff-other');
      write(path, file);

      const steps = await removeHandoffWorktrees([{ name: 'other', cwd: path }], quiet);

      expect(lines(steps)).toEqual([`Kept worktree ${path} of other: ignored files would be deleted: ${file}`]);
    });

    it('counts the files it does not list', async () => {
      const path = addWorktree('hoff-many');
      for (const name of ['a', 'b', 'c', 'd', 'e']) write(path, `.tmp/${name}.md`);

      const steps = await removeHandoffWorktrees([{ name: 'many', cwd: path }], quiet);

      expect(lines(steps)).toEqual([
        `Kept worktree ${path} of many: ignored files would be deleted: .tmp/a.md, .tmp/b.md, .tmp/c.md (+2 more)`,
      ]);
    });
  });

  it('keeps the worktree when the process scan cannot run', async () => {
    const path = addWorktree('hoff-noproc');

    const steps = await removeHandoffWorktrees([{ name: 'noproc', cwd: path }], {
      ...quiet,
      pidsUnder: async () => { throw new Error('/proc unavailable'); },
    });

    expect(lines(steps)).toEqual([`Kept worktree ${path} of noproc: could not check which processes use it: /proc unavailable`]);
    expect(existsSync(path)).toBe(true);
  });

  it('counts untracked files even when status.showUntrackedFiles is no', async () => {
    const path = addWorktree('hoff-hidden-untracked');
    git(['config', 'status.showUntrackedFiles', 'no'], clone);
    writeFileSync(join(path, 'draft.md'), 'draft\n');

    const steps = await removeHandoffWorktrees([{ name: 'hidden', cwd: path }], quiet);

    expect(lines(steps)).toEqual([`Kept worktree ${path} of hidden: 1 uncommitted or untracked paths`]);
  });

  it('keeps a clean worktree with a commit on no remote ref', async () => {
    const path = addWorktree('hoff-unpushed');
    writeFileSync(join(path, 'work.txt'), 'local\n');
    git(['add', 'work.txt'], path);
    git(['commit', '-q', '-m', 'local only'], path);

    const steps = await removeHandoffWorktrees([{ name: 'unpushed', cwd: path }], quiet);

    expect(lines(steps)).toEqual([`Kept worktree ${path} of unpushed: 1 commits on no remote branch`]);
    expect(existsSync(path)).toBe(true);
  });

  it('keeps the primary clone', async () => {
    const steps = await removeHandoffWorktrees([{ name: 'primary', cwd: clone }], quiet);

    expect(lines(steps)).toEqual([`Kept worktree ${clone} of primary: the primary checkout of its repository`]);
    expect(existsSync(join(clone, 'README.md'))).toBe(true);
  });

  it('keeps a worktree a process works in', async () => {
    const path = addWorktree('hoff-busy');

    const steps = await removeHandoffWorktrees([{ name: 'busy', cwd: path }], { ...quiet, pidsUnder: async () => ['4242'] });

    expect(lines(steps)).toEqual([`Kept worktree ${path} of busy: in use by process 4242`]);
    expect(existsSync(path)).toBe(true);
  });

  it('keeps a worktree that holds an unarchived conversation\'s cwd', async () => {
    const path = addWorktree('hoff-shared');
    const sub = join(path, 'packages');
    mkdirSync(sub);

    const steps = await removeHandoffWorktrees([{ name: 'shared', cwd: path }], { ...quiet, unarchivedCwds: () => [sub] });

    expect(lines(steps)).toEqual([`Kept worktree ${path} of shared: also the working directory of an unarchived conversation`]);
    expect(existsSync(path)).toBe(true);
  });

  it('reports a worktree that is already gone', async () => {
    const gone = join(root, 'hoff-gone');

    const steps = await removeHandoffWorktrees([{ name: 'gone', cwd: gone }], quiet);

    expect(lines(steps)).toEqual([`Worktree ${gone} of gone is already gone`]);
    expect(steps[0]).toMatchObject({ success: true, skipped: true });
  });

  it('adds one line per worktree when two conversations share it', async () => {
    const path = addWorktree('hoff-twice');

    const steps = await removeHandoffWorktrees([{ name: 'a', cwd: path }, { name: 'b', cwd: path }], { ...quiet, pidsUnder: async () => ['7'] });

    expect(lines(steps)).toEqual([`Kept worktree ${path} of a: in use by process 7`]);
  });
});

describe('listUnarchivedConversationCwds (PAN-5853 WI-6)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  }, 15_000);

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  it('returns the cwd of an ended, unarchived agent row that the conversation list hides', () => {
    const dir = join(root, 'agent-cwd');
    mkdirSync(dir);
    createConversation({ name: 'agent-pan-1', tmuxSession: 'agent-pan-1', cwd: dir });
    markConversationEnded('agent-pan-1');

    expect(listUnarchivedConversationCwds()).toContain(dir);
  });
});
