/**
 * PAN-6070 review: the merge-set gate's git reads run through execFile with an
 * argv, never a shell. Real git in a throwaway repo.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memberGit } from '../merge-set-gate.js';

let dir: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'merge-set-gate-git-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'first');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('memberGit (PAN-6070 review)', () => {
  it('runs git with an argv split on whitespace', async () => {
    await expect(memberGit(dir)('rev-parse HEAD')).resolves.toEqual({ stdout: `${git('rev-parse', 'HEAD')}\n` });
  });

  it('passes revision syntax a shell would expand literally', async () => {
    const tree = git('rev-parse', 'HEAD^{tree}');
    await expect(memberGit(dir)(`rev-parse ${git('rev-parse', 'HEAD')}^{tree}`)).resolves.toEqual({ stdout: `${tree}\n` });
  });

  it('refuses an argument string it cannot split faithfully, without running git', async () => {
    await expect(memberGit(dir)('log -1 --format="%H %P"')).rejects.toThrow('cannot pass a quoted argument');
  });

  it('rejects when git fails', async () => {
    await expect(memberGit(dir)('merge-base --is-ancestor HEAD no-such-ref')).rejects.toThrow();
  });
});
