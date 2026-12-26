import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAN_RUNTIME_SUBDIRS } from '../../state-plane.js';
import { captureCheckpoint, checkpointStateExclusions } from '../checkpoint-manager.js';

describe('checkpoint state exclusions', () => {
  it('excludes every state-branch domain plus workspace runtime files', () => {
    const exclusions = checkpointStateExclusions();
    for (const path of PAN_RUNTIME_SUBDIRS) {
      expect(exclusions).toContain(path === '.tasks/' ? '.tasks' : `.pan/${path.slice(0, -1)}`);
    }
    expect(exclusions).toContain('.overdeck');
  });
});

describe('a checkpoint of a folder whose runtime files are committed (PAN-7276)', () => {
  let repo: string;
  const git = (args: string[], cwd = repo, env = process.env) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (path: string | Buffer) => {
    const file = Buffer.concat([Buffer.from(`${repo}/`), Buffer.from(path)]);
    mkdirSync(dirname(file.toString('latin1')), { recursive: true });
    writeFileSync(file, 'x\n');
  };

  beforeEach(() => {
    for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
    for (const [key, value] of Object.entries({
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
    })) vi.stubEnv(key, value);
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7276-state-')));
    git(['init', '-q', '-b', 'main']);
    for (const path of ['src/a.ts', '.overdeck/memory/ä b.md', '.pan/specs/one.json', '.pan/orders/kept.json', 'pkg/a.ts', 'pkg/.pan/specs/two.json']) write(path);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(repo, { recursive: true, force: true });
  });

  it.each(['.', 'pkg'])('holds none of them, and the tree is the one of git rm, from %s', async (folder) => {
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    const cwd = join(repo, folder);
    const own = () => [readFileSync(join(repo, '.git', 'index'), 'base64'), ...readdirSync(join(repo, '.git'))];
    const before = own();
    await Effect.runPromise(captureCheckpoint(cwd, 'conv-1', 'turn-1'));
    expect(own()).toEqual(before);
    const env = { ...process.env, GIT_INDEX_FILE: join(repo, '.git', 'other-index') };
    git(['read-tree', 'HEAD'], cwd, env);
    git(['rm', '-r', '-q', '--cached', '--ignore-unmatch', ...checkpointStateExclusions()], cwd, env);
    expect(git(['rev-parse', 'refs/pan/turn/conv-1/turn-1^{tree}'])).toBe(git(['write-tree'], cwd, env));
    const held = git(['ls-tree', '-r', '-z', '--name-only', 'refs/pan/turn/conv-1/turn-1']).split('\0').filter(Boolean);
    expect(held).toEqual(folder === '.'
      ? ['.pan/orders/kept.json', 'pkg/.pan/specs/two.json', 'pkg/a.ts', 'src/a.ts']
      : ['.overdeck/memory/ä b.md', '.pan/orders/kept.json', '.pan/specs/one.json', 'pkg/a.ts', 'src/a.ts']);
  });

  it('holds none of them when the name of one is not UTF-8', async () => {
    write(Buffer.from('.overdeck/memory/\xff.md', 'latin1'));
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    await Effect.runPromise(captureCheckpoint(repo, 'conv-1', 'turn-1'));
    expect(git(['ls-tree', '-r', '--name-only', 'refs/pan/turn/conv-1/turn-1', '.overdeck'])).toBe('');
  });
});
