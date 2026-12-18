/**
 * PAN-6162: dropSandboxMountPointLines drops `pan done`'s uncommitted-changes lines for
 * sandbox mount points. A real temp git repo with an isolation block; no child_process mock
 * (done-preflight.test.ts covers the mocked path and must stay unchanged).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setExcludeBlock } from '../../git/worktree-exclude.js';
import { dropSandboxMountPointLines } from '../done-preflight.js';

let repo: string;
const savedEnv = {
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
}

beforeEach(() => {
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  repo = mkdtempSync(join(tmpdir(), 'done-preflight-mount-points-'));
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'seed\n');
  git(repo, '-c', 'user.email=a@b', '-c', 'user.name=n', 'add', '-A');
  git(repo, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '-m', 'seed');
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(repo, { recursive: true, force: true });
});

describe('dropSandboxMountPointLines', () => {
  it('drops a sandbox mount-point line and keeps a real untracked file', async () => {
    await setExcludeBlock(repo, 'isolation', []);
    writeFileSync(join(repo, '.newname'), '');
    chmodSync(join(repo, '.newname'), 0o444);
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src', 'new.ts'), 'export {};\n');

    const result = await dropSandboxMountPointLines(['?? .newname', '?? src/new.ts'], repo);

    expect(result).toEqual(['?? src/new.ts']);
  });
});
