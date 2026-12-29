/**
 * PAN-7991: the records of a work folder are copied before it is removed. Real git in a temp directory; the
 * project-repo resolver says one repository at the workspace, or the member repositories of `mocks.members`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ members: [] as string[] }));

vi.mock('../../project-repos.js', () => ({
  resolveWorkspaceRepoRoots: (_issueId: string, ws: string) => (mocks.members.length === 0
    ? [{ repoKey: 'pan-1', dir: ws, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false }]
    : mocks.members.map((key) => ({ repoKey: key, dir: join(ws, key), sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true }))),
}));
vi.mock('../../git/trusted-git-env.js', () => ({ registeredWorktreeGitEnv: async () => ({ ...process.env }) }));

import { readPipelineJournal } from '../../cloister/pipeline-journal.js';
import { issueRecordsFolder, keepFolderRecords, readRemovedFolder } from '../kept-records.js';

let root: string;
let ws: string;
let kept: string;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const entry = (type: string, minute: number) => `${JSON.stringify({ at: `2026-12-01T10:0${minute}:00.000Z`, type, issueId: 'PAN-1' })}\n`;
const read = (path: string) => readFileSync(join(kept, 'files', path), 'utf8');

/** A worktree on `feature/pan-1` of a repository beside the workspace. */
function worktree(dir: string): void {
  const source = join(root, 'repos', dir.slice(root.length).replace(/\//g, '_'));
  put(join(source, '.gitignore'), '.tmp/\n.overdeck/\n.pan/\n.swarm/\nscratch/\n');
  git(source, 'init', '-q', '-b', 'main');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'base');
  git(source, 'worktree', 'add', '-q', '-b', 'feature/pan-1', dir);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-7991-records-'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  kept = join(root, 'home', 'removed-folders', 'pan-1');
  ws = join(root, 'workspaces', 'feature-pan-1');
  mocks.members = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('keepFolderRecords', () => {
  it('copies the records and the ignored files of .tmp/ in the layout of the workspace', async () => {
    worktree(ws);
    const files = [
      '.overdeck/pipeline.jsonl', '.overdeck/verification-latest.json', '.overdeck/verification/run.json', '.overdeck/feedback/001-review-changes.md',
      '.overdeck/continue.json', '.overdeck/spec.vbrief.json', '.pan/review/run-1/security.md', '.pan/test/a.md', '.pan/feedback/b.md',
      '.tmp/pictures/one.png', 'scratch/.tmp/two.png',
    ];
    for (const path of files) put(join(ws, path), path);
    put(join(ws, '.tmp/node_modules/pkg/index.js'), 'x');
    put(join(ws, '.overdeck/config.yaml'), 'x');

    await keepFolderRecords('PAN-1', ws);

    for (const path of files) expect(read(path)).toBe(path);
    expect(existsSync(join(kept, 'files/.tmp/node_modules'))).toBe(false);
    expect(existsSync(join(kept, 'files/.overdeck/config.yaml'))).toBe(false);
    expect(readdirSync(join(kept, 'files/.tmp/pictures'))).toEqual(['one.png']);
    expect(statSync(kept).mode & 0o777).toBe(0o700);
    expect(statSync(join(kept, 'files/.tmp/pictures/one.png')).mode & 0o777).toBe(0o600);
    expect(readRemovedFolder('pan-1')).toEqual({
      issueId: 'PAN-1', path: ws, branch: 'feature/pan-1', head: git(ws, 'rev-parse', 'HEAD'), removedAt: expect.stringMatching(/^\d{4}-.*Z$/),
    });
  });

  it('copies .tmp/ of every repository and of a worker worktree', async () => {
    mocks.members = ['api', 'web'];
    mkdirSync(ws, { recursive: true });
    for (const dir of ['api', 'web', '.swarm/worker-1']) {
      worktree(join(ws, dir));
      put(join(ws, dir, '.tmp/shot.png'), dir);
    }
    await keepFolderRecords('PAN-1', ws);
    for (const dir of ['api', 'web', '.swarm/worker-1']) expect(read(`${dir}/.tmp/shot.png`)).toBe(dir);
    expect(readRemovedFolder('PAN-1')).toMatchObject({ branch: 'feature/pan-1', head: git(join(ws, 'api'), 'rev-parse', 'HEAD') });
  });

  it('copies neither a link nor what it leads to', async () => {
    worktree(ws);
    put(join(root, 'secret/key'), 'secret');
    put(join(ws, '.tmp/real.png'), 'x');
    symlinkSync(join(root, 'secret/key'), join(ws, '.tmp/file-link'));
    symlinkSync(join(root, 'secret'), join(ws, '.tmp/folder-link'));
    mkdirSync(join(ws, '.overdeck'));
    symlinkSync(join(root, 'secret/key'), join(ws, '.overdeck/pipeline.jsonl'));
    symlinkSync(join(root, 'secret'), join(ws, '.overdeck/verification'));
    put(join(root, 'secret/review/key'), 'secret');
    symlinkSync(join(root, 'secret'), join(ws, '.pan'));

    await keepFolderRecords('PAN-1', ws);

    const all = readdirSync(join(kept, 'files'), { recursive: true }).map(String).sort();
    expect(all).toEqual(['.tmp', '.tmp/real.png']);
  });

  it.each([
    [{ maxBytes: 5, maxFiles: 10 }, '.tmp/ holds more than 0 MB'],
    [{ maxBytes: 100, maxFiles: 1 }, '.tmp/ holds more than 1 files'],
  ])('copies nothing above the limits %o', async (limits, message) => {
    worktree(ws);
    put(join(ws, '.tmp/a.png'), 'aaaa');
    put(join(ws, '.tmp/b.png'), 'bbbb');
    await expect(keepFolderRecords('PAN-1', ws, limits)).rejects.toThrow(message);
    expect(existsSync(kept)).toBe(false);
  });

  it('throws when a file cannot be written, and leaves no record', async () => {
    worktree(ws);
    put(join(ws, '.pan/review/a.md'), 'x');
    put(join(kept, 'files/.pan'), 'a file where a folder must be');
    await expect(keepFolderRecords('PAN-1', ws)).rejects.toThrow();
    expect(readRemovedFolder('PAN-1')).toBeNull();
  });

  it('keeps the journal of an earlier folder in front, once, and replaces other files', async () => {
    worktree(ws);
    const first = entry('review.requested', 1) + entry('merge.completed', 2);
    put(join(ws, '.overdeck/pipeline.jsonl'), first);
    put(join(ws, '.pan/review/a.md'), 'old');
    await keepFolderRecords('PAN-1', ws);
    // The removal failed, and is tried again.
    await keepFolderRecords('PAN-1', ws);
    expect(read('.overdeck/pipeline.jsonl')).toBe(first);

    const second = entry('reopen.reset', 3) + entry('merge.completed', 4);
    writeFileSync(join(ws, '.overdeck/pipeline.jsonl'), second);
    writeFileSync(join(ws, '.pan/review/a.md'), 'new');
    await keepFolderRecords('PAN-1', ws);
    expect(read('.overdeck/pipeline.jsonl')).toBe(first + second);
    expect(read('.pan/review/a.md')).toBe('new');
  });

  it('does nothing without a folder, and refuses an id that is a path', async () => {
    await keepFolderRecords('PAN-1', ws);
    expect(existsSync(kept)).toBe(false);
    mkdirSync(ws, { recursive: true });
    await expect(keepFolderRecords('../PAN-1', ws)).rejects.toThrow('no plain name');
    expect(readRemovedFolder('../pan-1')).toBeNull();
    expect(issueRecordsFolder('../pan-1', '/gone')).toBe('/gone');
  });
});

describe('issueRecordsFolder', () => {
  it('is the folder while it exists, and the copy afterwards', async () => {
    worktree(ws);
    put(join(ws, '.overdeck/pipeline.jsonl'), entry('review.requested', 1));
    await keepFolderRecords('PAN-1', ws);
    expect(issueRecordsFolder('PAN-1', ws)).toBe(ws);
    rmSync(ws, { recursive: true });
    expect(issueRecordsFolder('PAN-1', ws)).toBe(join(kept, 'files'));
    expect(readPipelineJournal(issueRecordsFolder('PAN-1', ws)).map(({ type }) => type)).toEqual(['review.requested']);
    expect(issueRecordsFolder('PAN-2', '/gone')).toBe('/gone');
  });
});
