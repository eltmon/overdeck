/**
 * PAN-5990: what `git status` cannot see, checked before the closed-issue
 * reaper force-removes a merged workspace. Each case is real git in a temp
 * directory: a project repo with a bare origin, the issue's worktree on
 * `feature/pan-1`, and the project lookup mocked to a configurable project.
 *
 * 1. committed work the merged branch does not hold, and operations in progress;
 * 2. known-precious gitignored files (keep, don't archive);
 * 3. the exact `.overdeck/` runtime names;
 * 4. pan-sync output by exact path, and the polyrepo wrapper's `.gitignore`.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  members: [] as string[],
  project: null as null | { path: string; workspace: Record<string, unknown> },
  entries: new Map<string, string>(),
}));

vi.mock('../../project-repos.js', () => ({
  resolveWorkspaceRepoRoots: vi.fn((_issueId: string, ws: string) => (mocks.members.length === 0
    ? [{ repoKey: 'pan-1', dir: ws, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false }]
    : mocks.members.map((key) => ({ repoKey: key, dir: join(ws, key), sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true })))),
}));
// PAN-6772's trusted git dir is covered in tests/unit/lib/workspace-git-dir-observers.test.ts;
// these fixtures' checkouts run plain git, as the reaper did before it.
vi.mock('../../git/trusted-git-env.js', () => ({ registeredWorktreeGitEnv: async () => ({ ...process.env }) }));
vi.mock('../../projects.js', () => ({
  resolveProjectFromIssueSync: vi.fn(() => (mocks.project
    ? { projectKey: 'zzq', projectName: 'zzq', projectPath: mocks.project.path }
    : null)),
  getProjectSync: vi.fn(() => (mocks.project ? { name: 'zzq', path: mocks.project.path, workspace: mocks.project.workspace } : null)),
}));

vi.mock('../../activity-logger.js', () => ({
  emitActivityEntryOncePortable: async ({ id, message }: { id: string; message: string }) => { if (!mocks.entries.has(id)) mocks.entries.set(id, message); },
}));

import { removeFolderKeep, writeFolderKeep } from '../keep-folder.js';
import { recordWorkspaceSetupFiles } from '../overdeck-written-paths.js';
import { reportKeptWorkspace, workLostByRemoval } from '../removal-guard.js';
import { checkWorkspaceUncommittedWork } from '../uncommitted-work.js';
import { refreshRecordedFiles } from '../written-files-record.js';
import { ensurePolyrepoWorkspaceGitignore } from '../../workspace-manager/polyrepo-gitignore.js';

const ISSUE = 'PAN-1';
const BRANCH = 'feature/pan-1';

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, ...env },
  }).trim();
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function commitFile(cwd: string, file: string, content: string, message: string): void {
  write(join(cwd, file), content);
  git(cwd, ['add', '-f', file]);
  git(cwd, ['commit', '-q', '-m', message]);
}

function sha256(path: string): string {
  return `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
}

async function verdict(ws: string): Promise<{ clean: boolean; reason?: string }> {
  const result = await checkWorkspaceUncommittedWork(ws, ISSUE);
  return result.clean ? { clean: true } : { clean: false, reason: result.reason };
}

describe('checkWorkspaceUncommittedWork beyond git status (PAN-5990)', () => {
  let root: string;
  let projectPath: string;
  let ws: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-5990-reap-'));
    mocks.members = [];
    mocks.project = null;
    const origin = join(root, 'origin.git');
    git(root, ['init', '-q', '--bare', '-b', 'main', origin]);
    projectPath = join(root, 'project');
    mkdirSync(projectPath);
    git(projectPath, ['init', '-q', '-b', 'main']);
    write(join(projectPath, '.gitignore'), '.swarm/\n.env\n.env.*\n*.sql\n*.db\n*.dump\n*.sqlite\n.tmp/\nnode_modules/\ndist/\nbackups/\n');
    commitFile(projectPath, 'README.md', 'base\n', 'base');
    git(projectPath, ['add', '.gitignore']);
    git(projectPath, ['commit', '-q', '-m', 'ignore']);
    git(projectPath, ['remote', 'add', 'origin', origin]);
    git(projectPath, ['push', '-q', 'origin', 'main']);

    // The issue's worktree; its own commit is on the branch the merge proved.
    ws = join(root, 'ws');
    git(projectPath, ['worktree', 'add', '-q', '-b', BRANCH, ws]);
    commitFile(ws, 'feature.ts', 'work\n', 'feature work');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('is clean when every commit is on the target or the verified branch', async () => {
    expect(await verdict(ws)).toEqual({ clean: true });
  });

  it('keeps a clean folder that is kept on purpose, until the mark is gone (PAN-7991)', async () => {
    writeFolderKeep(ws, new Date());
    expect(await workLostByRemoval(ws, 'pan-1', 'merged')).toBe('you keep it on purpose (pan workspace unkeep PAN-1 ends that)');
    // The mark itself is Overdeck's own file, not work.
    expect(await verdict(ws)).toEqual({ clean: true });
    removeFolderKeep(ws);
    expect(await workLostByRemoval(ws, 'pan-1', 'merged')).toBeNull();

    write(join(ws, '.overdeck', 'keep-folder.json'), 'half a fi');
    expect(await workLostByRemoval(ws, 'pan-1', 'merged')).toContain('on purpose');
  });

  it('reports a kept folder once per reason (PAN-7991)', async () => {
    mocks.entries.clear();
    for (const reason of ['a change', 'a change', 'a terminal uses it']) await reportKeptWorkspace('pan-1', ws, reason);
    expect([...mocks.entries.values()].map((message) => message.split('): ')[1])).toEqual(['a change', 'a terminal uses it']);
  });

  describe('1. committed work the merged branch does not hold', () => {
    it('keeps a detached HEAD with a commit on neither branch', async () => {
      git(ws, ['switch', '-q', '--detach']);
      commitFile(ws, 'lost.ts', 'detached work\n', 'detached work');

      const result = await verdict(ws);

      expect(result.clean).toBe(false);
      expect(result.reason).toContain('detached HEAD');
      expect(result.reason).toContain('on neither main nor feature/pan-1');
    });

    it('keeps a commit on another branch checked out in the worktree', async () => {
      git(ws, ['switch', '-q', '-c', 'side']);
      commitFile(ws, 'side.ts', 'side work\n', 'side work');

      expect((await verdict(ws)).reason).toContain('branch side');
    });

    it('accepts a detached HEAD that sits on the verified branch', async () => {
      git(ws, ['switch', '-q', '--detach']);
      expect(await verdict(ws)).toEqual({ clean: true });
    });

    it('keeps a rebase paused without conflicts (git status is clean)', async () => {
      commitFile(ws, 'second.ts', 'second\n', 'second');
      git(ws, ['rebase', '-q', '-i', 'HEAD~1'], { GIT_SEQUENCE_EDITOR: 'sed -i -e 1s/^pick/edit/' });
      expect(git(ws, ['status', '--porcelain'])).toBe('');

      expect((await verdict(ws)).reason).toContain('a rebase is in progress');
    });

    it('keeps a .swarm worker worktree with a commit not on the feature branch', async () => {
      const worker = join(ws, '.swarm', 'worker-1');
      git(projectPath, ['worktree', 'add', '-q', '-b', `${BRANCH}-worker-1`, worker, BRANCH]);
      commitFile(worker, 'worker.ts', 'worker work\n', 'worker work');

      const result = await verdict(ws);

      expect(result.reason).toContain(`branch ${BRANCH}-worker-1 in ${worker}`);
    });

    it('keeps a separate clone inside the workspace whose own main holds an unpushed commit', async () => {
      const clone = join(ws, 'refclone');
      git(root, ['clone', '-q', join(root, 'origin.git'), clone]);
      commitFile(clone, 'unpushed.ts', 'unpushed\n', 'unpushed work');

      expect((await verdict(ws)).reason).toContain(`cannot tell which branch holds the commits in ${clone}`);
    });

    describe('a checkout inside a gitignored folder (PAN-6006)', () => {
      beforeEach(() => {
        writeFileSync(join(projectPath, '.git', 'info', 'exclude'), 'vendor/\n');
      });

      it('keeps a separate clone whose own main holds an unpushed commit', async () => {
        const clone = join(ws, 'vendor', 'x');
        git(root, ['clone', '-q', join(root, 'origin.git'), clone]);
        commitFile(clone, 'unpushed.ts', 'unpushed\n', 'unpushed work');
        expect(git(ws, ['status', '--porcelain', '--untracked-files=all'])).toBe('');

        expect((await verdict(ws)).reason).toContain(`cannot tell which branch holds the commits in ${clone}`);
      });

      it('keeps a clone the git-dir resolver refuses, before any git runs in it (PAN-6772)', async () => {
        const clone = join(ws, 'vendor', 'x');
        git(root, ['clone', '-q', join(root, 'origin.git'), clone]);
        const resolved: string[] = [];

        const result = await checkWorkspaceUncommittedWork(ws, ISSUE, async (_issueId, dir) => {
          resolved.push(dir);
          if (dir === clone) throw new Error('it is no worktree of a registered checkout');
          return { ...process.env };
        });

        expect(resolved).toEqual([ws, clone]);
        expect(result).toEqual({ clean: false, reason: `cannot check ${clone} safely: it is no worktree of a registered checkout` });
      });

      it('keeps a clone that is itself the ignored folder', async () => {
        const clone = join(ws, 'vendor');
        git(root, ['clone', '-q', join(root, 'origin.git'), clone]);
        commitFile(clone, 'unpushed.ts', 'unpushed\n', 'unpushed work');

        expect((await verdict(ws)).reason).toContain(`cannot tell which branch holds the commits in ${clone}`);
      });

      it('judges a worktree of the same repository by its commits', async () => {
        const worktree = join(ws, 'vendor', 'deep', 'wt');
        git(projectPath, ['worktree', 'add', '-q', '--detach', worktree, BRANCH]);
        expect(await verdict(ws)).toEqual({ clean: true });

        commitFile(worktree, 'lost.ts', 'lost\n', 'detached work');
        expect((await verdict(ws)).reason).toContain(`detached HEAD in ${worktree}`);
      });

      it('finds a worktree under a gitignored .claude/worktrees/', async () => {
        writeFileSync(join(projectPath, '.git', 'info', 'exclude'), '.claude/worktrees/\n');
        const worktree = join(ws, '.claude', 'worktrees', 'scratch');
        git(projectPath, ['worktree', 'add', '-q', '--detach', worktree, BRANCH]);
        expect(await verdict(ws)).toEqual({ clean: true });

        commitFile(worktree, 'lost.ts', 'lost\n', 'detached work');
        expect((await verdict(ws)).reason).toContain(`detached HEAD in ${worktree}`);
      });

      it('does not look inside node_modules or build output', async () => {
        git(root, ['clone', '-q', join(root, 'origin.git'), join(ws, 'node_modules', 'dep')]);
        git(root, ['clone', '-q', join(root, 'origin.git'), join(ws, 'vendor', 'dist', 'dep')]);
        expect(await verdict(ws)).toEqual({ clean: true });
      });

      it('keeps the workspace when an ignored folder is nested too deeply to search', async () => {
        mkdirSync(join(ws, 'vendor', ...Array.from({ length: 18 }, (_, depth) => `d${depth}`)), { recursive: true });
        write(join(ws, 'vendor', 'file.txt'), 'x\n');
        expect((await verdict(ws)).reason).toContain('nested too deeply to look for git checkouts');
      });
    });

    describe('a member cloned into the workspace (its refs die with the folder)', () => {
      let member: string;

      beforeEach(() => {
        mocks.members = ['api'];
        const wrapper = join(root, 'cloned-wrapper');
        mkdirSync(wrapper);
        member = join(wrapper, 'api');
        git(root, ['clone', '-q', join(root, 'origin.git'), member]);
        git(member, ['switch', '-q', '-c', BRANCH]);
        commitFile(member, 'api.ts', 'api\n', 'api work');
        git(member, ['push', '-q', 'origin', BRANCH]);
        ws = wrapper;
      });

      it('accepts it when every commit is on origin', async () => {
        expect(await verdict(ws)).toEqual({ clean: true });
      });

      it('keeps an unpushed commit on the local feature branch', async () => {
        commitFile(member, 'more.ts', 'more\n', 'unpushed feature work');
        expect((await verdict(ws)).reason).toContain(`branch ${BRANCH} in ${member}`);
      });

      it('keeps an unpushed commit on another local branch that is not checked out', async () => {
        git(member, ['switch', '-q', '-c', 'side']);
        commitFile(member, 'side.ts', 'side\n', 'side work');
        git(member, ['switch', '-q', BRANCH]);
        expect((await verdict(ws)).reason).toContain('1 commit(s) on neither main nor feature/pan-1');
      });

      it('keeps a stash entry', async () => {
        // What a stash records: a commit on HEAD under refs/stash, the tree clean.
        const tree = git(member, ['rev-parse', 'HEAD^{tree}']);
        const entry = git(member, ['commit-tree', tree, '-p', 'HEAD', '-m', 'WIP on feature/pan-1']);
        git(member, ['update-ref', '--create-reflog', 'refs/stash', entry]);
        // A newer entry on top that origin holds: the first now lives only in the reflog.
        git(member, ['update-ref', '--create-reflog', 'refs/stash', git(member, ['rev-parse', 'HEAD'])]);
        expect(git(member, ['status', '--porcelain'])).toBe('');
        expect((await verdict(ws)).reason).toContain('on neither main nor feature/pan-1');
      });
    });

    describe('the polyrepo wrapper', () => {
      let wrapper: string;

      beforeEach(() => {
        mocks.members = ['fe'];
        wrapper = join(root, 'wrapper');
        mkdirSync(wrapper);
        git(wrapper, ['init', '-q', '-b', 'master']);
        commitFile(wrapper, '.gitignore', 'fe/\n', 'chore(plan): complete planning');
        // The member checkout, at the verified branch's tip (the branch itself is checked out in ws).
        git(projectPath, ['worktree', 'add', '-q', '--detach', join(wrapper, 'fe'), BRANCH]);
      });

      it('accepts commits of its .gitignore and pipeline records', async () => {
        commitFile(wrapper, '.pan/continues/PAN-1.xbrief.json', '{}\n', 'record status');
        expect(await verdict(wrapper)).toEqual({ clean: true });
      });

      it('checks a member the wrapper ignores once, not again as an ignored nested checkout (PAN-6006)', async () => {
        const result = await checkWorkspaceUncommittedWork(wrapper, ISSUE);
        expect(result).toEqual({ clean: true, checked: [wrapper, join(wrapper, 'fe')] });
      });

      it('keeps a commit of anything else, such as a PRD draft', async () => {
        commitFile(wrapper, '.pan/drafts/pan-1.md', '# PRD\n', 'draft');
        expect((await verdict(wrapper)).reason).toContain(`the workspace repo ${wrapper} holds 1 local commit(s)`);
      });

      it('keeps such a commit on a branch that is not checked out', async () => {
        git(wrapper, ['switch', '-q', '-c', 'notes']);
        commitFile(wrapper, 'notes.md', 'notes\n', 'notes');
        git(wrapper, ['switch', '-q', 'master']);
        expect((await verdict(wrapper)).reason).toContain('holds 1 local commit(s)');
      });

      it('keeps a stash entry that touches another path (PAN-6006: a stash entry is a merge commit)', async () => {
        // What `git stash` records: a merge of HEAD and an index commit whose tree is HEAD's.
        write(join(wrapper, 'notes.md'), 'notes\n');
        git(wrapper, ['add', '-f', 'notes.md']);
        const stashedTree = git(wrapper, ['write-tree']);
        git(wrapper, ['rm', '-q', '-f', '--cached', 'notes.md']);
        rmSync(join(wrapper, 'notes.md'));
        const index = git(wrapper, ['commit-tree', git(wrapper, ['rev-parse', 'HEAD^{tree}']), '-p', 'HEAD', '-m', 'index on master']);
        const entry = git(wrapper, ['commit-tree', stashedTree, '-p', 'HEAD', '-p', index, '-m', 'WIP on master']);
        git(wrapper, ['update-ref', '--create-reflog', 'refs/stash', entry]);
        expect(git(wrapper, ['status', '--porcelain'])).toBe('');

        const result = await verdict(wrapper);

        expect(result.reason).toContain('holds 1 local commit(s)');
        expect(result.reason).toContain(entry.slice(0, 12));
      });

      it('keeps a root commit of another path when log.showRoot is off (PAN-6006)', async () => {
        git(wrapper, ['switch', '-q', '--orphan', 'scratch']);
        git(wrapper, ['rm', '-q', '-r', '-f', '--cached', '--ignore-unmatch', '.']);
        commitFile(wrapper, 'notes.md', 'notes\n', 'notes');
        git(wrapper, ['switch', '-q', 'master']);
        git(wrapper, ['config', 'log.showRoot', 'false']);
        expect(git(wrapper, ['status', '--porcelain'])).toBe('');

        expect((await verdict(wrapper)).reason).toContain('holds 1 local commit(s)');
      });
    });
  });

  describe('2. known-precious gitignored files', () => {
    it.each([
      ['.env'],
      ['config/.env.local'],
      ['data/local.sqlite'],
      ['seed/prod.sql'],
      ['app.db'],
      ['.tmp/mockup.html'],
      ['backups/deep/prod.dump'],
    ])('keeps %s', async (file) => {
      write(join(ws, file), 'precious\n');

      const result = await verdict(ws);

      expect(result.clean).toBe(false);
      expect(result.reason).toContain('gitignored files the reap would delete');
      expect(result.reason).toContain(file.startsWith('.tmp/') ? '.tmp/' : file);
    });

    it.each([
      ['.env.example'],
      ['node_modules/pkg/fixture.sql'],
      ['packages/x/node_modules/pkg/data.db'],
      ['dist/cache.db'],
    ])('does not keep %s', async (file) => {
      write(join(ws, file), 'regenerable\n');
      expect(await verdict(ws)).toEqual({ clean: true });
    });

    it('does not keep an empty .tmp/ folder', async () => {
      mkdirSync(join(ws, '.tmp', 'empty'), { recursive: true });
      expect(await verdict(ws)).toEqual({ clean: true });
    });

    it('keeps a precious file inside a gitignored .devcontainer/, not the rendered files (PAN-6006)', async () => {
      writeFileSync(join(projectPath, '.git', 'info', 'exclude'), '.devcontainer/\n');
      write(join(ws, '.devcontainer', 'docker-compose.devcontainer.yml'), 'services: {}\n');
      write(join(ws, '.devcontainer', 'Dockerfile'), 'FROM node:22\n');
      write(join(ws, '.devcontainer', 'dev'), '#!/bin/sh\n');
      expect(await verdict(ws)).toEqual({ clean: true });

      write(join(ws, '.devcontainer', 'prod.dump'), 'precious\n');

      const result = await verdict(ws);

      expect(result.reason).toContain('gitignored files the reap would delete');
      expect(result.reason).toContain('.devcontainer/prod.dump');
    });

    it('does not keep the .env Overdeck rendered from workspace.env.template', async () => {
      mocks.project = { path: projectPath, workspace: { env: { template: 'PORT=1\n' } } };
      write(join(ws, '.env'), 'PORT=1\n');
      expect(await verdict(ws)).toEqual({ clean: true });
    });

    it('keeps a rendered .env that was edited after setup recorded it (PAN-6006)', async () => {
      const workspace = { env: { template: 'PORT=1\n' } };
      mocks.project = { path: projectPath, workspace };
      write(join(ws, '.env'), 'PORT=1\n');
      await recordWorkspaceSetupFiles(ws, projectPath, workspace);
      expect(await verdict(ws)).toEqual({ clean: true });

      writeFileSync(join(ws, '.env'), 'PORT=1\nAPI_KEY=mine\n');

      const result = await verdict(ws);

      expect(result.reason).toContain('gitignored files the reap would delete');
      expect(result.reason).toContain('.env');
    });

    it('accepts an .env the dashboard rewrote once its hash is refreshed (PAN-6006)', async () => {
      const workspace = { env: { template: 'PORT=1\n' } };
      mocks.project = { path: projectPath, workspace };
      write(join(ws, '.env'), 'PORT=1\n');
      await recordWorkspaceSetupFiles(ws, projectPath, workspace);
      writeFileSync(join(ws, '.env'), 'PORT=2\n');
      await refreshRecordedFiles(ws, ['.env']);

      expect(await verdict(ws)).toEqual({ clean: true });
    });

    it('starts no record when a rewrite is refreshed in a workspace without one (PAN-6006)', async () => {
      await refreshRecordedFiles(ws, ['.env']);
      expect(existsSync(join(ws, '.overdeck', 'written-files.json'))).toBe(false);
    });

    it('exempts nothing for a record entry the project config does not name (PAN-6006)', async () => {
      const workspace = { env: { template: 'PORT=1\n' } };
      mocks.project = { path: projectPath, workspace };
      write(join(ws, '.env'), 'PORT=1\n');
      write(join(ws, 'notes.md'), 'my notes\n');
      write(join(ws, 'backups', 'prod.dump'), 'precious\n');
      write(join(ws, '.overdeck', 'written-files.json'), JSON.stringify({
        version: 1,
        files: {
          '.env': sha256(join(ws, '.env')),
          'notes.md': sha256(join(ws, 'notes.md')),
          'backups/prod.dump': sha256(join(ws, 'backups', 'prod.dump')),
        },
      }));

      expect((await verdict(ws)).reason).toContain('uncommitted changes');
      rmSync(join(ws, 'notes.md'));
      expect((await verdict(ws)).reason).toContain('backups/prod.dump');
      rmSync(join(ws, 'backups'), { recursive: true });
      expect(await verdict(ws)).toEqual({ clean: true });
    });

    it('keeps the workspace when the written-files record cannot be read (PAN-6006)', async () => {
      write(join(ws, '.overdeck', 'written-files.json'), '{ not json');
      expect((await verdict(ws)).reason).toContain('cannot list the files Overdeck wrote');
    });
  });

  describe('3. the .overdeck/ runtime names', () => {
    it('does not keep the runtime files Overdeck writes', async () => {
      write(join(ws, '.overdeck', 'pipeline.jsonl'), '{}\n');
      write(join(ws, '.overdeck', 'continue.json'), '{}\n');
      write(join(ws, '.overdeck', 'verification', '2026-12-03T12-00-00-000Z-abcd1234.json'), '{}\n');
      write(join(ws, '.overdeck', 'feedback', '001-review-pass.md'), 'ok\n');
      write(join(ws, '.overdeck', 'context', 'workspace.md'), '# workspace layer\n');
      expect(await verdict(ws)).toEqual({ clean: true });
    });

    it.each([
      ['.overdeck/context/codebase/new.md'],
      ['.overdeck/notes.md'],
      ['.overdeck/feedback/scratch.txt'],
    ])('keeps any other untracked file: %s', async (file) => {
      write(join(ws, file), 'work\n');
      expect((await verdict(ws)).reason).toContain(file);
    });
  });

  describe('4. pan-sync output', () => {
    function syncSkill(name: string): string {
      const path = join(ws, '.claude', 'skills', name, 'SKILL.md');
      write(path, `# ${name}\n`);
      const manifestPath = join(ws, '.claude', '.overdeck-manifest.json');
      let installed: Record<string, unknown> = {};
      try {
        installed = (JSON.parse(readFileSync(manifestPath, 'utf-8')) as { installed: Record<string, unknown> }).installed;
      } catch { /* first entry */ }
      installed[`skills/${name}/SKILL.md`] = { hash: sha256(path), source: 'overdeck', installed_at: '2026-12-03T00:00:00Z' };
      write(manifestPath, JSON.stringify({ version: 1, managed_by: 'overdeck', installed }));
      return path;
    }

    it('does not keep synced skills, the manifest and the sync\'s .claude files', async () => {
      syncSkill('pan-done');
      syncSkill('pan-start');
      write(join(ws, '.claude', 'settings.json'), '{}\n');
      write(join(ws, '.claude', '.caveman-variant'), 'x\n');
      expect(await verdict(ws)).toEqual({ clean: true });
    });

    it('keeps a synced skill that was edited after the sync', async () => {
      const path = syncSkill('pan-done');
      writeFileSync(path, '# edited by the operator\n');
      expect((await verdict(ws)).reason).toContain('.claude/skills/pan-done/SKILL.md');
    });

    it('keeps an operator skill the sync did not write', async () => {
      syncSkill('pan-done');
      write(join(ws, '.claude', 'skills', 'mine', 'SKILL.md'), '# mine\n');
      const result = await verdict(ws);
      expect(result.reason).toContain('uncommitted changes');
      expect(result.reason).toContain('.claude/skills/mine/SKILL.md');
    });

    it('keeps an operator skill even when .claude/ is gitignored', async () => {
      // The wrapper's generated .gitignore ignores the whole folder (PAN-5199).
      writeFileSync(join(projectPath, '.git', 'info', 'exclude'), '.claude/\n');
      syncSkill('pan-done');
      expect(await verdict(ws)).toEqual({ clean: true });

      write(join(ws, '.claude', 'skills', 'mine', 'SKILL.md'), '# mine\n');
      expect((await verdict(ws)).reason).toContain('files pan sync did not write');
    });

    it('does not keep files the project agent template wrote; keeps others beside them', async () => {
      const templateDir = join(projectPath, 'infra', '.agent-template');
      write(join(templateDir, '.mcp.json.template'), '{"mcpServers":{}}\n');
      write(join(templateDir, '.claude', 'commands', 'work-issue.md'), '# work\n');
      write(join(templateDir, '.claude', 'commands', 'pan', 'up.md'), '# up\n');
      mocks.project = {
        path: projectPath,
        workspace: { agent: { template_dir: 'infra/.agent-template', copy_dirs: ['.claude/commands'] } },
      };
      write(join(ws, '.mcp.json'), '{"mcpServers":{}}\n');
      write(join(ws, '.claude', 'commands', 'work-issue.md'), '# work for {{FEATURE_FOLDER}}\n');
      write(join(ws, '.claude', 'commands', 'pan', 'up.md'), '# up\n');
      expect(await verdict(ws)).toEqual({ clean: true });

      write(join(ws, '.claude', 'commands', 'mine.md'), '# mine\n');
      expect((await verdict(ws)).reason).toContain('.claude/commands/mine.md');
    });

    it('keeps a project agent template file that was edited after setup recorded it (PAN-6006)', async () => {
      const templateDir = join(projectPath, 'infra', '.agent-template');
      write(join(templateDir, '.mcp.json.template'), '{"mcpServers":{}}\n');
      write(join(templateDir, '.claude', 'commands', 'work-issue.md'), '# work\n');
      const workspace = { agent: { template_dir: 'infra/.agent-template', copy_dirs: ['.claude/commands'] } };
      mocks.project = { path: projectPath, workspace };
      write(join(ws, '.mcp.json'), '{"mcpServers":{}}\n');
      write(join(ws, '.claude', 'commands', 'work-issue.md'), '# work for feature-pan-1\n');
      await recordWorkspaceSetupFiles(ws, projectPath, workspace);
      expect(await verdict(ws)).toEqual({ clean: true });

      writeFileSync(join(ws, '.claude', 'commands', 'work-issue.md'), '# work, with my own notes\n');
      expect((await verdict(ws)).reason).toContain('.claude/commands/work-issue.md');

      writeFileSync(join(ws, '.claude', 'commands', 'work-issue.md'), '# work for feature-pan-1\n');
      writeFileSync(join(ws, '.mcp.json'), '{"mcpServers":{"mine":{}}}\n');
      expect((await verdict(ws)).reason).toContain('.mcp.json');
    });

    it('records nothing for a project whose workspace config writes no files (PAN-6006)', async () => {
      await recordWorkspaceSetupFiles(ws, projectPath, {});
      expect(existsSync(join(ws, '.overdeck', 'written-files.json'))).toBe(false);
    });

    it('does not keep the pan sync mirror of the checkout\'s own skills/; keeps a diverged copy', async () => {
      commitFile(ws, 'skills/house/SKILL.md', '# house\n', 'house skill');
      write(join(ws, '.claude', 'skills', 'house', 'SKILL.md'), '# house\n');
      expect(await verdict(ws)).toEqual({ clean: true });

      write(join(ws, '.claude', 'skills', 'house', 'SKILL.md'), '# house, edited here\n');
      expect((await verdict(ws)).reason).toContain('.claude/skills/house/SKILL.md');
    });

    it('does not keep a .hume-config as Overdeck writes it; keeps an edited one', async () => {
      write(join(ws, '.hume-config'), 'HUME_CONFIG_ID=abc-123\nVITE_HUME_CONFIG_ID=abc-123\n');
      expect(await verdict(ws)).toEqual({ clean: true });

      write(join(ws, '.hume-config'), 'HUME_CONFIG_ID=abc-123\nVITE_HUME_CONFIG_ID=abc-123\nHUME_SECRET=mine\n');
      expect((await verdict(ws)).reason).toContain('.hume-config');
    });

    it('the generated polyrepo wrapper .gitignore ignores every pan-sync path', () => {
      const wrapper = join(root, 'wrapper-ignore');
      mkdirSync(wrapper);
      git(wrapper, ['init', '-q', '-b', 'master']);
      ensurePolyrepoWorkspaceGitignore(wrapper, [{ name: 'fe' }]);

      const paths = ['.claude/skills/pan-done/SKILL.md', '.claude/commands/pan/up.md', '.claude/agents/pan-work-agent.md', '.mcp.json', '.hume-config'];
      const ignored = git(wrapper, ['check-ignore', '--no-index', ...paths]).split('\n');

      expect(ignored).toEqual(paths);
    });
  });
});
