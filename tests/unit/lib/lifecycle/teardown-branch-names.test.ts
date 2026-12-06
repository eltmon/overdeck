/**
 * PAN-5702 (F-15): teardown deletes slot branches whose names it reads from `git ls-remote origin`.
 * A branch name is valid git with `$(…)` in it, so it must reach git as argv, never through a
 * shell. Real repositories: a bare origin, a clone, and a slot branch named to run a command.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { deleteBranches } from '../../../../src/lib/lifecycle/teardown-workspace.js';

let root = '';
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf-8' });
const savedGlobalConfig = process.env['GIT_CONFIG_GLOBAL'];

beforeEach(() => {
  // A global commit.gpgsign or hooksPath must not change these repositories (teardown inherits it too).
  process.env['GIT_CONFIG_GLOBAL'] = '/dev/null';
  root = mkdtempSync(join(tmpdir(), 'pan-5702-teardown-'));
  git(root, 'init', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', '-q', 'origin.git', 'project');
  const project = join(root, 'project');
  git(project, 'config', 'user.email', 't@t');
  git(project, 'config', 'user.name', 't');
  git(project, 'commit', '--allow-empty', '-q', '-m', 'base');
  git(project, 'push', '-q', 'origin', 'HEAD:main');
});

afterEach(() => {
  if (savedGlobalConfig === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
  else process.env['GIT_CONFIG_GLOBAL'] = savedGlobalConfig;
  rmSync(root, { recursive: true, force: true });
});

describe('teardown branch deletion (PAN-5702 F-15)', () => {
  it('deletes a slot branch whose name holds a command substitution without running it', async () => {
    const project = join(root, 'project');
    const hostile = 'feature/pan-1-slot-$(id>pwned)';
    git(project, 'branch', hostile);
    git(project, 'push', '-q', 'origin', hostile);

    const result = await Effect.runPromise(deleteBranches(project, 'pan-1'));

    expect(existsSync(join(project, 'pwned'))).toBe(false);
    expect(git(project, 'ls-remote', '--heads', 'origin')).not.toContain('pan-1-slot');
    expect(git(project, 'branch', '--list', 'feature/pan-1-slot-*')).toBe('');
    // The close-out comment shows the untrusted name as a code span.
    expect(JSON.stringify(result)).toContain(`Deleted remote branch \`${hostile}\``);
  });
});
