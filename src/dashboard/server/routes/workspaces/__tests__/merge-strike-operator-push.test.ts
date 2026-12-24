/**
 * PAN-7128 review finding 3: a merge of an operator-push branch that is behind
 * its target is refused with the behind message, and the work agent is never
 * asked to update and push it. Real git with a bare remote.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ refusal: 'push_policy is operator for PAN-1' as string | null }));
vi.mock('../../../../../lib/projects/push-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/projects/push-policy.js')>()),
  operatorPushRefusal: () => mocks.refusal,
  issuePushPolicy: () => (mocks.refusal ? 'operator' : 'agent'),
}));

import { rebaseWithAgentFallback } from '../merge-strike.js';

const BRANCH = 'feature/pan-1';
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
let root: string;
let work: string;
let remote: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENTITY } }).trim();
}

function commit(cwd: string, file: string, message: string): void {
  writeFileSync(join(cwd, file), `${message}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', message);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'merge-strike-operator-push-')));
  for (const [key, value] of Object.entries(IDENTITY)) vi.stubEnv(key, value);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  remote = join(root, 'remote.git');
  work = join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, work);
  git(work, 'checkout', '-q', '-b', 'main');
  commit(work, 'base.txt', 'base');
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'checkout', '-q', '-b', BRANCH);
  commit(work, 'feature.txt', 'feature');
  git(work, 'push', '-q', 'origin', BRANCH);
  const clone = join(root, 'other');
  git(root, 'clone', '-q', '-b', 'main', remote, clone);
  commit(clone, 'm1.txt', 'main 1');
  commit(clone, 'm2.txt', 'main 2');
  git(clone, 'push', '-q', 'origin', 'main');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('rebaseWithAgentFallback for an operator-push branch (PAN-7128)', () => {
  it('refuses with the behind message, not retryable, and starts no agent', async () => {
    const tip = git(remote, 'rev-parse', `refs/heads/${BRANCH}`);
    const setStatus = vi.fn();
    const result = await rebaseWithAgentFallback({
      issueId: 'PAN-1', workspacePath: work, branchName: BRANCH, targetBranch: 'main',
      agentId: 'agent-pan-1', rebaseMsg: 'MERGE REQUESTED', allowFreshStart: true, setStatus,
    });
    expect(result).toMatchObject({ success: false, retryable: false });
    expect(result.reason).toContain(`${BRANCH} is 2 commit(s) behind origin/main. Rebase it and push it, then merge again.`);
    expect(setStatus).not.toHaveBeenCalled();
    expect(git(remote, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(tip);
  });
});
