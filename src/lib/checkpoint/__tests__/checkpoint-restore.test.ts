/**
 * PAN-5852 D-15 — restoreCheckpointTree against real temp repositories.
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureRewindSnapshot, resetRewindSnapshotTargetCache } from '../../conversations/rewind-snapshots.js';
import { CheckpointRestoreError, restoreCheckpointTree, type GitRunner } from '../checkpoint-restore.js';

const execFileAsync = promisify(execFile);
const SESSION = 'conv-restore-test';
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

let repo: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8', env: GIT_ENV }).trim();
}

function write(path: string, content: string): void {
  mkdirSync(join(repo, path, '..'), { recursive: true });
  writeFileSync(join(repo, path), content);
}

function read(path: string): string {
  return readFileSync(join(repo, path), 'utf8');
}

const conv = () => ({ cwd: repo, tmuxSession: SESSION });
const noProjects = { listProjects: async () => [] };
const captureSafety = (target: { cwd: string; tmuxSession: string }) => captureRewindSnapshot(target, { safety: true }, noProjects);

async function snapshot(): Promise<string> {
  const id = await captureRewindSnapshot(conv(), {}, noProjects);
  if (!id) throw new Error('snapshot failed');
  return id;
}

beforeEach(() => {
  resetRewindSnapshotTargetCache();
  repo = mkdtempSync(join(tmpdir(), 'pan-restore-'));
  git('init', '-q');
  write('a.txt', 'a1\n');
  write('b.txt', 'b1\n');
  write('.gitignore', '*.log\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('restoreCheckpointTree (PAN-5852 D-15)', () => {
  it('returns modified, deleted and added files to the snapshot, and untracked files stay untracked', async () => {
    write('u.txt', 'untracked at capture\n');
    const id = await snapshot();
    write('a.txt', 'a2\n');
    unlinkSync(join(repo, 'b.txt'));
    write('c.txt', 'added later\n');
    unlinkSync(join(repo, 'u.txt'));

    const result = await restoreCheckpointTree(conv(), id, { captureSafety });

    expect(read('a.txt')).toBe('a1\n');
    expect(read('b.txt')).toBe('b1\n');
    expect(existsSync(join(repo, 'c.txt'))).toBe(false);
    expect(read('u.txt')).toBe('untracked at capture\n');
    expect(git('status', '--porcelain')).toBe('?? u.txt');
    expect(result.safetyRef).toMatch(/^rw-pre-\d+-[0-9a-f]{12}-[0-9a-z]{4}$/);
    expect(git('rev-parse', '--verify', `refs/pan/turn/${SESSION}/${result.safetyRef}`)).toMatch(/^[0-9a-f]{40}$/);
  });

  it('leaves HEAD where it is and never touches .overdeck/', async () => {
    write('.overdeck/state.json', '{"v":1}\n');
    const id = await snapshot();
    write('.overdeck/state.json', '{"v":2}\n');
    write('later.txt', 'committed after the snapshot\n');
    git('add', 'later.txt');
    git('commit', '-q', '-m', 'later');
    const head = git('rev-parse', 'HEAD');

    await restoreCheckpointTree(conv(), id, { captureSafety });

    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(read('.overdeck/state.json')).toBe('{"v":2}\n');
    // The later commit's file is gone from the tree: an uncommitted reverse edit.
    expect(existsSync(join(repo, 'later.txt'))).toBe(false);
    expect(git('status', '--porcelain', '--', 'later.txt')).toBe('D later.txt');
  });

  it('keeps ignored files and nested repositories', async () => {
    const id = await snapshot();
    write('debug.log', 'ignored\n');
    mkdirSync(join(repo, 'nested'));
    execFileSync('git', ['init', '-q'], { cwd: join(repo, 'nested') });
    writeFileSync(join(repo, 'nested', 'n.txt'), 'nested\n');

    await restoreCheckpointTree(conv(), id, { captureSafety });

    expect(read('debug.log')).toBe('ignored\n');
    expect(readFileSync(join(repo, 'nested', 'n.txt'), 'utf8')).toBe('nested\n');
  });

  it('rolls back to the safety snapshot when the clean step fails, and rethrows with the safety ref', async () => {
    const id = await snapshot();
    write('a.txt', 'edited before restore\n');
    write('new.txt', 'new before restore\n');
    let failed = false;
    const flakyGit: GitRunner = async (cwd, args) => {
      if (!failed && args[0] === 'clean' && args[1] === '-fd') {
        failed = true;
        throw new Error('injected clean failure');
      }
      const { stdout } = await execFileAsync('git', [...args], { cwd, encoding: 'utf-8' });
      return stdout;
    };

    const error = await restoreCheckpointTree(conv(), id, { captureSafety, git: flakyGit }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CheckpointRestoreError);
    expect(error).toMatchObject({ message: 'injected clean failure', rolledBack: true, operation: 'restore' });
    expect((error as CheckpointRestoreError).safetyRef).toMatch(/^rw-pre-/);
    expect(read('a.txt')).toBe('edited before restore\n');
    expect(read('new.txt')).toBe('new before restore\n');
    // Unstaged modification (leading space) and an untracked file, exactly as before the restore.
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf-8' })).toBe(' M a.txt\n?? new.txt\n');
  });

  it('changes nothing when the snapshot does not exist', async () => {
    write('a.txt', 'edited\n');
    const error = await restoreCheckpointTree(conv(), 'rw-1-abcdef012345-aaaa', { captureSafety }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CheckpointRestoreError);
    expect((error as CheckpointRestoreError).safetyRef).toBeNull();
    expect(read('a.txt')).toBe('edited\n');
  });
});
