/**
 * PAN-5356: the shared bookkeeping-path set, and the git check the merge-train
 * reconciler uses to keep a batch whose base moved by bookkeeping commits only.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import {
  BOOKKEEPING_PATH_GLOBS,
  isBookkeepingOnlyMove,
  isBookkeepingPath,
  parseGitPathList,
  changedGitlinks,
  parseGitlinks,
  parseRawDiffZ,
  pathsNeedingReview,
} from '../../../../src/lib/cloister/bookkeeping-paths.js';
import { buildUatGenerationGitDeps } from '../../../../src/lib/cloister/uat-generation-deps.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');

describe('BOOKKEEPING_PATH_GLOBS', () => {
  it('is exactly the CI push paths-ignore list', () => {
    const workflow = parse(readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')) as {
      on: { push: { 'paths-ignore': string[] } };
    };
    expect(workflow.on.push['paths-ignore']).toEqual([...BOOKKEEPING_PATH_GLOBS]);
  });

  it('holds only <dir>/** globs, the one shape the prefix matcher supports', () => {
    for (const glob of BOOKKEEPING_PATH_GLOBS) expect(glob).toMatch(/^[^*]+\/\*\*$/);
  });
});

describe('ci.yml concurrency (PAN-6630)', () => {
  it('gives main its own per-commit group, and keeps a shared cancel-in-progress group for PRs and uat/** batches', () => {
    const workflow = parse(readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')) as {
      concurrency: { group: string; 'cancel-in-progress': string };
    };
    // A shared ref/PR group alone is not enough: GitHub's concurrency queue also
    // replaces a *pending* run in the same group, so a third push landing before
    // the first run finishes would still cancel the middle one even with
    // cancel-in-progress disabled for a shared main group. The github.sha arm
    // gives every main run its own group, so it never shares a slot with
    // another main run.
    expect(workflow.concurrency.group).toBe(
      "ci-${{ github.event.pull_request.number || (github.ref == 'refs/heads/main' && github.sha) || github.ref }}",
    );
    expect(workflow.concurrency['cancel-in-progress']).toBe("${{ github.ref != 'refs/heads/main' }}");
  });
});

describe('isBookkeepingPath', () => {
  it.each([
    ['.pan/backlog/sequence.md', true],
    ['.pan/specs/2026-11-15-PAN-1.xbrief.json', true],
    ['.overdeck/memory/fact.md', true],
    ['.overdeck/context/project.md', false],
    ['.panic/x', false],
    ['src/lib/cloister/uat-reconciler.ts', false],
    ['docs/.pan/x.md', false],
  ])('%s → %s', (path, expected) => {
    expect(isBookkeepingPath(path)).toBe(expected);
  });
});

describe('isBookkeepingOnlyMove', () => {
  const gitLogOutput = '\n.pan/backlog/sequence.md\n\n.pan/backlog/sequence.md\n\n.overdeck/memory/a.md\n';

  it('parses git --name-only output and accepts bookkeeping-only commits', () => {
    const touched = parseGitPathList(gitLogOutput);
    expect(touched).toEqual(['.pan/backlog/sequence.md', '.pan/backlog/sequence.md', '.overdeck/memory/a.md']);
    expect(isBookkeepingOnlyMove(touched, ['src/a.ts'])).toBe(true);
  });

  it('rejects any non-bookkeeping path', () => {
    expect(isBookkeepingOnlyMove(['.pan/x.md', 'src/a.ts'])).toBe(false);
  });

  it('rejects a bookkeeping path the batch also changes', () => {
    expect(isBookkeepingOnlyMove(['.pan/backlog/sequence.md'], ['.pan/backlog/sequence.md'])).toBe(false);
  });
});

describe('the merge door rule (PAN-5814)', () => {
  it('needs a review for code, submodule pointers, .pan/skills and .overdeck/memory, and not for other plan state', () => {
    const raw = [
      ':000000 100644 0000000000000000000000000000000000000000 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa A', '.pan/continues/PAN-1.json',
      ':100644 100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb M', '.pan/skills/x/SKILL.md',
      ':000000 100644 0000000000000000000000000000000000000000 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa A', '.overdeck/memory/fact.md',
      ':160000 160000 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb M', '.pan/vendor',
      ':100644 100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb M', ' .pan/x.ts',
      '',
    ].join('\0');
    expect(pathsNeedingReview(parseRawDiffZ(raw))).toEqual(['.pan/skills/x/SKILL.md', '.overdeck/memory/fact.md', '.pan/vendor', ' .pan/x.ts']);
    for (const path of ['.pan/context/project.md', '.pan/skill-overrides/PAN-1.json']) {
      expect(pathsNeedingReview([{ path, gitlink: false }])).toEqual([path]);
    }
    expect(pathsNeedingReview([{ path: '.pan/drafts/pan-1.md', gitlink: false }])).toEqual([]);
    for (const path of ['.pan/Skills/x.md', '.pan/CONTEXT/project.md', '.OVERDECK/memory/x.md', '.pan/skills', '.pan/context', '.pan/skill-overrides', '.overdeck/memory']) {
      expect(pathsNeedingReview([{ path, gitlink: false }])).toEqual([path]);
    }
  });

  it('needs a review for any symbolic link, whatever its path', () => {
    const raw = [':000000 120000 ' + '0'.repeat(40) + ' ' + 'a'.repeat(40) + ' A', '.pan/continues/link', ''].join('\0');
    expect(parseRawDiffZ(raw)).toEqual([{ path: '.pan/continues/link', gitlink: false, symlink: true }]);
    expect(pathsNeedingReview(parseRawDiffZ(raw))).toEqual(['.pan/continues/link']);
  });

  it('reads submodule pointers from ls-tree and ls-files output alike, and names every change', () => {
    const tree = parseGitlinks(['100644 blob cccccccccccccccccccccccccccccccccccccccc\tf.ts', '160000 commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tsub', '160000 commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tgone', ''].join('\0'));
    const index = parseGitlinks(['100644 cccccccccccccccccccccccccccccccccccccccc 0\tf.ts', '160000 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 0\tsub', '160000 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 0\tnew', ''].join('\0'));
    expect(tree).toEqual(new Map([['sub', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'], ['gone', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']]));
    expect(changedGitlinks(tree, index)).toEqual(['gone', 'new', 'sub']);
    expect(changedGitlinks(tree, tree)).toEqual([]);
  });
});

describe('GenerationGitDeps.isBookkeepingOnlyBaseMove (real git)', () => {
  let repo = '';
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const commit = (files: Record<string, string>, message: string) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const check = (fromSha: string, toSha: string, batchBranch?: string) =>
    buildUatGenerationGitDeps(repo).isBookkeepingOnlyBaseMove!({ fromSha, toSha, ...(batchBranch ? { batchBranch } : {}) });

  let base = '';
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'pan-5356-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    git('config', 'commit.gpgsign', 'false');
    base = commit({ 'src/a.ts': 'a', '.pan/backlog/sequence.md': 't0' }, 'base');
    git('switch', '-q', '-c', 'uat/pan-test-1115');
    commit({ 'src/b.ts': 'b' }, 'batch member');
    git('switch', '-q', 'main');
  });
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('accepts a range of .pan/** commits', async () => {
    commit({ '.pan/backlog/sequence.md': 't1' }, 'chore: sequence');
    const head = commit({ '.overdeck/memory/x.md': 'fact' }, 'chore: memory');
    await expect(check(base, head, 'uat/pan-test-1115')).resolves.toBe(true);
  });

  it('rejects a code change even when a later commit reverts it', async () => {
    const before = git('rev-parse', 'HEAD');
    commit({ 'src/a.ts': 'changed' }, 'change');
    const head = commit({ 'src/a.ts': 'a' }, 'revert');
    await expect(check(before, head)).resolves.toBe(false);
  });

  it('rejects a move of a code file into .pan/', async () => {
    const before = git('rev-parse', 'HEAD');
    mkdirSync(join(repo, '.pan', 'moved'), { recursive: true });
    renameSync(join(repo, 'src', 'a.ts'), join(repo, '.pan', 'moved', 'a.ts'));
    const head = commit({}, 'move');
    await expect(check(before, head)).resolves.toBe(false);
  });

  it('rejects a bookkeeping move that touches a file the batch changes', async () => {
    const before = git('rev-parse', 'HEAD');
    git('switch', '-q', '-c', 'uat/pan-overlap-1115');
    commit({ '.pan/notes.md': 'batch' }, 'batch note');
    git('switch', '-q', 'main');
    const head = commit({ '.pan/notes.md': 'main' }, 'main note');
    await expect(check(before, head, 'uat/pan-overlap-1115')).resolves.toBe(false);
  });

  it('rejects a base that is not an ancestor, and an unsafe sha', async () => {
    const head = git('rev-parse', 'HEAD');
    const side = git('rev-parse', 'uat/pan-test-1115');
    await expect(check(side, head)).resolves.toBe(false);
    await expect(check('--all', head)).resolves.toBe(false);
  });
});
