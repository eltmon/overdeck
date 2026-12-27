/**
 * PAN-3917 W9: whoever writes a `.pan/` artifact commits it. A commit that
 * fails must say so and must leave the index the way it found it — the verbs
 * above this helper turn a failure into a non-zero exit.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseSequenceMd, renderSequenceMd } from '../../../../src/lib/backlog/sequence-io.js';
import type { SequenceDoc } from '../../../../src/lib/backlog/types.js';
import { commitPlanArtifacts, pushPlanArtifacts } from'../../../../src/lib/overdeck/plan-artifact-commit.js';

let repo: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

function write(rel: string, content: string): void {
  const path = join(repo, rel);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'plan-artifact-commit-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@overdeck.local');
  git('config', 'user.name', 'Overdeck Test');
  git('config', 'commit.gpgsign', 'false');
  write('README.md', 'seed\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'chore: seed');
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

/** A hook that refuses every commit, so the failure path is exercised for real. */
function refuseCommits(): void {
  const hook = join(repo, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho "pre-commit refused"\nexit 1\n', 'utf8');
  chmodSync(hook, 0o755);
}

describe('commitPlanArtifacts', () => {
  it('commits the artifacts it was given', async () => {
    write('.pan/continues/PAN-1.xbrief.json', '{}\n');

    const result = await commitPlanArtifacts({ cwd: repo, paths: ['.pan/continues'], message: 'chore(workspace): x' });

    expect(result).toMatchObject({ committed: true });
    expect(git('show', '--name-only', '--format=', 'HEAD')).toContain('.pan/continues/PAN-1.xbrief.json');
  });

  it('reports an already-committed artifact as nothing to commit', async () => {
    write('.pan/continues/PAN-1.xbrief.json', '{}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'chore(workspace): earlier');

    const result = await commitPlanArtifacts({ cwd: repo, paths: ['.pan/continues'], message: 'chore(workspace): x' });
    expect(result).toEqual({ committed: false, reason: 'nothing to commit' });
  });

  it('reports the failure and unstages only what it staged', async () => {
    write('unrelated.txt', 'operator work\n');
    git('add', '--', 'unrelated.txt');
    write('.pan/continues/PAN-1.xbrief.json', '{}\n');
    refuseCommits();

    const result = await commitPlanArtifacts({ cwd: repo, paths: ['.pan/continues'], message: 'chore(workspace): x' });

    expect(result.committed).toBe(false);
    const staged = git('diff', '--cached', '--name-only');
    expect(staged).not.toContain('.pan/continues');
    expect(staged).toContain('unrelated.txt');
  });
});

/**
 * PAN-3923: the backlog sequence is committed on the plan home's main and must
 * reach origin. Real git against a local bare remote, so nothing leaves the
 * machine and the replay plumbing is exercised for real.
 */
describe('pushPlanArtifacts', () => {
  let root: string;
  let origin: string;
  let home: string;
  let other: string;

  const at = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  function configure(cwd: string): void {
    at(cwd, 'config', 'user.email', 'test@overdeck.local');
    at(cwd, 'config', 'user.name', 'Overdeck Test');
    at(cwd, 'config', 'commit.gpgsign', 'false');
    at(cwd, 'config', 'core.hooksPath', join(cwd, '.git', 'hooks'));
  }

  function commitFile(cwd: string, rel: string, content: string, message: string): void {
    const path = join(cwd, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content, 'utf8');
    at(cwd, 'add', '--', rel);
    at(cwd, 'commit', '-q', '-m', message);
  }

  function writeUntracked(cwd: string, rel: string, content: string): void {
    const path = join(cwd, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content, 'utf8');
  }

  function clone(name: string): string {
    const dir = join(root, name);
    at(root, 'clone', '-q', origin, dir);
    configure(dir);
    return dir;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plan-artifact-push-'));
    origin = join(root, 'origin.git');
    at(root, 'init', '-q', '--bare', '-b', 'main', origin);
    const seed = join(root, 'seed');
    at(root, 'init', '-q', '-b', 'main', seed);
    configure(seed);
    commitFile(seed, 'src/app.ts', 'export {};\n', 'chore: seed');
    commitFile(seed, '.pan/backlog/sequence.md', 'pass 0\n', 'chore(workspace): backlog sequence');
    at(seed, 'push', '-q', origin, 'main');
    home = clone('home');
    other = clone('other');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const originMain = (): string => at(origin, 'rev-parse', 'main');

  it('pushes a sequence commit that fast-forwards origin', async () => {
    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    const head = at(home, 'rev-parse', 'HEAD');

    const result = await pushPlanArtifacts(home);

    expect(result).toEqual({ pushed: true, sha: head, rebased: false });
    expect(originMain()).toBe(head);
  });

  it('replays the sequence commits onto a moved origin, pushes, and keeps uncommitted work', async () => {
    commitFile(other, 'src/app.ts', 'export const moved = true;\n', 'feat: land elsewhere');
    at(other, 'push', '-q', 'origin', 'main');
    const moved = originMain();

    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    commitFile(home, '.pan/backlog/sequence.md', 'pass 2\n', 'chore(workspace): backlog sequence');
    writeFileSync(join(home, '.pan', 'backlog', 'draft.md'), 'untracked\n', 'utf8');

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: true, rebased: true });
    expect(result.pushed && result.warning).toBeFalsy();
    const tip = originMain();
    expect(at(origin, 'rev-list', '--count', `${moved}..${tip}`)).toBe('2');
    expect(at(origin, 'show', `${tip}:.pan/backlog/sequence.md`)).toBe('pass 2');
    expect(at(origin, 'show', `${tip}:src/app.ts`)).toBe('export const moved = true;');
    expect(at(origin, 'log', '-1', '--format=%s', tip)).toBe('chore(workspace): backlog sequence');
    // The checkout follows origin and keeps what the operator had not committed.
    expect(at(home, 'rev-parse', 'HEAD')).toBe(tip);
    expect(at(home, 'status', '--porcelain', '--', '.pan/backlog/draft.md')).toContain('??');
  });

  it('keeps an uncommitted edit to a tracked file across the replay', async () => {
    commitFile(other, 'src/app.ts', 'export const moved = true;\n', 'feat: land elsewhere');
    at(other, 'push', '-q', 'origin', 'main');
    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    commitFile(home, '.pan/specs/spec.json', '{}\n', 'chore(workspace): spec');
    writeFileSync(join(home, '.pan', 'specs', 'spec.json'), '{"dirty":true}\n', 'utf8');

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: true, rebased: true });
    expect(at(home, 'rev-parse', 'HEAD')).toBe(originMain());
    expect(at(home, 'diff', '--name-only')).toBe('.pan/specs/spec.json');
  });

  it('refuses to push when local main carries a commit outside .pan/', async () => {
    const before = originMain();
    commitFile(home, 'src/app.ts', 'export const local = 1;\n', 'feat: unpushed operator work');
    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    const head = at(home, 'rev-parse', 'HEAD');

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: false, skipped: false });
    expect(!result.pushed && result.reason).toContain('src/app.ts');
    expect(originMain()).toBe(before);
    expect(at(home, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('warns instead of forcing when the replay conflicts', async () => {
    commitFile(other, '.pan/backlog/sequence.md', 'pass from elsewhere\n', 'chore(workspace): backlog sequence');
    at(other, 'push', '-q', 'origin', 'main');
    const before = originMain();
    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    const head = at(home, 'rev-parse', 'HEAD');

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: false, skipped: false });
    expect(!result.pushed && result.reason).toContain('conflicts');
    expect(originMain()).toBe(before);
    expect(at(home, 'rev-parse', 'HEAD')).toBe(head);
  });

  describe('when a local commit conflicts with origin (PAN-4166)', () => {
    const SEQUENCE = '.pan/backlog/sequence.md';
    const BOOK = '.pan/orders/intake.json';
    const INDEX = '.pan/orders/index.json';
    const sequence = (minute: number, planning: 'auto' | 'interactive' = 'auto'): string => renderSequenceMd({
      version: 2, project: 'overdeck', generatedAt: `2026-12-26T10:${String(minute).padStart(2, '0')}:00.000Z`, model: 'm', pass: 'incremental', openCount: 1, zones: [], edges: [],
      nodes: [{ issue: 'PAN-1', rank: 1, size: 'M', importance: 'high', score: 50, condition: 'ok', dependsOn: [], zones: [], why: 'Why.', gate: 'auto', planning }],
    } satisfies SequenceDoc);
    const item = (issue: string, order: number) => ({
      issue, lane: 'A', order, prereqs: [], reVerify: false, addedAt: '2026-12-20T00:00:00.000Z', addedBy: 'test',
    });
    const commitBook = (cwd: string, updatedAt: string, items: unknown[]): void => {
      const book = { id: 'intake', name: 'Intake', status: 'ready', settings: { laneAConcurrency: 8, posture: 'open' }, items, createdAt: '2026-12-19T00:00:00.000Z', updatedAt };
      mkdirSync(join(cwd, '.pan', 'orders'), { recursive: true });
      writeFileSync(join(cwd, INDEX), `${JSON.stringify([{ id: 'intake', name: 'Intake', status: 'ready', updatedAt }], null, 2)}\n`);
      writeFileSync(join(cwd, BOOK), `${JSON.stringify(book, null, 2)}\n`);
      at(cwd, 'add', '--', '.pan/orders');
      at(cwd, 'commit', '-q', '-m', 'chore(orders): change');
    };
    const pushOther = (): void => { at(other, 'push', '-q', 'origin', 'main'); };
    const onOrigin = (path: string): string => at(origin, 'show', `main:${path}`);
    const backups = (): string[] => at(home, 'for-each-ref', '--format=%(objectname)', 'refs/overdeck/plan-backup/').split('\n').filter(Boolean);
    /** Both clones start from a sequence that can be read. */
    const shareStart = (): void => {
      commitFile(home, SEQUENCE, sequence(0), 'chore(workspace): backlog sequence');
      at(home, 'push', '-q', 'origin', 'main');
      at(other, 'pull', '-q', '--ff-only');
    };
    /** `count` superseded versions in home, each of which conflicts with the one that origin got. */
    const supersede = (count: number): void => {
      shareStart();
      commitFile(other, SEQUENCE, sequence(1), 'chore(workspace): backlog sequence');
      pushOther();
      for (let minute = 2; minute <= count + 1; minute++) commitFile(home, SEQUENCE, sequence(minute), 'chore(workspace): backlog sequence');
    };

    it('pushes the newest of 15 superseded sequences as one commit', async () => {
      supersede(15);
      const [before, head] = [originMain(), at(home, 'rev-parse', 'HEAD')];
      writeFileSync(join(home, 'src', 'app.ts'), 'uncommitted\n', 'utf8');

      const result = await pushPlanArtifacts(home);

      expect(result).toMatchObject({ pushed: true, rebased: true });
      expect(result.pushed && result.warning).toBeFalsy();
      expect(at(origin, 'rev-list', '--count', `${before}..main`)).toBe('1');
      expect(onOrigin(SEQUENCE)).toBe(sequence(16).trim());
      expect(at(home, 'rev-parse', 'HEAD')).toBe(originMain());
      expect(backups()).toEqual([head]);
      expect(at(home, 'show', `${head}:${SEQUENCE}`)).toBe(sequence(16).trim());
      expect(at(home, 'diff', '--name-only')).toBe('src/app.ts');
    });

    it('keeps an operator setting of either side, and tells the truth when nothing is left to push', async () => {
      shareStart();
      const planningOnOrigin = () => { const parsed = parseSequenceMd(onOrigin(SEQUENCE)); return parsed.ok && parsed.doc.nodes[0]?.planning; };
      commitFile(other, SEQUENCE, sequence(5, 'interactive'), 'chore(workspace): backlog sequence');
      pushOther();
      commitFile(home, SEQUENCE, sequence(10), 'chore(workspace): backlog sequence');
      expect(await pushPlanArtifacts(home)).toMatchObject({ pushed: true });
      expect(planningOnOrigin()).toBe('interactive');

      at(other, 'pull', '-q', '--ff-only');
      commitFile(other, SEQUENCE, sequence(20, 'interactive'), 'chore(workspace): backlog sequence');
      pushOther();
      commitFile(home, SEQUENCE, sequence(15, 'interactive'), 'chore(workspace): backlog sequence');
      const before = originMain();
      const result = await pushPlanArtifacts(home);
      expect(result).toMatchObject({ pushed: false, skipped: true });
      expect(!result.pushed && result.reason).toBe('origin/main has the newer planning files, so 1 local commit(s) added nothing; moved main onto it');
      expect(originMain()).toBe(before);
      expect(at(home, 'rev-parse', 'HEAD')).toBe(before);
    });

    it('takes a removal after a push that the branch could not follow', async () => {
      commitFile(home, 'notes.txt', 'one\n', 'chore: note');
      commitBook(home, '2026-12-20T01:00:00.000Z', [item('PAN-1', 1)]);
      at(home, 'push', '-q', 'origin', 'main');
      at(other, 'pull', '-q', '--ff-only');
      commitFile(other, 'notes.txt', 'two\n', 'chore: note');
      commitBook(other, '2026-12-20T02:00:00.000Z', [item('PAN-1', 1), item('PAN-2', 2)]);
      pushOther();
      writeFileSync(join(home, 'notes.txt'), 'uncommitted\n', 'utf8');
      commitBook(home, '2026-12-20T03:00:00.000Z', [item('PAN-1', 1), item('PAN-3', 2)]);
      const first = await pushPlanArtifacts(home);
      expect(first.pushed && first.warning).toContain('could not move main');

      commitBook(home, '2026-12-20T04:00:00.000Z', [item('PAN-1', 1)]);
      expect(await pushPlanArtifacts(home)).toMatchObject({ pushed: true });

      const book = JSON.parse(onOrigin(BOOK)) as { items: Array<{ issue: string }> };
      expect(book.items.map((entry) => entry.issue)).toEqual(['PAN-1', 'PAN-2']);
    });

    describe('when origin received earlier local commits under another sha', () => {
      const issues = (cwd: string): string[] => (JSON.parse(at(cwd, 'show', `main:${BOOK}`)) as { items: Array<{ issue: string }> }).items.map((entry) => entry.issue);
      /** What a squash merge of a branch that started from local main does. */
      const squashIntoOrigin = (): void => {
        at(other, 'fetch', '-q', home, 'main');
        at(other, 'checkout', '-q', 'FETCH_HEAD', '--', '.');
        at(other, 'commit', '-q', '-m', 'PAN-9: something else (#9)');
        pushOther();
      };
      const start = (): void => {
        commitBook(home, '2026-12-20T01:00:00.000Z', [item('PAN-1', 1)]);
        at(home, 'push', '-q', 'origin', 'main');
        at(other, 'pull', '-q', '--ff-only');
      };
      const addTwo = (): void => {
        commitBook(home, '2026-12-20T02:00:00.000Z', [item('PAN-1', 1), item('PAN-3', 2)]);
        commitBook(home, '2026-12-20T03:00:00.000Z', [item('PAN-1', 1), item('PAN-3', 2), item('PAN-4', 3)]);
      };

      it('keeps an entry removed that came to origin in a squash merge', async () => {
        start();
        addTwo();
        squashIntoOrigin();
        commitBook(home, '2026-12-20T04:00:00.000Z', [item('PAN-1', 1), item('PAN-4', 2)]);

        expect(await pushPlanArtifacts(home)).toMatchObject({ pushed: true });
        expect(issues(origin)).toEqual(['PAN-1', 'PAN-4']);
        expect(issues(home)).toEqual(['PAN-1', 'PAN-4']);
      });

      it('keeps it removed also when origin added another entry since', async () => {
        start();
        addTwo();
        squashIntoOrigin();
        commitBook(other, '2026-12-20T05:00:00.000Z', [item('PAN-1', 1), item('PAN-3', 2), item('PAN-4', 3), item('PAN-5', 4)]);
        pushOther();
        commitBook(home, '2026-12-20T04:00:00.000Z', [item('PAN-1', 1), item('PAN-4', 2)]);

        expect(await pushPlanArtifacts(home)).toMatchObject({ pushed: true });
        expect(issues(origin)).toEqual(['PAN-1', 'PAN-4', 'PAN-5']);
      });

      it('keeps it removed after a clean replay that the branch could not follow', async () => {
        commitFile(home, 'notes.txt', 'one\n', 'chore: note');
        start();
        commitFile(other, 'notes.txt', 'two\n', 'chore: note');
        pushOther();
        writeFileSync(join(home, 'notes.txt'), 'uncommitted\n', 'utf8');
        commitBook(home, '2026-12-20T02:00:00.000Z', [item('PAN-1', 1), item('PAN-3', 2)]);
        const first = await pushPlanArtifacts(home);
        expect(first.pushed && first.warning).toContain('could not move main');
        expect(backups()).toEqual([]);
        at(other, 'pull', '-q', '--ff-only');
        commitBook(other, '2026-12-20T03:00:00.000Z', [item('PAN-1', 1), item('PAN-3', 2), item('PAN-5', 3)]);
        pushOther();
        commitBook(home, '2026-12-20T04:00:00.000Z', [item('PAN-1', 1)]);

        expect(await pushPlanArtifacts(home)).toMatchObject({ pushed: true });
        expect(issues(origin)).toEqual(['PAN-1', 'PAN-5']);
      });

      it('keeps a withdrawn planning value, and a deleted order book', async () => {
        shareStart();
        commitFile(home, SEQUENCE, sequence(1, 'interactive'), 'chore(workspace): backlog sequence');
        commitBook(home, '2026-12-20T02:00:00.000Z', [item('PAN-1', 1)]);
        squashIntoOrigin();
        commitFile(other, SEQUENCE, sequence(2, 'interactive'), 'chore(workspace): backlog sequence');
        pushOther();
        commitFile(home, SEQUENCE, sequence(3), 'chore(workspace): backlog sequence');
        at(home, 'rm', '-q', BOOK);
        writeFileSync(join(home, INDEX), '[]\n');
        at(home, 'commit', '-qam', 'chore(orders): delete');

        expect(await pushPlanArtifacts(home)).toMatchObject({ pushed: true });
        expect(onOrigin(SEQUENCE)).toBe(sequence(3).trim());
        expect(at(origin, 'ls-tree', '--name-only', 'main', BOOK)).toBe('');
        expect(JSON.parse(onOrigin(INDEX))).toEqual([]);
      });
    });

    it('keeps the entries that both sides added to one order book', async () => {
      commitBook(home, '2026-12-20T01:00:00.000Z', [item('PAN-1', 1)]);
      await pushPlanArtifacts(home);
      at(other, 'pull', '-q', '--ff-only');
      commitBook(other, '2026-12-20T02:00:00.000Z', [item('PAN-1', 1), item('PAN-2', 2)]);
      pushOther();
      commitBook(home, '2026-12-20T03:00:00.000Z', [item('PAN-1', 1), item('PAN-3', 2)]);

      const result = await pushPlanArtifacts(home);

      expect(result).toMatchObject({ pushed: true, rebased: true });
      const book = JSON.parse(onOrigin(BOOK)) as { items: Array<{ issue: string }>; updatedAt: string };
      expect(book.items.map((entry) => entry.issue)).toEqual(['PAN-1', 'PAN-3', 'PAN-2']);
      expect(JSON.parse(onOrigin(INDEX))).toMatchObject([{ id: 'intake', updatedAt: '2026-12-20T03:00:00.000Z' }]);
    });

    it('pushes nothing when both sides changed the same entry', async () => {
      commitBook(home, '2026-12-20T01:00:00.000Z', [item('PAN-1', 1)]);
      await pushPlanArtifacts(home);
      at(other, 'pull', '-q', '--ff-only');
      commitBook(other, '2026-12-20T02:00:00.000Z', [{ ...item('PAN-1', 1), lane: 'B' }]);
      pushOther();
      commitBook(home, '2026-12-20T03:00:00.000Z', [item('PAN-1', 7)]);
      const [before, head] = [originMain(), at(home, 'rev-parse', 'HEAD')];

      const result = await pushPlanArtifacts(home);

      expect(result).toMatchObject({ pushed: false, skipped: false });
      expect(!result.pushed && result.reason).toContain('PAN-1 in order book intake was changed on both sides');
      expect(originMain()).toBe(before);
      expect(at(home, 'rev-parse', 'HEAD')).toBe(head);
      expect(backups()).toEqual([]);
    });

    it('holds 21 commits for a person, who can then start the repair', async () => {
      supersede(21);
      const [before, head] = [originMain(), at(home, 'rev-parse', 'HEAD')];

      const held = await pushPlanArtifacts(home);

      expect(held).toMatchObject({ pushed: false, skipped: false, held: true });
      expect(!held.pushed && held.reason).toContain('21 commit(s) wait since');
      expect(!held.pushed && held.reason).toContain('a person must repair main, with the button under Needs you');
      expect(originMain()).toBe(before);
      expect(at(home, 'rev-parse', 'HEAD')).toBe(head);

      expect(await pushPlanArtifacts(home, { byPerson: true })).toMatchObject({ pushed: true });
      expect(onOrigin(SEQUENCE)).toBe(sequence(22).trim());
    });

    it('holds a single commit that is older than a day', async () => {
      commitFile(other, SEQUENCE, sequence(0), 'chore(workspace): backlog sequence');
      pushOther();
      writeFileSync(join(home, SEQUENCE), sequence(1), 'utf8');
      const date = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
      execFileSync('git', ['commit', '-qam', 'old'], { cwd: home, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });

      expect(await pushPlanArtifacts(home)).toMatchObject({ pushed: false, held: true });
    });

    it('names a planning file that it cannot combine', async () => {
      commitFile(other, '.pan/notes/a.md', 'theirs\n', 'note');
      pushOther();
      commitFile(home, '.pan/notes/a.md', 'mine\n', 'note');

      const result = await pushPlanArtifacts(home);

      expect(!result.pushed && result.reason).toContain('the local commits also change .pan/notes/a.md, which is no backlog or order book file');
    });

    it('refuses a commit outside .pan/ also when a person asks', async () => {
      const before = originMain();
      commitFile(home, 'src/app.ts', 'export const local = 1;\n', 'feat: unpushed operator work');

      const result = await pushPlanArtifacts(home, { byPerson: true });

      expect(!result.pushed && result.reason).toContain('src/app.ts');
      expect(originMain()).toBe(before);
    });

    it('keeps one backup of a tip whose push is refused again and again', async () => {
      supersede(2);
      const hook = join(home, '.git', 'hooks', 'pre-push');
      writeFileSync(hook, '#!/bin/sh\necho "pre-push refused" >&2\nexit 1\n', 'utf8');
      chmodSync(hook, 0o755);
      const head = at(home, 'rev-parse', 'HEAD');

      expect(await pushPlanArtifacts(home)).toMatchObject({ pushed: false });
      expect(await pushPlanArtifacts(home)).toMatchObject({ pushed: false });

      expect(backups()).toEqual([head]);
      expect(at(home, 'rev-parse', 'HEAD')).toBe(head);
    });
  });

  it('reports a push the hooks refuse', async () => {
    const hook = join(home, '.git', 'hooks', 'pre-push');
    writeFileSync(hook, '#!/bin/sh\necho "pre-push refused" >&2\nexit 1\n', 'utf8');
    chmodSync(hook, 0o755);
    const before = originMain();
    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: false, skipped: false });
    expect(!result.pushed && result.reason).toMatch(/could not push/);
    expect(originMain()).toBe(before);
  });

  it('skips a branch with no upstream', async () => {
    at(home, 'checkout', '-q', '-b', 'local-only');
    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');

    const result = await pushPlanArtifacts(home);

    expect(result).toEqual({ pushed: false, skipped: true, reason: 'local-only has no upstream' });
  });

  /**
   * PAN-4224: a plan-artifact commit can land on origin under a different sha
   * (another checkout's push replayed the same patch, or a PR squash-merged
   * it) while this checkout still holds its own copy plus a genuinely new
   * commit. Replaying blindly by two-dot range would duplicate the landed
   * patch; cherry-pick equivalence must drop it and replay only the new one.
   */
  it('replays only the commit origin lacks when an earlier commit already landed under a different sha', async () => {
    commitFile(other, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence (squashed)');
    at(other, 'push', '-q', 'origin', 'main');
    const landed = originMain();

    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    commitFile(home, '.pan/backlog/sequence.md', 'pass 2\n', 'chore(workspace): backlog sequence');

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: true, rebased: true });
    const tip = originMain();
    expect(at(origin, 'rev-list', '--count', `${landed}..${tip}`)).toBe('1');
    expect(at(origin, 'show', '--name-only', '--format=', tip)).toContain('.pan/backlog/sequence.md');
    expect(at(origin, 'show', `${tip}:.pan/backlog/sequence.md`)).toBe('pass 2');
    expect(at(home, 'rev-parse', 'HEAD')).toBe(tip);
  });

  it('self-heals when every local commit already landed on origin under a different sha', async () => {
    commitFile(other, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence (squashed)');
    at(other, 'push', '-q', 'origin', 'main');
    const landed = originMain();

    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: false, skipped: true });
    expect(!result.pushed && result.reason).toContain('already on');
    expect(originMain()).toBe(landed);
    expect(at(home, 'rev-parse', 'HEAD')).toBe(landed);
  });

  it('refuses when local main holds a merge commit over origin', async () => {
    commitFile(other, '.pan/notes/note.md', 'from other\n', 'chore(workspace): note');
    at(other, 'push', '-q', 'origin', 'main');
    const before = originMain();

    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    at(home, 'fetch', '-q', 'origin');
    at(home, 'merge', '-q', 'origin/main', '--no-edit');

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: false, skipped: false });
    expect(!result.pushed && result.reason).toContain('merge commits');
    expect(originMain()).toBe(before);
  });

  /**
   * PAN-4224: `reset --keep` refuses to move onto a tip that would newly
   * track a path already sitting untracked in the working tree — e.g. a
   * planning-promotion draft origin gained through a merge the checkout
   * never staged. When the untracked bytes already match what's now
   * tracked, the collision is just cleared out of the way.
   */
  it('clears an identical untracked collision before moving onto the pushed tip', async () => {
    const content = '{"issue":"PAN-1"}\n';
    commitFile(other, '.pan/continues/PAN-1.xbrief.json', content, 'chore(workspace): continue PAN-1');
    at(other, 'push', '-q', 'origin', 'main');

    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    writeUntracked(home, '.pan/continues/PAN-1.xbrief.json', content);

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: true, rebased: true });
    expect(result.pushed && result.backedUp).toBeFalsy();
    const tip = originMain();
    expect(at(home, 'rev-parse', 'HEAD')).toBe(tip);
    expect(at(home, 'ls-files', '--', '.pan/continues/PAN-1.xbrief.json')).toContain('PAN-1.xbrief.json');
    expect(at(home, 'status', '--porcelain', '--', '.pan/continues/PAN-1.xbrief.json')).toBe('');
    const backupsDir = join(home, '.overdeck', 'plan-artifact-backups');
    if (existsSync(backupsDir)) {
      expect(readdirSync(backupsDir).filter((entry) => entry !== '.gitignore')).toEqual([]);
    }
  });

  it('backs up a differing untracked collision and reports it', async () => {
    const originContent = '{"issue":"PAN-1","from":"origin"}\n';
    const localContent = '{"issue":"PAN-1","from":"local"}\n';
    commitFile(other, '.pan/continues/PAN-1.xbrief.json', originContent, 'chore(workspace): continue PAN-1');
    at(other, 'push', '-q', 'origin', 'main');

    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    writeUntracked(home, '.pan/continues/PAN-1.xbrief.json', localContent);

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: true, rebased: true });
    const backedUp = result.pushed ? result.backedUp : undefined;
    expect(backedUp).toHaveLength(1);
    expect(backedUp?.[0]?.path).toBe('.pan/continues/PAN-1.xbrief.json');
    expect(readFileSync(backedUp![0].backup, 'utf8')).toBe(localContent);
    expect(at(home, 'rev-parse', 'HEAD')).toBe(originMain());
    expect(at(home, 'status', '--porcelain')).not.toContain('plan-artifact-backups');
  });

  it('restores the untracked collision unchanged when the move fails', async () => {
    commitFile(home, '.pan/state.md', 'v0\n', 'chore(workspace): state');
    at(home, 'push', '-q', 'origin', 'main');
    at(other, 'pull', '-q', 'origin', 'main');

    const content = '{"issue":"PAN-1"}\n';
    commitFile(other, '.pan/state.md', 'v1-remote\n', 'chore(workspace): state update');
    commitFile(other, '.pan/continues/PAN-1.xbrief.json', content, 'chore(workspace): continue PAN-1');
    at(other, 'push', '-q', 'origin', 'main');

    writeFileSync(join(home, '.pan', 'state.md'), 'v1-local\n', 'utf8');
    writeUntracked(home, '.pan/continues/PAN-1.xbrief.json', content);
    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    const head = at(home, 'rev-parse', 'HEAD');

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: true, rebased: true });
    expect(result.pushed && result.warning).toContain('could not move');
    expect(at(home, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(home, '.pan', 'continues', 'PAN-1.xbrief.json'), 'utf8')).toBe(content);
    expect(at(home, 'status', '--porcelain', '--', '.pan/continues/PAN-1.xbrief.json')).toContain('??');
    expect(readFileSync(join(home, '.pan', 'state.md'), 'utf8')).toBe('v1-local\n');
  });

  /**
   * PAN-4224 review: `ls-files --others --exclude-standard` omits ignored
   * files, and `reset --keep` treats an ignored file as expendable — so a
   * gitignored local file at a path origin newly tracks would have been
   * silently clobbered instead of backed up. Dropping `--exclude-standard`
   * closes that gap.
   */
  it('clears an identical untracked collision even when a .gitignore rule covers it', async () => {
    const content = '{"issue":"PAN-1"}\n';
    commitFile(other, '.pan/continues/PAN-1.xbrief.json', content, 'chore(workspace): continue PAN-1');
    at(other, 'push', '-q', 'origin', 'main');

    commitFile(home, '.pan/backlog/sequence.md', 'pass 1\n', 'chore(workspace): backlog sequence');
    writeFileSync(join(home, '.gitignore'), '.pan/continues/\n', 'utf8');
    writeUntracked(home, '.pan/continues/PAN-1.xbrief.json', content);

    const result = await pushPlanArtifacts(home);

    expect(result).toMatchObject({ pushed: true, rebased: true });
    expect(result.pushed && result.backedUp).toBeFalsy();
    const tip = originMain();
    expect(at(home, 'rev-parse', 'HEAD')).toBe(tip);
    expect(at(home, 'ls-files', '--', '.pan/continues/PAN-1.xbrief.json')).toContain('PAN-1.xbrief.json');
    expect(readFileSync(join(home, '.pan', 'continues', 'PAN-1.xbrief.json'), 'utf8')).toBe(content);
  });
});
