/** PAN-7453: who is told about a branch that keeps a merged issue open, and how often. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { deliver, running, archived, holdsNow } = vi.hoisted(() => ({
  holdsNow: [] as unknown[],
  deliver: vi.fn(async (_session: string, _message: string) => ({ ok: true, path: 'test' })), running: new Set<string>(), archived: new Set<string>(),
}));
vi.mock('../../../../src/lib/agents/delivery.js', () => ({ deliverAgentMessage: deliver }));
vi.mock('../../../../src/lib/agents/liveness.js', () => ({ isAlive: async (session: string) => ({ alive: running.has(session) }) }));
vi.mock('../../../../src/lib/lifecycle/close-out-holds.js', () => ({ readCloseOutHolds: async () => [...holdsNow] }));
vi.mock('../../../../src/lib/overdeck/conversations.js', async (original) => ({
  ...await original<object>(),
  // As the real one: an archived conversation is not found.
  getConversationByTmuxSession: (session: string) => (archived.has(session) ? null : { tmuxSession: session }),
}));

import { setActivityEventStoreProvider } from '../../../../src/lib/activity-logger.js';
import { productionAutoCloseOutDeps } from '../../../../src/lib/cloister/auto-close-out-deps.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../../../../src/lib/flywheel/constants.js';
import type { CloseOutHold } from '../../../../src/lib/lifecycle/close-out-holds.js';
import { closeOutWarnings } from '../../../../src/lib/lifecycle/close-out-warnings.js';
import { tellAboutLeftoverBranches } from '../../../../src/lib/lifecycle/leftover-branch-notice.js';

const AUTHOR = 'conv-20261224-41cb';
let repo: string;
/** The event store's own record; a restart of the Deacon keeps it. */
let spent: Set<string>;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).trim();
// Not `git commit`: in an agent's shell that is a wrapper which signs with the agent's own conversation.
const commit = (message: string, parent = ['-p', 'HEAD']) => {
  git('update-ref', 'refs/heads/main', git('commit-tree', git('write-tree'), ...parent, '-m', message));
  return git('rev-parse', 'HEAD');
};
const hold = (sha: string): CloseOutHold => ({ kind: 'open-branch', text: 'x', branch: { name: 'feature/pan-7304', sha, repoPath: repo } });
const told = () => deliver.mock.calls.map(([session]) => session);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'pan-7453-notice-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'a@b.c');
  git('config', 'user.name', 'a');
  commit('base', []);
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  spent = new Set();
  setActivityEventStoreProvider(() => ({
    append: () => 0, appendAsync: async () => 0,
    appendOnce: async (_event: unknown, key: string) => { if (spent.has(key)) return 'duplicate'; spent.add(key); return 'appended'; },
  }) as never);
  running.clear();
  archived.clear();
  deliver.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  setActivityEventStoreProvider(null);
  vi.restoreAllMocks();
  rmSync(repo, { recursive: true, force: true });
});

describe('tellAboutLeftoverBranches', () => {
  it('tells the conversation that signed the commits, once for a tip and again for a new one', async () => {
    running.add(AUTHOR).add('agent-pan-7304').add(FLYWHEEL_CONVERSATION_SESSION);
    const first = commit(`test: tell the test which tracker holds the ticket\n\nOverdeck-Conversation: ${AUTHOR}`);
    await tellAboutLeftoverBranches('PAN-7304', [hold(first)]);
    await tellAboutLeftoverBranches('PAN-7304', [hold(first)]);
    expect(told()).toEqual([AUTHOR]);
    const message = deliver.mock.calls[0]![1];
    expect(message).toContain('the pushed branch feature/pan-7304 has commits');
    expect(message).toContain(`- ${first.slice(0, 7)} test: tell the test which tracker holds the ticket`);
    expect(message).not.toContain('base');

    const second = commit(`more\n\nOverdeck-Conversation: ${AUTHOR}`);
    await tellAboutLeftoverBranches('PAN-7304', [hold(second)]);
    expect(told()).toEqual([AUTHOR, AUTHOR]);
  });

  it('goes to the work agent and then to the Flywheel when the author is archived or not running', async () => {
    const tip = commit(`x\n\nOverdeck-Conversation: ${AUTHOR}`);
    archived.add(AUTHOR);
    running.add(AUTHOR).add('agent-pan-7304').add(FLYWHEEL_CONVERSATION_SESSION);
    await tellAboutLeftoverBranches('PAN-7304', [hold(tip)]);
    archived.clear();
    running.delete(AUTHOR);
    running.delete('agent-pan-7304');
    await tellAboutLeftoverBranches('PAN-7304', [hold(commit('y'))]);
    expect(told()).toEqual(['agent-pan-7304', FLYWHEEL_CONVERSATION_SESSION]);
  });

  it('records nothing while nobody runs, so the next look can tell somebody', async () => {
    const tip = commit(`x\n\nOverdeck-Conversation: ${AUTHOR}`);
    await tellAboutLeftoverBranches('PAN-7304', [hold(tip)]);
    expect(spent.size).toBe(0);
    running.add(AUTHOR);
    await tellAboutLeftoverBranches('PAN-7304', [hold(tip)]);
    expect(told()).toEqual([AUTHOR]);
  });

  it('never throws, does not repeat a delivery that failed, and leaves other holds alone', async () => {
    running.add(FLYWHEEL_CONVERSATION_SESSION);
    deliver.mockRejectedValueOnce(new Error('the pane is gone'));
    const holds: CloseOutHold[] = [{ kind: 'open-pr', text: 'y' }, hold('0'.repeat(40))]; // a commit this checkout does not have
    await expect(tellAboutLeftoverBranches('PAN-7304', holds)).resolves.toBeUndefined();
    await tellAboutLeftoverBranches('PAN-7304', holds);
    expect(told()).toEqual([FLYWHEEL_CONVERSATION_SESSION]);
  });

  it('is sent by the automatic close-out, once over two looks and a restart, and never by pan close', async () => {
    running.add(AUTHOR);
    const held = hold(commit(`x\n\nOverdeck-Conversation: ${AUTHOR}`));
    holdsNow.splice(0, holdsNow.length, held);
    const ctx = { issueId: 'PAN-7304', projectPath: repo, projectName: 'overdeck' };

    const quiet = { deletedRepositories: async () => [], unfinishedConversations: async () => [] };
    expect(await closeOutWarnings(ctx, false, quiet)).toEqual([held.text]);
    expect(told()).toEqual([]);

    expect(await productionAutoCloseOutDeps().readHolds(ctx)).toEqual([held]);
    expect(told()).toEqual([AUTHOR]);
    // A restarted Deacon has new modules and the same event store.
    expect(await productionAutoCloseOutDeps().readHolds(ctx)).toEqual([held]);
    expect(told()).toEqual([AUTHOR]);
  });
});
